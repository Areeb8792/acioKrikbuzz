import http from 'node:http';
import path from 'node:path';
import { chromium, test, expect } from '@playwright/test';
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

test.describe('P1 & P2 Features: Discovery, Push Control, Voice Ask, Offline PWA, Responsive', () => {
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
    await pool.query('TRUNCATE users, matches, external_matches, push_subscriptions, app_settings CASCADE');
    await ensureDemoMatchSeeded(pool);

    const fakeProvider = new FakeTestProvider();
    wsHub = new WsHub(pool, { reconcileIntervalMs: 60000 });
    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, false, (committed) => {
      wsHub.broadcast(committed.ballEvent);
    });

    for (const o of [
      { kind: 'run', batRuns: 4 },
      { kind: 'run', batRuns: 6 },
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
      jwtSecret: 'p1-p2-e2e-jwt-secret-32-chars-minimum',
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
    });
    server = http.createServer(app);
    wsHub.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  test.afterAll(async () => {
    await wsHub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  test('verifies Match Discovery, Partnership, Push control, Voice Ask states, Offline PWA, and 320px-1440px layouts', async () => {
    const browser = await chromium.launch();
    try {
      // 1. Voice Ask: unsupported browser fallback + desktop/320px zero horizontal overflow
      const ctxUnsupported = await browser.newContext({ viewport: { width: 320, height: 740 } });
      await ctxUnsupported.addInitScript(() => {
        Object.defineProperty(window, 'SpeechRecognition', { value: undefined, configurable: true });
        Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined, configurable: true });
      });
      const page1 = await ctxUnsupported.newPage();
      const errors: string[] = [];
      page1.on('pageerror', (e) => errors.push(e.message));
      page1.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(msg.text());
      });

      await page1.goto(baseUrl, { waitUntil: 'networkidle' });
      await expect(page1.locator('.hero-score')).toContainText('13/0');
      await expect(page1.getByText(/Partnership:/i)).toBeVisible();

      const overflow320 = await page1.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow320).toBe(false);

      // Navigate to Ask tab on mobile (unsupported SpeechRecognition)
      await page1.getByRole('tab', { name: 'Ask' }).first().click();
      await expect(page1.getByRole('button', { name: /Push to talk voice question/i })).toHaveCount(0);
      await page1.locator('#ask-input').fill('Who is top scorer?');
      await page1.getByRole('button', { name: 'Ask', exact: true }).click();
      await expect(page1.getByText(/Seq #/i).first()).toBeVisible();
      await ctxUnsupported.close();

      // 2. Voice Ask: mocked granted transcript (editable) + permission denied fallback + Matches Discovery + Offline PWA
      const ctxDesktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await ctxDesktop.addInitScript(() => {
        (window as unknown as { __voiceMode: 'grant' | 'deny' }).__voiceMode = 'grant';
        class MockSpeechRecognition {
          lang = 'en-IN';
          interimResults = false;
          maxAlternatives = 1;
          onresult: ((e: { results: Array<Array<{ transcript: string }>> }) => void) | null = null;
          onerror: ((e: { error: string }) => void) | null = null;
          onend: (() => void) | null = null;
          start() {
            const mode = (window as unknown as { __voiceMode: 'grant' | 'deny' }).__voiceMode;
            setTimeout(() => {
              if (mode === 'deny') {
                this.onerror?.({ error: 'not-allowed' });
              } else {
                this.onresult?.({ results: [[{ transcript: 'Who is the top scorer' }]] });
                this.onend?.();
              }
            }, 40);
          }
          stop() {
            this.onend?.();
          }
        }
        (window as unknown as { SpeechRecognition: typeof MockSpeechRecognition }).SpeechRecognition =
          MockSpeechRecognition;
      });

      const page2 = await ctxDesktop.newPage();
      await page2.goto(baseUrl, { waitUntil: 'networkidle' });

      // Desktop 1440px overflow check & Push control check
      const overflow1440 = await page2.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(overflow1440).toBe(false);
      await expect(page2.getByText(/Wicket & Innings Push Alerts/i)).toBeVisible();

      // Matches Discovery tab
      await page2.getByRole('tab', { name: 'Matches' }).first().click();
      await expect(page2.getByText('SIMULATED LIVE', { exact: true })).toBeVisible();
      await expect(page2.getByText(/External Feed Standby/i)).toBeVisible();
      await page2.getByRole('button', { name: 'Open Live Instrument' }).click();
      await expect(page2.locator('.hero-score')).toBeVisible();

      // Voice Ask grant -> editable transcript -> submit
      await page2.getByRole('tab', { name: 'Ask' }).first().click();
      await page2.getByRole('button', { name: /Push to talk voice question/i }).click();
      await expect(page2.locator('#ask-input')).toHaveValue('Who is the top scorer');
      await page2.locator('#ask-input').fill('Who is the top scorer?');
      await expect(page2.locator('#ask-input')).toHaveValue('Who is the top scorer?');

      // Voice Ask permission denied -> friendly error message
      await page2.evaluate(() => {
        (window as unknown as { __voiceMode: 'grant' | 'deny' }).__voiceMode = 'deny';
      });
      await page2.getByRole('button', { name: /Push to talk voice question/i }).click();
      await expect(page2.getByText(/Microphone permission denied/i)).toBeVisible();

      // Offline PWA shell + cached public scorecard verification
      await page2.getByRole('tab', { name: 'Match' }).first().click();
      await page2.waitForFunction(async () => {
        const reg = await navigator.serviceWorker?.getRegistration();
        return Boolean(reg?.active);
      });
      await ctxDesktop.setOffline(true);
      await page2.reload({ waitUntil: 'domcontentloaded' });
      await expect(page2.getByText(/Offline · last updated/i)).toBeVisible();
      await expect(page2.locator('.hero-score')).toContainText('13/0');

      await ctxDesktop.setOffline(false);
      await ctxDesktop.close();
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});
