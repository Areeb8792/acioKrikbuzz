import type { OverSummary } from '../transport/types.js';

interface OverBrassStripProps {
  overs: OverSummary[];
  currentInnings: 1 | 2;
}

export function OverBrassStrip({ overs, currentInnings }: OverBrassStripProps) {
  const inningsOvers = overs.filter((o) => o.innings === currentInnings);
  const maxRuns = Math.max(12, ...inningsOvers.map((o) => o.runs));

  return (
    <div id="over-brass-strip" className="panel" style={{ marginBottom: 14 }}>
      <div className="panel-header">
        <h2 className="panel-title">Over-by-Over Runs (Innings {currentInnings})</h2>
        <span className="tabular" style={{ fontSize: '0.78rem', color: 'var(--secondary)' }}>
          {inningsOvers.length} {inningsOvers.length === 1 ? 'over' : 'overs'} bowled
        </span>
      </div>

      {inningsOvers.length === 0 ? (
        <div style={{ fontSize: '0.84rem', color: 'var(--muted)' }}>
          No overs recorded yet in this innings.
        </div>
      ) : (
        <div className="over-strip" role="list" aria-label="Runs scored per over">
          {inningsOvers.map((o) => {
            const heightPx = Math.max(6, Math.round((o.runs / maxRuns) * 38));
            return (
              <div
                key={`${o.innings}-${o.overNo}`}
                role="listitem"
                className="over-bar-item"
                title={`Over ${o.overNo}: ${o.runs} runs${o.wickets ? `, ${o.wickets} wkt` : ''}`}
                aria-label={`Over ${o.overNo}: ${o.runs} runs, ${o.wickets} wickets`}
              >
                <span className="over-bar-label tabular">{o.runs}</span>
                <div
                  className={`over-bar-fill ${o.wickets > 0 ? 'over-bar-fill--wicket' : ''}`}
                  style={{ height: `${heightPx}px` }}
                />
                <span className="over-bar-label tabular">{o.overNo}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
