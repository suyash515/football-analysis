// V06 manual smoke test against a REAL public Google Drive video (not part of CI).
// Usage: npm run smoke:drive -- "https://drive.google.com/file/d/FILE_ID/view" [--keep]
// Imports through the real anonymous adapter into a temporary cache, then performs range reads and
// decodes frames near the beginning/middle/end. Results are written to data/smoke-results/<timestamp>.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildConfig, loadDotEnv } from '../src/config.js';
import { buildApp } from '../src/app.js';

loadDotEnv();
const url = process.argv[2];
if (!url) {
  console.error('Usage: npm run smoke:drive -- "<public Google Drive file link>" [--keep]');
  process.exit(2);
}
const keep = process.argv.includes('--keep');
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-smoke-'));
const config = buildConfig({ ...process.env, HOST: '127.0.0.1', PORT: '0', AUTH_ENABLED: 'false', MEDIA_CACHE_DIR: cacheDir, MONGODB_URI: process.env.SMOKE_MONGODB_URI || 'mongodb://localhost:27017/football_analysis_smoke', LOG_LEVEL: 'warn' });
const app = await buildApp({ config });
await app.listen({ host: '127.0.0.1', port: 0 });
const base = `http://127.0.0.1:${app.server.address().port}`;
const result = { startedAt: new Date().toISOString(), steps: [] };
const step = (name, data) => {
  result.steps.push({ name, ...data });
  console.log(`- ${name}:`, JSON.stringify(data));
};

try {
  const csrf = (await (await fetch(`${base}/api/auth/session`)).json()).csrfToken;
  const t0 = Date.now();
  const r = await fetch(`${base}/api/media/imports`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify({ url, reimport: true }) });
  const created = await r.json();
  if (!r.ok) throw new Error(`import rejected: ${JSON.stringify(created)}`);
  const id = created.media._id;
  let m;
  let lastLog = 0;
  let peakRss = 0;
  for (;;) {
    m = await (await fetch(`${base}/api/media/${id}`)).json();
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    if (Date.now() - lastLog > 5000) {
      lastLog = Date.now();
      console.log(`  ${m.status} ${(m.bytesReceived / 1048576).toFixed(1)} MiB${m.totalBytes ? ` / ${(m.totalBytes / 1048576).toFixed(1)} MiB` : ''}`);
    }
    if (['ready', 'failed', 'canceled'].includes(m.status)) break;
    await new Promise((res) => setTimeout(res, 1000));
  }
  step('import', { status: m.status, error: m.error, sizeBytes: m.sizeBytes, durationMs: m.durationMs, codecs: m.codecs, seconds: (Date.now() - t0) / 1000, peakRssMiB: Math.round(peakRss / 1048576) });
  if (m.status !== 'ready') throw new Error(`import ${m.status}: ${m.error?.code}`);

  const content = `${base}/api/media/${id}/content`;
  for (const frac of [0, 0.5, 0.999]) {
    const start = Math.floor(m.sizeBytes * frac);
    const t = Date.now();
    const res = await fetch(content, { headers: { range: `bytes=${start}-${start + 65535}` } });
    const buf = Buffer.from(await res.arrayBuffer());
    step(`range@${frac}`, { status: res.status, contentRange: res.headers.get('content-range'), bytes: buf.length, ms: Date.now() - t });
  }
  if (m.durationMs) {
    for (const frac of [0.01, 0.5, 0.98]) {
      const sec = ((m.durationMs * frac) / 1000).toFixed(2);
      try {
        execFileSync(config.ffmpegPath, ['-v', 'error', '-ss', sec, '-i', content, '-frames:v', '1', '-f', 'null', '-'], { timeout: 60000 });
        step(`decode@${sec}s`, { ok: true });
      } catch (e) {
        step(`decode@${sec}s`, { ok: false, error: String(e.message).slice(0, 200) });
      }
    }
  }
  step('playback-rates', { note: 'Rates 0.25–2x are applied by the browser via video.playbackRate; verify manually in the workspace or with the Playwright suite.' });
  result.outcome = 'passed';
} catch (e) {
  result.outcome = 'failed';
  result.error = e.message;
  console.error(`Smoke test failed: ${e.message}`);
} finally {
  result.finishedAt = new Date().toISOString();
  const outDir = path.resolve('data/smoke-results');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(`Results written to ${out}`);
  await app.close();
  if (!keep) fs.rmSync(cacheDir, { recursive: true, force: true });
  process.exit(result.outcome === 'passed' ? 0 : 1);
}
