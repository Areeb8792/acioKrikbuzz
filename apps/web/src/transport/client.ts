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

export function buildWsUrl(matchId: string, sinceSeq: number): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${sinceSeq}`;
}
