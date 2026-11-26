// Shared test helpers: test configuration, isolated MongoDB database per test file, fixtures, mock Drive.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { buildConfig } from '../src/config.js';
import { buildApp } from '../src/app.js';
import { connectMongo } from '../src/repositories/db.js';

export const TEST_MONGO_BASE = process.env.TEST_MONGODB_URI || 'mongodb://localhost:27017';

export { ensureFixtures, FIXTURE_DIR } from './fixtures.js';

export function testConfig(overrides = {}) {
  const dbName = `football_analysis_test_${crypto.randomBytes(4).toString('hex')}`;
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-media-'));
  const env = {
    HOST: '127.0.0.1',
    PORT: '0',
    MONGODB_URI: `${TEST_MONGO_BASE}/${dbName}`,
    MEDIA_CACHE_DIR: mediaDir,
    AUTH_ENABLED: 'false',
    LOG_LEVEL: 'silent',
    NODE_ENV: 'test',
    PROGRESS_UPDATE_MS: '50',
    ...overrides,
  };
  return buildConfig(env);
}

/** Build an app against a fresh database; returns helpers bound to it. */
export async function createTestApp({ env = {}, driveTransport } = {}) {
  const config = testConfig(env);
  const mongo = await connectMongo(config.mongodbUri);
  const app = await buildApp({ config, mongo, driveTransport });
  const session = await app.inject({ method: 'GET', url: '/api/auth/session' });
  const csrf = session.json().csrfToken;
  const api = async (method, url, body, headers = {}) => {
    const res = await app.inject({
      method,
      url,
      headers: { ...(csrf ? { 'x-csrf-token': csrf } : {}), ...headers },
      ...(body !== undefined ? { payload: body } : {}),
    });
    let json = null;
    try {
      json = res.json();
    } catch {
      /* non-JSON */
    }
    return { status: res.statusCode, body: json, headers: res.headers, raw: res };
  };
  const close = async () => {
    await app.close();
    await mongo.db.dropDatabase();
    await mongo.client.close();
    fs.rmSync(config.mediaCacheDir, { recursive: true, force: true });
  };
  return { app, api, config, db: mongo.db, csrf, close };
}

/** Create a team with N players and a match with the first `size` as starters. */
export async function setupMatch(api, { size = 6, bench = 5, names, firstPeriodStart = null, correctionMs, mediaId } = {}) {
  const team = (await api('POST', '/api/teams', { name: 'Test Team' })).body;
  const total = size + bench;
  const list = names || Array.from({ length: total }, (_, i) => `Player ${i + 1}`);
  const players = [];
  for (let i = 0; i < list.length; i += 1) {
    players.push((await api('POST', '/api/players', { teamId: team._id, displayName: list[i], shirtNumber: i + 1 })).body);
  }
  const body = {
    title: 'Test Team vs Opponent',
    teamId: team._id,
    opponent: 'Opponent',
    date: '2026-11-22',
    playersOnPitch: size,
    startingLineup: players.slice(0, size).map((p) => p._id),
    substitutes: players.slice(size).map((p) => p._id),
  };
  if (correctionMs !== undefined) body.correctionMs = correctionMs;
  if (mediaId) body.mediaId = mediaId;
  if (firstPeriodStart !== null) body.firstPeriod = { startVideoMs: firstPeriodStart, initialZone: 'A' };
  const res = await api('POST', '/api/matches', body);
  if (res.status !== 201) throw new Error(`match create failed: ${JSON.stringify(res.body)}`);
  return { team, players, match: res.body, ids: players.map((p) => p._id) };
}

// ---- Mock Google Drive transport ------------------------------------------------------------

/**
 * Build a fake transport. `routes` is a function (url) => response descriptor:
 *  { status, headers, body: Buffer|string|Readable|() => Readable }.
 * Every requested URL is recorded in `calls`.
 */
export function mockTransport(route) {
  const calls = [];
  const transport = async (url, opts = {}) => {
    calls.push({ url, headers: opts.headers });
    const r = await route(new URL(url), calls.length, opts);
    if (r instanceof Error) throw r;
    let body = r.body ?? '';
    if (typeof body === 'function') body = body(opts);
    if (typeof body === 'string' || Buffer.isBuffer(body)) body = Readable.from([Buffer.from(body)]);
    return { status: r.status ?? 200, headers: r.headers ?? {}, body };
  };
  transport.calls = calls;
  return transport;
}

export function fileResponse(file, { contentLength = true, type = 'video/mp4' } = {}) {
  const size = fs.statSync(file).size;
  return {
    status: 200,
    headers: { 'content-type': type, ...(contentLength ? { 'content-length': String(size) } : {}), 'content-disposition': 'attachment; filename="match.mp4"' },
    body: () => fs.createReadStream(file),
  };
}

export async function waitForMedia(api, id, statuses = ['ready', 'failed', 'canceled'], timeoutMs = 60000) {
  const start = Date.now();
  for (;;) {
    const r = await api('GET', `/api/media/${id}`);
    if (statuses.includes(r.body.status)) return r.body;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for media (last: ${r.body.status})`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

/** Build a multipart/form-data payload for app.inject. */
export function multipartPayload(fieldName, filename, buffer, contentType = 'video/mp4') {
  const boundary = `----fa${crypto.randomBytes(8).toString('hex')}`;
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { payload: Buffer.concat([head, buffer, tail]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
