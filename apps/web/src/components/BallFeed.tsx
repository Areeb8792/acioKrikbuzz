import { useEffect, useMemo, useRef, useState } from 'react';
import type { BallEvent } from '@krikbuzz/contracts';

interface BallFeedProps {
  balls: BallEvent[];
  currentInnings: 1 | 2;
  onSelectBall: (ball: BallEvent) => void;
}

type FeedFilter = 'all' | 'boundaries' | 'wickets';

function badgeInfo(b: BallEvent): { text: string; variant: string } {
  if (b.wicket) return { text: 'W', variant: 'feed-badge--W' };
  if (b.extrasType === 'wide') return { text: 'Wd', variant: 'feed-badge--extra' };
  if (b.extrasType === 'noball') {
    return {
      text: b.batRuns && b.batRuns > 0 ? `${b.batRuns}Nb` : 'Nb',
      variant: 'feed-badge--extra',
    };
  }
  const r = b.batRuns ?? b.runs;
  if (r === 4) return { text: '4', variant: 'feed-badge--4' };
  if (r === 6) return { text: '6', variant: 'feed-badge--6' };
  return { text: String(r), variant: '' };
}

export function BallFeed({ balls, currentInnings, onSelectBall }: BallFeedProps) {
  const [filter, setFilter] = useState<FeedFilter>('all');
  const [inningsFilter, setInningsFilter] = useState<'all' | '1' | '2'>('all');
  const [unreadCount, setUnreadCount] = useState(0);
  const [isScrolledAway, setIsScrolledAway] = useState(false);

  const listRef = useRef<HTMLDivElement | null>(null);
  const prevLatestSeqRef = useRef<number>(0);

  const ordered = useMemo(() => {
    const filtered = balls.filter((b) => {
      if (inningsFilter !== 'all' && b.innings !== Number(inningsFilter)) return false;
      if (filter === 'wickets') return b.wicket;
      if (filter === 'boundaries') {
        const br = b.batRuns ?? b.runs;
        return br === 4 || br === 6;
      }
      return true;
    });
    return [...filtered].sort((a, b) => b.seq - a.seq);
  }, [balls, filter, inningsFilter]);

  useEffect(() => {
    const newestSeq = balls[balls.length - 1]?.seq ?? 0;
    if (newestSeq > prevLatestSeqRef.current && prevLatestSeqRef.current > 0) {
      if (isScrolledAway) {
        setUnreadCount((c) => c + 1);
      }
    }
    prevLatestSeqRef.current = newestSeq;
  }, [balls, isScrolledAway]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const away = el.scrollTop > 36;
    setIsScrolledAway(away);
    if (!away) setUnreadCount(0);
  };

  const jumpToLive = () => {
    listRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    setUnreadCount(0);
    setIsScrolledAway(false);
  };

  return (
    <section className="panel" aria-label="Ball-by-ball commentary">
      <div className="panel-header">
        <h2 className="panel-title">Ball-by-Ball Commentary</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {unreadCount > 0 && (
            <button
              type="button"
              className="btn-tactile btn-brass btn-compact"
              onClick={jumpToLive}
            >
              Jump to live · {unreadCount} new
            </button>
          )}
          <select
            aria-label="Filter commentary by innings"
            className="filter-chip"
            value={inningsFilter}
            onChange={(e) => setInningsFilter(e.target.value as 'all' | '1' | '2')}
          >
            <option value="all">All innings (Inn {currentInnings})</option>
            <option value="1">Innings 1</option>
            <option value="2">Innings 2</option>
          </select>
        </div>
      </div>

      <div className="feed-toolbar">
        <div className="filter-group" role="group" aria-label="Delivery highlights filter">
          {(
            [
              { id: 'all', label: 'All balls' },
              { id: 'boundaries', label: '4s & 6s' },
              { id: 'wickets', label: 'Wickets' },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              className="filter-chip"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>

        <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>
          Tap any ball for receipt
        </span>
      </div>

      <div
        ref={listRef}
        className="feed-list"
        onScroll={handleScroll}
        tabIndex={0}
        aria-label="Deliveries list"
      >
        {ordered.length === 0 ? (
          <div style={{ padding: '20px 8px', textAlign: 'center', color: 'var(--muted)' }}>
            No deliveries match this filter yet.
          </div>
        ) : (
          ordered.map((b) => {
            const badge = badgeInfo(b);
            const displayText = b.commentary ?? b.provisionalCommentary ?? `${b.bowler} to ${b.batter}`;
            return (
              <button
                key={b.seq}
                type="button"
                className="feed-item"
                onClick={() => onSelectBall(b)}
              >
                <span className="feed-over tabular">
                  {b.over - 1}.{b.ball}
                </span>
                <span className={`feed-badge ${badge.variant}`}>{badge.text}</span>
                <span>
                  <span className="feed-copy">{displayText}</span>
                  <span className="feed-meta">
                    Seq #{b.seq} · Inn {b.innings} · {b.score.runs}/{b.score.wickets} ({b.score.overs})
                    {b.commentarySource === 'ai' ? ' · AI' : b.commentarySource === 'cached_ai' ? ' · AI (cached)' : ''}
                  </span>
                </span>
              </button>
            );
          })
        )}
      </div>
    </section>
  );
}
