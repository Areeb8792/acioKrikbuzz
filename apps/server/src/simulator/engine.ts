import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  formatOvers,
  scorePredictionBucket,
  type BallEvent,
  type InningsEndEvent,
  type LeaderboardEntry,
  type LeaderboardEvent,
  type MatchResetEvent,
  type PredictionBucket,
  type SimulateOutcome,
} from '@krikbuzz/contracts';
import {
  applyDelivery,
  createSeededOutcomePicker,
  type DeliveryOutcome,
  type MatchReducerState,
} from '../cricket/reducer.js';
import { withTransaction } from '../db/pool.js';

export interface CommittedTickResult {
  ballEvent: BallEvent;
  inningsEnded: InningsEndEvent | null;
  matchReset: MatchResetEvent | null;
  leaderboardEvent: LeaderboardEvent | null;
  aiJobEnqueued: boolean;
}

export interface SimulatorStatus {
  running: boolean;
  intervalMs: number;
  lastTickAt: string | null;
  maxGapMs: number;
  lastError: string | null;
}

export function outcomeFromSimulateInput(outcome?: SimulateOutcome): DeliveryOutcome | undefined {
  if (!outcome) return undefined;
  switch (outcome) {
    case 'dot':
      return { kind: 'run', batRuns: 0 };
    case '1':
      return { kind: 'run', batRuns: 1 };
    case '2':
      return { kind: 'run', batRuns: 2 };
    case '3':
      return { kind: 'run', batRuns: 3 };
    case '4':
      return { kind: 'run', batRuns: 4 };
    case '6':
      return { kind: 'run', batRuns: 6 };
    case 'wide':
      return { kind: 'wide' };
    case 'noball':
      return { kind: 'noball', batRuns: 0 };
    case 'wicket':
      return { kind: 'wicket', wicketKind: 'caught' };
  }
}

export async function queryLeaderboardEntries(
  client: Pool | PoolClient,
  matchId: string,
): Promise<LeaderboardEntry[]> {
  const res = await client.query<{
    user_id: string;
    name: string;
    points: string;
    exact_hits: string;
    adjacent_hits: string;
    settled_count: string;
    first_pick_at: Date;
  }>(
    `SELECT
       u.id AS user_id,
       u.name,
       COALESCE(SUM(p.points), 0)::text AS points,
       COUNT(*) FILTER (WHERE p.points = 10)::text AS exact_hits,
       COUNT(*) FILTER (WHERE p.points = 3)::text AS adjacent_hits,
       COUNT(*) FILTER (WHERE p.status = 'settled')::text AS settled_count,
       MIN(p.created_at) AS first_pick_at
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1 AND p.status = 'settled'
     GROUP BY u.id, u.name
     ORDER BY COALESCE(SUM(p.points), 0) DESC,
              COUNT(*) FILTER (WHERE p.points = 10) DESC,
              MIN(p.created_at) ASC,
              u.id ASC`,
    [matchId],
  );

  return res.rows.map((r, idx) => ({
    rank: idx + 1,
    userId: r.user_id,
    name: r.name,
    points: Number(r.points),
    exactHits: Number(r.exact_hits),
    adjacentHits: Number(r.adjacent_hits),
    settledCount: Number(r.settled_count),
  }));
}

export async function commitSingleDelivery(
  pool: Pool,
  matchId: string,
  outcome: DeliveryOutcome,
  options: { intervalMs?: number; enqueueAiCommentary?: boolean } = {},
): Promise<CommittedTickResult> {
  const intervalMs = options.intervalMs ?? 2000;
  const enqueueAi = options.enqueueAiCommentary ?? true;

  return withTransaction(pool, async (client) => {
    const matchRes = await client.query<{
      id: string;
      last_seq: number;
      leaderboard_version: number;
      scoreboard_json: MatchReducerState;
    }>(
      'SELECT id, last_seq, leaderboard_version, scoreboard_json FROM matches WHERE id = $1 FOR UPDATE',
      [matchId],
    );

    const matchRow = matchRes.rows[0];
    if (!matchRow) {
      throw new Error(`Match not found: ${matchId}`);
    }

    const nextSeq = matchRow.last_seq + 1;
    if (!Number.isSafeInteger(nextSeq) || nextSeq <= 0) {
      throw new Error(`Invalid next sequence value: ${nextSeq}`);
    }

    const currentState = matchRow.scoreboard_json;
    const step = applyDelivery(currentState, outcome, nextSeq, matchId);
    const ev = step.ballEvent;

    // 1–3. Single atomic CTE for overs + balls + innings (+ optional ai_jobs) to minimize DB round-trips
    const prevScoreRuns = ev.score.runs - ev.runs;
    const prevScoreWickets = ev.score.wickets - (ev.wicket ? 1 : 0);
    const prevLegalBalls = ev.score.legalBalls - (ev.legal ? 1 : 0);
    const nextInn = step.nextState.inningsState;
    const aiJobId = enqueueAi ? crypto.randomUUID() : null;
    const aiJobPayload = enqueueAi
      ? JSON.stringify({
          seq: ev.seq,
          cycle: ev.cycle,
          innings: ev.innings,
          over: ev.over,
          ball: ev.ball,
          overs: formatOvers(ev.score.legalBalls),
          legal: ev.legal,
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
        })
      : null;

    const cteRes = await client.query<{ committed_at: Date }>(
      `WITH ov AS (
        INSERT INTO overs (
          match_id, cycle, innings_no, over_no, started_at, legal_count, total_runs, wickets, settled_at
        ) VALUES (
          $1, $2, $3, $4, now(), $5, $6, $7, $8
        )
        ON CONFLICT (match_id, cycle, innings_no, over_no) DO UPDATE SET
          started_at = COALESCE(overs.started_at, now()),
          legal_count = overs.legal_count + EXCLUDED.legal_count,
          total_runs = overs.total_runs + EXCLUDED.total_runs,
          wickets = overs.wickets + EXCLUDED.wickets,
          settled_at = COALESCE(overs.settled_at, EXCLUDED.settled_at)
      ),
      bl AS (
        INSERT INTO balls (
          match_id, seq, cycle, innings_no, over_no, attempt_no, legal_ball_in_over,
          legal, batter, non_striker, bowler, runs, bat_runs, extras, extras_type,
          wicket, wicket_kind, dismissed_batter, is_free_hit,
          score_runs_before, score_wickets_before, score_legal_balls_before,
          score_runs_after, score_wickets_after, score_legal_balls_after,
          provisional_commentary
        ) VALUES (
          $1, $9, $2, $3, $4, $10, $11,
          $12, $13, $14, $15, $6, $16, $17, $18,
          $19, $20, $21, $22,
          $23, $24, $25,
          $26, $27, $28,
          $29
        )
        RETURNING committed_at
      ),
      inn AS (
        INSERT INTO innings (
          match_id, cycle, innings_no, batting_team, batting_code, bowling_team, bowling_code,
          target, runs, wickets, legal_balls, extras_wide, extras_noball,
          striker, non_striker, bowler, is_free_hit, completed, result_text
        ) VALUES ($1, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40, $41, $42, $43, $44, $45, false, NULL)
        ON CONFLICT (match_id, cycle, innings_no) DO UPDATE SET
          target = EXCLUDED.target,
          runs = EXCLUDED.runs,
          wickets = EXCLUDED.wickets,
          legal_balls = EXCLUDED.legal_balls,
          extras_wide = EXCLUDED.extras_wide,
          extras_noball = EXCLUDED.extras_noball,
          striker = EXCLUDED.striker,
          non_striker = EXCLUDED.non_striker,
          bowler = EXCLUDED.bowler,
          is_free_hit = EXCLUDED.is_free_hit,
          updated_at = now()
      ),
      job AS (
        INSERT INTO ai_jobs (id, match_id, seq, task, state, payload_json)
        SELECT $46::uuid, $1, $9, 'commentary', 'pending', $47::jsonb
        WHERE $46::uuid IS NOT NULL
        ON CONFLICT (match_id, seq, task) DO NOTHING
      )
      SELECT committed_at FROM bl`,
      [
        matchId, // $1
        ev.cycle, // $2
        ev.innings, // $3
        ev.over, // $4
        ev.legal ? 1 : 0, // $5
        ev.runs, // $6
        ev.wicket ? 1 : 0, // $7
        step.settledOver ? new Date().toISOString() : null, // $8
        nextSeq, // $9
        currentState.inningsState.currentOverAttempts + 1, // $10
        ev.ball, // $11
        ev.legal, // $12
        ev.batter, // $13
        ev.nonStriker ?? '', // $14
        ev.bowler, // $15
        ev.batRuns ?? 0, // $16
        ev.extras, // $17
        ev.extrasType ?? 'none', // $18
        ev.wicket, // $19
        ev.wicketKind ?? null, // $20
        ev.dismissedBatter ?? null, // $21
        ev.isFreeHit ?? false, // $22
        prevScoreRuns, // $23
        prevScoreWickets, // $24
        prevLegalBalls, // $25
        ev.score.runs, // $26
        ev.score.wickets, // $27
        ev.score.legalBalls, // $28
        ev.provisionalCommentary ?? '', // $29
        step.nextState.cycle, // $30
        step.nextState.innings, // $31
        nextInn.battingTeam, // $32
        nextInn.battingCode, // $33
        nextInn.bowlingTeam, // $34
        nextInn.bowlingCode, // $35
        nextInn.target, // $36
        nextInn.runs, // $37
        nextInn.wickets, // $38
        nextInn.legalBalls, // $39
        nextInn.extrasWide, // $40
        nextInn.extrasNoball, // $41
        nextInn.batters[nextInn.strikerIndex]?.name ?? null, // $42
        nextInn.batters[nextInn.nonStrikerIndex]?.name ?? null, // $43
        nextInn.bowlers[nextInn.bowlerIndex]?.name ?? null, // $44
        nextInn.isFreeHit, // $45
        aiJobId, // $46
        aiJobPayload, // $47
      ],
    );

    const committedAt = cteRes.rows[0]?.committed_at.toISOString() ?? new Date().toISOString();
    ev.committedAt = committedAt;
    const aiJobEnqueued = enqueueAi;

    if (step.inningsEnded) {
      await client.query(
        `UPDATE innings SET
          runs = $4, wickets = $5, legal_balls = $6,
          completed = true, result_text = $7, updated_at = now()
         WHERE match_id = $1 AND cycle = $2 AND innings_no = $3`,
        [
          matchId,
          step.inningsEnded.cycle,
          step.inningsEnded.innings,
          step.inningsEnded.runs,
          step.inningsEnded.wickets,
          step.inningsEnded.legalBalls,
          step.inningsEnded.resultText,
        ],
      );
      await client.query(
        `UPDATE predictions
         SET status = 'void', settled_at = now()
         WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no > $4 AND status = 'pending'`,
        [matchId, step.inningsEnded.cycle, step.inningsEnded.innings, ev.over],
      );
    }

    // 4. Settle predictions if over completed (guarded once-only update)
    let newLeaderboardVersion = matchRow.leaderboard_version;
    let leaderboardEvent: LeaderboardEvent | null = null;

    if (step.settledOver) {
      const pendingRes = await client.query<{ id: string; bucket: PredictionBucket }>(
        `SELECT id, bucket FROM predictions
         WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no = $4 AND status = 'pending'
         FOR UPDATE`,
        [
          matchId,
          step.settledOver.cycle,
          step.settledOver.innings,
          step.settledOver.overNo,
        ],
      );

      if (pendingRes.rows.length > 0) {
        for (const row of pendingRes.rows) {
          const scored = scorePredictionBucket(row.bucket, step.settledOver.totalRuns);
          await client.query(
            `UPDATE predictions
             SET points = $2, actual_runs = $3, actual_bucket = $4, status = 'settled', settled_at = now()
             WHERE id = $1 AND status = 'pending'`,
            [row.id, scored.points, step.settledOver.totalRuns, scored.actualBucket],
          );
        }
        newLeaderboardVersion += 1;
        const entries = await queryLeaderboardEntries(client, matchId);
        leaderboardEvent = {
          type: 'leaderboard',
          matchId,
          version: newLeaderboardVersion,
          entries,
        };
      }
    }

    // 5. Update authoritative match header
    await client.query(
      `UPDATE matches SET
        status = $2,
        current_cycle = $3,
        current_innings = $4,
        last_seq = $5,
        next_due_at = now() + ($6::integer * interval '1 millisecond'),
        version = version + 1,
        leaderboard_version = $7,
        last_result = $8,
        scoreboard_json = $9,
        updated_at = now()
       WHERE id = $1`,
      [
        matchId,
        step.nextState.status,
        step.nextState.cycle,
        step.nextState.innings,
        nextSeq,
        intervalMs,
        newLeaderboardVersion,
        step.nextState.lastResult,
        JSON.stringify(step.nextState),
      ],
    );

    const inningsEndedEvent: InningsEndEvent | null = step.inningsEnded
      ? {
          type: 'innings_end',
          matchId,
          cycle: step.inningsEnded.cycle,
          innings: step.inningsEnded.innings,
          runs: step.inningsEnded.runs,
          wickets: step.inningsEnded.wickets,
          legalBalls: step.inningsEnded.legalBalls,
          target: step.inningsEnded.target,
          resultText: step.inningsEnded.resultText,
        }
      : null;

    const matchResetEvent: MatchResetEvent | null = step.matchReset
      ? {
          type: 'match_reset',
          matchId,
          previousCycle: step.matchReset.previousCycle,
          newCycle: step.matchReset.newCycle,
          previousResult: step.matchReset.previousResult,
          lastSeq: nextSeq,
        }
      : null;

    return {
      ballEvent: ev,
      inningsEnded: inningsEndedEvent,
      matchReset: matchResetEvent,
      leaderboardEvent,
      aiJobEnqueued,
    };
  });
}

export class DemoSimulator {
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private inFlight = false;
  private lastTickMonotonicMs: number | null = null;
  private readonly picker: () => DeliveryOutcome;

  public status: SimulatorStatus;

  constructor(
    private readonly pool: Pool,
    private readonly matchId: string,
    private readonly intervalMs: number,
    private readonly enqueueAiCommentary: boolean,
    private readonly onCommitted: (result: CommittedTickResult) => void,
    seed = 20261226,
  ) {
    this.picker = createSeededOutcomePicker(seed);
    this.status = {
      running: false,
      intervalMs,
      lastTickAt: null,
      maxGapMs: 0,
      lastError: null,
    };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.status.running = true;
    this.scheduleNext(150);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.status.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // Wait briefly if a commit is currently in-flight for graceful shutdown
    const startWait = Date.now();
    while (this.inFlight && Date.now() - startWait < 5000) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
  }

  async stepOnce(explicitOutcome?: DeliveryOutcome): Promise<CommittedTickResult> {
    const outcome = explicitOutcome ?? this.picker();
    const res = await commitSingleDelivery(this.pool, this.matchId, outcome, {
      intervalMs: this.intervalMs,
      enqueueAiCommentary: this.enqueueAiCommentary,
    });
    res.ballEvent.emittedAt = new Date().toISOString();

    const nowMono = performance.now();
    if (this.lastTickMonotonicMs !== null) {
      const gap = Math.round(nowMono - this.lastTickMonotonicMs);
      if (gap > this.status.maxGapMs) this.status.maxGapMs = gap;
      if (gap > 3000) {
        console.warn(`[simulator] delivery gap exceeded 3000ms: ${gap}ms`);
      }
    }
    this.lastTickMonotonicMs = nowMono;
    this.status.lastTickAt = new Date().toISOString();
    this.status.lastError = null;

    this.onCommitted(res);
    return res;
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.inFlight) return;
    this.inFlight = true;
    const tickStart = performance.now();
    try {
      await this.stepOnce();
    } catch (err) {
      this.status.lastError = err instanceof Error ? err.message : String(err);
      console.error('[simulator] tick failed:', this.status.lastError);
    } finally {
      this.inFlight = false;
      const elapsed = performance.now() - tickStart;
      const nextDelay = Math.max(250, this.intervalMs - elapsed);
      this.scheduleNext(nextDelay);
    }
  }
}
