// SSRF guard for outbound Drive requests (spec §16): host allowlist, HTTPS only, no credentials/ports/IP
// literals, and DNS validation at connect time (the validated address is the one connected to, which
// prevents DNS rebinding between check and use).
import dns from 'node:dns';
import net from 'node:net';
import https from 'node:https';

const STATIC_HOSTS = new Set(['drive.google.com', 'docs.google.com', 'drive.usercontent.google.com']);
const GOOGLE_CONTENT_HOST = /^[a-z0-9-]+\.googleusercontent\.com$/;
export const SIGN_IN_HOSTS = new Set(['accounts.google.com']);

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, prefix, 'ipv4');
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['100::', 64],
  ['64:ff9b::', 96], ['2002::', 16], ['2001::', 32],
]) blocked.addSubnet(addr, prefix, 'ipv6');

export class NetGuardError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function isAllowedHost(hostname) {
  const h = String(hostname).toLowerCase();
  return STATIC_HOSTS.has(h) || GOOGLE_CONTENT_HOST.test(h);
}

/** True if the address is private, loopback, link-local, multicast or otherwise reserved. */
export function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return blocked.check(address, 'ipv4');
}

/** Validate a URL for an outbound hop. Returns the parsed URL. */
export function assertAllowedUrl(input) {
  let url;
  try {
    url = input instanceof URL ? input : new URL(input);
  } catch {
    throw new NetGuardError('BLOCKED_URL', 'Invalid upstream URL');
  }
  if (url.protocol !== 'https:') throw new NetGuardError('BLOCKED_URL', 'Upstream must use HTTPS');
  if (url.username || url.password) throw new NetGuardError('BLOCKED_URL', 'Credentials in URL are not allowed');
  if (url.port && url.port !== '443') throw new NetGuardError('BLOCKED_URL', 'Unexpected upstream port');
  if (net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) throw new NetGuardError('BLOCKED_URL', 'IP literal hosts are not allowed');
  if (SIGN_IN_HOSTS.has(url.hostname.toLowerCase())) throw new NetGuardError('ACCESS_DENIED', 'The file requires sign-in (not publicly shared)');
  if (!isAllowedHost(url.hostname)) throw new NetGuardError('BLOCKED_URL', 'Upstream host is not an approved Google Drive host');
  return url;
}

/** dns.lookup replacement that refuses blocked addresses; used as the socket `lookup`. */
export function guardedLookup(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'object' && options ? options : {};
  dns.lookup(hostname, { ...opts, all: true }, (error, addresses) => {
    if (error) return cb(error);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: opts.family || 4 }];
    if (!list.length || list.some((a) => isBlockedAddress(a.address))) {
      return cb(new NetGuardError('BLOCKED_ADDRESS', 'Upstream resolved to a private or reserved address'));
    }
    if (opts.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}

/**
 * Default transport: one guarded HTTPS GET (no automatic redirects).
 * Resolves { status, headers, body } where body is the readable response stream.
 */
export function guardedHttpsGet(urlString, { headers = {}, signal, timeoutMs = 30000 } = {}) {
  const url = assertAllowedUrl(urlString);
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method: 'GET', headers, lookup: guardedLookup, signal, timeout: timeoutMs, maxHeaderSize: 64 * 1024 },
      (res) => {
        res.setTimeout(timeoutMs, () => res.destroy(new NetGuardError('UPSTREAM_TIMEOUT', 'Upstream stalled')));
        resolve({ status: res.statusCode, headers: res.headers, body: res });
      },
    );
    req.on('timeout', () => req.destroy(new NetGuardError('UPSTREAM_TIMEOUT', 'Upstream timed out')));
    req.on('error', reject);
    req.end();
  });
}
