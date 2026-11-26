// Configuration loading and validation. All times are integer milliseconds, all sizes integer bytes.
import fs from 'node:fs';
import path from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** Minimal .env loader (no dependency). Existing process.env values win. */
export function loadDotEnv(file = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

function int(env, name, def, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function bool(env, name, def) {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

export class ConfigError extends Error {}

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host).toLowerCase());
}

/**
 * Build a validated configuration object from an environment map.
 * Throws ConfigError for unsafe or invalid settings (startup must fail).
 */
export function buildConfig(env = process.env) {
  const config = {
    appName: 'Football Analysis',
    host: env.HOST || '127.0.0.1',
    port: int(env, 'PORT', 3000, { min: 0, max: 65535 }),
    mongodbUri: env.MONGODB_URI || 'mongodb://localhost:27017/football_analysis',
    mediaCacheDir: path.resolve(env.MEDIA_CACHE_DIR || './data/media'),
    maxVideoBytes: int(env, 'MAX_VIDEO_BYTES', 5 * 1024 ** 3, { min: 1 }),
    maxCacheBytes: int(env, 'MAX_CACHE_BYTES', 20 * 1024 ** 3, { min: 1 }),
    maxConcurrentImports: int(env, 'MAX_CONCURRENT_IMPORTS', 1, { min: 1, max: 8 }),
    maxMatchBsonBytes: int(env, 'MAX_MATCH_BSON_BYTES', 12 * 1024 ** 2, { min: 64 * 1024, max: 15 * 1024 ** 2 }),
    defaultCorrectionMs: int(env, 'DEFAULT_CORRECTION_MS', 1000, { min: 0, max: 60000 }),
    maxNoteLength: int(env, 'MAX_NOTE_LENGTH', 4000, { min: 1, max: 20000 }),
    authEnabled: bool(env, 'AUTH_ENABLED', true),
    adminPasswordHash: env.ADMIN_PASSWORD_HASH || '',
    sessionSecret: env.SESSION_SECRET || '',
    sessionTtlMs: int(env, 'SESSION_TTL_MS', 12 * 60 * 60 * 1000, { min: 60000 }),
    cookieSecure: bool(env, 'COOKIE_SECURE', false),
    trustProxy: bool(env, 'TRUST_PROXY', false),
    logLevel: env.LOG_LEVEL || 'info',
    ffprobePath: env.FFPROBE_PATH || 'ffprobe',
    ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
    ffmpegRemux: bool(env, 'FFMPEG_REMUX', true),
    driveTimeoutMs: int(env, 'DRIVE_TIMEOUT_MS', 30000, { min: 1000 }),
    driveMaxRedirects: int(env, 'DRIVE_MAX_REDIRECTS', 5, { min: 0, max: 10 }),
    importDir: env.IMPORT_DIR ? path.resolve(env.IMPORT_DIR) : null,
    progressUpdateMs: int(env, 'PROGRESS_UPDATE_MS', 1000, { min: 50 }),
    nodeEnv: env.NODE_ENV || 'development',
  };

  if (!['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].includes(config.logLevel)) {
    throw new ConfigError('LOG_LEVEL must be one of fatal,error,warn,info,debug,trace,silent');
  }
  if (config.maxVideoBytes > config.maxCacheBytes) {
    throw new ConfigError('MAX_VIDEO_BYTES must not exceed MAX_CACHE_BYTES');
  }

  // Fail startup for unsafe auth settings (spec §2, §17).
  if (config.authEnabled) {
    if (!/^scrypt([:$])\d+\1\d+\1\d+\1[A-Za-z0-9_-]+\1[A-Za-z0-9_-]+$/.test(config.adminPasswordHash)) {
      throw new ConfigError('AUTH_ENABLED=true requires ADMIN_PASSWORD_HASH (generate with: npm run hash-password)');
    }
    if (config.sessionSecret.length < 32) {
      throw new ConfigError('AUTH_ENABLED=true requires SESSION_SECRET of at least 32 characters (npm run generate-secret)');
    }
  } else if (!isLoopbackHost(config.host)) {
    throw new ConfigError(
      `AUTH_ENABLED=false is only allowed when HOST is a loopback address (got ${config.host}). Enable authentication for network deployments.`,
    );
  }
  return config;
}
