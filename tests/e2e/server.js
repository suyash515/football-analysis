// Starts an isolated server for browser tests: fresh database and media cache, loopback, no auth.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildConfig } from '../../src/config.js';
import { buildApp } from '../../src/app.js';
import { connectMongo } from '../../src/repositories/db.js';
import { ensureFixtures } from '../fixtures.js';

ensureFixtures();
const uri = `${process.env.TEST_MONGODB_URI || 'mongodb://localhost:27017'}/football_analysis_e2e`;
const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fa-e2e-'));
const config = buildConfig({ HOST: '127.0.0.1', PORT: process.env.E2E_PORT || '3299', AUTH_ENABLED: 'false', MONGODB_URI: uri, MEDIA_CACHE_DIR: mediaDir, LOG_LEVEL: 'warn', NODE_ENV: 'test' });
const mongo = await connectMongo(uri);
await mongo.db.dropDatabase();
const app = await buildApp({ config, mongo });
await app.listen({ host: config.host, port: config.port });
const stop = async () => {
  await app.close();
  await mongo.db.dropDatabase();
  await mongo.client.close();
  fs.rmSync(mediaDir, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
