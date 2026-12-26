import { computeRequiredRate, computeRunRate, type BallEvent, type MatchSummary } from '@krikbuzz/contracts';
import type { MatchReducerState } from '../transport/types.js';
import { AnalogGauge } from './AnalogGauge.js';

interface MatchInstrumentProps {
  match: MatchSummary;
  scoreboard: MatchReducerState;
  recentSix: BallEvent[];
  pulseKind: 'boundary' | 'wicket' | null;
  dismissedResultText: string | null;
  onDismissResult: (text: string) => void;
  onSelectBall: (ball: BallEvent) => void;
  onOpenOverStrip: () => void;
  onOpenAsk: () => void;
  soundEnabled: boolean;
  onToggleSound: () => void;
}

function tokenLabel(b: BallEvent): string {
  if (b.wicket) return 'W';
  if (b.extrasType === 'wide') return 'Wd';
  if (b.extrasType === 'noball') return b.batRuns && b.batRuns > 0 ? `${b.batRuns}Nb` : 'Nb';
  return String(b.batRuns ?? b.runs);
}

function tokenVariant(b: BallEvent): string {
  if (b.wicket) return 'ball-token--wicket';
  if (b.extrasType === 'wide' || b.extrasType === 'noball') return 'ball-token--extra';
  if ((b.batRuns ?? b.runs) === 4 || (b.batRuns ?? b.runs) === 6) return 'ball-token--boundary';
  return '';
}

export function MatchInstrument({
  match,
  scoreboard,
  recentSix,
  pulseKind,
  dismissedResultText,
  onDismissResult,
  onSelectBall,
  onOpenOverStrip,
  onOpenAsk,
  soundEnabled,
  onToggleSound,
}: MatchInstrumentProps) {
  const inn = scoreboard.inningsState;
  const crrStr = computeRunRate(inn.runs, inn.legalBalls);
  const crrNum = crrStr !== null ? Number(crrStr) : null;
  const crrDisplay = crrStr ?? '—';

  const ballsLeft = Math.max(0, 120 - inn.legalBalls);
  const isChase = inn.inningsNo === 2 && inn.target !== null;
  const reqStr = computeRequiredRate(inn.target, inn.runs, inn.legalBalls);
  const reqNum = reqStr !== null ? Number(reqStr) : null;
  const runsNeeded = isChase && inn.target !== null ? Math.max(0, inn.target - inn.runs) : 0;

  const leftFormula =
    inn.legalBalls > 0
      ? `${inn.runs} runs from ${inn.legalBalls} legal balls -> ${inn.runs} × 6 / ${inn.legalBalls} = ${crrDisplay}`
      : 'No legal deliveries bowled yet in this innings.';

  const rightGaugeProps = isChase
    ? {
        label: 'REQ RATE',
        valueText: reqStr ?? '—',
        subText: `${ballsLeft} left`,
        numericValue: reqNum,
        maxScale: 18,
        overflowed: reqNum !== null && reqNum > 18,
        ticks: [
          { value: 0, label: '0' },
          { value: 6, label: '6' },
          { value: 12, label: '12' },
          { value: 18, label: '18' },
        ],
        formulaTitle: 'Required Run Rate (Chase)',
        formulaBody:
          ballsLeft > 0
            ? `Need ${runsNeeded} from ${ballsLeft} balls -> ${runsNeeded} × 6 / ${ballsLeft} = ${reqStr ?? '—'}`
            : 'Innings deliveries complete.',
      }
    : {
        label: 'BALLS LEFT',
        valueText: String(ballsLeft),
        subText: `${match.overs} ov`,
        numericValue: ballsLeft,
        maxScale: 120,
        overflowed: false,
        ticks: [
          { value: 0, label: '0' },
          { value: 30, label: '30' },
          { value: 60, label: '60' },
          { value: 90, label: '90' },
          { value: 120, label: '120' },
        ],
        formulaTitle: 'Remaining Legal Deliveries',
        formulaBody: `120 max T20 legal balls - ${inn.legalBalls} bowled = ${ballsLeft} balls left.`,
      };

  const showResultBanner =
    Boolean(match.lastResult) && match.lastResult !== dismissedResultText;

  return (
    <section aria-label="Live match instrument">
      {showResultBanner && match.lastResult && (
        <div className="banner banner--result" role="status">
          <span>
            <strong>Previous cycle:</strong> {match.lastResult}
          </span>
          <button
            type="button"
            className="btn-tactile btn-compact"
            onClick={() => onDismissResult(match.lastResult!)}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="instrument-chassis">
        <span className="chassis-screw chassis-screw--tl" aria-hidden="true" />
        <span className="chassis-screw chassis-screw--tr" aria-hidden="true" />
        <span className="chassis-screw chassis-screw--bl" aria-hidden="true" />
        <span className="chassis-screw chassis-screw--br" aria-hidden="true" />

        <div className="instrument-grid">
          <AnalogGauge
            label="CRR"
            valueText={crrDisplay}
            subText="run rate"
            numericValue={crrNum}
            maxScale={18}
            overflowed={crrNum !== null && crrNum > 18}
            ticks={[
              { value: 0, label: '0' },
              { value: 6, label: '6' },
              { value: 12, label: '12' },
              { value: 18, label: '18' },
            ]}
            formulaTitle="Current Run Rate"
            formulaBody={leftFormula}
          />

          <div
            className={`oxblood-well ${
              pulseKind === 'boundary'
                ? 'oxblood-well--boundary'
                : pulseKind === 'wicket'
                  ? 'oxblood-well--wicket'
                  : ''
            }`}
          >
            <div className="glass-header">
              <span className="match-title">{match.title}</span>
              <span className="cycle-tag">Cycle #{match.cycle}</span>
            </div>

            <h1 className="hero-score tabular" aria-label={`${inn.battingCode} ${inn.runs} for ${inn.wickets}`}>
              <span className="hero-score-team">{inn.battingCode}</span>
              <span>
                {inn.runs}/{inn.wickets}
              </span>
            </h1>

            <div className="glass-subtitle tabular">
              <span>{match.overs} OVERS</span>
              <span aria-hidden="true">·</span>
              <span>
                {isChase && inn.target !== null
                  ? `NEED ${runsNeeded} FROM ${ballsLeft} (TGT ${inn.target})`
                  : `INNINGS ${inn.inningsNo} · CRR ${crrDisplay}`}
              </span>
              {inn.isFreeHit && <span className="free-hit-pill">Free Hit</span>}
            </div>
          </div>

          <AnalogGauge {...rightGaugeProps} />
        </div>

        <div className="control-strip">
          <button
            type="button"
            className="dial-action-btn"
            aria-label="Inspect over-by-over run bars"
            title="Jump to over-by-over breakdown"
            onClick={onOpenOverStrip}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <rect x="4" y="12" width="3.5" height="8" rx="1" />
              <rect x="10.25" y="6" width="3.5" height="14" rx="1" />
              <rect x="16.5" y="9" width="3.5" height="11" rx="1" />
            </svg>
          </button>

          <div className="recent-track" aria-label="Last six deliveries">
            <span className="recent-label">Last Six</span>
            <div className="ball-tokens">
              {recentSix.length === 0 ? (
                <span style={{ fontSize: '0.8rem', color: 'var(--muted)' }}>
                  Waiting for first delivery…
                </span>
              ) : (
                recentSix.map((ball) => (
                  <button
                    key={ball.seq}
                    type="button"
                    className={`ball-token ${tokenVariant(ball)}`}
                    aria-label={`Ball ${ball.over - 1}.${ball.ball}, ${tokenLabel(ball)} by ${ball.batter}. Open ball receipt.`}
                    onClick={() => onSelectBall(ball)}
                  >
                    {tokenLabel(ball)}
                  </button>
                ))
              )}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="dial-action-btn"
              aria-pressed={soundEnabled}
              aria-label={soundEnabled ? 'Mute sound effects' : 'Enable subtle instrument sound'}
              title={soundEnabled ? 'Sound on' : 'Sound off'}
              onClick={onToggleSound}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M11 5L6 9H2v6h4l5 4V5z" />
                {soundEnabled ? (
                  <path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14" />
                ) : (
                  <line x1="22" y1="9" x2="16" y2="15" />
                )}
              </svg>
            </button>

            <button
              type="button"
              className="dial-action-btn"
              aria-label="Open Ask the match"
              title="Ask the match"
              onClick={onOpenAsk}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
                <circle cx="12" cy="12" r="8" />
                <circle cx="12" cy="12" r="3" />
                <line x1="12" y1="2" x2="12" y2="6" />
                <line x1="12" y1="18" x2="12" y2="22" />
                <line x1="2" y1="12" x2="6" y2="12" />
                <line x1="18" y1="12" x2="22" y2="12" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
