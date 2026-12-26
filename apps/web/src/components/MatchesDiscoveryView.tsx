import { useCallback, useEffect, useState } from 'react';
import type { MatchSummary } from '@krikbuzz/contracts';
import {
  fetchExternalMatches,
  type ExternalMatchesResponse,
  type ExternalMatchSummary,
} from '../transport/client.js';

interface MatchesDiscoveryViewProps {
  demoMatch: MatchSummary;
  demoRuns: number;
  demoWickets: number;
  onSelectDemo: () => void;
}

const STATUS_BADGE_LABELS: Record<ExternalMatchSummary['statusState'], { text: string; cls: string }> = {
  live: { text: 'LIVE · EXTERNAL', cls: 'ext-badge--live' },
  delayed: { text: 'DELAYED', cls: 'ext-badge--delayed' },
  scheduled: { text: 'SCHEDULED', cls: 'ext-badge--scheduled' },
  completed: { text: 'COMPLETED', cls: 'ext-badge--completed' },
  stale: { text: 'STALE CACHE', cls: 'ext-badge--stale' },
};

export function MatchesDiscoveryView({
  demoMatch,
  demoRuns,
  demoWickets,
  onSelectDemo,
}: MatchesDiscoveryViewProps) {
  const [statusFilter, setStatusFilter] = useState<'all' | 'live' | 'scheduled' | 'completed' | 'delayed'>('all');
  const [query, setQuery] = useState('');
  const [data, setData] = useState<ExternalMatchesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const loadMatches = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchExternalMatches({ status: statusFilter, q: query });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch match directory');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, query]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadMatches();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [loadMatches]);

  const selectedMatch = data?.matches.find((m) => m.id === selectedId) ?? null;

  return (
    <section className="panel" aria-label="Match discovery directory">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Match Centre Directory</h2>
          <p style={{ margin: '4px 0 0', fontSize: '0.82rem', color: 'var(--secondary)' }}>
            Always-live simulated instrument alongside cached real-world fixtures and scores.
          </p>
        </div>
        <button type="button" className="btn-tactile btn-compact" onClick={() => void loadMatches()}>
          Refresh
        </button>
      </div>

      {/* Mandatory Always-Live Simulated Demo Fixture */}
      <div className="receipt-cell" style={{ marginBottom: 16, borderColor: 'rgba(196, 154, 82, 0.45)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="ext-badge ext-badge--simulated">SIMULATED LIVE</span>
              <strong style={{ color: 'var(--ivory)', fontSize: '1rem' }}>{demoMatch.title}</strong>
            </div>
            <div className="tabular" style={{ marginTop: 4, fontSize: '0.86rem', color: 'var(--secondary)' }}>
              {demoRuns}/{demoWickets} ({demoMatch.overs} ov) · Cycle #{demoMatch.cycle} · Seq #{demoMatch.lastSeq} · Full WS Replay + Predictions + Grounded AI
            </div>
          </div>
          <button type="button" className="btn-tactile btn-brass btn-compact" onClick={onSelectDemo}>
            Open Live Instrument
          </button>
        </div>
      </div>

      {/* Real-World Cricket Provider Controls */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
        <div className="filter-group" role="group" aria-label="Filter real matches by status">
          {(['all', 'live', 'scheduled', 'completed', 'delayed'] as const).map((st) => (
            <button
              key={st}
              type="button"
              className="filter-chip"
              aria-pressed={statusFilter === st}
              onClick={() => setStatusFilter(st)}
            >
              {st === 'all'
                ? 'All Fixtures'
                : st === 'scheduled'
                  ? 'Upcoming'
                  : st.charAt(0).toUpperCase() + st.slice(1)}
            </button>
          ))}
        </div>

        <input
          type="search"
          className="form-input"
          style={{ maxWidth: 260, minHeight: 38, padding: '6px 12px' }}
          placeholder="Search team or venue..."
          aria-label="Search external matches"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {data && !data.configured && (
        <div className="banner banner--result" role="status" style={{ marginBottom: 14 }}>
          <span>
            <strong>External Feed Standby:</strong> Real-world provider key (<code>CRICKETDATA_API_KEY</code>) is not configured on this node. No simulated placeholders are disguised as real scores.
          </span>
        </div>
      )}

      {data && data.configured && (
        <div
          className="receipt-cell"
          style={{ marginBottom: 12, padding: '8px 12px', fontSize: '0.78rem', color: 'var(--secondary)' }}
        >
          <div>
            Provider: <strong style={{ color: 'var(--ivory)' }}>{data.provider}</strong> · Adaptive cache window{' '}
            <strong className="tabular">{Math.max(1, Math.round(data.cacheTtlSec / 60))}m</strong> · Daily API budget{' '}
            <strong className="tabular">
              {data.quotaUsedToday}/{data.quotaLimit}
            </strong>{' '}
            hits
            {data.nextRefreshAt
              ? ` · Next refresh after ${new Date(data.nextRefreshAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
              : data.quotaExhausted
                ? ' · Daily safety cap reached (serving cached snapshots until UTC reset)'
                : ''}
          </div>
          <div style={{ marginTop: 3, color: 'var(--muted)' }}>
            {data.snapshotNotice ??
              'Delayed snapshot feed — does not stream instantaneous ball-by-ball telemetry.'}
            {data.lastError ? ` · Notice: ${data.lastError}` : ''}
          </div>
        </div>
      )}

      {error && (
        <div className="banner banner--error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div style={{ display: 'grid', gap: 10 }} aria-busy="true">
          <div className="skeleton-line" />
          <div className="skeleton-line" />
        </div>
      ) : data && data.matches.length === 0 ? (
        <div className="receipt-cell" style={{ color: 'var(--secondary)', fontSize: '0.88rem' }}>
          No external fixtures match the current filter. The Always Live Demo above continues streaming autonomously.
        </div>
      ) : (
        <div className="discovery-grid">
          {(data?.matches ?? []).map((m) => {
            const badge = STATUS_BADGE_LABELS[m.statusState];
            const isSelected = selectedId === m.id;
            return (
              <article
                key={m.id}
                className="receipt-cell"
                style={{
                  borderColor: isSelected ? 'var(--brass-edge)' : undefined,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span className={`ext-badge ${badge.cls}`}>{badge.text}</span>
                  <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>{m.matchType}</span>
                </div>

                <strong style={{ color: 'var(--ivory)', fontSize: '0.94rem' }}>{m.title}</strong>

                {m.score.length > 0 ? (
                  <div className="tabular" style={{ display: 'grid', gap: 3, fontSize: '0.84rem', color: 'var(--amber)' }}>
                    {m.score.map((s, idx) => (
                      <div key={idx}>
                        {s.inning}: <strong>{s.runs}/{s.wickets}</strong> ({s.overs} ov)
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: '0.82rem', color: 'var(--secondary)' }}>
                    {m.teams.length ? m.teams.join(' vs ') : 'Squad details pending'}
                  </div>
                )}

                <div style={{ fontSize: '0.78rem', color: 'var(--secondary)' }}>{m.statusText}</div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 'auto', paddingTop: 6 }}>
                  <span style={{ fontSize: '0.72rem', color: 'var(--muted)' }}>
                    Updated {new Date(m.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                  <button
                    type="button"
                    className="btn-tactile btn-compact"
                    onClick={() => setSelectedId(isSelected ? null : m.id)}
                  >
                    {isSelected ? 'Close snapshot' : 'Inspect snapshot'}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {selectedMatch && (
        <div
          className="receipt-cell"
          style={{ marginTop: 14, borderColor: 'var(--brass-edge)' }}
          role="region"
          aria-label="External match snapshot details"
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <strong style={{ color: 'var(--brass-edge)' }}>{selectedMatch.title}</strong>
            <button type="button" className="btn-tactile btn-compact" onClick={() => setSelectedId(null)}>
              Close
            </button>
          </div>
          <p style={{ margin: '0 0 6px', fontSize: '0.84rem', color: 'var(--ivory)' }}>
            Venue: {selectedMatch.venue ?? 'Not reported by provider'} · Start:{' '}
            {selectedMatch.startTime ? new Date(selectedMatch.startTime).toLocaleString() : 'TBA'}
          </p>
          <p style={{ margin: 0, fontSize: '0.78rem', color: 'var(--muted)' }}>
            Provider snapshot mode ({selectedMatch.provider}): external fixtures report authoritative score snapshots without fabricated ball-by-ball predictions.
          </p>
        </div>
      )}
    </section>
  );
}
