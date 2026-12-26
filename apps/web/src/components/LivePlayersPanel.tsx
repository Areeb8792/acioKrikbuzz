import { formatOvers } from '@krikbuzz/contracts';
import type { MatchReducerState } from '../transport/types.js';

interface LivePlayersPanelProps {
  scoreboard: MatchReducerState;
  onOpenScorecard: () => void;
}

export function LivePlayersPanel({ scoreboard, onOpenScorecard }: LivePlayersPanelProps) {
  const inn = scoreboard.inningsState;
  const striker = inn.batters[inn.strikerIndex];
  const nonStriker = inn.batters[inn.nonStrikerIndex];
  const activeBatters = [striker, nonStriker].filter((b): b is NonNullable<typeof b> => Boolean(b));

  const currentBowler = inn.bowlers[inn.bowlerIndex];
  const recentBowlers = inn.bowlers
    .filter((bw, idx) => idx === inn.bowlerIndex || bw.legalBalls > 0)
    .slice(0, 2);

  return (
    <section className="players-grid" aria-label="Active batters and bowlers">
      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Batters</h2>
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
