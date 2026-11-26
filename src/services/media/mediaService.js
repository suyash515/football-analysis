// Media import queue + disk cache (spec §3.1, §3.2). Imports stream to `<id>.part` with backpressure and
// size limits, are validated, then atomically renamed. Status is persisted in `media` / `media_jobs`.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ObjectId } from 'mongodb';
import { parseDriveUrl, DriveUrlError } from './driveUrl.js';
import { openDriveDownload, ImportError } from './driveAdapter.js';
import { probeMedia, remuxToMp4, sniffLeadingBytes } from './probe.js';
import { guardedHttpsGet } from './netGuard.js';
import { AppError, badRequest, conflict, notFound, tooLarge, unprocessable } from '../../lib/errors.js';
import { toObjectId } from '../../repositories/db.js';

export const ACTIVE_STATUSES = ['queued', 'downloading', 'validating'];
const DISK_MARGIN_BYTES = 256 * 1024 * 1024;
const UPLOAD_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm']);

/** Public, safe view of a media document (never includes resource keys or upstream URLs). */
export function publicMedia(m) {
  if (!m) return null;
  return {
    _id: String(m._id),
    sourceType: m.sourceType,
    driveFileId: m.drive?.fileId ?? null,
    hasResourceKey: Boolean(m.drive?.resourceKey),
    originalName: m.originalName ?? null,
    status: m.status,
    bytesReceived: m.bytesReceived ?? 0,
    totalBytes: m.totalBytes ?? null,
    progress: m.totalBytes ? Math.min(1, (m.bytesReceived ?? 0) / m.totalBytes) : null,
    sizeBytes: m.sizeBytes ?? null,
    mimeType: m.mimeType ?? null,
    durationMs: m.durationMs ?? null,
    codecs: m.codecs ?? null,
    verified: m.verified ?? false,
    remuxed: m.remuxed ?? false,
    cached: m.status === 'ready',
    attempt: m.attempt ?? 0,
    error: m.error ?? null,
    retryable: Boolean(m.error?.retryable) || ['canceled', 'removed'].includes(m.status) || (m.status === 'failed' && m.sourceType === 'drive'),
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

export class MediaService {
  constructor({ db, config, log, transport = guardedHttpsGet }) {
    this.db = db;
    this.config = config;
    this.log = log;
    this.transport = transport;
    this.media = db.collection('media');
    this.jobs = db.collection('media_jobs');
    this.running = new Map(); // mediaId → AbortController
    this.activeStreams = new Map(); // mediaId → count of open content streams
    this.accepting = true;
    this.kickPending = false;
    this.idleWaiters = [];
  }

  cacheFile(id) {
    return path.join(this.config.mediaCacheDir, `${String(id)}.mp4`);
  }

  partFile(id, suffix = '') {
    return path.join(this.config.mediaCacheDir, `${String(id)}${suffix}.part`);
  }

  async init() {
    await fsp.mkdir(this.config.mediaCacheDir, { recursive: true, mode: 0o700 });
    // Recover interrupted jobs as retryable failures; remove stale partial files.
    const now = new Date();
    const error = { code: 'INTERRUPTED', message: 'The import was interrupted by a restart. Retry to download again.', retryable: true };
    await this.media.updateMany({ status: { $in: ['downloading', 'validating'] } }, { $set: { status: 'failed', error, updatedAt: now } });
    await this.jobs.updateMany({ status: { $in: ['downloading', 'validating'] } }, { $set: { status: 'failed', error, updatedAt: now } });
    for (const f of await fsp.readdir(this.config.mediaCacheDir)) {
      if (f.endsWith('.part')) await fsp.rm(path.join(this.config.mediaCacheDir, f), { force: true });
    }
    // Ready media whose file vanished → mark removed (metadata retained).
    for (const m of await this.media.find({ status: 'ready' }, { projection: { _id: 1 } }).toArray()) {
      if (!fs.existsSync(this.cacheFile(m._id))) {
        await this.media.updateOne({ _id: m._id }, { $set: { status: 'removed', updatedAt: now, error: { code: 'CACHE_MISSING', message: 'Cached file is missing', retryable: true } } });
      }
    }
    this.kick();
  }

  async get(id) {
    const _id = toObjectId(id);
    if (!_id) throw notFound('Media');
    const m = await this.media.findOne({ _id });
    if (!m) throw notFound('Media');
    return m;
  }

  async list() {
    return this.media.find({}).sort({ createdAt: -1 }).limit(200).toArray();
  }

  /** Bytes reserved by ready files and in-progress imports. */
  async cacheUsage(excludeId = null) {
    const docs = await this.media.find({ status: { $in: ['ready', ...ACTIVE_STATUSES] } }, { projection: { sizeBytes: 1, bytesReceived: 1, totalBytes: 1, status: 1 } }).toArray();
    let used = 0;
    for (const d of docs) {
      if (excludeId && String(d._id) === String(excludeId)) continue;
      used += d.status === 'ready' ? d.sizeBytes || 0 : Math.max(d.totalBytes || 0, d.bytesReceived || 0);
    }
    return used;
  }

  async diskFree() {
    try {
      const s = await fsp.statfs(this.config.mediaCacheDir);
      return s.bavail * s.bsize;
    } catch {
      return null;
    }
  }

  async assertCapacity(bytes, excludeId) {
    if (bytes > this.config.maxVideoBytes) throw new ImportError('FILE_TOO_LARGE', `The file exceeds the ${fmtBytes(this.config.maxVideoBytes)} per-video limit.`);
    const used = await this.cacheUsage(excludeId);
    if (used + bytes > this.config.maxCacheBytes) throw new ImportError('CACHE_FULL', `The media cache limit (${fmtBytes(this.config.maxCacheBytes)}) would be exceeded. Remove cached videos first.`);
    const free = await this.diskFree();
    if (free !== null && bytes + DISK_MARGIN_BYTES > free) throw new ImportError('DISK_FULL', 'Insufficient disk space for this video.');
  }

  // ---- Drive imports ---------------------------------------------------------------------------

  async createDriveImport({ url, reimport = false }) {
    if (!this.accepting) throw new AppError(503, 'SHUTTING_DOWN', 'The server is shutting down');
    let parsed;
    try {
      parsed = parseDriveUrl(url);
    } catch (e) {
      if (e instanceof DriveUrlError) throw unprocessable(e.code, e.message);
      throw e;
    }
    const rkHash = parsed.resourceKey ? crypto.createHash('sha256').update(parsed.resourceKey).digest('hex').slice(0, 16) : '';
    const fingerprint = `drive:${parsed.fileId}${rkHash ? `:${rkHash}` : ''}`;
    if (!reimport) {
      const existing = await this.media.findOne({ fingerprint, status: { $in: ['ready', ...ACTIVE_STATUSES] } }, { sort: { createdAt: -1 } });
      if (existing && (existing.status !== 'ready' || fs.existsSync(this.cacheFile(existing._id)))) {
        return { media: existing, reused: true };
      }
    }
    const now = new Date();
    const doc = {
      _id: new ObjectId(),
      sourceType: 'drive',
      drive: { fileId: parsed.fileId, resourceKey: parsed.resourceKey },
      fingerprint,
      status: 'queued',
      bytesReceived: 0,
      totalBytes: null,
      attempt: 1,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.media.insertOne(doc);
    await this.jobs.insertOne({ mediaId: doc._id, status: 'queued', attempt: 1, createdAt: now, updatedAt: now });
    this.log.info({ mediaId: String(doc._id), fileId: parsed.fileId }, 'drive import queued');
    this.kick();
    return { media: doc, reused: false };
  }

  async retry(id) {
    const m = await this.get(id);
    if (m.sourceType !== 'drive') throw conflict('NOT_RETRYABLE', 'Uploaded files cannot be retried — upload the file again');
    if (!['failed', 'canceled', 'removed'].includes(m.status)) throw conflict('NOT_RETRYABLE', `Media is ${m.status}`);
    const now = new Date();
    const attempt = (m.attempt || 0) + 1;
    await this.media.updateOne({ _id: m._id }, { $set: { status: 'queued', error: null, bytesReceived: 0, attempt, updatedAt: now } });
    await this.jobs.insertOne({ mediaId: m._id, status: 'queued', attempt, createdAt: now, updatedAt: now });
    this.kick();
    return this.get(id);
  }

  async cancel(id) {
    const m = await this.get(id);
    if (!ACTIVE_STATUSES.includes(m.status)) throw conflict('NOT_CANCELABLE', `Media is ${m.status}`);
    const now = new Date();
    const error = { code: 'CANCELED', message: 'Import canceled', retryable: true };
    await this.media.updateOne({ _id: m._id }, { $set: { status: 'canceled', error, updatedAt: now } });
    await this.jobs.updateMany({ mediaId: m._id, status: { $in: ACTIVE_STATUSES } }, { $set: { status: 'canceled', updatedAt: now } });
    const ctl = this.running.get(String(m._id));
    if (ctl) ctl.abort();
    return this.get(id);
  }

  async removeCache(id) {
    const m = await this.get(id);
    if (ACTIVE_STATUSES.includes(m.status)) throw conflict('MEDIA_BUSY', 'Cancel the import first');
    if ((this.activeStreams.get(String(m._id)) || 0) > 0) throw conflict('MEDIA_IN_USE', 'The video is currently being streamed; close the player and retry');
    await fsp.rm(this.cacheFile(m._id), { force: true });
    await this.media.updateOne({ _id: m._id }, { $set: { status: 'removed', updatedAt: new Date(), error: null } });
    return this.get(id);
  }

  /** Start queued jobs up to the concurrency limit. */
  kick() {
    if (this.kickPending) return;
    this.kickPending = true;
    setImmediate(async () => {
      this.kickPending = false;
      try {
        while (this.accepting && this.running.size < this.config.maxConcurrentImports) {
          const job = await this.jobs.findOneAndUpdate(
            { status: 'queued' },
            { $set: { status: 'downloading', leaseAt: new Date(), heartbeatAt: new Date(), updatedAt: new Date() } },
            { sort: { createdAt: 1 }, returnDocument: 'after' },
          );
          if (!job) break;
          const media = await this.media.findOne({ _id: job.mediaId });
          if (!media || media.status !== 'queued') {
            await this.jobs.updateOne({ _id: job._id }, { $set: { status: 'canceled', updatedAt: new Date() } });
            continue;
          }
          const ctl = new AbortController();
          this.running.set(String(media._id), ctl);
          this.runJob(job, media, ctl)
            .catch((e) => this.log.error({ err: e, mediaId: String(media._id) }, 'import job crashed'))
            .finally(() => {
              this.running.delete(String(media._id));
              this.kick();
              if (!this.running.size) this.idleWaiters.splice(0).forEach((r) => r());
            });
        }
      } catch (e) {
        this.log.error({ err: e }, 'import queue error');
      }
    });
  }

  /** Resolves when no import is running (used by tests and shutdown). */
  whenIdle() {
    if (!this.running.size && !this.kickPending) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  async setStatus(media, job, status, extra = {}) {
    const now = new Date();
    // Never overwrite a cancel issued concurrently.
    await this.media.updateOne({ _id: media._id, status: { $nin: ['canceled'] } }, { $set: { status, updatedAt: now, ...extra } });
    if (job) await this.jobs.updateOne({ _id: job._id }, { $set: { status, updatedAt: now, heartbeatAt: now, ...(extra.error ? { error: extra.error } : {}) } });
  }

  async runJob(job, media, ctl) {
    const id = String(media._id);
    const part = this.partFile(id);
    const started = Date.now();
    try {
      await this.setStatus(media, job, 'downloading', { bytesReceived: 0, error: null });
      const dl = await openDriveDownload(media.drive, {
        transport: this.transport,
        signal: ctl.signal,
        maxRedirects: this.config.driveMaxRedirects,
        timeoutMs: this.config.driveTimeoutMs,
      });
      if (dl.totalBytes) await this.assertCapacity(dl.totalBytes, media._id);
      await this.media.updateOne({ _id: media._id }, { $set: { totalBytes: dl.totalBytes, originalName: dl.fileName ? String(dl.fileName).slice(0, 255) : null, upstreamAcceptRanges: dl.acceptRanges } });
      const received = await this.streamToPart(dl.body, part, media, job, ctl.signal);
      if (dl.totalBytes && received !== dl.totalBytes) throw new ImportError('INCOMPLETE_TRANSFER', 'The download ended before the full file was received.', { retryable: true });
      await this.finalize(media, job, part, received);
      this.log.info({ mediaId: id, bytes: received, ms: Date.now() - started }, 'drive import ready');
    } catch (e) {
      await fsp.rm(part, { force: true });
      await fsp.rm(this.partFile(id, '.remux'), { force: true });
      const canceled = ctl.signal.aborted && this.accepting;
      const error = canceled
        ? { code: 'CANCELED', message: 'Import canceled', retryable: true }
        : !this.accepting
          ? { code: 'INTERRUPTED', message: 'The import was interrupted by a shutdown. Retry to download again.', retryable: true }
          : e instanceof ImportError
          ? { code: e.code, message: e.message, retryable: e.retryable || e.code === 'CACHE_FULL' }
          : { code: 'IMPORT_FAILED', message: 'The import failed unexpectedly.', retryable: true };
      if (!canceled) this.log.warn({ mediaId: id, code: error.code, err: e instanceof ImportError ? undefined : e }, 'media import failed');
      await this.setStatus(media, job, canceled ? 'canceled' : 'failed', { error });
    }
  }

  /** Stream into a .part file enforcing size limits (even without Content-Length) and rejecting HTML. */
  async streamToPart(source, part, media, job, signal) {
    let received = 0;
    let lastUpdate = 0;
    let sniffed = false;
    const svc = this;
    const max = this.config.maxVideoBytes;
    const usedOthers = await this.cacheUsage(media._id);
    const progressMs = this.config.progressUpdateMs;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        if (!sniffed) {
          sniffed = true;
          const kind = sniffLeadingBytes(chunk);
          if (kind === 'html') return cb(new ImportError('DRIVE_HTML_RESPONSE', 'Received a web page instead of video data.'));
          if (kind === 'executable') return cb(new ImportError('UNSUPPORTED_MEDIA', 'Executable files are not accepted.'));
        }
        received += chunk.length;
        if (received > max) return cb(new ImportError('FILE_TOO_LARGE', `The file exceeds the ${fmtBytes(max)} per-video limit.`));
        if (usedOthers + received > svc.config.maxCacheBytes) return cb(new ImportError('CACHE_FULL', 'The media cache limit was reached during the transfer.'));
        const now = Date.now();
        if (now - lastUpdate >= progressMs) {
          lastUpdate = now;
          svc.media.updateOne({ _id: media._id }, { $set: { bytesReceived: received, updatedAt: new Date() } }).catch(() => {});
          if (job) svc.jobs.updateOne({ _id: job._id }, { $set: { heartbeatAt: new Date(), progress: received } }).catch(() => {});
        }
        return cb(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, fs.createWriteStream(part, { flags: 'wx', mode: 0o600 }), ...(signal ? [{ signal }] : []));
    } catch (e) {
      if (e instanceof ImportError) throw e;
      if (signal?.aborted) throw new ImportError('CANCELED', 'Import canceled');
      this.log.debug({ err: e }, 'transfer interrupted');
      throw new ImportError('INTERRUPTED_TRANSFER', 'The transfer was interrupted.', { retryable: true });
    }
    if (received === 0) throw new ImportError('EMPTY_FILE', 'No data was received.');
    await this.media.updateOne({ _id: media._id }, { $set: { bytesReceived: received, updatedAt: new Date() } });
    return received;
  }

  /** Validate (ffprobe), optionally remux, then atomically rename into the cache. */
  async finalize(media, job, part, received) {
    await this.setStatus(media, job, 'validating', { bytesReceived: received });
    let probe = await probeMedia(part, this.config);
    let source = part;
    let remuxed = false;
    if (probe.needsRemux) {
      const out = this.partFile(media._id, '.remux');
      probe = await remuxToMp4(part, out, probe, this.config);
      await fsp.rm(part, { force: true });
      source = out;
      remuxed = true;
    }
    const finalPath = this.cacheFile(media._id);
    const size = (await fsp.stat(source)).size;
    // Abort if canceled meanwhile.
    const current = await this.media.findOne({ _id: media._id }, { projection: { status: 1 } });
    if (current?.status === 'canceled') {
      await fsp.rm(source, { force: true });
      throw new ImportError('CANCELED', 'Import canceled');
    }
    await fsp.rename(source, finalPath);
    await this.setStatus(media, job, 'ready', {
      sizeBytes: size,
      mimeType: probe.mimeType,
      durationMs: probe.durationMs,
      codecs: { container: probe.container, video: probe.videoCodec, audio: probe.audioCodec, width: probe.width, height: probe.height },
      verified: probe.verified,
      remuxed,
      error: null,
    });
  }

  // ---- Local upload fallback --------------------------------------------------------------------

  /** Stream a multipart file part to the cache. `file` is a @fastify/multipart file object. */
  async upload(file) {
    if (!this.accepting) throw new AppError(503, 'SHUTTING_DOWN', 'The server is shutting down');
    const ext = path.extname(file.filename || '').toLowerCase();
    if (!UPLOAD_EXTENSIONS.has(ext) || !/^(video\/|application\/octet-stream)/.test(file.mimetype || '')) {
      file.file.resume();
      throw unprocessable('UNSUPPORTED_MEDIA', 'Upload an MP4 video (H.264/AAC recommended)');
    }
    const declared = Number(file.fields?.size?.value);
    const now = new Date();
    const media = {
      _id: new ObjectId(),
      sourceType: 'upload',
      originalName: String(file.filename).slice(0, 255),
      fingerprint: null,
      status: 'downloading',
      bytesReceived: 0,
      totalBytes: Number.isSafeInteger(declared) && declared > 0 ? declared : null,
      attempt: 1,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    const part = this.partFile(media._id);
    try {
      if (media.totalBytes) await this.assertCapacity(media.totalBytes, null);
      await this.media.insertOne(media);
      const received = await this.streamToPart(file.file, part, media, null, null);
      if (file.file.truncated) throw new ImportError('FILE_TOO_LARGE', 'The upload exceeded the size limit.');
      await this.finalize(media, null, part, received);
    } catch (e) {
      file.file.resume();
      await fsp.rm(part, { force: true });
      await fsp.rm(this.partFile(media._id, '.remux'), { force: true });
      const error = e instanceof ImportError ? { code: e.code, message: e.message, retryable: false } : { code: 'UPLOAD_FAILED', message: 'The upload failed.', retryable: false };
      await this.media.updateOne({ _id: media._id }, { $set: { status: 'failed', error, updatedAt: new Date() } }).catch(() => {});
      if (e instanceof ImportError) {
        const status = ['FILE_TOO_LARGE', 'CACHE_FULL', 'DISK_FULL'].includes(e.code) ? 413 : 422;
        throw new AppError(status, e.code, e.message, { mediaId: String(media._id) });
      }
      throw e;
    }
    return this.get(media._id);
  }

  /** Optional server-local import directory (no arbitrary paths: only a basename inside IMPORT_DIR). */
  async listImportDir() {
    if (!this.config.importDir) return [];
    const out = [];
    for (const f of await fsp.readdir(this.config.importDir, { withFileTypes: true })) {
      if (f.isFile() && UPLOAD_EXTENSIONS.has(path.extname(f.name).toLowerCase())) {
        const st = await fsp.stat(path.join(this.config.importDir, f.name));
        out.push({ name: f.name, sizeBytes: st.size });
      }
    }
    return out;
  }

  async importLocalFile(name) {
    if (!this.config.importDir) throw notFound('Import directory');
    if (typeof name !== 'string' || name !== path.basename(name) || name.startsWith('.')) throw badRequest('INVALID_NAME', 'Invalid file name');
    const src = path.join(this.config.importDir, name);
    const st = await fsp.stat(src).catch(() => null);
    if (!st || !st.isFile()) throw notFound('File');
    const stream = fs.createReadStream(src);
    return this.upload({ filename: name, mimetype: 'video/mp4', file: stream, fields: { size: { value: String(st.size) } } });
  }

  // ---- Streaming bookkeeping --------------------------------------------------------------------

  streamOpened(id) {
    this.activeStreams.set(id, (this.activeStreams.get(id) || 0) + 1);
  }

  streamClosed(id) {
    const n = (this.activeStreams.get(id) || 1) - 1;
    if (n <= 0) this.activeStreams.delete(id);
    else this.activeStreams.set(id, n);
  }

  async shutdown() {
    this.accepting = false;
    for (const ctl of this.running.values()) ctl.abort();
    await Promise.race([this.whenIdle(), new Promise((r) => setTimeout(r, 5000))]);
  }
}

export function fmtBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  return `${n} bytes`;
}

export { tooLarge };
