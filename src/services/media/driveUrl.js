// Public Google Drive link parsing (spec §3.1). Pure: no network access.

const FILE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const RESOURCE_KEY_RE = /^[A-Za-z0-9_-]{1,200}$/;
const DRIVE_HOSTS = new Set(['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com']);

export class DriveUrlError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Parse a public Drive file link. Returns { fileId, resourceKey|null }.
 * Accepts /file/d/ID/(view|edit|preview), /open?id=ID, /uc?id=ID(&export=download), drive.usercontent.google.com/download?id=ID.
 * Rejects folders, Google Docs editors files and other hosts.
 */
export function parseDriveUrl(input) {
  if (typeof input !== 'string' || input.length > 2048) throw new DriveUrlError('INVALID_URL', 'Enter a Google Drive file link');
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new DriveUrlError('INVALID_URL', 'Not a valid URL');
  }
  if (url.protocol !== 'https:') throw new DriveUrlError('UNSUPPORTED_HOST', 'Only https Google Drive links are supported');
  if (url.username || url.password) throw new DriveUrlError('INVALID_URL', 'URLs with credentials are not allowed');
  if (url.port && url.port !== '443') throw new DriveUrlError('UNSUPPORTED_HOST', 'Unexpected port');
  const host = url.hostname.toLowerCase();
  if (!DRIVE_HOSTS.has(host)) throw new DriveUrlError('UNSUPPORTED_HOST', 'Only drive.google.com file links are supported');

  const path = url.pathname;
  if (/\/drive\/(u\/\d+\/)?folders\//.test(path) || /\/folderview/.test(path)) {
    throw new DriveUrlError('FOLDER_NOT_SUPPORTED', 'Folder links are not supported — share the video file itself');
  }
  if (/^\/(document|spreadsheets|presentation|forms|drawings)\//.test(path)) {
    throw new DriveUrlError('NOT_A_FILE', 'Google Docs/Sheets/Slides are not video files');
  }

  let fileId = null;
  const m = path.match(/^\/(?:a\/[^/]+\/)?file\/(?:u\/\d+\/)?d\/([^/]+)/);
  if (m) fileId = m[1];
  else if (/^\/(open|uc|download)\/?$/.test(path) || (host === 'drive.usercontent.google.com' && /^\/(u\/\d+\/)?(download|uc)\/?$/.test(path))) {
    fileId = url.searchParams.get('id');
  }
  if (!fileId || !FILE_ID_RE.test(fileId)) throw new DriveUrlError('INVALID_FILE_ID', 'Could not find a valid Drive file ID in the link');

  const rk = url.searchParams.get('resourcekey') || url.searchParams.get('resourceKey');
  if (rk !== null && !RESOURCE_KEY_RE.test(rk)) throw new DriveUrlError('INVALID_RESOURCE_KEY', 'Invalid resource key');
  return { fileId, resourceKey: rk || null };
}

/** Server-constructed anonymous download URL — the only initial outbound request. */
export function buildDownloadUrl({ fileId, resourceKey }) {
  const u = new URL('https://drive.usercontent.google.com/download');
  u.searchParams.set('id', fileId);
  u.searchParams.set('export', 'download');
  if (resourceKey) u.searchParams.set('resourcekey', resourceKey);
  return u.toString();
}

/** Canonical public sharing link (exported only on explicit request; never includes the resource key by default). */
export function canonicalShareUrl({ fileId, resourceKey }, { includeResourceKey = false } = {}) {
  const u = new URL(`https://drive.google.com/file/d/${fileId}/view`);
  if (includeResourceKey && resourceKey) u.searchParams.set('resourcekey', resourceKey);
  return u.toString();
}
