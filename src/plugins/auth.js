// Single-user authentication (spec §2, §16): scrypt password hash, server-side sessions with TTL,
// HTTP-only SameSite=Strict cookie, CSRF token for every mutation, login rate limiting.
// In local unauthenticated mode (loopback only) a per-process CSRF token still protects mutations
// against cross-site requests to localhost.
import crypto from 'node:crypto';
import fp from 'fastify-plugin';
import { AppError } from '../lib/errors.js';

export const SESSION_COOKIE = 'fa_session';
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;

export function hashPassword(password, { N = 16384, r = 8, p = 1 } = {}) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  // ':' separators (not '$') so the value survives Docker Compose/.env interpolation unescaped.
  return `scrypt:${N}:${r}:${p}:${salt.toString('base64url')}:${hash.toString('base64url')}`;
}

export function verifyPassword(password, stored) {
  const parts = String(stored).split(/[:$]/);
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, 'base64url');
  let actual;
  try {
    actual = crypto.scryptSync(String(password), Buffer.from(salt, 'base64url'), expected.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function authPlugin(app, { config, db }) {
  const sessions = db.collection('sessions');
  const failures = new Map(); // ip → { count, first }
  const localCsrf = crypto.randomBytes(24).toString('base64url');

  async function loadSession(request) {
    if (!config.authEnabled) return { local: true, csrfToken: localCsrf };
    const raw = request.cookies?.[SESSION_COOKIE];
    if (!raw) return null;
    const unsigned = request.unsignCookie(raw);
    if (!unsigned.valid || !unsigned.value) return null;
    const s = await sessions.findOne({ _id: sha256(unsigned.value) });
    if (!s || s.expiresAt < new Date()) return null;
    return s;
  }

  app.decorateRequest('session', null);

  app.addHook('onRequest', async (request) => {
    const url = request.url.split('?')[0];
    const isApi = url.startsWith('/api/');
    if (!isApi) return;
    request.session = await loadSession(request);
    const open = url === '/api/auth/login' || url === '/api/auth/session';
    if (!request.session && !open) throw new AppError(401, 'UNAUTHORIZED', 'Please sign in');
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
    if (mutating) {
      // Same-origin check + CSRF token (custom header forces a CORS preflight for cross-site attempts).
      const origin = request.headers.origin;
      if (origin) {
        let host;
        try {
          host = new URL(origin).host;
        } catch {
          host = null;
        }
        if (host !== request.headers.host) throw new AppError(403, 'CSRF_REJECTED', 'Cross-origin request rejected');
      }
      if (url !== '/api/auth/login') {
        const token = request.headers['x-csrf-token'];
        const expected = request.session?.csrfToken;
        if (!token || !expected || token.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
          throw new AppError(403, 'CSRF_REJECTED', 'Missing or invalid CSRF token');
        }
      }
    }
  });

  app.get('/api/auth/session', async (request) => ({
    authEnabled: config.authEnabled,
    authenticated: Boolean(request.session),
    csrfToken: request.session?.csrfToken ?? null,
    appName: config.appName,
  }));

  app.post('/api/auth/login', {
    schema: { body: { type: 'object', required: ['password'], additionalProperties: false, properties: { password: { type: 'string', minLength: 1, maxLength: 1024 } } } },
  }, async (request, reply) => {
    if (!config.authEnabled) return { authEnabled: false, authenticated: true, csrfToken: localCsrf };
    const ip = request.ip;
    const now = Date.now();
    const f = failures.get(ip);
    if (f && now - f.first < LOGIN_WINDOW_MS && f.count >= LOGIN_MAX_FAILURES) {
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed sign-in attempts. Try again later.');
    }
    if (!verifyPassword(request.body.password, config.adminPasswordHash)) {
      const entry = f && now - f.first < LOGIN_WINDOW_MS ? f : { count: 0, first: now };
      entry.count += 1;
      failures.set(ip, entry);
      request.log.warn({ ip }, 'failed login');
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Incorrect password');
    }
    failures.delete(ip);
    const token = crypto.randomBytes(32).toString('base64url');
    const csrfToken = crypto.randomBytes(24).toString('base64url');
    await sessions.insertOne({ _id: sha256(token), csrfToken, createdAt: new Date(), expiresAt: new Date(now + config.sessionTtlMs) });
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: config.cookieSecure,
      path: '/',
      signed: true,
      maxAge: Math.floor(config.sessionTtlMs / 1000),
    });
    return { authEnabled: true, authenticated: true, csrfToken };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    if (config.authEnabled && request.session?._id) await sessions.deleteOne({ _id: request.session._id });
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });
}

export default fp(authPlugin, { name: 'auth' });
