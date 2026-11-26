// V01, V03, V04 (parsing), S01 — Drive URL parsing, SSRF guard, download adapter (mocked HTTP), range parsing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDriveUrl, buildDownloadUrl, canonicalShareUrl } from '../../src/services/media/driveUrl.js';
import { assertAllowedUrl, isBlockedAddress, guardedLookup, isAllowedHost } from '../../src/services/media/netGuard.js';
import { openDriveDownload, parseConfirmForm, classifyHtml } from '../../src/services/media/driveAdapter.js';
import { sniffLeadingBytes } from '../../src/services/media/probe.js';
import { parseRange } from '../../src/lib/range.js';
import { mockTransport } from '../helpers.js';

const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz012345';

test('V01: parses common public Drive link shapes and resource keys without credentials', () => {
  assert.deepEqual(parseDriveUrl(`https://drive.google.com/file/d/${ID}/view?usp=sharing`), { fileId: ID, resourceKey: null });
  assert.deepEqual(parseDriveUrl(`https://drive.google.com/file/d/${ID}/view?resourcekey=0-abcDEF_12`), { fileId: ID, resourceKey: '0-abcDEF_12' });
  assert.deepEqual(parseDriveUrl(`https://drive.google.com/open?id=${ID}`), { fileId: ID, resourceKey: null });
  assert.deepEqual(parseDriveUrl(`https://drive.google.com/uc?id=${ID}&export=download`), { fileId: ID, resourceKey: null });
  assert.deepEqual(parseDriveUrl(`https://drive.usercontent.google.com/download?id=${ID}&export=download`), { fileId: ID, resourceKey: null });
  assert.deepEqual(parseDriveUrl(`https://drive.google.com/file/u/0/d/${ID}/preview`).fileId, ID);
  const dl = new URL(buildDownloadUrl({ fileId: ID, resourceKey: 'rk-1' }));
  assert.equal(dl.hostname, 'drive.usercontent.google.com');
  assert.equal(dl.searchParams.get('id'), ID);
  assert.equal(dl.searchParams.get('resourcekey'), 'rk-1');
  assert.ok(!canonicalShareUrl({ fileId: ID, resourceKey: 'secret' }).includes('secret'), 'resource key excluded by default');
});

test('S01: rejects folders, Docs, other hosts, http, credentials, ports and invalid IDs', () => {
  const bad = [
    ['https://drive.google.com/drive/folders/1abcdefghijkl', 'FOLDER_NOT_SUPPORTED'],
    ['https://docs.google.com/document/d/1abcdefghijklmnop/edit', 'NOT_A_FILE'],
    ['https://docs.google.com/spreadsheets/d/1abcdefghijklmnop/edit', 'NOT_A_FILE'],
    [`https://example.com/file/d/${ID}/view`, 'UNSUPPORTED_HOST'],
    [`https://drive.google.com.evil.com/file/d/${ID}/view`, 'UNSUPPORTED_HOST'],
    [`http://drive.google.com/file/d/${ID}/view`, 'UNSUPPORTED_HOST'],
    [`https://user:pw@drive.google.com/file/d/${ID}/view`, 'INVALID_URL'],
    [`https://drive.google.com:8443/file/d/${ID}/view`, 'UNSUPPORTED_HOST'],
    ['https://drive.google.com/file/d/short/view', 'INVALID_FILE_ID'],
    ['https://drive.google.com/file/d/../../etc/passwd/view', 'INVALID_FILE_ID'],
    ['not a url', 'INVALID_URL'],
  ];
  for (const [url, code] of bad) {
    assert.throws(() => parseDriveUrl(url), (e) => e.code === code, url);
  }
});

test('S01: outbound guard allows only Google Drive hosts over HTTPS and blocks private addresses', () => {
  assert.ok(isAllowedHost('drive.usercontent.google.com'));
  assert.ok(isAllowedHost('doc-0s-8c-docs.googleusercontent.com'));
  assert.ok(!isAllowedHost('evil.com'));
  assert.ok(!isAllowedHost('googleusercontent.com.evil.com'));
  assert.throws(() => assertAllowedUrl('http://drive.google.com/x'), /HTTPS/);
  assert.throws(() => assertAllowedUrl('https://127.0.0.1/x'), /IP literal/);
  assert.throws(() => assertAllowedUrl('https://[::1]/x'), /IP literal/);
  assert.throws(() => assertAllowedUrl('https://metadata.google.internal/x'), /not an approved/);
  assert.throws(() => assertAllowedUrl('https://accounts.google.com/ServiceLogin'), (e) => e.code === 'ACCESS_DENIED');
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1']) {
    assert.ok(isBlockedAddress(ip), ip);
  }
  for (const ip of ['142.250.180.14', '2a00:1450:4009:81f::200e']) assert.ok(!isBlockedAddress(ip), ip);
});

test('S01: DNS lookup guard rejects hosts that resolve to loopback (rebinding protection)', async () => {
  await new Promise((resolve) => {
    guardedLookup('localhost', { all: true }, (err) => {
      assert.ok(err);
      assert.equal(err.code, 'BLOCKED_ADDRESS');
      resolve();
    });
  });
});

const confirmHtml = `<!DOCTYPE html><html><body><p>Google Drive can't scan this file for viruses.</p>
<form id="download-form" action="https://drive.usercontent.google.com/download" method="get">
<input type="hidden" name="id" value="${ID}"><input type="hidden" name="export" value="download">
<input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="abc-123"></form></body></html>`;

test('V03: follows the public large-file confirmation form and returns the media stream', async () => {
  const t = mockTransport((url) => {
    if (url.searchParams.get('confirm') === 't') return { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '4' }, body: Buffer.from([0, 0, 0, 0]) };
    return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: confirmHtml };
  });
  const dl = await openDriveDownload({ fileId: ID, resourceKey: null }, { transport: t });
  assert.equal(dl.totalBytes, 4);
  assert.equal(t.calls.length, 2);
  assert.equal(new URL(t.calls[1].url).searchParams.get('uuid'), 'abc-123');
  assert.match(parseConfirmForm(confirmHtml, 'https://drive.google.com/'), /confirm=t/);
});

test('V03: follows allowed redirects; rejects redirects to unapproved hosts, sign-in pages and loops', async () => {
  const ok = mockTransport((url, n) => (n === 1
    ? { status: 302, headers: { location: 'https://doc-0k-2c-docs.googleusercontent.com/docs/x?e=download' } }
    : { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: 'data' }));
  assert.equal((await openDriveDownload({ fileId: ID }, { transport: ok })).totalBytes, null);

  const evil = mockTransport(() => ({ status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } }));
  await assert.rejects(openDriveDownload({ fileId: ID }, { transport: evil }), (e) => e.code === 'BLOCKED_REDIRECT');
  assert.equal(evil.calls.length, 1, 'private redirect target is never requested');

  const other = mockTransport(() => ({ status: 302, headers: { location: 'https://example.com/video.mp4' } }));
  await assert.rejects(openDriveDownload({ fileId: ID }, { transport: other }), (e) => e.code === 'BLOCKED_REDIRECT');

  const signin = mockTransport(() => ({ status: 302, headers: { location: 'https://accounts.google.com/ServiceLogin?continue=x' } }));
  await assert.rejects(openDriveDownload({ fileId: ID }, { transport: signin }), (e) => e.code === 'DRIVE_ACCESS_DENIED');

  const loop = mockTransport(() => ({ status: 302, headers: { location: 'https://drive.google.com/uc?id=x' } }));
  await assert.rejects(openDriveDownload({ fileId: ID }, { transport: loop, maxRedirects: 3 }), (e) => e.code === 'TOO_MANY_REDIRECTS');
});

test('V03: HTML quota, permission, not-found and error pages are failures, never media', async () => {
  const cases = [
    [{ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>Sorry, you can\'t view or download this file at this time. Too many users have viewed or downloaded this file recently.</html>' }, 'DRIVE_QUOTA_EXCEEDED'],
    [{ status: 403, headers: { 'content-type': 'text/html' }, body: '<html><title>Google Drive</title>You need access. Request access</html>' }, 'DRIVE_ACCESS_DENIED'],
    [{ status: 404, headers: { 'content-type': 'text/html' }, body: '<html>Sorry, the file you have requested does not exist.</html>' }, 'DRIVE_NOT_FOUND'],
    [{ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>Something else</html>' }, 'DRIVE_HTML_RESPONSE'],
    [{ status: 429, headers: {}, body: '' }, 'DRIVE_QUOTA_EXCEEDED'],
    [{ status: 503, headers: {}, body: '' }, 'UPSTREAM_ERROR'],
  ];
  for (const [resp, code] of cases) {
    await assert.rejects(openDriveDownload({ fileId: ID }, { transport: mockTransport(() => resp) }), (e) => e.code === code, code);
  }
  assert.equal(classifyHtml('<html>quota exceeded</html>', 200).retryable, true);
});

test('V03: HTML/executable content is detected by sniffing even with a media content type', () => {
  assert.equal(sniffLeadingBytes(Buffer.from('<!DOCTYPE html><html>')), 'html');
  assert.equal(sniffLeadingBytes(Buffer.from('  <html>')), 'html');
  assert.equal(sniffLeadingBytes(Buffer.from('MZ\x90\x00')), 'executable');
  const mp4 = Buffer.alloc(16);
  mp4.write('ftypisom', 4, 'latin1');
  assert.equal(sniffLeadingBytes(mp4), 'mp4');
});

test('V04: range header parsing — closed, open-ended, suffix, unsatisfiable, malformed and multi-range', () => {
  const size = 10000;
  assert.deepEqual(parseRange('bytes=0-1023', size), { type: 'range', start: 0, end: 1023 });
  assert.deepEqual(parseRange('bytes=9000-', size), { type: 'range', start: 9000, end: 9999 });
  assert.deepEqual(parseRange('bytes=-500', size), { type: 'range', start: 9500, end: 9999 });
  assert.deepEqual(parseRange('bytes=-20000', size), { type: 'range', start: 0, end: 9999 });
  assert.deepEqual(parseRange('bytes=0-999999', size), { type: 'range', start: 0, end: 9999 });
  assert.deepEqual(parseRange('bytes=10000-', size), { type: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=-0', size), { type: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=0-1,5-9', size), { type: 'full' });
  assert.deepEqual(parseRange('items=0-1', size), { type: 'full' });
  assert.deepEqual(parseRange('bytes=5-1', size), { type: 'full' });
  assert.deepEqual(parseRange(undefined, size), { type: 'full' });
});
