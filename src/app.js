// Builds the Fastify instance (used by server.js and by integration tests).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { AppError } from './lib/errors.js';
import authPlugin from './plugins/auth.js';
import { connectMongo, initDatabase, seedDefaultActions } from './repositories/db.js';
import { MatchService } from './services/matchService.js';
import { MediaService } from './services/media/mediaService.js';
import healthRoutes from './routes/health.js';
import rosterRoutes from './routes/roster.js';
import actionRoutes from './routes/actions.js';
import matchRoutes from './routes/matches.js';
import mediaRoutes from './routes/media.js';
import reportRoutes from './routes/reports.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

/**
 * @param {object} opts { config, mongo? ({client, db}), driveTransport?, logger? }
 */
export async function buildApp({ config, mongo = null, driveTransport, logger } = {}) {
  const app = Fastify({
    logger: logger ?? {
      level: config.logLevel,
      redact: { paths: ['req.headers.cookie', 'req.headers["x-csrf-token"]', 'res.headers["set-cookie"]'], remove: true },
      serializers: {
        // Never log query strings (could contain resource keys or tokens).
        req: (req) => ({ method: req.method, url: String(req.url).split('?')[0], remoteAddress: req.ip }),
      },
    },
    trustProxy: config.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: 'array', useDefaults: true, allErrors: false } },
  });

  const ownsMongo = !mongo;
  const { client, db } = mongo || (await connectMongo(config.mongodbUri));
  await initDatabase(db);
  await seedDefaultActions(db);

  app.decorate('config', config);
  app.decorate('db', db);
  app.decorate('matchService', new MatchService({ db, config, log: app.log }));
  const mediaService = new MediaService({ db, config, log: app.log, ...(driveTransport ? { transport: driveTransport } : {}) });
  app.decorate('mediaService', mediaService);

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details ?? {} } });
    }
    if (err.validation) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: err.message, details: { validation: err.validation.map((v) => ({ path: v.instancePath, message: v.message })) } } });
    }
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) {
      request.log.error({ err }, 'unhandled error');
      return reply.status(500).send({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred', details: {} } });
    }
    return reply.status(status).send({ error: { code: err.code || 'REQUEST_ERROR', message: err.message, details: {} } });
  });
  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found', details: {} } });
  });

  await app.register(cookie, { secret: config.sessionSecret || 'local-mode-unsigned-cookies-not-used' });
  await app.register(multipart, { limits: { fileSize: config.maxVideoBytes, files: 1, fields: 5, fieldSize: 1024 } });
  await app.register(authPlugin, { config, db });

  // Static frontend; vendor libraries served locally (no CDN). Shared pure domain modules for the browser.
  // @fastify/static ≥ 10 passes a Fastify reply; older versions the raw response.
  const noStore = (res) => (typeof res.header === 'function' ? res.header('Cache-Control', 'no-cache') : res.setHeader('Cache-Control', 'no-cache'));
  await app.register(fastifyStatic, { root: path.join(here, 'public'), prefix: '/', setHeaders: noStore });
  await app.register(fastifyStatic, { root: path.join(here, 'domain'), prefix: '/domain/', decorateReply: false, setHeaders: noStore });
  await app.register(fastifyStatic, { root: path.join(root, 'node_modules/bootstrap/dist'), prefix: '/vendor/bootstrap/', decorateReply: false });
  await app.register(fastifyStatic, { root: path.join(root, 'node_modules/bootstrap-icons/font'), prefix: '/vendor/bootstrap-icons/', decorateReply: false });
  await app.register(fastifyStatic, { root: path.join(root, 'node_modules/jquery/dist'), prefix: '/vendor/jquery/', decorateReply: false });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('X-Frame-Options', 'DENY');
    if (!request.url.startsWith('/api/media/')) {
      reply.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    }
    return payload;
  });

  await app.register(healthRoutes);
  await app.register(rosterRoutes);
  await app.register(actionRoutes);
  await app.register(matchRoutes);
  await app.register(mediaRoutes);
  await app.register(reportRoutes);

  await mediaService.init();

  app.addHook('onClose', async () => {
    await mediaService.shutdown();
    if (ownsMongo) await client.close();
  });
  return app;
}
