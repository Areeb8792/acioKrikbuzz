import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import dotenv from 'dotenv';
import path from 'node:path';
import { createPool, waitForDatabase } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import { hashPassword } from '../../apps/server/src/auth/password.js';
import { createApp } from '../../apps/server/src/app.js';
import { DemoSimulator } from '../../apps/server/src/simulator/engine.js';
import type { ServerConfig } from '../../apps/server/src/config.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const testDbUrl = process.env.TEST_DATABASE_URL;
const canRunDbTests = Boolean(testDbUrl && testDbUrl !== process.env.DATABASE_URL);

describe.skipIf(!canRunDbTests)('Phase 1 Core Integration (Isolated Test DB)', () => {
  let pool: Pool;
  let server: http.Server;
  let baseUrl: string;
  let simulator: DemoSimulator;

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await waitForDatabase(pool);
    await runMigrations(pool);

    // Clean isolated test DB tables before running Phase 1 suite
    await pool.query('TRUNCATE users, matches CASCADE');
    await ensureDemoMatchSeeded(pool);

    const adminHash = await hashPassword('test-admin-secret-pass');
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role)
       VALUES ($1, 'referee@test.local', 'Test Referee', $2, 'admin')`,
      [crypto.randomUUID(), adminHash],
    );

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
      aiCommentaryEnabled: true,
      aiCacheEquivalentFacts: true,
      aiCommentaryRpmLimit: 10,
      adminBootstrapEmail: undefined,
      adminBootstrapPassword: undefined,
      adminBootstrapName: 'Admin',
    };

    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, true, () => {});
    const app = createApp({ pool, config, getSimulator: () => simulator });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await simulator?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool?.end();
  });

  it('serves exact GET /api/health and JSON 404 for unknown API paths', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });

    const missing = await fetch(`${baseUrl}/api/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/json');
  });

  it('enforces M1 auth: signup assigns fan, rejects privilege escalation, login & RBAC work', async () => {
    // Reject role escalation on signup
    const esc = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'hacker@test.local',
        password: 'password123',
        name: 'Hacker',
        role: 'admin',
      }),
    });
    expect(esc.status).toBe(403);

    // Normal fan signup
    const signup = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'fan@test.local',
        password: 'password123',
        name: 'Fan One',
      }),
    });
    expect(signup.status).toBe(201);
    const signupJson = (await signup.json()) as { token: string; user: { role: string } };
    expect(signupJson.user.role).toBe('fan');

    // Fan denied /simulate (403), unauthenticated gets 401
    const unauthSim = await fetch(`${baseUrl}/api/matches/demo/simulate`, { method: 'POST' });
    expect(unauthSim.status).toBe(401);

    const fanSim = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${signupJson.token}` },
    });
    expect(fanSim.status).toBe(403);

    // Admin login succeeds and advances simulation durably
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'referee@test.local', password: 'test-admin-secret-pass' }),
    });
    expect(adminLogin.status).toBe(200);
    const adminJson = (await adminLogin.json()) as { token: string; user: { role: string } };
    expect(adminJson.user.role).toBe('admin');

    const sim1 = await fetch(`${baseUrl}/api/matches/demo/simulate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminJson.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'step', outcome: '4' }),
    });
    expect(sim1.status).toBe(200);
    const sim1Json = (await sim1.json()) as { ball: { seq: number; runs: number } };
    expect(sim1Json.ball.seq).toBe(1);
    expect(sim1Json.ball.runs).toBe(4);

    // Restart durability: re-instantiate simulator and advance seq=2
    const simulatorAfterRestart = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, true, () => {});
    const sim2 = await simulatorAfterRestart.stepOnce({ kind: 'run', batRuns: 6 });
    expect(sim2.ballEvent.seq).toBe(2);
    expect(sim2.ballEvent.score.runs).toBe(10);

    // Replay REST endpoint strictly greater than since
    const replaySince0 = await fetch(`${baseUrl}/api/matches/demo/balls?since=0`);
    expect(replaySince0.status).toBe(200);
    const replay0Json = (await replaySince0.json()) as { balls: Array<{ seq: number }> };
    expect(replay0Json.balls.map((b) => b.seq)).toEqual([1, 2]);

    const replaySince2 = await fetch(`${baseUrl}/api/matches/demo/balls?since=2`);
    expect(replaySince2.status).toBe(200);
    expect(await replaySince2.json()).toEqual({ balls: [] });

    const invalidSince = await fetch(`${baseUrl}/api/matches/demo/balls?since=-5`);
    expect(invalidSince.status).toBe(400);
  });
});
