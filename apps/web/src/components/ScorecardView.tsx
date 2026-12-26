import { useState } from 'react';
import { formatOvers } from '@krikbuzz/contracts';
import type { MatchReducerState } from '../transport/types.js';

interface ScorecardViewProps {
  scoreboard: MatchReducerState;
}

export function ScorecardView({ scoreboard }: ScorecardViewProps) {
  const [selectedInnings, setSelectedInnings] = useState<1 | 2>(scoreboard.innings);
  const showingInn1Archived = selectedInnings === 1 && scoreboard.innings === 2 && scoreboard.innings1Summary;

  const battingCode = showingInn1Archived
    ? scoreboard.innings1Summary!.battingCode
    : scoreboard.inningsState.battingCode;
  const runs = showingInn1Archived
    ? scoreboard.innings1Summary!.runs
    : scoreboard.inningsState.runs;
  const wickets = showingInn1Archived
    ? scoreboard.innings1Summary!.wickets
    : scoreboard.inningsState.wickets;
  const overs = showingInn1Archived
    ? scoreboard.innings1Summary!.overs
    : formatOvers(scoreboard.inningsState.legalBalls);
  const batters = showingInn1Archived
    ? scoreboard.innings1Summary!.batters
    : scoreboard.inningsState.batters;
  const bowlers = showingInn1Archived
    ? scoreboard.innings1Summary!.bowlers
    : scoreboard.inningsState.bowlers;
  const fow = showingInn1Archived
    ? scoreboard.innings1Summary!.fallOfWickets
    : scoreboard.inningsState.fallOfWickets;
  const extrasWide = showingInn1Archived
    ? scoreboard.innings1Summary!.extrasWide
    : scoreboard.inningsState.extrasWide;
  const extrasNoball = showingInn1Archived
    ? scoreboard.innings1Summary!.extrasNoball
    : scoreboard.inningsState.extrasNoball;

  const waitingForInn2 = selectedInnings === 2 && scoreboard.innings === 1;

  return (
    <section className="panel" aria-label="Full match scorecard">
      <div className="panel-header">
        <h2 className="panel-title">Scorecard · Cycle #{scoreboard.cycle}</h2>
        <div className="filter-group" role="group" aria-label="Innings selector">
          <button
            type="button"
            className="filter-chip"
            aria-pressed={selectedInnings === 1}
            onClick={() => setSelectedInnings(1)}
          >
            1st Innings
          </button>
          <button
            type="button"
            className="filter-chip"
            aria-pressed={selectedInnings === 2}
            onClick={() => setSelectedInnings(2)}
          >
            2nd Innings
          </button>
        </div>
      </div>

      {waitingForInn2 ? (
        <div style={{ padding: '20px 8px', color: 'var(--secondary)' }}>
          2nd innings has not started yet.
        </div>
      ) : (
        <>
          <div
            className="tabular"
            style={{
              marginBottom: 14,
              padding: '10px 12px',
              borderRadius: 8,
              background: 'var(--bg-well)',
              display: 'flex',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <strong>
              {battingCode}: {runs}/{wickets} ({overs} overs)
            </strong>
            <span style={{ color: 'var(--secondary)' }}>
              Extras: {extrasWide + extrasNoball} (wd {extrasWide}, nb {extrasNoball})
            </span>
          </div>

          <h3 className="panel-title" style={{ marginBottom: 8 }}>Batting</h3>
          <div style={{ overflowX: 'auto', marginBottom: 18 }}>
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Batter</th>
                  <th>Status</th>
                  <th>R</th>
                  <th>B</th>
                  <th>4s</th>
                  <th>6s</th>
                  <th>SR</th>
                </tr>
              </thead>
              <tbody>
                {batters.map((b, idx) => {
                  const isActive =
                    !showingInn1Archived &&
                    (idx === scoreboard.inningsState.strikerIndex ||
                      idx === scoreboard.inningsState.nonStrikerIndex);
                  const status = b.out
                    ? b.dismissalText ?? 'out'
                    : isActive
                      ? 'not out*'
                      : b.balls > 0
                        ? 'not out'
                        : 'yet to bat';
                  const sr = b.balls > 0 ? ((b.runs * 100) / b.balls).toFixed(1) : '—';
                  return (
                    <tr key={b.name}>
                      <td>
                        {b.name}
                        {b.runs >= 100 ? (
                          <span className="milestone-pill">100</span>
                        ) : b.runs >= 50 ? (
                          <span className="milestone-pill">50</span>
                        ) : null}
                      </td>
                      <td style={{ textAlign: 'left', fontFamily: 'var(--font-body)', color: 'var(--secondary)' }}>
                        {status}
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

          <h3 className="panel-title" style={{ marginBottom: 8 }}>Bowling</h3>
          <div style={{ overflowX: 'auto', marginBottom: 16 }}>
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
                {bowlers.map((bw) => {
                  const econ =
                    bw.legalBalls > 0 ? ((bw.runs * 6) / bw.legalBalls).toFixed(2) : '—';
                  return (
                    <tr key={bw.name}>
                      <td>{bw.name}</td>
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

          <h3 className="panel-title" style={{ marginBottom: 6 }}>Fall of Wickets</h3>
          {fow.length === 0 ? (
            <div style={{ fontSize: '0.85rem', color: 'var(--muted)' }}>No wickets fallen.</div>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {fow.map((w) => (
                <span key={w.wicketNo} className="cycle-tag">
                  {w.runs}/{w.wicketNo} ({w.batter}, {w.overs} ov)
                </span>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
