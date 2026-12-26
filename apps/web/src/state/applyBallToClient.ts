import {
  computeRequiredRate,
  computeRunRate,
  formatOvers,
  type BallEvent,
  type MatchSummary,
} from '@krikbuzz/contracts';
import {
  deriveNextPredictionFromState,
  type MatchReducerState,
} from '../transport/types.js';

export function applyBallEventToClientState(
  prevState: MatchReducerState,
  prevMatch: MatchSummary,
  ev: BallEvent,
): { nextState: MatchReducerState; nextMatch: MatchSummary; needsSnapshotSync: boolean } {
  // If the ball belongs to a different cycle or innings (e.g. rollover happened),
  // update summary numbers immediately and request a fresh snapshot for full rosters.
  if (ev.cycle !== prevState.cycle || ev.innings !== prevState.innings) {
    const overs = ev.score.overs;
    const crr = computeRunRate(ev.score.runs, ev.score.legalBalls) ?? '0.00';
    const nextMatch: MatchSummary = {
      ...prevMatch,
      cycle: ev.cycle,
      innings: ev.innings,
      runs: ev.score.runs,
      wickets: ev.score.wickets,
      legalBalls: ev.score.legalBalls,
      overs,
      crr,
      lastSeq: ev.seq,
    };
    return { nextState: prevState, nextMatch, needsSnapshotSync: true };
  }

  const nextState: MatchReducerState = structuredClone(prevState);
  const inn = nextState.inningsState;

  const strikerIdx = inn.batters.findIndex((b) => b.name === ev.batter);
  const nonStrikerIdx = ev.nonStriker
    ? inn.batters.findIndex((b) => b.name === ev.nonStriker)
    : inn.nonStrikerIndex;
  const bowlerIdx = inn.bowlers.findIndex((b) => b.name === ev.bowler);

  const batRuns = ev.batRuns ?? (ev.extrasType && ev.extrasType !== 'none' ? 0 : ev.runs);
  const extrasType = ev.extrasType ?? (ev.extras > 0 ? 'wide' : 'none');

  if (strikerIdx >= 0) {
    const s = inn.batters[strikerIdx]!;
    if (extrasType !== 'wide') {
      s.balls += 1;
      s.runs += batRuns;
      if (batRuns === 4) s.fours += 1;
      if (batRuns === 6) s.sixes += 1;
    }
    if (ev.wicket) {
      s.out = true;
      s.dismissalText =
        ev.wicketKind === 'bowled' ? `b ${ev.bowler}` : `c fielder b ${ev.bowler}`;
    }
  }

  if (bowlerIdx >= 0) {
    const bw = inn.bowlers[bowlerIdx]!;
    bw.runs += ev.runs;
    if (ev.legal) bw.legalBalls += 1;
    if (ev.wicket) bw.wickets += 1;
    inn.bowlerIndex = bowlerIdx;
  }

  if (extrasType === 'wide') inn.extrasWide += ev.extras;
  if (extrasType === 'noball') {
    inn.extrasNoball += ev.extras;
    inn.isFreeHit = true;
  } else if (extrasType === 'none' && ev.legal) {
    inn.isFreeHit = false;
  }

  inn.runs = ev.score.runs;
  inn.wickets = ev.score.wickets;
  inn.legalBalls = ev.score.legalBalls;
  inn.currentOverAttempts += 1;
  inn.currentOverRuns += ev.runs;
  if (ev.wicket) inn.currentOverWickets += 1;
  if (ev.legal) inn.currentOverLegalCount += 1;

  if (ev.wicket) {
    inn.fallOfWickets.push({
      wicketNo: ev.score.wickets,
      runs: ev.score.runs,
      overs: ev.score.overs,
      batter: ev.dismissedBatter ?? ev.batter,
      bowler: ev.bowler,
      kind: ev.wicketKind ?? 'caught',
    });
    if (inn.nextBatterIndex < inn.batters.length) {
      inn.strikerIndex = inn.nextBatterIndex;
      inn.nextBatterIndex += 1;
    }
  } else if (strikerIdx >= 0) {
    if (batRuns === 1 || batRuns === 3) {
      inn.strikerIndex = nonStrikerIdx >= 0 ? nonStrikerIdx : inn.nonStrikerIndex;
      inn.nonStrikerIndex = strikerIdx;
    } else {
      inn.strikerIndex = strikerIdx;
      if (nonStrikerIdx >= 0) inn.nonStrikerIndex = nonStrikerIdx;
    }
  }

  const overSummary = nextState.overSummaries.find(
    (o) => o.innings === nextState.innings && o.overNo === ev.over,
  );
  if (overSummary) {
    overSummary.runs = inn.currentOverRuns;
    overSummary.wickets = inn.currentOverWickets;
    overSummary.legalBalls = inn.currentOverLegalCount;
  } else {
    nextState.overSummaries.push({
      innings: nextState.innings,
      overNo: ev.over,
      runs: inn.currentOverRuns,
      wickets: inn.currentOverWickets,
      legalBalls: inn.currentOverLegalCount,
      completed: false,
    });
  }

  const overCompleted = ev.legal && ev.score.legalBalls % 6 === 0;
  const inningsDone =
    ev.score.legalBalls >= 120 ||
    ev.score.wickets >= 10 ||
    (inn.inningsNo === 2 && inn.target !== null && inn.runs >= inn.target);

  if (overCompleted || inningsDone) {
    if (overCompleted && inn.currentOverRuns === 0 && inn.currentOverLegalCount === 6 && bowlerIdx >= 0) {
      inn.bowlers[bowlerIdx]!.maidens += 1;
    }
    const targetOver = nextState.overSummaries.find(
      (o) => o.innings === nextState.innings && o.overNo === ev.over,
    );
    if (targetOver) targetOver.completed = true;

    if (overCompleted && !inningsDone) {
      const tmp = inn.strikerIndex;
      inn.strikerIndex = inn.nonStrikerIndex;
      inn.nonStrikerIndex = tmp;
      inn.bowlerIndex = (inn.bowlerIndex + 1) % inn.bowlers.length;
      inn.currentOverAttempts = 0;
      inn.currentOverRuns = 0;
      inn.currentOverWickets = 0;
      inn.currentOverLegalCount = 0;
    }
  }

  const overs = formatOvers(inn.legalBalls);
  const crr = computeRunRate(inn.runs, inn.legalBalls) ?? '0.00';
  const reqRate = computeRequiredRate(inn.target, inn.runs, inn.legalBalls);

  const nextMatch: MatchSummary = {
    ...prevMatch,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    overs,
    crr,
    reqRate,
    lastSeq: ev.seq,
    nextPrediction: deriveNextPredictionFromState(nextState),
  };

  return { nextState, nextMatch, needsSnapshotSync: inningsDone };
}
