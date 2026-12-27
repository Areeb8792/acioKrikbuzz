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

test.describe('Phase 12: True Two-Browser-Context Live Chat, Reconnect Recovery, Scroll Isolation & Rate Limits', () => {
  let pool: Pool;
  let server: http.Server;
  let wsHub: WsHub;
  let simulator: DemoSimulator;
  let baseUrl: string;
  const fakeProvider = new FakeTestProvider();

  test.beforeAll(async () => {
    if (!testDbUrl) throw new Error('TEST_DATABASE_URL required');
    pool = createPool(testDbUrl);
    await waitForDatabase(pool);
    await runMigrations(pool);
    await pool.query('TRUNCATE users, matches, chat_messages CASCADE');
    await ensureDemoMatchSeeded(pool);

    wsHub = new WsHub(pool, { reconcileIntervalMs: 60000 });
    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, false, (committed) => {
      wsHub.broadcast(committed.ballEvent);
    });
    await simulator.stepOnce({ kind: 'run', batRuns: 4 });

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: testDbUrl,
      testDatabaseUrl: testDbUrl,
      jwtSecret: 'phase12-two-context-jwt-secret-32chars',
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
      aiCommentaryBatchSize: 6,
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
    await new Promise<void>((r) => server.listen(0, r));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }, 30000);

  test.afterAll(async () => {
    fakeProvider.forceOutage = false;
    if (wsHub) await wsHub.close();
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (pool) await pool.end();
  });

  test('syncs two isolated contexts live, recovers missed chat after offline reconnect, preserves reading scroll and draft across ticks, and isolates 422/429', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const ctxB = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    const signUpViaUi = async (page: typeof pageA, name: string, email: string) => {
      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      await page.getByRole('banner').getByRole('button', { name: 'Sign in' }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Create account' }).click();
      await expect(page.getByRole('heading', { name: 'Create Fan Account' })).toBeVisible();
      await page.waitForTimeout(50);
      await page.getByLabel('Display name').fill(name);
      await page.getByLabel('Email').fill(email);
      await page.getByLabel('Password', { exact: true }).fill('StrongPass!2026');
      await page.getByRole('dialog').getByRole('button', { name: 'Create Fan Account' }).click();
      await expect(page.getByRole('dialog')).toBeHidden({ timeout: 12000 });
    };

    try {
      const alphaEmail = `alpha-${Date.now()}@example.com`;
      const bravoEmail = `bravo-${Date.now()}@example.com`;
      await signUpViaUi(pageA, 'Dual Chat Alpha', alphaEmail);
      await signUpViaUi(pageB, 'Dual Chat Bravo', bravoEmail);

      await pageB.getByRole('tab', { name: 'Chat' }).click();

      const chatA = pageA.locator('section[aria-label="Live fan chat"]');
      const chatB = pageB.locator('section[aria-label="Live fan chat"]');
      const boxA = pageA.locator('#chat-composer');
      const sendA = chatA.getByRole('button', { name: 'Send' });
      const boxB = pageB.locator('#chat-composer');
      const sendB = chatB.getByRole('button', { name: 'Send' });

      // Empty / whitespace message keeps Send disabled
      await boxA.fill('   ');
      await expect(sendA).toBeDisabled();

      // Bidirectional live sync without reload
      await boxA.fill('Hello Bravo from Alpha! Killer yorker incoming!');
      await sendA.click();
      await expect(chatB).toContainText('Hello Bravo from Alpha! Killer yorker incoming!');

      await boxB.fill('Loud and clear Alpha! Loving the brass gauges.');
      await sendB.click();
      await expect(chatA).toContainText('Loud and clear Alpha! Loving the brass gauges.');

      // Draft preservation across live ball deliveries
      await boxB.fill('Draft typing during live over...');
      await simulator.stepOnce({ kind: 'run', batRuns: 2 });
      await simulator.stepOnce({ kind: 'run', batRuns: 1 });
      await expect(boxB).toHaveValue('Draft typing during live over...');
      await boxB.fill('');

      // Reload persistence in both contexts
      await pageA.reload({ waitUntil: 'networkidle' });
      await pageB.reload({ waitUntil: 'networkidle' });
      await pageB.getByRole('tab', { name: 'Chat' }).click();
      await expect(chatA).toContainText('Loud and clear Alpha!');
      await expect(chatB).toContainText('Hello Bravo from Alpha!');

      // Abusive message -> 422 blocked without clearing draft or showing in Bravo
      await boxA.fill('You idiot moron loser get lost');
      await sendA.click();
      await expect(chatA.locator('[role="alert"]')).toBeVisible();
      await expect(boxA).toHaveValue('You idiot moron loser get lost');
      await expect(chatB).not.toContainText('idiot moron');

      // Disconnect Bravo -> advance match & send Alpha chat -> reconnect Bravo -> verify missed chat recovery
      await ctxB.setOffline(true);
      await simulator.stepOnce({ kind: 'run', batRuns: 6 });
      await boxA.fill('Missed-while-offline message #1');
      await sendA.click();
      await expect(chatA).toContainText('Missed-while-offline message #1');

      await ctxB.setOffline(false);
      await expect(chatB).toContainText('Missed-while-offline message #1', { timeout: 10000 });

      // Seed long messages cleanly (1 from Alpha + 3 from Bravo => chat list overflows maxHeight: 340px without hitting 5/10s limit)
      const pad = '— verifying scroll history preservation and wrapping behavior across multiple lines so the feed list exceeds the 340px container viewport height.';
      await boxA.fill(`History check A1 ${pad}`);
      await sendA.click();
      await expect(chatA).toContainText('History check A1', { timeout: 10000 });
      for (let i = 1; i <= 3; i += 1) {
        await boxB.fill(`History check B${i} ${pad}`);
        await sendB.click();
        await expect(chatB).toContainText(`History check B${i}`, { timeout: 10000 });
        await expect(chatA).toContainText(`History check B${i}`, { timeout: 10000 });
      }

      // Scroll Alpha to top (reading history) and confirm Bravo's 5th message does NOT yank scrollTop!
      const listA = chatA.locator('.feed-list');
      const scrollMetrics = await listA.evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      expect(scrollMetrics.scrollHeight).toBeGreaterThan(scrollMetrics.clientHeight);

      await listA.evaluate((el) => {
        el.scrollTop = 0;
      });
      await boxB.fill('Scroll-guard message while Alpha reads top');
      await sendB.click();
      await expect(chatA).toContainText('Scroll-guard message while Alpha reads top', { timeout: 10000 });
      expect(await listA.evaluate((el) => el.scrollTop)).toBe(0);
      await expect(chatA.getByRole('button', { name: /Jump to latest/i })).toBeVisible();

      // Trigger Alpha 429 cleanly by sending back-to-back within 10s (6th attempt in window returns 429), while Bravo stays unblocked
      for (let i = 1; i <= 7; i += 1) {
        const rateAlert = chatA.locator('[role="alert"]').filter({ hasText: /Rate limit/i });
        if (await rateAlert.count()) break;
        const msg = `Burst message Alpha #${i}`;
        await boxA.fill(msg);
        await sendA.click();
        await expect(chatA).toContainText(new RegExp(`${msg}|Rate limit`), { timeout: 10000 });
      }
      await expect(chatA.locator('[role="alert"]')).toContainText(/Rate limit/i);

      // Bravo can STILL post independently while Alpha is rate-limited
      await boxB.fill('Bravo unaffected by Alpha rate limit');
      await sendB.click();
      await expect(chatA).toContainText('Bravo unaffected by Alpha rate limit', { timeout: 10000 });

      // Sign out Alpha and sign in as Bravo in ctxA cleanly
      await pageA.getByRole('button', { name: /Dual Chat Alpha · Sign out/i }).click();
      await pageA.getByRole('banner').getByRole('button', { name: 'Sign in' }).click();
      await pageA.getByLabel('Email').fill(bravoEmail);
      await pageA.getByLabel('Password', { exact: true }).fill('StrongPass!2026');
      await pageA.getByRole('dialog').getByRole('button', { name: 'Sign in as Fan' }).click();
      await expect(pageA.getByRole('button', { name: /Dual Chat Bravo · Sign out/i })).toBeVisible();
    } finally {
      await ctxA.close();
      await ctxB.close();
    }
  });
});
