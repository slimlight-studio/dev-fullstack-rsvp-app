import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SEED_FILE = path.join(LIB_DIR, '..', 'data', 'seed-events.json');
export const DEFAULT_DATA_FILE = path.resolve(process.cwd(), 'data', 'rsvp.json');

const MISSING_FIELDS_MESSAGE =
  'Missing fields. Email is required to prevent duplicate RSVPs.';
const DUPLICATE_MESSAGE =
  "You have already RSVP'd for this event with this email!";

/**
 * Error thrown for client-facing store failures (400 missing fields, 409 duplicate).
 */
export class LocalStoreError extends Error {
  constructor(message, statusCode, code) {
    super(message);
    this.name = 'LocalStoreError';
    this.statusCode = statusCode;
    if (code !== undefined) this.code = code;
  }
}

function compareStartAt(a, b) {
  const aValue = a?.start_at ?? '';
  const bValue = b?.start_at ?? '';
  const aTime = Date.parse(aValue);
  const bTime = Date.parse(bValue);
  if (!Number.isNaN(aTime) && !Number.isNaN(bTime) && aTime !== bTime) {
    return aTime - bTime;
  }
  return String(aValue).localeCompare(String(bValue));
}

/**
 * Zero-dependency JSON file store.
 *
 * The store keeps `{ events: [...], rsvps: [...] }` in memory and writes the
 * whole document atomically (temp file in the same directory, then rename) on
 * every mutation. All operations are serialized through an in-process promise
 * queue so concurrent requests cannot race the duplicate check or overwrite
 * each other's writes. One Node process serves the app, so no cross-process
 * locking is needed.
 *
 * When `dataFile` is missing, it is seeded from `seedFile`
 * (`data/seed-events.json`) as `{ events: seedEvents, rsvps: [] }`.
 *
 * @param {object} [options]
 * @param {string} [options.dataFile] path to the local JSON store file
 * @param {string} [options.seedFile] path to the seed events JSON array
 * @param {() => number} [options.now] clock used for RSVP timestamps (epoch ms)
 */
export function createLocalStore(options = {}) {
  const dataFile = path.resolve(options.dataFile ?? DEFAULT_DATA_FILE);
  const seedFile = path.resolve(options.seedFile ?? DEFAULT_SEED_FILE);
  const now = typeof options.now === 'function' ? options.now : Date.now;

  let state = null;
  let queue = Promise.resolve();

  function enqueue(task) {
    const run = queue.then(task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function atomicWrite(nextState) {
    const dir = path.dirname(dataFile);
    await fs.mkdir(dir, { recursive: true });
    const tmpFile = path.join(
      dir,
      `.${path.basename(dataFile)}.${process.pid}.${Date.now()}.${crypto
        .randomBytes(6)
        .toString('hex')}.tmp`,
    );
    const json = `${JSON.stringify(nextState, null, 2)}\n`;
    try {
      await fs.writeFile(tmpFile, json, 'utf8');
      await fs.rename(tmpFile, dataFile);
    } catch (err) {
      await fs.rm(tmpFile, { force: true }).catch(() => {});
      throw err;
    }
  }

  async function load() {
    if (state) return state;

    let parsed;
    try {
      const raw = await fs.readFile(dataFile, 'utf8');
      parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !Array.isArray(parsed.events) ||
        !Array.isArray(parsed.rsvps)
      ) {
        throw new Error(
          `Local store file ${dataFile} must contain "events" and "rsvps" arrays`,
        );
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const seedRaw = await fs.readFile(seedFile, 'utf8');
      const seedEvents = JSON.parse(seedRaw);
      if (!Array.isArray(seedEvents)) {
        throw new Error(`Seed file ${seedFile} must contain an array of events`);
      }
      parsed = { events: seedEvents, rsvps: [] };
      await atomicWrite(parsed);
    }

    state = parsed;
    return state;
  }

  return {
    dataFile,
    seedFile,

    async listEvents() {
      return enqueue(async () => {
        const current = await load();
        return [...current.events]
          .sort(compareStartAt)
          .map((event) => ({ ...event }));
      });
    },

    async getEvent(eventId) {
      return enqueue(async () => {
        const current = await load();
        const event = current.events.find((item) => item.event_id === eventId);
        return event ? { ...event } : null;
      });
    },

    async getStats(eventId) {
      return enqueue(async () => {
        const current = await load();
        const counts = { Yes: 0, No: 0 };
        for (const rsvp of current.rsvps) {
          if (rsvp.event_id !== eventId) continue;
          if (rsvp.response === 'Yes' || rsvp.response === 'No') {
            counts[rsvp.response] += 1;
          }
        }
        return counts;
      });
    },

    async getAttendees(eventId, responseFilter) {
      return enqueue(async () => {
        const current = await load();
        const filter =
          responseFilter && typeof responseFilter === 'object'
            ? responseFilter.response
            : responseFilter;
        return current.rsvps
          .filter(
            (rsvp) =>
              rsvp.event_id === eventId && (!filter || rsvp.response === filter),
          )
          .map((rsvp) => ({
            full_name: rsvp.full_name,
            email: rsvp.email,
            response: rsvp.response,
            timestamp: rsvp.timestamp,
          }));
      });
    },

    async recordRsvp(input) {
      return enqueue(async () => {
        const current = await load();
        const { event_id, full_name, email, response } = input ?? {};

        if (!event_id || !full_name || !response || !email) {
          throw new LocalStoreError(MISSING_FIELDS_MESSAGE, 400);
        }

        const duplicate = current.rsvps.some(
          (rsvp) => rsvp.event_id === event_id && rsvp.email === email,
        );
        if (duplicate) {
          throw new LocalStoreError(DUPLICATE_MESSAGE, 409, 'DUPLICATE_RSVP');
        }

        const rsvp = {
          event_id,
          full_name,
          email,
          response,
          timestamp: now(),
        };
        const nextState = {
          events: current.events,
          rsvps: [...current.rsvps, rsvp],
        };
        await atomicWrite(nextState);
        state = nextState;
        return { ...rsvp };
      });
    },
  };
}

export default createLocalStore;
