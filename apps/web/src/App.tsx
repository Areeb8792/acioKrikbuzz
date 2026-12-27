import { useCallback, useEffect, useRef, useState } from 'react';
import type { BallEvent, PredictionBucket } from '@krikbuzz/contracts';
import { useMatchStore } from './state/useMatchStore.js';
import { TopNav, type ActiveTab } from './components/TopNav.js';
import { MatchInstrument } from './components/MatchInstrument.js';
import { StickyScoreStrip } from './components/StickyScoreStrip.js';
import { LivePlayersPanel } from './components/LivePlayersPanel.js';
import { OverBrassStrip } from './components/OverBrassStrip.js';
import { BallFeed } from './components/BallFeed.js';
import { BallReceiptModal } from './components/BallReceiptModal.js';
import { ScorecardView } from './components/ScorecardView.js';
import { PredictionsPanel } from './components/PredictionsPanel.js';
import { ChatPanel } from './components/ChatPanel.js';
import { AskPanel } from './components/AskPanel.js';
import { AuthModal } from './components/AuthModal.js';
import { MatchesDiscoveryView } from './components/MatchesDiscoveryView.js';
import { PushAlertsControl } from './components/PushAlertsControl.js';
import { WatchLiveView } from './components/WatchLiveView.js';

function playSoftInstrumentClick(isWicket: boolean, isBoundary: boolean) {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.value = isWicket ? 260 : isBoundary ? 660 : 440;
    gain.gain.setValueAtTime(0.04, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.09);
  } catch {
    // ignore audio restrictions
  }
}

export function App() {
  const {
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
    leaderboard,
    leaderboardScope,
    myPredictions,
    chatMessages,
    inningsSummaries,
    offlineSavedAt,
    refreshPredictions,
    retryLoad,
  } = useMatchStore('demo');

  const [activeTab, setActiveTab] = useState<ActiveTab>('match');
  const [selectedBall, setSelectedBall] = useState<BallEvent | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [authContextMessage, setAuthContextMessage] = useState<string | null>(null);
  const [chatDraft, setChatDraft] = useState('');
  const [pendingPredictionIntent, setPendingPredictionIntent] = useState<{
    cycle: number;
    innings: number;
    over: number;
    bucket: PredictionBucket;
  } | null>(null);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [stickyVisible, setStickyVisible] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  const instrumentRef = useRef<HTMLDivElement | null>(null);

  const handleOpenAuth = useCallback(() => {
    setAuthContextMessage(null);
    setAuthOpen(true);
  }, []);

  const handleCloseAuth = useCallback(() => {
    setAuthOpen(false);
    setAuthContextMessage(null);
  }, []);

  const handleAuthSuccess = useCallback(
    (nextUser: NonNullable<typeof user>, token: string) => {
      updateUserSession(nextUser, token);
      setAuthContextMessage(null);
    },
    [updateUserSession],
  );

  const handleLogout = useCallback(() => {
    updateUserSession(null, null);
    setPendingPredictionIntent(null);
    setAuthContextMessage(null);
  }, [updateUserSession]);

  const handleAuthExpired = useCallback(() => {
    updateUserSession(null, null);
    setAuthContextMessage('Your session expired. Sign in again to continue.');
    setAuthOpen(true);
  }, [updateUserSession]);

  const handleCloseBall = useCallback(() => setSelectedBall(null), []);
  const handleClearPendingIntent = useCallback(() => setPendingPredictionIntent(null), []);
  const handleSubmittedPrediction = useCallback(() => {
    void refreshPredictions();
  }, [refreshPredictions]);

  const handleRequireAuthPrediction = useCallback(
    (intent: { cycle: number; innings: number; over: number; bucket: PredictionBucket }) => {
      setPendingPredictionIntent(intent);
      setAuthContextMessage(
        `Sign in or create an account to confirm your ${intent.bucket} pick for Over ${intent.over}.`,
      );
      setAuthOpen(true);
    },
    [],
  );

  const handleRequireAuthChat = useCallback(() => {
    setAuthContextMessage(
      chatDraft.trim()
        ? 'Sign in or create an account to post your fan chat message.'
        : 'Sign in or create an account to join fan chat.',
    );
    setAuthOpen(true);
  }, [chatDraft]);

  useEffect(() => {
    const el = instrumentRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setStickyVisible(!entry.isIntersecting);
      },
      { threshold: 0.08 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading]);

  useEffect(() => {
    const latest = balls[balls.length - 1];
    if (!soundEnabled || !latest) return;
    const br = latest.batRuns ?? latest.runs;
    playSoftInstrumentClick(latest.wicket, br === 4 || br === 6);
  }, [balls, soundEnabled]);

  useEffect(() => {
    let blurTimer: number | null = null;
    const onFocusIn = (e: FocusEvent) => {
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
      const target = e.target as HTMLElement | null;
      if (!target || target.closest('[role="dialog"]')) return;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') setKeyboardOpen(true);
    };
    const onFocusOut = () => {
      if (blurTimer !== null) window.clearTimeout(blurTimer);
      // Delay restoring mobile bottom nav so tapping Send/Submit never lands on a newly shown nav bar mid-click
      blurTimer = window.setTimeout(() => {
        const activeTag = document.activeElement?.tagName;
        if (activeTag !== 'INPUT' && activeTag !== 'TEXTAREA') {
          setKeyboardOpen(false);
        }
      }, 200);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault();
        setActiveTab('ask');
        window.setTimeout(() => document.getElementById('ask-input')?.focus(), 40);
      }
    };
    window.addEventListener('focusin', onFocusIn);
    window.addEventListener('focusout', onFocusOut);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      if (blurTimer !== null) window.clearTimeout(blurTimer);
      window.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('focusout', onFocusOut);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const recentSix = balls.slice(-6);
  const lastBall = balls[balls.length - 1] ?? null;
  const anyModalOpen = authOpen || Boolean(selectedBall);

  return (
    <div id="top">
      <div inert={anyModalOpen} aria-hidden={anyModalOpen ? 'true' : undefined}>
      <TopNav
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        connectionStatus={connectionStatus}
        user={user}
        onOpenAuth={handleOpenAuth}
        onLogout={handleLogout}
      />

      {match && (
        <StickyScoreStrip
          visible={stickyVisible}
          match={match}
          lastBall={lastBall}
          onSelectLastBall={setSelectedBall}
          onScrollTop={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
        />
      )}

      <main className="app-shell">
        {connectionStatus === 'offline' && offlineSavedAt && (
          <div className="banner banner--result" role="status">
            <span>
              Offline · last updated{' '}
              {new Date(offlineSavedAt).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })}{' '}
              (cached public scorecard)
            </span>
          </div>
        )}

        {reconnectRecap && (
          <div className="banner banner--recovery" role="status" aria-live="polite">
            <span>{reconnectRecap.text}</span>
            <button
              type="button"
              className="btn-tactile btn-compact"
              onClick={dismissReconnectRecap}
            >
              OK
            </button>
          </div>
        )}

        {errorMessage && (
          <div className="banner banner--error" role="alert">
            <span>{errorMessage}</span>
            <button type="button" className="btn-tactile btn-compact" onClick={retryLoad}>
              Retry
            </button>
          </div>
        )}

        {loading || !match || !scoreboard ? (
          <div className="panel" aria-busy="true" aria-label="Loading live match" style={{ display: 'grid', gap: 10 }}>
            <p style={{ color: 'var(--secondary)', margin: 0 }}>
              Calibrating Krikbuzz Match Instrument…
            </p>
            <div className="skeleton-line" style={{ width: '62%' }} />
            <div className="skeleton-line" style={{ width: '88%' }} />
            <div className="skeleton-line" style={{ width: '44%' }} />
          </div>
        ) : (
          <>
            <div ref={instrumentRef}>
              <MatchInstrument
                match={match}
                scoreboard={scoreboard}
                recentSix={recentSix}
                pulseKind={lastPulse.kind}
                dismissedResultText={dismissedResultText}
                onDismissResult={dismissLastResult}
                onSelectBall={setSelectedBall}
                onOpenOverStrip={() => {
                  setActiveTab('match');
                  document.getElementById('over-brass-strip')?.scrollIntoView({ behavior: 'smooth' });
                }}
                onOpenAsk={() => setActiveTab('ask')}
                soundEnabled={soundEnabled}
                onToggleSound={() => setSoundEnabled((s) => !s)}
              />
            </div>

            <div className="leather-rail">
              <div className="leather-rail-inner">
                <span>
                  {lastBall
                    ? `Last ball (${lastBall.over - 1}.${lastBall.ball}): ${lastBall.commentary ?? lastBall.provisionalCommentary ?? `${lastBall.runs} runs`}`
                    : 'Waiting for delivery stream'}
                </span>
                <span className="tabular" style={{ color: 'var(--brass-edge)' }}>
                  Seq #{match.lastSeq}
                </span>
              </div>
            </div>

            {activeTab === 'match' && (
              <>
                <LivePlayersPanel
                  scoreboard={scoreboard}
                  balls={balls}
                  onOpenScorecard={() => setActiveTab('scorecard')}
                />

                <div className="workspace-split">
                  <div>
                    <OverBrassStrip
                      overs={scoreboard.overSummaries}
                      currentInnings={scoreboard.innings}
                    />
                    <BallFeed
                      balls={balls}
                      currentInnings={scoreboard.innings}
                      onSelectBall={setSelectedBall}
                    />
                  </div>

                  <aside style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    <PredictionsPanel
                      match={match}
                      user={user}
                      leaderboard={leaderboard}
                      leaderboardScope={leaderboardScope}
                      myPredictions={myPredictions}
                      compact
                      isOffline={connectionStatus === 'offline'}
                      pendingIntent={pendingPredictionIntent}
                      onClearPendingIntent={handleClearPendingIntent}
                      onRequireAuth={handleRequireAuthPrediction}
                      onAuthExpired={handleAuthExpired}
                      onSubmitted={handleSubmittedPrediction}
                    />

                    <AskPanel
                      matchId={match.id}
                      balls={balls}
                      onInspectBall={setSelectedBall}
                    />

                    <ChatPanel
                      matchId={match.id}
                      messages={chatMessages}
                      user={user}
                      draft={chatDraft}
                      onDraftChange={setChatDraft}
                      isOffline={connectionStatus === 'offline'}
                      onRequireAuth={handleRequireAuthChat}
                      onAuthExpired={handleAuthExpired}
                    />

                    <PushAlertsControl matchId={match.id} />
                  </aside>
                </div>

                {inningsSummaries.length > 0 && (
                  <section className="panel" style={{ marginTop: 14 }} aria-label="Innings highlights">
                    <div className="panel-header">
                      <h2 className="panel-title">Innings Highlights (Grounded Summary)</h2>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {inningsSummaries.slice(0, 2).map((sum) => (
                        <div key={`${sum.cycle}-${sum.innings}`} className="receipt-cell">
                          <div style={{ fontWeight: 700, color: 'var(--brass-edge)', marginBottom: 4 }}>
                            Cycle #{sum.cycle} · Innings {sum.innings}
                          </div>
                          <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--ivory)', fontSize: '0.86rem' }}>
                            {sum.highlights.map((h, i) => (
                              <li key={i} style={{ marginBottom: 3 }}>
                                {h.text}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  </section>
                )}
              </>
            )}

            {activeTab === 'scorecard' && <ScorecardView scoreboard={scoreboard} />}

            {activeTab === 'predictions' && (
              <PredictionsPanel
                match={match}
                user={user}
                leaderboard={leaderboard}
                leaderboardScope={leaderboardScope}
                myPredictions={myPredictions}
                isOffline={connectionStatus === 'offline'}
                pendingIntent={pendingPredictionIntent}
                onClearPendingIntent={handleClearPendingIntent}
                onRequireAuth={handleRequireAuthPrediction}
                onAuthExpired={handleAuthExpired}
                onSubmitted={handleSubmittedPrediction}
              />
            )}

            {activeTab === 'chat' && (
              <ChatPanel
                matchId={match.id}
                messages={chatMessages}
                user={user}
                draft={chatDraft}
                onDraftChange={setChatDraft}
                isOffline={connectionStatus === 'offline'}
                onRequireAuth={handleRequireAuthChat}
                onAuthExpired={handleAuthExpired}
              />
            )}

            {activeTab === 'ask' && (
              <AskPanel
                matchId={match.id}
                balls={balls}
                onInspectBall={setSelectedBall}
              />
            )}

            {activeTab === 'matches' && (
              <MatchesDiscoveryView
                demoMatch={match}
                demoRuns={scoreboard.inningsState.runs}
                demoWickets={scoreboard.inningsState.wickets}
                onSelectDemo={() => setActiveTab('match')}
              />
            )}

            {activeTab === 'watch' && (
              <WatchLiveView
                user={user}
                isOffline={connectionStatus === 'offline'}
                onRequireAuthChat={handleRequireAuthChat}
                onAuthExpired={handleAuthExpired}
                onOpenDemo={() => setActiveTab('match')}
              />
            )}
          </>
        )}
      </main>

      <nav
        className={`mobile-bottom-nav ${keyboardOpen ? 'mobile-bottom-nav--hidden' : ''}`}
        aria-label="Mobile navigation"
        role="tablist"
      >
        {(
          [
            { id: 'match', label: 'Live' },
            { id: 'watch', label: 'Watch' },
            { id: 'scorecard', label: 'Card' },
            { id: 'predictions', label: 'Predict' },
            { id: 'chat', label: 'Chat' },
            { id: 'ask', label: 'Ask' },
            { id: 'matches', label: 'More' },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={activeTab === item.id}
            className="mobile-nav-btn"
            onClick={() => setActiveTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>
      </div>

      <BallReceiptModal ball={selectedBall} onClose={handleCloseBall} />
      <AuthModal
        open={authOpen}
        contextMessage={authContextMessage}
        onClose={handleCloseAuth}
        onSuccess={handleAuthSuccess}
      />
    </div>
  );
}
