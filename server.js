/**
 * RSVP Node HTTP server.
 *
 * Environment variables (defaults from the plan, section 3):
 *   PORT                  default 3000              listen port, bound to 0.0.0.0
 *   API_BASE_URL          default ""                injected into served /utils.js line 2
 *                                                   (trailing "/" trimmed, JSON-escaped);
 *                                                   "" means same-origin
 *   USE_AWS               default false             only "true" delegates API routes to the
 *                                                   handler in index.js; anything else uses
 *                                                   the local JSON store
 *   DATA_FILE             default ./data/rsvp.json  local JSON store path
 *   IMAGE_TAG             default dev               compose image tag (docker-compose, PR 3)
 *   COMPOSE_PROJECT_NAME  supplied by deploy service (slimlight-dev-fullstack-rsvp-app)
 *                                                   Traefik label keys (docker-compose, PR 3)
 *   TEST_HOST             supplied by deploy service
 *                                                   (dev-fullstack-rsvp-app.test.slimlight.io)
 *                                                   Traefik router rule (docker-compose, PR 3)
 *   TEST_AUTH             supplied by deploy service
 *                                                   Traefik basic-auth users (docker-compose, PR 3)
 *   REGION                default ca-central-1      AWS mode (read by index.js)
 *   DB_HOST               default localhost         AWS mode (read by index.js)
 *   DB_USER               default rsvp              AWS mode (read by index.js)
 *   DB_PASS               default ""                AWS mode (read by index.js); never
 *                                                   committed or printed
 *   DB_NAME               default events_rsvp       AWS mode (read by index.js)
 *
 * No credentials are stored in the repo. With USE_AWS not "true", nothing touches AWS.
 */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLocalStore, LocalStoreError } from './lib/local-store.js';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 3000;
const DEFAULT_DATA_FILE = './data/rsvp.json';

const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/events.js', ['events.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token,X-Requested-With',
    'Access-Control-Allow-Credentials': 'true',
  };
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    ...corsHeaders(),
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Returns utils.js with only line 2 replaced by the configured API base URL.
 * Every other byte (including line endings) is preserved.
 */
export function renderUtilsSource(source, apiBaseUrl = '') {
  const trimmedBase = String(apiBaseUrl ?? '').replace(/\/+$/, '');
  const replacement = `const API_BASE_URL = ${JSON.stringify(trimmedBase)};`;

  const firstNewline = source.indexOf('\n');
  if (firstNewline === -1) {
    throw new Error('utils.js must contain at least two lines');
  }

  const rest = source.slice(firstNewline + 1);
  const secondNewline = rest.indexOf('\n');
  if (secondNewline === -1) {
    const carriageReturn = rest.endsWith('\r') ? '\r' : '';
    return `${source.slice(0, firstNewline + 1)}${replacement}${carriageReturn}`;
  }

  const lineTwo = rest.slice(0, secondNewline);
  const carriageReturn = lineTwo.endsWith('\r') ? '\r' : '';
  return `${source.slice(0, firstNewline + 1)}${replacement}${carriageReturn}${rest.slice(
    secondNewline,
  )}`;
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function matchApiRoute(method, pathname) {
  if (method === 'GET') {
    if (pathname === '/events') return { type: 'events' };
    if (pathname.startsWith('/event/')) {
      return { type: 'event', eventId: decodeSegment(pathname.slice('/event/'.length)) };
    }
    if (pathname.startsWith('/stats/')) {
      return { type: 'stats', eventId: decodeSegment(pathname.slice('/stats/'.length)) };
    }
    if (pathname.startsWith('/attendees/')) {
      return {
        type: 'attendees',
        eventId: decodeSegment(pathname.slice('/attendees/'.length)),
      };
    }
  }
  if (method === 'POST' && pathname === '/rsvp') {
    return { type: 'rsvp' };
  }
  return null;
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function handleLocalApi(route, url, rawBody, store, res) {
  try {
    if (route.type === 'events') {
      sendJson(res, 200, await store.listEvents());
      return;
    }
    if (route.type === 'event') {
      const event = await store.getEvent(route.eventId);
      if (!event) {
        sendJson(res, 404, { message: 'Event not found' });
        return;
      }
      sendJson(res, 200, event);
      return;
    }
    if (route.type === 'stats') {
      sendJson(res, 200, await store.getStats(route.eventId));
      return;
    }
    if (route.type === 'attendees') {
      const responseFilter = url.searchParams.get('response') || undefined;
      sendJson(res, 200, await store.getAttendees(route.eventId, responseFilter));
      return;
    }
    if (route.type === 'rsvp') {
      let body;
      try {
        body = rawBody.trim() === '' ? {} : JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { message: 'Invalid JSON body' });
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};

      try {
        await store.recordRsvp(body);
        sendJson(res, 200, { message: 'RSVP recorded!' });
      } catch (err) {
        if (err instanceof LocalStoreError) {
          const payload = err.code
            ? { message: err.message, code: err.code }
            : { message: err.message };
          sendJson(res, err.statusCode, payload);
          return;
        }
        throw err;
      }
      return;
    }
    sendJson(res, 404, { message: 'Route not found' });
  } catch (err) {
    console.error('Local API error:', err);
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
    else res.destroy();
  }
}

async function handleAwsApi(route, method, pathname, rawUrl, url, req, rawBody, res, resolveHandler) {
  try {
    const handler = await resolveHandler();

    const queryStringParameters = {};
    for (const [key, value] of url.searchParams) {
      queryStringParameters[key] = value;
    }
    const queryIndex = rawUrl.indexOf('?');
    const rawQueryString = queryIndex === -1 ? '' : rawUrl.slice(queryIndex + 1);

    const event = {
      version: '2.0',
      routeKey: `${method} ${pathname}`,
      rawPath: pathname,
      rawQueryString,
      headers: { ...req.headers },
      queryStringParameters:
        Object.keys(queryStringParameters).length > 0 ? queryStringParameters : null,
      pathParameters: route.eventId !== undefined ? { event_id: route.eventId } : null,
      requestContext: {
        http: {
          method,
          path: pathname,
          protocol: 'HTTP/1.1',
          sourceIp: req.socket?.remoteAddress || '127.0.0.1',
          userAgent: req.headers['user-agent'] || '',
        },
        requestId: crypto.randomUUID(),
        timeEpoch: Date.now(),
      },
      body: rawBody === '' ? null : rawBody,
      isBase64Encoded: false,
    };

    const result = await handler(event);
    const statusCode = Number.isInteger(result?.statusCode) ? result.statusCode : 200;

    const headers = corsHeaders();
    for (const [name, value] of Object.entries(result?.headers || {})) {
      if (value === undefined || value === null) continue;
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
      }
      headers[name] = Array.isArray(value) ? value.map(String) : String(value);
    }

    let body = result?.body ?? '';
    if (typeof body !== 'string') body = JSON.stringify(body);

    res.writeHead(statusCode, headers);
    res.end(body);
  } catch (err) {
    if (err instanceof SyntaxError) {
      sendJson(res, 400, { message: 'Invalid JSON body' });
      return;
    }
    console.error('AWS handler error:', err);
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
    else res.destroy();
  }
}

function createRequestHandler({ rootDir, apiBaseUrl, useAws, store, resolveAwsHandler }) {
  return async function handleRequest(req, res) {
    try {
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'OPTIONS') {
        res.writeHead(200, { ...corsHeaders(), 'Content-Length': '0' });
        res.end();
        return;
      }

      const rawUrl = req.url || '/';
      const url = new URL(rawUrl, 'http://localhost');
      const pathname = url.pathname;

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      if (method === 'GET' && STATIC_FILES.has(pathname)) {
        const [fileName, contentType] = STATIC_FILES.get(pathname);
        const data = await fs.readFile(path.join(rootDir, fileName));
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': data.length,
          'Cache-Control': 'no-cache',
        });
        res.end(data);
        return;
      }

      if (method === 'GET' && pathname === '/utils.js') {
        const source = await fs.readFile(path.join(rootDir, 'utils.js'), 'utf8');
        const body = renderUtilsSource(source, apiBaseUrl);
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-cache',
        });
        res.end(body);
        return;
      }

      let rawBody = '';
      if (method !== 'GET' && method !== 'HEAD') {
        rawBody = await readRequestBody(req);
      }

      const route = matchApiRoute(method, pathname);
      if (!route) {
        sendJson(res, 404, { message: 'Route not found' });
        return;
      }

      if (useAws) {
        await handleAwsApi(
          route,
          method,
          pathname,
          rawUrl,
          url,
          req,
          rawBody,
          res,
          resolveAwsHandler,
        );
        return;
      }

      await handleLocalApi(route, url, rawBody, store, res);
    } catch (err) {
      console.error('Request error:', err);
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
      else res.destroy();
    }
  };
}

/**
 * Creates (but does not start) the HTTP server.
 *
 * Options override environment variables, which makes the server easy to test:
 *   rootDir     directory containing static assets and utils.js
 *   apiBaseUrl  overrides API_BASE_URL
 *   useAws      overrides USE_AWS
 *   dataFile    overrides DATA_FILE
 *   seedFile    seed events JSON file
 *   awsHandler  injectable replacement for the handler exported by index.js
 */
export function createServer(options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : ROOT_DIR;
  const apiBaseUrl =
    options.apiBaseUrl !== undefined ? options.apiBaseUrl : (process.env.API_BASE_URL ?? '');
  const useAws =
    options.useAws !== undefined
      ? String(options.useAws) === 'true'
      : process.env.USE_AWS === 'true';
  const dataFile =
    options.dataFile !== undefined
      ? path.resolve(options.dataFile)
      : path.resolve(process.cwd(), process.env.DATA_FILE || DEFAULT_DATA_FILE);
  const seedFile =
    options.seedFile !== undefined
      ? path.resolve(options.seedFile)
      : path.join(rootDir, 'data', 'seed-events.json');

  const store = createLocalStore({ dataFile, seedFile });

  let cachedAwsHandler = typeof options.awsHandler === 'function' ? options.awsHandler : null;
  async function resolveAwsHandler() {
    if (cachedAwsHandler) return cachedAwsHandler;
    const mod = await import('./index.js');
    cachedAwsHandler = mod.handler;
    return cachedAwsHandler;
  }

  const handler = createRequestHandler({
    rootDir,
    apiBaseUrl,
    useAws,
    store,
    resolveAwsHandler,
  });

  return http.createServer((req, res) => {
    handler(req, res).catch((err) => {
      console.error('Unhandled request error:', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
      else res.destroy();
    });
  });
}

/**
 * Starts the server on 0.0.0.0:$PORT (default 3000). Used by `npm start`.
 */
export function startServer() {
  const portValue =
    process.env.PORT === undefined || process.env.PORT === ''
      ? String(DEFAULT_PORT)
      : process.env.PORT;
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT value: ${portValue}`);
  }

  const server = createServer();
  server.listen(port, '0.0.0.0', () => {
    const address = server.address();
    const listeningPort = address && typeof address === 'object' ? address.port : port;
    console.log(`RSVP server listening on http://0.0.0.0:${listeningPort}`);
  });
  return server;
}

const isMainModule =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMainModule) {
  startServer();
}
