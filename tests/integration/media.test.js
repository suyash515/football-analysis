// V02–V05, S02 — media import pipeline, cache, restart survival, byte ranges, upload fallback.
// Google Drive HTTP is mocked (deterministic); see scripts/drive-smoke-test.js for the live check (V06).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buildApp } from '../../src/app.js';
import { connectMongo } from '../../src/repositories/db.js';
import { createTestApp, ensureFixtures, mockTransport, fileResponse, waitForMedia, multipartPayload, testConfig, setupMatch } from '../helpers.js';

const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const link = (id = ID) => `https://drive.google.com/file/d/${id}/view?usp=sharing`;
let fx;
let route = () => ({ status: 404, body: '' });
const transport = mockTransport((url, n, opts) => route(url, n, opts));
let ctx;

before(async () => {
  fx = ensureFixtures();
  ctx = await createTestApp({ driveTransport: transport, env: { MAX_VIDEO_BYTES: String(400 * 1024 * 1024), MAX_CACHE_BYTES: String(2 * 1024 ** 3) } });
});
after(async () => ctx.close());

test('V02: Drive import streams to disk with progress, validates with ffprobe and serves the cached file', async () => {
  route = () => fileResponse(fx.mp4);
  const r = await ctx.api('POST', '/api/media/imports', { url: link() });
  assert.equal(r.status, 202);
  assert.equal(r.body.media.status, 'queued');
  assert.ok(!JSON.stringify(r.body).includes('usercontent'), 'no upstream URL exposed');
  const m = await waitForMedia(ctx.api, r.body.media._id);
  assert.equal(m.status, 'ready', JSON.stringify(m.error));
  assert.equal(m.sizeBytes, fs.statSync(fx.mp4).size);
  assert.equal(m.bytesReceived, m.sizeBytes);
  assert.equal(m.totalBytes, m.sizeBytes);
  assert.equal(m.codecs.video, 'h264');
  assert.ok(Math.abs(m.durationMs - 20000) < 200);
  assert.ok(m.verified);
  const files = fs.readdirSync(ctx.config.mediaCacheDir);
  assert.deepEqual(files, [`${m._id}.mp4`], 'only the final file remains (no .part)');

  // Reuse the ready cache for the same source unless reimport is requested.
  const again = await ctx.api('POST', '/api/media/imports', { url: `https://drive.google.com/open?id=${ID}` });
  assert.equal(again.status, 200);
  assert.equal(again.body.reused, true);
  assert.equal(again.body.media._id, m._id);
});

test('V02: large transfer without Content-Length is streamed with bounded memory', async () => {
  // 300 MiB: a real faststart MP4 followed by padding, delivered in 1 MiB chunks without Content-Length.
  const head = fs.readFileSync(fx.mp4);
  const total = 300 * 1024 * 1024;
  const chunk = Buffer.alloc(1024 * 1024);
  route = () => ({
    status: 200,
    headers: { 'content-type': 'application/octet-stream' },
    body: () => Readable.from((function* gen() {
      yield head;
      for (let sent = head.length; sent < total; sent += chunk.length) yield chunk;
    })()),
  });
  global.gc?.();
  const rssBefore = process.memoryUsage().rss;
  let peak = rssBefore;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
  const r = await ctx.api('POST', '/api/media/imports', { url: link('1LargeFileIdForStreamingTest00'), reimport: true });
  const m = await waitForMedia(ctx.api, r.body.media._id, undefined, 120000);
  clearInterval(timer);
  assert.equal(m.status, 'ready', JSON.stringify(m.error));
  assert.ok(m.sizeBytes >= total);
  const growthMb = (peak - rssBefore) / 1048576;
  assert.ok(growthMb < 150, `RSS grew ${growthMb.toFixed(1)} MiB while streaming 300 MiB`);
  await ctx.api('DELETE', `/api/media/${m._id}/cache`);
});

test('V03: interrupted transfer, over-limit size, HTML body and unsupported codec fail without serving content', async () => {
  // Interrupted mid-stream.
  route = () => ({
    status: 200,
    headers: { 'content-type': 'video/mp4', 'content-length': String(10 * 1024 * 1024) },
    body: () => Readable.from((async function* gen() {
      yield fs.readFileSync(fx.mp4).subarray(0, 65536);
      throw new Error('socket hang up');
    })()),
  });
  let r = await ctx.api('POST', '/api/media/imports', { url: link('1InterruptedTransferId0001') });
  let m = await waitForMedia(ctx.api, r.body.media._id);
  assert.equal(m.status, 'failed');
  assert.equal(m.error.code, 'INTERRUPTED_TRANSFER');
  assert.equal(m.retryable, true);
  const content = await ctx.api('GET', `/api/media/${m._id}/content`);
  assert.equal(content.status, 409);
  assert.ok(!fs.readdirSync(ctx.config.mediaCacheDir).some((f) => f.endsWith('.part')));

  // Truncated: fewer bytes than Content-Length.
  route = () => ({ status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(fs.statSync(fx.mp4).size + 100) }, body: () => fs.createReadStream(fx.mp4) });
  r = await ctx.api('POST', '/api/media/imports', { url: link('1TruncatedTransferId00001') });
  m = await waitForMedia(ctx.api, r.body.media._id);
  assert.equal(m.error.code, 'INCOMPLETE_TRANSFER');

  // Declared size over the per-video limit → rejected before download.
  route = () => ({ status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(5 * 1024 ** 3) }, body: () => fs.createReadStream(fx.mp4) });
  r = await ctx.api('POST', '/api/media/imports', { url: link('1OverLimitDeclaredId00001') });
  m = await waitForMedia(ctx.api, r.body.media._id);
  assert.equal(m.error.code, 'FILE_TOO_LARGE');

  // HTML served with a media content type.
  route = () => ({ status: 200, headers: { 'content-type': 'application/octet-stream' }, body: '<!DOCTYPE html><html><body>Sign in</body></html>' });
  r = await ctx.api('POST', '/api/media/imports', { url: link('1HtmlDisguisedAsVideo0001') });
  m = await waitForMedia(ctx.api, r.body.media._id);
  assert.equal(m.error.code, 'DRIVE_HTML_RESPONSE');

  // Denied access (sign-in redirect).
  route = () => ({ status: 302, headers: { location: 'https://accounts.google.com/ServiceLogin' } });
  r = await ctx.api('POST', '/api/media/imports', { url: link('1PrivateFileNeedsSignIn01') });
  m = await waitForMedia(ctx.api, r.body.media._id);
  assert.equal(m.error.code, 'DRIVE_ACCESS_DENIED');

  // Quota page.
  route = () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>Too many users have viewed or downloaded this file recently.</html>' });
  r = await ctx.api('POST', '/api/media/imports', { url: link('1QuotaExceededFileId00001') });
  m = await waitForMedia(ctx.api, r.body.media._id);
  assert.equal(m.error.code, 'DRIVE_QUOTA_EXCEEDED');
  assert.equal(m.retryable, true);

  if (fx.hevc) {
    route = () => fileResponse(fx.hevc);
    r = await ctx.api('POST', '/api/media/imports', { url: link('1HevcUnsupportedCodec0001') });
    m = await waitForMedia(ctx.api, r.body.media._id);
    assert.equal(m.error.code, 'UNSUPPORTED_CODEC');
  }
  assert.ok(!fs.readdirSync(ctx.config.mediaCacheDir).some((f) => f.endsWith('.part')));
});

test('V03: over-limit download without Content-Length is stopped at the limit', async () => {
  const small = await createTestApp({ driveTransport: mockTransport(() => ({ status: 200, headers: { 'content-type': 'video/mp4' }, body: () => fs.createReadStream(fx.mp4) })), env: { MAX_VIDEO_BYTES: '100000', MAX_CACHE_BYTES: '1000000' } });
  try {
    const r = await small.api('POST', '/api/media/imports', { url: link() });
    const m = await waitForMedia(small.api, r.body.media._id);
    assert.equal(m.error.code, 'FILE_TOO_LARGE');
    assert.ok(m.bytesReceived <= 100000 + 65536);
  } finally {
    await small.close();
  }
});

test('MKV (H.264/AAC) is remuxed to MP4 without changing duration', async () => {
  route = () => fileResponse(fx.mkv, { type: 'video/x-matroska' });
  const r = await ctx.api('POST', '/api/media/imports', { url: link('1MatroskaRemuxFileId00001') });
  const m = await waitForMedia(ctx.api, r.body.media._id);
  assert.equal(m.status, 'ready', JSON.stringify(m.error));
  assert.equal(m.remuxed, true);
  assert.ok(Math.abs(m.durationMs - 20000) < 200);
});

test('cancel and retry: canceled import stops; retry downloads again', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  route = () => ({
    status: 200,
    headers: { 'content-type': 'video/mp4' },
    body: (opts) => Readable.from((async function* gen() {
      yield fs.readFileSync(fx.mp4).subarray(0, 1024);
      await Promise.race([gate, new Promise((res) => opts.signal?.addEventListener('abort', res))]);
      yield fs.readFileSync(fx.mp4).subarray(1024);
    })()),
  });
  const r = await ctx.api('POST', '/api/media/imports', { url: link('1CancelRetryFileId0000001') });
  await waitForMedia(ctx.api, r.body.media._id, ['downloading']);
  const c = await ctx.api('POST', `/api/media/${r.body.media._id}/cancel`);
  assert.equal(c.status, 200);
  assert.equal(c.body.status, 'canceled');
  release();
  await ctx.app.mediaService.whenIdle();
  assert.equal((await ctx.api('GET', `/api/media/${r.body.media._id}`)).body.status, 'canceled');
  route = () => fileResponse(fx.mp4);
  const rt = await ctx.api('POST', `/api/media/${r.body.media._id}/retry`);
  assert.equal(rt.status, 200);
  assert.equal(rt.body.attempt, 2);
  const m = await waitForMedia(ctx.api, r.body.media._id);
  assert.equal(m.status, 'ready');
});

test('V04: GET/HEAD byte ranges return correct status, headers and bytes', async () => {
  const up = multipartPayload('file', 'match.mp4', fs.readFileSync(fx.mp4));
  const u = await ctx.app.inject({ method: 'POST', url: '/api/media/uploads', payload: up.payload, headers: { ...up.headers, 'x-csrf-token': ctx.csrf } });
  assert.equal(u.statusCode, 201, u.body);
  const id = u.json().media._id;
  const bytes = fs.readFileSync(fx.mp4);
  const size = bytes.length;
  const url = `/api/media/${id}/content`;

  let r = await ctx.app.inject({ method: 'GET', url, headers: { range: 'bytes=0-1023' } });
  assert.equal(r.statusCode, 206);
  assert.equal(r.headers['content-range'], `bytes 0-1023/${size}`);
  assert.equal(Number(r.headers['content-length']), 1024);
  assert.equal(r.headers['accept-ranges'], 'bytes');
  assert.equal(r.headers['content-type'], 'video/mp4');
  assert.ok(!r.headers['content-encoding']);
  assert.ok(r.rawPayload.equals(bytes.subarray(0, 1024)));

  r = await ctx.app.inject({ method: 'GET', url, headers: { range: `bytes=${size - 100}-` } });
  assert.equal(r.statusCode, 206);
  assert.ok(r.rawPayload.equals(bytes.subarray(size - 100)));

  r = await ctx.app.inject({ method: 'GET', url, headers: { range: 'bytes=-500' } });
  assert.equal(r.statusCode, 206);
  assert.equal(r.headers['content-range'], `bytes ${size - 500}-${size - 1}/${size}`);
  assert.ok(r.rawPayload.equals(bytes.subarray(size - 500)));

  r = await ctx.app.inject({ method: 'GET', url, headers: { range: `bytes=${size}-` } });
  assert.equal(r.statusCode, 416);
  assert.equal(r.headers['content-range'], `bytes */${size}`);

  r = await ctx.app.inject({ method: 'GET', url, headers: { range: 'bytes=0-1,5-9' } });
  assert.equal(r.statusCode, 200, 'multi-range ignored → full response');
  assert.equal(r.rawPayload.length, size);

  r = await ctx.app.inject({ method: 'GET', url });
  assert.equal(r.statusCode, 200);
  assert.equal(Number(r.headers['content-length']), size);
  assert.ok(r.rawPayload.equals(bytes));

  r = await ctx.app.inject({ method: 'HEAD', url, headers: { range: 'bytes=0-1023' } });
  assert.equal(r.statusCode, 206);
  assert.equal(Number(r.headers['content-length']), 1024);
  assert.equal(r.rawPayload.length, 0, 'HEAD transfers no body');

  r = await ctx.app.inject({ method: 'HEAD', url });
  assert.equal(r.statusCode, 200);
  assert.equal(Number(r.headers['content-length']), size);
  assert.equal(r.rawPayload.length, 0);

  r = await ctx.app.inject({ method: 'GET', url: '/api/media/..%2F..%2Fetc%2Fpasswd/content' });
  assert.equal(r.statusCode, 400, 'path traversal rejected by id validation');
  assert.equal(ctx.app.mediaService.activeStreams.size, 0, 'streams released');
});

test('V05: local upload fallback accepts MP4 and rejects HTML/executables', async () => {
  let up = multipartPayload('file', 'page.html', Buffer.from('<html></html>'), 'text/html');
  let r = await ctx.app.inject({ method: 'POST', url: '/api/media/uploads', payload: up.payload, headers: { ...up.headers, 'x-csrf-token': ctx.csrf } });
  assert.equal(r.statusCode, 422);
  up = multipartPayload('file', 'fake.mp4', Buffer.from('<!DOCTYPE html><html>evil</html>'), 'video/mp4');
  r = await ctx.app.inject({ method: 'POST', url: '/api/media/uploads', payload: up.payload, headers: { ...up.headers, 'x-csrf-token': ctx.csrf } });
  assert.equal(r.statusCode, 422);
  assert.equal(r.json().error.code, 'DRIVE_HTML_RESPONSE');
  up = multipartPayload('file', 'virus.mp4', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100)]), 'video/mp4');
  r = await ctx.app.inject({ method: 'POST', url: '/api/media/uploads', payload: up.payload, headers: { ...up.headers, 'x-csrf-token': ctx.csrf } });
  assert.equal(r.statusCode, 422);
  assert.ok(!fs.readdirSync(ctx.config.mediaCacheDir).some((f) => f.endsWith('.part')));
});

test('remove cache keeps metadata and tags; content then unavailable; Drive media can be re-imported', async () => {
  route = () => fileResponse(fx.mp4);
  const r = await ctx.api('POST', '/api/media/imports', { url: link('1RemoveCacheFileId0000001') });
  const m = await waitForMedia(ctx.api, r.body.media._id);
  const { match } = await setupMatch(ctx.api, { mediaId: m._id, firstPeriodStart: 0 });
  await ctx.api('POST', `/api/matches/${match._id}/events`, { actionCode: 'goal', direction: 'F', rawVideoMs: 5000 });
  const del = await ctx.api('DELETE', `/api/media/${m._id}/cache`);
  assert.equal(del.status, 200);
  assert.equal(del.body.status, 'removed');
  assert.equal((await ctx.api('GET', `/api/media/${m._id}/content`)).status, 409);
  const mm = await ctx.api('GET', `/api/matches/${match._id}`);
  assert.equal(mm.body.timeline.length, 1, 'tags retained');
  await ctx.api('POST', `/api/media/${m._id}/retry`);
  assert.equal((await waitForMedia(ctx.api, m._id)).status, 'ready');
});

test('S02: tagging API stays responsive during a slow import', async () => {
  route = () => ({
    status: 200,
    headers: { 'content-type': 'video/mp4' },
    body: () => Readable.from((async function* gen() {
      const buf = fs.readFileSync(fx.mp4);
      for (let i = 0; i < buf.length; i += 16384) {
        await new Promise((res) => setTimeout(res, 5));
        yield buf.subarray(i, i + 16384);
      }
    })()),
  });
  const r = await ctx.api('POST', '/api/media/imports', { url: link('1SlowImportResponsive00001') });
  const { match } = await setupMatch(ctx.api, { firstPeriodStart: 0 });
  const times = [];
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now();
    const e = await ctx.api('POST', `/api/matches/${match._id}/events`, { actionCode: 'pass_successful', direction: 'F', rawVideoMs: 2000 + i * 100 });
    times.push(performance.now() - t0);
    assert.equal(e.status, 201);
  }
  const during = (await ctx.api('GET', `/api/media/${r.body.media._id}`)).body.status;
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95) - 1];
  assert.ok(p95 < 200, `p95 tagging latency ${p95.toFixed(1)} ms during import (${during})`);
  await waitForMedia(ctx.api, r.body.media._id);
});

test('V02/P01: cached media survives restart; interrupted imports become retryable failures and stale .part files are removed', async () => {
  const config = testConfig();
  const mongo = await connectMongo(config.mongodbUri);
  try {
    let app = await buildApp({ config, mongo, driveTransport: mockTransport(() => fileResponse(fx.mp4)) });
    const csrf = (await app.inject({ method: 'GET', url: '/api/auth/session' })).json().csrfToken;
    const r = await app.inject({ method: 'POST', url: '/api/media/imports', payload: { url: link() }, headers: { 'x-csrf-token': csrf } });
    const id = r.json().media._id;
    await app.mediaService.whenIdle();
    assert.equal((await app.inject({ method: 'GET', url: `/api/media/${id}` })).json().status, 'ready');
    // Simulate a crash mid-import of a second file.
    const { ObjectId } = await import('mongodb');
    const ghost = new ObjectId();
    await mongo.db.collection('media').insertOne({ _id: ghost, sourceType: 'drive', drive: { fileId: 'x' }, status: 'downloading', createdAt: new Date() });
    fs.writeFileSync(path.join(config.mediaCacheDir, `${ghost}.part`), 'partial');
    await app.close();

    app = await buildApp({ config, mongo, driveTransport: mockTransport(() => ({ status: 500 })) });
    const ready = await app.inject({ method: 'GET', url: `/api/media/${id}/content`, headers: { range: 'bytes=0-15' } });
    assert.equal(ready.statusCode, 206, 'playable after restart without re-downloading');
    const g = (await app.inject({ method: 'GET', url: `/api/media/${ghost}` })).json();
    assert.equal(g.status, 'failed');
    assert.equal(g.error.code, 'INTERRUPTED');
    assert.equal(g.retryable, true);
    assert.ok(!fs.existsSync(path.join(config.mediaCacheDir, `${ghost}.part`)));
    await app.close();
  } finally {
    await mongo.db.dropDatabase();
    await mongo.client.close();
    fs.rmSync(config.mediaCacheDir, { recursive: true, force: true });
  }
});
