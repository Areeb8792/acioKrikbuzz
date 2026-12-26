import crypto from 'node:crypto';
import { createClient, type RedisClientType } from 'redis';
import type { WsServerEvent } from '@krikbuzz/contracts';

const CHANNEL_PREFIX = 'krikbuzz:match:';

export interface EventBus {
  publish(event: WsServerEvent): Promise<void>;
  subscribe(handler: (event: WsServerEvent) => void): Promise<void>;
  consumeRateLimit(key: string, maxRequests: number, windowMs: number): Promise<{ allowed: boolean; retryAfterSec: number }>;
  close(): Promise<void>;
}

/**
 * Redis Pub/Sub + distributed sliding-window limiter for G1 horizontal WebSocket scaling.
 */
export class RedisClusterBus implements EventBus {
  private readonly instanceId = crypto.randomUUID();
  private readonly pub: RedisClientType;
  private readonly sub: RedisClientType;
  private connected = false;

  constructor(redisUrl: string) {
    this.pub = createClient({ url: redisUrl });
    this.sub = this.pub.duplicate();
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    await Promise.all([this.pub.connect(), this.sub.connect()]);
    this.connected = true;
  }

  async publish(event: WsServerEvent): Promise<void> {
    if (!this.connected) await this.connect();
    const matchId = 'matchId' in event ? event.matchId : 'demo';
    await this.pub.publish(
      `${CHANNEL_PREFIX}${matchId}`,
      JSON.stringify({ originInstance: this.instanceId, event }),
    );
  }

  async subscribe(handler: (event: WsServerEvent) => void): Promise<void> {
    if (!this.connected) await this.connect();
    await this.sub.pSubscribe(`${CHANNEL_PREFIX}*`, (raw) => {
      try {
        const envelope = JSON.parse(raw) as { originInstance?: string; event?: WsServerEvent };
        // Avoid double-delivering events already locally emitted by this gateway instance
        if (envelope.originInstance === this.instanceId || !envelope.event) return;
        handler(envelope.event);
      } catch {
        // Ignore malformed frame
      }
    });
  }

  async consumeRateLimit(
    key: string,
    maxRequests: number,
    windowMs: number,
  ): Promise<{ allowed: boolean; retryAfterSec: number }> {
    if (!this.connected) await this.connect();
    const now = Date.now();
    const member = `${now}-${Math.random().toString(36).slice(2, 8)}`;
    const redisKey = `krikbuzz:rl:${key}`;

    await this.pub.zRemRangeByScore(redisKey, 0, now - windowMs);
    const count = await this.pub.zCard(redisKey);
    if (count >= maxRequests) {
      const oldest = await this.pub.zRangeWithScores(redisKey, 0, 0);
      const oldestScore = oldest[0]?.score ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldestScore + windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }
    await this.pub.zAdd(redisKey, { score: now, value: member });
    await this.pub.pExpire(redisKey, windowMs);
    return { allowed: true, retryAfterSec: 0 };
  }

  async close(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    await Promise.all([this.sub.quit().catch(() => {}), this.pub.quit().catch(() => {})]);
  }
}
