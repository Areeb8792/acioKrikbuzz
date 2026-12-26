import crypto from 'node:crypto';
import type { Pool } from 'pg';
import { formatOvers } from '@krikbuzz/contracts';
import {
  createInitialMatchState,
  type MatchReducerState,
} from '../cricket/reducer.js';
import { loadConfig } from '../config.js';
import { createPool, withTransaction } from './pool.js';
import { hashPassword } from '../auth/password.js';
import path from 'node:path';

export const DEMO_MATCH_ID = 'demo';

export async function ensureDemoMatchSeeded(pool: Pool): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const existing = await client.query<{ id: string }>(
      'SELECT id FROM matches WHERE id = $1 FOR UPDATE',
      [DEMO_MATCH_ID],
    );
    if (existing.rowCount && existing.rowCount > 0) {
      return false;
    }

    const state: MatchReducerState = createInitialMatchState(1);
    const inn = state.inningsState;

    await client.query(
      `INSERT INTO matches (
        id, title, format, team_a_name, team_a_code, team_b_name, team_b_code,
        status, current_cycle, current_innings, last_seq, next_due_at,
        version, leaderboard_version, last_result, scoreboard_json
      ) VALUES ($1, $2, 'T20', $3, $4, $5, $6, $7, $8, $9, $10, now(), 1, 0, NULL, $11)`,
      [
        DEMO_MATCH_ID,
        'IND v AUS · DEMO T20',
        'India XI',
        'IND',
        'Australia XI',
        'AUS',
        state.status,
        state.cycle,
        state.innings,
        0,
        JSON.stringify(state),
      ],
    );

    await client.query(
      `INSERT INTO innings (
        match_id, cycle, innings_no, batting_team, batting_code, bowling_team, bowling_code,
        target, runs, wickets, legal_balls, extras_wide, extras_noball,
        striker, non_striker, bowler, is_free_hit, completed, result_text
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, 0, 0, 0, $9, $10, $11, false, false, NULL)`,
      [
        DEMO_MATCH_ID,
        state.cycle,
        state.innings,
        inn.battingTeam,
        inn.battingCode,
        inn.bowlingTeam,
        inn.bowlingCode,
        inn.target,
        inn.batters[inn.strikerIndex]?.name ?? null,
        inn.batters[inn.nonStrikerIndex]?.name ?? null,
        inn.bowlers[inn.bowlerIndex]?.name ?? null,
      ],
    );

    await client.query(
      `INSERT INTO overs (match_id, cycle, innings_no, over_no, started_at, legal_count, total_runs, wickets)
       VALUES ($1, $2, $3, 1, NULL, 0, 0, 0)
       ON CONFLICT DO NOTHING`,
      [DEMO_MATCH_ID, state.cycle, state.innings],
    );

    return true;
  });
}

export async function seedDemoFanAccounts(pool: Pool): Promise<void> {
  // Public disposable fan test accounts only (never operational admin credentials)
  const demoFans = [
    { email: 'fan1@krikbuzz.test', name: 'Aarav Fan', password: 'fan1-demo-password' },
    { email: 'fan2@krikbuzz.test', name: 'Meera Fan', password: 'fan2-demo-password' },
  ];

  for (const fan of demoFans) {
    const hash = await hashPassword(fan.password);
    await pool.query(
      `INSERT INTO users (id, email, name, password_hash, role)
       VALUES ($1, $2, $3, $4, 'fan')
       ON CONFLICT (email) DO NOTHING`,
      [crypto.randomUUID(), fan.email.toLowerCase(), fan.name, hash],
    );
  }
}

export function buildSummaryFromState(
  matchId: string,
  title: string,
  lastSeq: number,
  state: MatchReducerState,
) {
  const inn = state.inningsState;
  const overs = formatOvers(inn.legalBalls);
  const crr = inn.legalBalls > 0 ? ((inn.runs * 6) / inn.legalBalls).toFixed(2) : '0.00';
  const reqRate =
    inn.target !== null && 120 - inn.legalBalls > 0
      ? ((Math.max(0, inn.target - inn.runs) * 6) / (120 - inn.legalBalls)).toFixed(2)
      : null;

  return {
    id: matchId,
    title,
    format: 'T20',
    status: state.status,
    cycle: state.cycle,
    innings: state.innings,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    battingCode: inn.battingCode,
    bowlingCode: inn.bowlingCode,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    overs,
    crr,
    target: inn.target,
    reqRate,
    lastSeq,
    lastResult: state.lastResult,
  };
}

const isCli = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`;
if (isCli) {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  ensureDemoMatchSeeded(pool)
    .then(async (inserted) => {
      await seedDemoFanAccounts(pool);
      console.log('Seed complete. Demo match inserted:', inserted);
    })
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
