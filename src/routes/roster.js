// Teams and players (roster). Players are archived, never hard-deleted, so historical matches stay stable.
import { toObjectId } from '../repositories/db.js';
import { badRequest, notFound } from '../lib/errors.js';

const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{24}$' } } };
const str = (max) => ({ type: 'string', maxLength: max });
const nullableStr = (max) => ({ type: ['string', 'null'], maxLength: max });

const teamBody = {
  type: 'object',
  additionalProperties: false,
  properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, shortName: nullableStr(20), notes: nullableStr(2000), archived: { type: 'boolean' } },
};
const playerBody = {
  type: 'object',
  additionalProperties: false,
  properties: {
    teamId: { type: 'string', pattern: '^[a-f0-9]{24}$' },
    displayName: { type: 'string', minLength: 1, maxLength: 80 },
    shirtNumber: { type: ['integer', 'null'], minimum: 0, maximum: 999 },
    position: nullableStr(40),
    archived: { type: 'boolean' },
  },
};

export function serializeDoc(d) {
  if (!d) return d;
  const out = { ...d, _id: String(d._id) };
  if (d.teamId) out.teamId = String(d.teamId);
  return out;
}

export default async function rosterRoutes(app) {
  const teams = app.db.collection('teams');
  const players = app.db.collection('players');

  async function getTeam(id) {
    const t = await teams.findOne({ _id: toObjectId(id) });
    if (!t) throw notFound('Team');
    return t;
  }

  app.get('/api/teams', async (request) => {
    const includeArchived = request.query.includeArchived === '1' || request.query.includeArchived === 'true';
    const list = await teams.find(includeArchived ? {} : { archivedAt: null }).sort({ name: 1 }).toArray();
    const counts = await players.aggregate([{ $match: { archivedAt: null } }, { $group: { _id: '$teamId', n: { $sum: 1 } } }]).toArray();
    const byTeam = new Map(counts.map((c) => [String(c._id), c.n]));
    return list.map((t) => ({ ...serializeDoc(t), activePlayers: byTeam.get(String(t._id)) || 0 }));
  });

  app.post('/api/teams', { schema: { body: { ...teamBody, required: ['name'] } } }, async (request, reply) => {
    const now = new Date();
    const doc = { name: request.body.name.trim(), shortName: request.body.shortName?.trim() || null, notes: request.body.notes || '', archivedAt: null, createdAt: now, updatedAt: now };
    if (!doc.name) throw badRequest('NAME_REQUIRED', 'Team name is required');
    const r = await teams.insertOne(doc);
    reply.status(201);
    return serializeDoc({ ...doc, _id: r.insertedId });
  });

  app.patch('/api/teams/:id', { schema: { params: idParam, body: teamBody } }, async (request) => {
    await getTeam(request.params.id);
    const $set = { updatedAt: new Date() };
    if (request.body.name !== undefined) $set.name = request.body.name.trim();
    if (request.body.shortName !== undefined) $set.shortName = request.body.shortName?.trim() || null;
    if (request.body.notes !== undefined) $set.notes = request.body.notes || '';
    if (request.body.archived !== undefined) $set.archivedAt = request.body.archived ? new Date() : null;
    await teams.updateOne({ _id: toObjectId(request.params.id) }, { $set });
    return serializeDoc(await getTeam(request.params.id));
  });

  app.delete('/api/teams/:id', { schema: { params: idParam } }, async (request) => {
    await getTeam(request.params.id);
    await teams.updateOne({ _id: toObjectId(request.params.id) }, { $set: { archivedAt: new Date(), updatedAt: new Date() } });
    return serializeDoc(await getTeam(request.params.id));
  });

  app.get('/api/players', async (request) => {
    const q = {};
    if (request.query.teamId) {
      const t = toObjectId(request.query.teamId);
      if (!t) throw badRequest('INVALID_ID', 'Invalid teamId');
      q.teamId = t;
    }
    if (!(request.query.includeArchived === '1' || request.query.includeArchived === 'true')) q.archivedAt = null;
    const list = await players.find(q).sort({ shirtNumber: 1, displayName: 1 }).toArray();
    return list.map(serializeDoc);
  });

  app.post('/api/players', { schema: { body: { ...playerBody, required: ['teamId', 'displayName'] } } }, async (request, reply) => {
    await getTeam(request.body.teamId);
    const now = new Date();
    const doc = {
      teamId: toObjectId(request.body.teamId),
      displayName: request.body.displayName.trim(),
      shirtNumber: request.body.shirtNumber ?? null,
      position: request.body.position?.trim() || null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    if (!doc.displayName) throw badRequest('NAME_REQUIRED', 'Player name is required');
    const r = await players.insertOne(doc);
    reply.status(201);
    return serializeDoc({ ...doc, _id: r.insertedId });
  });

  app.patch('/api/players/:id', { schema: { params: idParam, body: playerBody } }, async (request) => {
    const _id = toObjectId(request.params.id);
    if (!(await players.findOne({ _id }))) throw notFound('Player');
    const $set = { updatedAt: new Date() };
    if (request.body.displayName !== undefined) $set.displayName = request.body.displayName.trim();
    if (request.body.shirtNumber !== undefined) $set.shirtNumber = request.body.shirtNumber;
    if (request.body.position !== undefined) $set.position = request.body.position?.trim() || null;
    if (request.body.teamId !== undefined) {
      await getTeam(request.body.teamId);
      $set.teamId = toObjectId(request.body.teamId);
    }
    if (request.body.archived !== undefined) $set.archivedAt = request.body.archived ? new Date() : null;
    await players.updateOne({ _id }, { $set });
    return serializeDoc(await players.findOne({ _id }));
  });

  // DELETE archives (match rosters keep their own name snapshots).
  app.delete('/api/players/:id', { schema: { params: idParam } }, async (request) => {
    const _id = toObjectId(request.params.id);
    if (!(await players.findOne({ _id }))) throw notFound('Player');
    await players.updateOne({ _id }, { $set: { archivedAt: new Date(), updatedAt: new Date() } });
    return serializeDoc(await players.findOne({ _id }));
  });
}
