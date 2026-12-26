import { describe, expect, it } from 'vitest';
import { createLlmProviderFromConfig } from '../../apps/server/src/app.js';
import { loadConfig, type ServerConfig } from '../../apps/server/src/config.js';
import { RollingRateLimiter } from '../../apps/server/src/api/chatRoutes.js';

describe('Phase 8 Production Security Guardrails', () => {
  it('forbids FakeTestProvider when NODE_ENV=production', () => {
    const prodFakeConfig: ServerConfig = {
      nodeEnv: 'production',
      port: 3001,
      publicOrigin: 'https://krikbuzz.example.com',
      databaseUrl: 'postgresql://user:pass@host/db',
      testDatabaseUrl: 'postgresql://user:pass@host/test',
      jwtSecret: 'a-very-strong-random-production-secret-32-chars',
      jwtExpiresIn: '7d',
      demoIntervalMs: 2000,
      simulatorEnabled: true,
      llmProvider: 'fake',
      llmApiKey: '',
      llmModel: 'gemini-3.5-flash-lite',
      llmModerationModel: 'gemini-3.5-flash-lite',
      llmAskModel: 'gemini-3.8-flash',
      llmTimeoutMs: 8000,
      aiCommentaryEnabled: true,
      aiCacheEquivalentFacts: true,
      aiCommentaryRpmLimit: 10,
      adminBootstrapEmail: undefined,
      adminBootstrapPassword: undefined,
      adminBootstrapName: 'Admin',
    };

    expect(() => createLlmProviderFromConfig(prodFakeConfig)).toThrow(
      /FakeTestProvider cannot be enabled when NODE_ENV=production/,
    );
  });

  it('rejects weak or placeholder JWT_SECRET in production', () => {
    const prevEnv = { ...process.env };
    try {
      process.env.NODE_ENV = 'production';
      process.env.DATABASE_URL = 'postgresql://user:pass@host/db';
      process.env.JWT_SECRET = 'dev-only-krikbuzz-local-jwt-secret-change';
      process.env.LLM_PROVIDER = 'gemini';
      expect(() => loadConfig()).toThrow(/Production JWT_SECRET/);
    } finally {
      process.env = prevEnv;
    }
  });

  it('bounds RollingRateLimiter memory and enforces 5/10s window', () => {
    const limiter = new RollingRateLimiter(5, 10000, 3);
    const t0 = 100000;
    for (let i = 0; i < 5; i++) {
      expect(limiter.consume('user-1', t0 + i * 100).allowed).toBe(true);
    }
    expect(limiter.consume('user-1', t0 + 600).allowed).toBe(false);
    // After 10s window passes, next attempt succeeds and stale keys prune when maxKeys reached
    expect(limiter.consume('user-2', t0 + 15000).allowed).toBe(true);
    expect(limiter.consume('user-3', t0 + 15000).allowed).toBe(true);
    expect(limiter.consume('user-4', t0 + 15000).allowed).toBe(true);
    expect(limiter.consume('user-1', t0 + 15000).allowed).toBe(true);
  });
});
