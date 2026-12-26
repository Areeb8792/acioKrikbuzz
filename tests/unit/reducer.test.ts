import { describe, expect, it } from 'vitest';
import { computeRunRate, formatOvers } from '@krikbuzz/contracts';
import {
  applyDelivery,
  createInitialMatchState,
  createSeededOutcomePicker,
  type DeliveryOutcome,
} from '../../apps/server/src/cricket/reducer.js';

describe('Pure Cricket Reducer', () => {
  it('passes exact Phase 1 scoring fixture: 1, wide, 4, dot, noball, 2, dot, 1 => 10 runs, 8 attempts, 6 legal, 1.0 overs, 10.00 CRR', () => {
    let state = createInitialMatchState(1);
    const seqOutcomes: DeliveryOutcome[] = [
      { kind: 'run', batRuns: 1 },
      { kind: 'wide' },
      { kind: 'run', batRuns: 4 },
      { kind: 'run', batRuns: 0 },
      { kind: 'noball', batRuns: 0 },
      { kind: 'run', batRuns: 2 },
      { kind: 'run', batRuns: 0 },
      { kind: 'run', batRuns: 1 },
    ];

    let lastBall = null;
    for (let i = 0; i < seqOutcomes.length; i++) {
      const res = applyDelivery(state, seqOutcomes[i]!, i + 1, 'demo');
      state = res.nextState;
      lastBall = res.ballEvent;
    }

    expect(lastBall).not.toBeNull();
    expect(lastBall!.score.runs).toBe(10);
    expect(lastBall!.score.legalBalls).toBe(6);
    expect(lastBall!.score.overs).toBe('1.0');
    expect(formatOvers(state.inningsState.legalBalls)).toBe('1.0');
    expect(computeRunRate(state.inningsState.runs, state.inningsState.legalBalls)).toBe('10.00');
    expect(state.inningsState.extrasWide).toBe(1);
    expect(state.inningsState.extrasNoball).toBe(1);

    const batSum = state.inningsState.batters.reduce((acc, b) => acc + b.runs, 0);
    expect(batSum + state.inningsState.extrasWide + state.inningsState.extrasNoball).toBe(10);
  });

  it('handles wickets, free hits, and wide preserving free hit', () => {
    let state = createInitialMatchState(1);
    // 1. No ball sets free hit
    let step = applyDelivery(state, { kind: 'noball', batRuns: 0 }, 1, 'demo');
    state = step.nextState;
    expect(state.inningsState.isFreeHit).toBe(true);

    // 2. Wide preserves free hit and does not rotate strike
    const strikerBeforeWide = state.inningsState.strikerIndex;
    step = applyDelivery(state, { kind: 'wide' }, 2, 'demo');
    state = step.nextState;
    expect(state.inningsState.isFreeHit).toBe(true);
    expect(state.inningsState.strikerIndex).toBe(strikerBeforeWide);

    // 3. Wicket attempt on free hit cannot dismiss batter
    step = applyDelivery(state, { kind: 'wicket', wicketKind: 'bowled' }, 3, 'demo');
    state = step.nextState;
    expect(step.ballEvent.wicket).toBe(false);
    expect(state.inningsState.wickets).toBe(0);
    expect(state.inningsState.isFreeHit).toBe(false);

    // 4. Normal wicket dismisses striker and brings in next batter
    const outBatter = state.inningsState.batters[state.inningsState.strikerIndex]!.name;
    step = applyDelivery(state, { kind: 'wicket', wicketKind: 'caught' }, 4, 'demo');
    state = step.nextState;
    expect(step.ballEvent.wicket).toBe(true);
    expect(step.ballEvent.dismissedBatter).toBe(outBatter);
    expect(state.inningsState.wickets).toBe(1);
    expect(state.inningsState.fallOfWickets).toHaveLength(1);
  });

  it('awards maiden only when 6 legal balls concede zero total runs', () => {
    let state = createInitialMatchState(1);
    for (let i = 1; i <= 6; i++) {
      const step = applyDelivery(state, { kind: 'run', batRuns: 0 }, i, 'demo');
      state = step.nextState;
    }
    expect(state.inningsState.bowlers[0]!.maidens).toBe(1);
    expect(state.inningsState.bowlerIndex).toBe(1);
  });

  it('handles innings crossover, chase won on wide, and last-ball tie with cycle increment', () => {
    // Part A: Chase won on wide
    let state = createInitialMatchState(1);
    // All out in innings 1 after 10 wickets with 12 runs
    for (let i = 1; i <= 2; i++) {
      state = applyDelivery(state, { kind: 'run', batRuns: 6 }, i, 'demo').nextState;
    }
    let seq = 3;
    for (let w = 1; w <= 10; w++) {
      const step = applyDelivery(state, { kind: 'wicket', wicketKind: 'bowled' }, seq++, 'demo');
      state = step.nextState;
      if (w === 10) {
        expect(step.inningsEnded?.innings).toBe(1);
        expect(step.inningsEnded?.target).toBe(13);
      }
    }
    expect(state.innings).toBe(2);
    expect(state.inningsState.target).toBe(13);

    // Score 12 in innings 2 then win on a wide
    state = applyDelivery(state, { kind: 'run', batRuns: 6 }, seq++, 'demo').nextState;
    state = applyDelivery(state, { kind: 'run', batRuns: 6 }, seq++, 'demo').nextState;
    const winStep = applyDelivery(state, { kind: 'wide' }, seq++, 'demo');
    expect(winStep.ballEvent.score.runs).toBe(13);
    expect(winStep.inningsEnded?.resultText).toContain('AUS won by 10 wickets');
    expect(winStep.matchReset?.newCycle).toBe(2);
    expect(winStep.nextState.cycle).toBe(2);
    expect(winStep.nextState.innings).toBe(1);

    // Part B: Last-ball tie after 120 legal balls
    let tieState = createInitialMatchState(1);
    let tSeq = 1;
    // Innings 1: 120 dots -> 0/0, target = 1
    for (let b = 0; b < 120; b++) {
      tieState = applyDelivery(tieState, { kind: 'run', batRuns: 0 }, tSeq++, 'demo').nextState;
    }
    expect(tieState.innings).toBe(2);
    expect(tieState.inningsState.target).toBe(1);
    // Innings 2: 120 dots -> 0/0 => tie
    let tieEnd = null;
    for (let b = 0; b < 120; b++) {
      const res = applyDelivery(tieState, { kind: 'run', batRuns: 0 }, tSeq++, 'demo');
      tieState = res.nextState;
      tieEnd = res;
    }
    expect(tieEnd?.inningsEnded?.resultText).toContain('Match tied');
    expect(tieEnd?.matchReset?.newCycle).toBe(2);
  });

  it('maintains bat + extras == team total across a seeded multi-over simulation', () => {
    let state = createInitialMatchState(1);
    const picker = createSeededOutcomePicker(42);
    for (let seq = 1; seq <= 250; seq++) {
      const res = applyDelivery(state, picker(), seq, 'demo');
      state = res.nextState;
      const inn = state.inningsState;
      const batSum = inn.batters.reduce((acc, b) => acc + b.runs, 0);
      expect(batSum + inn.extrasWide + inn.extrasNoball).toBe(inn.runs);
    }
  });
});
