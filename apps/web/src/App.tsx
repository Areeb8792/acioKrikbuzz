import { useEffect, useRef, useState } from 'react';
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
import { AuthModal } from './components/AuthModal.js';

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
    refreshPredictions,
    retryLoad,
  } = useMatchStore('demo');

  const [activeTab, setActiveTab] = useState<ActiveTab>('match');
  const [selectedBall, setSelectedBall] = useState<BallEvent | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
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
    const onFocusIn = (e: FocusEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') setKeyboardOpen(true);
    };
    const onFocusOut = () => setKeyboardOpen(false);
    window.addEventListener('focusin', onFocusIn);
    window.addEventListener('focusout', onFocusOut);
    return () => {
      window.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('focusout', onFocusOut);
    };
  }, []);

  const recentSix = balls.slice(-6);
  const lastBall = balls[balls.length - 1] ?? null;

  return (
    <div id="top">
      <TopNav
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        connectionStatus={connectionStatus}
        user={user}
        onOpenAuth={() => setAuthOpen(true)}
        onLogout={() => updateUserSession(null, null)}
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
          <div className="panel" aria-busy="true" aria-label="Loading live match">
            <p style={{ color: 'var(--secondary)', margin: 0 }}>
              Calibrating Krikbuzz Match Instrument…
            </p>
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
                      onClearPendingIntent={() => setPendingPredictionIntent(null)}
                      onRequireAuth={(intent) => {
                        setPendingPredictionIntent(intent);
                        setAuthOpen(true);
                      }}
                      onSubmitted={() => void refreshPredictions()}
                    />

                    <section className="panel" aria-label="Fan chat and Ask match shortcuts">
                      <div className="panel-header">
                        <h2 className="panel-title">Match Desk</h2>
                      </div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          type="button"
                          className="btn-tactile"
                          style={{ flex: 1 }}
                          onClick={() => setActiveTab('chat')}
                        >
                          Fan Chat
                        </button>
                        <button
                          type="button"
                          className="btn-tactile"
                          style={{ flex: 1 }}
                          onClick={() => setActiveTab('ask')}
                        >
                          Ask Match
                        </button>
                      </div>
                    </section>
                  </aside>
                </div>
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
                onClearPendingIntent={() => setPendingPredictionIntent(null)}
                onRequireAuth={(intent) => {
                  setPendingPredictionIntent(intent);
                  setAuthOpen(true);
                }}
                onSubmitted={() => void refreshPredictions()}
              />
            )}

            {activeTab === 'chat' && (
              <section className="panel">
                <h2 className="panel-title">Fan Chat</h2>
                <p style={{ color: 'var(--secondary)' }}>
                  Rate-limited & AI-moderated match chat will be connected in Phase 4.
                </p>
              </section>
            )}

            {activeTab === 'ask' && (
              <section className="panel">
                <h2 className="panel-title">Ask the Match</h2>
                <p style={{ color: 'var(--secondary)' }}>
                  Grounded Q&A with database citations will be connected in Phase 4.
                </p>
              </section>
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
            { id: 'scorecard', label: 'Card' },
            { id: 'predictions', label: 'Predict' },
            { id: 'chat', label: 'Chat' },
            { id: 'ask', label: 'Ask' },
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

      <BallReceiptModal ball={selectedBall} onClose={() => setSelectedBall(null)} />
      <AuthModal
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onSuccess={(u, token) => updateUserSession(u, token)}
      />
    </div>
  );
}
