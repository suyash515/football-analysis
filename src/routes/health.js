// Health check: app + database. Reveals no configuration.
export default async function healthRoutes(app) {
  app.get('/health', {
    schema: {
      response: {
        200: { type: 'object', properties: { status: { type: 'string' }, db: { type: 'string' }, uptimeS: { type: 'integer' } } },
        503: { type: 'object', properties: { status: { type: 'string' }, db: { type: 'string' } } },
      },
    },
  }, async (request, reply) => {
    try {
      await app.db.command({ ping: 1 });
      return { status: 'ok', db: 'ok', uptimeS: Math.round(process.uptime()) };
    } catch {
      return reply.status(503).send({ status: 'degraded', db: 'unavailable' });
    }
  });
}
