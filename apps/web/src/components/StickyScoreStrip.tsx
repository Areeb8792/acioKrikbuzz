import type { BallEvent, MatchSummary } from '@krikbuzz/contracts';

interface StickyScoreStripProps {
  visible: boolean;
  match: MatchSummary;
  lastBall: BallEvent | null;
  onSelectLastBall: (ball: BallEvent) => void;
  onScrollTop: () => void;
}

export function StickyScoreStrip({
  visible,
  match,
  lastBall,
  onSelectLastBall,
  onScrollTop,
}: StickyScoreStripProps) {
  return (
    <div
      className={`sticky-score ${visible ? 'sticky-score--visible' : ''}`}
      aria-hidden={!visible}
    >
      <div className="sticky-score-inner">
        <div className="tabular" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <strong style={{ color: 'var(--brass-edge)', fontFamily: 'var(--font-display)' }}>
            {match.battingCode} {match.runs}/{match.wickets}
          </strong>
          <span style={{ color: 'var(--secondary)' }}>({match.overs} ov · CRR {match.crr})</span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {lastBall && (
            <button
              type="button"
              className="btn-tactile btn-compact"
              tabIndex={visible ? 0 : -1}
              onClick={() => onSelectLastBall(lastBall)}
            >
              Last: {lastBall.wicket ? 'W' : lastBall.runs}
            </button>
          )}
          <button
            type="button"
            className="btn-tactile btn-compact"
            tabIndex={visible ? 0 : -1}
            onClick={onScrollTop}
          >
            Top
          </button>
        </div>
      </div>
    </div>
  );
}
