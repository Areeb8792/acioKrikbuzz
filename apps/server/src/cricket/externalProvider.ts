import type { Pool, PoolClient } from 'pg';

export type ExternalMatchStatusState = 'live' | 'scheduled' | 'completed' | 'delayed' | 'stale';

export interface ExternalScoreInnings {
  inning: string;
  runs: number;
  wickets: number;
  overs: number;
}

export interface NormalizedExternalMatch {
  id: string;
  provider: string;
  externalId: string;
  title: string;
  series: string | null;
  matchType: string;
  statusState: ExternalMatchStatusState;
  statusText: string;
  venue: string | null;
  startTime: string | null;
  teams: string[];
  score: ExternalScoreInnings[];
  sourceUpdatedAt: string | null;
  fetchedAt: string;
}

export interface ExternalFetchResult {
  matches: NormalizedExternalMatch[];
  hitsConsumed: number;
}

export interface ExternalCricketProvider {
  readonly name: string;
  isConfigured(): boolean;
  fetchMatches(options?: { includeFullSchedule?: boolean }): Promise<ExternalCricketProviderResult>;
}

export type ExternalCricketProviderResult = NormalizedExternalMatch[] | ExternalFetchResult;

interface CricApiMatchItem {
  id?: string;
  name?: string;
  matchType?: string;
  status?: string;
  venue?: string;
  date?: string;
  dateTimeGMT?: string;
  teams?: string[];
  score?: Array<{ r?: number; w?: number; o?: number; inning?: string }>;
  series_id?: string;
  matchStarted?: boolean;
  matchEnded?: boolean;
}

function classifyStatusState(item: CricApiMatchItem): ExternalMatchStatusState {
  if (item.matchEnded) return 'completed';
  if (item.matchStarted) {
    const s = (item.status ?? '').toLowerCase();
    if (s.includes('rain') || s.includes('delay') || s.includes('suspend')) return 'delayed';
    return 'live';
  }
  return 'scheduled';
}

function normalizeItems(providerName: string, items: CricApiMatchItem[], nowIso: string): NormalizedExternalMatch[] {
  return items
    .filter((m) => m.id && m.name)
    .map((m) => ({
      id: `ext-cd-${m.id!}`,
      provider: providerName,
      externalId: m.id!,
      title: m.name!,
      series: null,
      matchType: (m.matchType ?? 'T20').toUpperCase(),
      statusState: classifyStatusState(m),
      statusText: m.status ?? (m.matchEnded ? 'Completed' : m.matchStarted ? 'Live' : 'Scheduled'),
      venue: m.venue ?? null,
      startTime: m.dateTimeGMT ? new Date(m.dateTimeGMT).toISOString() : null,
      teams: Array.isArray(m.teams) ? m.teams : [],
      score: Array.isArray(m.score)
        ? m.score
            .filter((s) => s.inning !== undefined && s.r !== undefined)
            .map((s) => ({
              inning: String(s.inning),
              runs: Number(s.r ?? 0),
              wickets: Number(s.w ?? 0),
              overs: Number(s.o ?? 0),
            }))
        : [],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
    }));
}

export class CricketDataProvider implements ExternalCricketProvider {
  public readonly name = 'cricketdata';

  constructor(
    private readonly apiKey: string,
    private readonly timeoutMs = 8000,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey && !this.apiKey.includes('replace-with'));
  }

  private async fetchEndpoint(endpoint: 'currentMatches' | 'matches'): Promise<CricApiMatchItem[]> {
    const url = `https://api.cricapi.com/v1/${endpoint}?apikey=${encodeURIComponent(this.apiKey)}&offset=0`;
    const res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) {
      throw new Error(`CricketData HTTP ${res.status}`);
    }
    const payload = (await res.json()) as {
      status?: string;
      reason?: string;
      data?: CricApiMatchItem[];
    };
    if (payload.status !== 'success' || !Array.isArray(payload.data)) {
      throw new Error(`CricketData error (${endpoint}): ${payload.reason ?? 'unexpected payload'}`);
    }
    return payload.data;
  }

  async fetchMatches(options: { includeFullSchedule?: boolean } = {}): Promise<ExternalFetchResult> {
    if (!this.isConfigured()) return { matches: [], hitsConsumed: 0 };

    const nowIso = new Date().toISOString();
    let hitsConsumed = 0;

    const currentItems = await this.fetchEndpoint('currentMatches');
    hitsConsumed += 1;

    const byId = new Map<string, NormalizedExternalMatch>();
    if (options.includeFullSchedule) {
      try {
        const scheduleItems = await this.fetchEndpoint('matches');
        hitsConsumed += 1;
        for (const item of normalizeItems(this.name, scheduleItems, nowIso)) {
          byId.set(item.externalId, item);
        }
      } catch {
        // Non-fatal: still keep currentMatches even if broader matches endpoint fails
      }
    }

    // Prefer currentMatches entries (richer live score snapshots) over schedule entries
    for (const item of normalizeItems(this.name, currentItems, nowIso)) {
      byId.set(item.externalId, item);
    }

    return { matches: Array.from(byId.values()), hitsConsumed };
  }
}

const EXTERNAL_REFRESH_LOCK_ID = 77331199;
const SCHEDULE_REFRESH_INTERVAL_MS = 60 * 60 * 1000; // Refresh broader /v1/matches schedule at most hourly

export function computeAdaptiveCacheTtlMs(
  quotaUsed: number,
  dailyQuotaLimit: number,
  hasLiveMatches: boolean,
  baseOverrideMs?: number,
  nowMs = Date.now(),
): number {
  if (baseOverrideMs !== undefined) return baseOverrideMs;
  if (quotaUsed >= dailyQuotaLimit) return 60 * 60 * 1000;
  if (quotaUsed >= Math.floor(dailyQuotaLimit * 0.75)) return 30 * 60 * 1000; // Conserve final 25% of budget

  if (hasLiveMatches) {
    const d = new Date(nowMs);
    const nextUtcMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
    const remainingMs = Math.max(60_000, nextUtcMidnight - nowMs);
    const remainingHits = Math.max(1, dailyQuotaLimit - quotaUsed);
    const paceMs = Math.floor(remainingMs / remainingHits);
    // Live window: adaptive between 2 minutes and 5 minutes while sustainable
    return Math.min(300_000, Math.max(120_000, paceMs));
  }

  // No live matches: quiet 20-minute poll preserves <= 72 hits/day headroom
  return 20 * 60 * 1000;
}

export class ExternalMatchService {
  private refreshPromise: Promise<void> | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly provider: ExternalCricketProvider,
    private readonly options: { cacheTtlMs?: number; dailyQuotaLimit?: number } = {},
  ) {}

  private get dailyQuotaLimit(): number {
    return this.options.dailyQuotaLimit ?? 80;
  }

  private async getQuotaMeta(): Promise<{ date: string; count: number; lastScheduleAt: number }> {
    const today = new Date().toISOString().slice(0, 10);
    const res = await this.pool.query<{
      value_json: { date?: string; count?: number; lastScheduleAt?: number };
    }>(`SELECT value_json FROM app_settings WHERE key = 'external_quota_daily'`);
    const val = res.rows[0]?.value_json;
    if (!val || val.date !== today) {
      return { date: today, count: 0, lastScheduleAt: 0 };
    }
    return {
      date: today,
      count: Number(val.count ?? 0),
      lastScheduleAt: Number(val.lastScheduleAt ?? 0),
    };
  }

  private async saveQuotaMeta(countDelta: number, updatedScheduleAt?: number): Promise<void> {
    const current = await this.getQuotaMeta();
    const next = {
      date: current.date,
      count: current.count + Math.max(0, countDelta),
      lastScheduleAt: updatedScheduleAt ?? current.lastScheduleAt,
    };
    await this.pool.query(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES ('external_quota_daily', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`,
      [JSON.stringify(next)],
    );
  }

  private async getLatestSnapshotMeta(): Promise<{ latestFetchedAtMs: number | null; hasLive: boolean }> {
    const res = await this.pool.query<{ latest: Date | null; live_count: string }>(
      `SELECT MAX(fetched_at) AS latest,
              COUNT(*) FILTER (WHERE status_state IN ('live', 'delayed'))::text AS live_count
       FROM external_matches WHERE provider = $1`,
      [this.provider.name],
    );
    const latest = res.rows[0]?.latest;
    const liveCount = Number(res.rows[0]?.live_count ?? 0);
    return {
      latestFetchedAtMs: latest ? new Date(latest).getTime() : null,
      hasLive: liveCount > 0,
    };
  }

  async refreshIfStale(): Promise<void> {
    if (!this.provider.isConfigured()) return;
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshPromise = (async () => {
      let lockClient: PoolClient | null = null;
      let locked = false;
      try {
        const [quota, snapMeta] = await Promise.all([this.getQuotaMeta(), this.getLatestSnapshotMeta()]);
        const effectiveTtlMs = computeAdaptiveCacheTtlMs(
          quota.count,
          this.dailyQuotaLimit,
          snapMeta.hasLive,
          this.options.cacheTtlMs,
        );

        if (snapMeta.latestFetchedAtMs && Date.now() - snapMeta.latestFetchedAtMs < effectiveTtlMs) {
          return;
        }

        if (quota.count >= this.dailyQuotaLimit) {
          this.lastError = `Daily safety quota budget (${this.dailyQuotaLimit}/100 hits) reached; serving cached snapshots until UTC reset.`;
          return;
        }

        // Cross-instance deduplication via PG advisory lock
        lockClient = await this.pool.connect();
        const lockRes = await lockClient.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock($1) AS acquired',
          [EXTERNAL_REFRESH_LOCK_ID],
        );
        locked = Boolean(lockRes.rows[0]?.acquired);
        if (!locked) {
          // Another instance is currently refreshing; serve latest committed DB rows
          return;
        }

        const shouldFetchSchedule =
          Date.now() - quota.lastScheduleAt >= SCHEDULE_REFRESH_INTERVAL_MS &&
          quota.count + 2 <= this.dailyQuotaLimit;

        const rawResult = await this.provider.fetchMatches({ includeFullSchedule: shouldFetchSchedule });
        const items = Array.isArray(rawResult) ? rawResult : rawResult.matches;
        const hitsUsed = Array.isArray(rawResult) ? 1 : Math.max(1, rawResult.hitsConsumed);

        await this.saveQuotaMeta(hitsUsed, shouldFetchSchedule ? Date.now() : undefined);
        this.lastError = null;

        for (const item of items) {
          await this.pool.query(
            `INSERT INTO external_matches (
               id, provider, external_id, title, series, match_type, status_state, status_text,
               venue, start_time, teams_json, score_json, source_updated_at, fetched_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14)
             ON CONFLICT (provider, external_id) DO UPDATE SET
               title = EXCLUDED.title,
               series = EXCLUDED.series,
               match_type = EXCLUDED.match_type,
               status_state = EXCLUDED.status_state,
               status_text = EXCLUDED.status_text,
               venue = EXCLUDED.venue,
               start_time = EXCLUDED.start_time,
               teams_json = EXCLUDED.teams_json,
               score_json = EXCLUDED.score_json,
               source_updated_at = EXCLUDED.source_updated_at,
               fetched_at = EXCLUDED.fetched_at`,
            [
              item.id,
              item.provider,
              item.externalId,
              item.title,
              item.series,
              item.matchType,
              item.statusState,
              item.statusText,
              item.venue,
              item.startTime,
              JSON.stringify(item.teams),
              JSON.stringify(item.score),
              item.sourceUpdatedAt,
              item.fetchedAt,
            ],
          );
        }
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : 'External provider unavailable';
      } finally {
        if (locked && lockClient) {
          await lockClient.query('SELECT pg_advisory_unlock($1)', [EXTERNAL_REFRESH_LOCK_ID]).catch(() => {});
        }
        lockClient?.release();
        this.refreshPromise = null;
      }
    })();

    return this.refreshPromise;
  }

  async listMatches(filters: { status?: string | undefined; q?: string | undefined } = {}): Promise<{
    configured: boolean;
    provider: string;
    quotaUsedToday: number;
    quotaLimit: number;
    quotaExhausted: boolean;
    cacheTtlSec: number;
    nextRefreshAt: string | null;
    snapshotNotice: string;
    lastError: string | null;
    matches: NormalizedExternalMatch[];
  }> {
    await this.refreshIfStale();
    const [quota, snapMeta] = await Promise.all([this.getQuotaMeta(), this.getLatestSnapshotMeta()]);
    const effectiveTtlMs = computeAdaptiveCacheTtlMs(
      quota.count,
      this.dailyQuotaLimit,
      snapMeta.hasLive,
      this.options.cacheTtlMs,
    );
    const quotaExhausted = quota.count >= this.dailyQuotaLimit;
    const nextRefreshAt =
      !this.provider.isConfigured() || quotaExhausted || !snapMeta.latestFetchedAtMs
        ? null
        : new Date(snapMeta.latestFetchedAtMs + effectiveTtlMs).toISOString();

    const params: unknown[] = [];
    const conditions: string[] = [];
    if (filters.status && ['live', 'scheduled', 'completed', 'delayed', 'stale'].includes(filters.status)) {
      params.push(filters.status);
      conditions.push(`status_state = $${params.length}`);
    }
    if (filters.q && filters.q.trim()) {
      params.push(`%${filters.q.trim()}%`);
      conditions.push(`(title ILIKE $${params.length} OR COALESCE(venue, '') ILIKE $${params.length})`);
    }
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.pool.query<{
      id: string;
      provider: string;
      external_id: string;
      title: string;
      series: string | null;
      match_type: string;
      status_state: ExternalMatchStatusState;
      status_text: string;
      venue: string | null;
      start_time: Date | null;
      teams_json: string[];
      score_json: ExternalScoreInnings[];
      source_updated_at: Date | null;
      fetched_at: Date;
    }>(
      `SELECT * FROM external_matches ${whereClause} ORDER BY fetched_at DESC, start_time ASC LIMIT 50`,
      params,
    );

    const staleMs = effectiveTtlMs * 2;
    const matches: NormalizedExternalMatch[] = res.rows.map((r) => {
      const ageMs = Date.now() - new Date(r.fetched_at).getTime();
      const effectiveStatus =
        r.status_state === 'live' && ageMs > staleMs ? 'stale' : r.status_state;
      return {
        id: r.id,
        provider: r.provider,
        externalId: r.external_id,
        title: r.title,
        series: r.series,
        matchType: r.match_type,
        statusState: effectiveStatus,
        statusText: r.status_text,
        venue: r.venue,
        startTime: r.start_time ? new Date(r.start_time).toISOString() : null,
        teams: r.teams_json ?? [],
        score: r.score_json ?? [],
        sourceUpdatedAt: r.source_updated_at ? new Date(r.source_updated_at).toISOString() : null,
        fetchedAt: new Date(r.fetched_at).toISOString(),
      };
    });

    return {
      configured: this.provider.isConfigured(),
      provider: this.provider.name,
      quotaUsedToday: quota.count,
      quotaLimit: this.dailyQuotaLimit,
      quotaExhausted,
      cacheTtlSec: Math.round(effectiveTtlMs / 1000),
      nextRefreshAt,
      snapshotNotice:
        'Delayed snapshot feed (~30s+ upstream lag, adaptive caching under 80 hits/day safety cap). Not instantaneous ball-by-ball telemetry.',
      lastError: this.lastError,
      matches,
    };
  }

  async getMatchById(id: string): Promise<NormalizedExternalMatch | null> {
    const res = await this.listMatches();
    return res.matches.find((m) => m.id === id) ?? null;
  }
}
