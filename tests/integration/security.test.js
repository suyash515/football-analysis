// S01 + auth/config safety: login, sessions, CSRF, rate limiting, unsafe startup settings.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from '../helpers.js';
import { hashPassword, verifyPassword } from '../../src/plugins/auth.js';
import { buildConfig, ConfigError } from '../../src/config.js';

const PASSWORD = 'correct horse battery staple';
let ctx;
before(async () => {
  ctx = await createTestApp({ env: { AUTH_ENABLED: 'true', ADMIN_PASSWORD_HASH: hashPassword(PASSWORD, { N: 1024 }), SESSION_SECRET: 'x'.repeat(48) } });
});
after(async () => ctx.close());

const inject = (opts) => ctx.app.inject(opts);

test('config: unsafe auth settings fail startup', () => {
  assert.throws(() => buildConfig({ AUTH_ENABLED: 'false', HOST: '0.0.0.0' }), ConfigError);
  assert.throws(() => buildConfig({ AUTH_ENABLED: 'true', HOST: '127.0.0.1' }), /ADMIN_PASSWORD_HASH/);
  assert.throws(() => buildConfig({ AUTH_ENABLED: 'true', ADMIN_PASSWORD_HASH: hashPassword('longpassword1', { N: 1024 }), SESSION_SECRET: 'short' }), /SESSION_SECRET/);
  assert.ok(buildConfig({ AUTH_ENABLED: 'false', HOST: '127.0.0.1' }));
  assert.ok(verifyPassword('abc', hashPassword('abc', { N: 1024 })));
  assert.ok(!verifyPassword('abd', hashPassword('abc', { N: 1024 })));
  const h = hashPassword('longpassword1', { N: 1024 });
  assert.ok(!h.includes('$'), 'no $ so Compose/.env interpolation cannot mangle it');
  assert.ok(verifyPassword('longpassword1', h.replaceAll(':', '$')), 'legacy $-separated hashes still verify');
  assert.ok(buildConfig({ AUTH_ENABLED: 'true', ADMIN_PASSWORD_HASH: h, SESSION_SECRET: 'y'.repeat(40) }));
});

test('S01: unauthenticated API access is rejected, static login page is not', async () => {
  assert.equal((await inject({ method: 'GET', url: '/api/matches' })).statusCode, 401);
  assert.equal((await inject({ method: 'GET', url: '/api/media/aaaaaaaaaaaaaaaaaaaaaaaa/content' })).statusCode, 401);
  assert.equal((await inject({ method: 'GET', url: '/api/matches/aaaaaaaaaaaaaaaaaaaaaaaa/export?format=json' })).statusCode, 401);
  assert.equal((await inject({ method: 'GET', url: '/login.html' })).statusCode, 200);
  assert.equal((await inject({ method: 'GET', url: '/health' })).statusCode, 200);
  const s = (await inject({ method: 'GET', url: '/api/auth/session' })).json();
  assert.deepEqual([s.authEnabled, s.authenticated, s.csrfToken], [true, false, null]);
});

test('login issues an HttpOnly SameSite cookie; mutations need the CSRF token and same origin', async () => {
  const bad = await inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'wrong' } });
  assert.equal(bad.statusCode, 401);
  const ok = await inject({ method: 'POST', url: '/api/auth/login', payload: { password: PASSWORD } });
  assert.equal(ok.statusCode, 200);
  const setCookie = String(ok.headers['set-cookie']);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(';')[0];
  const { csrfToken } = ok.json();
  assert.equal((await inject({ method: 'GET', url: '/api/matches', headers: { cookie } })).statusCode, 200);
  assert.equal((await inject({ method: 'POST', url: '/api/teams', headers: { cookie }, payload: { name: 'X' } })).statusCode, 403);
  assert.equal((await inject({ method: 'POST', url: '/api/teams', headers: { cookie, 'x-csrf-token': 'nope' }, payload: { name: 'X' } })).statusCode, 403);
  assert.equal((await inject({ method: 'POST', url: '/api/teams', headers: { cookie, 'x-csrf-token': csrfToken, origin: 'https://evil.example' }, payload: { name: 'X' } })).statusCode, 403);
  assert.equal((await inject({ method: 'POST', url: '/api/teams', headers: { cookie, 'x-csrf-token': csrfToken }, payload: { name: 'X' } })).statusCode, 201);
  // Tampered cookie is rejected.
  assert.equal((await inject({ method: 'GET', url: '/api/matches', headers: { cookie: `${cookie}x` } })).statusCode, 401);
  const out = await inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, 'x-csrf-token': csrfToken }, payload: {} });
  assert.equal(out.statusCode, 200);
  assert.equal((await inject({ method: 'GET', url: '/api/matches', headers: { cookie } })).statusCode, 401, 'session revoked server-side');
});

test('login attempts are rate limited', async () => {
  const ip = '10.9.8.7';
  for (let i = 0; i < 5; i += 1) await inject({ method: 'POST', url: '/api/auth/login', payload: { password: 'bad' }, remoteAddress: ip });
  const r = await inject({ method: 'POST', url: '/api/auth/login', payload: { password: PASSWORD }, remoteAddress: ip });
  assert.equal(r.statusCode, 429);
});

test('security headers and generic 500/404 error shapes', async () => {
  const r = await inject({ method: 'GET', url: '/' });
  assert.match(r.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(r.headers['x-frame-options'], 'DENY');
  const nf = await inject({ method: 'GET', url: '/api/does-not-exist' });
  assert.equal(nf.statusCode, 401);
  const nf2 = await inject({ method: 'GET', url: '/nothing-here.html' });
  assert.equal(nf2.json().error.code, 'NOT_FOUND');
});
