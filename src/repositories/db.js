// MongoDB connection, idempotent initialization (indexes + migration metadata) and default action seeding.
import { MongoClient, ObjectId } from 'mongodb';
import { DEFAULT_ACTIONS } from '../domain/actions.js';

export const SCHEMA_VERSION = 1;

export async function connectMongo(uri) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, ignoreUndefined: true });
  await client.connect();
  return { client, db: client.db() };
}

/** Idempotent: safe to run on every startup. */
export async function initDatabase(db) {
  await Promise.all([
    db.collection('teams').createIndex({ name: 1 }),
    db.collection('players').createIndex({ teamId: 1, displayName: 1 }),
    db.collection('action_types').createIndex({ code: 1 }, { unique: true }),
    db.collection('matches').createIndex({ date: -1 }),
    db.collection('matches').createIndex({ updatedAt: -1 }),
    db.collection('media').createIndex({ fingerprint: 1, status: 1 }),
    db.collection('media_jobs').createIndex({ status: 1, createdAt: 1 }),
    db.collection('media_jobs').createIndex({ mediaId: 1 }),
    db.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
  await db.collection('meta').updateOne(
    { _id: 'schema' },
    { $setOnInsert: { createdAt: new Date() }, $set: { version: SCHEMA_VERSION, initializedAt: new Date() } },
    { upsert: true },
  );
}

/** Insert missing default actions without overwriting analyst customizations. Returns inserted count. */
export async function seedDefaultActions(db) {
  const col = db.collection('action_types');
  const existing = await col.find({}, { projection: { code: 1, shortcut: 1, archivedAt: 1, enabled: 1 } }).toArray();
  const codes = new Set(existing.map((x) => x.code));
  const used = new Set(existing.filter((x) => x.shortcut && !x.archivedAt && x.enabled !== false).map((x) => x.shortcut));
  const now = new Date();
  let inserted = 0;
  for (const def of DEFAULT_ACTIONS) {
    if (codes.has(def.code)) continue;
    // Do not create a collision with a shortcut the analyst re-assigned to a custom action.
    const shortcut = def.shortcut && !used.has(def.shortcut) ? def.shortcut : null;
    await col.insertOne({ ...def, shortcut, archivedAt: null, createdAt: now, updatedAt: now });
    if (shortcut) used.add(shortcut);
    inserted += 1;
  }
  return inserted;
}

export function toObjectId(id) {
  if (id instanceof ObjectId) return id;
  if (typeof id !== 'string' || !ObjectId.isValid(id) || id.length !== 24) return null;
  return new ObjectId(id);
}

export { ObjectId };
