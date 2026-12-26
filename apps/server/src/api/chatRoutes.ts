import crypto from 'node:crypto';
import { Router } from 'express';
import type { Pool } from 'pg';
import { ChatRequestSchema, type ChatEvent } from '@krikbuzz/contracts';
import type { AuthenticatedRequest, createAuthMiddleware } from '../auth/middleware.js';
import type { ChatModerationService } from '../ai/moderation.js';
import type { EventBus } from '../realtime/redisBus.js';

export class RollingRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxAttempts = 5,
    private readonly windowMs = 10000,
    private readonly maxKeys = 10000,
  ) {}

  consume(key: string, nowMs = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const cutoff = nowMs - this.windowMs;
    if (this.hits.size >= this.maxKeys) {
      for (const [k, timestamps] of this.hits.entries()) {
        const fresh = timestamps.filter((t) => t > cutoff);
        if (fresh.length === 0) this.hits.delete(k);
        else this.hits.set(k, fresh);
      }
    }

    const prev = this.hits.get(key) ?? [];
    const active = prev.filter((t) => t > cutoff);

    if (active.length >= this.maxAttempts) {
      const oldest = active[0]!;
      const retryMs = Math.max(1000, oldest + this.windowMs - nowMs);
      this.hits.set(key, active);
      return { allowed: false, retryAfterSec: Math.ceil(retryMs / 1000) };
    }

    active.push(nowMs);
    this.hits.set(key, active);
    return { allowed: true, retryAfterSec: 0 };
  }
}

async function matchRoomExists(pool: Pool, matchId: string): Promise<boolean> {
  const res = await pool.query(
    `SELECT 1 FROM matches WHERE id = $1
     UNION ALL
     SELECT 1 FROM external_matches WHERE id = $1
     UNION ALL
     SELECT 1 FROM match_broadcasts WHERE id = $1 OR external_match_id = $1
     LIMIT 1`,
    [matchId],
  );
  return (res.rowCount ?? 0) > 0;
}

export function createChatRouter(
  pool: Pool,
  auth: ReturnType<typeof createAuthMiddleware>,
  moderation: ChatModerationService,
  onBroadcastChat: (event: ChatEvent) => void,
  limiter = new RollingRateLimiter(5, 10000),
  eventBus?: EventBus | null,
): Router {
  const router = Router();

  router.get('/:id/chat', async (req, res) => {
    const matchId = String(req.params.id ?? '');
    if (!(await matchRoomExists(pool, matchId))) {
      res.status(404).json({ error: `Match ${matchId} not found` });
      return;
    }

    const rows = await pool.query<{
      id: string;
      match_id: string;
      user_id: string;
      user_name: string;
      text: string;
      created_at: Date;
      client_nonce: string | null;
    }>(
      `SELECT id, match_id, user_id, user_name, text, created_at, client_nonce
       FROM chat_messages
       WHERE match_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT 60`,
      [matchId],
    );

    const messages: ChatEvent[] = rows.rows.reverse().map((r) => ({
      type: 'chat',
      matchId: r.match_id,
      messageId: r.id,
      userId: r.user_id,
      userName: r.user_name,
      text: r.text,
      createdAt: r.created_at.toISOString(),
      ...(r.client_nonce ? { clientNonce: r.client_nonce } : {}),
    }));

    res.status(200).json({ messages });
  });

  router.post('/:id/chat', auth.requireAuth, async (req: AuthenticatedRequest, res) => {
    const matchId = String(req.params.id ?? '');
    const user = req.user!;

    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid chat message', details: parsed.error.flatten() });
      return;
    }

    if (!(await matchRoomExists(pool, matchId))) {
      res.status(404).json({ error: `Match ${matchId} not found` });
      return;
    }

    // 1. Atomic rolling rate limit (5 attempts / 10s per user per match) BEFORE moderation
    const rlKey = `${matchId}:${user.id}`;
    const rate = eventBus
      ? await eventBus.consumeRateLimit(rlKey, 5, 10000).catch(() => limiter.consume(rlKey))
      : limiter.consume(rlKey);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        error: `Rate limit exceeded: max 5 messages per 10 seconds. Retry in ${rate.retryAfterSec}s.`,
        retryAfterSec: rate.retryAfterSec,
      });
      return;
    }

    const { text, clientNonce } = parsed.data;

    // 2. Idempotent retry check if clientNonce was provided
    if (clientNonce) {
      const existing = await pool.query<{
        id: string;
        created_at: Date;
      }>(
        `SELECT id, created_at FROM chat_messages
         WHERE match_id = $1 AND user_id = $2 AND client_nonce = $3`,
        [matchId, user.id, clientNonce],
      );
      if (existing.rows[0]) {
        res.status(200).json({
          message: {
            type: 'chat',
            matchId,
            messageId: existing.rows[0].id,
            userId: user.id,
            userName: user.name,
            text,
            createdAt: existing.rows[0].created_at.toISOString(),
            clientNonce,
          },
        });
        return;
      }
    }

    // 3. AI + deterministic moderation (422 for abuse, 503 if moderation unavailable)
    const modResult = await moderation.checkMessage(text);
    if (modResult.status === 'blocked') {
      res.status(422).json({ error: modResult.reason });
      return;
    }
    if (modResult.status === 'unavailable') {
      res.status(503).json({ error: modResult.reason });
      return;
    }

    // 4. Persist plain text before broadcast
    const id = crypto.randomUUID();
    const insertRes = await pool.query<{ created_at: Date }>(
      `INSERT INTO chat_messages (id, match_id, user_id, user_name, text, client_nonce)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING created_at`,
      [id, matchId, user.id, user.name, text, clientNonce ?? null],
    );

    const chatEvent: ChatEvent = {
      type: 'chat',
      matchId,
      messageId: id,
      userId: user.id,
      userName: user.name,
      text,
      createdAt: insertRes.rows[0]!.created_at.toISOString(),
      ...(clientNonce ? { clientNonce } : {}),
    };

    onBroadcastChat(chatEvent);
    res.status(201).json({ message: chatEvent });
  });

  return router;
}
