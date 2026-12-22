# RSVP app — dev-fullstack-rsvp-app

Event RSVP app: static HTML/JS front end served by a zero-dependency Node 24 HTTP
server. The default local mode stores events and RSVPs in a JSON file; setting
`USE_AWS=true` delegates API routes to the existing Lambda handler in `index.js`.
The deployability contract is defined by `Dockerfile` and `docker-compose.yml` at
the repository root.

## Run locally

Requires Node.js 24.

```bash
npm ci
npm start
```

The server listens on `0.0.0.0:3000` by default and serves the seeded page at
<http://localhost:3000/>. Health check: <http://localhost:3000/health> returns
HTTP `200` with `{"status":"ok"}` (no auth, does not touch the store or AWS).

Run the test suite (unit, integration, and static deploy-contract tests) with:

```bash
npm test
```

The tests use Node's built-in `node --test` runner and need no AWS credentials or
Docker daemon.

## Environment variables

| Variable | Default | Used by |
| --- | --- | --- |
| `PORT` | `3000` | Server listen port, bound to `0.0.0.0`. |
| `API_BASE_URL` | `""` (empty = same origin) | Injected into the served `/utils.js` (trailing `/` trimmed, JSON-escaped). With the default the front end calls the Node server on the same origin; a custom URL makes it call that API base instead. The source `utils.js` is never modified. |
| `USE_AWS` | `false` | Only `true` delegates API routes to the existing handler in `index.js` (MySQL + DynamoDB). Anything else uses the local JSON store. |
| `DATA_FILE` | `./data/rsvp.json` | Local JSON store file (local mode only). Created from `data/seed-events.json` if missing. |
| `IMAGE_TAG` | `dev` | Image tag used by `docker-compose.yml` and passed to the app environment. |
| `COMPOSE_PROJECT_NAME` | supplied by deploy service | Prefix for the Traefik router/middleware/service labels in `docker-compose.yml`. |
| `TEST_HOST` | supplied by deploy service (`dev-fullstack-rsvp-app.test.slimlight.io`) | Traefik `Host(...)` rule in `docker-compose.yml`. |
| `TEST_AUTH` | supplied by deploy service | Traefik basic-auth user list in `docker-compose.yml`; never committed. |
| `REGION` | `ca-central-1` | AWS mode (read by `index.js`). |
| `DB_HOST` | `localhost` | AWS mode (read by `index.js`). |
| `DB_USER` | `rsvp` | AWS mode (read by `index.js`). |
| `DB_PASS` | `""` | AWS mode (read by `index.js`); never commit or print it. |
| `DB_NAME` | `events_rsvp` | AWS mode (read by `index.js`). |

No credentials are stored in the repository, the image, or `docker-compose.yml`.

## Local mode vs AWS mode

- **Local mode (default, `USE_AWS=false`)** — the Node server serves the static
  front end and mirrors the Lambda API routes (`GET /events`, `/event/{id}`,
  `/stats/{id}`, `/attendees/{id}`, `POST /rsvp`, `OPTIONS`) against a local JSON
  file at `DATA_FILE`. On first read a missing file is seeded from
  `data/seed-events.json` with 3 sample events. Writes are serialized and atomic
  (temp file + rename). Intended for local dev, tests, and the demo test space;
  no AWS credentials are needed.
- **AWS mode (`USE_AWS=true`)** — API routes are delegated to the existing
  `handler(event)` in `index.js`, adapted through an API Gateway HTTP API v2-style
  event. This uses the MySQL `events` table and DynamoDB `event-rsvp-counts`
  table described in the original notes below, and needs real AWS settings
  (`REGION`, `DB_HOST`, `DB_USER`, `DB_PASS`, `DB_NAME`, plus AWS credentials in
  the environment). If AWS is unreachable, unset `USE_AWS` (or set it to `false`)
  to fall back to the local store. Tests exercise this path only through an
  injected fake handler.

## Container and test deploy shape

- **`Dockerfile`** (single stage): `FROM node:24-alpine`, `WORKDIR /app`,
  installs production dependencies with `npm ci --omit=dev`, copies the server,
  store, seed data, `index.js`, `utils.js`, and static front end, creates
  `/app/data` writable by the `node` user, runs as `USER node`, sets
  `ENV PORT=3000`, `EXPOSE 3000`, and starts with `CMD ["node", "server.js"]`.
  Alpine provides the `wget` binary used by the compose healthcheck.
- **`docker-compose.yml`**: service `app` with image
  `slimlight/dev-fullstack-rsvp-app:${IMAGE_TAG:-dev}`, `build: .`,
  `restart: unless-stopped`, environment `PORT: 3000`, `IMAGE_TAG: ${IMAGE_TAG:-dev}`,
  `API_BASE_URL: ${API_BASE_URL:-}`, `USE_AWS: ${USE_AWS:-false}`,
  `DATA_FILE: /app/data/rsvp.json`, and the deploy-contract Traefik labels for
  the HTTPS router, HTTP-to-HTTPS redirect, basic auth from `${TEST_AUTH}`, and
  service load-balancer port 3000 using `${COMPOSE_PROJECT_NAME}` and
  `${TEST_HOST}`. Healthcheck:
  `["CMD", "wget", "-qO-", "http://127.0.0.1:3000/health"]` with `interval: 5s`,
  `timeout: 2s`, `retries: 12`.
- **Test deploy**: the deploy service only deploys commits reachable from
  `origin/main`. It builds `slimlight/dev-fullstack-rsvp-app:<sha>` and runs
  `docker compose -p slimlight-dev-fullstack-rsvp-app up -d --build` with
  `IMAGE_TAG`, `COMPOSE_PROJECT_NAME`, `TEST_HOST`, and `TEST_AUTH` supplied by
  the service. Traefik serves the test host over HTTPS behind basic auth, so an
  unauthenticated request returns `401`. Production is out of scope for this
  test-space setup.
- **Test data resets on container recreate**: `/app/data` is container-local (no
  volume), so recreating the container resets `rsvp.json` to the 3 seed events
  with no RSVPs. Treat test-space RSVPs as ephemeral.
- **Contract tests**: `test/deploy-contract.test.js` statically asserts the
  Dockerfile and compose contract (base image, user, copy list, port, CMD, exact
  image/restart policy, environment, Traefik labels, and healthcheck timing)
  without invoking Docker. Run it with `npm test`.

---

_Original AWS/Lambda build notes (kept for reference):_

🎉 Simple AWS Full-Stack app

A simple AWS powered app to manage events and reservations . 
URL : https://staging.dshhu0sa2qcy3.amplifyapp.com

## 🚀 Goal

The goal was to build a fully functionning app with a FE in just HTML/JS and a back end with Lambda Functions.
Data layer uses MySQL RDS and NoSQL DynamoDB.
Routing uses API gateway 
Site storage uses S3 buckets , amplify , CloudFront . 


## 🚀 My miscellaneous notes

- First thing create a budget control in AWS to make sure we stay in free tier
- set the daatabse with RDS : 
    events-rsvp-db : mysql:
```
    create events table
    CREATE TABLE events(
        event_id VARCHAR(64) PRIMARY KEY, 
        title VARCHAR(200) NOT NULL, 
        description TEXT,
        start_at DATETIME NOT NULL,
        venue VARCHAR(200),
        banner_url VARCHAR(300),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
Inserting Sample Data:

INSERT INTO events (event_id, title, description, start_at, venue, banner_url)
VALUES
(
  'aws-meetup-manila-2025',
  'AWS User Group Manila Monthly Meetup 2025',
  'Join fellow builders for lightning talks, live demos, and networking with AWS enthusiasts in Manila.',
  '2025-10-18 18:00:00',
  'AWS PH Office, Bonifacio Global City',
  ''
),
(
  'aws-buildercards-tournament-2025',
  'AWS BuilderCards Tournament 2025',
  'Learn all about AWS BuilderCards.',
  '2025-11-08 17:00:00',
  'AWS PH Office, Bonifacio Global City',
  ''
),
(
  'aws-community-day-ph-2025',
  'AWS Community Day Philippines 2025',
  'The biggest gathering of AWS builders, user group leaders, and cloud enthusiasts in the Philippines — featuring talks, demos, and community showcases.',
  '2025-11-30 09:00:00',
  'AWS PH Office, Bonifacio Global City',
  ''
);
```
Create Lambda handler and API gateway

Create Dynamo db take with a PK and SK

in AWS create the DynamoDB table
Create the lamda code , update and deploy 

get all events
curl --location 'https://xxxxxx.execute-api.ca-central-1.amazonaws.com/events'

get events by ID 
curl --location 'https://xxxxxx.execute-api.ca-central-1.amazonaws.com/event/aws-meetup-manila-2025'

create bucket for static site / upload files

set cloudfront : no access , use amplify to get https
so use https://staging.dshhu0sa2qcy3.amplifyapp.com
