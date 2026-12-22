import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVENT_ID = 'aws-meetup-manila-2025';

const EVENT_DETAILS = {
  event_id: EVENT_ID,
  title: 'AWS User Group Manila Monthly Meetup 2025',
  description: 'Lightning talks and networking.',
  start_at: '2026-10-17T18:00:00.000Z',
  venue: 'AWS PH Office',
  banner_url: '',
};

function readRepoFile(relativePath) {
  return readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

function matchesSelector(element, selector) {
  const value = selector.trim();
  if (value.startsWith('.')) {
    return String(element.className).split(/\s+/).includes(value.slice(1));
  }
  if (value.startsWith('#')) return element.id === value.slice(1);
  return element.tagName === value.toUpperCase();
}

class FakeElement {
  constructor(tagName, document) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = document;
    this.id = '';
    this.className = '';
    this.textContent = '';
    this.style = {};
    this.children = [];
    this.parentNode = null;
    this._innerHTML = '';
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(value) {
    this._innerHTML = String(value);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return index === -1 ? null : (this.parentNode.children[index + 1] ?? null);
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(node, reference) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    if (!reference) {
      this.children.push(node);
      return node;
    }
    const index = this.children.indexOf(reference);
    if (index === -1) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index !== -1) this.children.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  closest(selector) {
    let node = this;
    while (node) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (matchesSelector(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

function createFakeDom() {
  const document = {
    body: null,
    createElement(tagName) {
      return new FakeElement(tagName, document);
    },
    getElementById(id) {
      const find = (node) => {
        for (const child of node.children) {
          if (child.id === id) return child;
          const nested = find(child);
          if (nested) return nested;
        }
        return null;
      };
      return find(document.body);
    },
    querySelector(selector) {
      return document.body.querySelector(selector);
    },
  };

  const body = new FakeElement('body', document);
  document.body = body;

  const header = document.createElement('div');
  header.className = 'header';
  body.appendChild(header);

  const eventsGrid = document.createElement('div');
  eventsGrid.id = 'eventsGrid';
  body.appendChild(eventsGrid);

  const modal = document.createElement('div');
  modal.id = 'eventModal';
  modal.style.display = 'none';
  body.appendChild(modal);

  const modalContent = document.createElement('div');
  modalContent.id = 'modalContent';
  modal.appendChild(modalContent);

  // Representative modal content before the post-submit refresh runs:
  // showMessage() inserts the success/error banner into this section.
  const section = document.createElement('div');
  section.className = 'section';
  const sectionTitle = document.createElement('h2');
  sectionTitle.className = 'section-title';
  const form = document.createElement('form');
  form.className = 'rsvp-form';
  section.appendChild(sectionTitle);
  section.appendChild(form);
  modalContent.appendChild(section);

  return { document, modal, modalContent, form };
}

function createTimers() {
  let nextId = 1;
  const timers = new Map();

  function setTimeoutFake(callback, delay = 0) {
    const id = nextId;
    nextId += 1;
    timers.set(id, { id, callback, delay: Number(delay) || 0 });
    return id;
  }

  function clearTimeoutFake(id) {
    timers.delete(id);
  }

  function pendingDelays() {
    return [...timers.values()].map((timer) => timer.delay).sort((a, b) => a - b);
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  async function runTimersUpTo(maxDelay) {
    let ran = 0;
    for (;;) {
      const due = [...timers.values()]
        .filter((timer) => timer.delay <= maxDelay)
        .sort((a, b) => a.delay - b.delay || a.id - b.id)[0];
      if (!due) break;
      timers.delete(due.id);
      const result = due.callback();
      if (result && typeof result.then === 'function') await result;
      ran += 1;
      await flushMicrotasks();
    }
    return ran;
  }

  return { setTimeout: setTimeoutFake, clearTimeout: clearTimeoutFake, pendingDelays, runTimersUpTo };
}

function describeValue(value) {
  if (value && typeof value === 'object' && 'message' in value) {
    return `${value.name || 'Error'}: ${value.message}`;
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function createFrontendHarness({ rsvpResponse } = {}) {
  const dom = createFakeDom();
  const timers = createTimers();
  const requests = [];
  const logs = { log: [], warn: [], error: [] };
  let rsvped = false;

  function jsonResponse(status, body) {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    };
  }

  async function fakeFetch(url, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const { pathname } = new URL(url, 'http://localhost');
    requests.push(`${method} ${pathname}`);

    if (method === 'POST' && pathname === '/rsvp') {
      if (rsvpResponse) return jsonResponse(rsvpResponse.status, rsvpResponse.body);
      rsvped = true;
      return jsonResponse(200, { message: 'RSVP recorded!' });
    }

    const snapshot = rsvped
      ? {
          stats: { Yes: 2, No: 0 },
          attendees: [
            { full_name: 'Existing Attendee', response: 'Yes' },
            { full_name: 'New Attendee', response: 'Yes' },
          ],
        }
      : {
          stats: { Yes: 1, No: 0 },
          attendees: [{ full_name: 'Existing Attendee', response: 'Yes' }],
        };

    if (pathname === `/event/${EVENT_ID}`) return jsonResponse(200, EVENT_DETAILS);
    if (pathname === `/stats/${EVENT_ID}`) return jsonResponse(200, snapshot.stats);
    if (pathname === `/attendees/${EVENT_ID}`) return jsonResponse(200, snapshot.attendees);
    return jsonResponse(404, { message: 'Route not found' });
  }

  const context = vm.createContext({
    console: {
      log: (...args) => logs.log.push(args.map(describeValue).join(' ')),
      warn: (...args) => logs.warn.push(args.map(describeValue).join(' ')),
      error: (...args) => logs.error.push(args.map(describeValue).join(' ')),
    },
    document: dom.document,
    window: {},
    fetch: fakeFetch,
    FormData: class FakeFormData {
      constructor(form) {
        this.form = form;
      }

      get(name) {
        return this.form.fields[name];
      }
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  vm.runInContext(readRepoFile('utils.js'), context, { filename: 'utils.js' });
  vm.runInContext(readRepoFile('events.js'), context, { filename: 'events.js' });

  return { ...dom, timers, requests, logs, context };
}

function createSubmitEvent({
  full_name = 'New Attendee',
  email = 'new-attendee@example.test',
  response = 'Yes',
} = {}) {
  const form = {
    fields: { full_name, email, response },
    resetCalls: 0,
    reset() {
      this.resetCalls += 1;
    },
  };
  const event = {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    target: form,
  };
  return { event, form };
}

test('successful RSVP refreshes modal stats and attendees without console errors', async () => {
  const harness = createFrontendHarness();
  const { event, form } = createSubmitEvent();

  await harness.context.submitRSVP(event, EVENT_ID);

  assert.equal(event.defaultPrevented, true);
  assert.equal(form.resetCalls, 1);

  // Existing success-message behavior: shown immediately, with auto-dismiss timer kept.
  const message = harness.document.querySelector('.form-message');
  assert.ok(message, 'success message should be shown');
  assert.equal(message.className, 'form-message success');
  assert.equal(message.textContent, 'RSVP submitted successfully!');
  assert.deepEqual(harness.timers.pendingDelays(), [1000, 5000]);
  assert.deepEqual(harness.requests, ['POST /rsvp']);

  // Refresh runs once after the existing ~1 s delay.
  const ran = await harness.timers.runTimersUpTo(1000);
  assert.equal(ran, 1);

  assert.equal(harness.requests.filter((r) => r === 'POST /rsvp').length, 1);
  assert.equal(harness.requests.filter((r) => r === `GET /event/${EVENT_ID}`).length, 1);
  assert.equal(harness.requests.filter((r) => r === `GET /stats/${EVENT_ID}`).length, 1);
  assert.equal(harness.requests.filter((r) => r === `GET /attendees/${EVENT_ID}`).length, 1);

  assert.deepEqual(harness.logs.error, [], 'successful RSVP must not log console errors');
  assert.equal(
    harness.context.loadEventStats,
    undefined,
    'broken loadEventStats helper must be removed',
  );

  const html = harness.modalContent.innerHTML;
  assert.equal(harness.modal.style.display, 'block');
  assert.match(html, /class="stat-number">2<\/span>/);
  assert.match(html, /class="stat-number">0<\/span>/);
  assert.match(html, /Existing Attendee/);
  assert.match(html, /New Attendee/);
  assert.doesNotMatch(html, /Error loading event details/);

  // The remaining auto-dismiss timer for the success message stays harmless.
  await harness.timers.runTimersUpTo(5000);
  assert.deepEqual(harness.logs.error, []);
});

test('duplicate RSVP 409 still shows the backend error and does not refresh the modal', async () => {
  const duplicateMessage = "You have already RSVP'd for this event with this email!";
  const harness = createFrontendHarness({
    rsvpResponse: { status: 409, body: { message: duplicateMessage } },
  });
  const { event, form } = createSubmitEvent();

  await harness.context.submitRSVP(event, EVENT_ID);

  assert.equal(event.defaultPrevented, true);
  assert.equal(form.resetCalls, 0);

  const message = harness.document.querySelector('.form-message');
  assert.ok(message);
  assert.equal(message.className, 'form-message error');
  assert.equal(message.textContent, duplicateMessage);

  assert.deepEqual(harness.timers.pendingDelays(), []);
  assert.deepEqual(harness.requests, ['POST /rsvp']);
  assert.equal(harness.modalContent.innerHTML, '');
  assert.equal(harness.modal.style.display, 'none');
});

function cssTopLevelBlocks(css) {
  const blocks = [];
  let index = 0;
  while (index < css.length) {
    const open = css.indexOf('{', index);
    if (open === -1) break;
    const prelude = css.slice(index, open).trim().replace(/\s+/g, ' ');
    let depth = 1;
    let cursor = open + 1;
    while (cursor < css.length && depth > 0) {
      if (css[cursor] === '{') depth += 1;
      else if (css[cursor] === '}') depth -= 1;
      cursor += 1;
    }
    assert.equal(depth, 0, `unbalanced CSS block for ${prelude}`);
    blocks.push({ prelude, body: css.slice(open + 1, cursor - 1) });
    index = cursor;
  }
  return blocks;
}

function cssDeclarationBody(blocks, selector) {
  return blocks
    .filter((block) => !block.prelude.startsWith('@'))
    .filter((block) =>
      block.prelude
        .split(',')
        .map((part) => part.trim().replace(/\s+/g, ' '))
        .includes(selector),
    )
    .map((block) => block.body)
    .join('\n');
}

test('style.css keeps the mobile header title responsive and inside the viewport', () => {
  const css = readRepoFile('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = cssTopLevelBlocks(css);

  const headerH1 = cssDeclarationBody(blocks, '.header h1');
  assert.notEqual(headerH1.trim(), '', 'style.css must define a .header h1 rule');

  const hasWrappingSafeguard =
    /overflow-wrap\s*:\s*(break-word|anywhere)\b/.test(headerH1) ||
    /word-break\s*:\s*(break-word|break-all)\b/.test(headerH1);
  assert.ok(
    hasWrappingSafeguard,
    '.header h1 must wrap safely (overflow-wrap/word-break) so long titles cannot overflow',
  );

  const responsiveBase = /font-size\s*:[^;]*(?:clamp\(|min\(|max\(|\d(?:\.\d+)?v(?:w|h|min|max)\b)/.test(
    headerH1,
  );
  const responsiveMediaRule = blocks
    .filter((block) => /^@media\b/.test(block.prelude))
    .flatMap((block) =>
      [...block.body.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
        condition: block.prelude,
        selector: match[1].trim().replace(/\s+/g, ' '),
        body: match[2],
      })),
    )
    .some(
      (rule) =>
        /(?:max|min)-width\s*:/.test(rule.condition) &&
        rule.selector
          .split(',')
          .map((part) => part.trim())
          .includes('.header h1') &&
        /font-size\s*:\s*[^;]+/.test(rule.body),
    );
  assert.ok(
    responsiveBase || responsiveMediaRule,
    '.header h1 must not rely on fixed 3rem-only sizing; add responsive sizing or a narrow media query',
  );
});

test('style.css keeps the events grid safe on narrow viewports', () => {
  const css = readRepoFile('style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const eventsGrid = cssDeclarationBody(cssTopLevelBlocks(css), '.events-grid');
  assert.match(
    eventsGrid,
    /grid-template-columns\s*:[^;]*minmax\(\s*min\(\s*350px\s*,\s*100%\s*\)\s*,\s*1fr\s*\)/,
    '.events-grid must not force a 350px minimum track on viewports narrower than 350px',
  );
});
