import type { Pool } from 'pg';
import { formatOvers, type InningsSummaryEvent } from '@krikbuzz/contracts';
import type { MatchReducerState } from '../cricket/reducer.js';

export async function generateGroundedInningsSummary(
  pool: Pool,
  matchId: string,
  cycle: number,
  inningsNo: 1 | 2,
): Promise<InningsSummaryEvent | null> {
  const existing = await pool.query<{
    highlights_json: InningsSummaryEvent['highlights'];
    model: string | null;
  }>(
    `SELECT highlights_json, model FROM innings_summaries
     WHERE match_id = $1 AND cycle = $2 AND innings_no = $3`,
    [matchId, cycle, inningsNo],
  );
  if (existing.rows[0]) {
    return {
      type: 'innings_summary',
      matchId,
      cycle,
      innings: inningsNo,
      highlights: existing.rows[0].highlights_json,
      model: existing.rows[0].model ?? undefined,
    };
  }

  const [topBatRes, topBowlRes, bestOverRes, innRes] = await Promise.all([
    pool.query<{ batter: string; runs: string; balls: string; seq: number }>(
      `SELECT batter,
              COALESCE(SUM(bat_runs), 0)::text AS runs,
              COUNT(*) FILTER (WHERE extras_type <> 'wide')::text AS balls,
              MAX(seq) AS seq
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings_no = $3
       GROUP BY batter
       ORDER BY COALESCE(SUM(bat_runs), 0) DESC, COUNT(*) FILTER (WHERE extras_type <> 'wide') ASC
       LIMIT 1`,
      [matchId, cycle, inningsNo],
    ),
    pool.query<{ bowler: string; wkts: string; runs: string; seq: number }>(
      `SELECT bowler,
              COUNT(*) FILTER (WHERE wicket)::text AS wkts,
              COALESCE(SUM(runs), 0)::text AS runs,
              MAX(seq) AS seq
       FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings_no = $3
       GROUP BY bowler
       ORDER BY COUNT(*) FILTER (WHERE wicket) DESC, COALESCE(SUM(runs), 0) ASC
       LIMIT 1`,
      [matchId, cycle, inningsNo],
    ),
    pool.query<{ over_no: number; total_runs: number; wickets: number }>(
      `SELECT over_no, total_runs, wickets
       FROM overs
       WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND settled_at IS NOT NULL
       ORDER BY total_runs DESC, over_no ASC
       LIMIT 1`,
      [matchId, cycle, inningsNo],
    ),
    pool.query<{
      batting_code: string;
      runs: number;
      wickets: number;
      legal_balls: number;
      scoreboard_json?: MatchReducerState;
    }>(
      `SELECT batting_code, runs, wickets, legal_balls
       FROM innings
       WHERE match_id = $1 AND cycle = $2 AND innings_no = $3`,
      [matchId, cycle, inningsNo],
    ),
  ]);

  const inn = innRes.rows[0];
  if (!inn) return null;

  const highlights: InningsSummaryEvent['highlights'] = [];
  const bat = topBatRes.rows[0];
  if (bat) {
    highlights.push({
      text: `${bat.batter} top-scored for ${inn.batting_code} with ${bat.runs} runs (${bat.balls} balls) as the innings closed on ${inn.runs}/${inn.wickets} (${formatOvers(Number(inn.legal_balls))} overs).`,
      ballSeq: Number(bat.seq),
    });
  } else {
    highlights.push({
      text: `${inn.batting_code} closed Innings ${inningsNo} on ${inn.runs}/${inn.wickets} in ${formatOvers(Number(inn.legal_balls))} overs.`,
    });
  }

  const bowl = topBowlRes.rows[0];
  if (bowl) {
    highlights.push({
      text: `${bowl.bowler} led the bowling return with ${bowl.wkts} wicket${Number(bowl.wkts) === 1 ? '' : 's'} for ${bowl.runs} runs.`,
      ballSeq: Number(bowl.seq),
    });
  } else {
    highlights.push({
      text: `Total wickets fallen in Innings ${inningsNo}: ${inn.wickets}.`,
    });
  }

  const bestOv = bestOverRes.rows[0];
  if (bestOv) {
    highlights.push({
      text: `Highest-scoring over was Over ${bestOv.over_no} with ${bestOv.total_runs} runs (${bestOv.wickets} wicket${bestOv.wickets === 1 ? '' : 's'}).`,
      over: Number(bestOv.over_no),
    });
  } else {
    highlights.push({
      text: `Innings ${inningsNo} concluded before a full over settled.`,
    });
  }

  const threeHighlights = highlights.slice(0, 3);
  await pool.query(
    `INSERT INTO innings_summaries (match_id, cycle, innings_no, highlights_json, model)
     VALUES ($1, $2, $3, $4, 'grounded-summary-v1')
     ON CONFLICT (match_id, cycle, innings_no) DO NOTHING`,
    [matchId, cycle, inningsNo, JSON.stringify(threeHighlights)],
  );

  return {
    type: 'innings_summary',
    matchId,
    cycle,
    innings: inningsNo,
    highlights: threeHighlights,
    model: 'grounded-summary-v1',
  };
}
