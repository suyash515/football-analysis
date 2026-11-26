// Isolated anonymous Google Drive download adapter (spec §3.1 step 2).
// Follows supported redirects and the ordinary public download-confirmation form. HTML login, permission,
// quota, warning and error pages are failures, never video bytes. Never bypasses access restrictions.
// The upstream URLs, cookies and resource keys handled here are never logged nor returned to the browser.
import { buildDownloadUrl } from './driveUrl.js';
import { assertAllowedUrl, guardedHttpsGet, NetGuardError } from './netGuard.js';

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_CONFIRM_STEPS = 2;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) FootballAnalysis/1.0';

export class ImportError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

async function readLimited(body, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) {
      body.destroy();
      break;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function drain(body) {
  if (body && typeof body.resume === 'function') body.resume();
  if (body && typeof body.destroy === 'function') setImmediate(() => body.destroy());
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/** Parse Drive's "can't scan for viruses" confirmation form → confirmed download URL, or null. */
export function parseConfirmForm(html, baseUrl) {
  const form = html.match(/<form[^>]*id="download-form"[^>]*>([\s\S]*?)<\/form>/i) || html.match(/<form[^>]*action="[^"]*\/download[^"]*"[^>]*>([\s\S]*?)<\/form>/i);
  if (form) {
    const action = form[0].match(/action="([^"]+)"/i);
    if (!action) return null;
    const url = new URL(decodeEntities(action[1]), baseUrl);
    for (const input of form[1].matchAll(/<input[^>]*type="hidden"[^>]*>/gi)) {
      const name = input[0].match(/name="([^"]+)"/i);
      const value = input[0].match(/value="([^"]*)"/i);
      if (name) url.searchParams.set(decodeEntities(name[1]), decodeEntities(value ? value[1] : ''));
    }
    return url.toString();
  }
  // Legacy flow: link with confirm=TOKEN.
  const legacy = html.match(/href="(\/uc\?export=download[^"]*confirm=[^"]+)"/i);
  if (legacy) return new URL(decodeEntities(legacy[1]), 'https://drive.google.com').toString();
  return null;
}

/** Classify a non-media HTML page into a safe error. */
export function classifyHtml(html, status) {
  const t = html.toLowerCase();
  if (/too many users have viewed or downloaded|quota (has been )?exceeded|download quota/.test(t)) {
    return new ImportError('DRIVE_QUOTA_EXCEEDED', 'Google Drive download quota exceeded for this file. Try later or upload the file locally.', { retryable: true });
  }
  if (/you need access|request access|you need permission|accounts\.google\.com\/(servicelogin|signin)|sign in - google accounts/.test(t)) {
    return new ImportError('DRIVE_ACCESS_DENIED', 'The file is not shared publicly ("anyone with the link") or downloading is disabled.');
  }
  if (status === 404 || /does not exist|file not found|not found/.test(t)) {
    return new ImportError('DRIVE_NOT_FOUND', 'The Drive file was not found.');
  }
  return new ImportError('DRIVE_HTML_RESPONSE', 'Google Drive returned a web page instead of the video (warning, error or restricted file).');
}

function updateCookies(jar, setCookie) {
  for (const c of [].concat(setCookie || [])) {
    const pair = String(c).split(';')[0];
    const idx = pair.indexOf('=');
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}

function contentDispositionName(cd) {
  if (!cd) return null;
  const star = cd.match(/filename\*=UTF-8''([^;]+)/i);
  if (star) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      return null;
    }
  }
  const plain = cd.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1] : null;
}

/**
 * Open an anonymous download stream for a Drive file.
 * @returns {Promise<{ body: Readable, totalBytes: number|null, contentType: string, fileName: string|null, acceptRanges: boolean }>}
 */
export async function openDriveDownload(source, { transport = guardedHttpsGet, signal, maxRedirects = 5, timeoutMs = 30000 } = {}) {
  let url = buildDownloadUrl(source);
  const jar = new Map();
  let redirects = 0;
  let confirms = 0;
  for (;;) {
    try {
      assertAllowedUrl(url);
    } catch (e) {
      if (e instanceof NetGuardError && e.code === 'ACCESS_DENIED') throw new ImportError('DRIVE_ACCESS_DENIED', e.message);
      throw new ImportError('BLOCKED_REDIRECT', 'Upstream redirected to a host that is not allowed.');
    }
    const headers = { 'user-agent': UA, accept: '*/*' };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    let res;
    try {
      res = await transport(url, { headers, signal, timeoutMs });
    } catch (e) {
      if (signal?.aborted) throw new ImportError('CANCELED', 'Import canceled');
      if (e instanceof NetGuardError) {
        throw new ImportError(e.code === 'UPSTREAM_TIMEOUT' ? 'UPSTREAM_TIMEOUT' : 'BLOCKED_REDIRECT', e.code === 'UPSTREAM_TIMEOUT' ? 'Google Drive did not respond in time.' : 'Upstream address is not allowed.', { retryable: e.code === 'UPSTREAM_TIMEOUT' });
      }
      throw new ImportError('UPSTREAM_NETWORK_ERROR', 'Network error while contacting Google Drive.', { retryable: true });
    }
    updateCookies(jar, res.headers['set-cookie']);
    const status = res.status;
    if (status >= 300 && status < 400) {
      drain(res.body);
      const loc = res.headers.location;
      if (!loc) throw new ImportError('UPSTREAM_ERROR', 'Redirect without location.');
      redirects += 1;
      if (redirects > maxRedirects) throw new ImportError('TOO_MANY_REDIRECTS', 'Too many redirects from Google Drive.');
      url = new URL(loc, url).toString();
      continue;
    }
    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    if (status === 200 && !contentType.startsWith('text/html') && !contentType.startsWith('application/json') && !contentType.startsWith('text/plain')) {
      const len = Number(res.headers['content-length']);
      return {
        body: res.body,
        totalBytes: Number.isSafeInteger(len) && len > 0 ? len : null,
        contentType: contentType.split(';')[0] || 'application/octet-stream',
        fileName: contentDispositionName(res.headers['content-disposition']),
        acceptRanges: String(res.headers['accept-ranges'] || '').includes('bytes'),
      };
    }
    if (status === 429) {
      drain(res.body);
      throw new ImportError('DRIVE_QUOTA_EXCEEDED', 'Google Drive rate-limited the download. Try later.', { retryable: true });
    }
    if (status >= 500) {
      drain(res.body);
      throw new ImportError('UPSTREAM_ERROR', `Google Drive error (${status}).`, { retryable: true });
    }
    const html = await readLimited(res.body, MAX_HTML_BYTES);
    if (status === 200 && contentType.startsWith('text/html')) {
      const next = parseConfirmForm(html, url);
      if (next && confirms < MAX_CONFIRM_STEPS) {
        confirms += 1;
        url = next;
        continue;
      }
    }
    throw classifyHtml(html, status);
  }
}
