import http from 'node:http';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded, seedDemoFanAccounts } from './db/seed.js';
import { DemoSimulator } from './simulator/engine.js';
import { createApp } from './app.js';

async function bootstrap() {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);

  await runMigrations(pool);
  await ensureDemoMatchSeeded(pool);
  await seedDemoFanAccounts(pool);

  let simulator: DemoSimulator | null = null;
  simulator = new DemoSimulator(
    pool,
    DEMO_MATCH_ID,
    config.demoIntervalMs,
    config.aiCommentaryEnabled,
    () => {
      // Realtime WebSocket hub fan-out will be attached in Phase 2
    },
  );

  const app = createApp({
    pool,
    config,
    getSimulator: () => simulator,
  });

  const server = http.createServer(app);

  if (config.simulatorEnabled) {
    simulator.start();
  }

  server.listen(config.port, () => {
    console.log(`[server] listening on http://localhost:${config.port}`);
  });

  const shutdown = async () => {
    console.log('[server] graceful shutdown initiated...');
    if (simulator) {
      await simulator.stop();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('[server] fatal startup error:', err);
  process.exit(1);
});
