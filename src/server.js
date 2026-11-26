// Startup and graceful shutdown.
import { buildConfig, loadDotEnv, ConfigError } from './config.js';
import { buildApp } from './app.js';

loadDotEnv();
let config;
try {
  config = buildConfig(process.env);
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`Configuration error: ${e.message}`);
    process.exit(1);
  }
  throw e;
}

const app = await buildApp({ config });
try {
  await app.listen({ host: config.host, port: config.port });
  app.log.info({ host: config.host, port: config.port, auth: config.authEnabled }, `${config.appName} started`);
} catch (e) {
  app.log.error({ err: e }, 'failed to start');
  process.exit(1);
}

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    const timer = setTimeout(() => process.exit(1), 15000);
    try {
      await app.close();
      clearTimeout(timer);
      process.exit(0);
    } catch (e) {
      app.log.error({ err: e }, 'shutdown error');
      process.exit(1);
    }
  });
}
