import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import WebSocket from 'ws';
import { createPool, waitForDatabase } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import { hashPassword } from '../../apps/server/src/auth/password.js';
import { signAccessToken } from '../../apps/server/src/auth/jwt.js';
import { createApp } from '../../apps/server/src/app.js';
import { WsHub } from '../../apps/server/src/realtime/wsHub.js';
import { FakeTestProvider } from '../../apps/server/src/ai/provider.js';
import type { ServerConfig } from '../../apps/server/src/config.js';
import {
  extractYouTubeVideoId,
  validateEmbedDestinationUrl,
  validateOfficialExternalUrl,
} from '../../apps/server/src/broadcast/provider.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const hasDb = Boolean(testDbUrl);

describe.skipIf(!hasDb)('Phase 10: Official Broadcasts, Security Allowlist, External Chat & Preferences', () => {
  let pool: Pool;
  let server: http.Server;
  let wsHub: WsHub;
  let baseUrl: string;
  let adminToken: string;
  let fanToken: string;

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await waitForDatabase(pool);
    await runMigrations(pool);
    await pool.query('TRUNCATE users, matches, external_matches, match_broadcasts, fan_preferences, chat_messages CASCADE');
    await ensureDemoMatchSeeded(pool);

    // Re-apply seed broadcasts cleanly for test assertions
    await pool.query(`
      INSERT INTO external_matches (
        id, provider, external_id, title, series, match_type, status_state, status_text,
        venue, start_time, teams_json, score_json, source_updated_at, fetched_at
      ) VALUES (
        'ext-cd-999', 'cricketdata', '999', 'India vs Australia, Final', 'Border-Gavaskar', 'T20',
        'live', 'India need 18 runs in 12 balls', 'MCG', now(),
        '["India","Australia"]'::jsonb,
        '[{"inning":"Australia Inning 1","runs":182,"wickets":6,"overs":20}]'::jsonb,
        now(), now()
      );
      INSERT INTO match_broadcasts (
        id, external_match_id, provider, source_name, channel_handle, official_url,
        title, match_title, competition, teams_json, status, kind, is_embeddable, scheduled_start
      ) VALUES
        (
          'bc-ca-highlights-seed',
          'ext-ca-highlights',
          'external_link',
          'Cricket Australia Official',
          '@cricketcomau',
          'https://www.cricket.com.au/videos',
          'CA Highlights',
          'Australia Highlights',
          'BBL',
          '["Australia","India"]'::jsonb,
          'completed',
          'highlights',
          false,
          NULL
        ),
        (
          'bc-ecb-replay-seed',
          'ext-ecb-highlights',
          'external_link',
          'ECB Official Video Hub',
          '@ECB_cricket',
          'https://www.ecb.co.uk/video',
          'ECB Replay Library',
          'England Replay',
          'ECB International',
          '["England","Australia"]'::jsonb,
          'completed',
          'replay',
          false,
          NULL
        );
    `);

    const jwtSecret = 'phase10-broadcast-jwt-secret-32chars';
    const pwHash = await hashPassword('Phase10Pass!2026');
    const adminId = '00000000-0000-4000-8000-000000000101';
    const fanId = '00000000-0000-4000-8000-000000000102';

    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role) VALUES
       ($1, 'admin10@krikbuzz.test', 'Admin Ref', $3, 'admin'),
       ($2, 'fan10@krikbuzz.test', 'Fan Ten', $3, 'fan')`,
      [adminId, fanId, pwHash],
    );

    adminToken = await signAccessToken({ id: adminId, email: 'admin10@krikbuzz.test', name: 'Admin Ref', role: 'admin', createdAt: new Date().toISOString() }, jwtSecret, '1h');
    fanToken = await signAccessToken({ id: fanId, email: 'fan10@krikbuzz.test', name: 'Fan Ten', role: 'fan', createdAt: new Date().toISOString() }, jwtSecret, '1h');

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: testDbUrl!,
      testDatabaseUrl: testDbUrl!,
      jwtSecret,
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
      adminBootstrapName: 'Admin Ref',
    };

    wsHub = new WsHub(pool, { reconcileIntervalMs: 60000 });
    const app = createApp({
      pool,
      config,
      getSimulator: () => null,
      llmProvider: new FakeTestProvider(),
      onBroadcastChat: (ev) => wsHub.broadcast(ev),
    });
    server = http.createServer(app);
    wsHub.attachToServer(server);
    await new Promise<void>((r) => server.listen(0, r));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }, 30000);

  afterAll(async () => {
    if (wsHub) await wsHub.close();
    if (server) await new Promise<void>((r) => server.close(() => r()));
    if (pool) await pool.end();
  });

  it('validates YouTube IDs and blocks unauthorized or non-HTTPS embed destinations', () => {
    expect(extractYouTubeVideoId('dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=M7lc1UVf-VE')).toBe('M7lc1UVf-VE');
    expect(extractYouTubeVideoId('https://youtu.be/M7lc1UVf-VE')).toBe('M7lc1UVf-VE');
    expect(extractYouTubeVideoId('javascript:alert(1)')).toBeNull();

    expect(() => validateEmbedDestinationUrl('https://unofficial-pirate.example/embed/1')).toThrow();
    expect(() => validateEmbedDestinationUrl('http://www.youtube.com/embed/M7lc1UVf-VE')).toThrow();
    expect(() => validateOfficialExternalUrl('https://evil-restream.example/watch')).toThrow();
    expect(validateEmbedDestinationUrl('https://www.youtube-nocookie.com/embed/M7lc1UVf-VE')).toContain('youtube-nocookie.com/embed/M7lc1UVf-VE');
  });

  it('enforces admin-only curation, returns narrow video CSP headers, and joins external score snapshots explicitly', async () => {
    const unauth = await fetch(`${baseUrl}/api/admin/broadcasts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(unauth.status).toBe(401);

    const fanRes = await fetch(`${baseUrl}/api/admin/broadcasts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({
        externalMatchId: 'ext-cd-999',
        provider: 'youtube',
        sourceName: 'ICC Official',
        videoIdOrUrl: 'M7lc1UVf-VE',
        officialUrl: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
        title: 'Official Live Test',
        matchTitle: 'IND vs AUS',
        status: 'live',
        kind: 'live_stream',
      }),
    });
    expect(fanRes.status).toBe(403);

    // Malformed / un-allowlisted official host rejected for admin
    const badHostRes = await fetch(`${baseUrl}/api/admin/broadcasts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        externalMatchId: 'ext-cd-999',
        provider: 'external_link',
        sourceName: 'Unauthorized',
        officialUrl: 'https://pirate-cricket-stream.invalid/watch',
        title: 'Bad Host',
        matchTitle: 'IND vs AUS',
        status: 'live',
        kind: 'live_stream',
      }),
    });
    expect(badHostRes.status).toBe(400);

    // Authorized admin creates playable curated stream linked to ext-cd-999
    const createRes = await fetch(`${baseUrl}/api/admin/broadcasts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        id: 'bc-live-playable',
        externalMatchId: 'ext-cd-999',
        provider: 'youtube',
        sourceName: 'ICC Official',
        channelHandle: '@ICC',
        videoIdOrUrl: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
        officialUrl: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
        title: 'ICC Official Live Showcase',
        matchTitle: 'India vs Australia, Final',
        teams: ['India', 'Australia'],
        status: 'live',
        kind: 'live_stream',
        isFeatured: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { broadcast: { embedUrl: string; videoId: string } };
    expect(created.broadcast.videoId).toBe('M7lc1UVf-VE');
    expect(created.broadcast.embedUrl).toContain('https://www.youtube-nocookie.com/embed/M7lc1UVf-VE');

    // Check narrow CSP and Referrer-Policy on API response
    const csp = createRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('frame-src');
    expect(csp).toContain('https://www.youtube-nocookie.com');
    expect(createRes.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');

    // Highlights & Replays filter includes both highlights and replay kinds
    const hlRes = await fetch(`${baseUrl}/api/broadcasts?kind=highlights,replay`);
    expect(hlRes.status).toBe(200);
    const hlBody = (await hlRes.json()) as { broadcasts: Array<{ id: string; kind: string }> };
    expect(hlBody.broadcasts.some((b) => b.kind === 'highlights')).toBe(true);
    expect(hlBody.broadcasts.some((b) => b.kind === 'replay')).toBe(true);

    // Detail endpoint returns explicitly linked external scorecard
    const detailRes = await fetch(`${baseUrl}/api/broadcasts/bc-live-playable`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { externalMatch: { id: string; score: unknown[] } };
    expect(detail.externalMatch.id).toBe('ext-cd-999');
    expect(detail.externalMatch.score).toHaveLength(1);
  });

  it('isolates external match moderated chat & WS room from demo and honestly scopes external Ask', async () => {
    const extWs = new WebSocket(`${baseUrl.replace('http:', 'ws:')}/ws?matchId=ext-cd-999&since=0`);
    const demoWs = new WebSocket(`${baseUrl.replace('http:', 'ws:')}/ws?matchId=${DEMO_MATCH_ID}&since=0`);

    const extEvents: Array<{ type: string; text?: string }> = [];
    const demoEvents: Array<{ type: string; text?: string }> = [];

    await Promise.all([
      new Promise<void>((resolve) => {
        extWs.on('message', (d) => extEvents.push(JSON.parse(d.toString())));
        extWs.once('open', () => resolve());
      }),
      new Promise<void>((resolve) => {
        demoWs.on('message', (d) => demoEvents.push(JSON.parse(d.toString())));
        demoWs.once('open', () => resolve());
      }),
    ]);
    await new Promise((r) => setTimeout(r, 200));

    // Safe chat arrives on ext-cd-999 room only, not demo
    const chatRes = await fetch(`${baseUrl}/api/matches/ext-cd-999/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'Great official stream! Go India!' }),
    });
    expect(chatRes.status).toBe(201);

    // Abuse still blocked 422 on external room
    const abuseRes = await fetch(`${baseUrl}/api/matches/ext-cd-999/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ text: 'You idiot loser spammer' }),
    });
    expect(abuseRes.status).toBe(422);

    await new Promise((r) => setTimeout(r, 150));
    expect(extEvents.some((e) => e.text === 'Great official stream! Go India!')).toBe(true);
    expect(demoEvents.some((e) => e.text === 'Great official stream! Go India!')).toBe(false);

    // External Ask handles stored score vs unavailable ball stats honestly
    const scoreAsk = await (
      await fetch(`${baseUrl}/api/matches/ext-cd-999/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'What is the current score?' }),
      })
    ).json() as { grounded: boolean; answer: string };
    expect(scoreAsk.grounded).toBe(true);
    expect(scoreAsk.answer).toContain('182/6');

    const ballAsk = await (
      await fetch(`${baseUrl}/api/matches/ext-cd-999/ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'Who has the best bowling partnership?' }),
      })
    ).json() as { grounded: boolean; answer: string };
    expect(ballAsk.grounded).toBe(false);
    expect(ballAsk.answer).toContain('delayed provider score snapshots');

    // Preferences persistence
    const prefRes = await fetch(`${baseUrl}/api/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ favouriteTeams: ['India', 'Australia'], notifyMatchStart: true }),
    });
    expect(prefRes.status).toBe(200);
    const getPref = await (await fetch(`${baseUrl}/api/preferences`, {
      headers: { authorization: `Bearer ${fanToken}` },
    })).json() as { favouriteTeams: string[] };
    expect(getPref.favouriteTeams).toEqual(['India', 'Australia']);

    extWs.close();
    demoWs.close();
  });
});
