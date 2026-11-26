// Match, period and timeline routes. Handlers stay thin: all structural mutations go through MatchService.
import { ObjectId } from 'mongodb';
import { toObjectId } from '../repositories/db.js';
import { badRequest, notFound, unprocessable } from '../lib/errors.js';
import { buildRoster, serializeMatch } from '../services/matchService.js';
import { SCHEMA_VERSION } from '../repositories/db.js';
import { stateAt, sortTimeline, getPeriod } from '../domain/timeline.js';
import { PLAYER_ROLES, ZONES, MATCH_STATES, DIRECTIONS, MAX_PLAYERS_ON_PITCH } from '../domain/actions.js';
import { publicMedia } from '../services/media/mediaService.js';

const OID = '^[a-f0-9]{24}$';
const UUID = '^[0-9a-fA-F-]{8,64}$';
const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: OID } } };
const ms = { type: 'integer', minimum: 0, maximum: 2 ** 40 };
const commandProps = {
  commandId: { type: 'string', pattern: UUID },
  expectedRevision: { type: 'integer', minimum: 0 },
};
const tsProps = {
  id: { type: 'string', pattern: UUID },
  periodId: { type: 'string', maxLength: 40 },
  rawVideoMs: ms,
  playbackRate: { type: 'number', enum: [0.25, 0.5, 1, 1.25, 1.5, 2] },
  timestampMode: { type: 'string', enum: ['corrected', 'exact'] },
  notes: { type: 'string', maxLength: 20000 },
};
const playersSchema = {
  type: 'array',
  maxItems: 30,
  items: { type: 'object', additionalProperties: false, required: ['playerId', 'role'], properties: { playerId: { type: 'string', maxLength: 40 }, role: { type: 'string', enum: PLAYER_ROLES } } },
};
const changesSchema = {
  type: 'array',
  minItems: 1,
  maxItems: MAX_PLAYERS_ON_PITCH,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['slot', 'inPlayerId'],
    properties: { slot: { type: 'integer', minimum: 1, maximum: MAX_PLAYERS_ON_PITCH }, outPlayerId: { type: 'string', maxLength: 40 }, inPlayerId: { type: 'string', maxLength: 40 } },
  },
};
const lineupSchema = {
  type: 'array',
  maxItems: MAX_PLAYERS_ON_PITCH,
  items: { type: 'object', additionalProperties: false, required: ['playerId'], properties: { slot: { type: 'integer', minimum: 1, maximum: MAX_PLAYERS_ON_PITCH }, playerId: { type: 'string', maxLength: 40 } } },
};
const stateEnum = { type: ['string', 'null'], enum: [...MATCH_STATES, null] };

const matchCreateBody = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'teamId', 'playersOnPitch', 'startingLineup'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 200 },
    teamId: { type: 'string', pattern: OID },
    opponent: { type: 'string', maxLength: 120 },
    date: { type: ['string', 'null'], maxLength: 10 },
    notes: { type: 'string', maxLength: 20000 },
    mediaId: { type: ['string', 'null'], pattern: OID },
    playersOnPitch: { type: 'integer', minimum: 1, maximum: MAX_PLAYERS_ON_PITCH },
    startingLineup: { type: 'array', maxItems: MAX_PLAYERS_ON_PITCH, items: { type: 'string', pattern: OID } },
    substitutes: { type: 'array', maxItems: 40, items: { type: 'string', pattern: OID } },
    correctionMs: { type: 'integer', minimum: 0, maximum: 60000 },
    firstPeriod: {
      type: 'object',
      additionalProperties: false,
      required: ['startVideoMs'],
      properties: { name: { type: 'string', maxLength: 60 }, startVideoMs: ms, initialZone: { type: 'string', enum: ZONES }, initialMatchState: { type: 'string', enum: MATCH_STATES } },
    },
  },
};

export default async function matchRoutes(app) {
  const svc = app.matchService;
  const matches = app.db.collection('matches');
  const rosterFor = (teamId, starting, subs, size, prev) => buildRoster(app.db, teamId, starting, subs, size, prev);

  const reply200 = (out) => ({
    revision: out.revision,
    commandId: out.commandId ?? null,
    alreadyApplied: Boolean(out.alreadyApplied),
    noop: Boolean(out.noop),
    upserted: out.upserted,
    deleted: out.deleted,
    periods: out.periods,
    result: out.result,
    warnings: out.warnings || [],
    ...(out.match ? { match: out.match } : {}),
  });

  app.get('/api/matches', async () => {
    const list = await matches
      .aggregate([
        { $sort: { date: -1, updatedAt: -1 } },
        { $project: { title: 1, teamId: 1, teamName: 1, opponent: 1, date: 1, mediaId: 1, lastVideoMs: 1, revision: 1, updatedAt: 1, createdAt: 1, periods: 1, settings: 1, recordCount: { $size: { $ifNull: ['$timeline', []] } } } },
      ])
      .toArray();
    const mediaIds = list.map((m) => m.mediaId).filter(Boolean);
    const media = await app.db.collection('media').find({ _id: { $in: mediaIds } }).toArray();
    const byId = new Map(media.map((m) => [String(m._id), publicMedia(m)]));
    return list.map((m) => ({
      ...m,
      _id: String(m._id),
      teamId: m.teamId ? String(m.teamId) : null,
      mediaId: m.mediaId ? String(m.mediaId) : null,
      media: m.mediaId ? byId.get(String(m.mediaId)) || null : null,
      periodCount: (m.periods || []).length,
      periods: undefined,
    }));
  });

  app.post('/api/matches', { schema: { body: matchCreateBody } }, async (request, reply) => {
    const b = request.body;
    const team = await app.db.collection('teams').findOne({ _id: toObjectId(b.teamId) });
    if (!team) throw notFound('Team');
    let mediaId = null;
    if (b.mediaId) {
      mediaId = toObjectId(b.mediaId);
      if (!(await app.db.collection('media').findOne({ _id: mediaId }))) throw notFound('Media');
    }
    const { roster, startingLineup } = await rosterFor(team._id, b.startingLineup, b.substitutes || [], b.playersOnPitch, []);
    const now = new Date();
    const doc = {
      _id: new ObjectId(),
      schemaVersion: SCHEMA_VERSION,
      title: b.title.trim(),
      teamId: team._id,
      teamName: team.name,
      opponent: (b.opponent || '').trim(),
      date: b.date || null,
      notes: b.notes || '',
      mediaId,
      roster,
      startingLineup,
      periods: [],
      settings: {
        correctionMs: b.correctionMs ?? app.config.defaultCorrectionMs,
        correctionMode: 'fixed',
        defaultPlaybackRate: 1,
        playersOnPitch: b.playersOnPitch,
        precedingWindowMs: 15000,
      },
      timeline: [],
      commandLog: [],
      revision: 1,
      nextSequence: 1,
      lastVideoMs: 0,
      createdAt: now,
      updatedAt: now,
    };
    if (!doc.title) throw badRequest('TITLE_REQUIRED', 'Match title is required');
    if (b.notes && b.notes.length > app.config.maxNoteLength) throw unprocessable('NOTE_TOO_LONG', 'Notes too long');
    await matches.insertOne(doc);
    if (b.firstPeriod) await svc.addPeriod(String(doc._id), { ...b.firstPeriod, expectedRevision: 1 });
    reply.status(201);
    return serializeMatch(await svc.load(String(doc._id)));
  });

  app.get('/api/matches/:id', { schema: { params: idParam } }, async (request) => {
    const m = await svc.load(request.params.id);
    const media = m.mediaId ? await app.db.collection('media').findOne({ _id: m.mediaId }) : null;
    return { ...serializeMatch(m), media: publicMedia(media) };
  });

  app.patch('/api/matches/:id', {
    schema: {
      params: idParam,
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ...commandProps,
          title: { type: 'string', maxLength: 200 },
          teamName: { type: 'string', minLength: 1, maxLength: 120 },
          opponent: { type: 'string', maxLength: 120 },
          date: { type: ['string', 'null'], maxLength: 10 },
          notes: { type: 'string', maxLength: 20000 },
          mediaId: { type: ['string', 'null'], pattern: OID },
          confirmReplaceMedia: { type: 'boolean' },
          startingLineup: { type: 'array', maxItems: MAX_PLAYERS_ON_PITCH, items: { type: 'string', pattern: OID } },
          substitutes: { type: 'array', maxItems: 40, items: { type: 'string', pattern: OID } },
          settings: {
            type: 'object',
            additionalProperties: false,
            properties: { correctionMs: { type: 'integer', minimum: 0, maximum: 60000 }, defaultPlaybackRate: { type: 'number', enum: [0.25, 0.5, 1, 1.25, 1.5, 2] }, precedingWindowMs: { type: 'integer', minimum: 0, maximum: 600000 } },
          },
        },
      },
    },
  }, async (request) => reply200(await svc.updateMatch(request.params.id, request.body, { rosterFor })));

  app.delete('/api/matches/:id', { schema: { params: idParam } }, async (request) => {
    const r = await matches.deleteOne({ _id: toObjectId(request.params.id) });
    if (!r.deletedCount) throw notFound('Match');
    return { deleted: true };
  });

  // ---- periods ----
  const periodBody = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ...commandProps,
      name: { type: 'string', maxLength: 60 },
      startVideoMs: ms,
      initialZone: { type: 'string', enum: ZONES },
      initialMatchState: { type: 'string', enum: MATCH_STATES },
      initialLineup: lineupSchema,
      coverageEndVideoMs: { type: ['integer', 'null'], minimum: 0 },
      confirmBoundaryChange: { type: 'boolean' },
    },
  };
  const periodParams = { type: 'object', required: ['id', 'periodId'], properties: { id: { type: 'string', pattern: OID }, periodId: { type: 'string', maxLength: 40 } } };

  app.post('/api/matches/:id/periods', { schema: { params: idParam, body: { ...periodBody, required: ['startVideoMs'] } } }, async (request, reply) => {
    reply.status(201);
    return reply200(await svc.addPeriod(request.params.id, request.body));
  });
  app.patch('/api/matches/:id/periods/:periodId', { schema: { params: periodParams, body: periodBody } }, async (request) => reply200(await svc.editPeriod(request.params.id, request.params.periodId, request.body)));
  app.delete('/api/matches/:id/periods/:periodId', {
    schema: { params: periodParams, querystring: { type: 'object', properties: { confirm: { type: 'boolean' }, expectedRevision: { type: 'integer' }, commandId: { type: 'string', pattern: UUID } } } },
  }, async (request) => reply200(await svc.removePeriod(request.params.id, request.params.periodId, request.query)));

  app.post('/api/matches/:id/periods/:periodId/end', {
    schema: { params: periodParams, body: { type: 'object', additionalProperties: false, required: ['rawVideoMs'], properties: { ...commandProps, ...tsProps, coverageConfirmed: { type: 'boolean' } } } },
  }, async (request) => reply200(await svc.endPeriod(request.params.id, request.params.periodId, request.body)));

  // ---- progress (resume position never bumps the revision; coverage does) ----
  app.patch('/api/matches/:id/progress', {
    schema: {
      params: idParam,
      body: { type: 'object', additionalProperties: false, properties: { ...commandProps, lastVideoMs: ms, periodId: { type: 'string', maxLength: 40 }, coverageEndVideoMs: { type: ['integer', 'null'], minimum: 0 } } },
    },
  }, async (request) => {
    const b = request.body;
    const out = {};
    if (b.lastVideoMs !== undefined) {
      const r = await matches.updateOne({ _id: toObjectId(request.params.id) }, { $set: { lastVideoMs: b.lastVideoMs } });
      if (!r.matchedCount) throw notFound('Match');
      out.lastVideoMs = b.lastVideoMs;
    }
    if (b.coverageEndVideoMs !== undefined) {
      if (!b.periodId) throw badRequest('PERIOD_REQUIRED', 'periodId is required to update coverage');
      Object.assign(out, reply200(await svc.setCoverage(request.params.id, b)));
    }
    return out;
  });

  // ---- timeline ----
  app.get('/api/matches/:id/timeline', {
    schema: {
      params: idParam,
      querystring: {
        type: 'object',
        properties: {
          periodId: { type: 'string' }, kind: { type: 'string' }, actionCode: { type: 'string' },
          direction: { type: 'string', enum: DIRECTIONS }, playerId: { type: 'string' }, onPitch: { type: 'string' },
          zone: { type: 'string', enum: ZONES },
        },
      },
    },
  }, async (request) => {
    const m = await svc.load(request.params.id);
    const q = request.query;
    let list = sortTimeline(m.timeline || []);
    if (q.periodId) list = list.filter((r) => r.periodId === q.periodId);
    if (q.kind) list = list.filter((r) => r.kind === q.kind);
    if (q.actionCode) list = list.filter((r) => r.actionCode === q.actionCode);
    if (q.direction) list = list.filter((r) => r.direction === q.direction);
    if (q.playerId) list = list.filter((r) => (r.players || []).some((p) => p.playerId === q.playerId) || (r.changes || []).some((c) => c.inPlayerId === q.playerId || c.outPlayerId === q.playerId));
    if (q.onPitch || q.zone) {
      list = list.filter((r) => {
        const s = stateAt(m, r.videoMs, { sequence: r.sequence, inclusive: false });
        if (q.onPitch && !s.lineup.some((x) => x.playerId === q.onPitch)) return false;
        if (q.zone && s.zone !== q.zone) return false;
        return true;
      });
    }
    return { revision: m.revision, records: list };
  });

  app.post('/api/matches/:id/events', {
    schema: {
      params: idParam,
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['actionCode', 'rawVideoMs'],
        properties: {
          ...commandProps, ...tsProps,
          actionCode: { type: 'string', maxLength: 40 },
          direction: { type: 'string', enum: DIRECTIONS },
          players: playersSchema,
          matchStateEffect: stateEnum,
          relatedEventId: { type: ['string', 'null'], pattern: UUID },
        },
      },
    },
  }, async (request, reply) => {
    const out = await svc.createEvent(request.params.id, request.body);
    reply.status(out.alreadyApplied ? 200 : 201);
    return reply200(out);
  });

  app.post('/api/matches/:id/substitutions', {
    schema: { params: idParam, body: { type: 'object', additionalProperties: false, required: ['rawVideoMs', 'changes'], properties: { ...commandProps, ...tsProps, changes: changesSchema } } },
  }, async (request, reply) => {
    const out = await svc.createSubstitution(request.params.id, request.body);
    reply.status(out.alreadyApplied ? 200 : 201);
    return reply200(out);
  });

  app.post('/api/matches/:id/zones', {
    schema: { params: idParam, body: { type: 'object', additionalProperties: false, required: ['rawVideoMs', 'zone'], properties: { ...commandProps, ...tsProps, zone: { type: 'string', enum: ZONES } } } },
  }, async (request, reply) => {
    const out = await svc.setZone(request.params.id, request.body);
    reply.status(out.noop || out.alreadyApplied ? 200 : 201);
    return reply200(out);
  });

  app.post('/api/matches/:id/match-state', {
    schema: {
      params: idParam,
      body: { type: 'object', additionalProperties: false, required: ['rawVideoMs', 'state'], properties: { ...commandProps, ...tsProps, state: { type: 'string', enum: MATCH_STATES }, actionCode: { type: 'string', enum: ['play_restart', 'manual'] } } },
    },
  }, async (request, reply) => {
    const out = await svc.setMatchState(request.params.id, request.body);
    reply.status(out.alreadyApplied ? 200 : 201);
    return reply200(out);
  });

  const recordParams = { type: 'object', required: ['id', 'recordId'], properties: { id: { type: 'string', pattern: OID }, recordId: { type: 'string', pattern: UUID } } };
  app.patch('/api/matches/:id/timeline/:recordId', {
    schema: {
      params: recordParams,
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ...commandProps,
          videoMs: ms,
          rawVideoMs: ms,
          timestampMode: { type: 'string', enum: ['corrected', 'exact'] },
          notes: { type: 'string', maxLength: 20000 },
          actionCode: { type: 'string', maxLength: 40 },
          direction: { type: 'string', enum: DIRECTIONS },
          players: playersSchema,
          matchStateEffect: stateEnum,
          relatedEventId: { type: ['string', 'null'], pattern: UUID },
          changes: { type: 'array', minItems: 1, maxItems: MAX_PLAYERS_ON_PITCH, items: { type: 'object', additionalProperties: false, required: ['slot', 'outPlayerId', 'inPlayerId'], properties: { slot: { type: 'integer', minimum: 1 }, outPlayerId: { type: 'string' }, inPlayerId: { type: 'string' } } } },
          zone: { type: 'string', enum: ZONES },
          state: { type: 'string', enum: MATCH_STATES },
          moveSequence: { type: 'string', enum: ['earlier', 'later'] },
          confirmBoundaryChange: { type: 'boolean' },
        },
      },
    },
  }, async (request) => reply200(await svc.editRecord(request.params.id, request.params.recordId, request.body)));

  app.delete('/api/matches/:id/timeline/:recordId', {
    schema: { params: recordParams, querystring: { type: 'object', properties: { expectedRevision: { type: 'integer' }, commandId: { type: 'string', pattern: UUID }, confirmBoundaryChange: { type: 'boolean' } } } },
  }, async (request) => reply200(await svc.deleteRecord(request.params.id, request.params.recordId, request.query)));

  app.post('/api/matches/:id/undo', {
    schema: { params: idParam, body: { type: 'object', additionalProperties: false, required: ['commandId'], properties: { commandId: { type: 'string', pattern: UUID }, undoCommandId: { type: 'string', pattern: UUID }, expectedRevision: { type: 'integer', minimum: 0 } } } },
  }, async (request) => reply200(await svc.undo(request.params.id, request.body)));

  app.get('/api/matches/:id/state', {
    schema: { params: idParam, querystring: { type: 'object', required: ['videoMs'], properties: { videoMs: ms, sequence: { type: 'integer', minimum: 0 }, inclusive: { type: 'boolean' } } } },
  }, async (request) => {
    const m = await svc.load(request.params.id);
    const { videoMs, sequence, inclusive } = request.query;
    return { revision: m.revision, ...stateAt(m, videoMs, { sequence: sequence ?? null, inclusive: Boolean(inclusive) }) };
  });

  // Convenience: final lineup of a period (used by "copy previous period's lineup").
  app.get('/api/matches/:id/periods/:periodId/final-lineup', { schema: { params: periodParams } }, async (request) => {
    const m = await svc.load(request.params.id);
    const p = getPeriod(m, request.params.periodId);
    if (!p) throw notFound('Period');
    const { finalLineup } = await import('../domain/timeline.js');
    return { lineup: finalLineup(m, p) };
  });
}
