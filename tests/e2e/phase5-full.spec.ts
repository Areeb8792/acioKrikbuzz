import http from 'node:http';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import dotenv from 'dotenv';
import { createPool, waitForDatabase } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import { createApp } from '../../apps/server/src/app.js';
import { DemoSimulator } from '../../apps/server/src/simulator/engine.js';
import { WsHub } from '../../apps/server/src/realtime/wsHub.js';
import { FakeTestProvider } from '../../apps/server/src/ai/provider.js';
import type { ServerConfig } from '../../apps/server/src/config.js';
import type { Pool } from 'pg';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

test.describe('Phase 5 Full End-to-End Flow (Auth, Predictions, Chat, Ask, Scorecard, PWA Cache)', () => {
  let pool: Pool;
  let server: http.Server;
  let wsHub: WsHub;
  let simulator: DemoSimulator;
  let baseUrl: string;

  test.beforeAll(async () => {
    if (!testDbUrl) throw new Error('TEST_DATABASE_URL required');
    pool = createPool(testDbUrl);
    await waitForDatabase(pool);
    await runMigrations(pool);
    await pool.query('TRUNCATE users, matches CASCADE');
    await ensureDemoMatchSeeded(pool);

    const fakeProvider = new FakeTestProvider();
    wsHub = new WsHub(pool, { reconcileIntervalMs: 60000 });
    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, false, (committed) => {
      wsHub.broadcast(committed.ballEvent);
      if (committed.leaderboardEvent) wsHub.broadcast(committed.leaderboardEvent);
    });

    for (const o of [
      { kind: 'run', batRuns: 4 },
      { kind: 'run', batRuns: 6 },
      { kind: 'run', batRuns: 1 },
      { kind: 'run', batRuns: 0 },
      { kind: 'run', batRuns: 2 },
      { kind: 'run', batRuns: 1 },
    ] as const) {
      await simulator.stepOnce(o);
    }

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: testDbUrl,
      testDatabaseUrl: testDbUrl,
      jwtSecret: 'phase5-e2e-jwt-secret-32-chars-min',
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

    const app = createApp({
      pool,
      config,
      getSimulator: () => simulator,
      llmProvider: fakeProvider,
      onBroadcastChat: (ev) => wsHub.broadcast(ev),
    });

    server = http.createServer(app);
    wsHub.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  test.afterAll(async () => {
    await simulator?.stop();
    await wsHub?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool?.end();
  });

  test('supports signup, prediction, two-tab chat, Ask citation receipt, scorecard, and keyboard navigation', async ({
    browser,
  }) => {
    const ctx1 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page1 = await ctx1.newPage();
    const page2 = await ctx2.newPage();

    await page1.goto(baseUrl, { waitUntil: 'networkidle' });
    await page2.goto(baseUrl, { waitUntil: 'networkidle' });

    // Sign up via UI modal in page1
    await page1.getByRole('banner').getByRole('button', { name: 'Sign in' }).click();
    await page1.getByRole('button', { name: 'Create account' }).click();
    await page1.getByLabel('Display name').fill('E2E Fan');
    await page1.getByLabel('Email').fill('e2e-fan@test.local');
    await page1.getByLabel('Password').fill('E2ePass1234');
    await page1.getByRole('button', { name: 'Create Fan Account' }).click();
    await expect(page1.getByRole('button', { name: /E2E Fan/ })).toBeVisible();

    // Submit prediction for Over 2
    await page1.getByRole('radio', { name: '6-10' }).click();
    await page1.getByRole('button', { name: /Confirm 6-10 Pick/ }).click();
    await expect(page1.getByText(/Locked 6-10 runs|Pick submitted: 6-10/)).toBeVisible();

    // Chat broadcast from page1 -> appears in page2
    await page1.getByLabel('Write a fan chat message').fill('What a sharp opening over!');
    await page1.getByRole('button', { name: 'Send' }).click();
    await expect(page2.getByText('What a sharp opening over!')).toBeVisible();

    // Ask the match + click citation chip to open Ball Receipt modal
    await page1.getByRole('button', { name: 'Who is the top scorer?' }).click();
    await expect(page1.getByText(/A\. Sen is the top scorer/)).toBeVisible();
    await page1.getByRole('button', { name: /Receipt #/ }).first().click();
    await expect(page1.getByRole('dialog')).toContainText('Ball Receipt');
    await page1.keyboard.press('Escape');

    // Switch to Scorecard tab and inspect innings
    await page1.getByRole('tab', { name: 'Scorecard' }).click();
    await expect(page1.getByText('Fall of Wickets')).toBeVisible();

    // Verify IndexedDB offline scorecard cache populated
    const cachedKeys = await page1.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = indexedDB.open('krikbuzz_offline_db', 1);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const tx = db.transaction('scorecards', 'readonly');
      const req = tx.objectStore('scorecards').get('demo');
      const val = await new Promise<unknown>((resolve) => {
        req.onsuccess = () => resolve(req.result);
      });
      db.close();
      return Boolean(val);
    });
    expect(cachedKeys).toBe(true);

    await ctx1.close();
    await ctx2.close();
  });
});
