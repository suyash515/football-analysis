// Analytics and exports (spec §14, §15). Computed on demand from the timeline.
import { computeAnalytics } from '../domain/analytics.js';
import { badRequest } from '../lib/errors.js';
import { buildTables, exportCsvZip, exportEventsCsv, exportXlsx, exportJson, safeFileBase } from '../services/exportService.js';

const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{24}$' } } };

export default async function reportRoutes(app) {
  const svc = app.matchService;

  async function loadWithMedia(id) {
    const match = await svc.load(id);
    const media = match.mediaId ? await app.db.collection('media').findOne({ _id: match.mediaId }) : null;
    return { match, media };
  }

  app.get('/api/matches/:id/analytics', {
    schema: { params: idParam, querystring: { type: 'object', properties: { cutoffMs: { type: 'integer', minimum: 0 } } } },
  }, async (request) => {
    const { match, media } = await loadWithMedia(request.params.id);
    return computeAnalytics(match, {
      cutoffMs: request.query.cutoffMs ?? null,
      mediaDurationMs: media?.durationMs ?? null,
      precedingWindowMs: match.settings?.precedingWindowMs ?? 15000,
    });
  });

  app.get('/api/matches/:id/export', {
    schema: {
      params: idParam,
      querystring: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: ['csv', 'events-csv', 'xlsx', 'json'], default: 'csv' },
          cutoffMs: { type: 'integer', minimum: 0 },
          includeMediaSource: { type: 'boolean', default: false },
        },
      },
    },
  }, async (request, reply) => {
    const { match, media } = await loadWithMedia(request.params.id);
    const { format, cutoffMs, includeMediaSource } = request.query;
    const tables = buildTables(match, { mediaDurationMs: media?.durationMs ?? null, cutoffMs: cutoffMs ?? null, media, includeMediaSource });
    const base = safeFileBase(match);
    let body;
    let type;
    let name;
    switch (format) {
      case 'csv':
        body = exportCsvZip(tables);
        type = 'application/zip';
        name = `${base}-csv.zip`;
        break;
      case 'events-csv':
        body = exportEventsCsv(tables);
        type = 'text/csv; charset=utf-8';
        name = `${base}-events.csv`;
        break;
      case 'xlsx':
        body = await exportXlsx(tables);
        type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        name = `${base}.xlsx`;
        break;
      case 'json':
        body = exportJson(match, { media, includeMediaSource, tables });
        type = 'application/json; charset=utf-8';
        name = `${base}-backup.json`;
        break;
      default:
        throw badRequest('INVALID_FORMAT', 'Unknown export format');
    }
    reply.header('Content-Type', type);
    reply.header('Content-Disposition', `attachment; filename="${name}"`);
    reply.header('Cache-Control', 'no-store');
    return reply.send(body);
  });
}
