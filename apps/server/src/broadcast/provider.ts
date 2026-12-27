import crypto from 'node:crypto';
import type { Pool } from 'pg';
import type { NormalizedExternalMatch } from '../cricket/externalProvider.js';

export type BroadcastProviderKind = 'youtube' | 'official_board' | 'external_link';
export type BroadcastStatus = 'live' | 'scheduled' | 'completed' | 'unavailable' | 'restricted';
export type BroadcastContentKind = 'live_stream' | 'highlights' | 'replay';

export interface CuratedBroadcast {
  id: string;
  externalMatchId: string;
  provider: BroadcastProviderKind;
  sourceName: string;
  channelHandle: string | null;
  videoId: string | null;
  embedUrl: string | null;
  officialUrl: string;
  title: string;
  matchTitle: string;
  competition: string | null;
  teams: string[];
  status: BroadcastStatus;
  kind: BroadcastContentKind;
  isEmbeddable: boolean;
  scheduledStart: string | null;
  verifiedAt: string;
  isFeatured: boolean;
}

export interface UpsertBroadcastInput {
  id?: string | undefined;
  externalMatchId: string;
  provider: BroadcastProviderKind;
  sourceName: string;
  channelHandle?: string | undefined;
  videoIdOrUrl?: string | undefined;
  embedUrl?: string | undefined;
  officialUrl: string;
  title: string;
  matchTitle: string;
  competition?: string | undefined;
  teams?: string[] | undefined;
  status: BroadcastStatus;
  kind: BroadcastContentKind;
  isEmbeddable?: boolean | undefined;
  scheduledStart?: string | null | undefined;
  isFeatured?: boolean | undefined;
}

const ALLOWED_EMBED_HOSTS = new Set([
  'www.youtube-nocookie.com',
  'www.youtube.com',
  'youtube.com',
  'players.brightcove.net',
]);

const ALLOWED_OFFICIAL_HOSTS = new Set([
  'www.youtube.com',
  'youtube.com',
  'youtu.be',
  'www.youtube-nocookie.com',
  'www.icc-cricket.com',
  'icc-cricket.com',
  'www.bcci.tv',
  'bcci.tv',
  'www.cricket.com.au',
  'cricket.com.au',
  'www.ecb.co.uk',
  'ecb.co.uk',
  'www.espncricinfo.com',
  'www.jiocinema.com',
  'www.hotstar.com',
  'www.sonyliv.com',
  'www.willow.tv',
  'players.brightcove.net',
]);

const YT_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;

export function extractYouTubeVideoId(input: string): string | null {
  const trimmed = input.trim();
  if (YT_ID_REGEX.test(trimmed)) return trimmed;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();

  if (host === 'youtu.be') {
    const seg = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
    return YT_ID_REGEX.test(seg) ? seg : null;
  }

  if (host === 'www.youtube.com' || host === 'youtube.com' || host === 'www.youtube-nocookie.com') {
    const vParam = parsed.searchParams.get('v');
    if (vParam && YT_ID_REGEX.test(vParam)) return vParam;

    const parts = parsed.pathname.split('/').filter(Boolean);
    if ((parts[0] === 'embed' || parts[0] === 'live' || parts[0] === 'shorts') && parts[1]) {
      return YT_ID_REGEX.test(parts[1]) ? parts[1] : null;
    }
  }
  return null;
}

export function validateOfficialExternalUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Malformed official viewing URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Official viewing URL must use HTTPS');
  }
  if (!ALLOWED_OFFICIAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Host "${parsed.hostname}" is not in the authorized cricket broadcaster allowlist`);
  }
  return parsed.toString();
}

export function validateEmbedDestinationUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Malformed embed URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Embed destination must use HTTPS');
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_EMBED_HOSTS.has(host)) {
    throw new Error(`Embed host "${parsed.hostname}" is not allowlisted for player framing`);
  }
  if (host.includes('youtube') && !parsed.pathname.startsWith('/embed/')) {
    throw new Error('YouTube embed URL must use /embed/<videoId>');
  }
  return parsed.toString();
}

export interface ResolvedBroadcastDestination {
  videoId: string | null;
  embedUrl: string | null;
  officialUrl: string;
  isEmbeddable: boolean;
}

export interface BroadcastProviderAdapter {
  readonly id: BroadcastProviderKind;
  resolve(input: UpsertBroadcastInput): Promise<ResolvedBroadcastDestination>;
}

export class YouTubeBroadcastProvider implements BroadcastProviderAdapter {
  public readonly id = 'youtube' as const;

  async resolve(input: UpsertBroadcastInput): Promise<ResolvedBroadcastDestination> {
    const candidate = input.videoIdOrUrl || input.embedUrl || input.officialUrl;
    const videoId = extractYouTubeVideoId(candidate);
    if (!videoId) {
      throw new Error('Invalid YouTube video ID or watch/live URL (must resolve to an 11-char ID)');
    }
    const officialUrl = validateOfficialExternalUrl(`https://www.youtube.com/watch?v=${videoId}`);
    const wantsEmbed = input.isEmbeddable !== false;
    const embedUrl = wantsEmbed
      ? `https://www.youtube-nocookie.com/embed/${videoId}?rel=0&playsinline=1&enablejsapi=1`
      : null;

    return {
      videoId,
      embedUrl,
      officialUrl,
      isEmbeddable: wantsEmbed,
    };
  }
}

export class OfficialBoardBroadcastProvider implements BroadcastProviderAdapter {
  public readonly id = 'official_board' as const;

  async resolve(input: UpsertBroadcastInput): Promise<ResolvedBroadcastDestination> {
    const officialUrl = validateOfficialExternalUrl(input.officialUrl);
    if (input.isEmbeddable === false || !input.embedUrl) {
      return { videoId: null, embedUrl: null, officialUrl, isEmbeddable: false };
    }
    const embedUrl = validateEmbedDestinationUrl(input.embedUrl);
    return { videoId: null, embedUrl, officialUrl, isEmbeddable: true };
  }
}

export class ExternalLinkBroadcastProvider implements BroadcastProviderAdapter {
  public readonly id = 'external_link' as const;

  async resolve(input: UpsertBroadcastInput): Promise<ResolvedBroadcastDestination> {
    const officialUrl = validateOfficialExternalUrl(input.officialUrl);
    return { videoId: null, embedUrl: null, officialUrl, isEmbeddable: false };
  }
}

interface BroadcastRow {
  id: string;
  external_match_id: string;
  provider: BroadcastProviderKind;
  source_name: string;
  channel_handle: string | null;
  video_id: string | null;
  embed_url: string | null;
  official_url: string;
  title: string;
  match_title: string;
  competition: string | null;
  teams_json: string[];
  status: BroadcastStatus;
  kind: BroadcastContentKind;
  is_embeddable: boolean;
  scheduled_start: Date | null;
  verified_at: Date;
  is_featured: boolean;
}

function mapRow(r: BroadcastRow): CuratedBroadcast {
  return {
    id: r.id,
    externalMatchId: r.external_match_id,
    provider: r.provider,
    sourceName: r.source_name,
    channelHandle: r.channel_handle,
    videoId: r.video_id,
    embedUrl: r.embed_url,
    officialUrl: r.official_url,
    title: r.title,
    matchTitle: r.match_title,
    competition: r.competition,
    teams: Array.isArray(r.teams_json) ? r.teams_json : [],
    status: r.status,
    kind: r.kind,
    isEmbeddable: r.is_embeddable,
    scheduledStart: r.scheduled_start ? new Date(r.scheduled_start).toISOString() : null,
    verifiedAt: new Date(r.verified_at).toISOString(),
    isFeatured: r.is_featured,
  };
}

export class BroadcastService {
  private readonly adapters: Record<BroadcastProviderKind, BroadcastProviderAdapter> = {
    youtube: new YouTubeBroadcastProvider(),
    official_board: new OfficialBoardBroadcastProvider(),
    external_link: new ExternalLinkBroadcastProvider(),
  };

  constructor(private readonly pool: Pool) {}

  async listBroadcasts(filters: {
    status?: string | undefined;
    kind?: string | undefined;
    q?: string | undefined;
    team?: string | undefined;
  } = {}): Promise<CuratedBroadcast[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.status && ['live', 'scheduled', 'completed', 'unavailable', 'restricted'].includes(filters.status)) {
      params.push(filters.status);
      conditions.push(`status = $${params.length}`);
    }
    if (filters.kind) {
      const validKinds = filters.kind
        .split(',')
        .map((k) => k.trim())
        .filter((k): k is BroadcastContentKind =>
          ['live_stream', 'highlights', 'replay'].includes(k),
        );
      if (validKinds.length === 1) {
        params.push(validKinds[0]);
        conditions.push(`kind = $${params.length}`);
      } else if (validKinds.length > 1) {
        params.push(validKinds);
        conditions.push(`kind = ANY($${params.length}::text[])`);
      }
    }
    if (filters.q && filters.q.trim()) {
      params.push(`%${filters.q.trim()}%`);
      conditions.push(`(title ILIKE $${params.length} OR match_title ILIKE $${params.length} OR source_name ILIKE $${params.length} OR COALESCE(competition, '') ILIKE $${params.length})`);
    }
    if (filters.team && filters.team.trim()) {
      params.push(JSON.stringify([filters.team.trim()]));
      conditions.push(`teams_json @> $${params.length}::jsonb`);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.pool.query<BroadcastRow>(
      `SELECT * FROM match_broadcasts
       ${whereClause}
       ORDER BY
         is_featured DESC,
         CASE status WHEN 'live' THEN 0 WHEN 'scheduled' THEN 1 WHEN 'restricted' THEN 2 WHEN 'completed' THEN 3 ELSE 4 END,
         scheduled_start ASC NULLS LAST,
         verified_at DESC
       LIMIT 60`,
      params,
    );
    return res.rows.map(mapRow);
  }

  async getBroadcastWithMatch(id: string): Promise<{
    broadcast: CuratedBroadcast;
    externalMatch: NormalizedExternalMatch | null;
  } | null> {
    const res = await this.pool.query<BroadcastRow>(`SELECT * FROM match_broadcasts WHERE id = $1`, [id]);
    const row = res.rows[0];
    if (!row) return null;
    const broadcast = mapRow(row);

    const extRes = await this.pool.query<{
      id: string;
      provider: string;
      external_id: string;
      title: string;
      series: string | null;
      match_type: string;
      status_state: NormalizedExternalMatch['statusState'];
      status_text: string;
      venue: string | null;
      start_time: Date | null;
      teams_json: string[];
      score_json: NormalizedExternalMatch['score'];
      source_updated_at: Date | null;
      fetched_at: Date;
    }>(`SELECT * FROM external_matches WHERE id = $1`, [broadcast.externalMatchId]);

    const extRow = extRes.rows[0];
    const externalMatch: NormalizedExternalMatch | null = extRow
      ? {
          id: extRow.id,
          provider: extRow.provider,
          externalId: extRow.external_id,
          title: extRow.title,
          series: extRow.series,
          matchType: extRow.match_type,
          statusState: extRow.status_state,
          statusText: extRow.status_text,
          venue: extRow.venue,
          startTime: extRow.start_time ? new Date(extRow.start_time).toISOString() : null,
          teams: extRow.teams_json ?? [],
          score: extRow.score_json ?? [],
          sourceUpdatedAt: extRow.source_updated_at ? new Date(extRow.source_updated_at).toISOString() : null,
          fetchedAt: new Date(extRow.fetched_at).toISOString(),
        }
      : null;

    return { broadcast, externalMatch };
  }

  async upsertBroadcast(input: UpsertBroadcastInput): Promise<CuratedBroadcast> {
    const adapter = this.adapters[input.provider];
    if (!adapter) {
      throw new Error(`Unsupported broadcast provider: ${String(input.provider)}`);
    }
    const resolved = await adapter.resolve(input);
    const id = input.id?.trim() || `bc-${crypto.randomUUID().slice(0, 12)}`;
    const scheduledIso = input.scheduledStart ? new Date(input.scheduledStart).toISOString() : null;

    const res = await this.pool.query<BroadcastRow>(
      `INSERT INTO match_broadcasts (
         id, external_match_id, provider, source_name, channel_handle, video_id, embed_url, official_url,
         title, match_title, competition, teams_json, status, kind, is_embeddable, scheduled_start, verified_at, is_featured
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, now(), $17)
       ON CONFLICT (id) DO UPDATE SET
         external_match_id = EXCLUDED.external_match_id,
         provider = EXCLUDED.provider,
         source_name = EXCLUDED.source_name,
         channel_handle = EXCLUDED.channel_handle,
         video_id = EXCLUDED.video_id,
         embed_url = EXCLUDED.embed_url,
         official_url = EXCLUDED.official_url,
         title = EXCLUDED.title,
         match_title = EXCLUDED.match_title,
         competition = EXCLUDED.competition,
         teams_json = EXCLUDED.teams_json,
         status = EXCLUDED.status,
         kind = EXCLUDED.kind,
         is_embeddable = EXCLUDED.is_embeddable,
         scheduled_start = EXCLUDED.scheduled_start,
         verified_at = now(),
         is_featured = EXCLUDED.is_featured
       RETURNING *`,
      [
        id,
        input.externalMatchId.trim(),
        input.provider,
        input.sourceName.trim(),
        input.channelHandle?.trim() || null,
        resolved.videoId,
        resolved.embedUrl,
        resolved.officialUrl,
        input.title.trim(),
        input.matchTitle.trim(),
        input.competition?.trim() || null,
        JSON.stringify(input.teams ?? []),
        input.status,
        input.kind,
        resolved.isEmbeddable,
        scheduledIso,
        Boolean(input.isFeatured),
      ],
    );
    return mapRow(res.rows[0]!);
  }

  async updateBroadcastStatus(
    id: string,
    patch: { status?: BroadcastStatus | undefined; isEmbeddable?: boolean | undefined; isFeatured?: boolean | undefined },
  ): Promise<CuratedBroadcast | null> {
    const existingRes = await this.pool.query<BroadcastRow>(`SELECT * FROM match_broadcasts WHERE id = $1`, [id]);
    const existing = existingRes.rows[0];
    if (!existing) return null;

    const nextStatus = patch.status ?? existing.status;
    const nextEmbed = patch.isEmbeddable ?? existing.is_embeddable;
    const nextFeatured = patch.isFeatured ?? existing.is_featured;

    const res = await this.pool.query<BroadcastRow>(
      `UPDATE match_broadcasts
       SET status = $2,
           is_embeddable = $3,
           is_featured = $4,
           embed_url = CASE WHEN $3 = false THEN NULL ELSE embed_url END,
           verified_at = now()
       WHERE id = $1
       RETURNING *`,
      [id, nextStatus, nextEmbed, nextFeatured],
    );
    return res.rows[0] ? mapRow(res.rows[0]) : null;
  }

  async deleteBroadcast(id: string): Promise<boolean> {
    const res = await this.pool.query(`DELETE FROM match_broadcasts WHERE id = $1`, [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async getPreferences(userId?: string, clientId?: string): Promise<{
    favouriteTeams: string[];
    notifyMatchStart: boolean;
  }> {
    if (!userId && !clientId) {
      return { favouriteTeams: [], notifyMatchStart: true };
    }
    const res = await this.pool.query<{
      favourite_teams_json: string[];
      notify_match_start: boolean;
    }>(
      userId
        ? `SELECT favourite_teams_json, notify_match_start FROM fan_preferences WHERE user_id = $1`
        : `SELECT favourite_teams_json, notify_match_start FROM fan_preferences WHERE client_id = $1`,
      [userId ?? clientId],
    );
    const row = res.rows[0];
    if (!row) return { favouriteTeams: [], notifyMatchStart: true };
    return {
      favouriteTeams: Array.isArray(row.favourite_teams_json) ? row.favourite_teams_json : [],
      notifyMatchStart: row.notify_match_start,
    };
  }

  async savePreferences(input: {
    userId?: string | undefined;
    clientId?: string | undefined;
    favouriteTeams: string[];
    notifyMatchStart: boolean;
  }): Promise<{ favouriteTeams: string[]; notifyMatchStart: boolean }> {
    const cleanTeams = Array.from(
      new Set(input.favouriteTeams.map((t) => t.trim()).filter((t) => t.length > 0).slice(0, 12)),
    );
    if (input.userId) {
      await this.pool.query(
        `INSERT INTO fan_preferences (id, user_id, favourite_teams_json, notify_match_start, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, now())
         ON CONFLICT (user_id) DO UPDATE SET
           favourite_teams_json = EXCLUDED.favourite_teams_json,
           notify_match_start = EXCLUDED.notify_match_start,
           updated_at = now()`,
        [crypto.randomUUID(), input.userId, JSON.stringify(cleanTeams), input.notifyMatchStart],
      );
    } else if (input.clientId) {
      await this.pool.query(
        `INSERT INTO fan_preferences (id, client_id, favourite_teams_json, notify_match_start, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, now())
         ON CONFLICT (client_id) DO UPDATE SET
           favourite_teams_json = EXCLUDED.favourite_teams_json,
           notify_match_start = EXCLUDED.notify_match_start,
           updated_at = now()`,
        [crypto.randomUUID(), input.clientId, JSON.stringify(cleanTeams), input.notifyMatchStart],
      );
    }
    return { favouriteTeams: cleanTeams, notifyMatchStart: input.notifyMatchStart };
  }
}
