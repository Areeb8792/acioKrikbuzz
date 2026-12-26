import type { NextPredictionWindow, WicketKind } from '@krikbuzz/contracts';

export interface BatterStats {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  out: boolean;
  dismissalText: string | null;
}

export interface BowlerStats {
  name: string;
  legalBalls: number;
  maidens: number;
  runs: number;
  wickets: number;
}

export interface FallOfWicket {
  wicketNo: number;
  runs: number;
  overs: string;
  batter: string;
  bowler: string;
  kind: WicketKind;
}

export interface OverSummary {
  innings: 1 | 2;
  overNo: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  completed: boolean;
}

export interface InningsState {
  inningsNo: 1 | 2;
  battingTeam: string;
  battingCode: string;
  bowlingTeam: string;
  bowlingCode: string;
  target: number | null;
  runs: number;
  wickets: number;
  legalBalls: number;
  extrasWide: number;
  extrasNoball: number;
  strikerIndex: number;
  nonStrikerIndex: number;
  nextBatterIndex: number;
  bowlerIndex: number;
  isFreeHit: boolean;
  currentOverAttempts: number;
  currentOverRuns: number;
  currentOverWickets: number;
  currentOverLegalCount: number;
  batters: BatterStats[];
  bowlers: BowlerStats[];
  fallOfWickets: FallOfWicket[];
}

export interface MatchReducerState {
  cycle: number;
  innings: 1 | 2;
  status: 'live' | 'innings_break' | 'completed';
  lastResult: string | null;
  innings1Summary: {
    battingCode: string;
    runs: number;
    wickets: number;
    legalBalls: number;
    overs: string;
    batters: BatterStats[];
    bowlers: BowlerStats[];
    fallOfWickets: FallOfWicket[];
    extrasWide: number;
    extrasNoball: number;
  } | null;
  inningsState: InningsState;
  overSummaries: OverSummary[];
}

export function deriveNextPredictionFromState(state: MatchReducerState): NextPredictionWindow {
  const inn = state.inningsState;
  const currentOver = Math.min(20, Math.floor(inn.legalBalls / 6) + 1);
  if (inn.legalBalls === 0 && inn.currentOverAttempts === 0) {
    return { cycle: state.cycle, innings: state.innings, over: 1, lockReason: 'open' };
  }
  if (currentOver < 20) {
    return { cycle: state.cycle, innings: state.innings, over: currentOver + 1, lockReason: 'open' };
  }
  if (state.innings === 1) {
    return { cycle: state.cycle, innings: 2, over: 1, lockReason: 'open' };
  }
  return { cycle: state.cycle + 1, innings: 1, over: 1, lockReason: 'open' };
}
