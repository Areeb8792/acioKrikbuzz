import { useEffect, useState } from 'react';
import {
  PREDICTION_BUCKETS,
  type LeaderboardEntry,
  type MatchSummary,
  type PredictionBucket,
  type UserPublic,
} from '@krikbuzz/contracts';
import {
  ApiError,
  submitPrediction,
  type PredictionRecord,
} from '../transport/client.js';

interface PredictionsPanelProps {
  match: MatchSummary;
  user: UserPublic | null;
  leaderboard: LeaderboardEntry[];
  leaderboardScope: string;
  myPredictions: PredictionRecord[];
  compact?: boolean;
  isOffline?: boolean;
  onRequireAuth: (pendingIntent: {
    cycle: number;
    innings: number;
    over: number;
    bucket: PredictionBucket;
  }) => void;
  pendingIntent?: {
    cycle: number;
    innings: number;
    over: number;
    bucket: PredictionBucket;
  } | null;
  onClearPendingIntent?: () => void;
  onAuthExpired?: () => void;
  onSubmitted: () => void;
}

function explainPoints(p: PredictionRecord): string {
  if (p.status === 'pending') return 'Pending — settles when over completes';
  if (p.status === 'void') return 'Void — innings ended before over started';
  if (p.points === 10) {
    return `Exact hit (+10 pts): picked ${p.bucket}, actual ${p.actualRuns ?? 0} runs (${p.actualBucket})`;
  }
  if (p.points === 3) {
    return `Adjacent bucket (+3 pts): picked ${p.bucket}, actual ${p.actualRuns ?? 0} runs (${p.actualBucket})`;
  }
  return `Missed (0 pts): picked ${p.bucket}, actual ${p.actualRuns ?? 0} runs (${p.actualBucket})`;
}

export function PredictionsPanel({
  match,
  user,
  leaderboard,
  leaderboardScope,
  myPredictions,
  compact = false,
  isOffline = false,
  onRequireAuth,
  pendingIntent,
  onClearPendingIntent,
  onAuthExpired,
  onSubmitted,
}: PredictionsPanelProps) {
  const target = match.nextPrediction;
  const [selectedBucket, setSelectedBucket] = useState<PredictionBucket | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // If user just signed in with a pending pick, restore bucket ONLY if target over matches
  useEffect(() => {
    if (!user || !pendingIntent || !target) return;
    if (
      pendingIntent.cycle === target.cycle &&
      pendingIntent.innings === target.innings &&
      pendingIntent.over === target.over
    ) {
      setSelectedBucket(pendingIntent.bucket);
      setFeedback({
        kind: 'ok',
        text: `Signed in! Confirm your ${pendingIntent.bucket} pick for Over ${target.over}.`,
      });
    } else {
      setSelectedBucket(null);
      setFeedback({
        kind: 'err',
        text: `Over ${pendingIntent.over} locked while signing in. Please choose for Over ${target.over}.`,
      });
    }
    onClearPendingIntent?.();
  }, [user, pendingIntent, target, onClearPendingIntent]);

  const existingForTarget = target
    ? myPredictions.find(
        (p) =>
          p.cycle === target.cycle &&
          p.innings === target.innings &&
          p.over === target.over,
      )
    : undefined;

  const handleConfirm = async () => {
    if (!target || !selectedBucket) return;
    setFeedback(null);

    if (!user) {
      onRequireAuth({
        cycle: target.cycle,
        innings: target.innings,
        over: target.over,
        bucket: selectedBucket,
      });
      return;
    }

    setSubmitting(true);
    try {
      await submitPrediction(match.id, {
        innings: target.innings,
        over: target.over,
        bucket: selectedBucket,
        cycle: target.cycle,
      });
      setFeedback({
        kind: 'ok',
        text: `Locked ${selectedBucket} runs for Cycle #${target.cycle} · Inn ${target.innings} · Over ${target.over}`,
      });
      setSelectedBucket(null);
      onSubmitted();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthExpired?.();
        return;
      }
      setFeedback({
        kind: 'err',
        text: err instanceof ApiError ? err.message : 'Unable to submit prediction',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <section className="panel" aria-label="Over runs prediction">
        <div className="panel-header">
          <h2 className="panel-title">
            {target
              ? `Predict Over ${target.over} (Inn ${target.innings} · Cycle #${target.cycle})`
              : 'Prediction Window'}
          </h2>
          <span className="cycle-tag">Locks on first delivery</span>
        </div>

        {feedback && (
          <div
            className={`banner ${feedback.kind === 'ok' ? 'banner--recovery' : 'banner--error'}`}
            role="status"
          >
            <span>{feedback.text}</span>
          </div>
        )}

        {existingForTarget ? (
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 8,
              background: 'var(--bg-well)',
              border: '1px solid rgba(140, 213, 186, 0.35)',
            }}
          >
            <div style={{ fontWeight: 600, color: 'var(--recovery)' }}>
              ✓ Pick submitted: {existingForTarget.bucket} runs
            </div>
            <div style={{ fontSize: '0.82rem', color: 'var(--secondary)', marginTop: 4 }}>
              {explainPoints(existingForTarget)}
            </div>
          </div>
        ) : target ? (
          <>
            <div
              role="radiogroup"
              aria-label={`Select runs bucket for Over ${target.over}`}
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, 1fr)',
                gap: 8,
                marginBottom: 12,
              }}
            >
              {PREDICTION_BUCKETS.map((bucket) => {
                const active = selectedBucket === bucket;
                return (
                  <button
                    key={bucket}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className="btn-tactile"
                    disabled={isOffline || submitting}
                    style={{
                      background: active
                        ? 'linear-gradient(180deg, #3C3220 0%, #241D11 100%)'
                        : undefined,
                      borderColor: active ? 'var(--brass-edge)' : undefined,
                      color: active ? 'var(--brass-edge)' : undefined,
                      boxShadow: active ? 'var(--shadow-key-pressed)' : undefined,
                    }}
                    onClick={() => setSelectedBucket(bucket)}
                  >
                    {active ? '✓ ' : ''}
                    {bucket}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              className="btn-tactile btn-brass"
              style={{ width: '100%' }}
              disabled={!selectedBucket || isOffline || submitting}
              onClick={handleConfirm}
            >
              {isOffline
                ? 'Offline — Predictions paused'
                : submitting
                  ? 'Confirming…'
                  : user
                    ? `Confirm ${selectedBucket ?? ''} Pick`
                    : `Sign in to Confirm ${selectedBucket ?? ''}`}
            </button>
          </>
        ) : (
          <p style={{ color: 'var(--muted)', margin: 0 }}>No open over available right now.</p>
        )}

        <p style={{ margin: '10px 0 0', fontSize: '0.76rem', color: 'var(--muted)' }}>
          Scoring: 10 pts exact bucket · 3 pts adjacent bucket · 0 pts opposite. Overs cut short by innings end settle on actual deliveries; unstarted overs void.
        </p>
      </section>

      <section className="panel" aria-label="Prediction leaderboard">
        <div className="panel-header">
          <h2 className="panel-title">Leaderboard</h2>
          <span style={{ fontSize: '0.75rem', color: 'var(--secondary)' }}>{leaderboardScope}</span>
        </div>

        {leaderboard.length === 0 ? (
          <div style={{ fontSize: '0.85rem', color: 'var(--muted)' }}>
            No settled predictions yet. Pick the next over to enter rankings!
          </div>
        ) : (
          <table className="stats-table">
            <thead>
              <tr>
                <th>Fan</th>
                <th>Pts</th>
                <th>Exact</th>
                <th>Adj</th>
              </tr>
            </thead>
            <tbody>
              {(compact ? leaderboard.slice(0, 5) : leaderboard).map((entry) => {
                const isSelf = user && entry.userId === user.id;
                return (
                  <tr
                    key={entry.userId}
                    style={
                      isSelf
                        ? { background: 'rgba(196, 154, 82, 0.12)' }
                        : undefined
                    }
                  >
                    <td>
                      <span className="tabular" style={{ color: 'var(--brass-edge)', marginRight: 6 }}>
                        #{entry.rank}
                      </span>
                      {entry.name}
                      {isSelf && (
                        <span className="cycle-tag" style={{ marginLeft: 6, color: 'var(--brass-edge)' }}>
                          You
                        </span>
                      )}
                    </td>
                    <td>{entry.points}</td>
                    <td>{entry.exactHits}</td>
                    <td>{entry.adjacentHits}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {!compact && user && (
        <section className="panel" aria-label="Your prediction history">
          <div className="panel-header">
            <h2 className="panel-title">My Prediction History</h2>
            {myPredictions.length > 0 && (() => {
              const settled = myPredictions.filter((p) => p.status === 'settled');
              const exactCount = settled.filter((p) => p.points === 10).length;
              const adjCount = settled.filter((p) => p.points === 3).length;
              const totalPts = settled.reduce((acc, p) => acc + (p.points ?? 0), 0);
              const hitRate = settled.length > 0
                ? Math.round(((exactCount + adjCount) / settled.length) * 100)
                : 0;
              return (
                <span className="cycle-tag tabular" style={{ color: 'var(--brass-edge)' }}>
                  {totalPts} pts · {hitRate}% accuracy ({exactCount} exact · {adjCount} adj)
                </span>
              );
            })()}
          </div>
          {myPredictions.length === 0 ? (
            <div style={{ fontSize: '0.85rem', color: 'var(--muted)' }}>
              You haven&apos;t submitted any predictions yet.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {myPredictions.map((p) => (
                <div key={p.id} className="receipt-cell">
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <strong className="tabular">
                      Cycle #{p.cycle} · Inn {p.innings} · Over {p.over} ({p.bucket})
                    </strong>
                    <span
                      className="cycle-tag tabular"
                      style={
                        p.points === 10
                          ? { color: 'var(--recovery)', borderColor: 'rgba(140, 213, 186, 0.4)' }
                          : p.status === 'void'
                            ? { color: 'var(--muted)' }
                            : undefined
                      }
                    >
                      {p.status === 'settled'
                        ? `+${p.points ?? 0} pts`
                        : p.status === 'pending'
                          ? 'Locked · Pending'
                          : 'Void'}
                    </span>
                  </div>
                  <div style={{ fontSize: '0.78rem', color: 'var(--secondary)', marginTop: 4 }}>
                    {explainPoints(p)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
