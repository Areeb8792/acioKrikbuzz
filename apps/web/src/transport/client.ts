import type {
  AskResponse,
  AuthResponse,
  BallEvent,
  ChatEvent,
  InningsSummaryEvent,
  LeaderboardResponse,
  MatchSummary,
  PredictionBucket,
  UserPublic,
} from '@krikbuzz/contracts';
import type { MatchReducerState } from './types.js';

export interface PredictionRecord {
  id: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  actualRuns: number | null;
  actualBucket: PredictionBucket | null;
  status: 'pending' | 'settled' | 'void';
  createdAt: string;
  settledAt: string | null;
}

export interface MatchSnapshotResponse {
  match: MatchSummary;
  scoreboard: MatchReducerState;
  recentBalls: BallEvent[];
  leaderboardVersion: number;
  asOfSeq: number;
}

const TOKEN_STORAGE_KEY = 'krikbuzz_auth_token';

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage failures in private browsing
  }
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function requestJson<T>(
  url: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const activeToken = token !== undefined ? token : getStoredToken();
  if (activeToken) {
    headers.set('authorization', `Bearer ${activeToken}`);
  }

  const res = await fetch(url, { ...options, headers });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiError(res.status, 'Unexpected non-JSON server response');
  }

  if (!res.ok) {
    const errMsg =
      data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
        ? data.error
        : `Request failed (${res.status})`;
    throw new ApiError(res.status, errMsg);
  }
  return data as T;
}

export function fetchSnapshot(matchId = 'demo'): Promise<MatchSnapshotResponse> {
  return requestJson<MatchSnapshotResponse>(`/api/matches/${encodeURIComponent(matchId)}/snapshot`);
}

export function fetchBallsSince(matchId: string, sinceSeq: number): Promise<{ balls: BallEvent[] }> {
  return requestJson<{ balls: BallEvent[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/balls?since=${sinceSeq}`,
  );
}

export function signupUser(payload: {
  email: string;
  password: string;
  name: string;
}): Promise<AuthResponse> {
  return requestJson<AuthResponse>('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function loginUser(payload: { email: string; password: string }): Promise<AuthResponse> {
  return requestJson<AuthResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchCurrentUser(): Promise<{ user: UserPublic }> {
  return requestJson<{ user: UserPublic }>('/api/auth/me');
}

export function fetchLeaderboard(matchId = 'demo'): Promise<LeaderboardResponse> {
  return requestJson<LeaderboardResponse>(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`);
}

export function fetchMyPredictions(matchId = 'demo'): Promise<{ predictions: PredictionRecord[] }> {
  return requestJson<{ predictions: PredictionRecord[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/predictions/me`,
  );
}

export function submitPrediction(
  matchId: string,
  payload: { innings: number; over: number; bucket: PredictionBucket; cycle?: number },
): Promise<{ prediction: PredictionRecord }> {
  return requestJson<{ prediction: PredictionRecord }>(
    `/api/matches/${encodeURIComponent(matchId)}/predictions`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export function fetchBallBySeq(matchId: string, seq: number): Promise<{ ball: BallEvent }> {
  return requestJson<{ ball: BallEvent }>(
    `/api/matches/${encodeURIComponent(matchId)}/balls/${seq}`,
  );
}

export function fetchChatMessages(matchId = 'demo'): Promise<{ messages: ChatEvent[] }> {
  return requestJson<{ messages: ChatEvent[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/chat`,
  );
}

export function sendChatMessage(
  matchId: string,
  payload: { text: string; clientNonce?: string },
): Promise<{ message: ChatEvent }> {
  return requestJson<{ message: ChatEvent }>(
    `/api/matches/${encodeURIComponent(matchId)}/chat`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export function askMatchQuestion(matchId: string, question: string): Promise<AskResponse> {
  return requestJson<AskResponse>(
    `/api/matches/${encodeURIComponent(matchId)}/ask`,
    {
      method: 'POST',
      body: JSON.stringify({ question }),
    },
  );
}

export function fetchInningsSummaries(matchId = 'demo'): Promise<{
  summaries: Array<{
    cycle: number;
    innings: number;
    highlights: InningsSummaryEvent['highlights'];
    model: string | null;
    generatedAt: string;
  }>;
}> {
  return requestJson(`/api/matches/${encodeURIComponent(matchId)}/summaries`);
}

export interface ExternalScoreInnings {
  inning: string;
  runs: number;
  wickets: number;
  overs: number;
}

export interface ExternalMatchSummary {
  id: string;
  provider: string;
  externalId: string;
  title: string;
  series: string | null;
  matchType: string;
  statusState: 'live' | 'scheduled' | 'completed' | 'delayed' | 'stale';
  statusText: string;
  venue: string | null;
  startTime: string | null;
  teams: string[];
  score: ExternalScoreInnings[];
  sourceUpdatedAt: string | null;
  fetchedAt: string;
}

export interface ExternalMatchesResponse {
  configured: boolean;
  provider: string;
  quotaUsedToday: number;
  quotaLimit: number;
  quotaExhausted?: boolean;
  cacheTtlSec: number;
  nextRefreshAt?: string | null;
  snapshotNotice?: string;
  lastError: string | null;
  matches: ExternalMatchSummary[];
}

export function fetchExternalMatches(filters: { status?: string; q?: string } = {}): Promise<ExternalMatchesResponse> {
  const qs = new URLSearchParams();
  if (filters.status && filters.status !== 'all') qs.set('status', filters.status);
  if (filters.q && filters.q.trim()) qs.set('q', filters.q.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return requestJson<ExternalMatchesResponse>(`/api/external/matches${suffix}`);
}

export function fetchPushVapidKey(): Promise<{ publicKey: string; enabled: boolean }> {
  return requestJson('/api/push/vapid-key');
}

export function fetchPushStatus(endpoint?: string): Promise<{
  subscribed: boolean;
  notifyWickets: boolean;
  notifyInnings: boolean;
  totalSubscribers: number;
}> {
  const qs = endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : '';
  return requestJson(`/api/push/status${qs}`);
}

export function subscribePush(payload: {
  clientId: string;
  matchId: string;
  notifyWickets: boolean;
  notifyInnings: boolean;
  subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  };
}): Promise<{ subscribed: boolean }> {
  return requestJson('/api/push/subscribe', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function unsubscribePush(endpoint: string): Promise<{ removed: boolean }> {
  return requestJson('/api/push/subscribe', {
    method: 'DELETE',
    body: JSON.stringify({ endpoint }),
  });
}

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

export interface FanPreferences {
  favouriteTeams: string[];
  notifyMatchStart: boolean;
}

export function fetchBroadcasts(filters: { status?: string; kind?: string; q?: string; team?: string } = {}): Promise<{
  broadcasts: CuratedBroadcast[];
}> {
  const qs = new URLSearchParams();
  if (filters.status && filters.status !== 'all') qs.set('status', filters.status);
  if (filters.kind && filters.kind !== 'all') qs.set('kind', filters.kind);
  if (filters.q && filters.q.trim()) qs.set('q', filters.q.trim());
  if (filters.team && filters.team.trim()) qs.set('team', filters.team.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return requestJson(`/api/broadcasts${suffix}`);
}

export function fetchBroadcastDetail(id: string): Promise<{
  broadcast: CuratedBroadcast;
  externalMatch: ExternalMatchSummary | null;
}> {
  return requestJson(`/api/broadcasts/${encodeURIComponent(id)}`);
}

export function upsertAdminBroadcast(payload: {
  id?: string;
  externalMatchId: string;
  provider: BroadcastProviderKind;
  sourceName: string;
  channelHandle?: string;
  videoIdOrUrl?: string;
  embedUrl?: string;
  officialUrl: string;
  title: string;
  matchTitle: string;
  competition?: string;
  teams?: string[];
  status: BroadcastStatus;
  kind: BroadcastContentKind;
  isEmbeddable?: boolean;
  scheduledStart?: string | null;
  isFeatured?: boolean;
}): Promise<{ broadcast: CuratedBroadcast }> {
  return requestJson('/api/admin/broadcasts', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchFanPreferences(clientId: string): Promise<FanPreferences> {
  return requestJson(`/api/preferences?clientId=${encodeURIComponent(clientId)}`);
}

export function saveFanPreferences(payload: {
  clientId: string;
  favouriteTeams: string[];
  notifyMatchStart: boolean;
}): Promise<FanPreferences> {
  return requestJson('/api/preferences', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function buildWsUrl(matchId: string, sinceSeq: number): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${sinceSeq}`;
}
