// Media import, upload, status and byte-range streaming (spec §3.2, §12).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { parseRange } from '../lib/range.js';
import { AppError, badRequest, conflict, notFound } from '../lib/errors.js';
import { publicMedia } from '../services/media/mediaService.js';

const idParam = { type: 'object', required: ['mediaId'], properties: { mediaId: { type: 'string', pattern: '^[a-f0-9]{24}$' } } };

export default async function mediaRoutes(app) {
  const svc = app.mediaService;

  app.get('/api/media', async () => (await svc.list()).map(publicMedia));

  app.post('/api/media/imports', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['url'], properties: { url: { type: 'string', minLength: 1, maxLength: 2048 }, reimport: { type: 'boolean' } } } },
  }, async (request, reply) => {
    const { media, reused } = await svc.createDriveImport(request.body);
    reply.status(reused ? 200 : 202);
    return { reused, media: publicMedia(media) };
  });

  app.post('/api/media/uploads', async (request, reply) => {
    if (!request.isMultipart()) throw badRequest('MULTIPART_REQUIRED', 'Send the video as multipart/form-data');
    const file = await request.file();
    if (!file) throw badRequest('FILE_REQUIRED', 'No file received');
    const media = await svc.upload(file);
    reply.status(201);
    return { media: publicMedia(media) };
  });

  app.get('/api/media/import-dir', async () => ({ enabled: Boolean(app.config.importDir), files: await svc.listImportDir() }));
  app.post('/api/media/import-dir', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 255 } } } },
  }, async (request, reply) => {
    const media = await svc.importLocalFile(request.body.name);
    reply.status(201);
    return { media: publicMedia(media) };
  });

  app.get('/api/media/:mediaId', { schema: { params: idParam } }, async (request) => publicMedia(await svc.get(request.params.mediaId)));
  app.post('/api/media/:mediaId/retry', { schema: { params: idParam } }, async (request) => publicMedia(await svc.retry(request.params.mediaId)));
  app.post('/api/media/:mediaId/cancel', { schema: { params: idParam } }, async (request) => publicMedia(await svc.cancel(request.params.mediaId)));
  app.delete('/api/media/:mediaId/cache', { schema: { params: idParam } }, async (request) => publicMedia(await svc.removeCache(request.params.mediaId)));

  // Single byte ranges: closed, open-ended and suffix. Multi-range/malformed Range headers are ignored
  // (full 200 response), as permitted by RFC 9110. No compression is applied to video responses.
  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/media/:mediaId/content',
    exposeHeadRoute: false,
    schema: { params: idParam },
    handler: async (request, reply) => {
      const media = await svc.get(request.params.mediaId);
      if (media.status !== 'ready') throw conflict('MEDIA_NOT_READY', `Video is ${media.status}`, { status: media.status });
      const file = svc.cacheFile(media._id); // generated name from the ObjectId — no path traversal possible
      let stat;
      try {
        stat = await fsp.stat(file);
      } catch {
        throw new AppError(410, 'CACHE_MISSING', 'The cached video file is missing; re-import it');
      }
      const size = stat.size;
      const range = parseRange(request.headers.range, size);
      const headers = {
        'Accept-Ranges': 'bytes',
        'Content-Type': media.mimeType || 'video/mp4',
        'Cache-Control': 'private, max-age=3600',
        'Last-Modified': stat.mtime.toUTCString(),
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
      };
      if (range.type === 'unsatisfiable') {
        reply.hijack();
        reply.raw.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
        reply.raw.end();
        return reply;
      }
      let status = 200;
      let start = 0;
      let end = size - 1;
      if (range.type === 'range') {
        status = 206;
        ({ start, end } = range);
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      }
      headers['Content-Length'] = size === 0 ? 0 : end - start + 1;
      reply.hijack();
      const res = reply.raw;
      res.writeHead(status, headers);
      if (request.method === 'HEAD' || size === 0) {
        res.end();
        return reply;
      }
      const id = String(media._id);
      svc.streamOpened(id);
      const stream = fs.createReadStream(file, { start, end, highWaterMark: 256 * 1024 });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        svc.streamClosed(id);
        stream.destroy();
      };
      res.on('close', release); // client disconnect releases the file handle
      stream.on('error', (err) => {
        request.log.warn({ err, mediaId: id }, 'media stream error');
        res.destroy();
        release();
      });
      stream.on('end', release);
      stream.pipe(res);
      return reply;
    },
  });

  app.get('/api/media/:mediaId/matches', { schema: { params: idParam } }, async (request) => {
    const media = await svc.get(request.params.mediaId);
    const list = await app.db.collection('matches').find({ mediaId: media._id }, { projection: { title: 1 } }).toArray();
    if (!media) throw notFound('Media');
    return list.map((m) => ({ _id: String(m._id), title: m.title }));
  });
}
