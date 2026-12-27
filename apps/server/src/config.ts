import dotenv from 'dotenv';
import path from 'node:path';

const rootEnvPath = path.resolve(import.meta.dirname, '../../../.env');
dotenv.config({ path: rootEnvPath });
dotenv.config();

export interface ServerConfig {
  nodeEnv: string;
  port: number;
  publicOrigin: string;
  databaseUrl: string;
  testDatabaseUrl: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  demoIntervalMs: number;
  simulatorEnabled: boolean;
  llmProvider: 'gemini' | 'fake';
  llmApiKey: string;
  llmModel: string;
  llmModerationModel: string;
  llmAskModel: string;
  llmTimeoutMs: number;
  aiCommentaryEnabled: boolean;
  aiCacheEquivalentFacts: boolean;
  aiCommentaryRpmLimit: number;
  aiCommentaryDailyLimit?: number | undefined;
  aiCommentaryBatchSize: number;
  adminBootstrapEmail: string | undefined;
  adminBootstrapPassword: string | undefined;
  adminBootstrapName: string;
  cricketDataApiKey?: string | undefined;
  redisUrl?: string | undefined;
  vapidPublicKey?: string | undefined;
  vapidPrivateKey?: string | undefined;
  vapidSubject?: string | undefined;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function loadConfig(): ServerConfig {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const databaseUrl = process.env.DATABASE_URL ?? '';
  const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? databaseUrl;
  const jwtSecret =
    process.env.JWT_SECRET ??
    (nodeEnv === 'test' ? 'test-only-jwt-secret-32-characters-minimum' : '');

  if (!jwtSecret || jwtSecret.length < 16) {
    throw new Error('JWT_SECRET must be set and at least 16 characters long');
  }

  const rawProvider = process.env.LLM_PROVIDER === 'fake' ? 'fake' : 'gemini';

  if (nodeEnv === 'production') {
    if (
      jwtSecret.length < 32 ||
      jwtSecret.includes('dev-only') ||
      jwtSecret.includes('replace-with') ||
      jwtSecret.includes('test-only')
    ) {
      throw new Error('Production JWT_SECRET must be a strong random secret (>= 32 chars)');
    }
    if (!databaseUrl) {
      throw new Error('Production DATABASE_URL must be configured');
    }
    if (rawProvider === 'fake') {
      throw new Error('LLM_PROVIDER=fake is forbidden when NODE_ENV=production');
    }
  }

  return {
    nodeEnv,
    port: parsePositiveInt(process.env.PORT, 3001),
    publicOrigin: process.env.PUBLIC_ORIGIN ?? 'http://localhost:5173',
    databaseUrl,
    testDatabaseUrl,
    jwtSecret,
    jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
    demoIntervalMs: Math.min(3000, Math.max(250, parsePositiveInt(process.env.DEMO_INTERVAL_MS, 2000))),
    simulatorEnabled: (process.env.SIMULATOR_ENABLED ?? 'true') !== 'false',
    llmProvider: rawProvider,
    llmApiKey: process.env.LLM_API_KEY ?? '',
    llmModel: process.env.LLM_MODEL ?? 'gemini-3.5-flash-lite',
    llmModerationModel: process.env.LLM_MODERATION_MODEL ?? 'gemini-3.5-flash-lite',
    llmAskModel: process.env.LLM_ASK_MODEL ?? 'gemini-3.8-flash',
    llmTimeoutMs: parsePositiveInt(process.env.LLM_TIMEOUT_MS, 15000),
    aiCommentaryEnabled: (process.env.AI_COMMENTARY_ENABLED ?? 'true') !== 'false',
    aiCacheEquivalentFacts: (process.env.AI_CACHE_EQUIVALENT_FACTS ?? 'true') !== 'false',
    aiCommentaryRpmLimit: parsePositiveInt(process.env.AI_COMMENTARY_RPM_LIMIT, 10),
    aiCommentaryDailyLimit: parsePositiveInt(process.env.AI_COMMENTARY_DAILY_LIMIT, 300),
    aiCommentaryBatchSize: Math.min(8, parsePositiveInt(process.env.AI_COMMENTARY_BATCH_SIZE, 8)),
    adminBootstrapEmail: process.env.ADMIN_BOOTSTRAP_EMAIL,
    adminBootstrapPassword: process.env.ADMIN_BOOTSTRAP_PASSWORD,
    adminBootstrapName: process.env.ADMIN_BOOTSTRAP_NAME ?? 'Match Referee',
    cricketDataApiKey: process.env.CRICKETDATA_API_KEY,
    redisUrl: process.env.REDIS_URL,
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY,
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY,
    vapidSubject: process.env.VAPID_SUBJECT,
  };
}
