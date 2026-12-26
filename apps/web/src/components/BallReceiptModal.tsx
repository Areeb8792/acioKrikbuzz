import { useEffect, useRef } from 'react';
import type { BallEvent } from '@krikbuzz/contracts';

interface BallReceiptModalProps {
  ball: BallEvent | null;
  onClose: () => void;
}

export function BallReceiptModal({ ball, onClose }: BallReceiptModalProps) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!ball) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      openerRef.current?.focus?.();
    };
  }, [ball, onClose]);

  if (!ball) return null;

  const scoreBeforeRuns = ball.score.runs - ball.runs;
  const scoreBeforeWkts = ball.score.wickets - (ball.wicket ? 1 : 0);

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ball-receipt-title"
      >
        <div className="panel-header">
          <h2 id="ball-receipt-title" className="panel-title">
            Ball Receipt · Seq #{ball.seq}
          </h2>
          <button
            ref={closeBtnRef}
            type="button"
            className="btn-tactile btn-compact"
            onClick={onClose}
          >
            Close
          </button>
        </div>

        <p style={{ margin: '4px 0 12px', color: 'var(--ivory)', fontSize: '0.95rem' }}>
          {ball.commentary ?? ball.provisionalCommentary}
        </p>

        <div className="receipt-grid">
          <div className="receipt-cell">
            <div className="receipt-key">Match Position</div>
            <div className="receipt-val">
              Cycle {ball.cycle} · Inn {ball.innings} · {ball.over - 1}.{ball.ball}
              {!ball.legal ? ' (Illegal)' : ''}
            </div>
          </div>
          <div className="receipt-cell">
            <div className="receipt-key">Score Change</div>
            <div className="receipt-val">
              {scoreBeforeRuns}/{scoreBeforeWkts} → {ball.score.runs}/{ball.score.wickets} ({ball.score.overs})
            </div>
          </div>
          <div className="receipt-cell">
            <div className="receipt-key">Batter / Bowler</div>
            <div className="receipt-val">
              {ball.batter} vs {ball.bowler}
            </div>
          </div>
          <div className="receipt-cell">
            <div className="receipt-key">Runs Breakdown</div>
            <div className="receipt-val">
              Bat {ball.batRuns ?? 0} + Extras {ball.extras} ({ball.extrasType ?? 'none'})
            </div>
          </div>
          <div className="receipt-cell">
            <div className="receipt-key">Wicket</div>
            <div className="receipt-val">
              {ball.wicket
                ? `${ball.wicketKind ?? 'out'} (${ball.dismissedBatter ?? ball.batter})`
                : 'None'}
            </div>
          </div>
          <div className="receipt-cell">
            <div className="receipt-key">Commentary Source</div>
            <div className="receipt-val">
              {ball.commentary ? ball.commentarySource ?? 'ai' : 'provisional'}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
