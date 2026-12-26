import type { Pool } from 'pg';
import { formatOvers, type InningsSummaryEvent } from '@krikbuzz/contracts';
import type { InningsSummaryFacts, LlmProvider } from './provider.js';

function validateHighlightsGrounding(lines: string[], facts: InningsSummaryFacts): boolean {
  if (lines.length !== 3) return false;
  const allowedNums = new Set<string>([
    String(facts.cycle),
    String(facts.innings),
    String(facts.runs),
    String(facts.wickets),
    ...facts.overs.split('.'),
  ]);
  if (facts.topBatter) {
    allowedNums.add(String(facts.topBatter.runs));
    allowedNums.add(String(facts.topBatter.balls));
  }
  if (facts.topBowler) {
    allowedNums.add(String(facts.topBowler.wickets));
    allowedNums.add(String(facts.topBowler.runs));
  }
  if (facts.bestOver) {
    allowedNums.add(String(facts.bestOver.overNo));
    allowedNums.add(String(facts.bestOver.runs));
    allowedNums.add(String(facts.bestOver.wickets));
  }

  for (const line of lines) {
    if (!line || line.length > 200) return false;
    const nums = line.match(/\b\d+\b/g) ?? [];
    for (const n of nums) {
      if (!allowedNums.has(n)) return false;
    }
  }
  return true;
}

export async function generateGroundedInningsSummary(
  pool: Pool,
  matchId: string,
  cycle: number,
  inningsNo: 1 | 2,
  provider?: LlmProvider,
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
    }>(
      `SELECT batting_code, runs, wickets, legal_balls
       FROM innings
       WHERE match_id = $1 AND cycle = $2 AND innings_no = $3`,
      [matchId, cycle, inningsNo],
    ),
  ]);

  const inn = innRes.rows[0];
  if (!inn) return null;

  const oversStr = formatOvers(Number(inn.legal_balls));
  const bat = topBatRes.rows[0];
  const bowl = topBowlRes.rows[0];
  const bestOv = bestOverRes.rows[0];

  const deterministicHighlights: InningsSummaryEvent['highlights'] = [
    bat
      ? {
          text: `${bat.batter} top-scored for ${inn.batting_code} with ${bat.runs} runs (${bat.balls} balls) as the innings closed on ${inn.runs}/${inn.wickets} (${oversStr} overs).`,
          ballSeq: Number(bat.seq),
        }
      : {
          text: `${inn.batting_code} closed Innings ${inningsNo} on ${inn.runs}/${inn.wickets} in ${oversStr} overs.`,
        },
    bowl
      ? {
          text: `${bowl.bowler} led the bowling return with ${bowl.wkts} wicket${Number(bowl.wkts) === 1 ? '' : 's'} for ${bowl.runs} runs.`,
          ballSeq: Number(bowl.seq),
        }
      : {
          text: `Total wickets fallen in Innings ${inningsNo}: ${inn.wickets}.`,
        },
    bestOv
      ? {
          text: `Highest-scoring over was Over ${bestOv.over_no} with ${bestOv.total_runs} runs (${bestOv.wickets} wicket${bestOv.wickets === 1 ? '' : 's'}).`,
          over: Number(bestOv.over_no),
        }
      : {
          text: `Innings ${inningsNo} concluded before a full over settled.`,
        },
  ];

  let finalHighlights = deterministicHighlights;
  let modelUsed = 'grounded-summary-v1';

  if (provider?.isConfigured() && provider.generateInningsHighlights) {
    const facts: InningsSummaryFacts = {
      matchId,
      cycle,
      innings: inningsNo,
      battingCode: inn.batting_code,
      runs: Number(inn.runs),
      wickets: Number(inn.wickets),
      overs: oversStr,
      topBatter: bat ? { name: bat.batter, runs: Number(bat.runs), balls: Number(bat.balls) } : null,
      topBowler: bowl
        ? { name: bowl.bowler, wickets: Number(bowl.wkts), runs: Number(bowl.runs) }
        : null,
      bestOver: bestOv
        ? {
            overNo: Number(bestOv.over_no),
            runs: Number(bestOv.total_runs),
            wickets: Number(bestOv.wickets),
          }
        : null,
    };

    try {
      const llmOut = await provider.generateInningsHighlights(facts);
      if (validateHighlightsGrounding(llmOut.value, facts)) {
        finalHighlights = llmOut.value.map((text, idx) => ({
          ...deterministicHighlights[idx],
          text,
        }));
        modelUsed = llmOut.model;
      }
    } catch {
      // Safe deterministic fallback if LLM times out or fails grounding
    }
  }

  await pool.query(
    `INSERT INTO innings_summaries (match_id, cycle, innings_no, highlights_json, model)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (match_id, cycle, innings_no) DO NOTHING`,
    [matchId, cycle, inningsNo, JSON.stringify(finalHighlights), modelUsed],
  );

  return {
    type: 'innings_summary',
    matchId,
    cycle,
    innings: inningsNo,
    highlights: finalHighlights,
    model: modelUsed,
  };
}
