// Action library configuration and keyboard settings (spec §6, §7).
import { toObjectId } from '../repositories/db.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { findShortcutCollisions, ASSIGNABLE_CODES, ZONE_TOGGLE_CODES, DIRECTION_MODES, PLAYER_ROLES, MATCH_STATES, BUILT_IN_CODES } from '../domain/actions.js';
import { serializeDoc } from './roster.js';

const idParam = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9]{24}$' } } };
const roleOrNull = { type: ['string', 'null'], enum: [...PLAYER_ROLES, null] };
const actionBody = {
  type: 'object',
  additionalProperties: false,
  properties: {
    code: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,39}$' },
    label: { type: 'string', minLength: 1, maxLength: 60 },
    category: { type: 'string', minLength: 1, maxLength: 40 },
    shortcut: { type: ['string', 'null'], maxLength: 20 },
    directionMode: { type: 'string', enum: Object.keys(DIRECTION_MODES) },
    supportsPlayers: { type: 'boolean' },
    requiresPlayer: { type: 'boolean' },
    askPlayer: { type: 'boolean' },
    defaultMatchStateEffect: { type: ['string', 'null'], enum: [...MATCH_STATES, null] },
    playerRoleDefaults: {
      type: 'object',
      additionalProperties: false,
      properties: { F: roleOrNull, A: roleOrNull, unknown: roleOrNull, none: roleOrNull },
    },
    help: { type: 'string', maxLength: 500 },
    enabled: { type: 'boolean' },
  },
};

export const KEYBOARD_DEFAULTS = { zoneToggleCode: 'Backquote' };

export default async function actionRoutes(app) {
  const col = app.db.collection('action_types');
  const settings = app.db.collection('app_settings');

  async function keyboardSettings() {
    const s = await settings.findOne({ _id: 'keyboard' });
    return { ...KEYBOARD_DEFAULTS, ...(s ? { zoneToggleCode: s.zoneToggleCode } : {}) };
  }

  async function assertNoCollision(candidate, excludeId = null, kb = null) {
    const all = await col.find({ archivedAt: null }).toArray();
    const list = all.filter((x) => !excludeId || String(x._id) !== String(excludeId));
    if (candidate) list.push(candidate);
    const problems = findShortcutCollisions(list, kb || (await keyboardSettings()));
    if (problems.length) {
      throw conflict('SHORTCUT_COLLISION', `Shortcut conflict on ${problems.map((p) => p.code).join(', ')}`, { collisions: problems });
    }
  }

  app.get('/api/action-types', async (request) => {
    const includeArchived = request.query.includeArchived === '1' || request.query.includeArchived === 'true';
    const list = await col.find(includeArchived ? {} : { archivedAt: null }).sort({ category: 1, label: 1 }).toArray();
    return list.map(serializeDoc);
  });

  // Custom actions are always plain events: a label can never execute structural behavior.
  app.post('/api/action-types', { schema: { body: { ...actionBody, required: ['code', 'label', 'category'] } } }, async (request, reply) => {
    const b = request.body;
    if (BUILT_IN_CODES.has(b.code) || (await col.findOne({ code: b.code }))) throw conflict('DUPLICATE_CODE', 'An action with this code already exists');
    if (b.shortcut && !ASSIGNABLE_CODES.includes(b.shortcut)) throw unprocessable('INVALID_SHORTCUT', 'That key is reserved or unsupported');
    const now = new Date();
    const doc = {
      code: b.code,
      label: b.label.trim(),
      category: b.category.trim(),
      shortcut: b.shortcut || null,
      commandType: 'event',
      directionMode: b.directionMode || 'FA',
      supportsPlayers: b.supportsPlayers ?? true,
      requiresPlayer: b.requiresPlayer ?? false,
      askPlayer: b.askPlayer ?? true,
      defaultMatchStateEffect: b.defaultMatchStateEffect ?? null,
      playerRoleDefaults: { F: 'performer', A: null, unknown: null, none: null, ...(b.playerRoleDefaults || {}) },
      help: b.help || '',
      builtIn: false,
      enabled: b.enabled ?? true,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await assertNoCollision(doc);
    const r = await col.insertOne(doc);
    reply.status(201);
    return serializeDoc({ ...doc, _id: r.insertedId });
  });

  app.patch('/api/action-types/:id', { schema: { params: idParam, body: actionBody } }, async (request) => {
    const _id = toObjectId(request.params.id);
    const current = await col.findOne({ _id });
    if (!current) throw notFound('Action');
    const b = request.body;
    if (b.code !== undefined && b.code !== current.code) throw unprocessable('IMMUTABLE_CODE', 'Action codes are immutable');
    if (b.shortcut && !ASSIGNABLE_CODES.includes(b.shortcut)) throw unprocessable('INVALID_SHORTCUT', 'That key is reserved or unsupported');
    if (current.builtIn && current.commandType !== 'event' && b.directionMode !== undefined && b.directionMode !== current.directionMode) {
      throw unprocessable('IMMUTABLE_COMMAND', 'Command actions keep their direction mode');
    }
    const $set = { updatedAt: new Date() };
    for (const f of ['label', 'category', 'shortcut', 'directionMode', 'supportsPlayers', 'requiresPlayer', 'askPlayer', 'defaultMatchStateEffect', 'help', 'enabled']) {
      if (b[f] !== undefined) $set[f] = typeof b[f] === 'string' && f !== 'shortcut' ? b[f].trim() : b[f];
    }
    if (b.playerRoleDefaults) $set.playerRoleDefaults = { ...current.playerRoleDefaults, ...b.playerRoleDefaults };
    await assertNoCollision({ ...current, ...$set }, _id);
    await col.updateOne({ _id }, { $set });
    return serializeDoc(await col.findOne({ _id }));
  });

  // Archive (never hard-delete definitions referenced by events; built-ins are archived too).
  app.delete('/api/action-types/:id', { schema: { params: idParam } }, async (request) => {
    const _id = toObjectId(request.params.id);
    const current = await col.findOne({ _id });
    if (!current) throw notFound('Action');
    const referenced = await app.db.collection('matches').findOne({ 'timeline.actionCode': current.code }, { projection: { _id: 1 } });
    if (!current.builtIn && !referenced) {
      await col.deleteOne({ _id });
      return { deleted: true, archived: false };
    }
    await col.updateOne({ _id }, { $set: { archivedAt: new Date(), enabled: false, shortcut: null, updatedAt: new Date() } });
    return { deleted: false, archived: true };
  });

  app.post('/api/action-types/:id/restore', { schema: { params: idParam } }, async (request) => {
    const _id = toObjectId(request.params.id);
    const current = await col.findOne({ _id });
    if (!current) throw notFound('Action');
    await col.updateOne({ _id }, { $set: { archivedAt: null, enabled: true, updatedAt: new Date() } });
    return serializeDoc(await col.findOne({ _id }));
  });

  app.get('/api/settings/keyboard', async () => ({ ...(await keyboardSettings()), zoneToggleOptions: ZONE_TOGGLE_CODES }));

  app.put('/api/settings/keyboard', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['zoneToggleCode'], properties: { zoneToggleCode: { type: 'string', enum: ZONE_TOGGLE_CODES } } } },
  }, async (request) => {
    const kb = { zoneToggleCode: request.body.zoneToggleCode };
    await assertNoCollision(null, null, kb);
    await settings.updateOne({ _id: 'keyboard' }, { $set: { ...kb, updatedAt: new Date() } }, { upsert: true });
    return { ...kb, zoneToggleOptions: ZONE_TOGGLE_CODES };
  });
}
