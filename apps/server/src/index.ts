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
import { CricketDataProvider, ExternalMatchService } from './cricket/externalProvider.js';
import { WebPushService } from './push/pushService.js';
import { RedisClusterBus } from './realtime/redisBus.js';
import type { PoolClient } from 'pg';

async function bootstrap() {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);

  await waitForDatabase(pool);
  await runMigrations(pool);
  await ensureDemoMatchSeeded(pool);
  await seedDemoFanAccounts(pool);

  const eventBus = config.redisUrl ? new RedisClusterBus(config.redisUrl) : null;
  const wsHub = new WsHub(pool, {
    allowedOrigin: config.publicOrigin,
    onBroadcast: eventBus
      ? (ev) => {
          void eventBus.publish(ev).catch((err) => {
            console.warn('[redis] publish error:', err instanceof Error ? err.message : err);
          });
        }
      : undefined,
  });

  if (eventBus) {
    await eventBus.connect();
    await eventBus.subscribe((ev) => {
      wsHub.broadcast(ev, true);
    });
    console.log('[redis] connected and subscribed for multi-instance WebSocket fanout');
  }

  const llmProvider = createLlmProviderFromConfig(config);
  const externalService = new ExternalMatchService(
    pool,
    new CricketDataProvider(config.cricketDataApiKey ?? ''),
  );
  const pushService = new WebPushService(pool, {
    publicKey: config.vapidPublicKey,
    privateKey: config.vapidPrivateKey,
    subject: config.vapidSubject,
  });
  await pushService.ensureInitialized();

  const commentaryWorker = new CommentaryWorker(pool, llmProvider, {
    cacheEquivalentFacts: config.aiCacheEquivalentFacts,
    rpmLimit: config.aiCommentaryRpmLimit,
    dailyCallLimit: config.aiCommentaryDailyLimit ?? 300,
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
      void pushService
        .dispatchBallPush(committed.ballEvent, committed.inningsEnded ?? null)
        .catch(() => {});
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
    externalService,
    pushService,
    eventBus,
  });

  const server = http.createServer(app);
  wsHub.attachToServer(server);

  // In clustered mode (REDIS_URL set), elect one simulator leader via PostgreSQL advisory lock
  let leaderClient: PoolClient | null = null;
  let leaderTimer: NodeJS.Timeout | null = null;
  const SIM_LEADER_LOCK_ID = 88442211;

  const tryLeadSimulator = async () => {
    if (!config.simulatorEnabled || simulator.status.running) return;
    if (!eventBus) {
      simulator.start();
      return;
    }
    try {
      if (!leaderClient) {
        leaderClient = await pool.connect();
        leaderClient.on('error', () => {
          leaderClient?.release();
          leaderClient = null;
        });
      }
      const lockRes = await leaderClient.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [SIM_LEADER_LOCK_ID],
      );
      if (lockRes.rows[0]?.acquired) {
        console.log('[cluster] acquired simulator leader lock; starting DemoSimulator');
        simulator.start();
      }
    } catch {
      // retry next tick
    }
  };

  if (config.simulatorEnabled) {
    await tryLeadSimulator();
    if (eventBus) {
      leaderTimer = setInterval(() => void tryLeadSimulator(), 5000);
    }
  }
  if (config.aiCommentaryEnabled) {
    commentaryWorker.start();
  }

  server.listen(config.port, () => {
    console.log(`[server] listening on http://localhost:${config.port}`);
  });

  const shutdown = async () => {
    console.log('[server] graceful shutdown initiated...');
    if (leaderTimer) clearInterval(leaderTimer);
    await simulator.stop();
    if (leaderClient) {
      await leaderClient.query('SELECT pg_advisory_unlock($1)', [SIM_LEADER_LOCK_ID]).catch(() => {});
      leaderClient.release();
      leaderClient = null;
    }
    await commentaryWorker.stop();
    await wsHub.close();
    if (eventBus) await eventBus.close();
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
