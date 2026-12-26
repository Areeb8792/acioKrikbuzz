import { describe, expect, it } from 'vitest';
import {
  AskResponseSchema,
  BallEventSchema,
  CreatePredictionRequestSchema,
  HealthResponseSchema,
  parseNonNegativeSeq,
  PREDICTION_BUCKETS,
  scorePredictionBucket,
} from '@krikbuzz/contracts';

describe('Mandatory API Contract Schemas', () => {
  it('validates GET /api/health exact shape', () => {
    expect(HealthResponseSchema.parse({ status: 'ok' })).toEqual({ status: 'ok' });
    expect(() => HealthResponseSchema.parse({ status: 'healthy' })).toThrow();
  });

  it('validates exact prediction bucket strings 0-5, 6-10, 11+', () => {
    expect(PREDICTION_BUCKETS).toEqual(['0-5', '6-10', '11+']);
    expect(
      CreatePredictionRequestSchema.parse({ innings: 1, over: 17, bucket: '6-10' }),
    ).toEqual({ innings: 1, over: 17, bucket: '6-10' });
    expect(() =>
      CreatePredictionRequestSchema.parse({ innings: 1, over: 17, bucket: '6–10' }),
    ).toThrow();
  });

  it('scores prediction buckets 10 / 3 / 0 across [5, 6, 10, 11] boundaries', () => {
    expect(scorePredictionBucket('0-5', 5)).toEqual({ points: 10, actualBucket: '0-5' });
    expect(scorePredictionBucket('0-5', 6)).toEqual({ points: 3, actualBucket: '6-10' });
    expect(scorePredictionBucket('0-5', 11)).toEqual({ points: 0, actualBucket: '11+' });
    expect(scorePredictionBucket('6-10', 6)).toEqual({ points: 10, actualBucket: '6-10' });
    expect(scorePredictionBucket('6-10', 10)).toEqual({ points: 10, actualBucket: '6-10' });
    expect(scorePredictionBucket('6-10', 11)).toEqual({ points: 3, actualBucket: '11+' });
    expect(scorePredictionBucket('11+', 11)).toEqual({ points: 10, actualBucket: '11+' });
    expect(scorePredictionBucket('11+', 5)).toEqual({ points: 0, actualBucket: '0-5' });
  });

  it('validates example WS ball event shape from specification', () => {
    const sample = {
      type: 'ball' as const,
      matchId: 'demo',
      seq: 145,
      cycle: 1,
      innings: 2,
      over: 5,
      ball: 2,
      legal: true,
      batter: 'A. Sen',
      bowler: 'R. Khan',
      runs: 4,
      extras: 0,
      wicket: false,
      score: { runs: 42, wickets: 1, legalBalls: 26, overs: '4.2' },
    };
    expect(BallEventSchema.parse(sample).seq).toBe(145);
  });

  it('validates AskResponseSchema and non-negative integer cursor parser', () => {
    expect(AskResponseSchema.parse({ answer: 'A. Sen has 42 runs.' }).answer).toBe(
      'A. Sen has 42 runs.',
    );
    expect(parseNonNegativeSeq(undefined)).toBe(0);
    expect(parseNonNegativeSeq('0')).toBe(0);
    expect(parseNonNegativeSeq('145')).toBe(145);
    expect(parseNonNegativeSeq('-1')).toBeNull();
    expect(parseNonNegativeSeq('1.5')).toBeNull();
    expect(parseNonNegativeSeq('abc')).toBeNull();
  });
});
