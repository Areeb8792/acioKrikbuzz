import crypto from 'node:crypto';
import type { Pool } from 'pg';
import type { CommentaryEvent } from '@krikbuzz/contracts';
import { TEAM_AUS, TEAM_IND } from '../cricket/squads.js';
import type { BallCommentaryFacts, LlmProvider } from './provider.js';

const ALL_SQUAD_NAMES = Array.from(
  new Set([...TEAM_IND.batters, ...TEAM_IND.bowlers, ...TEAM_AUS.batters, ...TEAM_AUS.bowlers]),
);

export interface CommentaryWorkerOptions {
  pollIntervalMs?: number;
  maxAttempts?: number;
  cacheEquivalentFacts?: boolean;
  rpmLimit?: number;
  batchSize?: number;
  maxBatchWaitMs?: number;
  onCommentaryReady: (event: CommentaryEvent) => void;
}

export interface CommentaryMetrics {
  aiCalls: number;
  cacheHits: number;
  aiErrors: number;
  quotaBackoffs: number;
  avgLatencyMs: number;
  batchesProcessed: number;
  avgBatchSize: number;
  totalPromptTokens: number;
  totalOutputTokens: number;
  cooldownUntil: string | null;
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
        runs: facts.runs,
        batRuns: facts.batRuns,
        extras: facts.extras,
        extrasType: facts.extrasType,
        wicket: facts.wicket,
        wicketKind: facts.wicketKind,
        isFreeHit: facts.isFreeHit,
      }),
    )
    .digest('hex');
}

const UNRECORDED_SHOT_OR_MILESTONE_RE =
  /\b(cover drive|square drive|straight drive|on drive|pull shot|hook shot|sweep|reverse sweep|scoop|uppercut|yorker|bouncer|googly|doosra|carrom|flipper|slow ball|slower ball|crowd roars|stadium|fifty|half-century|half century|century|ton|hat-trick|hat trick)\b/i;

export function validateCommentaryLine(text: string, facts: BallCommentaryFacts): boolean {
  const clean = text.trim();
  if (!clean || clean.length > 180) return false;
  const lower = clean.toLowerCase();

  // 1. Numeric grounding check
  const nums = clean.match(/\b\d+\b/g) ?? [];
  const overNum = String(Number(facts.overs.split('.')[0] ?? 0) + 1);
  const allowedNums = new Set([
    String(facts.runs),
    String(facts.batRuns),
    String(facts.extras),
    String(facts.scoreRuns),
    String(facts.scoreWickets),
    String(facts.cycle),
    String(facts.innings),
    overNum,
    ...facts.overs.split('.'),
  ]);
  for (const n of nums) {
    if (!allowedNums.has(n)) return false;
  }

  // 2. Player-name grounding: must mention batter or bowler surname, and NEVER an uninvolved player
  const batterLast = facts.batter.split(/\s+/).pop()?.toLowerCase() ?? '';
  const bowlerLast = facts.bowler.split(/\s+/).pop()?.toLowerCase() ?? '';
  if (!lower.includes(batterLast) && !lower.includes(bowlerLast)) {
    return false;
  }
  for (const p of ALL_SQUAD_NAMES) {
    if (p === facts.batter || p === facts.bowler) continue;
    const pLast = p.split(/\s+/).pop()?.toLowerCase() ?? '';
    if (pLast && new RegExp(`\\b${pLast.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(clean)) {
      return false;
    }
  }

  // 3. Semantic wicket grounding
  if (!facts.wicket) {
    if (/\b(wicket|bowled|caught|dismissed|departs|clean bowled|timber|strikes!)\b/i.test(clean)) {
      return false;
    }
    if (/\b(is out|out!|out\.)\b/i.test(clean)) {
      return false;
    }
  } else {
    if (!/\b(wicket|out|bowled|caught|dismissed)\b/i.test(clean)) {
      return false;
    }
    if (facts.wicketKind === 'bowled' && /\bcaught\b/i.test(clean)) return false;
    if (facts.wicketKind === 'caught' && /\bbowled\b/i.test(clean)) return false;
  }

  // 4. Semantic boundary & run outcome grounding
  if (facts.batRuns !== 4 && /\b(four|boundary)\b/i.test(clean)) return false;
  if (facts.batRuns !== 6 && /\b(six|maximum|clears the rope|over the ropes)\b/i.test(clean)) return false;
  if (facts.batRuns === 4 && /\b(dot ball|no run|single|two runs|three runs|six|maximum)\b/i.test(clean)) {
    return false;
  }
  if (facts.batRuns === 6 && /\b(dot ball|no run|single|two runs|three runs|four|boundary)\b/i.test(clean)) {
    return false;
  }

  // 5. Semantic extras & free-hit grounding
  if (facts.extrasType !== 'wide' && /\b(wide|wides)\b/i.test(clean)) return false;
  if (facts.extrasType !== 'noball' && /\b(no-ball|no ball|noball)\b/i.test(clean)) return false;
  if (facts.extrasType === 'wide' && !/\bwide\b/i.test(clean)) return false;
  if (facts.extrasType === 'noball' && !/\b(no-ball|no ball|noball)\b/i.test(clean)) return false;
  if (!facts.isFreeHit && facts.extrasType !== 'noball' && /\bfree hit\b/i.test(clean)) {
    return false;
  }

  // 6. Reject fabricated shot types, delivery styles, or crowd/milestone claims
  if (UNRECORDED_SHOT_OR_MILESTONE_RE.test(clean)) return false;

  return true;
}

export class CommentaryWorker {
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private processing = false;
  private recentCallTimestamps: number[] = [];
  private cooldownUntilMs = 0;
  private consecutive429s = 0;
  private totalLatencyMs = 0;
  private totalBatchItems = 0;

  private readonly pollIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly cacheEquivalentFacts: boolean;
  private readonly rpmLimit: number;
  private readonly batchSize: number;
  private readonly maxBatchWaitMs: number;

  public readonly metrics: CommentaryMetrics = {
    aiCalls: 0,
    cacheHits: 0,
    aiErrors: 0,
    quotaBackoffs: 0,
    avgLatencyMs: 0,
    batchesProcessed: 0,
    avgBatchSize: 0,
    totalPromptTokens: 0,
    totalOutputTokens: 0,
    cooldownUntil: null,
  };

  constructor(
    private readonly pool: Pool,
    private readonly provider: LlmProvider,
    private readonly options: CommentaryWorkerOptions,
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 800;
    this.maxAttempts = options.maxAttempts ?? 4;
    this.cacheEquivalentFacts = options.cacheEquivalentFacts ?? true;
    this.rpmLimit = options.rpmLimit ?? 10;
    this.batchSize = Math.min(8, Math.max(1, options.batchSize ?? 6));
    this.maxBatchWaitMs = options.maxBatchWaitMs ?? 8500;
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
      await this.processNextBatch(this.batchSize, { coalesce: true });
    } catch {
      // Non-fatal; retry on next poll
    } finally {
      this.processing = false;
      this.scheduleNext(this.pollIntervalMs);
    }
  }

  private canIssueLiveCall(nowMs = Date.now()): boolean {
    if (nowMs < this.cooldownUntilMs) return false;
    const cutoff = nowMs - 60000;
    this.recentCallTimestamps = this.recentCallTimestamps.filter((t) => t > cutoff);
    return this.recentCallTimestamps.length < this.rpmLimit;
  }

  async processNextBatch(
    limit = this.batchSize,
    options: { coalesce?: boolean } = {},
  ): Promise<number> {
    if (!this.provider.isConfigured()) {
      return 0;
    }

    let completed = 0;

    if (this.cacheEquivalentFacts && (options.coalesce || !this.canIssueLiveCall())) {
      // Opportunistically resolve newest pending jobs matching validated cached signatures
      // so live incoming deliveries receive cached_ai commentary without head-of-line blocking during 429 cooldowns.
      const fastClaim = await this.pool.query<{
        id: string;
        match_id: string;
        seq: number;
        payload_json: BallCommentaryFacts;
      }>(
        `UPDATE ai_jobs
         SET state = 'leased',
             lease_until = now() + interval '20 seconds',
             updated_at = now()
         WHERE id IN (
           SELECT id FROM ai_jobs
           WHERE task = 'commentary'
             AND (state = 'pending' OR (state = 'leased' AND lease_until < now()))
           ORDER BY seq DESC
           LIMIT 25
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id, match_id, seq, payload_json`,
      );
      for (const job of fastClaim.rows) {
        const facts = job.payload_json;
        const factHash = computeFactHash(facts);
        const cached = await this.pool.query<{ text: string; model: string | null }>(
          `SELECT text, model FROM ball_commentary
           WHERE fact_hash = $1 AND source = 'ai'
           ORDER BY generated_at DESC LIMIT 3`,
          [factHash],
        );
        const validCached = cached.rows.find((row) => validateCommentaryLine(row.text, facts));
        if (validCached) {
          this.metrics.cacheHits += 1;
          await this.saveAndBroadcast(
            job.id,
            job.match_id,
            Number(job.seq),
            facts.cycle,
            factHash,
            validCached.text,
            'cached_ai',
            validCached.model ?? undefined,
          );
          completed += 1;
        } else {
          await this.pool.query(
            `UPDATE ai_jobs SET state = 'pending', lease_until = NULL, updated_at = now() WHERE id = $1`,
            [job.id],
          );
        }
      }
    }

    if (!this.canIssueLiveCall()) {
      return completed;
    }

    const claimed = await this.pool.query<{
      id: string;
      match_id: string;
      seq: number;
      attempts: number;
      created_at: Date;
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
       RETURNING id, match_id, seq, attempts, created_at, payload_json`,
      [limit],
    );

    if (claimed.rows.length === 0) return completed;

    const uncachedJobs: Array<{
      job: (typeof claimed.rows)[number];
      factHash: string;
    }> = [];

    for (const job of claimed.rows) {
      const facts = job.payload_json;
      const factHash = computeFactHash(facts);

      if (this.cacheEquivalentFacts) {
        const cached = await this.pool.query<{ text: string; model: string | null }>(
          `SELECT text, model FROM ball_commentary
           WHERE fact_hash = $1 AND source = 'ai'
           ORDER BY generated_at DESC LIMIT 3`,
          [factHash],
        );
        const validCached = cached.rows.find((row) => validateCommentaryLine(row.text, facts));
        if (validCached) {
          this.metrics.cacheHits += 1;
          await this.saveAndBroadcast(
            job.id,
            job.match_id,
            Number(job.seq),
            facts.cycle,
            factHash,
            validCached.text,
            'cached_ai',
            validCached.model ?? undefined,
          );
          completed += 1;
          continue;
        }
      }
      uncachedJobs.push({ job, factHash });
    }

    if (uncachedJobs.length === 0) return completed;

    const releaseUncached = async () => {
      for (const { job } of uncachedJobs) {
        await this.pool.query(
          `UPDATE ai_jobs
           SET state = 'pending', lease_until = NULL, attempts = GREATEST(0, attempts - 1), updated_at = now()
           WHERE id = $1`,
          [job.id],
        );
      }
    };

    if (!this.canIssueLiveCall()) {
      await releaseUncached();
      return completed;
    }

    // In background daemon mode, coalesce up to batchSize uncached jobs (or until oldest waits maxBatchWaitMs)
    if (options.coalesce && uncachedJobs.length < this.batchSize) {
      const oldestAgeMs = Date.now() - new Date(uncachedJobs[0]!.job.created_at).getTime();
      if (oldestAgeMs < this.maxBatchWaitMs) {
        await releaseUncached();
        return completed;
      }
    }

    // Use validated batch commentary when >= 2 uncached deliveries are queued
    if (uncachedJobs.length >= 2 && this.provider.generateCommentaryBatch) {
      this.recentCallTimestamps.push(Date.now());
      const t0 = performance.now();
      try {
        const batchOut = await this.provider.generateCommentaryBatch(
          uncachedJobs.map((u) => u.job.payload_json),
        );
        const elapsed = Math.round(performance.now() - t0);
        this.consecutive429s = 0;
        this.metrics.cooldownUntil = null;
        this.metrics.aiCalls += 1;
        this.metrics.batchesProcessed += 1;
        this.totalBatchItems += uncachedJobs.length;
        this.metrics.avgBatchSize = Number(
          (this.totalBatchItems / this.metrics.batchesProcessed).toFixed(2),
        );
        this.totalLatencyMs += elapsed;
        this.metrics.avgLatencyMs = Math.round(this.totalLatencyMs / this.metrics.aiCalls);
        this.metrics.totalPromptTokens += batchOut.promptTokens ?? 0;
        this.metrics.totalOutputTokens += batchOut.outputTokens ?? 0;

        const bySeq = new Map(batchOut.value.map((l) => [l.seq, l.text]));
        for (const { job, factHash } of uncachedJobs) {
          const facts = job.payload_json;
          const text = bySeq.get(facts.seq);
          if (!text || !validateCommentaryLine(text, facts)) {
            const nextState = job.attempts >= this.maxAttempts ? 'dead' : 'pending';
            await this.pool.query(
              `UPDATE ai_jobs SET state = $2, lease_until = NULL, last_error = $3, updated_at = now() WHERE id = $1`,
              [job.id, nextState, 'Batch commentary failed factual grounding check'],
            );
            continue;
          }
          await this.saveAndBroadcast(
            job.id,
            job.match_id,
            Number(job.seq),
            facts.cycle,
            factHash,
            text,
            'ai',
            batchOut.model,
            batchOut.promptTokens,
            batchOut.outputTokens,
          );
          completed += 1;
        }
        return completed;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.handleWorkerError(
          uncachedJobs.map((u) => u.job),
          msg,
        );
        return completed;
      }
    }

    for (const { job, factHash } of uncachedJobs) {
      const facts = job.payload_json;
      try {
        this.recentCallTimestamps.push(Date.now());
        const t0 = performance.now();
        const generated = await this.provider.generateCommentary(facts);
        const elapsed = Math.round(performance.now() - t0);

        if (!validateCommentaryLine(generated.value, facts)) {
          throw new Error('Generated commentary failed factual grounding check');
        }

        this.consecutive429s = 0;
        this.metrics.cooldownUntil = null;
        this.metrics.aiCalls += 1;
        this.totalLatencyMs += elapsed;
        this.metrics.avgLatencyMs = Math.round(this.totalLatencyMs / this.metrics.aiCalls);
        this.metrics.totalPromptTokens += generated.promptTokens ?? 0;
        this.metrics.totalOutputTokens += generated.outputTokens ?? 0;

        await this.saveAndBroadcast(
          job.id,
          job.match_id,
          Number(job.seq),
          facts.cycle,
          factHash,
          generated.value,
          'ai',
          generated.model,
          generated.promptTokens,
          generated.outputTokens,
        );
        completed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.handleWorkerError([job], msg);
      }
    }

    return completed;
  }

  private async saveAndBroadcast(
    jobId: string,
    matchId: string,
    seq: number,
    cycle: number,
    factHash: string,
    text: string,
    source: 'ai' | 'cached_ai',
    model?: string,
    promptTokens?: number,
    outputTokens?: number,
  ): Promise<void> {
    const nowIso = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO ball_commentary (
        match_id, seq, cycle, fact_hash, text, source, model, prompt_tokens, output_tokens, generated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (match_id, seq) DO NOTHING`,
      [
        matchId,
        seq,
        cycle,
        factHash,
        text,
        source,
        model ?? null,
        promptTokens ?? null,
        outputTokens ?? null,
        nowIso,
      ],
    );

    await this.pool.query(
      `UPDATE ai_jobs SET state = 'done', lease_until = NULL, updated_at = now() WHERE id = $1`,
      [jobId],
    );

    this.options.onCommentaryReady({
      type: 'commentary',
      matchId,
      ballSeq: seq,
      cycle,
      text,
      source,
      model,
      generatedAt: nowIso,
    });
  }

  private async handleWorkerError(
    jobs: Array<{ id: string; attempts: number }>,
    msg: string,
  ): Promise<void> {
    this.metrics.aiErrors += 1;
    if (msg.includes('429') || msg.toLowerCase().includes('quota')) {
      this.metrics.quotaBackoffs += 1;
      this.consecutive429s += 1;
      const backoffMs = Math.min(300_000, 30_000 * 2 ** (this.consecutive429s - 1));
      this.cooldownUntilMs = Date.now() + backoffMs;
      this.metrics.cooldownUntil = new Date(this.cooldownUntilMs).toISOString();
      for (const job of jobs) {
        await this.pool.query(
          `UPDATE ai_jobs
           SET state = 'pending', lease_until = NULL, attempts = GREATEST(0, attempts - 1), last_error = $2, updated_at = now()
           WHERE id = $1`,
          [job.id, msg.slice(0, 300)],
        );
      }
      return;
    }

    for (const job of jobs) {
      const nextState = job.attempts >= this.maxAttempts ? 'dead' : 'pending';
      await this.pool.query(
        `UPDATE ai_jobs
         SET state = $2, lease_until = NULL, last_error = $3, updated_at = now()
         WHERE id = $1`,
        [job.id, nextState, msg.slice(0, 300)],
      );
    }
  }
}
