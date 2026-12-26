import http from 'node:http';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import dotenv from 'dotenv';
import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import type { Pool } from 'pg';
import WebSocket from 'ws';
import type { BallEvent, WsServerEvent } from '@krikbuzz/contracts';
import { createPool, waitForDatabase } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import {
  computeAdaptiveCacheTtlMs,
  ExternalMatchService,
  type ExternalCricketProvider,
  type NormalizedExternalMatch,
} from '../../apps/server/src/cricket/externalProvider.js';
import { WebPushService } from '../../apps/server/src/push/pushService.js';
import { createApp } from '../../apps/server/src/app.js';
import { WsHub } from '../../apps/server/src/realtime/wsHub.js';
import type { EventBus } from '../../apps/server/src/realtime/redisBus.js';
import type { ServerConfig } from '../../apps/server/src/config.js';
import { FakeTestProvider } from '../../apps/server/src/ai/provider.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const hasDb = Boolean(testDbUrl);

class InMemoryClusterBroker {
  private readonly ee = new EventEmitter();
  private readonly rateHits = new Map<string, number[]>();

  createNodeBus(nodeId: string): EventBus {
    return {
      publish: async (event: WsServerEvent) => {
        this.ee.emit('msg', { origin: nodeId, event });
      },
      subscribe: async (handler: (event: WsServerEvent) => void) => {
        this.ee.on('msg', (env: { origin: string; event: WsServerEvent }) => {
          if (env.origin !== nodeId) {
            handler(env.event);
          }
        });
      },
      consumeRateLimit: async (key: string, maxRequests: number, windowMs: number) => {
        const now = Date.now();
        const fresh = (this.rateHits.get(key) ?? []).filter((t) => t > now - windowMs);
        if (fresh.length >= maxRequests) {
          this.rateHits.set(key, fresh);
          return { allowed: false, retryAfterSec: 1 };
        }
        fresh.push(now);
        this.rateHits.set(key, fresh);
        return { allowed: true, retryAfterSec: 0 };
      },
      close: async () => {},
    };
  }
}

describe.skipIf(!hasDb)('P1: External Cricket API, Web Push VAPID, and G1 Multi-Instance Fanout', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await waitForDatabase(pool);
    await runMigrations(pool);
    await pool.query('TRUNCATE users, matches, external_matches, push_subscriptions, push_dispatch_log, app_settings CASCADE');
    await ensureDemoMatchSeeded(pool);
  }, 30000);

  afterAll(async () => {
    await pool.end();
  });

  it('caches external CricketData snapshots centrally, honors daily quota, and stays isolated from demo', async () => {
    let providerCalls = 0;
    const mockMatches: NormalizedExternalMatch[] = [
      {
        id: 'ext-cd-m1',
        provider: 'cricketdata',
        externalId: 'm1',
        title: 'India vs Australia, 3rd T20I',
        series: 'Border-Gavaskar T20',
        matchType: 'T20',
        statusState: 'live',
        statusText: 'India need 24 runs in 18 balls',
        venue: 'Melbourne Cricket Ground',
        startTime: new Date().toISOString(),
        teams: ['India', 'Australia'],
        score: [{ inning: 'Australia Inning 1', runs: 184, wickets: 6, overs: 20 }],
        sourceUpdatedAt: new Date().toISOString(),
        fetchedAt: new Date().toISOString(),
      },
    ];

    const provider: ExternalCricketProvider = {
      name: 'cricketdata',
      isConfigured: () => true,
      fetchMatches: async () => {
        providerCalls += 1;
        return mockMatches;
      },
    };

    const service = new ExternalMatchService(pool, provider, {
      cacheTtlMs: 60_000,
      dailyQuotaLimit: 5,
    });

    const first = await service.listMatches();
    const second = await service.listMatches({ q: 'Australia' });
    expect(providerCalls).toBe(1); // Centralized cache prevented second upstream fetch
    expect(first.matches).toHaveLength(1);
    expect(second.matches[0]?.id).toBe('ext-cd-m1');
    expect(first.quotaUsedToday).toBe(1);
    expect(first.snapshotNotice).toContain('80 hits/day');

    // Verify adaptive polling tiers preserve daily safety budget
    expect(computeAdaptiveCacheTtlMs(10, 80, true)).toBeLessThanOrEqual(300_000);
    expect(computeAdaptiveCacheTtlMs(10, 80, true)).toBeGreaterThanOrEqual(120_000);
    expect(computeAdaptiveCacheTtlMs(10, 80, false)).toBe(1_200_000);
    expect(computeAdaptiveCacheTtlMs(65, 80, true)).toBe(1_800_000);
    expect(computeAdaptiveCacheTtlMs(80, 80, true)).toBe(3_600_000);

    // Demo match remains unaffected in core matches table
    const demoRow = await pool.query(`SELECT id FROM matches WHERE id = $1`, [DEMO_MATCH_ID]);
    expect(demoRow.rowCount).toBe(1);
  });

  it('auto-generates durable VAPID keys, dispatches idempotent wicket pushes, and prunes 410 endpoints', async () => {
    let sentCalls = 0;
    const sender = async (sub: { endpoint: string }, payload: string) => {
      sentCalls += 1;
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      // Assert zero private user PII in notification payload
      expect(parsed).not.toHaveProperty('email');
      expect(parsed).not.toHaveProperty('userId');
      if (sub.endpoint.endsWith('/expired')) {
        const err = new Error('Gone') as Error & { statusCode: number };
        err.statusCode = 410;
        throw err;
      }
      return { statusCode: 201 };
    };

    const pushService = new WebPushService(pool, undefined, sender);
    const pubKey1 = await pushService.getPublicKey();
    expect(pubKey1.length).toBeGreaterThan(20);

    // Re-instantiating loads exact same VAPID keys from app_settings
    const pushServiceReloaded = new WebPushService(pool, undefined, sender);
    const pubKey2 = await pushServiceReloaded.getPublicKey();
    expect(pubKey2).toBe(pubKey1);

    await pushService.upsertSubscription({
      clientId: 'client-active',
      endpoint: 'https://push.example.test/valid',
      keys: { p256dh: 'BOr7fakeKeyBase64ValueForTesting123456', auth: 'authSecret1' },
      matchId: 'demo',
      notifyWickets: true,
    });
    await pushService.upsertSubscription({
      clientId: 'client-gone',
      endpoint: 'https://push.example.test/expired',
      keys: { p256dh: 'BOr7fakeKeyBase64ValueForTesting999999', auth: 'authSecret2' },
      matchId: 'demo',
      notifyWickets: true,
    });

    const wicketBall: BallEvent = {
      type: 'ball',
      matchId: 'demo',
      seq: 9001,
      cycle: 1,
      innings: 1,
      over: 4,
      ballInOver: 2,
      legalBalls: 26,
      runs: 0,
      batRuns: 0,
      extras: 0,
      extrasType: 'none',
      isFreeHit: false,
      wicket: true,
      wicketKind: 'bowled',
      dismissedBatter: 'K. Verma',
      batter: 'K. Verma',
      nonStriker: 'A. Nair',
      bowler: 'M. Starc',
      commentary: null,
      score: { runs: 32, wickets: 2, overs: '4.2' },
      emittedAt: new Date().toISOString(),
    };

    const sentFirst = await pushService.dispatchBallPush(wicketBall, null);
    expect(sentFirst).toBe(1);

    // Idempotent duplicate protection: second call for same (matchId, seq, 'wicket') sends 0
    const sentDup = await pushService.dispatchBallPush(wicketBall, null);
    expect(sentDup).toBe(0);

    // Expired 410 subscription removed cleanly
    const remaining = await pushService.getSubscriptionStatus('https://push.example.test/expired');
    expect(remaining.subscribed).toBe(false);
    expect(remaining.totalSubscribers).toBe(1);
    expect(sentCalls).toBe(2);
  });

  it('fans out events across two independent WsHub instances via cluster EventBus without duplicates', async () => {
    const broker = new InMemoryClusterBroker();
    const bus1 = broker.createNodeBus('instance-1');
    const bus2 = broker.createNodeBus('instance-2');

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: testDbUrl!,
      testDatabaseUrl: testDbUrl!,
      jwtSecret: 'g1-cluster-jwt-secret-32-chars-minimum',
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

    let replayHooksDone = 0;
    const hub1 = new WsHub(pool, {
      onBeforeReplayBatch: async () => {
        replayHooksDone += 1;
      },
      onBroadcast: (ev) => {
        void bus1.publish(ev);
      },
    });
    const hub2 = new WsHub(pool, {
      onBeforeReplayBatch: async () => {
        replayHooksDone += 1;
      },
      onBroadcast: (ev) => {
        void bus2.publish(ev);
      },
    });
    await bus1.subscribe((ev) => hub1.broadcast(ev, true));
    await bus2.subscribe((ev) => hub2.broadcast(ev, true));

    const s1 = http.createServer(createApp({ pool, config, getSimulator: () => null, llmProvider: new FakeTestProvider(), eventBus: bus1 }));
    const s2 = http.createServer(createApp({ pool, config, getSimulator: () => null, llmProvider: new FakeTestProvider(), eventBus: bus2 }));
    hub1.attachToServer(s1);
    hub2.attachToServer(s2);

    await Promise.all([
      new Promise<void>((r) => s1.listen(0, r)),
      new Promise<void>((r) => s2.listen(0, r)),
    ]);

    const p1 = (s1.address() as { port: number }).port;
    const p2 = (s2.address() as { port: number }).port;

    const ws1 = new WebSocket(`ws://127.0.0.1:${p1}/ws?matchId=demo&since=0`);
    const ws2 = new WebSocket(`ws://127.0.0.1:${p2}/ws?matchId=demo&since=0`);

    const recv1: BallEvent[] = [];
    const recv2: BallEvent[] = [];

    await Promise.all([
      new Promise<void>((resolve) => {
        ws1.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as WsServerEvent;
          if (msg.type === 'ball') recv1.push(msg);
        });
        ws1.once('open', () => resolve());
      }),
      new Promise<void>((resolve) => {
        ws2.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as WsServerEvent;
          if (msg.type === 'ball') recv2.push(msg);
        });
        ws2.once('open', () => resolve());
      }),
    ]);

    // Poll until both WsHubs finish initial DB handshake & transition to live room mode
    for (let i = 0; i < 40 && replayHooksDone < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 100));

    const ball: BallEvent = {
      type: 'ball',
      matchId: 'demo',
      seq: 99,
      cycle: 1,
      innings: 1,
      over: 16,
      ballInOver: 3,
      legalBalls: 99,
      runs: 6,
      batRuns: 6,
      extras: 0,
      extrasType: 'none',
      isFreeHit: false,
      wicket: false,
      wicketKind: null,
      dismissedBatter: null,
      batter: 'R. Sharma',
      nonStriker: 'A. Nair',
      bowler: 'P. Cummins',
      commentary: null,
      score: { runs: 140, wickets: 2, overs: '16.3' },
      emittedAt: new Date().toISOString(),
    };

    // Originates ONLY on Instance 1
    hub1.broadcast(ball);

    for (let i = 0; i < 40 && (recv1.length === 0 || recv2.length === 0); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(recv1.filter((b) => b.seq === 99)).toHaveLength(1);
    expect(recv2.filter((b) => b.seq === 99)).toHaveLength(1);

    ws1.close();
    ws2.close();
    await Promise.all([
      hub1.close(),
      hub2.close(),
      new Promise<void>((r) => s1.close(() => r())),
      new Promise<void>((r) => s2.close(() => r())),
    ]);
  });
});
