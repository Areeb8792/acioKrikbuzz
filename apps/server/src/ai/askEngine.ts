import type { Pool, PoolClient } from 'pg';
import { computeRequiredRate, formatOvers, summarizePartnerships, type AskResponse } from '@krikbuzz/contracts';
import type { MatchReducerState } from '../cricket/reducer.js';
import { TEAM_AUS, TEAM_IND } from '../cricket/squads.js';
import {
  heuristicClassifyAsk,
  type AskIntentClassification,
  type LlmProvider,
} from './provider.js';

interface BallStatRow {
  seq: number;
  innings_no: number;
  over_no: number;
  legal: boolean;
  batter: string;
  non_striker: string;
  bowler: string;
  runs: number;
  bat_runs: number;
  extras: number;
  extras_type: 'none' | 'wide' | 'noball';
  wicket: boolean;
  wicket_kind: string | null;
  dismissed_batter: string | null;
}

async function withReadOnlyRepeatableTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export class GroundedAskService {
  constructor(
    private readonly pool: Pool,
    private readonly provider: LlmProvider,
  ) {}

  async answerQuestion(matchId: string, question: string): Promise<AskResponse | null> {
    // 1. Read known players quickly before any LLM call (no long-lived DB snapshot)
    const preMatchRes = await this.pool.query<{
      scoreboard_json: MatchReducerState;
    }>('SELECT scoreboard_json FROM matches WHERE id = $1', [matchId]);
    const preRow = preMatchRes.rows[0];
    if (!preRow) {
      const extRes = await this.pool.query<{
        title: string;
        status_state: string;
        status_text: string;
        venue: string | null;
        score_json: Array<{ inning: string; runs: number; wickets: number; overs: number }>;
        fetched_at: Date;
      }>(
        `SELECT title, status_state, status_text, venue, score_json, fetched_at
         FROM external_matches WHERE id = $1`,
        [matchId],
      );
      const ext = extRes.rows[0];
      if (!ext) return null;

      const lowerQ = question.toLowerCase();
      const scoreSummary =
        Array.isArray(ext.score_json) && ext.score_json.length > 0
          ? ext.score_json.map((s) => `${s.inning}: ${s.runs}/${s.wickets} (${s.overs} ov)`).join(' | ')
          : 'No innings score recorded yet.';

      if (lowerQ.includes('score') || lowerQ.includes('status') || lowerQ.includes('venue') || lowerQ.includes('summary')) {
        return {
          answer: `[External Delayed Snapshot · ${ext.title}] ${scoreSummary} · Status: ${ext.status_text}${ext.venue ? ` · Venue: ${ext.venue}` : ''} (Snapshot fetched ${ext.fetched_at.toISOString()}).`,
          citations: [],
          grounded: true,
        };
      }
      return {
        answer: `External match "${ext.title}" uses delayed provider score snapshots (${scoreSummary}) without delivery-by-delivery ball records, so player/over/partnership Ask queries are unavailable for this feed.`,
        citations: [],
        grounded: false,
      };
    }

    const preState = preRow.scoreboard_json;
    const knownPlayers = Array.from(
      new Set([
        ...preState.inningsState.batters.map((b) => b.name),
        ...preState.inningsState.bowlers.map((b) => b.name),
        ...(preState.innings1Summary?.batters.map((b) => b.name) ?? []),
        ...(preState.innings1Summary?.bowlers.map((b) => b.name) ?? []),
        ...(matchId === 'demo' ? [...TEAM_IND.batters, ...TEAM_AUS.batters] : []),
      ]),
    );

      // 2. Deterministic guardrail check first; LLM only for intent interpretation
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

    // 3. Open a consistent REPEATABLE READ READ ONLY snapshot bounded by asOfSeq
    return withReadOnlyRepeatableTransaction(this.pool, async (client) => {
      const matchRes = await client.query<{
        id: string;
        last_seq: number;
        scoreboard_json: MatchReducerState;
      }>('SELECT id, last_seq, scoreboard_json FROM matches WHERE id = $1', [matchId]);

      const row = matchRes.rows[0];
      if (!row) return null;

      const asOfSeq = Number(row.last_seq);
      const state = row.scoreboard_json;
      const cycle = state.cycle;
      const innings = state.innings;
      const inn = state.inningsState;
      const scope = { matchId, cycle, innings, asOfSeq };
      const innLabel = `Cycle #${cycle}, Innings ${innings} (current innings)`;

      if (
        asOfSeq === 0 ||
        (inn.legalBalls === 0 &&
          inn.runs === 0 &&
          inn.extrasWide === 0 &&
          inn.extrasNoball === 0 &&
          !state.innings1Summary)
      ) {
        if (classification.intent !== 'unsupported') {
          return {
            answer: `No deliveries have been bowled yet in ${innLabel} (as of Seq #${asOfSeq}).`,
            scope,
            citations: [],
            grounded: true,
          };
        }
      }

      switch (classification.intent) {
        case 'top_scorer': {
          const topRes = await client.query<{ batter: string; runs: string }>(
            `SELECT batter, COALESCE(SUM(bat_runs), 0)::text AS runs
             FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4
             GROUP BY batter
             ORDER BY COALESCE(SUM(bat_runs), 0) DESC, batter ASC`,
            [matchId, cycle, innings, asOfSeq],
          );
          if (topRes.rows.length === 0) {
            return {
              answer: `No batter has scored off the bat yet in ${innLabel} (as of Seq #${asOfSeq}).`,
              scope,
              citations: [],
              grounded: true,
            };
          }
          const maxRuns = Number(topRes.rows[0]!.runs);
          const tied = topRes.rows.filter((r) => Number(r.runs) === maxRuns).map((r) => r.batter);
          const citeRes = await client.query<{ seq: number }>(
            `SELECT seq FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND batter = ANY($5) AND bat_runs > 0
             ORDER BY seq DESC LIMIT 5`,
            [matchId, cycle, innings, asOfSeq, tied],
          );
          const citations = citeRes.rows.map((r) => Number(r.seq));
          const leaderText =
            tied.length > 1
              ? `Tied top scorers in ${innLabel}: ${tied.join(' and ')} with ${maxRuns} runs each (excluding extras)`
              : `${tied[0]} is the top scorer in ${innLabel} with ${maxRuns} runs (excluding extras)`;
          return {
            answer: `${leaderText}, as of Seq #${asOfSeq}.`,
            scope,
            citations,
            grounded: true,
          };
        }

        case 'leading_bowler': {
          const bowlRes = await client.query<{ bowler: string; wkts: string; conceded: string }>(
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
              answer: `No bowling deliveries recorded yet in ${innLabel} (as of Seq #${asOfSeq}).`,
              scope,
              citations: [],
              grounded: true,
            };
          }
          const top = bowlRes.rows[0]!;
          const wkts = Number(top.wkts);
          const conceded = Number(top.conceded);
          const citeRes = await client.query<{ seq: number }>(
            `SELECT seq FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND bowler = $5
             ORDER BY wicket DESC, seq DESC LIMIT 4`,
            [matchId, cycle, innings, asOfSeq, top.bowler],
          );
          return {
            answer: `${top.bowler} leads the bowling in ${innLabel} with ${wkts} wicket${wkts === 1 ? '' : 's'} for ${conceded} runs conceded, as of Seq #${asOfSeq}.`,
            scope,
            citations: citeRes.rows.map((r) => Number(r.seq)),
            grounded: true,
          };
        }

        case 'last_completed_over': {
          // Derived purely from immutable balls bounded by seq <= asOfSeq (never mutable overs table)
          const ovRes = await client.query<{
            innings_no: number;
            over_no: number;
            total_runs: string;
            wickets: string;
          }>(
            `SELECT innings_no,
                    over_no,
                    COALESCE(SUM(runs), 0)::text AS total_runs,
                    COUNT(*) FILTER (WHERE wicket)::text AS wickets
             FROM balls
             WHERE match_id = $1 AND cycle = $2 AND seq <= $3
             GROUP BY innings_no, over_no
             HAVING COUNT(*) FILTER (WHERE legal) = 6
             ORDER BY innings_no DESC, over_no DESC
             LIMIT 1`,
            [matchId, cycle, asOfSeq],
          );
          const ov = ovRes.rows[0];
          if (!ov) {
            return {
              answer: `No over has completed yet across Cycle #${cycle} (full current match), as of Seq #${asOfSeq}.`,
              scope,
              citations: [],
              grounded: true,
            };
          }
          const citeRes = await client.query<{ seq: number }>(
            `SELECT seq FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no = $4 AND seq <= $5
             ORDER BY seq ASC`,
            [matchId, cycle, ov.innings_no, ov.over_no, asOfSeq],
          );
          const overScopeLabel =
            Number(ov.innings_no) === innings
              ? `Cycle #${cycle}, Innings ${ov.innings_no} (current innings)`
              : `Cycle #${cycle}, Innings ${ov.innings_no} (previous innings)`;
          const wkts = Number(ov.wickets);
          return {
            answer: `In the last completed over (${overScopeLabel}, Over ${ov.over_no}), ${ov.total_runs} runs and ${wkts} wicket${wkts === 1 ? '' : 's'} were recorded (as of Seq #${asOfSeq}).`,
            scope,
            citations: citeRes.rows.map((r) => Number(r.seq)),
            grounded: true,
          };
        }

        case 'over_runs': {
          const targetOver = classification.targetOver ?? 1;
          const ovRes = await client.query<{
            total_runs: string;
            wickets: string;
            legal_balls: string;
          }>(
            `SELECT COALESCE(SUM(runs), 0)::text AS total_runs,
                    COUNT(*) FILTER (WHERE wicket)::text AS wickets,
                    COUNT(*) FILTER (WHERE legal)::text AS legal_balls
             FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no = $4 AND seq <= $5`,
            [matchId, cycle, innings, targetOver, asOfSeq],
          );
          const ov = ovRes.rows[0];
          const citeRes = await client.query<{ seq: number }>(
            `SELECT seq FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no = $4 AND seq <= $5
             ORDER BY seq ASC`,
            [matchId, cycle, innings, targetOver, asOfSeq],
          );
          if (!ov || citeRes.rows.length === 0) {
            return {
              answer: `Over ${targetOver} has not started yet in ${innLabel} (as of Seq #${asOfSeq}).`,
              scope,
              citations: [],
              grounded: true,
            };
          }
          const completed = Number(ov.legal_balls) >= 6;
          const wkts = Number(ov.wickets);
          return {
            answer: `Over ${targetOver} (${completed ? 'completed' : `in progress, ${ov.legal_balls}/6 legal balls`}) in ${innLabel} has ${ov.total_runs} runs and ${wkts} wicket${wkts === 1 ? '' : 's'} as of Seq #${asOfSeq}.`,
            scope,
            citations: citeRes.rows.map((r) => Number(r.seq)),
            grounded: true,
          };
        }

        case 'best_over': {
          const ovRes = await client.query<{
            over_no: number;
            total_runs: string;
            wickets: string;
          }>(
            `SELECT over_no,
                    COALESCE(SUM(runs), 0)::text AS total_runs,
                    COUNT(*) FILTER (WHERE wicket)::text AS wickets
             FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4
             GROUP BY over_no
             HAVING COUNT(*) FILTER (WHERE legal) = 6
             ORDER BY COALESCE(SUM(runs), 0) DESC, COUNT(*) FILTER (WHERE wicket) ASC, over_no ASC
             LIMIT 3`,
            [matchId, cycle, innings, asOfSeq],
          );
          const top = ovRes.rows[0];
          if (!top) {
            return {
              answer: `No over has completed yet in ${innLabel} (as of Seq #${asOfSeq}).`,
              scope,
              citations: [],
              grounded: true,
            };
          }
          const topRuns = Number(top.total_runs);
          const tiedOvers = ovRes.rows.filter((r) => Number(r.total_runs) === topRuns).map((r) => r.over_no);
          const citeRes = await client.query<{ seq: number }>(
            `SELECT seq FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND over_no = ANY($4) AND seq <= $5
             ORDER BY seq DESC LIMIT 6`,
            [matchId, cycle, innings, tiedOvers, asOfSeq],
          );
          const wkts = Number(top.wickets);
          const overText =
            tiedOvers.length > 1
              ? `Tied highest-scoring completed overs in ${innLabel} are Overs ${tiedOvers.join(' and ')} with ${topRuns} runs each`
              : `The highest-scoring completed over in ${innLabel} is Over ${top.over_no} with ${topRuns} runs and ${wkts} wicket${wkts === 1 ? '' : 's'}`;
          return {
            answer: `${overText}, as of Seq #${asOfSeq}.`,
            scope,
            citations: citeRes.rows.map((r) => Number(r.seq)),
            grounded: true,
          };
        }

        case 'current_score': {
          const oversStr = formatOvers(inn.legalBalls);
          const crr = inn.legalBalls > 0 ? ((inn.runs * 6) / inn.legalBalls).toFixed(2) : '0.00';
          const reqRate = computeRequiredRate(inn.target, inn.runs, inn.legalBalls);
          const remainingRuns = inn.target !== null ? Math.max(0, inn.target - inn.runs) : 0;
          const remainingBalls = Math.max(0, 120 - inn.legalBalls);
          const chase =
            inn.inningsNo === 2 && inn.target !== null
              ? ` Target is ${inn.target} (need ${remainingRuns} runs from ${remainingBalls} legal balls${reqRate ? `, RRR ${reqRate}` : ''}).`
              : '';
          return {
            answer: `${inn.battingCode} is ${inn.runs}/${inn.wickets} after ${oversStr} overs (${remainingBalls} legal balls remaining in innings) in ${innLabel} (CRR ${crr}).${chase} (As of Seq #${asOfSeq}).`,
            scope,
            citations: asOfSeq > 0 ? [asOfSeq] : [],
            grounded: true,
          };
        }

        case 'match_scope_summary': {
          const oversStr = formatOvers(inn.legalBalls);
          const parts: string[] = [];
          if (state.innings1Summary) {
            const s1 = state.innings1Summary;
            const crr1 = s1.legalBalls > 0 ? ((s1.runs * 6) / s1.legalBalls).toFixed(2) : '0.00';
            parts.push(
              `Innings 1 (previous innings): ${s1.battingCode} scored ${s1.runs}/${s1.wickets} (${s1.overs} ov, CRR ${crr1})`,
            );
          }
          const crrCur = inn.legalBalls > 0 ? ((inn.runs * 6) / inn.legalBalls).toFixed(2) : '0.00';
          const reqCur = computeRequiredRate(inn.target, inn.runs, inn.legalBalls);
          parts.push(
            `Innings ${innings} (current innings): ${inn.battingCode} ${inn.runs}/${inn.wickets} (${oversStr} ov, CRR ${crrCur}${inn.target !== null ? `, target ${inn.target}${reqCur ? `, RRR ${reqCur}` : ''}` : ''})`,
          );
          if (state.innings1Summary) {
            const diff = inn.runs - state.innings1Summary.runs;
            parts.push(
              diff >= 0
                ? `${inn.battingCode} leads Innings 1 total by ${diff} runs`
                : `${inn.battingCode} trails Innings 1 total by ${Math.abs(diff)} runs`,
            );
          }
          if (state.lastResult) parts.push(`Latest result: ${state.lastResult}`);
          return {
            answer: `Full current match Cycle #${cycle} summary (as of Seq #${asOfSeq}): ${parts.join('; ')}.`,
            scope,
            citations: asOfSeq > 0 ? [asOfSeq] : [],
            grounded: true,
          };
        }

        case 'extras_summary': {
          const citeRes = await client.query<{ seq: number; extras_type: string; extras: number }>(
            `SELECT seq, extras_type, extras FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND extras > 0
             ORDER BY seq DESC LIMIT 6`,
            [matchId, cycle, innings, asOfSeq],
          );
          const totalExtras = inn.extrasWide + inn.extrasNoball;
          return {
            answer: `Total extras in ${innLabel}: ${totalExtras} (${inn.extrasWide} wides, ${inn.extrasNoball} no-balls), as of Seq #${asOfSeq}.`,
            scope,
            citations: citeRes.rows.map((r) => Number(r.seq)),
            grounded: true,
          };
        }

        case 'boundaries_summary': {
          const bRes = await client.query<{
            fours: string;
            sixes: string;
          }>(
            `SELECT COUNT(*) FILTER (WHERE bat_runs = 4)::text AS fours,
                    COUNT(*) FILTER (WHERE bat_runs = 6)::text AS sixes
             FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4`,
            [matchId, cycle, innings, asOfSeq],
          );
          const topSixRes = await client.query<{ batter: string; sixes: string }>(
            `SELECT batter, COUNT(*) FILTER (WHERE bat_runs = 6)::text AS sixes
             FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND bat_runs = 6
             GROUP BY batter
             ORDER BY COUNT(*) DESC, batter ASC
             LIMIT 1`,
            [matchId, cycle, innings, asOfSeq],
          );
          const topFourRes = await client.query<{ batter: string; fours: string }>(
            `SELECT batter, COUNT(*) FILTER (WHERE bat_runs = 4)::text AS fours
             FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND bat_runs = 4
             GROUP BY batter
             ORDER BY COUNT(*) DESC, batter ASC
             LIMIT 1`,
            [matchId, cycle, innings, asOfSeq],
          );
          const fours = Number(bRes.rows[0]?.fours ?? 0);
          const sixes = Number(bRes.rows[0]?.sixes ?? 0);
          const boundaryRuns = fours * 4 + sixes * 6;
          const sixLeader = topSixRes.rows[0]
            ? ` Most sixes: ${topSixRes.rows[0].batter} (${topSixRes.rows[0].sixes}).`
            : '';
          const fourLeader = topFourRes.rows[0]
            ? ` Most fours: ${topFourRes.rows[0].batter} (${topFourRes.rows[0].fours}).`
            : '';
          const citeRes = await client.query<{ seq: number }>(
            `SELECT seq FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND bat_runs IN (4, 6)
             ORDER BY seq DESC LIMIT 6`,
            [matchId, cycle, innings, asOfSeq],
          );
          return {
            answer: `Boundaries in ${innLabel}: ${fours} fours and ${sixes} sixes (${boundaryRuns} boundary runs total).${sixLeader}${fourLeader} (As of Seq #${asOfSeq}).`,
            scope,
            citations: citeRes.rows.map((r) => Number(r.seq)),
            grounded: true,
          };
        }

        case 'partnership_summary': {
          const seqBalls = await client.query<BallStatRow>(
            `SELECT seq, innings_no, over_no, legal, batter, non_striker, bowler, runs, bat_runs, extras, extras_type, wicket, wicket_kind, dismissed_batter
             FROM balls
             WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4
             ORDER BY seq ASC`,
            [matchId, cycle, innings, asOfSeq],
          );
          if (seqBalls.rows.length === 0) {
            return {
              answer: `No partnership deliveries recorded yet in ${innLabel} (as of Seq #${asOfSeq}).`,
              scope,
              citations: [],
              grounded: true,
            };
          }

          const striker = inn.batters[inn.strikerIndex];
          const nonStriker = inn.batters[inn.nonStrikerIndex];
          const activePair: [string, string] | null =
            striker && nonStriker ? [striker.name, nonStriker.name] : null;
          const inningsCompleted =
            state.status !== 'live' || inn.wickets >= 10 || inn.legalBalls >= 120;

          const summary = summarizePartnerships(
            seqBalls.rows.map((b) => ({
              seq: Number(b.seq),
              runs: Number(b.runs),
              legal: Boolean(b.legal),
              batter: b.batter,
              nonStriker: b.non_striker,
              wicket: Boolean(b.wicket),
            })),
            { activePair, inningsCompleted },
          );

          const cur = summary.current!;
          const best = summary.highest!;
          const pairLabel = cur.batters ? `${cur.batters[0]} & ${cur.batters[1]}` : 'active batters';
          const tieNote =
            summary.tiedHighestCount > 1
              ? `; tied across ${summary.tiedHighestCount} stands at ${best.runs} runs`
              : '';
          const citeSet = new Set<number>([
            ...(cur.seqs.length > 0
              ? cur.seqs.slice(-3)
              : [Number(seqBalls.rows[seqBalls.rows.length - 1]!.seq)]),
            ...best.seqs.slice(-2),
          ]);
          const leadLabel = cur.completed ? 'Last completed stand' : 'Current stand';

          return {
            answer: `${leadLabel} (${pairLabel}) in ${innLabel}: ${cur.runs} runs off ${cur.legalBalls} legal balls; highest stand in innings is ${best.runs} runs (${best.legalBalls} legal balls${tieNote}), as of Seq #${asOfSeq}.`,
            scope,
            citations: Array.from(citeSet),
            grounded: true,
          };
        }

        case 'wickets_summary': {
          const wRes = await client.query<{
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
              answer: `No wickets have fallen yet in ${innLabel} (as of Seq #${asOfSeq}).`,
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
            answer: `${wRes.rows.length} wicket${wRes.rows.length === 1 ? '' : 's'} fallen in ${innLabel}: ${summary} (as of Seq #${asOfSeq}).`,
            scope,
            citations: wRes.rows.map((r) => Number(r.seq)),
            grounded: true,
          };
        }

        case 'batter_stats':
        case 'bowler_stats': {
          const targetName = classification.targetName?.trim();
          const matchedRosterName = targetName
            ? knownPlayers.find((p) => p.toLowerCase() === targetName.toLowerCase())
            : undefined;
          if (!matchedRosterName) {
            return {
              answer: `${targetName ? `Player "${targetName}"` : 'The requested player'} does not exist in the stored match roster for ${innLabel} (as of Seq #${asOfSeq}). Only active match squad players have recorded statistics.`,
              scope,
              citations: [],
              grounded: false,
            };
          }

          const curBatter = inn.batters.find((b) => b.name === matchedRosterName);
          const curBowler = inn.bowlers.find((b) => b.name === matchedRosterName);
          const prevBatter = state.innings1Summary?.batters.find(
            (b) => b.name === matchedRosterName,
          );
          const prevBowler = state.innings1Summary?.bowlers.find(
            (b) => b.name === matchedRosterName,
          );

          const formatBatterStat = async (
            batter: NonNullable<typeof curBatter>,
            inningsNo: number,
            scopeText: string,
            pastTense: boolean,
          ) => {
            const citeRes = await client.query<{ seq: number }>(
              `SELECT seq FROM balls
               WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND batter = $5
               ORDER BY seq DESC LIMIT 4`,
              [matchId, cycle, inningsNo, asOfSeq, batter.name],
            );
            const verb = pastTense ? 'scored' : 'has';
            return {
              answer: `${batter.name} ${verb} ${batter.runs} runs off ${batter.balls} balls (${batter.fours} fours, ${batter.sixes} sixes, ${batter.out ? batter.dismissalText ?? 'out' : 'not out'}) in ${scopeText}, as of Seq #${asOfSeq}.`,
              scope,
              citations: citeRes.rows.map((r) => Number(r.seq)),
              grounded: true,
            };
          };

          const formatBowlerStat = async (
            bowler: NonNullable<typeof curBowler>,
            inningsNo: number,
            scopeText: string,
            pastTense: boolean,
          ) => {
            const citeRes = await client.query<{ seq: number }>(
              `SELECT seq FROM balls
               WHERE match_id = $1 AND cycle = $2 AND innings_no = $3 AND seq <= $4 AND bowler = $5
               ORDER BY wicket DESC, seq DESC LIMIT 4`,
              [matchId, cycle, inningsNo, asOfSeq, bowler.name],
            );
            const verb = pastTense ? 'took' : 'has';
            return {
              answer: `${bowler.name} ${verb} ${bowler.wickets} wicket${bowler.wickets === 1 ? '' : 's'} for ${bowler.runs} runs in ${formatOvers(bowler.legalBalls)} overs in ${scopeText}, as of Seq #${asOfSeq}.`,
              scope,
              citations: citeRes.rows.map((r) => Number(r.seq)),
              grounded: true,
            };
          };

          if (classification.intent === 'bowler_stats') {
            if (curBowler && (curBowler.legalBalls > 0 || curBowler.runs > 0)) {
              return formatBowlerStat(curBowler, innings, innLabel, false);
            }
            if (prevBowler && (prevBowler.legalBalls > 0 || prevBowler.runs > 0)) {
              return formatBowlerStat(prevBowler, 1, `Cycle #${cycle}, Innings 1 (previous innings)`, true);
            }
          }

          if (curBatter && curBatter.balls > 0) {
            return formatBatterStat(curBatter, innings, innLabel, false);
          }
          if (curBowler && (curBowler.legalBalls > 0 || curBowler.runs > 0)) {
            return formatBowlerStat(curBowler, innings, innLabel, false);
          }
          if (prevBatter && prevBatter.balls > 0) {
            return formatBatterStat(prevBatter, 1, `Cycle #${cycle}, Innings 1 (previous innings)`, true);
          }
          if (prevBowler && (prevBowler.legalBalls > 0 || prevBowler.runs > 0)) {
            return formatBowlerStat(prevBowler, 1, `Cycle #${cycle}, Innings 1 (previous innings)`, true);
          }
          return {
            answer: `${matchedRosterName} has not batted or bowled yet in Cycle #${cycle} (as of Seq #${asOfSeq}).`,
            scope,
            citations: [],
            grounded: true,
          };
        }

        case 'unknown_player': {
          const requested = classification.targetName?.trim();
          return {
            answer: `${requested ? `Player "${requested}"` : 'The requested player'} does not exist in the stored match roster for ${innLabel} (as of Seq #${asOfSeq}). Only active match squad players have recorded statistics.`,
            scope,
            citations: [],
            grounded: false,
          };
        }

        case 'unsupported':
        default:
          return {
            answer: `I can only answer factual questions verified by the stored match database (scores, top batters, bowling figures, partnerships, boundaries, overs, wickets, extras). Tactical reasons, future outcomes, or unrecorded claims are not in the match log (${innLabel}, as of Seq #${asOfSeq}).`,
            scope,
            citations: [],
            grounded: false,
          };
      }
    });
  }
}
