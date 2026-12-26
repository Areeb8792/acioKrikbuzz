import http from 'node:http';
import { WebSocket } from 'ws';
import dotenv from 'dotenv';
import path from 'node:path';
import type { BallEvent } from '@krikbuzz/contracts';
import { createPool } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import { createApp } from '../../apps/server/src/app.js';
import { DemoSimulator } from '../../apps/server/src/simulator/engine.js';
import { WsHub } from '../../apps/server/src/realtime/wsHub.js';
import type { ServerConfig } from '../../apps/server/src/config.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

interface ClientMetric {
  id: number;
  ws: WebSocket;
  received: Map<number, { publishLatencyMs: number; commitLatencyMs: number; receivedAt: number }>;
  duplicates: number;
  outOfOrder: number;
  lastSeq: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx]!;
}

async function runLoadTest() {
  const clientCount = Number(process.env.WS50_CLIENTS ?? 50);
  const deliveryCount = Number(process.env.WS50_DELIVERIES ?? 60);
  const intervalMs = Number(process.env.WS50_INTERVAL_MS ?? 350);
  const targetOrigin = process.env.WS50_ORIGIN; // e.g. https://your-live-domain.com

  let baseHttpUrl = targetOrigin;
  let cleanup: (() => Promise<void>) | null = null;
  let simulator: DemoSimulator | null = null;

  if (!baseHttpUrl) {
    const dbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
    if (!dbUrl) throw new Error('TEST_DATABASE_URL or DATABASE_URL required for local ws50 run');

    const pool = createPool(dbUrl);
    await runMigrations(pool);
    await pool.query('TRUNCATE users, matches CASCADE');
    await ensureDemoMatchSeeded(pool);

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: dbUrl,
      testDatabaseUrl: dbUrl,
      jwtSecret: 'ws50-load-test-jwt-secret-32-chars',
      jwtExpiresIn: '1h',
      demoIntervalMs: intervalMs,
      simulatorEnabled: false,
      llmProvider: 'fake',
      llmApiKey: '',
      llmModel: 'gemini-3.5-flash-lite',
      llmModerationModel: 'gemini-3.5-flash-lite',
      llmAskModel: 'gemini-3.8-flash',
      llmTimeoutMs: 5000,
      aiCommentaryEnabled: false,
      aiCacheEquivalentFacts: true,
      aiCommentaryRpmLimit: 10,
      adminBootstrapEmail: undefined,
      adminBootstrapPassword: undefined,
      adminBootstrapName: 'Admin',
    };

    const wsHub = new WsHub(pool, { reconcileIntervalMs: 60000 });
    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, intervalMs, false, (committed) => {
      wsHub.broadcast(committed.ballEvent);
    });

    const app = createApp({ pool, config, getSimulator: () => simulator });
    const server = http.createServer(app);
    wsHub.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
    baseHttpUrl = `http://127.0.0.1:${addr.port}`;

    cleanup = async () => {
      await simulator?.stop();
      await wsHub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pool.end();
    };
  }

  try {
    const snapRes = await fetch(`${baseHttpUrl}/api/matches/demo/snapshot`);
    if (!snapRes.ok) throw new Error(`Snapshot failed: ${snapRes.status}`);
    const snap = (await snapRes.json()) as { asOfSeq: number };
    const startSeq = snap.asOfSeq;

    const wsOrigin = baseHttpUrl.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
    const clients: ClientMetric[] = [];

    // Connect 50 simultaneous raw WS clients at startSeq
    await Promise.all(
      Array.from({ length: clientCount }).map(
        (_, i) =>
          new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(`${wsOrigin}/ws?matchId=demo&since=${startSeq}`);
            const metric: ClientMetric = {
              id: i,
              ws,
              received: new Map(),
              duplicates: 0,
              outOfOrder: 0,
              lastSeq: startSeq,
            };
            clients.push(metric);

            const timer = setTimeout(() => reject(new Error(`Client ${i} open timeout`)), 10000);
            ws.on('open', () => {
              clearTimeout(timer);
              resolve();
            });
            ws.on('error', (err) => {
              clearTimeout(timer);
              reject(err);
            });
            ws.on('message', (raw) => {
              const receivedAt = Date.now();
              const msg = JSON.parse(String(raw)) as { type: string };
              if (msg.type !== 'ball') return;
              const ball = msg as BallEvent;
              if (ball.seq <= startSeq) return;

              if (metric.received.has(ball.seq)) {
                metric.duplicates += 1;
                return;
              }
              if (ball.seq < metric.lastSeq) {
                metric.outOfOrder += 1;
              }
              metric.lastSeq = Math.max(metric.lastSeq, ball.seq);
              const emittedMs = ball.emittedAt ? Date.parse(ball.emittedAt) : receivedAt;
              const committedMs = ball.committedAt ? Date.parse(ball.committedAt) : emittedMs;
              metric.received.set(ball.seq, {
                publishLatencyMs: Math.max(0, receivedAt - emittedMs),
                commitLatencyMs: Math.max(0, receivedAt - committedMs),
                receivedAt,
              });
            });
          }),
      ),
    );

    // Give replay->live transition a moment to complete
    await new Promise((r) => setTimeout(r, 250));

    let maxDeliveryIntervalMs = 0;
    let prevStepAt: number | null = null;
    const expectedSeqs: number[] = [];

    if (simulator) {
      for (let d = 0; d < deliveryCount; d++) {
        const now = Date.now();
        if (prevStepAt !== null) {
          maxDeliveryIntervalMs = Math.max(maxDeliveryIntervalMs, now - prevStepAt);
        }
        prevStepAt = now;
        const tick = await simulator.stepOnce();
        expectedSeqs.push(tick.ballEvent.seq);
        if (d < deliveryCount - 1) {
          await new Promise((r) => setTimeout(r, intervalMs));
        }
      }
    } else {
      // External live mode: observe next `deliveryCount` balls arriving naturally
      const waitDeadline = Date.now() + deliveryCount * 3500 + 15000;
      while (Date.now() < waitDeadline) {
        const minReceived = Math.min(...clients.map((c) => c.received.size));
        if (minReceived >= deliveryCount) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    // Allow final frames to arrive
    await new Promise((r) => setTimeout(r, 400));

    // Reconcile against durable REST history for the closed window
    const restRes = await fetch(`${baseHttpUrl}/api/matches/demo/balls?since=${startSeq}`);
    const restJson = (await restRes.json()) as { balls: BallEvent[] };
    const authoritativeSeqs =
      expectedSeqs.length > 0
        ? expectedSeqs
        : restJson.balls.slice(0, deliveryCount).map((b) => b.seq);

    const publishLatencies: number[] = [];
    const commitLatencies: number[] = [];
    let totalMissing = 0;
    let totalDuplicates = 0;
    let totalOutOfOrder = 0;

    for (const c of clients) {
      totalDuplicates += c.duplicates;
      totalOutOfOrder += c.outOfOrder;
      for (const seq of authoritativeSeqs) {
        const sample = c.received.get(seq);
        if (!sample) {
          totalMissing += 1;
        } else {
          publishLatencies.push(sample.publishLatencyMs);
          commitLatencies.push(sample.commitLatencyMs);
        }
      }
    }

    publishLatencies.sort((a, b) => a - b);
    commitLatencies.sort((a, b) => a - b);

    const over1sPublish = publishLatencies.filter((l) => l >= 1000).length;
    const expectedTotal = clientCount * authoritativeSeqs.length;

    const summary = {
      clients: clientCount,
      deliveries: authoritativeSeqs.length,
      expectedReceptions: expectedTotal,
      actualReceptions: publishLatencies.length,
      missing: totalMissing,
      duplicates: totalDuplicates,
      outOfOrder: totalOutOfOrder,
      publishLatencyMs: {
        p50: percentile(publishLatencies, 50),
        p95: percentile(publishLatencies, 95),
        p99: percentile(publishLatencies, 99),
        max: publishLatencies[publishLatencies.length - 1] ?? 0,
        ge1000ms: over1sPublish,
      },
      commitLatencyMs: {
        p50: percentile(commitLatencies, 50),
        p95: percentile(commitLatencies, 95),
        p99: percentile(commitLatencies, 99),
        max: commitLatencies[commitLatencies.length - 1] ?? 0,
      },
      maxDeliveryIntervalMs,
    };

    console.log('[ws50] report:', JSON.stringify(summary, null, 2));

    for (const c of clients) c.ws.close();

    if (totalMissing > 0 || totalDuplicates > 0 || totalOutOfOrder > 0 || over1sPublish > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (cleanup) await cleanup();
  }
}

runLoadTest().catch((err) => {
  console.error('[ws50] failed:', err);
  process.exit(1);
});
