import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = 'dev-fullstack-rsvp-app';

function readRepoFile(relativePath) {
  return readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

function indentOf(line) {
  return line.match(/^ */)[0].length;
}

/**
 * Returns the lines nested under the line at `startIndex`, stopping at the
 * next non-blank line with indentation <= the parent's indentation.
 * Blank lines are skipped and the returned lines are trimmed on both ends.
 */
function nestedLines(lines, startIndex) {
  const parentIndent = indentOf(lines[startIndex]);
  const result = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (indentOf(line) <= parentIndent) break;
    result.push(line.trim());
  }
  return result;
}

function findLineIndex(lines, predicate, description) {
  const index = lines.findIndex(predicate);
  assert.notEqual(index, -1, description);
  return index;
}

function findNestedBlockStart(lines, parentIndex, key) {
  const parentIndent = indentOf(lines[parentIndex]);
  for (let i = parentIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (indentOf(line) <= parentIndent) break;
    if (line.trim() === key) return i;
  }
  return -1;
}

function parseCompose() {
  const text = readRepoFile('docker-compose.yml');
  const lines = text.split('\n').map((line) => line.trimEnd());

  const servicesIndex = findLineIndex(
    lines,
    (line) => line.trim() === 'services:' && indentOf(line) === 0,
    'docker-compose.yml must define a top-level services block',
  );
  const appStart = findNestedBlockStart(lines, servicesIndex, 'app:');
  assert.notEqual(appStart, -1, 'docker-compose.yml must define service "app"');
  const appLines = nestedLines(lines, appStart);

  return { text, lines, appLines };
}

test('Dockerfile satisfies the deploy contract', () => {
  const dockerfile = readRepoFile('Dockerfile');
  const instructions = dockerfile
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

  const findInstruction = (pattern, description) => {
    const rule = pattern instanceof RegExp ? pattern : new RegExp(pattern);
    assert.ok(
      instructions.some((line) => rule.test(line)),
      `Dockerfile must ${description}`,
    );
  };

  findInstruction(/^FROM node:24-alpine$/, 'use FROM node:24-alpine');
  findInstruction(/^WORKDIR \/app$/, 'set WORKDIR /app');
  findInstruction(
    /^COPY package\*\.json \.\/?$/,
    'copy package*.json into the image',
  );
  findInstruction(/^RUN npm ci --omit=dev$/, 'install production dependencies with npm ci --omit=dev');

  const copyInstructions = instructions.filter((line) => line.startsWith('COPY '));
  for (const required of [
    'server.js',
    'index.js',
    'utils.js',
    'lib/',
    'data/',
    'index.html',
    'app.js',
    'events.js',
    'style.css',
  ]) {
    assert.ok(
      copyInstructions.some((line) => line.split(/\s+/).includes(required)),
      `Dockerfile must COPY ${required}`,
    );
  }

  const runInstructions = instructions
    .filter((line) => line.startsWith('RUN '))
    .join('\n');
  assert.match(
    runInstructions,
    /mkdir -p \/app\/data/,
    'Dockerfile must create /app/data',
  );
  assert.match(
    runInstructions,
    /chown(?: -R)? node:node \/app\/data/,
    'Dockerfile must make /app/data writable by the node user',
  );

  const userLines = instructions.filter((line) => line.startsWith('USER '));
  assert.ok(userLines.length > 0, 'Dockerfile must set USER node');
  assert.equal(
    userLines[userLines.length - 1],
    'USER node',
    'Dockerfile must run the app as USER node',
  );

  findInstruction(/^ENV PORT=3000$/, 'set ENV PORT=3000');
  findInstruction(/^EXPOSE 3000$/, 'expose port 3000');

  const cmdLines = instructions.filter((line) => line.startsWith('CMD '));
  assert.equal(cmdLines.length, 1, 'Dockerfile must define exactly one CMD');
  assert.match(
    cmdLines[0],
    /^CMD \["node", "server\.js"\]$/,
    'Dockerfile must use CMD ["node", "server.js"]',
  );

  assert.ok(
    instructions.indexOf('USER node') < instructions.findIndex((line) => line.startsWith('CMD ')),
    'Dockerfile must switch to USER node before CMD',
  );
});

test('docker-compose.yml declares the contract image, build context and restart policy', () => {
  const compose = parseCompose();
  const appLines = compose.appLines;

  assert.ok(
    appLines.includes(`image: slimlight/${PROJECT}:\${IMAGE_TAG:-dev}`),
    `docker-compose.yml must use image slimlight/${PROJECT}:\${IMAGE_TAG:-dev}`,
  );
  assert.ok(
    appLines.includes('build: .'),
    'docker-compose.yml must build from the repository root with "build: ."',
  );
  assert.ok(
    appLines.includes('restart: unless-stopped'),
    'docker-compose.yml must set "restart: unless-stopped"',
  );

  for (const variable of [
    '${IMAGE_TAG:-dev}',
    '${COMPOSE_PROJECT_NAME}',
    '${TEST_HOST}',
    '${TEST_AUTH}',
  ]) {
    assert.ok(
      compose.text.includes(variable),
      `docker-compose.yml must consume ${variable}`,
    );
  }
});

test('docker-compose.yml passes runtime configuration to the app', () => {
  const compose = parseCompose();
  const envIndex = findLineIndex(
    compose.lines,
    (line) => line.trim() === 'environment:' && indentOf(line) > 0,
    'service app must define an environment block',
  );
  const envLines = nestedLines(compose.lines, envIndex);

  for (const expected of [
    'PORT: 3000',
    'IMAGE_TAG: ${IMAGE_TAG:-dev}',
    'API_BASE_URL: ${API_BASE_URL:-}',
    'USE_AWS: ${USE_AWS:-false}',
    'DATA_FILE: /app/data/rsvp.json',
  ]) {
    assert.ok(
      envLines.includes(expected),
      `service app environment must include "${expected}"`,
    );
  }
});

test('docker-compose.yml uses the exact Traefik label contract', () => {
  const compose = parseCompose();
  const labelsIndex = findLineIndex(
    compose.lines,
    (line) => line.trim() === 'labels:' && indentOf(line) > 0,
    'service app must define a labels block',
  );
  const labelLines = nestedLines(compose.lines, labelsIndex);
  assert.ok(labelLines.length > 0, 'service app labels must not be empty');

  const labels = labelLines.map((line) => {
    assert.ok(line.startsWith('- '), `label entry must be a YAML list item: ${line}`);
    return line.slice(2);
  });

  assert.deepEqual(labels, [
    'traefik.enable=true',
    'traefik.http.routers.${COMPOSE_PROJECT_NAME}.rule=Host(`${TEST_HOST}`)',
    'traefik.http.routers.${COMPOSE_PROJECT_NAME}.entrypoints=websecure',
    'traefik.http.routers.${COMPOSE_PROJECT_NAME}.tls.certresolver=letsencrypt',
    'traefik.http.routers.${COMPOSE_PROJECT_NAME}.middlewares=${COMPOSE_PROJECT_NAME}-auth',
    'traefik.http.routers.${COMPOSE_PROJECT_NAME}-http.rule=Host(`${TEST_HOST}`)',
    'traefik.http.routers.${COMPOSE_PROJECT_NAME}-http.entrypoints=web',
    'traefik.http.routers.${COMPOSE_PROJECT_NAME}-http.middlewares=${COMPOSE_PROJECT_NAME}-redirect',
    'traefik.http.middlewares.${COMPOSE_PROJECT_NAME}-redirect.redirectscheme.scheme=https',
    'traefik.http.middlewares.${COMPOSE_PROJECT_NAME}-auth.basicauth.users=${TEST_AUTH}',
    'traefik.http.services.${COMPOSE_PROJECT_NAME}.loadbalancer.server.port=3000',
  ]);
});

test('docker-compose.yml healthcheck matches the deploy contract', () => {
  const compose = parseCompose();
  const healthIndex = findLineIndex(
    compose.lines,
    (line) => line.trim() === 'healthcheck:' && indentOf(line) > 0,
    'service app must define a healthcheck block',
  );
  const healthLines = nestedLines(compose.lines, healthIndex);

  const testEntry = healthLines.find((line) => line.startsWith('test:'));
  assert.ok(testEntry, 'healthcheck must define test');

  let command;
  try {
    command = JSON.parse(testEntry.slice('test:'.length).trim());
  } catch (err) {
    assert.fail(`healthcheck.test must be a JSON-style command list: ${err.message}`);
  }
  assert.deepEqual(command, [
    'CMD',
    'wget',
    '-qO-',
    'http://127.0.0.1:3000/health',
  ]);

  assert.ok(healthLines.includes('interval: 5s'), 'healthcheck interval must be 5s');
  assert.ok(healthLines.includes('timeout: 2s'), 'healthcheck timeout must be 2s');
  assert.ok(healthLines.includes('retries: 12'), 'healthcheck retries must be 12');
});
