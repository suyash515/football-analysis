// Fetch wrapper: JSON, CSRF header for mutations, consistent errors, login redirect.
let csrfToken = null;
let sessionInfo = null;

export class ApiError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.network = status === 0;
  }
}

export async function loadSession() {
  const r = await fetch('/api/auth/session', { credentials: 'same-origin' });
  sessionInfo = await r.json();
  csrfToken = sessionInfo.csrfToken;
  return sessionInfo;
}

export function setCsrf(token) {
  csrfToken = token;
}

export async function ensureSession() {
  const s = await loadSession();
  if (s.authEnabled && !s.authenticated) {
    window.location.href = `/login.html?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    throw new ApiError(401, 'UNAUTHORIZED', 'Please sign in');
  }
  return s;
}

export async function api(method, url, body, { keepalive = false, form = null } = {}) {
  const headers = {};
  if (method !== 'GET' && method !== 'HEAD') {
    if (!csrfToken) await loadSession();
    headers['x-csrf-token'] = csrfToken;
  }
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body: payload, credentials: 'same-origin', keepalive });
  } catch (e) {
    throw new ApiError(0, 'NETWORK_ERROR', 'Network error — the server could not be reached');
  }
  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      window.location.href = `/login.html?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    }
    const err = data?.error || {};
    throw new ApiError(res.status, err.code || `HTTP_${res.status}`, err.message || res.statusText, err.details || {});
  }
  return data;
}

/** Upload with progress (XMLHttpRequest streams the file; fetch lacks upload progress). */
export function uploadFile(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('x-csrf-token', csrfToken || '');
    xhr.upload.onprogress = (e) => onProgress?.(e.loaded, e.lengthComputable ? e.total : null);
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError(xhr.status, data?.error?.code || 'UPLOAD_FAILED', data?.error?.message || 'Upload failed'));
    };
    xhr.onerror = () => reject(new ApiError(0, 'NETWORK_ERROR', 'Network error during upload'));
    const fd = new FormData();
    fd.append('size', String(file.size));
    fd.append('file', file, file.name);
    xhr.send(fd);
  });
}

export function uuid() {
  return crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
