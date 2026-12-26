import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import dotenv from 'dotenv';
import { createPool, waitForDatabase } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import { createApp } from '../../apps/server/src/app.js';
import { DemoSimulator } from '../../apps/server/src/simulator/engine.js';
import { WsHub } from '../../apps/server/src/realtime/wsHub.js';
import type { ServerConfig } from '../../apps/server/src/config.js';
import type { Pool } from 'pg';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;

test.describe('Phase 2 Live Match Instrument E2E', () => {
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

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: testDbUrl,
      testDatabaseUrl: testDbUrl,
      jwtSecret: 'e2e-test-jwt-secret-key-32-chars-min',
      jwtExpiresIn: '1h',
      demoIntervalMs: 1200,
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
    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 1200, false, (committed) => {
      wsHub.broadcast(committed.ballEvent);
    });

    // Seed initial 6 deliveries so UI shows populated Recent Balls + gauges immediately
    const initialOutcomes = [
      { kind: 'run', batRuns: 1 },
      { kind: 'run', batRuns: 4 },
      { kind: 'run', batRuns: 0 },
      { kind: 'wicket', wicketKind: 'caught' },
      { kind: 'run', batRuns: 6 },
      { kind: 'run', batRuns: 1 },
    ] as const;
    for (const o of initialOutcomes) {
      await simulator.stepOnce(o);
    }

    const app = createApp({ pool, config, getSimulator: () => simulator });
    server = http.createServer(app);
    wsHub.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    await fs.mkdir(path.resolve(process.cwd(), 'docs/evidence'), { recursive: true });
  });

  test.afterAll(async () => {
    await simulator?.stop();
    await wsHub?.close();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await pool?.end();
  });

  test('renders Match Instrument without horizontal overflow on 320px–1440px, updates live across tabs, and opens Ball Receipt', async ({
    browser,
  }) => {
    const contextA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const contextB = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    const errors: string[] = [];
    pageA.on('pageerror', (e) => errors.push(e.message));
    pageB.on('pageerror', (e) => errors.push(e.message));

    await pageA.goto(baseUrl, { waitUntil: 'networkidle' });
    await pageB.goto(baseUrl, { waitUntil: 'networkidle' });

    await expect(pageA.locator('.hero-score')).toContainText('IND');
    await expect(pageA.locator('.hero-score')).toContainText('12/1');
    await expect(pageA.locator('.conn-badge')).toContainText('Live');
    await expect(pageB.locator('.hero-score')).toContainText('12/1');

    // Deliver a live 4 on server -> both tabs update without refresh
    await simulator.stepOnce({ kind: 'run', batRuns: 4 });
    await expect(pageA.locator('.hero-score')).toContainText('16/1');
    await expect(pageB.locator('.hero-score')).toContainText('16/1');

    // Capture desktop (1440x900) & mobile (390x844) evidence screenshots
    await pageA.setViewportSize({ width: 1440, height: 900 });
    await pageA.screenshot({ path: 'docs/evidence/phase8-desktop-1440.png', fullPage: false });
    await pageB.screenshot({ path: 'docs/evidence/phase8-mobile-390.png', fullPage: false });

    // Open interactive Ball Receipt and verify Escape closes it
    await pageA.locator('.ball-tokens button').last().click();
    await expect(pageA.getByRole('dialog')).toBeVisible();
    await expect(pageA.getByRole('dialog')).toContainText('Ball Receipt');
    await pageA.keyboard.press('Escape');
    await expect(pageA.getByRole('dialog')).toBeHidden();

    // Check viewports 320, 360, 768, 1024, 1440 have zero page-wide horizontal overflow
    for (const vp of [
      { width: 320, height: 640 },
      { width: 360, height: 740 },
      { width: 768, height: 1024 },
      { width: 1024, height: 768 },
      { width: 1440, height: 900 },
    ]) {
      await pageB.setViewportSize(vp);
      const overflow = await pageB.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(overflow, `Horizontal overflow detected at ${vp.width}x${vp.height}`).toBe(false);
    }

    // Reconnect recap test: take contextB offline, commit 2 deliveries, bring back online
    await contextB.setOffline(true);
    await expect(pageB.locator('.conn-badge')).toContainText(/Offline|Reconnecting/);
    await simulator.stepOnce({ kind: 'run', batRuns: 2 });
    await simulator.stepOnce({ kind: 'run', batRuns: 4 });
    await contextB.setOffline(false);

    await expect(pageB.locator('.hero-score')).toContainText('22/1', { timeout: 10000 });
    await expect(pageB.locator('.banner--recovery')).toContainText('Caught up', { timeout: 10000 });

    expect(errors).toEqual([]);
    await contextA.close();
    await contextB.close();
  });
});
