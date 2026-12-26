import crypto from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import {
  CreatePredictionRequestSchema,
  type PredictionBucket,
} from '@krikbuzz/contracts';
import type { createAuthMiddleware } from '../auth/middleware.js';
import type { AuthenticatedRequest } from '../auth/middleware.js';
import type { MatchReducerState } from '../cricket/reducer.js';
import { withTransaction } from '../db/pool.js';
import { queryLeaderboardEntries } from '../simulator/engine.js';

export interface PredictionRecord {
  id: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  actualRuns: number | null;
  actualBucket: PredictionBucket | null;
  status: 'pending' | 'settled' | 'void';
  createdAt: string;
  settledAt: string | null;
}

export function createPredictionRouter(
  pool: Pool,
  auth: ReturnType<typeof createAuthMiddleware>,
): Router {
  const router = Router();

  router.get('/:id/leaderboard', async (req, res) => {
    const matchId = req.params.id;
    if (!matchId) {
      res.status(400).json({ error: 'Missing match id' });
      return;
    }

    const matchRes = await pool.query<{ leaderboard_version: number }>(
      'SELECT leaderboard_version FROM matches WHERE id = $1',
      [matchId],
    );
    const row = matchRes.rows[0];
    if (!row) {
      res.status(404).json({ error: `Match ${matchId} not found` });
      return;
    }

    const entries = await queryLeaderboardEntries(pool, matchId);
    res.status(200).json({
      matchId,
      version: Number(row.leaderboard_version),
      scope: 'Cumulative Demo Leaderboard (All Cycles)',
      entries,
    });
  });

  router.get('/:id/predictions/me', auth.requireAuth, async (req: AuthenticatedRequest, res) => {
    const matchId = String(req.params.id ?? '');
    const user = req.user!;

    const matchExists = await pool.query('SELECT 1 FROM matches WHERE id = $1', [matchId]);
    if (matchExists.rowCount === 0) {
      res.status(404).json({ error: `Match ${matchId} not found` });
      return;
    }

    const rows = await pool.query<{
      id: string;
      cycle: number;
      innings_no: number;
      over_no: number;
      bucket: PredictionBucket;
      points: number | null;
      actual_runs: number | null;
      actual_bucket: PredictionBucket | null;
      status: 'pending' | 'settled' | 'void';
      created_at: Date;
      settled_at: Date | null;
    }>(
      `SELECT id, cycle, innings_no, over_no, bucket, points, actual_runs, actual_bucket, status, created_at, settled_at
       FROM predictions
       WHERE match_id = $1 AND user_id = $2
       ORDER BY created_at DESC
       LIMIT 50`,
      [matchId, user.id],
    );

    const predictions: PredictionRecord[] = rows.rows.map((r) => ({
      id: r.id,
      cycle: Number(r.cycle),
      innings: Number(r.innings_no),
      over: Number(r.over_no),
      bucket: r.bucket,
      points: r.points === null ? null : Number(r.points),
      actualRuns: r.actual_runs === null ? null : Number(r.actual_runs),
      actualBucket: r.actual_bucket,
      status: r.status,
      createdAt: r.created_at.toISOString(),
      settledAt: r.settled_at ? r.settled_at.toISOString() : null,
    }));

    res.status(200).json({ predictions });
  });

  router.post('/:id/predictions', auth.requireAuth, async (req: AuthenticatedRequest, res) => {
    const matchId = String(req.params.id ?? '');
    const user = req.user!;

    const parsed = CreatePredictionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid prediction payload', details: parsed.error.flatten() });
      return;
    }

    const { innings, over, bucket, cycle: clientCycle } = parsed.data;

    try {
      const created = await withTransaction(pool, async (client) => {
        // Acquire the same match row lock as commitSingleDelivery
        const matchRes = await client.query<{
          id: string;
          current_cycle: number;
          current_innings: number;
          scoreboard_json: MatchReducerState;
        }>(
          'SELECT id, current_cycle, current_innings, scoreboard_json FROM matches WHERE id = $1 FOR UPDATE',
          [matchId],
        );

        const matchRow = matchRes.rows[0];
        if (!matchRow) {
          return { kind: 'not_found' as const };
        }

        const state = matchRow.scoreboard_json;
        const currentCycle = Number(matchRow.current_cycle);
        const currentInnings = Number(matchRow.current_innings);
        const inn = state.inningsState;
        const currentOver = Math.min(20, Math.floor(inn.legalBalls / 6) + 1);

        // Determine authoritative target cycle server-side
        let targetCycle = currentCycle;
        if (innings < currentInnings) {
          // Only valid if we are in over 20 of innings 2 predicting over 1 of next cycle
          if (currentInnings === 2 && currentOver === 20 && innings === 1 && over === 1) {
            targetCycle = currentCycle + 1;
          } else {
            return { kind: 'conflict' as const, error: `Innings ${innings} is already closed for cycle ${currentCycle}` };
          }
        }

        if (clientCycle !== undefined && clientCycle !== targetCycle) {
          return {
            kind: 'conflict' as const,
            error: `Stale cycle ${clientCycle}; match is currently targeting cycle ${targetCycle}`,
          };
        }

        // Check if target over has already started or passed
        if (targetCycle === currentCycle && innings === currentInnings) {
          if (over < currentOver) {
            return { kind: 'conflict' as const, error: `Over ${over} has already completed` };
          }
          if (over === currentOver && inn.currentOverAttempts > 0) {
            return { kind: 'conflict' as const, error: `Over ${over} locked on first delivery` };
          }
        }

        const overRes = await client.query<{ started_at: Date | null }>(
          `SELECT started_at FROM overs
           WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no = $4`,
          [matchId, targetCycle, innings, over],
        );
        if (overRes.rows[0]?.started_at) {
          return { kind: 'conflict' as const, error: `Over ${over} locked on first delivery` };
        }

        const id = crypto.randomUUID();
        const insertRes = await client.query<{
          id: string;
          cycle: number;
          innings_no: number;
          over_no: number;
          bucket: PredictionBucket;
          status: 'pending';
          created_at: Date;
        }>(
          `INSERT INTO predictions (id, user_id, match_id, cycle, innings_no, over_no, bucket, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
           RETURNING id, cycle, innings_no, over_no, bucket, status, created_at`,
          [id, user.id, matchId, targetCycle, innings, over, bucket],
        );

        const row = insertRes.rows[0]!;
        return {
          kind: 'created' as const,
          prediction: {
            id: row.id,
            cycle: Number(row.cycle),
            innings: Number(row.innings_no),
            over: Number(row.over_no),
            bucket: row.bucket,
            points: null,
            actualRuns: null,
            actualBucket: null,
            status: row.status,
            createdAt: row.created_at.toISOString(),
            settledAt: null,
          } satisfies PredictionRecord,
        };
      });

      if (created.kind === 'not_found') {
        res.status(404).json({ error: `Match ${matchId} not found` });
        return;
      }
      if (created.kind === 'conflict') {
        res.status(409).json({ error: created.error });
        return;
      }

      res.status(201).json({ prediction: created.prediction });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr.code === '23505') {
        res.status(409).json({ error: 'Duplicate prediction: you already predicted this over' });
        return;
      }
      throw err;
    }
  });

  return router;
}
