import crypto from 'node:crypto';
import * as webpushNs from 'web-push';
import type { Pool } from 'pg';
import type { BallEvent, InningsEndEvent } from '@krikbuzz/contracts';

const webpush =
  typeof webpushNs.generateVAPIDKeys === 'function'
    ? webpushNs
    : ((webpushNs as unknown as { default: typeof webpushNs }).default ?? webpushNs);

export function getWebPushClient(): typeof webpushNs {
  return webpush;
}

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushSubscriptionInput {
  clientId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  matchId?: string | undefined;
  notifyWickets?: boolean | undefined;
  notifyInnings?: boolean | undefined;
}

export class WebPushService {
  private vapid: VapidKeyPair | null = null;
  private initPromise: Promise<VapidKeyPair> | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly envKeys?: {
      publicKey?: string | undefined;
      privateKey?: string | undefined;
      subject?: string | undefined;
    },
    private readonly sendPushFn: (
      sub: { endpoint: string; keys: { p256dh: string; auth: string } },
      payload: string,
    ) => Promise<unknown> = (sub, payload) => webpush.sendNotification(sub, payload, { TTL: 120 }),
  ) {}

  async ensureInitialized(): Promise<VapidKeyPair> {
    if (this.vapid) return this.vapid;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const subject =
        this.envKeys?.subject ?? 'mailto:alerts@krikbuzz-acio.indiasouthcentral.cloudapp.azure.com';

      if (this.envKeys?.publicKey && this.envKeys?.privateKey) {
        const pair: VapidKeyPair = {
          publicKey: this.envKeys.publicKey,
          privateKey: this.envKeys.privateKey,
          subject,
        };
        webpush.setVapidDetails(pair.subject, pair.publicKey, pair.privateKey);
        this.vapid = pair;
        return pair;
      }

      const existing = await this.pool.query<{ value_json: VapidKeyPair }>(
        `SELECT value_json FROM app_settings WHERE key = 'vapid_keys'`,
      );
      if (existing.rows[0]?.value_json?.publicKey && existing.rows[0]?.value_json?.privateKey) {
        const pair = existing.rows[0].value_json;
        webpush.setVapidDetails(pair.subject ?? subject, pair.publicKey, pair.privateKey);
        this.vapid = pair;
        return pair;
      }

      const generated = webpush.generateVAPIDKeys();
      const pair: VapidKeyPair = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject,
      };
      await this.pool.query(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES ('vapid_keys', $1::jsonb, now())
         ON CONFLICT (key) DO NOTHING`,
        [JSON.stringify(pair)],
      );

      // Re-read in case two instances raced cleanly at boot
      const finalRow = await this.pool.query<{ value_json: VapidKeyPair }>(
        `SELECT value_json FROM app_settings WHERE key = 'vapid_keys'`,
      );
      const resolved = finalRow.rows[0]?.value_json ?? pair;
      webpush.setVapidDetails(resolved.subject ?? subject, resolved.publicKey, resolved.privateKey);
      this.vapid = resolved;
      return resolved;
    })();

    return this.initPromise;
  }

  async getPublicKey(): Promise<string> {
    const keys = await this.ensureInitialized();
    return keys.publicKey;
  }

  async upsertSubscription(input: PushSubscriptionInput, userId?: string): Promise<void> {
    await this.ensureInitialized();
    await this.pool.query(
      `INSERT INTO push_subscriptions (
         id, client_id, user_id, endpoint, p256dh, auth, match_id, notify_wickets, notify_innings
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (endpoint) DO UPDATE SET
         client_id = EXCLUDED.client_id,
         user_id = COALESCE(EXCLUDED.user_id, push_subscriptions.user_id),
         p256dh = EXCLUDED.p256dh,
         auth = EXCLUDED.auth,
         match_id = EXCLUDED.match_id,
         notify_wickets = EXCLUDED.notify_wickets,
         notify_innings = EXCLUDED.notify_innings`,
      [
        crypto.randomUUID(),
        input.clientId,
        userId ?? null,
        input.endpoint,
        input.keys.p256dh,
        input.keys.auth,
        input.matchId ?? 'demo',
        input.notifyWickets ?? true,
        input.notifyInnings ?? true,
      ],
    );
  }

  async removeSubscription(endpoint: string): Promise<boolean> {
    const res = await this.pool.query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [
      endpoint,
    ]);
    return (res.rowCount ?? 0) > 0;
  }

  async getSubscriptionStatus(endpoint?: string): Promise<{
    subscribed: boolean;
    notifyWickets: boolean;
    notifyInnings: boolean;
    totalSubscribers: number;
  }> {
    const countRes = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM push_subscriptions`,
    );
    const totalSubscribers = Number(countRes.rows[0]?.count ?? 0);
    if (!endpoint) {
      return { subscribed: false, notifyWickets: true, notifyInnings: true, totalSubscribers };
    }
    const subRes = await this.pool.query<{ notify_wickets: boolean; notify_innings: boolean }>(
      `SELECT notify_wickets, notify_innings FROM push_subscriptions WHERE endpoint = $1`,
      [endpoint],
    );
    const row = subRes.rows[0];
    if (!row) {
      return { subscribed: false, notifyWickets: true, notifyInnings: true, totalSubscribers };
    }
    return {
      subscribed: true,
      notifyWickets: row.notify_wickets,
      notifyInnings: row.notify_innings,
      totalSubscribers,
    };
  }

  async dispatchBallPush(ball: BallEvent, inningsEnded: InningsEndEvent | null): Promise<number> {
    if (!ball.wicket && !inningsEnded) return 0;

    await this.ensureInitialized();
    const eventType = ball.wicket ? 'wicket' : 'innings_end';

    // Idempotent dispatch lock per (matchId, seq, eventType)
    const claim = await this.pool.query(
      `INSERT INTO push_dispatch_log (match_id, seq, event_type, sent_count)
       VALUES ($1, $2, $3, 0)
       ON CONFLICT (match_id, seq, event_type) DO NOTHING`,
      [ball.matchId, ball.seq, eventType],
    );
    if ((claim.rowCount ?? 0) === 0) return 0;

    const filterCol = ball.wicket ? 'notify_wickets = true' : 'notify_innings = true';
    const subs = await this.pool.query<{
      id: string;
      endpoint: string;
      p256dh: string;
      auth: string;
    }>(
      `SELECT id, endpoint, p256dh, auth FROM push_subscriptions
       WHERE match_id = $1 AND ${filterCol}`,
      [ball.matchId],
    );
    if (subs.rows.length === 0) return 0;

    // Never include private user info in push payloads
    const payload = JSON.stringify(
      ball.wicket
        ? {
            title: `WICKET! ${ball.score.runs}/${ball.score.wickets} (${ball.score.overs})`,
            body: `${ball.dismissedBatter ?? ball.batter} out (${ball.wicketKind ?? 'wicket'}) b ${ball.bowler}`,
            matchId: ball.matchId,
            seq: ball.seq,
            tag: `wicket-${ball.matchId}-${ball.seq}`,
            url: '/#top',
          }
        : {
            title: `Innings ${inningsEnded!.innings} Complete: ${inningsEnded!.runs}/${inningsEnded!.wickets}`,
            body: inningsEnded!.resultText ?? `Overs: ${formatOversSafe(inningsEnded!.legalBalls)}`,
            matchId: ball.matchId,
            seq: ball.seq,
            tag: `innings-${ball.matchId}-${inningsEnded!.cycle}-${inningsEnded!.innings}`,
            url: '/#top',
          },
    );

    let sentCount = 0;
    for (const sub of subs.rows) {
      try {
        await this.sendPushFn(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
        );
        sentCount += 1;
      } catch (err: unknown) {
        const status = (err as { statusCode?: number })?.statusCode;
        if (status === 404 || status === 410) {
          await this.pool.query(`DELETE FROM push_subscriptions WHERE id = $1`, [sub.id]);
        }
      }
    }

    await this.pool.query(
      `UPDATE push_dispatch_log SET sent_count = $4 WHERE match_id = $1 AND seq = $2 AND event_type = $3`,
      [ball.matchId, ball.seq, eventType, sentCount],
    );
    return sentCount;
  }
}

function formatOversSafe(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}
