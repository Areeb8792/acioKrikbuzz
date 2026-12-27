import { z } from 'zod';

export {
  summarizePartnerships,
  type PartnershipDeliveryInput,
  type PartnershipStand,
  type PartnershipSummary,
  type SummarizePartnershipsOptions,
} from './partnerships.js';

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const UserRoleSchema = z.enum(['fan', 'admin']);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserPublicSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  name: z.string().min(1),
  role: UserRoleSchema,
});
export type UserPublic = z.infer<typeof UserPublicSchema>;

export const SignupRequestSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(80),
});
export type SignupRequest = z.infer<typeof SignupRequestSchema>;

export const LoginRequestSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const AuthResponseSchema = z.object({
  token: z.string().min(1),
  user: UserPublicSchema,
});
export type AuthResponse = z.infer<typeof AuthResponseSchema>;

export const PREDICTION_BUCKETS = ['0-5', '6-10', '11+'] as const;
export const PredictionBucketSchema = z.enum(PREDICTION_BUCKETS);
export type PredictionBucket = z.infer<typeof PredictionBucketSchema>;

export const CreatePredictionRequestSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  bucket: PredictionBucketSchema,
  cycle: z.number().int().min(1).optional(),
});
export type CreatePredictionRequest = z.infer<typeof CreatePredictionRequestSchema>;

export const ExtrasTypeSchema = z.enum(['none', 'wide', 'noball']);
export type ExtrasType = z.infer<typeof ExtrasTypeSchema>;

export const WicketKindSchema = z.enum(['bowled', 'caught']);
export type WicketKind = z.infer<typeof WicketKindSchema>;

export const ScoreSnapshotSchema = z.object({
  runs: z.number().int().min(0),
  wickets: z.number().int().min(0).max(10),
  legalBalls: z.number().int().min(0).max(120),
  overs: z.string(),
});
export type ScoreSnapshot = z.infer<typeof ScoreSnapshotSchema>;

export const BallEventSchema = z.object({
  type: z.literal('ball'),
  matchId: z.string().min(1),
  seq: z.number().int().positive(),
  cycle: z.number().int().positive(),
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  ball: z.number().int().min(1),
  legal: z.boolean(),
  batter: z.string().min(1),
  nonStriker: z.string().min(1).optional(),
  bowler: z.string().min(1),
  runs: z.number().int().min(0),
  batRuns: z.number().int().min(0).optional(),
  extras: z.number().int().min(0),
  extrasType: ExtrasTypeSchema.optional(),
  wicket: z.boolean(),
  wicketKind: WicketKindSchema.nullable().optional(),
  dismissedBatter: z.string().nullable().optional(),
  isFreeHit: z.boolean().optional(),
  score: ScoreSnapshotSchema,
  provisionalCommentary: z.string().optional(),
  commentary: z.string().nullable().optional(),
  commentarySource: z.enum(['ai', 'cached_ai', 'provisional']).nullable().optional(),
  committedAt: z.string().optional(),
  emittedAt: z.string().optional(),
});
export type BallEvent = z.infer<typeof BallEventSchema>;

export const BallsResponseSchema = z.object({
  balls: z.array(BallEventSchema),
});
export type BallsResponse = z.infer<typeof BallsResponseSchema>;

export const CommentaryEventSchema = z.object({
  type: z.literal('commentary'),
  matchId: z.string().min(1),
  ballSeq: z.number().int().positive(),
  cycle: z.number().int().positive(),
  text: z.string().min(1),
  source: z.enum(['ai', 'cached_ai', 'provisional']),
  model: z.string().optional(),
  generatedAt: z.string(),
});
export type CommentaryEvent = z.infer<typeof CommentaryEventSchema>;

export const ChatRequestSchema = z.object({
  text: z.string().trim().min(1).max(400),
  clientNonce: z.string().trim().min(1).max(64).optional(),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export const ChatEventSchema = z.object({
  type: z.literal('chat'),
  matchId: z.string().min(1),
  messageId: z.string().uuid(),
  userId: z.string().uuid(),
  userName: z.string().min(1),
  text: z.string().min(1),
  createdAt: z.string(),
  clientNonce: z.string().optional(),
});
export type ChatEvent = z.infer<typeof ChatEventSchema>;

export const LeaderboardEntrySchema = z.object({
  rank: z.number().int().positive(),
  userId: z.string().uuid(),
  name: z.string().min(1),
  points: z.number().int().min(0),
  exactHits: z.number().int().min(0),
  adjacentHits: z.number().int().min(0),
  settledCount: z.number().int().min(0),
});
export type LeaderboardEntry = z.infer<typeof LeaderboardEntrySchema>;

export const LeaderboardResponseSchema = z.object({
  matchId: z.string().min(1),
  version: z.number().int().min(0),
  scope: z.string(),
  entries: z.array(LeaderboardEntrySchema),
});
export type LeaderboardResponse = z.infer<typeof LeaderboardResponseSchema>;

export const LeaderboardEventSchema = z.object({
  type: z.literal('leaderboard'),
  matchId: z.string().min(1),
  version: z.number().int().min(0),
  entries: z.array(LeaderboardEntrySchema),
});
export type LeaderboardEvent = z.infer<typeof LeaderboardEventSchema>;

export const InningsEndEventSchema = z.object({
  type: z.literal('innings_end'),
  matchId: z.string().min(1),
  cycle: z.number().int().positive(),
  innings: z.number().int().min(1).max(2),
  runs: z.number().int().min(0),
  wickets: z.number().int().min(0).max(10),
  legalBalls: z.number().int().min(0).max(120),
  target: z.number().int().positive().nullable(),
  resultText: z.string().nullable(),
});
export type InningsEndEvent = z.infer<typeof InningsEndEventSchema>;

export const MatchResetEventSchema = z.object({
  type: z.literal('match_reset'),
  matchId: z.string().min(1),
  previousCycle: z.number().int().positive(),
  newCycle: z.number().int().positive(),
  previousResult: z.string(),
  lastSeq: z.number().int().min(0),
});
export type MatchResetEvent = z.infer<typeof MatchResetEventSchema>;

export const InningsSummaryEventSchema = z.object({
  type: z.literal('innings_summary'),
  matchId: z.string().min(1),
  cycle: z.number().int().positive(),
  innings: z.number().int().min(1).max(2),
  highlights: z.array(
    z.object({
      text: z.string().min(1),
      over: z.number().int().positive().optional(),
      ballSeq: z.number().int().positive().optional(),
    }),
  ),
  model: z.string().optional(),
});
export type InningsSummaryEvent = z.infer<typeof InningsSummaryEventSchema>;

export const WsServerEventSchema = z.discriminatedUnion('type', [
  BallEventSchema,
  CommentaryEventSchema,
  ChatEventSchema,
  LeaderboardEventSchema,
  InningsEndEventSchema,
  MatchResetEventSchema,
  InningsSummaryEventSchema,
]);
export type WsServerEvent = z.infer<typeof WsServerEventSchema>;

export const AskRequestSchema = z.object({
  question: z.string().trim().min(1).max(300),
});
export type AskRequest = z.infer<typeof AskRequestSchema>;

export const AskResponseSchema = z.object({
  answer: z.string().min(1),
  scope: z
    .object({
      matchId: z.string(),
      cycle: z.number().int().positive(),
      innings: z.number().int().min(1).max(2).nullable(),
      asOfSeq: z.number().int().min(0),
    })
    .optional(),
  citations: z.array(z.number().int().positive()).optional(),
  grounded: z.boolean().optional(),
});
export type AskResponse = z.infer<typeof AskResponseSchema>;

export const SimulateOutcomeSchema = z.enum([
  'dot',
  '1',
  '2',
  '3',
  '4',
  '6',
  'wide',
  'noball',
  'wicket',
]);
export type SimulateOutcome = z.infer<typeof SimulateOutcomeSchema>;

export const SimulateRequestSchema = z.object({
  action: z.enum(['step']).default('step'),
  outcome: SimulateOutcomeSchema.optional(),
});
export type SimulateRequest = z.infer<typeof SimulateRequestSchema>;

export const NextPredictionWindowSchema = z.object({
  cycle: z.number().int().positive(),
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  lockReason: z.enum(['open', 'no_further_over']),
});
export type NextPredictionWindow = z.infer<typeof NextPredictionWindowSchema>;

export const MatchSummarySchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  format: z.string().min(1),
  status: z.enum(['live', 'innings_break', 'completed']),
  cycle: z.number().int().positive(),
  innings: z.number().int().min(1).max(2),
  battingTeam: z.string().min(1),
  bowlingTeam: z.string().min(1),
  battingCode: z.string().min(1),
  bowlingCode: z.string().min(1),
  runs: z.number().int().min(0),
  wickets: z.number().int().min(0).max(10),
  legalBalls: z.number().int().min(0).max(120),
  overs: z.string(),
  crr: z.string(),
  target: z.number().int().positive().nullable(),
  reqRate: z.string().nullable(),
  lastSeq: z.number().int().min(0),
  lastResult: z.string().nullable(),
  nextPrediction: NextPredictionWindowSchema.nullable(),
});
export type MatchSummary = z.infer<typeof MatchSummarySchema>;

export function parseNonNegativeSeq(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return 0;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) return null;
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < 0) return null;
  return num;
}

export function formatOvers(legalBalls: number): string {
  const completed = Math.floor(legalBalls / 6);
  const rem = legalBalls % 6;
  return `${completed}.${rem}`;
}

export function computeRunRate(runs: number, legalBalls: number): string | null {
  if (legalBalls <= 0) return null;
  return ((runs * 6) / legalBalls).toFixed(2);
}

export function computeRequiredRate(
  target: number | null,
  runs: number,
  legalBalls: number,
): string | null {
  if (target === null) return null;
  const remainingRuns = Math.max(0, target - runs);
  const remainingBalls = Math.max(0, 120 - legalBalls);
  if (remainingBalls === 0) return remainingRuns === 0 ? '0.00' : null;
  return ((remainingRuns * 6) / remainingBalls).toFixed(2);
}

export function bucketForRuns(runs: number): PredictionBucket {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function scorePredictionBucket(
  predicted: PredictionBucket,
  actualRuns: number,
): { points: 0 | 3 | 10; actualBucket: PredictionBucket } {
  const actualBucket = bucketForRuns(actualRuns);
  const idxPred = PREDICTION_BUCKETS.indexOf(predicted);
  const idxActual = PREDICTION_BUCKETS.indexOf(actualBucket);
  const dist = Math.abs(idxPred - idxActual);
  const points: 0 | 3 | 10 = dist === 0 ? 10 : dist === 1 ? 3 : 0;
  return { points, actualBucket };
}
