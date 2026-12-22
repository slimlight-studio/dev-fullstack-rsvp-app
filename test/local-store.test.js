import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalStore, LocalStoreError } from '../lib/local-store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED_FILE = path.join(ROOT, 'data', 'seed-events.json');

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsvp-local-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('seed-events.json has 3 sample events with README ids, titles, venues and 2026 start dates', async () => {
  const events = JSON.parse(await fs.readFile(SEED_FILE, 'utf8'));
  assert.equal(Array.isArray(events), true);
  assert.equal(events.length, 3);
  assert.deepEqual(
    events.map((event) => event.event_id),
    [
      'aws-meetup-manila-2025',
      'aws-buildercards-tournament-2025',
      'aws-community-day-ph-2025',
    ],
  );
  assert.deepEqual(
    events.map((event) => event.title),
    [
      'AWS User Group Manila Monthly Meetup 2025',
      'AWS BuilderCards Tournament 2025',
      'AWS Community Day Philippines 2025',
    ],
  );
  for (const event of events) {
    assert.equal(event.venue, 'AWS PH Office, Bonifacio Global City');
    assert.match(event.start_at, /^2026-/);
    assert.equal(typeof event.description, 'string');
    assert.ok(event.description.length > 0);
    assert.equal(event.banner_url, '');
    assert.equal(event.created_at, '2026-01-01T00:00:00.000Z');
  }
});

test('initialises DATA_FILE from seed when missing and persists seeded state', async (t) => {
  const dir = await makeTempDir(t);
  const dataFile = path.join(dir, 'nested', 'rsvp.json');
  const store = createLocalStore({ dataFile, seedFile: SEED_FILE });

  const events = await store.listEvents();
  assert.equal(events.length, 3);

  const raw = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  assert.equal(raw.events.length, 3);
  assert.deepEqual(raw.rsvps, []);
});

test('listEvents sorts events by start_at ascending', async (t) => {
  const dir = await makeTempDir(t);
  const seedFile = path.join(dir, 'seed.json');
  await fs.writeFile(
    seedFile,
    JSON.stringify([
      { event_id: 'late', start_at: '2026-12-01T00:00:00.000Z' },
      { event_id: 'early', start_at: '2026-01-01T00:00:00.000Z' },
      { event_id: 'mid', start_at: '2026-06-01T00:00:00.000Z' },
    ]),
  );

  const store = createLocalStore({ dataFile: path.join(dir, 'rsvp.json'), seedFile });
  assert.deepEqual(
    (await store.listEvents()).map((event) => event.event_id),
    ['early', 'mid', 'late'],
  );
});

test('getEvent returns a matching event and null when missing', async (t) => {
  const dir = await makeTempDir(t);
  const store = createLocalStore({ dataFile: path.join(dir, 'rsvp.json'), seedFile: SEED_FILE });

  const event = await store.getEvent('aws-community-day-ph-2025');
  assert.equal(event.event_id, 'aws-community-day-ph-2025');
  assert.equal(event.title, 'AWS Community Day Philippines 2025');
  assert.equal(await store.getEvent('does-not-exist'), null);
});

test('recordRsvp stores RSVPs and stats count only Yes and No', async (t) => {
  const dir = await makeTempDir(t);
  const store = createLocalStore({ dataFile: path.join(dir, 'rsvp.json'), seedFile: SEED_FILE });

  await store.recordRsvp({
    event_id: 'e1',
    full_name: 'Ada Lovelace',
    email: 'ada@example.com',
    response: 'Yes',
  });
  await store.recordRsvp({
    event_id: 'e1',
    full_name: 'Grace Hopper',
    email: 'grace@example.com',
    response: 'No',
  });
  await store.recordRsvp({
    event_id: 'e1',
    full_name: 'Linus Torvalds',
    email: 'linus@example.com',
    response: 'Maybe',
  });
  await store.recordRsvp({
    event_id: 'e1',
    full_name: 'Alan Turing',
    email: 'alan@example.com',
    response: 'Yes',
  });
  await store.recordRsvp({
    event_id: 'e2',
    full_name: 'Ada Lovelace',
    email: 'ada@example.com',
    response: 'Yes',
  });

  assert.deepEqual(await store.getStats('e1'), { Yes: 2, No: 1 });
  assert.deepEqual(await store.getStats('e2'), { Yes: 1, No: 0 });
  assert.deepEqual(await store.getStats('missing'), { Yes: 0, No: 0 });

  const all = await store.getAttendees('e1');
  assert.equal(all.length, 4);
  for (const attendee of all) {
    assert.deepEqual(Object.keys(attendee).sort(), ['email', 'full_name', 'response', 'timestamp']);
    assert.equal(typeof attendee.timestamp, 'number');
  }
  assert.deepEqual(
    (await store.getAttendees('e1', 'Yes')).map((attendee) => attendee.email),
    ['ada@example.com', 'alan@example.com'],
  );
  assert.deepEqual(
    (await store.getAttendees('e1', 'No')).map((attendee) => attendee.email),
    ['grace@example.com'],
  );
  assert.deepEqual(await store.getAttendees('missing'), []);
});

test('recordRsvp rejects duplicate event_id+email with 409 DUPLICATE_RSVP', async (t) => {
  const dir = await makeTempDir(t);
  const store = createLocalStore({ dataFile: path.join(dir, 'rsvp.json'), seedFile: SEED_FILE });

  await store.recordRsvp({
    event_id: 'e1',
    full_name: 'Ada Lovelace',
    email: 'ada@example.com',
    response: 'Yes',
  });

  await assert.rejects(
    store.recordRsvp({
      event_id: 'e1',
      full_name: 'Ada Again',
      email: 'ada@example.com',
      response: 'No',
    }),
    (err) => {
      assert.ok(err instanceof LocalStoreError);
      assert.equal(err.statusCode, 409);
      assert.equal(err.code, 'DUPLICATE_RSVP');
      assert.equal(err.message, "You have already RSVP'd for this event with this email!");
      return true;
    },
  );

  // Same email is allowed for a different event, and a different email for the same event.
  await store.recordRsvp({
    event_id: 'e2',
    full_name: 'Ada Lovelace',
    email: 'ada@example.com',
    response: 'Yes',
  });
  await store.recordRsvp({
    event_id: 'e1',
    full_name: 'Grace Hopper',
    email: 'grace@example.com',
    response: 'Yes',
  });

  assert.deepEqual(await store.getStats('e1'), { Yes: 2, No: 0 });
  assert.deepEqual(await store.getStats('e2'), { Yes: 1, No: 0 });
});

test('recordRsvp rejects missing fields with 400', async (t) => {
  const dir = await makeTempDir(t);
  const store = createLocalStore({ dataFile: path.join(dir, 'rsvp.json'), seedFile: SEED_FILE });
  const base = {
    event_id: 'e1',
    full_name: 'Ada Lovelace',
    email: 'ada@example.com',
    response: 'Yes',
  };

  for (const field of ['event_id', 'full_name', 'email', 'response']) {
    const input = { ...base };
    delete input[field];
    await assert.rejects(store.recordRsvp(input), (err) => {
      assert.ok(err instanceof LocalStoreError);
      assert.equal(err.statusCode, 400);
      assert.equal(err.code, undefined);
      assert.equal(err.message, 'Missing fields. Email is required to prevent duplicate RSVPs.');
      return true;
    });
  }

  await assert.rejects(
    store.recordRsvp({ ...base, email: '' }),
    (err) => err instanceof LocalStoreError && err.statusCode === 400,
  );
  assert.deepEqual(await store.getStats('e1'), { Yes: 0, No: 0 });
});

test('persists RSVPs across store instances and leaves valid JSON with no temp files', async (t) => {
  const dir = await makeTempDir(t);
  const dataFile = path.join(dir, 'rsvp.json');
  const storeA = createLocalStore({ dataFile, seedFile: SEED_FILE });
  await storeA.recordRsvp({
    event_id: 'aws-meetup-manila-2025',
    full_name: 'Ada Lovelace',
    email: 'ada@example.com',
    response: 'Yes',
  });

  const parsed = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  assert.equal(parsed.events.length, 3);
  assert.equal(parsed.rsvps.length, 1);

  const entries = await fs.readdir(dir);
  assert.deepEqual(entries.filter((name) => name.endsWith('.tmp')), []);

  const storeB = createLocalStore({ dataFile, seedFile: SEED_FILE });
  assert.deepEqual(await storeB.getStats('aws-meetup-manila-2025'), { Yes: 1, No: 0 });
  const attendees = await storeB.getAttendees('aws-meetup-manila-2025');
  assert.equal(attendees.length, 1);
  assert.equal(attendees[0].email, 'ada@example.com');
});

test('serializes concurrent writes and enforces duplicate checks atomically', async (t) => {
  const dir = await makeTempDir(t);
  const dataFile = path.join(dir, 'rsvp.json');
  const store = createLocalStore({ dataFile, seedFile: SEED_FILE });

  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, index) =>
      store.recordRsvp({
        event_id: 'e1',
        full_name: `User ${index}`,
        email: `user${index}@example.com`,
        response: index % 2 === 0 ? 'Yes' : 'No',
      }),
    ),
  );
  assert.equal(results.every((result) => result.status === 'fulfilled'), true);
  assert.deepEqual(await store.getStats('e1'), { Yes: 5, No: 5 });

  const duplicates = await Promise.allSettled([
    store.recordRsvp({
      event_id: 'e1',
      full_name: 'Dup A',
      email: 'dup@example.com',
      response: 'Yes',
    }),
    store.recordRsvp({
      event_id: 'e1',
      full_name: 'Dup B',
      email: 'dup@example.com',
      response: 'No',
    }),
  ]);
  assert.equal(duplicates.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = duplicates.filter((result) => result.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.statusCode, 409);
  assert.equal(rejected[0].reason.code, 'DUPLICATE_RSVP');

  const parsed = JSON.parse(await fs.readFile(dataFile, 'utf8'));
  assert.equal(
    parsed.rsvps.filter((rsvp) => rsvp.event_id === 'e1' && rsvp.email === 'dup@example.com').length,
    1,
  );
});
