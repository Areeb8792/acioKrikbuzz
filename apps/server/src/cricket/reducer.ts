import {
  formatOvers,
  type BallEvent,
  type ExtrasType,
  type NextPredictionWindow,
  type WicketKind,
} from '@krikbuzz/contracts';
import { TEAM_AUS, TEAM_IND } from './squads.js';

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

export type DeliveryOutcome =
  | { kind: 'run'; batRuns: 0 | 1 | 2 | 3 | 4 | 6 }
  | { kind: 'wide' }
  | { kind: 'noball'; batRuns?: 0 | 1 | 2 | 4 | 6 }
  | { kind: 'wicket'; wicketKind: WicketKind };

export interface ReducerStepResult {
  nextState: MatchReducerState;
  ballEvent: BallEvent;
  settledOver: {
    cycle: number;
    innings: 1 | 2;
    overNo: number;
    totalRuns: number;
    wickets: number;
    legalCount: number;
  } | null;
  inningsEnded: {
    cycle: number;
    innings: 1 | 2;
    runs: number;
    wickets: number;
    legalBalls: number;
    target: number | null;
    resultText: string | null;
  } | null;
  matchReset: {
    previousCycle: number;
    newCycle: number;
    previousResult: string;
  } | null;
  overStarted: {
    cycle: number;
    innings: 1 | 2;
    overNo: number;
  };
}

export function createInningsState(inningsNo: 1 | 2, target: number | null): InningsState {
  const batting = inningsNo === 1 ? TEAM_IND : TEAM_AUS;
  const bowling = inningsNo === 1 ? TEAM_AUS : TEAM_IND;

  return {
    inningsNo,
    battingTeam: batting.name,
    battingCode: batting.code,
    bowlingTeam: bowling.name,
    bowlingCode: bowling.code,
    target,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    extrasWide: 0,
    extrasNoball: 0,
    strikerIndex: 0,
    nonStrikerIndex: 1,
    nextBatterIndex: 2,
    bowlerIndex: 0,
    isFreeHit: false,
    currentOverAttempts: 0,
    currentOverRuns: 0,
    currentOverWickets: 0,
    currentOverLegalCount: 0,
    batters: batting.batters.map((name) => ({
      name,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      out: false,
      dismissalText: null,
    })),
    bowlers: bowling.bowlers.map((name) => ({
      name,
      legalBalls: 0,
      maidens: 0,
      runs: 0,
      wickets: 0,
    })),
    fallOfWickets: [],
  };
}

export function createInitialMatchState(
  cycle = 1,
  lastResult: string | null = null,
): MatchReducerState {
  return {
    cycle,
    innings: 1,
    status: 'live',
    lastResult,
    innings1Summary: null,
    inningsState: createInningsState(1, null),
    overSummaries: [],
  };
}

function cloneState(state: MatchReducerState): MatchReducerState {
  return structuredClone(state);
}

function buildProvisionalCommentary(params: {
  oversLabel: string;
  bowler: string;
  batter: string;
  batRuns: number;
  extrasType: ExtrasType;
  wicket: boolean;
  wicketKind: WicketKind | null;
  isFreeHit: boolean;
  battingCode: string;
  runsAfter: number;
  wicketsAfter: number;
}): string {
  const prefix = `${params.oversLabel} ${params.bowler} to ${params.batter}`;
  if (params.wicket && params.wicketKind) {
    return `${prefix}, OUT (${params.wicketKind})! ${params.battingCode} ${params.runsAfter}/${params.wicketsAfter}.`;
  }
  if (params.extrasType === 'wide') {
    return `${prefix}, WIDE (1 extra). ${params.battingCode} ${params.runsAfter}/${params.wicketsAfter}.`;
  }
  if (params.extrasType === 'noball') {
    const runPart = params.batRuns > 0 ? `plus ${params.batRuns} off the bat` : '1 extra';
    return `${prefix}, NO BALL (${runPart}), free hit next. ${params.battingCode} ${params.runsAfter}/${params.wicketsAfter}.`;
  }
  if (params.batRuns === 6) {
    return `${prefix}, SIX runs! ${params.battingCode} ${params.runsAfter}/${params.wicketsAfter}.`;
  }
  if (params.batRuns === 4) {
    return `${prefix}, FOUR runs! ${params.battingCode} ${params.runsAfter}/${params.wicketsAfter}.`;
  }
  if (params.batRuns === 0) {
    const freeNote = params.isFreeHit ? ' (free hit)' : '';
    return `${prefix}, no run${freeNote}. ${params.battingCode} ${params.runsAfter}/${params.wicketsAfter}.`;
  }
  return `${prefix}, ${params.batRuns} run${params.batRuns === 1 ? '' : 's'}. ${params.battingCode} ${params.runsAfter}/${params.wicketsAfter}.`;
}

export function applyDelivery(
  prevState: MatchReducerState,
  outcome: DeliveryOutcome,
  seq: number,
  matchId: string,
): ReducerStepResult {
  const state = cloneState(prevState);
  const inn = state.inningsState;

  const striker = inn.batters[inn.strikerIndex];
  const nonStriker = inn.batters[inn.nonStrikerIndex];
  const bowler = inn.bowlers[inn.bowlerIndex];
  if (!striker || !nonStriker || !bowler) {
    throw new Error('Invalid striker/non-striker/bowler index in match state');
  }

  const overNo = Math.min(20, Math.floor(inn.legalBalls / 6) + 1);
  const ballSlot = (inn.legalBalls % 6) + 1;
  const wasFreeHit = inn.isFreeHit;

  let legal = true;
  let batRuns = 0;
  let extras = 0;
  let extrasType: ExtrasType = 'none';
  let wicket = false;
  let wicketKind: WicketKind | null = null;
  let dismissedBatter: string | null = null;

  if (outcome.kind === 'wide') {
    legal = false;
    extras = 1;
    extrasType = 'wide';
    inn.extrasWide += 1;
  } else if (outcome.kind === 'noball') {
    legal = false;
    batRuns = outcome.batRuns ?? 0;
    extras = 1;
    extrasType = 'noball';
    inn.extrasNoball += 1;
    inn.isFreeHit = true;
    striker.balls += 1;
    striker.runs += batRuns;
    if (batRuns === 4) striker.fours += 1;
    if (batRuns === 6) striker.sixes += 1;
  } else if (outcome.kind === 'wicket') {
    legal = true;
    if (wasFreeHit) {
      // Under cricket laws, bowled/caught cannot dismiss on a free hit.
      batRuns = 0;
      wicket = false;
      inn.isFreeHit = false;
    } else {
      wicket = true;
      wicketKind = outcome.wicketKind;
      dismissedBatter = striker.name;
      striker.balls += 1;
      striker.out = true;
      striker.dismissalText =
        wicketKind === 'bowled' ? `b ${bowler.name}` : `c fielder b ${bowler.name}`;
      bowler.wickets += 1;
      inn.wickets += 1;
      inn.isFreeHit = false;
    }
    bowler.legalBalls += 1;
    inn.legalBalls += 1;
  } else {
    legal = true;
    batRuns = outcome.batRuns;
    striker.balls += 1;
    striker.runs += batRuns;
    if (batRuns === 4) striker.fours += 1;
    if (batRuns === 6) striker.sixes += 1;
    bowler.legalBalls += 1;
    inn.legalBalls += 1;
    inn.isFreeHit = false;
  }

  const totalDeliveryRuns = batRuns + extras;
  inn.runs += totalDeliveryRuns;
  bowler.runs += totalDeliveryRuns;

  inn.currentOverAttempts += 1;
  inn.currentOverRuns += totalDeliveryRuns;
  if (wicket) inn.currentOverWickets += 1;
  if (legal) inn.currentOverLegalCount += 1;

  const oversAfter = formatOvers(inn.legalBalls);

  if (wicket && dismissedBatter) {
    inn.fallOfWickets.push({
      wicketNo: inn.wickets,
      runs: inn.runs,
      overs: oversAfter,
      batter: dismissedBatter,
      bowler: bowler.name,
      kind: wicketKind!,
    });
  }

  // Upsert over summary bar
  const existingOverSummary = state.overSummaries.find(
    (o) => o.innings === state.innings && o.overNo === overNo,
  );
  if (existingOverSummary) {
    existingOverSummary.runs = inn.currentOverRuns;
    existingOverSummary.wickets = inn.currentOverWickets;
    existingOverSummary.legalBalls = inn.currentOverLegalCount;
  } else {
    state.overSummaries.push({
      innings: state.innings,
      overNo,
      runs: inn.currentOverRuns,
      wickets: inn.currentOverWickets,
      legalBalls: inn.currentOverLegalCount,
      completed: false,
    });
  }

  // Bring in new batter if wicket and innings still has wickets remaining
  if (wicket && inn.wickets < 10 && inn.nextBatterIndex < inn.batters.length) {
    inn.strikerIndex = inn.nextBatterIndex;
    inn.nextBatterIndex += 1;
  }

  // Rotate strike on odd running runs (batRuns 1 or 3; never on wide alone)
  if (!wicket && (batRuns === 1 || batRuns === 3)) {
    const tmp = inn.strikerIndex;
    inn.strikerIndex = inn.nonStrikerIndex;
    inn.nonStrikerIndex = tmp;
  }

  const overCompletedByBalls = legal && inn.legalBalls % 6 === 0;
  const chaseWon = inn.inningsNo === 2 && inn.target !== null && inn.runs >= inn.target;
  const inningsFinished = inn.legalBalls >= 120 || inn.wickets >= 10 || chaseWon;

  let settledOver: ReducerStepResult['settledOver'] = null;
  if (overCompletedByBalls || inningsFinished) {
    if (overCompletedByBalls && inn.currentOverRuns === 0 && inn.currentOverLegalCount === 6) {
      bowler.maidens += 1;
    }
    const summary = state.overSummaries.find(
      (o) => o.innings === state.innings && o.overNo === overNo,
    );
    if (summary) summary.completed = true;

    settledOver = {
      cycle: state.cycle,
      innings: state.innings,
      overNo,
      totalRuns: inn.currentOverRuns,
      wickets: inn.currentOverWickets,
      legalCount: inn.currentOverLegalCount,
    };
  }

  // Build authoritative ball event before transitioning innings/cycle
  const provisionalCommentary = buildProvisionalCommentary({
    oversLabel: `${overNo - 1}.${legal ? ballSlot : ballSlot}`,
    bowler: bowler.name,
    batter: striker.name,
    batRuns,
    extrasType,
    wicket,
    wicketKind,
    isFreeHit: wasFreeHit,
    battingCode: inn.battingCode,
    runsAfter: inn.runs,
    wicketsAfter: inn.wickets,
  });

  const ballEvent: BallEvent = {
    type: 'ball',
    matchId,
    seq,
    cycle: state.cycle,
    innings: state.innings,
    over: overNo,
    ball: ballSlot,
    legal,
    batter: striker.name,
    nonStriker: nonStriker.name,
    bowler: bowler.name,
    runs: totalDeliveryRuns,
    batRuns,
    extras,
    extrasType,
    wicket,
    wicketKind,
    dismissedBatter,
    isFreeHit: wasFreeHit,
    score: {
      runs: inn.runs,
      wickets: inn.wickets,
      legalBalls: inn.legalBalls,
      overs: oversAfter,
    },
    provisionalCommentary,
  };

  // End-of-over rotation if innings continues
  if (overCompletedByBalls && !inningsFinished) {
    const tmp = inn.strikerIndex;
    inn.strikerIndex = inn.nonStrikerIndex;
    inn.nonStrikerIndex = tmp;
    inn.bowlerIndex = (inn.bowlerIndex + 1) % inn.bowlers.length;
    inn.currentOverAttempts = 0;
    inn.currentOverRuns = 0;
    inn.currentOverWickets = 0;
    inn.currentOverLegalCount = 0;
  }

  let inningsEnded: ReducerStepResult['inningsEnded'] = null;
  let matchReset: ReducerStepResult['matchReset'] = null;

  if (inningsFinished) {
    if (state.innings === 1) {
      const target = inn.runs + 1;
      inningsEnded = {
        cycle: state.cycle,
        innings: 1,
        runs: inn.runs,
        wickets: inn.wickets,
        legalBalls: inn.legalBalls,
        target,
        resultText: null,
      };
      state.innings1Summary = {
        battingCode: inn.battingCode,
        runs: inn.runs,
        wickets: inn.wickets,
        legalBalls: inn.legalBalls,
        overs: oversAfter,
        batters: structuredClone(inn.batters),
        bowlers: structuredClone(inn.bowlers),
        fallOfWickets: structuredClone(inn.fallOfWickets),
        extrasWide: inn.extrasWide,
        extrasNoball: inn.extrasNoball,
      };
      state.innings = 2;
      state.inningsState = createInningsState(2, target);
    } else {
      const target = inn.target ?? 1;
      const firstInningsRuns = target - 1;
      let resultText: string;
      if (inn.runs >= target) {
        const wicketsLeft = Math.max(0, 10 - inn.wickets);
        resultText = `${inn.battingCode} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'}`;
      } else if (inn.runs === firstInningsRuns) {
        resultText = `Match tied (${inn.battingCode} ${inn.runs}/${inn.wickets} vs ${inn.bowlingCode} ${firstInningsRuns})`;
      } else {
        const margin = firstInningsRuns - inn.runs;
        resultText = `${inn.bowlingCode} won by ${margin} run${margin === 1 ? '' : 's'}`;
      }

      inningsEnded = {
        cycle: state.cycle,
        innings: 2,
        runs: inn.runs,
        wickets: inn.wickets,
        legalBalls: inn.legalBalls,
        target: inn.target,
        resultText,
      };

      const prevCycle = state.cycle;
      const newCycle = prevCycle + 1;
      matchReset = {
        previousCycle: prevCycle,
        newCycle,
        previousResult: resultText,
      };

      const fresh = createInitialMatchState(newCycle, resultText);
      return {
        nextState: fresh,
        ballEvent,
        settledOver,
        inningsEnded,
        matchReset,
        overStarted: {
          cycle: prevCycle,
          innings: 2,
          overNo,
        },
      };
    }
  }

  return {
    nextState: state,
    ballEvent,
    settledOver,
    inningsEnded,
    matchReset,
    overStarted: {
      cycle: ballEvent.cycle,
      innings: ballEvent.innings as 1 | 2,
      overNo,
    },
  };
}

export function computeNextPredictionWindow(state: MatchReducerState): NextPredictionWindow {
  const inn = state.inningsState;
  const currentOver = Math.min(20, Math.floor(inn.legalBalls / 6) + 1);

  // If no ball has been bowled in over 1 yet, over 1 is still open!
  if (inn.legalBalls === 0 && inn.currentOverAttempts === 0) {
    return {
      cycle: state.cycle,
      innings: state.innings,
      over: 1,
      lockReason: 'open',
    };
  }

  if (currentOver < 20) {
    return {
      cycle: state.cycle,
      innings: state.innings,
      over: currentOver + 1,
      lockReason: 'open',
    };
  }

  // Over 20 is in progress: next open target is innings 2 over 1 (or next cycle innings 1 over 1)
  if (state.innings === 1) {
    return {
      cycle: state.cycle,
      innings: 2,
      over: 1,
      lockReason: 'open',
    };
  }

  return {
    cycle: state.cycle + 1,
    innings: 1,
    over: 1,
    lockReason: 'open',
  };
}

export function createSeededOutcomePicker(seed = 20261226): () => DeliveryOutcome {
  let s = seed >>> 0;
  const nextRand = (): number => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };

  return () => {
    const r = nextRand();
    if (r < 0.28) return { kind: 'run', batRuns: 0 };
    if (r < 0.60) return { kind: 'run', batRuns: 1 };
    if (r < 0.72) return { kind: 'run', batRuns: 2 };
    if (r < 0.75) return { kind: 'run', batRuns: 3 };
    if (r < 0.87) return { kind: 'run', batRuns: 4 };
    if (r < 0.92) return { kind: 'run', batRuns: 6 };
    if (r < 0.95) return { kind: 'wide' };
    if (r < 0.97) return { kind: 'noball', batRuns: nextRand() < 0.35 ? 1 : 0 };
    return { kind: 'wicket', wicketKind: nextRand() < 0.35 ? 'bowled' : 'caught' };
  };
}
