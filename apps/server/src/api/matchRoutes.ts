import { Router } from 'express';
import type { Pool } from 'pg';
import {
  formatOvers,
  parseNonNegativeSeq,
  SimulateRequestSchema,
  type BallEvent,
  type MatchSummary,
} from '@krikbuzz/contracts';
import { computeNextPredictionWindow, type MatchReducerState } from '../cricket/reducer.js';
import { buildSummaryFromState } from '../db/seed.js';
import { outcomeFromSimulateInput, type DemoSimulator } from '../simulator/engine.js';
import type { createAuthMiddleware } from '../auth/middleware.js';

interface BallRow {
  match_id: string;
  seq: number;
  cycle: number;
  innings_no: number;
  over_no: number;
  legal_ball_in_over: number;
  legal: boolean;
  batter: string;
  non_striker: string;
  bowler: string;
  runs: number;
  bat_runs: number;
  extras: number;
  extras_type: 'none' | 'wide' | 'noball';
  wicket: boolean;
  wicket_kind: 'bowled' | 'caught' | null;
  dismissed_batter: string | null;
  is_free_hit: boolean;
  score_runs_after: number;
  score_wickets_after: number;
  score_legal_balls_after: number;
  provisional_commentary: string;
  committed_at: Date;
  ai_commentary: string | null;
  ai_source: 'ai' | 'cached_ai' | 'provisional' | null;
}

export function mapBallRowToEvent(row: BallRow): BallEvent {
  return {
    type: 'ball',
    matchId: row.match_id,
    seq: Number(row.seq),
    cycle: Number(row.cycle),
    innings: Number(row.innings_no),
    over: Number(row.over_no),
    ball: Number(row.legal_ball_in_over),
    legal: row.legal,
    batter: row.batter,
    nonStriker: row.non_striker,
    bowler: row.bowler,
    runs: Number(row.runs),
    batRuns: Number(row.bat_runs),
    extras: Number(row.extras),
    extrasType: row.extras_type,
    wicket: row.wicket,
    wicketKind: row.wicket_kind,
    dismissedBatter: row.dismissed_batter,
    isFreeHit: row.is_free_hit,
    score: {
      runs: Number(row.score_runs_after),
      wickets: Number(row.score_wickets_after),
      legalBalls: Number(row.score_legal_balls_after),
      overs: formatOvers(Number(row.score_legal_balls_after)),
    },
    provisionalCommentary: row.provisional_commentary,
    commentary: row.ai_commentary,
    commentarySource: row.ai_source,
    committedAt: row.committed_at.toISOString(),
  };
}

export async function queryBallsSince(
  pool: Pool,
  matchId: string,
  sinceSeq: number,
  limit?: number,
): Promise<BallEvent[]> {
  const params: unknown[] = [matchId, sinceSeq];
  const limitClause = limit ? `LIMIT ${Number(limit)}` : '';
  const res = await pool.query<BallRow>(
    `SELECT b.*,
            bc.text AS ai_commentary,
            bc.source AS ai_source
     FROM balls b
     LEFT JOIN ball_commentary bc ON bc.match_id = b.match_id AND bc.seq = b.seq
     WHERE b.match_id = $1 AND b.seq > $2
     ORDER BY b.seq ASC
     ${limitClause}`,
    params,
  );
  return res.rows.map(mapBallRowToEvent);
}

export function createMatchRouter(
  pool: Pool,
  auth: ReturnType<typeof createAuthMiddleware>,
  getSimulator: () => DemoSimulator | null,
): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    const matchesRes = await pool.query<{
      id: string;
      title: string;
      last_seq: number;
      scoreboard_json: MatchReducerState;
    }>('SELECT id, title, last_seq, scoreboard_json FROM matches ORDER BY id ASC');

    const matches: MatchSummary[] = matchesRes.rows.map((row) => ({
      ...buildSummaryFromState(row.id, row.title, Number(row.last_seq), row.scoreboard_json),
      nextPrediction: computeNextPredictionWindow(row.scoreboard_json),
    }));

    res.status(200).json({ matches });
  });

  router.get('/:id/snapshot', async (req, res) => {
    const matchId = req.params.id;
    const matchRes = await pool.query<{
      id: string;
      title: string;
      last_seq: number;
      leaderboard_version: number;
      scoreboard_json: MatchReducerState;
    }>('SELECT id, title, last_seq, leaderboard_version, scoreboard_json FROM matches WHERE id = $1', [
      matchId,
    ]);

    const row = matchRes.rows[0];
    if (!row) {
      res.status(404).json({ error: `Match ${matchId} not found` });
      return;
    }

    const lastSeq = Number(row.last_seq);
    const recentRes = await pool.query<BallRow>(
      `SELECT b.*, bc.text AS ai_commentary, bc.source AS ai_source
       FROM balls b
       LEFT JOIN ball_commentary bc ON bc.match_id = b.match_id AND bc.seq = b.seq
       WHERE b.match_id = $1 AND b.seq <= $2 AND b.cycle = $3
       ORDER BY b.seq DESC
       LIMIT 60`,
      [matchId, lastSeq, row.scoreboard_json.cycle],
    );

    const recentBalls = recentRes.rows.map(mapBallRowToEvent).reverse();
    const summary: MatchSummary = {
      ...buildSummaryFromState(row.id, row.title, lastSeq, row.scoreboard_json),
      nextPrediction: computeNextPredictionWindow(row.scoreboard_json),
    };

    res.status(200).json({
      match: summary,
      scoreboard: row.scoreboard_json,
      recentBalls,
      leaderboardVersion: Number(row.leaderboard_version),
      asOfSeq: lastSeq,
    });
  });

  router.get('/:id/balls', async (req, res) => {
    const matchId = String(req.params.id ?? '');
    const since = parseNonNegativeSeq(req.query.since);
    if (since === null) {
      res.status(400).json({ error: 'Query parameter "since" must be a non-negative safe integer' });
      return;
    }

    const rawLimit = req.query.limit;
    let limit: number | null = null;
    if (rawLimit !== undefined) {
      const n = Number(rawLimit);
      if (!Number.isInteger(n) || n < 1 || n > 5000) {
        res.status(400).json({ error: 'Query parameter "limit" must be an integer between 1 and 5000' });
        return;
      }
      limit = n;
    }

    const matchExists = await pool.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
    if (matchExists.rowCount === 0) {
      res.status(404).json({ error: `Match ${matchId} not found` });
      return;
    }

    // Optional bounded cursor pagination for internal/large-history consumers
    if (limit !== null) {
      const rows = await queryBallsSince(pool, matchId, since, limit + 1);
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const nextSince = page.length > 0 ? page[page.length - 1]!.seq : since;
      res.status(200).json({ balls: page, hasMore, nextSince });
      return;
    }

    // Default organizer-compatible contract {"balls":[...]} streamed in 1,000-row keyset chunks
    // so multi-million-row histories stay constant-memory (< 10 MiB heap).
    const CHUNK_SIZE = 1000;
    let cursor = since;
    let first = true;
    let clientClosed = false;
    req.on('close', () => {
      clientClosed = true;
    });

    res.status(200);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.write('{"balls":[');

    try {
      while (!clientClosed) {
        const chunk = await queryBallsSince(pool, matchId, cursor, CHUNK_SIZE);
        if (chunk.length === 0) break;
        for (const ball of chunk) {
          const piece = (first ? '' : ',') + JSON.stringify(ball);
          first = false;
          if (!res.write(piece)) {
            await new Promise<void>((resolve) => res.once('drain', resolve));
          }
        }
        cursor = chunk[chunk.length - 1]!.seq;
        if (chunk.length < CHUNK_SIZE) break;
      }
      if (!clientClosed) {
        res.end(']}');
      }
    } catch {
      if (!res.writableEnded) {
        res.end(']}');
      }
    }
  });

  router.get('/:id/balls/:seq', async (req, res) => {
    const matchId = String(req.params.id ?? '');
    const seq = parseNonNegativeSeq(req.params.seq);
    if (seq === null || seq <= 0) {
      res.status(400).json({ error: 'Delivery seq must be a positive integer' });
      return;
    }

    const resRows = await pool.query<BallRow>(
      `SELECT b.*, bc.text AS ai_commentary, bc.source AS ai_source
       FROM balls b
       LEFT JOIN ball_commentary bc ON bc.match_id = b.match_id AND bc.seq = b.seq
       WHERE b.match_id = $1 AND b.seq = $2`,
      [matchId, seq],
    );
    const row = resRows.rows[0];
    if (!row) {
      res.status(404).json({ error: `Delivery seq ${seq} not found for match ${matchId}` });
      return;
    }

    res.status(200).json({ ball: mapBallRowToEvent(row) });
  });

  router.get('/:id/summaries', async (req, res) => {
    const matchId = String(req.params.id ?? '');
    const rows = await pool.query<{
      cycle: number;
      innings_no: number;
      highlights_json: unknown;
      model: string | null;
      generated_at: Date;
    }>(
      `SELECT cycle, innings_no, highlights_json, model, generated_at
       FROM innings_summaries
       WHERE match_id = $1
       ORDER BY cycle DESC, innings_no DESC
       LIMIT 4`,
      [matchId],
    );
    res.status(200).json({
      summaries: rows.rows.map((r) => ({
        cycle: Number(r.cycle),
        innings: Number(r.innings_no),
        highlights: r.highlights_json,
        model: r.model,
        generatedAt: r.generated_at.toISOString(),
      })),
    });
  });

  router.post('/:id/simulate', auth.requireAdmin, async (req, res) => {
    const matchId = req.params.id;
    if (!matchId) {
      res.status(400).json({ error: 'Missing match id' });
      return;
    }
    const parsed = SimulateRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid simulate request', details: parsed.error.flatten() });
      return;
    }

    const matchExists = await pool.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
    if (matchExists.rowCount === 0) {
      res.status(404).json({ error: `Match ${matchId} not found` });
      return;
    }

    const sim = getSimulator();
    if (!sim) {
      res.status(503).json({ error: 'Simulator is not initialized' });
      return;
    }

    const explicitOutcome = outcomeFromSimulateInput(parsed.data.outcome);
    const result = await sim.stepOnce(explicitOutcome);
    res.status(200).json({
      ball: result.ballEvent,
      inningsEnded: result.inningsEnded,
      matchReset: result.matchReset,
    });
  });

  return router;
}
