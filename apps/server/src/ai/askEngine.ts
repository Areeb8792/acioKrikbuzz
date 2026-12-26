import type { Pool } from 'pg';
import { formatOvers, type AskResponse } from '@krikbuzz/contracts';
import type { MatchReducerState } from '../cricket/reducer.js';
import {
  heuristicClassifyAsk,
  type AskIntentClassification,
  type LlmProvider,
} from './provider.js';

export class GroundedAskService {
  constructor(
    private readonly pool: Pool,
    private readonly provider: LlmProvider,
  ) {}

  async answerQuestion(matchId: string, question: string): Promise<AskResponse | null> {
    const matchRes = await this.pool.query<{
      id: string;
      last_seq: number;
      current_cycle: number;
      current_innings: number;
      scoreboard_json: MatchReducerState;
    }>(
      'SELECT id, last_seq, current_cycle, current_innings, scoreboard_json FROM matches WHERE id = $1',
      [matchId],
    );

    const row = matchRes.rows[0];
    if (!row) return null;

    const asOfSeq = Number(row.last_seq);
    const state = row.scoreboard_json;
    const cycle = state.cycle;
    const innings = state.innings;
    const inn = state.inningsState;
    const knownPlayers = Array.from(
      new Set([
        ...inn.batters.map((b) => b.name),
        ...inn.bowlers.map((b) => b.name),
        ...(state.innings1Summary?.batters.map((b) => b.name) ?? []),
        ...(state.innings1Summary?.bowlers.map((b) => b.name) ?? []),
      ]),
    );

    // Always run deterministic safety/intent check first; refine with LLM only if configured and needed
    let classification: AskIntentClassification = heuristicClassifyAsk(question, knownPlayers);
    if (
      classification.intent === 'unsupported' &&
      !classification.reason?.includes('ignore grounded data') &&
      this.provider.isConfigured()
    ) {
      try {
        const llmClassified = await this.provider.classifyAskIntent(question, knownPlayers);
        classification = llmClassified.value;
      } catch {
        // Fall back safely to heuristic classification on provider timeout/outage
      }
    }

    const scope = { matchId, cycle, innings, asOfSeq };

    if (asOfSeq === 0 || (inn.legalBalls === 0 && inn.runs === 0 && inn.extrasWide === 0 && inn.extrasNoball === 0 && !state.innings1Summary)) {
      if (classification.intent !== 'unsupported') {
        return {
          answer: `No deliveries have been bowled yet in Cycle #${cycle}, Innings ${innings} (as of Seq #${asOfSeq}).`,
          scope,
          citations: [],
          grounded: true,
        };
      }
    }

    switch (classification.intent) {
      case 'top_scorer': {
        const topRes = await this.pool.query<{ batter: string; runs: string }>(
          `SELECT batter, COALESCE(SUM(bat_runs), 0)::text AS runs
           FROM balls
           WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4
           GROUP BY batter
           ORDER BY COALESCE(SUM(bat_runs), 0) DESC, batter ASC`,
          [matchId, cycle, innings, asOfSeq],
        );
        if (topRes.rows.length === 0) {
          return {
            answer: `No batter has scored off the bat yet in Cycle #${cycle}, Innings ${innings} (as of Seq #${asOfSeq}).`,
            scope,
            citations: [],
            grounded: true,
          };
        }
        const maxRuns = Number(topRes.rows[0]!.runs);
        const tied = topRes.rows.filter((r) => Number(r.runs) === maxRuns).map((r) => r.batter);
        const citeRes = await this.pool.query<{ seq: number }>(
          `SELECT seq FROM balls
           WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND batter = ANY($5) AND bat_runs > 0
           ORDER BY seq DESC LIMIT 5`,
          [matchId, cycle, innings, asOfSeq, tied],
        );
        const citations = citeRes.rows.map((r) => Number(r.seq));
        const leaderText =
          tied.length > 1
            ? `Tied top scorers in Cycle #${cycle} Innings ${innings}: ${tied.join(' and ')} with ${maxRuns} runs each (excluding extras)`
            : `${tied[0]} is the top scorer in Cycle #${cycle} Innings ${innings} with ${maxRuns} runs (excluding extras)`;
        return {
          answer: `${leaderText}, as of Seq #${asOfSeq}.`,
          scope,
          citations,
          grounded: true,
        };
      }

      case 'leading_bowler': {
        const bowlRes = await this.pool.query<{ bowler: string; wkts: string; conceded: string }>(
          `SELECT bowler,
                  COUNT(*) FILTER (WHERE wicket)::text AS wkts,
                  COALESCE(SUM(runs), 0)::text AS conceded
           FROM balls
           WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4
           GROUP BY bowler
           ORDER BY COUNT(*) FILTER (WHERE wicket) DESC, COALESCE(SUM(runs), 0) ASC, bowler ASC
           LIMIT 3`,
          [matchId, cycle, innings, asOfSeq],
        );
        if (bowlRes.rows.length === 0) {
          return {
            answer: `No bowling deliveries recorded yet in Cycle #${cycle}, Innings ${innings} (as of Seq #${asOfSeq}).`,
            scope,
            citations: [],
            grounded: true,
          };
        }
        const top = bowlRes.rows[0]!;
        const wkts = Number(top.wkts);
        const conceded = Number(top.conceded);
        const citeRes = await this.pool.query<{ seq: number }>(
          `SELECT seq FROM balls
           WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND bowler = $5
           ORDER BY wicket DESC, seq DESC LIMIT 4`,
          [matchId, cycle, innings, asOfSeq, top.bowler],
        );
        return {
          answer: `${top.bowler} leads the bowling in Cycle #${cycle} Innings ${innings} with ${wkts} wicket${wkts === 1 ? '' : 's'} for ${conceded} runs conceded, as of Seq #${asOfSeq}.`,
          scope,
          citations: citeRes.rows.map((r) => Number(r.seq)),
          grounded: true,
        };
      }

      case 'last_completed_over': {
        const ovRes = await this.pool.query<{
          innings_no: number;
          over_no: number;
          total_runs: number;
          wickets: number;
        }>(
          `SELECT innings_no, over_no, total_runs, wickets
           FROM overs
           WHERE match_id = $1 AND cycle = $2 AND settled_at IS NOT NULL
           ORDER BY innings_no DESC, over_no DESC
           LIMIT 1`,
          [matchId, cycle],
        );
        const ov = ovRes.rows[0];
        if (!ov) {
          return {
            answer: `No over has completed yet in Cycle #${cycle} (as of Seq #${asOfSeq}).`,
            scope,
            citations: [],
            grounded: true,
          };
        }
        const citeRes = await this.pool.query<{ seq: number }>(
          `SELECT seq FROM balls
           WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no = $4 AND seq <= $5
           ORDER BY seq ASC`,
          [matchId, cycle, ov.innings_no, ov.over_no, asOfSeq],
        );
        return {
          answer: `In the last completed over (Cycle #${cycle}, Innings ${ov.innings_no}, Over ${ov.over_no}), ${ov.total_runs} runs and ${ov.wickets} wicket${ov.wickets === 1 ? '' : 's'} were recorded (as of Seq #${asOfSeq}).`,
          scope,
          citations: citeRes.rows.map((r) => Number(r.seq)),
          grounded: true,
        };
      }

      case 'over_runs': {
        const targetOver = classification.targetOver ?? 1;
        const ovRes = await this.pool.query<{ total_runs: number; wickets: number; settled_at: Date | null }>(
          `SELECT total_runs, wickets, settled_at FROM overs
           WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no = $4`,
          [matchId, cycle, innings, targetOver],
        );
        const ov = ovRes.rows[0];
        if (!ov) {
          return {
            answer: `Over ${targetOver} has not started yet in Cycle #${cycle}, Innings ${innings} (as of Seq #${asOfSeq}).`,
            scope,
            citations: [],
            grounded: true,
          };
        }
        const citeRes = await this.pool.query<{ seq: number }>(
          `SELECT seq FROM balls
           WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no = $4 AND seq <= $5
           ORDER BY seq ASC`,
          [matchId, cycle, innings, targetOver, asOfSeq],
        );
        return {
          answer: `Over ${targetOver} (${ov.settled_at ? 'completed' : 'in progress'}) in Cycle #${cycle} Innings ${innings} has ${ov.total_runs} runs and ${ov.wickets} wicket${ov.wickets === 1 ? '' : 's'} as of Seq #${asOfSeq}.`,
          scope,
          citations: citeRes.rows.map((r) => Number(r.seq)),
          grounded: true,
        };
      }

      case 'current_score': {
        const oversStr = formatOvers(inn.legalBalls);
        const crr = inn.legalBalls > 0 ? ((inn.runs * 6) / inn.legalBalls).toFixed(2) : '0.00';
        const chase =
          inn.inningsNo === 2 && inn.target !== null
            ? ` Target is ${inn.target} (need ${Math.max(0, inn.target - inn.runs)} from ${Math.max(0, 120 - inn.legalBalls)} balls).`
            : '';
        return {
          answer: `${inn.battingCode} is ${inn.runs}/${inn.wickets} after ${oversStr} overs in Cycle #${cycle} Innings ${innings} (CRR ${crr}).${chase} (As of Seq #${asOfSeq}).`,
          scope,
          citations: asOfSeq > 0 ? [asOfSeq] : [],
          grounded: true,
        };
      }

      case 'extras_summary': {
        const totalExtras = inn.extrasWide + inn.extrasNoball;
        return {
          answer: `Total extras in Cycle #${cycle} Innings ${innings}: ${totalExtras} (${inn.extrasWide} wides, ${inn.extrasNoball} no-balls), as of Seq #${asOfSeq}.`,
          scope,
          citations: [],
          grounded: true,
        };
      }

      case 'wickets_summary': {
        const wRes = await this.pool.query<{
          seq: number;
          dismissed_batter: string;
          bowler: string;
          wicket_kind: string;
          score_runs_after: number;
          score_wickets_after: number;
        }>(
          `SELECT seq, dismissed_batter, bowler, wicket_kind, score_runs_after, score_wickets_after
           FROM balls
           WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND wicket = true
           ORDER BY seq ASC`,
          [matchId, cycle, innings, asOfSeq],
        );
        if (wRes.rows.length === 0) {
          return {
            answer: `No wickets have fallen yet in Cycle #${cycle} Innings ${innings} (as of Seq #${asOfSeq}).`,
            scope,
            citations: [],
            grounded: true,
          };
        }
        const summary = wRes.rows
          .map(
            (w) =>
              `${w.dismissed_batter} (${w.wicket_kind} b ${w.bowler} at ${w.score_runs_after}/${w.score_wickets_after})`,
          )
          .join('; ');
        return {
          answer: `${wRes.rows.length} wicket${wRes.rows.length === 1 ? '' : 's'} fallen in Cycle #${cycle} Innings ${innings}: ${summary} (as of Seq #${asOfSeq}).`,
          scope,
          citations: wRes.rows.map((r) => Number(r.seq)),
          grounded: true,
        };
      }

      case 'batter_stats':
      case 'bowler_stats': {
        const targetName = classification.targetName;
        const batter = targetName
          ? inn.batters.find((b) => b.name.toLowerCase() === targetName.toLowerCase())
          : undefined;
        const bowler = targetName
          ? inn.bowlers.find((b) => b.name.toLowerCase() === targetName.toLowerCase())
          : undefined;

        if (batter && batter.balls > 0) {
          const citeRes = await this.pool.query<{ seq: number }>(
            `SELECT seq FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND batter = $5
             ORDER BY seq DESC LIMIT 4`,
            [matchId, cycle, innings, asOfSeq, batter.name],
          );
          return {
            answer: `${batter.name} has ${batter.runs} runs off ${batter.balls} balls (${batter.fours} fours, ${batter.sixes} sixes, ${batter.out ? batter.dismissalText ?? 'out' : 'not out'}) in Cycle #${cycle} Innings ${innings}, as of Seq #${asOfSeq}.`,
            scope,
            citations: citeRes.rows.map((r) => Number(r.seq)),
            grounded: true,
          };
        }
        if (bowler && (bowler.legalBalls > 0 || bowler.runs > 0)) {
          return {
            answer: `${bowler.name} has ${bowler.wickets} wicket${bowler.wickets === 1 ? '' : 's'} for ${bowler.runs} runs in ${formatOvers(bowler.legalBalls)} overs in Cycle #${cycle} Innings ${innings}, as of Seq #${asOfSeq}.`,
            scope,
            citations: [],
            grounded: true,
          };
        }
        return {
          answer: `${targetName ?? 'That player'} has not batted or bowled yet in Cycle #${cycle} Innings ${innings} (as of Seq #${asOfSeq}).`,
          scope,
          citations: [],
          grounded: true,
        };
      }

      case 'unsupported':
      default:
        return {
          answer: `I can only answer factual questions verified by the stored match database (scores, top batters, bowling figures, overs, wickets, extras). Tactical reasons, future outcomes, or unrecorded claims are not in the match log (Cycle #${cycle}, Innings ${innings}, as of Seq #${asOfSeq}).`,
          scope,
          citations: [],
          grounded: false,
        };
    }
  }
}
