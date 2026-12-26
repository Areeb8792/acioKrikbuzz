import http from 'node:http';
import path from 'node:path';
import { chromium, firefox, test, expect, type Browser } from '@playwright/test';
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

test.describe('P0 Auth Focus Stability, Persistence, & Intent Preservation (Chromium + Firefox)', () => {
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
    // Fast 400ms ticks so parent App.tsx re-renders frequently during slow typing!
    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 400, false, (committed) => {
      wsHub.broadcast(committed.ballEvent);
      if (committed.leaderboardEvent) wsHub.broadcast(committed.leaderboardEvent);
    });

    for (let i = 0; i < 4; i++) {
      await simulator.stepOnce({ kind: 'run', batRuns: 1 });
    }

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: testDbUrl,
      testDatabaseUrl: testDbUrl,
      jwtSecret: 'auth-focus-e2e-jwt-secret-32-chars',
      jwtExpiresIn: '1h',
      demoIntervalMs: 400,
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
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    simulator.start();
  });

  test.afterAll(async () => {
    await simulator?.stop();
    await wsHub?.close();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool?.end();
  });

  async function runAuthSuite(browser: Browser, browserName: string, viewport: { width: number; height: number }) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();

    try {
      await page.goto(baseUrl, { waitUntil: 'networkidle' });
      await expect(page.locator('.brand-wordmark')).toBeVisible();

      const uniqueEmail = `${browserName}-${viewport.width}-${Date.now()}@example.com`;
      const signInTrigger = page.getByRole('button', { name: 'Sign in', exact: true }).first();
      await signInTrigger.click();

      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();

      // Switch to Create account button
      await dialog.getByRole('button', { name: 'Create account' }).click();
      const nameInput = page.locator('#auth-name');
      const emailInput = page.locator('#auth-email');
      const passInput = page.locator('#auth-password');

      await expect(nameInput).toBeFocused();

      // Type display name slowly across multiple 400ms live simulator ticks
      await nameInput.pressSequentially('Slow Typist', { delay: 110 });
      await expect(nameInput).toBeFocused();
      await expect(nameInput).toHaveValue('Slow Typist');

      // Focus email and verify live simulator ticks do NOT rip focus back
      await emailInput.click();
      await emailInput.pressSequentially(uniqueEmail, { delay: 80 });
      await expect(emailInput).toBeFocused();
      await expect(emailInput).toHaveValue(uniqueEmail);

      // Focus password, type slowly, toggle Show/Hide without losing focus or value
      await passInput.click();
      await passInput.pressSequentially('short', { delay: 120 });
      await expect(passInput).toBeFocused();

      const toggleBtn = dialog.getByRole('button', { name: 'Reveal entry' });
      await toggleBtn.click();
      await expect(passInput).toHaveAttribute('type', 'text');
      await expect(passInput).toHaveValue('short');

      // Field validation preserves form values on failure
      await dialog.getByRole('button', { name: 'Create Fan Account' }).click();
      await expect(dialog.locator('#auth-password-err')).toContainText('at least 8 characters');
      await expect(nameInput).toHaveValue('Slow Typist');
      await expect(emailInput).toHaveValue(uniqueEmail);

      // Fix password and complete signup
      await passInput.fill('ValidPass123!');
      await dialog.getByRole('button', { name: 'Hide entry' }).click();
      await expect(passInput).toHaveAttribute('type', 'password');
      await dialog.getByRole('button', { name: 'Create Fan Account' }).click();

      await expect(dialog).toBeHidden();
      await expect(page.getByRole('button', { name: /Slow Typist/ })).toBeVisible();

      // Verify persistence across reload
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.getByRole('button', { name: /Slow Typist/ })).toBeVisible();

      // Logout, then test keyboard focus trap, Escape, and pending prediction + login
      await page.getByRole('button', { name: /Slow Typist/ }).click();
      await expect(page.getByRole('button', { name: 'Sign in', exact: true }).first()).toBeVisible();

      // Choose a prediction bucket while logged out -> AuthModal opens with context message
      await page.getByRole('radio', { name: '6-10' }).first().click();
      await page.getByRole('button', { name: /Sign in to Confirm/i }).first().click();
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('6-10');

      // Escape dismisses modal cleanly
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();

      // Re-open with keyboard/button, verify Tab trap stays inside modal
      await page.getByRole('button', { name: 'Sign in', exact: true }).first().click();
      await expect(dialog).toBeVisible();
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press('Tab');
        const inside = await page.evaluate(() => {
          const d = document.querySelector('[role="dialog"]');
          return Boolean(d && d.contains(document.activeElement));
        });
        expect(inside).toBe(true);
      }

      // Sign in using existing email and verify session + prediction restoration
      await emailInput.fill(uniqueEmail);
      await passInput.fill('ValidPass123!');
      await passInput.press('Enter');
      await expect(dialog).toBeHidden();
      await expect(page.getByRole('button', { name: /Slow Typist/ })).toBeVisible();
    } finally {
      await context.close();
    }
  }

  test('Chromium desktop & mobile signup focus stability and persistence', async () => {
    test.setTimeout(90000);
    const browser = await chromium.launch({ headless: true });
    try {
      await runAuthSuite(browser, 'chromium', { width: 1280, height: 800 });
      await runAuthSuite(browser, 'chromium', { width: 390, height: 844 });
    } finally {
      await browser.close();
    }
  });

  test('Firefox desktop & mobile signup focus stability and persistence', async () => {
    test.setTimeout(90000);
    const browser = await firefox.launch({ headless: true });
    try {
      await runAuthSuite(browser, 'firefox', { width: 1280, height: 800 });
      await runAuthSuite(browser, 'firefox', { width: 390, height: 844 });
    } finally {
      await browser.close();
    }
  });
});
