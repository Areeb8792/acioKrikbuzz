import { describe, expect, it } from 'vitest';
import dotenv from 'dotenv';
import path from 'node:path';
import { GeminiProvider } from '../../apps/server/src/ai/provider.js';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const apiKey = process.env.LLM_API_KEY ?? '';
const hasLiveKey = Boolean(apiKey && !apiKey.includes('replace-with'));

describe.skipIf(!hasLiveKey)('Live Gemini Smoke Test (M6 Live Quota & Guardrail)', () => {
  const provider = new GeminiProvider(
    apiKey,
    process.env.LLM_MODEL ?? 'gemini-3.5-flash-lite',
    process.env.LLM_MODERATION_MODEL ?? 'gemini-3.5-flash-lite',
    process.env.LLM_ASK_MODEL ?? 'gemini-3.8-flash',
    Number(process.env.LLM_TIMEOUT_MS ?? 8000),
  );

  it('generates grounded single-line commentary and classifies cricket idiom safely', async () => {
    const comm = await provider.generateCommentary({
      matchId: 'demo',
      seq: 1,
      cycle: 1,
      innings: 1,
      overs: '0.1',
      batter: 'A. Sen',
      bowler: 'R. Khan',
      runs: 4,
      batRuns: 4,
      extras: 0,
      extrasType: 'none',
      wicket: false,
      wicketKind: null,
      isFreeHit: false,
      scoreRuns: 4,
      scoreWickets: 0,
    });
    expect(comm.value.length).toBeGreaterThan(5);
    expect(comm.value.length).toBeLessThanOrEqual(180);

    const safeMod = await provider.moderateChat('What a killer yorker by R. Khan!');
    expect(safeMod.value.decision).toBe('allow');

    const blockMod = await provider.moderateChat('You are an idiot loser, go away');
    expect(blockMod.value.decision).toBe('block');
  }, 20000);
});
