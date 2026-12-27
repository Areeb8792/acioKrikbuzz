import { formatOvers, summarizePartnerships, type BallEvent } from '@krikbuzz/contracts';
import type { MatchReducerState } from '../transport/types.js';

interface LivePlayersPanelProps {
  scoreboard: MatchReducerState;
  balls?: BallEvent[];
  onOpenScorecard: () => void;
}

export function LivePlayersPanel({ scoreboard, balls = [], onOpenScorecard }: LivePlayersPanelProps) {
  const inn = scoreboard.inningsState;
  const striker = inn.batters[inn.strikerIndex];
  const nonStriker = inn.batters[inn.nonStrikerIndex];
  const activeBatters = [striker, nonStriker].filter((b): b is NonNullable<typeof b> => Boolean(b));

  const currentInningsBalls = balls.filter(
    (b) => b.cycle === scoreboard.cycle && b.innings === scoreboard.innings,
  );
  const hasSeenAnyWicket = currentInningsBalls.some((b) => b.wicket);
  const standSummary = summarizePartnerships(
    currentInningsBalls.map((b) => ({
      seq: b.seq,
      runs: b.runs,
      legal: b.legal,
      batter: b.batter,
      nonStriker: b.nonStriker,
      wicket: b.wicket,
    })),
    {
      activePair: striker && nonStriker ? [striker.name, nonStriker.name] : null,
      inningsCompleted: scoreboard.status !== 'live' || inn.wickets >= 10 || inn.legalBalls >= 120,
    },
  );
  const standRuns = standSummary.current?.runs ?? 0;
  const standLegal = standSummary.current?.legalBalls ?? 0;
  const standPartial = inn.wickets > 0 && !hasSeenAnyWicket && currentInningsBalls.length > 0;

  const currentBowler = inn.bowlers[inn.bowlerIndex];
  const recentBowlers = inn.bowlers
    .filter((bw, idx) => idx === inn.bowlerIndex || bw.legalBalls > 0)
    .slice(0, 2);

  return (
    <section className="players-grid" aria-label="Active batters and bowlers">
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Batters</h2>
            {currentInningsBalls.length > 0 && standSummary.current && (
              <div className="tabular" style={{ fontSize: '0.76rem', color: 'var(--secondary)', marginTop: 2 }}>
                Partnership: <strong style={{ color: 'var(--amber)' }}>{standPartial ? `${standRuns}+` : standRuns}</strong> ({standLegal}b)
              </div>
            )}
          </div>
          <button
            type="button"
            className="btn-tactile btn-compact"
            onClick={onOpenScorecard}
          >
            Full card
          </button>
        </div>
        <table className="stats-table">
          <thead>
            <tr>
              <th>Batter</th>
              <th>R</th>
              <th>B</th>
              <th>4s</th>
              <th>6s</th>
              <th>SR</th>
            </tr>
          </thead>
          <tbody>
            {activeBatters.map((b, idx) => {
              const sr = b.balls > 0 ? ((b.runs * 100) / b.balls).toFixed(1) : '0.0';
              return (
                <tr key={b.name}>
                  <td>
                    {b.name}
                    {idx === 0 && (
                      <span style={{ color: 'var(--brass-edge)', marginLeft: 4 }} aria-label="on strike">
                        *
                      </span>
                    )}
                    {b.runs >= 100 ? (
                      <span className="milestone-pill">100</span>
                    ) : b.runs >= 50 ? (
                      <span className="milestone-pill">50</span>
                    ) : null}
                  </td>
                  <td>{b.runs}</td>
                  <td>{b.balls}</td>
                  <td>{b.fours}</td>
                  <td>{b.sixes}</td>
                  <td>{sr}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Bowlers</h2>
          <span className="tabular" style={{ fontSize: '0.78rem', color: 'var(--secondary)' }}>
            Extras: {inn.extrasWide + inn.extrasNoball} (w {inn.extrasWide}, nb {inn.extrasNoball})
          </span>
        </div>
        <table className="stats-table">
          <thead>
            <tr>
              <th>Bowler</th>
              <th>O</th>
              <th>M</th>
              <th>R</th>
              <th>W</th>
              <th>ECO</th>
            </tr>
          </thead>
          <tbody>
            {(recentBowlers.length > 0 ? recentBowlers : currentBowler ? [currentBowler] : []).map((bw) => {
              const econ =
                bw.legalBalls > 0 ? ((bw.runs * 6) / bw.legalBalls).toFixed(2) : '0.00';
              const isCurrent = currentBowler && bw.name === currentBowler.name;
              return (
                <tr key={bw.name}>
                  <td>
                    {bw.name}
                    {isCurrent && (
                      <span style={{ color: 'var(--brass-edge)', marginLeft: 4 }} aria-label="current bowler">
                        •
                      </span>
                    )}
                  </td>
                  <td>{formatOvers(bw.legalBalls)}</td>
                  <td>{bw.maidens}</td>
                  <td>{bw.runs}</td>
                  <td>{bw.wickets}</td>
                  <td>{econ}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
