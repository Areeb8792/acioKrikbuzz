import dotenv from 'dotenv';
import path from 'node:path';
import { formatOvers } from '@krikbuzz/contracts';
import { createPool, waitForDatabase } from '../../apps/server/src/db/pool.js';
import { runMigrations } from '../../apps/server/src/db/migrate.js';
import { DEMO_MATCH_ID, ensureDemoMatchSeeded } from '../../apps/server/src/db/seed.js';
import { DemoSimulator } from '../../apps/server/src/simulator/engine.js';
import { GeminiProvider } from '../../apps/server/src/ai/provider.js';
import {
  CommentaryWorker,
  computeFactHash,
} from '../../apps/server/src/ai/commentaryWorker.js';
import {
  applyDelivery,
  createInitialMatchState,
  createSeededOutcomePicker,
} from '../../apps/server/src/cricket/reducer.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

async function run(): Promise<void> {
  const apiKey = process.env.LLM_API_KEY ?? '';
  const testDbUrl = process.env.TEST_DATABASE_URL ?? '';
  if (!apiKey || apiKey.includes('replace-with')) {
    throw new Error('Missing live LLM_API_KEY in .env');
  }
  if (!testDbUrl) {
    throw new Error('Missing TEST_DATABASE_URL in .env');
  }

  // Part A: 5,000-ball (~20-cycle) unique fact_hash cardinality & cache convergence audit
  let simState = createInitialMatchState();
  const picker = createSeededOutcomePicker(20261226);
  const seenHashes = new Set<string>();
  const checkpoints = new Set([240, 500, 1000, 1500, 2500, 5000]);
  let windowHits = 0;
  let lastCheckpoint = 0;
  const cardinalityReport: Array<Record<string, unknown>> = [];

  for (let seq = 1; seq <= 5000; seq++) {
    const step = applyDelivery(simState, picker(), seq, DEMO_MATCH_ID);
    simState = step.nextState;
    const ev = step.ballEvent;
    const hash = computeFactHash({
      matchId: DEMO_MATCH_ID,
      seq: ev.seq,
      cycle: ev.cycle,
      innings: ev.innings,
      overs: formatOvers(ev.score.legalBalls),
      batter: ev.batter,
      bowler: ev.bowler,
      runs: ev.runs,
      batRuns: ev.batRuns ?? 0,
      extras: ev.extras,
      extrasType: ev.extrasType ?? 'none',
      wicket: ev.wicket,
      wicketKind: ev.wicketKind ?? null,
      isFreeHit: ev.isFreeHit ?? false,
      scoreRuns: ev.score.runs,
      scoreWickets: ev.score.wickets,
    });
    if (seenHashes.has(hash)) {
      windowHits += 1;
    } else {
      seenHashes.add(hash);
    }

    if (checkpoints.has(seq)) {
      const windowSize = seq - lastCheckpoint;
      cardinalityReport.push({
        totalBalls: seq,
        simHoursAt2s: Number(((seq * 2) / 3600).toFixed(2)),
        cycle: ev.cycle,
        uniqueFactHashes: seenHashes.size,
        windowCacheHitPct: Number(((windowHits / windowSize) * 100).toFixed(1)),
      });
      windowHits = 0;
      lastCheckpoint = seq;
    }
  }

  // Part B: 60-second sustained live Gemini CommentaryWorker + DemoSimulator (2000ms cadence)
  const pool = createPool(testDbUrl);
  await waitForDatabase(pool);
  await runMigrations(pool);
  await pool.query('TRUNCATE users, matches CASCADE');
  await ensureDemoMatchSeeded(pool);

  const provider = new GeminiProvider(
    apiKey,
    process.env.LLM_MODEL ?? 'gemini-3.5-flash-lite',
    process.env.LLM_MODERATION_MODEL ?? 'gemini-3.5-flash-lite',
    process.env.LLM_ASK_MODEL ?? 'gemini-3.8-flash',
    Number(process.env.LLM_TIMEOUT_MS ?? 18000),
  );

  let committedCount = 0;
  let broadcastedCount = 0;
  const durationMs = Number(process.env.AI_AUDIT_DURATION_MS ?? 60000);

  const worker = new CommentaryWorker(pool, provider, {
    cacheEquivalentFacts: true,
    rpmLimit: Number(process.env.AI_COMMENTARY_RPM_LIMIT ?? 10),
    batchSize: Number(process.env.AI_COMMENTARY_BATCH_SIZE ?? 6),
    maxBatchWaitMs: 8500,
    onCommentaryReady: () => {
      broadcastedCount += 1;
    },
  });

  const sim = new DemoSimulator(pool, DEMO_MATCH_ID, 2000, true, () => {
    committedCount += 1;
  });

  const startMs = Date.now();
  sim.start();
  worker.start();

  await new Promise((r) => setTimeout(r, durationMs));
  await sim.stop();

  const atStopQueueRes = await pool.query<{ pending: string; dead: string }>(
    `SELECT COUNT(*) FILTER (WHERE state IN ('pending', 'leased'))::text AS pending,
            COUNT(*) FILTER (WHERE state = 'dead')::text AS dead
     FROM ai_jobs`,
  );

  // Give worker up to 12 seconds to drain remaining partial batch after simulator stops
  const drainDeadline = Date.now() + 12_000;
  while (Date.now() < drainDeadline) {
    const r = await pool.query<{ pending: string }>(
      `SELECT COUNT(*) FILTER (WHERE state IN ('pending', 'leased'))::text AS pending FROM ai_jobs`,
    );
    if (Number(r.rows[0]?.pending ?? 0) === 0) break;
    await new Promise((r2) => setTimeout(r2, 500));
  }
  await worker.stop();
  const elapsedMs = Date.now() - startMs;

  const lagRes = await pool.query<{
    completed: string;
    ai_source: string;
    cached_source: string;
    p50_lag_ms: string;
    p95_lag_ms: string;
    max_lag_ms: string;
  }>(
    `SELECT
       COUNT(*)::text AS completed,
       COUNT(*) FILTER (WHERE c.source = 'ai')::text AS ai_source,
       COUNT(*) FILTER (WHERE c.source = 'cached_ai')::text AS cached_source,
       ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (c.generated_at - b.committed_at)) * 1000))::text AS p50_lag_ms,
       ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (c.generated_at - b.committed_at)) * 1000))::text AS p95_lag_ms,
       ROUND(MAX(EXTRACT(EPOCH FROM (c.generated_at - b.committed_at)) * 1000))::text AS max_lag_ms
     FROM ball_commentary c
     JOIN balls b ON b.match_id = c.match_id AND b.seq = c.seq`,
  );

  const afterDrainQueueRes = await pool.query<{ pending: string; dead: string }>(
    `SELECT COUNT(*) FILTER (WHERE state IN ('pending', 'leased'))::text AS pending,
            COUNT(*) FILTER (WHERE state = 'dead')::text AS dead
     FROM ai_jobs`,
  );

  const sampleLinesRes = await pool.query<{
    seq: number;
    source: string;
    model: string | null;
    text: string;
  }>(
    `SELECT seq, source, model, text FROM ball_commentary ORDER BY seq ASC LIMIT 12`,
  );

  console.log(
    JSON.stringify(
      {
        cardinalityReport,
        liveSustainedAudit: {
          elapsedMs,
          committedBalls: committedCount,
          broadcastedCommentary: broadcastedCount,
          queueAtSimulatorStop: atStopQueueRes.rows[0],
          queueAfterDrain: afterDrainQueueRes.rows[0],
          commentaryStats: lagRes.rows[0],
          workerMetrics: worker.metrics,
          sampleLines: sampleLinesRes.rows,
        },
      },
      null,
      2,
    ),
  );

  await pool.end();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
