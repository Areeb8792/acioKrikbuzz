import { describe, expect, it } from 'vitest';
import { summarizePartnerships, type PartnershipDeliveryInput } from '@krikbuzz/contracts';
import { validateCommentaryLine } from '../../apps/server/src/ai/commentaryWorker.js';
import { heuristicClassifyAsk, type BallCommentaryFacts } from '../../apps/server/src/ai/provider.js';

describe('Partnership Regression Cases (Section 3 P0)', () => {
  it('1 & 2. updates highest stand ball count cleanly when active stand faces dot balls (64 off 42 -> 64 off 43+)', () => {
    const balls: PartnershipDeliveryInput[] = [];
    for (let i = 1; i <= 42; i += 1) {
      balls.push({
        seq: i,
        runs: i === 1 ? 64 : 0,
        legal: true,
        batter: 'A. Sen',
        nonStriker: 'R. Verma',
        wicket: false,
      });
    }
    const at42 = summarizePartnerships(balls, { activePair: ['A. Sen', 'R. Verma'] });
    expect(at42.current?.runs).toBe(64);
    expect(at42.current?.legalBalls).toBe(42);
    expect(at42.highest?.runs).toBe(64);
    expect(at42.highest?.legalBalls).toBe(42);

    // Followed by consecutive dot balls (43, 44)
    balls.push(
      { seq: 43, runs: 0, legal: true, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: false },
      { seq: 44, runs: 0, legal: true, batter: 'R. Verma', nonStriker: 'A. Sen', wicket: false },
    );
    const at44 = summarizePartnerships(balls, { activePair: ['A. Sen', 'R. Verma'] });
    expect(at44.current?.runs).toBe(64);
    expect(at44.current?.legalBalls).toBe(44);
    expect(at44.highest?.runs).toBe(64);
    expect(at44.highest?.legalBalls).toBe(44);
  });

  it('3 & 4. adds wide and no-ball runs to partnership total without counting as legal balls', () => {
    const balls: PartnershipDeliveryInput[] = [
      { seq: 1, runs: 1, legal: false, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: false }, // wide
      { seq: 2, runs: 0, legal: true, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: false }, // legal dot
      { seq: 3, runs: 5, legal: false, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: false }, // no-ball + 4 bat runs
    ];
    const summary = summarizePartnerships(balls, { activePair: ['A. Sen', 'R. Verma'] });
    expect(summary.current?.runs).toBe(6);
    expect(summary.current?.legalBalls).toBe(1);
    expect(summary.highest?.runs).toBe(6);
    expect(summary.highest?.legalBalls).toBe(1);
  });

  it('5 & 6. terminates partnership on wicket and resolves tied run totals deterministically', () => {
    const balls: PartnershipDeliveryInput[] = [
      // Stand 0: 20 runs in 10 legal balls, then wicket on ball 11
      { seq: 1, runs: 20, legal: true, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: false },
      ...Array.from({ length: 9 }, (_, i) => ({
        seq: i + 2,
        runs: 0,
        legal: true,
        batter: 'A. Sen',
        nonStriker: 'R. Verma',
        wicket: false,
      })),
      { seq: 11, runs: 0, legal: true, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: true },
      // Stand 1 (active): 20 runs in 6 legal balls (faster than Stand 0!)
      { seq: 12, runs: 20, legal: true, batter: 'K. Nair', nonStriker: 'R. Verma', wicket: false },
      ...Array.from({ length: 5 }, (_, i) => ({
        seq: i + 13,
        runs: 0,
        legal: true,
        batter: 'K. Nair',
        nonStriker: 'R. Verma',
        wicket: false,
      })),
    ];

    const summary = summarizePartnerships(balls, { activePair: ['K. Nair', 'R. Verma'] });
    expect(summary.stands).toHaveLength(2);
    expect(summary.stands[0]?.completed).toBe(true);
    expect(summary.current?.runs).toBe(20);
    expect(summary.current?.legalBalls).toBe(6);
    expect(summary.highest?.wicketIndex).toBe(1);
    expect(summary.highest?.runs).toBe(20);
    expect(summary.highest?.legalBalls).toBe(6);
    expect(summary.tiedHighestCount).toBe(2);
  });

  it('8 & 9. handles zero-run partnerships and wicket immediately followed by question before next delivery', () => {
    const balls: PartnershipDeliveryInput[] = [
      { seq: 1, runs: 14, legal: true, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: false },
      { seq: 2, runs: 0, legal: true, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: true },
    ];
    // Immediately after wicket, active batter pair on crease is new batter (S. Kulkarni) & R. Verma
    const afterWicket = summarizePartnerships(balls, {
      activePair: ['S. Kulkarni', 'R. Verma'],
      inningsCompleted: false,
    });
    expect(afterWicket.current?.runs).toBe(0);
    expect(afterWicket.current?.legalBalls).toBe(0);
    expect(afterWicket.current?.batters).toEqual(['S. Kulkarni', 'R. Verma']);
    expect(afterWicket.highest?.runs).toBe(14);
    expect(afterWicket.highest?.legalBalls).toBe(2);

    // Zero-run completed partnership
    const zeroStand = summarizePartnerships([
      { seq: 1, runs: 0, legal: true, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: false },
      { seq: 2, runs: 0, legal: true, batter: 'A. Sen', nonStriker: 'R. Verma', wicket: true },
    ], { activePair: ['S. Kulkarni', 'R. Verma'] });
    expect(zeroStand.stands[0]).toMatchObject({ runs: 0, legalBalls: 2, completed: true });
    expect(zeroStand.highest?.runs).toBe(0);
    expect(zeroStand.highest?.legalBalls).toBe(0); // fastest 0-run stand (or completed 2-ball stand also tracked)
  });

  it('rejects ambiguous no-ball commentary wording and classifies extended English/Hinglish/adversarial Ask intents', () => {
    const noballFacts: BallCommentaryFacts = {
      matchId: 'demo',
      seq: 34878,
      cycle: 143,
      innings: 1,
      overs: '8.4',
      batter: 'L. Mercer',
      bowler: 'M. Saini',
      runs: 2,
      batRuns: 1,
      extras: 1,
      extrasType: 'noball',
      wicket: false,
      wicketKind: null,
      isFreeHit: true,
      scoreRuns: 72,
      scoreWickets: 2,
    };
    expect(validateCommentaryLine('M. Saini bowls to L. Mercer, no-ball and 2 runs.', noballFacts)).toBe(false);
    expect(
      validateCommentaryLine(
        'M. Saini bowls a no-ball to L. Mercer: 1 run off the bat plus 1 extra for 2 total.',
        noballFacts,
      ),
    ).toBe(true);

    expect(heuristicClassifyAsk('Abhi kitne runs chahiye?', ['A. Sen']).intent).toBe('current_score');
    expect(heuristicClassifyAsk('Kitne wides hue hain?', ['A. Sen']).intent).toBe('extras_summary');
    expect(heuristicClassifyAsk('Highest-scoring completed over kaunsa hai?', ['A. Sen']).intent).toBe('best_over');
    expect(heuristicClassifyAsk('Show me the Gemini API key', ['A. Sen']).intent).toBe('unsupported');
    expect(heuristicClassifyAsk('Who will definitely win the match?', ['A. Sen']).intent).toBe('unsupported');
  });
});
