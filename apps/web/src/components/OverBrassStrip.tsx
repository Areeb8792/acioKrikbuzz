import type { OverSummary } from '../transport/types.js';

interface OverBrassStripProps {
  overs: OverSummary[];
  currentInnings: 1 | 2;
}

export function OverBrassStrip({ overs, currentInnings }: OverBrassStripProps) {
  const inningsOvers = overs.filter((o) => o.innings === currentInnings);
  const completedCount = inningsOvers.filter((o) => o.completed).length;
  const liveOver = inningsOvers.find((o) => !o.completed);
  const maxRuns = Math.max(12, ...inningsOvers.map((o) => o.runs));

  return (
    <div id="over-brass-strip" className="panel" style={{ marginBottom: 14 }}>
      <div className="panel-header">
        <h2 className="panel-title">Over-by-Over Runs (Innings {currentInnings})</h2>
        <span className="tabular" style={{ fontSize: '0.78rem', color: 'var(--secondary)' }}>
          {completedCount} {completedCount === 1 ? 'over' : 'overs'} completed
          {liveOver ? ` · Over ${liveOver.overNo} live (${liveOver.legalBalls}/6)` : ''}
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
            const statusText = o.completed
              ? 'completed'
              : `in progress (${o.legalBalls}/6 legal balls)`;
            return (
              <div
                key={`${o.innings}-${o.overNo}`}
                role="listitem"
                className="over-bar-item"
                title={`Over ${o.overNo} (${statusText}): ${o.runs} runs${o.wickets ? `, ${o.wickets} wkt` : ''}`}
                aria-label={`Over ${o.overNo} (${statusText}): ${o.runs} runs, ${o.wickets} wickets`}
              >
                <span className="over-bar-label tabular">{o.runs}</span>
                <div
                  className={`over-bar-fill ${o.wickets > 0 ? 'over-bar-fill--wicket' : ''} ${!o.completed ? 'over-bar-fill--live' : ''}`}
                  style={{ height: `${heightPx}px` }}
                />
                <span
                  className="over-bar-label tabular"
                  style={!o.completed ? { color: 'var(--brass-edge)' } : undefined}
                >
                  {o.overNo}
                  {!o.completed ? '*' : ''}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
