import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED_FILE = path.join(ROOT, 'data', 'seed-events.json');
// SHA-256 of the untouched baseline utils.js from main (commit 63992f9).
const UTILS_SOURCE_SHA256 = '3b5a601e61a09839fc1662f31c81a88ac8a0b0b44d5110bc05ca01601b3c9566';

async function withServer(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsvp-server-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dataFile = options.dataFile ?? path.join(dir, 'rsvp.json');
  const server = createServer({
    rootDir: ROOT,
    seedFile: SEED_FILE,
    apiBaseUrl: '',
    ...options,
    dataFile,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, dataFile, dir, server };
}

function assertCors(res) {
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(
    res.headers.get('access-control-allow-methods'),
    'GET,POST,PUT,DELETE,OPTIONS',
  );
  assert.equal(
    res.headers.get('access-control-allow-headers'),
    'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token,X-Requested-With',
  );
  assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
}

function jsonPost(body) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

test('GET /health returns 200 without touching the store or AWS', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsvp-health-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dataFile = path.join(dir, 'rsvp.json');
  let awsCalls = 0;

  const { baseUrl } = await withServer(t, {
    dataFile,
    useAws: true,
    awsHandler: async () => {
      awsCalls += 1;
      throw new Error('AWS handler must not be called for /health');
    },
  });

  const res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assertCors(res);
  assert.deepEqual(await res.json(), { status: 'ok' });
  assert.equal(awsCalls, 0);
  await assert.rejects(fs.access(dataFile));
});

test('serves whitelisted static files byte-for-byte and rejects other paths', async (t) => {
  const { baseUrl, dataFile } = await withServer(t);
  const cases = [
    ['/', 'index.html', 'text/html'],
    ['/index.html', 'index.html', 'text/html'],
    ['/app.js', 'app.js', 'text/javascript'],
    ['/events.js', 'events.js', 'text/javascript'],
    ['/style.css', 'style.css', 'text/css'],
  ];

  for (const [route, file, contentType] of cases) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200, route);
    assert.match(res.headers.get('content-type'), new RegExp(`^${contentType}`));
    const expected = await fs.readFile(path.join(ROOT, file));
    const actual = Buffer.from(await res.arrayBuffer());
    assert.equal(Buffer.compare(actual, expected), 0, route);
  }

  const indexHtml = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(indexHtml, /src="utils\.js"/);
  assert.match(indexHtml, /src="events\.js"/);
  assert.match(indexHtml, /src="app\.js"/);

  for (const blocked of [
    '/server.js',
    '/index.js',
    '/package.json',
    '/data/seed-events.json',
    '/lib/local-store.js',
    '/README.md',
  ]) {
    const res = await fetch(`${baseUrl}${blocked}`);
    assert.equal(res.status, 404, blocked);
    assertCors(res);
    assert.deepEqual(await res.json(), { message: 'Route not found' });
  }

  await assert.rejects(fs.access(dataFile));
});

test('/utils.js substitutes only line 2 for default and custom API_BASE_URL and leaves source unchanged', async (t) => {
  const sourceBytes = await fs.readFile(path.join(ROOT, 'utils.js'));
  assert.equal(
    createHash('sha256').update(sourceBytes).digest('hex'),
    UTILS_SOURCE_SHA256,
    'utils.js source must stay byte-identical',
  );
  const sourceText = sourceBytes.toString('utf8');
  const sourceLines = sourceText.split('\n');

  const defaultServer = await withServer(t, { apiBaseUrl: '' });
  let res = await fetch(`${defaultServer.baseUrl}/utils.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
  let lines = (await res.text()).split('\n');
  assert.equal(lines.length, sourceLines.length);
  assert.equal(lines[1], 'const API_BASE_URL = "";');
  assert.deepEqual(
    lines.filter((_, index) => index !== 1),
    sourceLines.filter((_, index) => index !== 1),
  );

  const customServer = await withServer(t, { apiBaseUrl: 'https://api.example.com/base//' });
  res = await fetch(`${customServer.baseUrl}/utils.js`);
  assert.equal(res.status, 200);
  lines = (await res.text()).split('\n');
  assert.equal(lines.length, sourceLines.length);
  assert.equal(lines[1], 'const API_BASE_URL = "https://api.example.com/base";');
  assert.deepEqual(
    lines.filter((_, index) => index !== 1),
    sourceLines.filter((_, index) => index !== 1),
  );

  const escapedServer = await withServer(t, { apiBaseUrl: 'https://api.example.com/a"b\\c/' });
  res = await fetch(`${escapedServer.baseUrl}/utils.js`);
  lines = (await res.text()).split('\n');
  assert.equal(
    lines[1],
    `const API_BASE_URL = ${JSON.stringify('https://api.example.com/a"b\\c')};`,
  );

  const afterBytes = await fs.readFile(path.join(ROOT, 'utils.js'));
  assert.equal(createHash('sha256').update(afterBytes).digest('hex'), UTILS_SOURCE_SHA256);
});

test('/utils.js reads API_BASE_URL from the environment when not overridden', async (t) => {
  const previous = process.env.API_BASE_URL;
  process.env.API_BASE_URL = 'https://env.example.com/';
  t.after(() => {
    if (previous === undefined) delete process.env.API_BASE_URL;
    else process.env.API_BASE_URL = previous;
  });

  const { baseUrl } = await withServer(t, { apiBaseUrl: undefined });
  const res = await fetch(`${baseUrl}/utils.js`);
  assert.equal(res.status, 200);
  const lines = (await res.text()).split('\n');
  assert.equal(lines[1], 'const API_BASE_URL = "https://env.example.com";');
});

test('local API mirrors index.js routes, statuses, bodies and CORS headers', async (t) => {
  const { baseUrl, dataFile } = await withServer(t);

  for (const route of ['/events', '/rsvp', '/anything/else']) {
    const res = await fetch(`${baseUrl}${route}`, { method: 'OPTIONS' });
    assert.equal(res.status, 200, route);
    assertCors(res);
    assert.equal(await res.text(), '');
  }
  await assert.rejects(fs.access(dataFile));

  let res = await fetch(`${baseUrl}/events`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assertCors(res);
  const events = await res.json();
  assert.equal(events.length, 3);
  assert.deepEqual(
    events.map((event) => event.event_id),
    [
      'aws-meetup-manila-2025',
      'aws-buildercards-tournament-2025',
      'aws-community-day-ph-2025',
    ],
  );
  for (let index = 1; index < events.length; index += 1) {
    assert.ok(Date.parse(events[index - 1].start_at) <= Date.parse(events[index].start_at));
  }

  res = await fetch(`${baseUrl}/event/aws-meetup-manila-2025`);
  assert.equal(res.status, 200);
  assertCors(res);
  const event = await res.json();
  assert.equal(event.event_id, 'aws-meetup-manila-2025');
  assert.equal(event.title, 'AWS User Group Manila Monthly Meetup 2025');

  res = await fetch(`${baseUrl}/event/does-not-exist`);
  assert.equal(res.status, 404);
  assertCors(res);
  assert.deepEqual(await res.json(), { message: 'Event not found' });

  res = await fetch(`${baseUrl}/stats/aws-meetup-manila-2025`);
  assert.equal(res.status, 200);
  assertCors(res);
  assert.deepEqual(await res.json(), { Yes: 0, No: 0 });

  res = await fetch(`${baseUrl}/attendees/aws-meetup-manila-2025`);
  assert.equal(res.status, 200);
  assertCors(res);
  assert.deepEqual(await res.json(), []);

  res = await fetch(
    `${baseUrl}/rsvp`,
    jsonPost({
      event_id: 'aws-meetup-manila-2025',
      full_name: 'Ada Lovelace',
      email: 'ada@example.com',
    }),
  );
  assert.equal(res.status, 400);
  assertCors(res);
  assert.deepEqual(await res.json(), {
    message: 'Missing fields. Email is required to prevent duplicate RSVPs.',
  });

  res = await fetch(
    `${baseUrl}/rsvp`,
    jsonPost({
      event_id: 'aws-meetup-manila-2025',
      full_name: 'Ada Lovelace',
      email: 'ada@example.com',
      response: 'Yes',
    }),
  );
  assert.equal(res.status, 200);
  assertCors(res);
  assert.deepEqual(await res.json(), { message: 'RSVP recorded!' });

  for (const [fullName, email, response] of [
    ['Grace Hopper', 'grace@example.com', 'No'],
    ['Linus Torvalds', 'linus@example.com', 'Maybe'],
  ]) {
    res = await fetch(
      `${baseUrl}/rsvp`,
      jsonPost({
        event_id: 'aws-meetup-manila-2025',
        full_name: fullName,
        email,
        response,
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { message: 'RSVP recorded!' });
  }

  res = await fetch(
    `${baseUrl}/rsvp`,
    jsonPost({
      event_id: 'aws-meetup-manila-2025',
      full_name: 'Ada Again',
      email: 'ada@example.com',
      response: 'No',
    }),
  );
  assert.equal(res.status, 409);
  assertCors(res);
  assert.deepEqual(await res.json(), {
    message: "You have already RSVP'd for this event with this email!",
    code: 'DUPLICATE_RSVP',
  });

  res = await fetch(`${baseUrl}/stats/aws-meetup-manila-2025`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { Yes: 1, No: 1 });

  res = await fetch(`${baseUrl}/attendees/aws-meetup-manila-2025`);
  assert.equal(res.status, 200);
  assertCors(res);
  let attendees = await res.json();
  assert.equal(attendees.length, 3);
  assert.deepEqual(
    attendees.map((attendee) => attendee.email),
    ['ada@example.com', 'grace@example.com', 'linus@example.com'],
  );
  for (const attendee of attendees) {
    assert.deepEqual(Object.keys(attendee).sort(), ['email', 'full_name', 'response', 'timestamp']);
    assert.equal(typeof attendee.timestamp, 'number');
  }

  res = await fetch(`${baseUrl}/attendees/aws-meetup-manila-2025?response=Yes`);
  attendees = await res.json();
  assert.deepEqual(attendees.map((attendee) => attendee.email), ['ada@example.com']);

  res = await fetch(`${baseUrl}/attendees/aws-meetup-manila-2025?response=No`);
  attendees = await res.json();
  assert.deepEqual(attendees.map((attendee) => attendee.email), ['grace@example.com']);

  res = await fetch(`${baseUrl}/rsvp`, jsonPost('{not valid json'));
  assert.equal(res.status, 400);
  assertCors(res);
  const malformed = await res.json();
  assert.equal(typeof malformed, 'object');
  assert.match(malformed.message, /json/i);

  for (const [route, init] of [
    ['/unknown', {}],
    ['/events', jsonPost({})],
  ]) {
    res = await fetch(`${baseUrl}${route}`, init);
    assert.equal(res.status, 404, route);
    assertCors(res);
    assert.deepEqual(await res.json(), { message: 'Route not found' });
  }

  res = await fetch(`${baseUrl}/stats/unknown`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { Yes: 0, No: 0 });

  res = await fetch(`${baseUrl}/attendees/unknown?response=Yes`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), []);

  // The server stays healthy after malformed input.
  res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
});

test('integration: front-end request sequence works end-to-end', async (t) => {
  const { baseUrl } = await withServer(t);

  let res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /src="utils\.js"/);
  assert.match(html, /src="app\.js"/);
  assert.match(html, /src="events\.js"/);

  res = await fetch(`${baseUrl}/utils.js`);
  assert.equal(res.status, 200);
  const utilsText = await res.text();
  assert.match(utilsText, /^\/\/ Base URL of your AWS API Gateway endpoint\.\nconst API_BASE_URL = "";\n/);

  res = await fetch(`${baseUrl}/events`);
  assert.equal(res.status, 200);
  const events = await res.json();
  assert.ok(events.length >= 2);
  const eventId = events[0].event_id;

  res = await fetch(`${baseUrl}/event/${eventId}`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).event_id, eventId);

  res = await fetch(`${baseUrl}/stats/${eventId}`);
  assert.deepEqual(await res.json(), { Yes: 0, No: 0 });

  const rsvp = {
    event_id: eventId,
    full_name: 'Integration Tester',
    email: 'integration@example.com',
    response: 'Yes',
  };
  res = await fetch(`${baseUrl}/rsvp`, jsonPost(rsvp));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { message: 'RSVP recorded!' });

  res = await fetch(`${baseUrl}/stats/${eventId}`);
  assert.deepEqual(await res.json(), { Yes: 1, No: 0 });

  res = await fetch(`${baseUrl}/rsvp`, jsonPost(rsvp));
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'DUPLICATE_RSVP');

  res = await fetch(`${baseUrl}/attendees/${eventId}?response=Yes`);
  assert.equal(res.status, 200);
  const attendees = await res.json();
  assert.equal(attendees.length, 1);
  assert.equal(attendees[0].email, 'integration@example.com');
});

test('USE_AWS delegates API routes through a synthesized API Gateway v2 event and maps responses', async (t) => {
  const calls = [];
  const responses = [];
  const fakeHandler = async (event) => {
    calls.push(event);
    return (
      responses.shift() || {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json', 'X-Fake-Handler': 'yes' },
        body: JSON.stringify({ ok: true }),
      }
    );
  };

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsvp-aws-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dataFile = path.join(dir, 'rsvp.json');
  const { baseUrl } = await withServer(t, { useAws: true, awsHandler: fakeHandler, dataFile });

  responses.push({
    statusCode: 201,
    headers: { 'Content-Type': 'application/json', 'X-Fake-Handler': 'yes' },
    body: JSON.stringify({ ok: true, route: 'events' }),
  });
  let res = await fetch(`${baseUrl}/events?foo=bar&response=Yes`);
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.equal(res.headers.get('x-fake-handler'), 'yes');
  assertCors(res);
  assert.deepEqual(await res.json(), { ok: true, route: 'events' });
  assert.equal(calls.length, 1);
  let event = calls[0];
  assert.equal(event.version, '2.0');
  assert.equal(event.requestContext.http.method, 'GET');
  assert.equal(event.requestContext.http.path, '/events');
  assert.equal(event.rawPath, '/events');
  assert.equal(event.rawQueryString, 'foo=bar&response=Yes');
  assert.deepEqual(event.queryStringParameters, { foo: 'bar', response: 'Yes' });
  assert.equal(event.pathParameters, null);
  assert.equal(event.body, null);
  assert.equal(event.isBase64Encoded, false);

  responses.push({
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event_id: 'abc' }),
  });
  res = await fetch(`${baseUrl}/event/abc`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { event_id: 'abc' });
  event = calls[1];
  assert.equal(event.requestContext.http.method, 'GET');
  assert.equal(event.requestContext.http.path, '/event/abc');
  assert.deepEqual(event.pathParameters, { event_id: 'abc' });
  assert.equal(event.queryStringParameters, null);

  responses.push({
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ Yes: 2, No: 1 }),
  });
  await fetch(`${baseUrl}/stats/abc`);
  event = calls[2];
  assert.equal(event.requestContext.http.path, '/stats/abc');
  assert.deepEqual(event.pathParameters, { event_id: 'abc' });

  responses.push({
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([]),
  });
  await fetch(`${baseUrl}/attendees/abc?response=Yes`);
  event = calls[3];
  assert.equal(event.requestContext.http.path, '/attendees/abc');
  assert.deepEqual(event.pathParameters, { event_id: 'abc' });
  assert.deepEqual(event.queryStringParameters, { response: 'Yes' });

  const rsvpBody = JSON.stringify({
    event_id: 'abc',
    full_name: 'Ada',
    email: 'ada@example.com',
    response: 'Yes',
  });
  responses.push({
    statusCode: 409,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: "You have already RSVP'd for this event with this email!",
      code: 'DUPLICATE_RSVP',
    }),
  });
  res = await fetch(`${baseUrl}/rsvp`, jsonPost(rsvpBody));
  assert.equal(res.status, 409);
  assertCors(res);
  assert.deepEqual(await res.json(), {
    message: "You have already RSVP'd for this event with this email!",
    code: 'DUPLICATE_RSVP',
  });
  event = calls[4];
  assert.equal(event.requestContext.http.method, 'POST');
  assert.equal(event.requestContext.http.path, '/rsvp');
  assert.equal(event.body, rsvpBody);
  assert.equal(event.pathParameters, null);

  // Local-only routes never reach the AWS handler.
  const callsBefore = calls.length;
  res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
  res = await fetch(`${baseUrl}/`);
  assert.equal(res.status, 200);
  res = await fetch(`${baseUrl}/utils.js`);
  assert.equal(res.status, 200);
  res = await fetch(`${baseUrl}/events`, { method: 'OPTIONS' });
  assert.equal(res.status, 200);
  res = await fetch(`${baseUrl}/unknown`);
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { message: 'Route not found' });
  assert.equal(calls.length, callsBefore);
  await assert.rejects(fs.access(dataFile));
});

test('AWS mode maps handler failures to 500 JSON and malformed JSON to 400', async (t) => {
  const failing = await withServer(t, {
    useAws: true,
    awsHandler: async () => {
      throw new Error('boom');
    },
  });
  let res = await fetch(`${failing.baseUrl}/events`);
  assert.equal(res.status, 500);
  assertCors(res);
  assert.deepEqual(await res.json(), { error: 'boom' });

  const syntaxChecking = await withServer(t, {
    useAws: true,
    awsHandler: async (event) => {
      const body = event.body ? JSON.parse(event.body) : {};
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'ok', body }),
      };
    },
  });
  res = await fetch(`${syntaxChecking.baseUrl}/rsvp`, jsonPost('{bad json'));
  assert.equal(res.status, 400);
  assertCors(res);
  const body = await res.json();
  assert.match(body.message, /json/i);
});

test('server.js entrypoint listens on 0.0.0.0:PORT with a temp DATA_FILE', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsvp-entry-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dataFile = path.join(dir, 'rsvp.json');

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: '0',
      DATA_FILE: dataFile,
      USE_AWS: 'false',
      API_BASE_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  });

  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server did not start. stdout=${stdout} stderr=${stderr}`));
    }, 10000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/http:\/\/0\.0\.0\.0:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early with code ${code}: ${stderr}`));
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let res = await fetch(`${baseUrl}/health`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });

  res = await fetch(`${baseUrl}/events`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).length, 3);

  res = await fetch(`${baseUrl}/utils.js`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /const API_BASE_URL = "";/);
});
