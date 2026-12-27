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

test.describe('Phase 10 Watch Live UI, Broadcast States, Countdowns & Responsive Layouts', () => {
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
    await pool.query('TRUNCATE users, matches, external_matches, match_broadcasts, fan_preferences CASCADE');
    await ensureDemoMatchSeeded(pool);

    // Seed playable official YouTube embed showcase + scheduled countdown + restricted stream
    await pool.query(`
      INSERT INTO external_matches (
        id, provider, external_id, title, series, match_type, status_state, status_text,
        venue, start_time, teams_json, score_json, source_updated_at, fetched_at
      ) VALUES (
        'ext-demo-live-showcase', 'cricketdata', 'show1', 'India vs Australia, Final', 'Bilateral T20', 'T20',
        'live', 'India 142/3 in 15.2 ov', 'Melbourne', now(),
        '["India","Australia"]'::jsonb,
        '[{"inning":"India Inning 1","runs":142,"wickets":3,"overs":15.2}]'::jsonb,
        now(), now()
      );
      INSERT INTO match_broadcasts (
        id, external_match_id, provider, source_name, channel_handle, video_id, embed_url, official_url,
        title, match_title, competition, teams_json, status, kind, is_embeddable, scheduled_start, is_featured
      ) VALUES
        (
          'bc-playable-test',
          'ext-demo-live-showcase',
          'youtube',
          'ICC Official',
          '@ICC',
          'M7lc1UVf-VE',
          'https://www.youtube-nocookie.com/embed/M7lc1UVf-VE?rel=0&playsinline=1&enablejsapi=1',
          'https://www.youtube.com/watch?v=M7lc1UVf-VE',
          'Authorized YouTube Broadcast Player Test',
          'India vs Australia, Final',
          'ICC Showcase',
          '["India","Australia"]'::jsonb,
          'live',
          'live_stream',
          true,
          NULL,
          true
        ),
        (
          'bc-scheduled-test',
          'ext-sched-1',
          'external_link',
          'ICC Official',
          '@ICC',
          NULL,
          NULL,
          'https://www.icc-cricket.com/ICC-tv',
          'Scheduled Match Countdown Stream',
          'England vs New Zealand',
          'World Tour',
          '["England","New Zealand"]'::jsonb,
          'scheduled',
          'live_stream',
          false,
          now() + interval '2 hours',
          false
        ),
        (
          'bc-restricted-test',
          'ext-rest-1',
          'external_link',
          'BCCI Official',
          '@BCCI',
          NULL,
          NULL,
          'https://www.bcci.tv/videos',
          'Rights-Restricted Broadcaster Entry',
          'India vs England, 1st T20I',
          'BCCI Series',
          '["India","England"]'::jsonb,
          'restricted',
          'live_stream',
          false,
          NULL,
          false
        )
    `);

    wsHub = new WsHub(pool, { reconcileIntervalMs: 60000 });
    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, false, (committed) => {
      wsHub.broadcast(committed.ballEvent);
    });
    await simulator.stepOnce({ kind: 'run', batRuns: 4 });
    await simulator.stepOnce({ kind: 'run', batRuns: 2 });

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: testDbUrl,
      testDatabaseUrl: testDbUrl,
      jwtSecret: 'phase10-e2e-jwt-secret-32-chars-min',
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

    const app = createApp({ pool, config, getSimulator: () => simulator, llmProvider: new FakeTestProvider() });
    server = http.createServer(app);
    wsHub.attachToServer(server);
    await new Promise<void>((r) => server.listen(0, r));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  test.afterAll(async () => {
    await wsHub.close();
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  test('renders Watch Live playable embed, countdowns, restricted fallback, favourites, and zero overflow at 320px/768px/1440px', async () => {
    const browser = await chromium.launch();
    try {
      for (const vp of [
        { width: 1440, height: 900 },
        { width: 768, height: 1024 },
        { width: 320, height: 740 },
      ]) {
        const ctx = await browser.newContext({ viewport: vp });
        const page = await ctx.newPage();
        await page.goto(baseUrl, { waitUntil: 'networkidle' });
        await expect(page.locator('.hero-score')).toContainText('6/0');

        // Navigate to Watch Live cleanly
        await page.getByRole('tab', { name: /Watch/i }).first().click();
        await expect(page.getByText('Authorized YouTube Broadcast Player Test').first()).toBeVisible();
        await expect(page.locator('iframe[src*="youtube-nocookie.com/embed/M7lc1UVf-VE"]')).toBeVisible();

        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
        );
        expect(overflow, `Overflow on Watch Live at ${vp.width}px`).toBe(false);

        if (vp.width === 1440) {
          // Verify linked delayed snapshot scorecard
          await expect(page.getByText('DELAYED SNAPSHOT')).toBeVisible();
          await expect(page.getByText('142/3', { exact: true })).toBeVisible();

          // Toggle Theatre Mode + Favourite Team
          await page.getByRole('button', { name: 'Theatre Mode' }).click();
          await expect(page.getByRole('button', { name: 'Standard View' })).toBeVisible();
          await page.getByRole('button', { name: 'India', exact: true }).click();
          await expect(page.getByRole('button', { name: '★ India', exact: true })).toBeVisible();

          // Switch to Scheduled stream -> verify live countdown
          await page.getByText('Scheduled Match Countdown Stream').click();
          await expect(page.getByText(/Scheduled Broadcast Starts In/i)).toBeVisible();

          // Switch to Restricted stream -> verify honest official portal link without broken player
          await page.getByText('Rights-Restricted Broadcaster Entry').click();
          await expect(page.getByText(/Rights-Managed External Broadcaster Stream/i)).toBeVisible();
          const bcciLink = page.getByRole('link', { name: /Watch on BCCI Official/i });
          await expect(bcciLink).toBeVisible();
          await expect(bcciLink).toHaveAttribute('target', '_blank');
          await expect(bcciLink).toHaveAttribute('href', 'https://www.bcci.tv/videos');

          // Switch to Unavailable filter or empty state -> verify honest unavailable state and ICC.tv CTA
          await page.getByRole('button', { name: 'Highlights & Replays' }).click();
          await expect(page.getByText(/No Verified Active Broadcast Available/i)).toBeVisible();
          const iccFallbackLink = page.getByRole('link', { name: 'Browse Official ICC Streams' });
          await expect(iccFallbackLink).toBeVisible();
          await expect(iccFallbackLink).toHaveAttribute('target', '_blank');
          await expect(iccFallbackLink).toHaveAttribute('href', 'https://www.icc-cricket.com/ICC-tv');

          // Return to Demo Match Instrument cleanly
          await page.getByRole('button', { name: 'Demo Match Instrument' }).click();
          await expect(page.locator('.hero-score')).toContainText('6/0');
        }
        await ctx.close();
      }
    } finally {
      await browser.close();
    }
  });
});
