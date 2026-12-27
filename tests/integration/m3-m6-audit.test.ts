import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import dotenv from 'dotenv';
import path from 'node:path';
import { createPool, waitForDatabase } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import { createApp } from '../../apps/server/src/app.js';
import { DemoSimulator } from '../../apps/server/src/simulator/engine.js';
import { GroundedAskService } from '../../apps/server/src/ai/askEngine.js';
import { FakeTestProvider } from '../../apps/server/src/ai/provider.js';
import { CommentaryWorker } from '../../apps/server/src/ai/commentaryWorker.js';
import type { ServerConfig } from '../../apps/server/src/config.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const hasDb = Boolean(testDbUrl);

describe.skipIf(!hasDb)('M3 Streaming Pagination & M6 Ask Snapshot Consistency + Semantic Rejection', () => {
  let pool: Pool;
  let server: http.Server;
  let baseUrl: string;
  let simulator: DemoSimulator;
  const fakeProvider = new FakeTestProvider();

  beforeAll(async () => {
    pool = createPool(testDbUrl!);
    await waitForDatabase(pool);
    await runMigrations(pool);
    await pool.query('TRUNCATE users, matches CASCADE');
    await ensureDemoMatchSeeded(pool);

    simulator = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, true, () => {});
    for (const o of [
      { kind: 'run', batRuns: 4 },
      { kind: 'run', batRuns: 6 },
      { kind: 'run', batRuns: 1 },
      { kind: 'run', batRuns: 0 },
      { kind: 'run', batRuns: 2 },
      { kind: 'run', batRuns: 1 }, // completes over 1 (14 runs)
      { kind: 'run', batRuns: 4 }, // starts over 2
    ] as const) {
      await simulator.stepOnce(o);
    }

    const config: ServerConfig = {
      nodeEnv: 'test',
      port: 0,
      publicOrigin: 'http://localhost',
      databaseUrl: testDbUrl!,
      testDatabaseUrl: testDbUrl!,
      jwtSecret: 'm3-m6-audit-jwt-secret-32-chars-min',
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

    const app = createApp({ pool, config, getSimulator: () => simulator, llmProvider: fakeProvider });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected numeric port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 30000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  it('streams full /balls?since= contract and supports bounded ?limit= cursor pagination', async () => {
    const fullRes = await fetch(`${baseUrl}/api/matches/demo/balls?since=0`);
    expect(fullRes.status).toBe(200);
    const fullJson = (await fullRes.json()) as { balls: Array<{ seq: number }> };
    expect(fullJson.balls).toHaveLength(7);
    expect(fullJson.balls.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);

    const p1Res = await fetch(`${baseUrl}/api/matches/demo/balls?since=0&limit=3`);
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as {
      balls: Array<{ seq: number }>;
      hasMore: boolean;
      nextSince: number;
    };
    expect(p1.balls.map((b) => b.seq)).toEqual([1, 2, 3]);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextSince).toBe(3);

    const p2Res = await fetch(`${baseUrl}/api/matches/demo/balls?since=${p1.nextSince}&limit=10`);
    const p2 = (await p2Res.json()) as { balls: Array<{ seq: number }>; hasMore: boolean };
    expect(p2.balls.map((b) => b.seq)).toEqual([4, 5, 6, 7]);
    expect(p2.hasMore).toBe(false);
  });

  it('keeps Ask snapshot consistent across concurrent deliveries and answers boundaries & partnerships', async () => {
    // Force an extra delivery to commit DURING Ask classification
    const origClassify = fakeProvider.classifyAskIntent.bind(fakeProvider);
    let committedDuringAsk = false;
    fakeProvider.classifyAskIntent = async (q, players) => {
      if (!committedDuringAsk) {
        committedDuringAsk = true;
        await simulator.stepOnce({ kind: 'run', batRuns: 6 }); // seq 8 commits mid-classification!
        return { value: { intent: 'over_runs', targetOver: 2 }, model: 'fake-ask-v1' };
      }
      return origClassify(q, players);
    };

    const askService = new GroundedAskService(pool, fakeProvider);
    const ov2 = await askService.answerQuestion(DEMO_MATCH_ID, 'Runs in the second over please?');
    expect(ov2?.grounded).toBe(true);
    // REPEATABLE READ captured seq 8 cleanly along with both balls of Over 2!
    expect(ov2?.scope.asOfSeq).toBe(8);
    expect(ov2?.citations).toEqual([7, 8]);
    expect(ov2?.answer).toContain('10 runs');

    fakeProvider.classifyAskIntent = origClassify;

    const boundaries = await askService.answerQuestion(
      DEMO_MATCH_ID,
      'How many boundaries have been hit?',
    );
    expect(boundaries?.grounded).toBe(true);
    expect(boundaries?.answer).toContain('2 fours and 2 sixes');

    const partnership = await askService.answerQuestion(
      DEMO_MATCH_ID,
      'What is the current partnership?',
    );
    expect(partnership?.grounded).toBe(true);
    expect(partnership?.answer).toContain('24 runs off 8 legal balls');
    expect(partnership?.answer).toContain('highest stand in innings is 24 runs (8 legal balls');

    // Follow with dot ball (seq 9) -> both current and highest MUST move to 24 runs / 9 legal balls (no stale 8!)
    await simulator.stepOnce({ kind: 'run', batRuns: 0 });
    const afterDot = await askService.answerQuestion(
      DEMO_MATCH_ID,
      'What is the highest partnership?',
    );
    expect(afterDot?.grounded).toBe(true);
    expect(afterDot?.answer).toContain('24 runs off 9 legal balls');
    expect(afterDot?.answer).toContain('highest stand in innings is 24 runs (9 legal balls');

    // Check best_over + alternative over phrasing + wicket followed immediately by partnership question
    const bestOver = await askService.answerQuestion(
      DEMO_MATCH_ID,
      'Which was the highest-scoring completed over?',
    );
    expect(bestOver?.grounded).toBe(true);
    expect(bestOver?.answer).toContain('Over 1');

    const altBestOver1 = await askService.answerQuestion(
      DEMO_MATCH_ID,
      'Which over had the most runs so far?',
    );
    expect(altBestOver1?.grounded).toBe(true);
    expect(altBestOver1?.answer).toContain('Over 1');

    const altBestOver2 = await askService.answerQuestion(
      DEMO_MATCH_ID,
      'Which completed over had the most runs in this innings?',
    );
    expect(altBestOver2?.grounded).toBe(true);
    expect(altBestOver2?.answer).toContain('Over 1');

    // Non-roster player queries must explicitly say not in stored match roster (never team totals)
    const unknownRuns = await askService.answerQuestion(
      DEMO_MATCH_ID,
      'How many runs did Virat Kohli score?',
    );
    expect(unknownRuns?.grounded).toBe(false);
    expect(unknownRuns?.citations).toEqual([]);
    expect(unknownRuns?.answer).toContain('Virat Kohli');
    expect(unknownRuns?.answer.toLowerCase()).toContain('does not exist in the stored match roster');

    const unknownSixes = await askService.answerQuestion(
      DEMO_MATCH_ID,
      'How many sixes did Virat Kohli hit?',
    );
    expect(unknownSixes?.grounded).toBe(false);
    expect(unknownSixes?.citations).toEqual([]);
    expect(unknownSixes?.answer).toContain('Virat Kohli');
    expect(unknownSixes?.answer.toLowerCase()).toContain('does not exist in the stored match roster');

    // Valid roster player who batted vs valid roster player who hasn't batted yet
    const validBatter = await askService.answerQuestion(DEMO_MATCH_ID, 'How many runs did A. Sen score?');
    expect(validBatter?.grounded).toBe(true);
    expect(validBatter?.answer).toContain('A. Sen');

    const unbattedRoster = await askService.answerQuestion(DEMO_MATCH_ID, 'How many runs did Y. Thakur score?');
    expect(unbattedRoster?.grounded).toBe(true);
    expect(unbattedRoster?.answer).toContain('has not batted or bowled yet');

    await simulator.stepOnce({ kind: 'wicket', wicketKind: 'caught' });
    const postWicket = await askService.answerQuestion(
      DEMO_MATCH_ID,
      'What is the current partnership?',
    );
    expect(postWicket?.grounded).toBe(true);
    expect(postWicket?.answer).toContain('0 runs off 0 legal balls');
    expect(postWicket?.answer).toContain('highest stand in innings is 24 runs (10 legal balls');
  });

  it('moves commentary jobs that fail semantic validation repeatedly to dead without faking AI', async () => {
    const origGen = fakeProvider.generateCommentary.bind(fakeProvider);
    fakeProvider.generateCommentary = async () => ({
      value: 'Fabricated yorker clean bowled wrong player S. Johnson for 99!',
      model: 'bad-model',
    });
    const worker = new CommentaryWorker(pool, fakeProvider, {
      maxAttempts: 2,
      onCommentaryReady: () => {},
    });

    await worker.processNextBatch(1);
    await worker.processNextBatch(1);

    const deadRes = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM ai_jobs WHERE state = 'dead'`,
    );
    expect(Number(deadRes.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(1);
    fakeProvider.generateCommentary = origGen;
  });
});
