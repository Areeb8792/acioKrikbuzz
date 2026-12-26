import type { Pool } from 'pg';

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

export interface ExternalCricketProvider {
  readonly name: string;
  isConfigured(): boolean;
  fetchMatches(): Promise<NormalizedExternalMatch[]>;
}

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

export class CricketDataProvider implements ExternalCricketProvider {
  public readonly name = 'cricketdata';

  constructor(
    private readonly apiKey: string,
    private readonly timeoutMs = 8000,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey && !this.apiKey.includes('replace-with'));
  }

  async fetchMatches(): Promise<NormalizedExternalMatch[]> {
    if (!this.isConfigured()) return [];

    const url = `https://api.cricapi.com/v1/currentMatches?apikey=${encodeURIComponent(this.apiKey)}&offset=0`;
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
      throw new Error(`CricketData error: ${payload.reason ?? 'unexpected payload'}`);
    }

    const nowIso = new Date().toISOString();
    return payload.data
      .filter((m) => m.id && m.name)
      .map((m) => ({
        id: `ext-cd-${m.id!}`,
        provider: this.name,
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
}

export class ExternalMatchService {
  private refreshPromise: Promise<void> | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly provider: ExternalCricketProvider,
    private readonly options: { cacheTtlMs?: number; dailyQuotaLimit?: number } = {},
  ) {}

  private get cacheTtlMs(): number {
    return this.options.cacheTtlMs ?? 900_000; // 15 min default keeps <= 96 hits/day within 100/day Free Tier
  }

  private get dailyQuotaLimit(): number {
    return this.options.dailyQuotaLimit ?? 80;
  }

  private async getQuotaToday(): Promise<{ date: string; count: number }> {
    const today = new Date().toISOString().slice(0, 10);
    const res = await this.pool.query<{ value_json: { date?: string; count?: number } }>(
      `SELECT value_json FROM app_settings WHERE key = 'external_quota_daily'`,
    );
    const val = res.rows[0]?.value_json;
    if (!val || val.date !== today) {
      return { date: today, count: 0 };
    }
    return { date: today, count: Number(val.count ?? 0) };
  }

  private async incrementQuota(): Promise<void> {
    const current = await this.getQuotaToday();
    await this.pool.query(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES ('external_quota_daily', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`,
      [JSON.stringify({ date: current.date, count: current.count + 1 })],
    );
  }

  async refreshIfStale(): Promise<void> {
    if (!this.provider.isConfigured()) return;
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshPromise = (async () => {
      try {
        const latestRes = await this.pool.query<{ latest: Date | null }>(
          `SELECT MAX(fetched_at) AS latest FROM external_matches WHERE provider = $1`,
          [this.provider.name],
        );
        const latest = latestRes.rows[0]?.latest;
        if (latest && Date.now() - new Date(latest).getTime() < this.cacheTtlMs) {
          return;
        }

        const quota = await this.getQuotaToday();
        if (quota.count >= this.dailyQuotaLimit) {
          this.lastError = `Daily provider quota budget (${this.dailyQuotaLimit} hits) reached; serving cached snapshots.`;
          return;
        }

        const items = await this.provider.fetchMatches();
        await this.incrementQuota();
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
    cacheTtlSec: number;
    lastError: string | null;
    matches: NormalizedExternalMatch[];
  }> {
    await this.refreshIfStale();
    const quota = await this.getQuotaToday();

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

    const staleMs = this.cacheTtlMs * 2;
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
      cacheTtlSec: Math.round(this.cacheTtlMs / 1000),
      lastError: this.lastError,
      matches,
    };
  }

  async getMatchById(id: string): Promise<NormalizedExternalMatch | null> {
    const res = await this.listMatches();
    return res.matches.find((m) => m.id === id) ?? null;
  }
}
