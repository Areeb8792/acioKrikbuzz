import crypto from 'node:crypto';
import type { Pool } from 'pg';
import type { CommentaryEvent } from '@krikbuzz/contracts';
import type { BallCommentaryFacts, LlmProvider } from './provider.js';

export interface CommentaryWorkerOptions {
  pollIntervalMs?: number;
  maxAttempts?: number;
  cacheEquivalentFacts?: boolean;
  onCommentaryReady: (event: CommentaryEvent) => void;
}

export function computeFactHash(facts: BallCommentaryFacts): string {
  const overNum = Number(facts.overs.split('.')[0] ?? 0) + 1;
  const phase = overNum <= 6 ? 'pp' : overNum <= 15 ? 'mid' : 'death';
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        innings: facts.innings,
        phase,
        batter: facts.batter,
        bowler: facts.bowler,
        batRuns: facts.batRuns,
        extrasType: facts.extrasType,
        wicket: facts.wicket,
        wicketKind: facts.wicketKind,
        isFreeHit: facts.isFreeHit,
      }),
    )
    .digest('hex');
}

export function validateCommentaryLine(text: string, facts: BallCommentaryFacts): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 180) return false;
  // Ensure any multi-digit numbers mentioned exist in the delivery facts (prevents fabricated scores)
  const nums = clean.match(/\b\d+\b/g) ?? [];
  const allowedNums = new Set([
    String(facts.runs),
    String(facts.batRuns),
    String(facts.extras),
    String(facts.scoreRuns),
    String(facts.scoreWickets),
    ...facts.overs.split('.'),
  ]);
  for (const n of nums) {
    if (!allowedNums.has(n)) return false;
  }
  return true;
}

export class CommentaryWorker {
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private processing = false;

  private readonly pollIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly cacheEquivalentFacts: boolean;

  constructor(
    private readonly pool: Pool,
    private readonly provider: LlmProvider,
    private readonly options: CommentaryWorkerOptions,
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 600;
    this.maxAttempts = options.maxAttempts ?? 4;
    this.cacheEquivalentFacts = options.cacheEquivalentFacts ?? true;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.scheduleNext(400);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const deadline = Date.now() + 4000;
    while (this.processing && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.runCycle();
    }, delayMs);
  }

  private async runCycle(): Promise<void> {
    if (this.stopped || this.processing) return;
    this.processing = true;
    try {
      await this.processNextBatch(2);
    } catch {
      // Non-fatal; retry on next poll
    } finally {
      this.processing = false;
      this.scheduleNext(this.pollIntervalMs);
    }
  }

  async processNextBatch(limit = 2): Promise<number> {
    if (!this.provider.isConfigured()) {
      return 0;
    }

    // Claim jobs with lease and recover stale leases
    const claimed = await this.pool.query<{
      id: string;
      match_id: string;
      seq: number;
      attempts: number;
      payload_json: BallCommentaryFacts;
    }>(
      `UPDATE ai_jobs
       SET state = 'leased',
           lease_until = now() + interval '20 seconds',
           attempts = attempts + 1,
           updated_at = now()
       WHERE id IN (
         SELECT id FROM ai_jobs
         WHERE task = 'commentary'
           AND (
             state = 'pending'
             OR (state = 'leased' AND lease_until < now())
           )
         ORDER BY seq ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, match_id, seq, attempts, payload_json`,
      [limit],
    );

    if (claimed.rows.length === 0) return 0;

    let completed = 0;
    await Promise.all(
      claimed.rows.map(async (job) => {
        const facts = job.payload_json;
        const factHash = computeFactHash(facts);

        try {
          let finalText: string | null = null;
          let source: 'ai' | 'cached_ai' = 'ai';
          let model: string | undefined;
          let promptTokens: number | undefined;
          let outputTokens: number | undefined;

          if (this.cacheEquivalentFacts) {
            const cached = await this.pool.query<{ text: string; model: string | null }>(
              `SELECT text, model FROM ball_commentary
               WHERE fact_hash = $1 AND source = 'ai'
               ORDER BY generated_at DESC LIMIT 1`,
              [factHash],
            );
            if (cached.rows[0]) {
              finalText = cached.rows[0].text;
              model = cached.rows[0].model ?? undefined;
              source = 'cached_ai';
            }
          }

          if (!finalText) {
            const generated = await this.provider.generateCommentary(facts);
            if (!validateCommentaryLine(generated.value, facts)) {
              throw new Error('Generated commentary failed factual grounding check');
            }
            finalText = generated.value;
            model = generated.model;
            promptTokens = generated.promptTokens;
            outputTokens = generated.outputTokens;
          }

          const nowIso = new Date().toISOString();
          await this.pool.query(
            `INSERT INTO ball_commentary (
              match_id, seq, cycle, fact_hash, text, source, model, prompt_tokens, output_tokens, generated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT (match_id, seq) DO NOTHING`,
            [
              job.match_id,
              Number(job.seq),
              facts.cycle,
              factHash,
              finalText,
              source,
              model ?? null,
              promptTokens ?? null,
              outputTokens ?? null,
              nowIso,
            ],
          );

          await this.pool.query(
            `UPDATE ai_jobs SET state = 'done', lease_until = NULL, updated_at = now() WHERE id = $1`,
            [job.id],
          );

          this.options.onCommentaryReady({
            type: 'commentary',
            matchId: job.match_id,
            ballSeq: Number(job.seq),
            cycle: facts.cycle,
            text: finalText,
            source,
            model,
            generatedAt: nowIso,
          });
          completed += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const nextState = job.attempts >= this.maxAttempts ? 'dead' : 'pending';
          await this.pool.query(
            `UPDATE ai_jobs
             SET state = $2, lease_until = NULL, last_error = $3, updated_at = now()
             WHERE id = $1`,
            [job.id, nextState, msg.slice(0, 300)],
          );
        }
      }),
    );

    return completed;
  }
}
