import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { WebSocket } from 'ws';
import dotenv from 'dotenv';
import path from 'node:path';
import type { BallEvent } from '@krikbuzz/contracts';
import { createPool, waitForDatabase } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import { createApp } from '../../apps/server/src/app.js';
import { commitSingleDelivery, DemoSimulator } from '../../apps/server/src/simulator/engine.js';
import { WsHub } from '../../apps/server/src/realtime/wsHub.js';
import type { ServerConfig } from '../../apps/server/src/config.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const testDbUrl = process.env.TEST_DATABASE_URL;
const canRunDbTests = Boolean(testDbUrl && testDbUrl !== process.env.DATABASE_URL);

function collectMessages(ws: WebSocket, expectedCount: number, timeoutMs = 8000): Promise<BallEvent[]> {
  return new Promise((resolve, reject) => {
    const received: BallEvent[] = [];
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${expectedCount} messages; got ${received.length}: ${received.map((b) => b.seq).join(',')}`));
    }, timeoutMs);

    ws.on('message', (data) => {
      const parsed = JSON.parse(String(data)) as { type: string };
      if (parsed.type === 'ball') {
        received.push(parsed as BallEvent);
        if (received.length >= expectedCount) {
          clearTimeout(timer);
          resolve(received);
        }
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe.skipIf(!canRunDbTests)('Phase 2 WebSocket Replay-Before-Live & Concurrency', () => {
  let pool: Pool;
  let server: http.Server;
  let wsHub: WsHub;
  let simulator: DemoSimulator;
  let port: number;

  let pauseHook: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await waitForDatabase(pool);
    await runMigrations(pool);
    await pool.query('TRUNCATE users, matches CASCADE');
    await ensureDemoMatchSeeded(pool);

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: testDbUrl!,
      testDatabaseUrl: testDbUrl!,
      jwtSecret: 'integration-test-jwt-secret-key-32-chars',
      jwtExpiresIn: '1h',
      demoIntervalMs: 2000,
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

    wsHub = new WsHub(pool, {
      reconcileIntervalMs: 60000,
      allowedOrigin: 'https://krikbuzz.example.com',
      onBeforeReplayBatch: async () => {
        if (pauseHook) await pauseHook();
      },
    });

    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, false, (committed) => {
      wsHub.broadcast(committed.ballEvent);
    });

    const app = createApp({ pool, config, getSimulator: () => simulator });
    server = http.createServer(app);
    wsHub.attachToServer(server);

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
    port = addr.port;
  });

  afterAll(async () => {
    await simulator?.stop();
    await wsHub?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool?.end();
  });

  it('delivers replay-before-live without gaps or duplicates when deliveries commit mid-replay', async () => {
    // Commit balls 1..5 before client connects with since=2 (so H=5)
    for (let i = 1; i <= 5; i++) {
      await simulator.stepOnce({ kind: 'run', batRuns: 1 });
    }

    let releaseReplay!: () => void;
    const replayGate = new Promise<void>((resolve) => {
      releaseReplay = resolve;
    });
    let replayHookEntered!: () => void;
    const hookEnteredPromise = new Promise<void>((resolve) => {
      replayHookEntered = resolve;
    });

    pauseHook = async () => {
      replayHookEntered();
      await replayGate;
    };

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=2`);
    const collector = collectMessages(ws, 6);

    // Wait until server captured H=5 and paused replay
    await hookEnteredPromise;

    // Deliver balls 6 and 7 while replay is suspended
    await simulator.stepOnce({ kind: 'run', batRuns: 4 });
    await simulator.stepOnce({ kind: 'run', batRuns: 2 });

    // Release replay so 3,4,5 drain and buffered 6,7 flush synchronously
    pauseHook = null;
    releaseReplay();

    // Also deliver live ball 8 right after release
    await new Promise((r) => setTimeout(r, 120));
    await simulator.stepOnce({ kind: 'run', batRuns: 6 });

    const events = await collector;
    expect(events.map((e) => e.seq)).toEqual([3, 4, 5, 6, 7, 8]);
    ws.close();
  });

  it('rejects ahead cursor with resync_required (4009) and heals unbroadcast commit via durable reconciliation', async () => {
    // 1. Ahead cursor (since=999)
    const aheadWs = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=999`);
    const aheadOutcome = await new Promise<{ type: string; code: number }>((resolve) => {
      let msgType = '';
      aheadWs.on('message', (d) => {
        msgType = (JSON.parse(String(d)) as { type: string }).type;
      });
      aheadWs.on('close', (code) => resolve({ type: msgType, code }));
    });
    expect(aheadOutcome).toEqual({ type: 'resync_required', code: 4009 });

    // 2. Durable reconciliation: commit ball 9 directly without broadcast, connect live client at 8, reconcile
    const liveWs = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=8`);
    await new Promise<void>((resolve) => liveWs.on('open', () => resolve()));
    await new Promise((r) => setTimeout(r, 120));

    const collector = collectMessages(liveWs, 1);
    await commitSingleDelivery(pool, DEMO_MATCH_ID, { kind: 'run', batRuns: 1 }, { enqueueAiCommentary: false });
    await wsHub.reconcileDurableHead();

    const recovered = await collector;
    expect(recovered.map((b) => b.seq)).toEqual([9]);
    liveWs.close();

    // 3. Reject cross-origin browser WS upgrades while permitting raw non-browser WS clients
    await expect(
      new Promise<void>((resolve, reject) => {
        const evilWs = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=8`, {
          headers: { origin: 'https://evil.attacker.example' },
        });
        evilWs.on('open', () => {
          evilWs.close();
          reject(new Error('Expected cross-origin WS upgrade to be rejected'));
        });
        evilWs.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(403);
          resolve();
        });
        evilWs.on('error', () => resolve());
      }),
    ).resolves.toBeUndefined();
  });
});
