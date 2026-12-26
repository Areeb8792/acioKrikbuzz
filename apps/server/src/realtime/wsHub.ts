import type http from 'node:http';
import type { Pool } from 'pg';
import { WebSocket, WebSocketServer } from 'ws';
import { parseNonNegativeSeq, type BallEvent, type WsServerEvent } from '@krikbuzz/contracts';
import { mapBallRowToEvent } from '../api/matchRoutes.js';

export interface WsHubOptions {
  replayBatchSize?: number;
  maxReplayBuffer?: number;
  maxBufferedBytes?: number;
  heartbeatIntervalMs?: number;
  reconcileIntervalMs?: number;
  allowedOrigin?: string;
  onBeforeReplayBatch?: (info: { matchId: string; since: number; highWaterMark: number }) => Promise<void>;
  onBroadcast?: ((event: WsServerEvent) => void) | undefined;
}

interface Subscriber {
  id: number;
  ws: WebSocket;
  matchId: string;
  mode: 'replaying' | 'live';
  isAlive: boolean;
  lastSentSeq: number;
  buffer: Map<number, { seq: number; json: string }>;
  closed: boolean;
}

const MAX_REPLAY_BATCH = 200;

export class WsHub {
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Set<Subscriber>>();
  private readonly lastPublishedSeq = new Map<string, number>();
  private nextSubscriberId = 1;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;

  private readonly replayBatchSize: number;
  private readonly maxReplayBuffer: number;
  private readonly maxBufferedBytes: number;
  private readonly heartbeatIntervalMs: number;
  private readonly reconcileIntervalMs: number;

  constructor(
    private readonly pool: Pool,
    private readonly options: WsHubOptions = {},
  ) {
    this.replayBatchSize = options.replayBatchSize ?? MAX_REPLAY_BATCH;
    this.maxReplayBuffer = options.maxReplayBuffer ?? 500;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 2 * 1024 * 1024;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25000;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 5000;

    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: 16 * 1024,
    });

    this.wss.on('connection', (ws, req) => {
      void this.handleConnection(ws, req);
    });
  }

  attachToServer(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      // Cross-Site WebSocket Hijacking (CSWSH) guard when browser Origin header is present
      const origin = req.headers.origin;
      if (origin) {
        const host = req.headers.host;
        const allowed = new Set<string>();
        if (this.options.allowedOrigin) allowed.add(this.options.allowedOrigin);
        if (host) {
          allowed.add(`http://${host}`);
          allowed.add(`https://${host}`);
        }
        if (allowed.size > 0 && !allowed.has(origin)) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });

    this.heartbeatTimer = setInterval(() => this.runHeartbeat(), this.heartbeatIntervalMs);
    this.reconcileTimer = setInterval(() => {
      void this.reconcileDurableHead();
    }, this.reconcileIntervalMs);
  }

  getRoomClientCount(matchId: string): number {
    return this.rooms.get(matchId)?.size ?? 0;
  }

  getLastPublishedSeq(matchId: string): number {
    return this.lastPublishedSeq.get(matchId) ?? 0;
  }

  broadcast(event: WsServerEvent, fromCluster = false): void {
    const matchId = event.matchId;
    const json = JSON.stringify(event);
    const room = this.rooms.get(matchId);

    if (event.type === 'ball') {
      const prev = this.lastPublishedSeq.get(matchId) ?? 0;
      if (event.seq > prev) {
        this.lastPublishedSeq.set(matchId, event.seq);
      }
    }

    if (!fromCluster && this.options.onBroadcast) {
      this.options.onBroadcast(event);
    }

    if (!room || room.size === 0) return;

    for (const sub of room) {
      if (sub.closed || sub.ws.readyState !== WebSocket.OPEN) continue;

      if (sub.mode === 'replaying') {
        if (event.type === 'ball') {
          if (event.seq <= sub.lastSentSeq) continue;
          if (sub.buffer.size >= this.maxReplayBuffer) {
            this.closeSlowOrOverflow(sub, 1013, 'Replay buffer exceeded; reconnect from cursor');
            continue;
          }
          sub.buffer.set(event.seq, { seq: event.seq, json });
        }
        // Non-ball events during replay are skipped; client reconciles state after recovery
        continue;
      }

      // Live mode
      if (event.type === 'ball') {
        if (event.seq <= sub.lastSentSeq) continue;
        sub.lastSentSeq = event.seq;
      }
      this.sendWithBackpressure(sub, json);
    }
  }

  async reconcileDurableHead(): Promise<void> {
    if (this.rooms.size === 0) return;
    for (const [matchId, room] of this.rooms.entries()) {
      if (room.size === 0) continue;
      try {
        const res = await this.pool.query<{ last_seq: number }>(
          'SELECT last_seq FROM matches WHERE id = $1',
          [matchId],
        );
        const durableHead = Number(res.rows[0]?.last_seq ?? 0);
        const knownPublished = this.lastPublishedSeq.get(matchId) ?? 0;
        if (knownPublished > 0 && durableHead > knownPublished) {
          const missed = await this.queryBallsBounded(matchId, knownPublished, durableHead, 100);
          const freshPublished = this.lastPublishedSeq.get(matchId) ?? 0;
          for (const ev of missed) {
            if (ev.seq <= freshPublished) continue;
            ev.emittedAt = new Date().toISOString();
            this.broadcast(ev);
          }
        } else if (knownPublished === 0 && durableHead > 0) {
          this.lastPublishedSeq.set(matchId, durableHead);
        }
      } catch {
        // Non-fatal; next reconcile tick will retry
      }
    }
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }

    for (const room of this.rooms.values()) {
      for (const sub of room) {
        sub.closed = true;
        try {
          sub.ws.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
    }
    this.rooms.clear();

    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private async handleConnection(ws: WebSocket, req: http.IncomingMessage): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const matchId = url.searchParams.get('matchId')?.trim() || 'demo';
    const sinceParam = url.searchParams.get('since');
    const since = parseNonNegativeSeq(sinceParam);

    if (since === null) {
      ws.close(4000, 'Invalid since sequence cursor');
      return;
    }

    const matchExists = await this.pool.query<{ last_seq: number }>(
      'SELECT last_seq FROM matches WHERE id = $1',
      [matchId],
    );
    let isExternalRoom = false;
    if (matchExists.rowCount === 0) {
      const extRoom = await this.pool.query(
        `SELECT 1 FROM external_matches WHERE id = $1
         UNION ALL
         SELECT 1 FROM match_broadcasts WHERE id = $1 OR external_match_id = $1
         LIMIT 1`,
        [matchId],
      );
      if ((extRoom.rowCount ?? 0) === 0) {
        ws.close(4004, `Match ${matchId} not found`);
        return;
      }
      isExternalRoom = true;
    }

    // Step 1: Register subscriber in replay mode BEFORE reading authoritative high-water mark H
    const sub: Subscriber = {
      id: this.nextSubscriberId++,
      ws,
      matchId,
      mode: 'replaying',
      isAlive: true,
      lastSentSeq: since,
      buffer: new Map(),
      closed: false,
    };

    let room = this.rooms.get(matchId);
    if (!room) {
      room = new Set();
      this.rooms.set(matchId, room);
    }
    room.add(sub);

    ws.on('pong', () => {
      sub.isAlive = true;
    });

    ws.on('close', () => {
      sub.closed = true;
      room?.delete(sub);
      if (room && room.size === 0) {
        this.rooms.delete(matchId);
      }
    });

    ws.on('error', () => {
      sub.closed = true;
      room?.delete(sub);
    });

    try {
      // Step 2: Read durable high-water mark H after registering subscriber
      let highWaterMark = 0;
      if (!isExternalRoom) {
        const hRes = await this.pool.query<{ last_seq: number }>(
          'SELECT last_seq FROM matches WHERE id = $1',
          [matchId],
        );
        highWaterMark = Number(hRes.rows[0]?.last_seq ?? 0);
      }

      if (since > highWaterMark) {
        // Stale/ahead cursor from future or reset state — ask client to resync snapshot
        ws.send(
          JSON.stringify({
            type: 'resync_required',
            matchId,
            headSeq: highWaterMark,
          }),
        );
        ws.close(4009, 'Cursor ahead of authoritative match head; resync required');
        return;
      }

      if (this.options.onBeforeReplayBatch) {
        await this.options.onBeforeReplayBatch({ matchId, since, highWaterMark });
      }

      // Step 3: Stream since < seq <= H in bounded ascending batches
      let cursor = since;
      while (!sub.closed && cursor < highWaterMark && ws.readyState === WebSocket.OPEN) {
        const batch = await this.queryBallsBounded(
          matchId,
          cursor,
          highWaterMark,
          this.replayBatchSize,
        );
        if (batch.length === 0) break;

        for (const ball of batch) {
          if (sub.closed || ws.readyState !== WebSocket.OPEN) return;
          if (ball.seq <= sub.lastSentSeq) continue;

          ball.emittedAt = new Date().toISOString();
          await this.sendWithAsyncBackpressure(sub, JSON.stringify(ball));
          sub.lastSentSeq = ball.seq;
          cursor = ball.seq;
        }
      }

      if (sub.closed || ws.readyState !== WebSocket.OPEN) return;

      // Step 4: Drain buffered live events > H in order and flip to live synchronously
      while (true) {
        const bufferedSeqs = Array.from(sub.buffer.keys())
          .filter((s) => s > sub.lastSentSeq)
          .sort((a, b) => a - b);

        if (bufferedSeqs.length === 0) {
          // Synchronous flip inside single JS event loop turn when buffer is empty
          sub.mode = 'live';
          sub.buffer.clear();
          break;
        }

        const firstBufferedSeq = bufferedSeqs[0]!;
        if (firstBufferedSeq > sub.lastSentSeq + 1) {
          // Hole detected between replay H and buffered live events — fetch missing rows from DB
          const missing = await this.queryBallsBounded(
            matchId,
            sub.lastSentSeq,
            firstBufferedSeq - 1,
            this.replayBatchSize,
          );
          for (const ball of missing) {
            if (sub.closed || ws.readyState !== WebSocket.OPEN) return;
            if (ball.seq <= sub.lastSentSeq) continue;
            ball.emittedAt = new Date().toISOString();
            await this.sendWithAsyncBackpressure(sub, JSON.stringify(ball));
            sub.lastSentSeq = ball.seq;
          }
          continue;
        }

        for (const seq of bufferedSeqs) {
          if (sub.closed || ws.readyState !== WebSocket.OPEN) return;
          if (seq <= sub.lastSentSeq) {
            sub.buffer.delete(seq);
            continue;
          }
          if (seq !== sub.lastSentSeq + 1) {
            // Stop and repair hole on next loop pass
            break;
          }
          const item = sub.buffer.get(seq);
          sub.buffer.delete(seq);
          if (!item) continue;
          this.sendWithBackpressure(sub, item.json);
          sub.lastSentSeq = seq;
        }
      }
    } catch (err) {
      if (!sub.closed) {
        console.error('[ws] replay failed:', err);
        try {
          ws.close(1011, 'Replay failed; retry');
        } catch {
          // ignore
        }
      }
    }
  }

  private async queryBallsBounded(
    matchId: string,
    sinceSeq: number,
    maxSeq: number,
    limit: number,
  ): Promise<BallEvent[]> {
    const res = await this.pool.query(
      `SELECT b.*, bc.text AS ai_commentary, bc.source AS ai_source
       FROM balls b
       LEFT JOIN ball_commentary bc ON bc.match_id = b.match_id AND bc.seq = b.seq
       WHERE b.match_id = $1 AND b.seq > $2 AND b.seq <= $3
       ORDER BY b.seq ASC
       LIMIT $4`,
      [matchId, sinceSeq, maxSeq, limit],
    );
    return res.rows.map(mapBallRowToEvent);
  }

  private sendWithBackpressure(sub: Subscriber, payload: string): void {
    if (sub.closed || sub.ws.readyState !== WebSocket.OPEN) return;
    if (sub.ws.bufferedAmount > this.maxBufferedBytes) {
      this.closeSlowOrOverflow(sub, 1008, 'Slow consumer disconnected');
      return;
    }
    sub.ws.send(payload);
  }

  private async sendWithAsyncBackpressure(sub: Subscriber, payload: string): Promise<void> {
    if (sub.closed || sub.ws.readyState !== WebSocket.OPEN) return;
    if (sub.ws.bufferedAmount > this.maxBufferedBytes) {
      this.closeSlowOrOverflow(sub, 1008, 'Slow consumer disconnected');
      return;
    }
    await new Promise<void>((resolve, reject) => {
      sub.ws.send(payload, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private closeSlowOrOverflow(sub: Subscriber, code: number, reason: string): void {
    sub.closed = true;
    try {
      sub.ws.close(code, reason);
    } catch {
      sub.ws.terminate();
    }
  }

  private runHeartbeat(): void {
    for (const room of this.rooms.values()) {
      for (const sub of room) {
        if (!sub.isAlive) {
          sub.closed = true;
          sub.ws.terminate();
          room.delete(sub);
          continue;
        }
        sub.isAlive = false;
        if (sub.ws.readyState === WebSocket.OPEN) {
          sub.ws.ping();
        }
      }
    }
  }
}
