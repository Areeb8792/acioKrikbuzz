import http from 'node:http';
import { loadConfig } from './config.js';
import { createPool, waitForDatabase } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded, seedDemoFanAccounts } from './db/seed.js';
import { DemoSimulator } from './simulator/engine.js';
import { WsHub } from './realtime/wsHub.js';
import { createApp, createLlmProviderFromConfig } from './app.js';
import { CommentaryWorker } from './ai/commentaryWorker.js';
import { generateGroundedInningsSummary } from './ai/inningsSummary.js';

async function bootstrap() {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);

  await waitForDatabase(pool);
  await runMigrations(pool);
  await ensureDemoMatchSeeded(pool);
  await seedDemoFanAccounts(pool);

  const wsHub = new WsHub(pool, { allowedOrigin: config.publicOrigin });
  const llmProvider = createLlmProviderFromConfig(config);

  const commentaryWorker = new CommentaryWorker(pool, llmProvider, {
    cacheEquivalentFacts: config.aiCacheEquivalentFacts,
    rpmLimit: config.aiCommentaryRpmLimit,
    batchSize: config.aiCommentaryBatchSize,
    onCommentaryReady: (event) => {
      wsHub.broadcast(event);
    },
  });

  const simulator = new DemoSimulator(
    pool,
    DEMO_MATCH_ID,
    config.demoIntervalMs,
    config.aiCommentaryEnabled,
    (committed) => {
      wsHub.broadcast(committed.ballEvent);
      if (committed.inningsEnded) {
        wsHub.broadcast(committed.inningsEnded);
        void generateGroundedInningsSummary(
          pool,
          committed.inningsEnded.matchId,
          committed.inningsEnded.cycle,
          committed.inningsEnded.innings as 1 | 2,
          llmProvider,
        )
          .then((summary) => {
            if (summary) wsHub.broadcast(summary);
          })
          .catch(() => {});
      }
      if (committed.matchReset) wsHub.broadcast(committed.matchReset);
      if (committed.leaderboardEvent) wsHub.broadcast(committed.leaderboardEvent);
    },
  );

  const app = createApp({
    pool,
    config,
    getSimulator: () => simulator,
    getAiMetrics: () => commentaryWorker.metrics,
    llmProvider,
    onBroadcastChat: (chatEvent) => wsHub.broadcast(chatEvent),
  });

  const server = http.createServer(app);
  wsHub.attachToServer(server);

  if (config.simulatorEnabled) {
    simulator.start();
  }
  if (config.aiCommentaryEnabled) {
    commentaryWorker.start();
  }

  server.listen(config.port, () => {
    console.log(`[server] listening on http://localhost:${config.port}`);
  });

  const shutdown = async () => {
    console.log('[server] graceful shutdown initiated...');
    await simulator.stop();
    await commentaryWorker.stop();
    await wsHub.close();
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
