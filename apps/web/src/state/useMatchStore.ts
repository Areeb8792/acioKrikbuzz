import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BallEvent,
  ChatEvent,
  InningsSummaryEvent,
  LeaderboardEntry,
  MatchSummary,
  UserPublic,
  WsServerEvent,
} from '@krikbuzz/contracts';
import {
  ApiError,
  buildWsUrl,
  fetchBallsSince,
  fetchChatMessages,
  fetchCurrentUser,
  fetchInningsSummaries,
  fetchLeaderboard,
  fetchMyPredictions,
  fetchSnapshot,
  getStoredToken,
  setStoredToken,
  type PredictionRecord,
} from '../transport/client.js';
import type { MatchReducerState } from '../transport/types.js';
import { applyBallEventToClientState } from './applyBallToClient.js';
import { loadPublicScorecardCache, savePublicScorecardCache } from './offlineCache.js';

export type ConnectionStatus =
  | 'connecting'
  | 'live'
  | 'catching_up'
  | 'reconnecting'
  | 'offline'
  | 'error';

export interface ReconnectRecap {
  id: number;
  text: string;
}

const MAX_IN_MEMORY_BALLS = 240;

function formatRecap(balls: BallEvent[]): string {
  const byInnings = new Map<string, { cycle: number; innings: number; count: number; runs: number; wickets: number }>();
  for (const b of balls) {
    const key = `${b.cycle}:${b.innings}`;
    const bucket = byInnings.get(key) ?? {
      cycle: b.cycle,
      innings: b.innings,
      count: 0,
      runs: 0,
      wickets: 0,
    };
    bucket.count += 1;
    bucket.runs += b.runs;
    if (b.wicket) bucket.wickets += 1;
    byInnings.set(key, bucket);
  }

  const parts = Array.from(byInnings.values());
  if (parts.length === 1) {
    const p = parts[0]!;
    return `Caught up · ${p.count} ${p.count === 1 ? 'delivery' : 'deliveries'} · ${p.runs} ${p.runs === 1 ? 'run' : 'runs'} · ${p.wickets} ${p.wickets === 1 ? 'wicket' : 'wickets'}`;
  }

  const segments = parts.map(
    (p) =>
      `Inn ${p.innings}: ${p.count} ${p.count === 1 ? 'delivery' : 'deliveries'}, ${p.runs} ${p.runs === 1 ? 'run' : 'runs'}, ${p.wickets} ${p.wickets === 1 ? 'wicket' : 'wickets'}`,
  );
  return `Caught up · ${segments.join(' · ')}`;
}

export function useMatchStore(matchId = 'demo') {
  const [match, setMatch] = useState<MatchSummary | null>(null);
  const [scoreboard, setScoreboard] = useState<MatchReducerState | null>(null);
  const [balls, setBalls] = useState<BallEvent[]>([]);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reconnectRecap, setReconnectRecap] = useState<ReconnectRecap | null>(null);
  const [lastPulse, setLastPulse] = useState<{ seq: number; kind: 'boundary' | 'wicket' | null }>({
    seq: 0,
    kind: null,
  });
  const [dismissedResultText, setDismissedResultText] = useState<string | null>(null);
  const [user, setUser] = useState<UserPublic | null>(null);
  const [leaderboardVersion, setLeaderboardVersion] = useState<number>(0);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [leaderboardScope, setLeaderboardScope] = useState<string>('Cumulative Demo Leaderboard');
  const [myPredictions, setMyPredictions] = useState<PredictionRecord[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatEvent[]>([]);
  const [inningsSummaries, setInningsSummaries] = useState<
    Array<{ cycle: number; innings: number; highlights: InningsSummaryEvent['highlights'] }>
  >([]);
  const [offlineSavedAt, setOfflineSavedAt] = useState<string | null>(null);

  const lastAppliedSeqRef = useRef<number>(0);
  const gapBufferRef = useRef<Map<number, BallEvent>>(new Map());
  const matchRef = useRef<MatchSummary | null>(null);
  const scoreboardRef = useRef<MatchReducerState | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const hadConnectedOnceRef = useRef(false);
  const interruptedRef = useRef(false);
  const recoveredBurstRef = useRef<BallEvent[]>([]);
  const recapFlushTimerRef = useRef<number | null>(null);
  const gapHealInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  const updateUserSession = useCallback((nextUser: UserPublic | null, token?: string | null) => {
    if (token !== undefined) setStoredToken(token);
    setUser(nextUser);
    if (!nextUser) {
      setMyPredictions([]);
    }
  }, []);

  useEffect(() => {
    const token = getStoredToken();
    if (!token) return;
    fetchCurrentUser()
      .then((res) => {
        if (mountedRef.current) setUser(res.user);
      })
      .catch(() => {
        setStoredToken(null);
      });
  }, []);

  const refreshLeaderboardAndPicks = useCallback(async (hasUser: boolean) => {
    try {
      const [lb, chatRes, sumRes] = await Promise.all([
        fetchLeaderboard(matchId),
        fetchChatMessages(matchId),
        fetchInningsSummaries(matchId),
      ]);
      if (mountedRef.current) {
        setLeaderboard(lb.entries);
        setLeaderboardVersion(lb.version);
        setLeaderboardScope(lb.scope);
        setChatMessages(chatRes.messages);
        setInningsSummaries(
          sumRes.summaries.map((s) => ({
            cycle: s.cycle,
            innings: s.innings,
            highlights: s.highlights,
          })),
        );
      }
      if (hasUser) {
        try {
          const mine = await fetchMyPredictions(matchId);
          if (mountedRef.current) setMyPredictions(mine.predictions);
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            setStoredToken(null);
            if (mountedRef.current) {
              setUser(null);
              setMyPredictions([]);
            }
          }
        }
      } else if (mountedRef.current) {
        setMyPredictions([]);
      }
    } catch {
      // non-fatal
    }
  }, [matchId]);

  const syncFromSnapshot = useCallback(async () => {
    const snap = await fetchSnapshot(matchId);
    if (!mountedRef.current) return snap;
    matchRef.current = snap.match;
    scoreboardRef.current = snap.scoreboard;
    lastAppliedSeqRef.current = snap.asOfSeq;
    gapBufferRef.current.clear();
    setMatch(snap.match);
    setScoreboard(snap.scoreboard);
    setBalls(snap.recentBalls.slice(-MAX_IN_MEMORY_BALLS));
    setLeaderboardVersion(snap.leaderboardVersion);
    setErrorMessage(null);
    setOfflineSavedAt(null);
    void savePublicScorecardCache(matchId, snap);
    return snap;
  }, [matchId]);

  const applySequentialBall = useCallback(
    (ball: BallEvent, isRecovery: boolean) => {
      if (ball.seq <= lastAppliedSeqRef.current) return;

      const curMatch = matchRef.current;
      const curState = scoreboardRef.current;
      if (!curMatch || !curState) return;

      const applied = applyBallEventToClientState(curState, curMatch, ball);
      matchRef.current = applied.nextMatch;
      scoreboardRef.current = applied.nextState;
      lastAppliedSeqRef.current = ball.seq;

      setMatch(applied.nextMatch);
      setScoreboard(applied.nextState);
      setBalls((prev) => {
        if (prev.some((b) => b.seq === ball.seq)) return prev;
        const next = [...prev, ball];
        const trimmed = next.length > MAX_IN_MEMORY_BALLS ? next.slice(-MAX_IN_MEMORY_BALLS) : next;
        void savePublicScorecardCache(matchId, {
          match: applied.nextMatch,
          scoreboard: applied.nextState,
          recentBalls: trimmed.slice(-60),
          leaderboardVersion,
          asOfSeq: ball.seq,
        });
        return trimmed;
      });

      if (!isRecovery) {
        if (ball.wicket) {
          setLastPulse({ seq: ball.seq, kind: 'wicket' });
        } else if (ball.batRuns === 4 || ball.batRuns === 6) {
          setLastPulse({ seq: ball.seq, kind: 'boundary' });
        }
      }

      if (applied.needsSnapshotSync) {
        void syncFromSnapshot();
      }
    },
    [syncFromSnapshot],
  );

  const flushGapBuffer = useCallback(
    (isRecovery: boolean) => {
      while (true) {
        const nextSeq = lastAppliedSeqRef.current + 1;
        const buffered = gapBufferRef.current.get(nextSeq);
        if (!buffered) break;
        gapBufferRef.current.delete(nextSeq);
        applySequentialBall(buffered, isRecovery);
      }
    },
    [applySequentialBall],
  );

  const healGapViaRest = useCallback(async () => {
    if (gapHealInFlightRef.current) return;
    gapHealInFlightRef.current = true;
    setConnectionStatus('catching_up');
    try {
      const { balls: missed } = await fetchBallsSince(matchId, lastAppliedSeqRef.current);
      if (!mountedRef.current) return;
      for (const b of missed) {
        applySequentialBall(b, true);
      }
      flushGapBuffer(true);
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        setConnectionStatus('live');
      }
    } catch {
      // Will retry on next reconnect or gap
    } finally {
      gapHealInFlightRef.current = false;
    }
  }, [applySequentialBall, flushGapBuffer, matchId]);

  const scheduleReconnectRecap = useCallback((ball: BallEvent) => {
    recoveredBurstRef.current.push(ball);
    if (recapFlushTimerRef.current !== null) {
      window.clearTimeout(recapFlushTimerRef.current);
    }
    recapFlushTimerRef.current = window.setTimeout(() => {
      if (recoveredBurstRef.current.length > 0 && mountedRef.current) {
        setReconnectRecap({
          id: Date.now(),
          text: formatRecap(recoveredBurstRef.current),
        });
      }
      recoveredBurstRef.current = [];
      interruptedRef.current = false;
      setConnectionStatus('live');
    }, 350);
  }, []);

  const handleIncomingBall = useCallback(
    (ball: BallEvent) => {
      if (ball.seq <= lastAppliedSeqRef.current) return;

      const isCatchingUp = interruptedRef.current;

      if (ball.seq === lastAppliedSeqRef.current + 1) {
        applySequentialBall(ball, isCatchingUp);
        flushGapBuffer(isCatchingUp);
        if (isCatchingUp) {
          scheduleReconnectRecap(ball);
        }
        return;
      }

      // Gap detected: buffer newer ball without advancing cursor past hole
      gapBufferRef.current.set(ball.seq, ball);
      void healGapViaRest();
    },
    [applySequentialBall, flushGapBuffer, healGapViaRest, scheduleReconnectRecap],
  );

  const connectWs = useCallback(() => {
    if (!mountedRef.current) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setConnectionStatus('offline');
      interruptedRef.current = true;
      return;
    }

    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    if (wsRef.current) {
      try {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onerror = null;
        wsRef.current.onclose = null;
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }

    const since = lastAppliedSeqRef.current;
    setConnectionStatus(interruptedRef.current ? 'catching_up' : 'connecting');

    const ws = new WebSocket(buildWsUrl(matchId, since));
    wsRef.current = ws;

    ws.onopen = () => {
      if (!mountedRef.current) return;
      const reconnecting = hadConnectedOnceRef.current || interruptedRef.current;
      reconnectAttemptRef.current = 0;
      hadConnectedOnceRef.current = true;
      if (reconnecting) {
        // Recover missed chat, leaderboard, and innings summaries unconditionally on WS reconnect
        void refreshLeaderboardAndPicks(Boolean(getStoredToken()));
      }
      if (!interruptedRef.current) {
        setConnectionStatus('live');
      } else {
        // If no balls were missed during outage, clear catching_up shortly after open
        if (recapFlushTimerRef.current !== null) window.clearTimeout(recapFlushTimerRef.current);
        recapFlushTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) {
            if (recoveredBurstRef.current.length > 0) {
              setReconnectRecap({
                id: Date.now(),
                text: formatRecap(recoveredBurstRef.current),
              });
            }
            recoveredBurstRef.current = [];
            interruptedRef.current = false;
            setConnectionStatus('live');
          }
        }, 450);
      }
    };

    ws.onmessage = (msg) => {
      if (!mountedRef.current) return;
      try {
        const parsed = JSON.parse(String(msg.data)) as WsServerEvent | { type: 'resync_required' };
        if (parsed.type === 'resync_required') {
          void syncFromSnapshot().then(() => connectWs());
          return;
        }
        if (parsed.type === 'ball') {
          handleIncomingBall(parsed);
          return;
        }
        if (parsed.type === 'commentary') {
          setBalls((prev) =>
            prev.map((b) =>
              b.seq === parsed.ballSeq
                ? { ...b, commentary: parsed.text, commentarySource: parsed.source }
                : b,
            ),
          );
          return;
        }
        if (parsed.type === 'chat') {
          setChatMessages((prev) => {
            if (prev.some((m) => m.messageId === parsed.messageId)) return prev;
            return [...prev, parsed].slice(-80);
          });
          return;
        }
        if (parsed.type === 'innings_summary') {
          setInningsSummaries((prev) => {
            const exists = prev.some(
              (s) => s.cycle === parsed.cycle && s.innings === parsed.innings,
            );
            if (exists) return prev;
            return [
              { cycle: parsed.cycle, innings: parsed.innings, highlights: parsed.highlights },
              ...prev,
            ].slice(0, 4);
          });
          return;
        }
        if (parsed.type === 'leaderboard') {
          setLeaderboard(parsed.entries);
          setLeaderboardVersion(parsed.version);
          if (getStoredToken()) {
            void fetchMyPredictions(matchId).then((r) => {
              if (mountedRef.current) setMyPredictions(r.predictions);
            }).catch(() => {});
          }
          return;
        }
        if (parsed.type === 'innings_end' || parsed.type === 'match_reset') {
          void syncFromSnapshot();
        }
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onclose = () => {
      if (!mountedRef.current) return;
      if (hadConnectedOnceRef.current) {
        interruptedRef.current = true;
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setConnectionStatus('offline');
        return;
      }

      setConnectionStatus('reconnecting');
      const attempt = reconnectAttemptRef.current++;
      const backoff = Math.min(15000, 500 * 2 ** Math.min(attempt, 5));
      const jitter = Math.floor(Math.random() * 350);
      reconnectTimerRef.current = window.setTimeout(() => {
        connectWs();
      }, backoff + jitter);
    };

    ws.onerror = () => {
      // onclose handles reconnect backoff
    };
  }, [handleIncomingBall, matchId, refreshLeaderboardAndPicks, syncFromSnapshot]);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    setLoading(true);
    syncFromSnapshot()
      .then(() => {
        if (cancelled) return;
        setLoading(false);
        connectWs();
      })
      .catch(async (err) => {
        if (cancelled) return;
        const cached = await loadPublicScorecardCache(matchId);
        if (cached && mountedRef.current && !cancelled) {
          matchRef.current = cached.match;
          scoreboardRef.current = cached.scoreboard;
          lastAppliedSeqRef.current = cached.asOfSeq;
          setMatch(cached.match);
          setScoreboard(cached.scoreboard);
          setBalls(cached.recentBalls);
          setOfflineSavedAt(cached.savedAt);
          setLoading(false);
          setConnectionStatus('offline');
          return;
        }
        setLoading(false);
        setConnectionStatus('error');
        setErrorMessage(err instanceof Error ? err.message : 'Unable to load match');
      });

    const handleOnline = () => {
      if (!mountedRef.current) return;
      if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
      connectWs();
    };
    const handleOffline = () => {
      if (!mountedRef.current) return;
      interruptedRef.current = true;
      setConnectionStatus('offline');
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      cancelled = true;
      mountedRef.current = false;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
      if (recapFlushTimerRef.current !== null) window.clearTimeout(recapFlushTimerRef.current);
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
      }
    };
  }, [connectWs, syncFromSnapshot]);

  const retryLoad = useCallback(() => {
    setLoading(true);
    setErrorMessage(null);
    syncFromSnapshot()
      .then(() => {
        setLoading(false);
        connectWs();
      })
      .catch((err) => {
        setLoading(false);
        setConnectionStatus('error');
        setErrorMessage(err instanceof Error ? err.message : 'Unable to load match');
      });
  }, [connectWs, syncFromSnapshot]);

  useEffect(() => {
    void refreshLeaderboardAndPicks(Boolean(user));
  }, [user, refreshLeaderboardAndPicks]);

  const dismissReconnectRecap = useCallback(() => setReconnectRecap(null), []);
  const dismissLastResult = useCallback((text: string) => setDismissedResultText(text), []);
  const refreshPredictions = useCallback(
    () => refreshLeaderboardAndPicks(Boolean(user)),
    [refreshLeaderboardAndPicks, user],
  );

  return {
    match,
    scoreboard,
    balls,
    connectionStatus,
    errorMessage,
    loading,
    reconnectRecap,
    dismissReconnectRecap,
    lastPulse,
    dismissedResultText,
    dismissLastResult,
    user,
    updateUserSession,
    leaderboardVersion,
    leaderboard,
    leaderboardScope,
    myPredictions,
    chatMessages,
    inningsSummaries,
    offlineSavedAt,
    refreshPredictions,
    retryLoad,
  };
}
