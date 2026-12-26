import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { WebSocket } from 'ws';
import dotenv from 'dotenv';
import path from 'node:path';
import type { LeaderboardEvent } from '@krikbuzz/contracts';
import { createPool, waitForDatabase } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import { createApp } from '../../apps/server/src/app.js';
import { DemoSimulator } from '../../apps/server/src/simulator/engine.js';
import { WsHub } from '../../apps/server/src/realtime/wsHub.js';
import type { ServerConfig } from '../../apps/server/src/config.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const testDbUrl = process.env.TEST_DATABASE_URL;
const canRunDbTests = Boolean(testDbUrl && testDbUrl !== process.env.DATABASE_URL);

async function createFan(baseUrl: string, email: string, name: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'fan-password-123', name }),
  });
  if (res.status !== 201) throw new Error(`Signup failed for ${email}: ${res.status}`);
  const data = (await res.json()) as { token: string };
  return data.token;
}

describe.skipIf(!canRunDbTests)('Phase 3 Predictions & Leaderboard Integration', () => {
  let pool: Pool;
  let server: http.Server;
  let wsHub: WsHub;
  let simulator: DemoSimulator;
  let baseUrl: string;
  let port: number;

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
      jwtSecret: 'phase3-test-jwt-secret-32-characters',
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

    wsHub = new WsHub(pool, { reconcileIntervalMs: 60000 });
    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, false, (committed) => {
      wsHub.broadcast(committed.ballEvent);
      if (committed.inningsEnded) wsHub.broadcast(committed.inningsEnded);
      if (committed.matchReset) wsHub.broadcast(committed.matchReset);
      if (committed.leaderboardEvent) wsHub.broadcast(committed.leaderboardEvent);
    });

    const app = createApp({ pool, config, getSimulator: () => simulator });
    server = http.createServer(app);
    wsHub.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
    port = addr.port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await simulator?.stop();
    await wsHub?.close();
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool?.end();
  });

  it('prevents concurrent duplicate picks, locks on first wide delivery, settles 10/3/0, and broadcasts leaderboard', async () => {
    const tokenA = await createFan(baseUrl, 'fanA@test.local', 'Fan Alpha');
    const tokenB = await createFan(baseUrl, 'fanB@test.local', 'Fan Beta');
    const tokenC = await createFan(baseUrl, 'fanC@test.local', 'Fan Gamma');

    // Complete Over 1 (6 dots) so match is ready for Over 2
    for (let i = 0; i < 6; i++) {
      await simulator.stepOnce({ kind: 'run', batRuns: 0 });
    }

    // 1. Concurrent duplicate race on Over 2 by Fan A
    const raceResponses = await Promise.all(
      Array.from({ length: 5 }).map(() =>
        fetch(`${baseUrl}/api/matches/demo/predictions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${tokenA}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ innings: 1, over: 2, bucket: '0-5' }),
        }),
      ),
    );
    const statuses = raceResponses.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409]);

    // 2. First delivery of Over 2 is a WIDE -> locks Over 2 immediately
    await simulator.stepOnce({ kind: 'wide' });

    const lockedPick = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokenB}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ innings: 1, over: 2, bucket: '0-5' }),
    });
    expect(lockedPick.status).toBe(409);

    // Finish Over 2 (6 legal dots)
    for (let i = 0; i < 6; i++) {
      await simulator.stepOnce({ kind: 'run', batRuns: 0 });
    }

    // 3. Open WS listener to verify leaderboard broadcast on Over 3 settlement
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=13`);
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));
    const leaderboardPromise = new Promise<LeaderboardEvent>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for leaderboard WS event')), 25000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string };
        if (msg.type === 'leaderboard') {
          clearTimeout(timer);
          resolve(msg as LeaderboardEvent);
        }
      });
    });
    await new Promise((r) => setTimeout(r, 400));

    // Fans submit for Over 3: A='0-5', B='6-10', C='11+'
    const subA = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 3, bucket: '0-5', cycle: 1 }),
    });
    const subB = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 3, bucket: '6-10', cycle: 1 }),
    });
    const subC = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenC}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 3, bucket: '11+', cycle: 1 }),
    });
    expect(subA.status).toBe(201);
    expect(subB.status).toBe(201);
    expect(subC.status).toBe(201);

    // Stale cycle rejected with 409
    const staleCycle = await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 4, bucket: '0-5', cycle: 99 }),
    });
    expect(staleCycle.status).toBe(409);

    // Also predict Over 5 (partial over when 10th wicket falls) and Over 6 (unstarted future over)
    await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenC}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 5, bucket: '0-5' }),
    });
    await fetch(`${baseUrl}/api/matches/demo/predictions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenC}`, 'content-type': 'application/json' },
      body: JSON.stringify({ innings: 1, over: 6, bucket: '0-5' }),
    });

    // Over 3 scores exactly 11 runs: 6 + 4 + 1 + 0 + 0 + 0 -> bucket '11+'
    await simulator.stepOnce({ kind: 'run', batRuns: 6 });
    await simulator.stepOnce({ kind: 'run', batRuns: 4 });
    await simulator.stepOnce({ kind: 'run', batRuns: 1 });
    await simulator.stepOnce({ kind: 'run', batRuns: 0 });
    await simulator.stepOnce({ kind: 'run', batRuns: 0 });
    await simulator.stepOnce({ kind: 'run', batRuns: 0 });

    const lbEvent = await leaderboardPromise;
    ws.close();

    // Fan Alpha had 10 from Over 2 + 0 from Over 3 (0-5 vs 11+) = 10 pts
    // Fan Gamma had 10 from Over 3 (11+ vs 11+) = 10 pts (Alpha first by earlier first_pick_at)
    // Fan Beta had 3 from Over 3 (6-10 vs 11+) = 3 pts
    expect(lbEvent.entries.map((e) => ({ name: e.name, points: e.points }))).toEqual([
      { name: 'Fan Alpha', points: 10 },
      { name: 'Fan Gamma', points: 10 },
      { name: 'Fan Beta', points: 3 },
    ]);

    // Check REST leaderboard exposes no emails or hashes
    const lbRes = await fetch(`${baseUrl}/api/matches/demo/leaderboard`);
    expect(lbRes.status).toBe(200);
    const lbJson = (await lbRes.json()) as { entries: Array<Record<string, unknown>> };
    for (const entry of lbJson.entries) {
      expect(entry.email).toBeUndefined();
      expect(entry.password_hash).toBeUndefined();
    }

    // End Innings 1 by taking 10 wickets (6 in Over 4 + 4 in Over 5) -> Over 5 settles partial, Over 6 voids
    for (let w = 0; w < 10; w++) {
      await simulator.stepOnce({ kind: 'wicket', wicketKind: 'bowled' });
    }

    const myRes = await fetch(`${baseUrl}/api/matches/demo/predictions/me`, {
      headers: { authorization: `Bearer ${tokenC}` },
    });
    const myJson = (await myRes.json()) as {
      predictions: Array<{ over: number; status: string; points: number | null }>;
    };
    const over5 = myJson.predictions.find((p) => p.over === 5);
    const over6 = myJson.predictions.find((p) => p.over === 6);
    expect(over5?.status).toBe('settled');
    expect(over5?.points).toBe(10);
    expect(over6?.status).toBe('void');
  }, 60000);
});
