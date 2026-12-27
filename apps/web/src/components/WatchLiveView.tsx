import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ChatEvent, UserPublic } from '@krikbuzz/contracts';
import {
  buildWsUrl,
  fetchBroadcastDetail,
  fetchBroadcasts,
  fetchChatMessages,
  fetchFanPreferences,
  saveFanPreferences,
  upsertAdminBroadcast,
  type BroadcastProviderKind,
  type BroadcastStatus,
  type CuratedBroadcast,
  type ExternalMatchSummary,
  type FanPreferences,
} from '../transport/client.js';
import { ChatPanel } from './ChatPanel.js';

interface WatchLiveViewProps {
  user: UserPublic | null;
  isOffline: boolean;
  onRequireAuthChat: () => void;
  onAuthExpired: () => void;
  onOpenDemo: () => void;
}

const KNOWN_TEAMS = ['India', 'Australia', 'England', 'South Africa', 'Pakistan', 'New Zealand'];
const CLIENT_ID_KEY = 'krikbuzz_push_client_id';

function getClientId(): string {
  try {
    const existing = localStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const id = `kb-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    localStorage.setItem(CLIENT_ID_KEY, id);
    return id;
  } catch {
    return 'kb-guest';
  }
}

function formatCountdown(targetIso: string | null, nowMs: number): string | null {
  if (!targetIso) return null;
  const diff = new Date(targetIso).getTime() - nowMs;
  if (Number.isNaN(diff)) return null;
  if (diff <= 0) return 'Starting now';
  const totalSec = Math.floor(diff / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function WatchLiveView({
  user,
  isOffline,
  onRequireAuthChat,
  onAuthExpired,
  onOpenDemo,
}: WatchLiveViewProps) {
  const [broadcasts, setBroadcasts] = useState<CuratedBroadcast[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [externalMatch, setExternalMatch] = useState<ExternalMatchSummary | null>(null);
  const [filterMode, setFilterMode] = useState<'all' | 'live' | 'scheduled' | 'highlights'>('all');
  const [teamFilter, setTeamFilter] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [theatreMode, setTheatreMode] = useState(false);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [mobileSection, setMobileSection] = useState<'score' | 'info' | 'chat'>('score');
  const [playerError, setPlayerError] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [prefs, setPrefs] = useState<FanPreferences>({ favouriteTeams: [], notifyMatchStart: true });
  const [chatMessages, setChatMessages] = useState<ChatEvent[]>([]);
  const [chatDraft, setChatDraft] = useState('');

  // Optional Admin Curation Form
  const [adminOpen, setAdminOpen] = useState(false);
  const [adminForm, setAdminForm] = useState({
    externalMatchId: 'ext-custom-official',
    provider: 'youtube' as BroadcastProviderKind,
    sourceName: 'ICC Official',
    videoIdOrUrl: '',
    officialUrl: 'https://www.youtube.com/@ICC',
    title: '',
    matchTitle: '',
    status: 'live' as BroadcastStatus,
    kind: 'live_stream' as 'live_stream' | 'highlights' | 'replay',
  });
  const [adminNotice, setAdminNotice] = useState<string | null>(null);

  const playerBoxRef = useRef<HTMLDivElement | null>(null);
  const selected = broadcasts.find((b) => b.id === selectedId) ?? broadcasts[0] ?? null;
  const activeRoomId = selected?.externalMatchId ?? null;

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const loadDirectory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const filters: { status?: string; kind?: string; team?: string } = {};
      if (filterMode === 'live') filters.status = 'live';
      else if (filterMode === 'scheduled') filters.status = 'scheduled';
      else if (filterMode === 'highlights') filters.kind = 'highlights,replay';
      if (teamFilter) filters.team = teamFilter;

      const res = await fetchBroadcasts(filters);
      setBroadcasts(res.broadcasts);
      if (res.broadcasts.length > 0 && !res.broadcasts.some((b) => b.id === selectedId)) {
        setSelectedId(res.broadcasts[0]!.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load curated broadcasts');
    } finally {
      setLoading(false);
    }
  }, [filterMode, teamFilter, selectedId]);

  useEffect(() => {
    void loadDirectory();
  }, [loadDirectory]);

  useEffect(() => {
    void fetchFanPreferences(getClientId())
      .then((p) => setPrefs(p))
      .catch(() => {});
  }, [user]);

  useEffect(() => {
    if (!selected?.id) {
      setExternalMatch(null);
      return;
    }
    setPlayerError(false);
    void fetchBroadcastDetail(selected.id)
      .then((d) => setExternalMatch(d.externalMatch))
      .catch(() => setExternalMatch(null));
  }, [selected?.id]);

  // Isolated per-match moderated chat + WS room subscription
  useEffect(() => {
    if (!activeRoomId) {
      setChatMessages([]);
      return;
    }
    let cancelled = false;
    void fetchChatMessages(activeRoomId)
      .then((res) => {
        if (!cancelled) setChatMessages(res.messages);
      })
      .catch(() => {
        if (!cancelled) setChatMessages([]);
      });

    if (isOffline) return () => { cancelled = true; };

    const ws = new WebSocket(buildWsUrl(activeRoomId, 0));
    ws.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as { type?: string } & ChatEvent;
        if (parsed.type === 'chat') {
          setChatMessages((prev) =>
            prev.some((m) => m.messageId === parsed.messageId) ? prev : [...prev.slice(-99), parsed],
          );
        }
      } catch {
        // ignore malformed frames
      }
    };
    return () => {
      cancelled = true;
      ws.close();
    };
  }, [activeRoomId, isOffline]);

  const toggleTeamFavourite = async (team: string) => {
    const nextTeams = prefs.favouriteTeams.includes(team)
      ? prefs.favouriteTeams.filter((t) => t !== team)
      : [...prefs.favouriteTeams, team];
    const next = { ...prefs, favouriteTeams: nextTeams };
    setPrefs(next);
    try {
      const saved = await saveFanPreferences({ clientId: getClientId(), ...next });
      setPrefs(saved);
    } catch {
      // Keep local preference gracefully
    }
  };

  const toggleMatchAlerts = async () => {
    const next = { ...prefs, notifyMatchStart: !prefs.notifyMatchStart };
    setPrefs(next);
    try {
      const saved = await saveFanPreferences({ clientId: getClientId(), ...next });
      setPrefs(saved);
    } catch {
      // Keep local preference gracefully
    }
  };

  const handleFullscreen = () => {
    const el = playerBoxRef.current;
    if (el && el.requestFullscreen) {
      void el.requestFullscreen().catch(() => {});
    }
  };

  const handleAdminSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAdminNotice(null);
    try {
      const res = await upsertAdminBroadcast({
        externalMatchId: adminForm.externalMatchId,
        provider: adminForm.provider,
        sourceName: adminForm.sourceName,
        videoIdOrUrl: adminForm.videoIdOrUrl || undefined,
        officialUrl: adminForm.officialUrl,
        title: adminForm.title,
        matchTitle: adminForm.matchTitle,
        status: adminForm.status,
        kind: adminForm.kind,
        isEmbeddable: adminForm.provider === 'youtube',
      });
      setAdminNotice(`Curated broadcast verified: ${res.broadcast.title}`);
      setSelectedId(res.broadcast.id);
      setAdminOpen(false);
      await loadDirectory();
    } catch (err) {
      setAdminNotice(err instanceof Error ? err.message : 'Unable to save curated broadcast');
    }
  };

  const countdownStr =
    selected && selected.status === 'scheduled' ? formatCountdown(selected.scheduledStart, nowMs) : null;

  return (
    <section aria-label="Watch Live official cricket broadcasts">
      <div className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-header">
          <div>
            <h2 className="panel-title">Watch Live · Official Broadcaster Hub</h2>
            <p style={{ margin: '4px 0 0', fontSize: '0.82rem', color: 'var(--secondary)' }}>
              Authorized YouTube Live embeds, official board portals, and verified highlights. No pirated restreams or proxied video.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn-tactile btn-compact" onClick={onOpenDemo}>
              Demo Match Instrument
            </button>
            {user?.role === 'admin' && (
              <button
                type="button"
                className="btn-tactile btn-brass btn-compact"
                onClick={() => setAdminOpen((o) => !o)}
              >
                {adminOpen ? 'Close Curate' : 'Curate Broadcast'}
              </button>
            )}
          </div>
        </div>

        {/* Favourite Teams & Match-Start Notification Preferences */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            <span style={{ fontSize: '0.76rem', color: 'var(--muted)' }}>Favourite teams:</span>
            {KNOWN_TEAMS.map((tm) => {
              const fav = prefs.favouriteTeams.includes(tm);
              return (
                <button
                  key={tm}
                  type="button"
                  className="filter-chip"
                  aria-pressed={fav}
                  onClick={() => void toggleTeamFavourite(tm)}
                >
                  {fav ? '★ ' : ''}{tm}
                </button>
              );
            })}
          </div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '0.78rem', color: 'var(--secondary)', cursor: 'pointer' }}>
            <input type="checkbox" checked={prefs.notifyMatchStart} onChange={() => void toggleMatchAlerts()} />
            Match start alerts
          </label>
        </div>

        {/* Directory Filter Strip */}
        <div className="filter-group" role="group" aria-label="Broadcast filters">
          {(
            [
              { id: 'all', label: 'All Channels' },
              { id: 'live', label: 'Live Streams' },
              { id: 'scheduled', label: 'Countdowns' },
              { id: 'highlights', label: 'Highlights & Replays' },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              className="filter-chip"
              aria-pressed={filterMode === f.id}
              onClick={() => setFilterMode(f.id)}
            >
              {f.label}
            </button>
          ))}
          {prefs.favouriteTeams.length > 0 && (
            <button
              type="button"
              className="filter-chip"
              aria-pressed={Boolean(teamFilter)}
              onClick={() => setTeamFilter(teamFilter ? '' : prefs.favouriteTeams[0]!)}
            >
              {teamFilter ? `Filtered: ${teamFilter}` : `Filter: ★ ${prefs.favouriteTeams[0]}`}
            </button>
          )}
        </div>

        {adminOpen && user?.role === 'admin' && (
          <form onSubmit={handleAdminSubmit} className="receipt-cell" style={{ marginTop: 12, display: 'grid', gap: 8 }}>
            <strong style={{ color: 'var(--brass-edge)', fontSize: '0.88rem' }}>
              Admin Broadcast Curation (Allowlisted Providers Only)
            </strong>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 8 }}>
              <input
                className="form-input"
                placeholder="Match title (e.g. IND vs AUS)"
                required
                value={adminForm.matchTitle}
                onChange={(e) => setAdminForm((s) => ({ ...s, matchTitle: e.target.value }))}
              />
              <input
                className="form-input"
                placeholder="Stream headline"
                required
                value={adminForm.title}
                onChange={(e) => setAdminForm((s) => ({ ...s, title: e.target.value }))}
              />
              <input
                className="form-input"
                placeholder="External Match ID"
                required
                value={adminForm.externalMatchId}
                onChange={(e) => setAdminForm((s) => ({ ...s, externalMatchId: e.target.value }))}
              />
              <select
                className="form-input"
                value={adminForm.provider}
                onChange={(e) =>
                  setAdminForm((s) => ({ ...s, provider: e.target.value as BroadcastProviderKind }))
                }
              >
                <option value="youtube">YouTube Official Embed</option>
                <option value="external_link">Official Broadcaster Link</option>
              </select>
              <input
                className="form-input"
                placeholder="YouTube Video ID or URL (if YouTube)"
                value={adminForm.videoIdOrUrl}
                onChange={(e) => setAdminForm((s) => ({ ...s, videoIdOrUrl: e.target.value }))}
              />
              <input
                className="form-input"
                placeholder="Official HTTPS Viewing URL"
                required
                value={adminForm.officialUrl}
                onChange={(e) => setAdminForm((s) => ({ ...s, officialUrl: e.target.value }))}
              />
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button type="submit" className="btn-tactile btn-brass btn-compact">
                Verify &amp; Save Broadcast
              </button>
              {adminNotice && <span style={{ fontSize: '0.78rem', color: 'var(--amber)' }}>{adminNotice}</span>}
            </div>
          </form>
        )}
      </div>

      {error && (
        <div className="banner banner--error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="panel" aria-busy="true">
          <div className="skeleton-line" style={{ width: '55%', marginBottom: 10 }} />
          <div className="skeleton-line" style={{ width: '90%' }} />
        </div>
      ) : !selected ? (
        <div className="panel watch-player-housing">
          <div className="watch-video-frame">
            <div className="watch-unavailable-well">
              <div className="tabular" style={{ fontSize: '0.82rem', color: 'var(--brass-edge)', letterSpacing: '0.08em' }}>
                ICC Official Match Centre (@ICC)
              </div>
              <h3 style={{ margin: '6px 0', color: 'var(--ivory)', fontSize: '1.08rem', textAlign: 'center' }}>
                No Verified Active Broadcast Available
              </h3>
              <p style={{ margin: '0 0 12px', color: 'var(--secondary)', fontSize: '0.84rem', textAlign: 'center', maxWidth: 480 }}>
                No curated broadcast matches the selected filter or holds a verified active stream right now. Open official ICC streaming directly or inspect All Channels.
              </p>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'center' }}>
                <a
                  href="https://www.icc-cricket.com/ICC-tv"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn-tactile btn-brass"
                  style={{ textDecoration: 'none' }}
                >
                  Browse Official ICC Streams
                </a>
                {filterMode !== 'all' && (
                  <button
                    type="button"
                    className="btn-tactile"
                    onClick={() => {
                      setFilterMode('all');
                      setTeamFilter('');
                    }}
                  >
                    Show All Channels
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className={`watch-layout ${theatreMode ? 'watch-layout--theatre' : ''}`}>
          {/* Primary Brushed Graphite Video Housing */}
          <div className="panel watch-player-housing">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className={`ext-badge ext-badge--${selected.status === 'live' ? 'live' : selected.status === 'scheduled' ? 'scheduled' : 'delayed'}`}>
                  {selected.status.toUpperCase()}
                </span>
                <strong style={{ color: 'var(--ivory)', fontSize: '0.96rem' }}>{selected.title}</strong>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn-tactile btn-compact"
                  aria-pressed={theatreMode}
                  onClick={() => setTheatreMode((t) => !t)}
                >
                  {theatreMode ? 'Standard View' : 'Theatre Mode'}
                </button>
                {selected.isEmbeddable && selected.embedUrl && !playerError && (
                  <button type="button" className="btn-tactile btn-compact" onClick={handleFullscreen}>
                    Fullscreen
                  </button>
                )}
                <a
                  href={selected.officialUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn-tactile btn-brass btn-compact"
                  style={{ textDecoration: 'none' }}
                >
                  Official Portal ↗
                </a>
              </div>
            </div>

            <div ref={playerBoxRef} className="watch-video-frame">
              {selected.isEmbeddable && selected.embedUrl && !playerError ? (
                <iframe
                  key={selected.id}
                  src={selected.embedUrl}
                  title={selected.title}
                  loading="lazy"
                  referrerPolicy="strict-origin-when-cross-origin"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                  allowFullScreen
                  onError={() => setPlayerError(true)}
                />
              ) : (
                <div className="watch-unavailable-well">
                  <div className="tabular" style={{ fontSize: '0.82rem', color: 'var(--brass-edge)', letterSpacing: '0.08em' }}>
                    {selected.sourceName} {selected.channelHandle ? `(${selected.channelHandle})` : ''}
                  </div>
                  <h3 style={{ margin: '6px 0', color: 'var(--ivory)', fontSize: '1.08rem', textAlign: 'center' }}>
                    {selected.status === 'scheduled' && countdownStr
                      ? `Scheduled Broadcast Starts In ${countdownStr}`
                      : selected.status === 'restricted'
                        ? 'Rights-Managed External Broadcaster Stream'
                        : selected.status === 'unavailable'
                          ? 'No Verified Active Broadcast Available'
                          : selected.status === 'completed'
                            ? 'Official Highlights & Replay Archive'
                            : 'Embedded Player Unavailable for This Broadcast'}
                  </h3>
                  <p style={{ margin: '0 0 12px', color: 'var(--secondary)', fontSize: '0.84rem', textAlign: 'center', maxWidth: 480 }}>
                    {selected.status === 'unavailable'
                      ? 'No verified live broadcast stream is active for this fixture yet. Browse official broadcaster coverage directly on the authorized rights holder platform.'
                      : 'To respect official broadcast rights, playback opens directly on the authorized rights holder platform rather than unauthorized proxying.'}
                  </p>
                  {selected.status === 'unavailable' ? (
                    <a
                      href={
                        selected.officialUrl.includes('icc-cricket.com')
                          ? selected.officialUrl
                          : 'https://www.icc-cricket.com/ICC-tv'
                      }
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn-tactile btn-brass"
                      style={{ textDecoration: 'none' }}
                    >
                      Browse Official ICC Streams
                    </a>
                  ) : (
                    <a
                      href={selected.officialUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn-tactile btn-brass"
                      style={{ textDecoration: 'none' }}
                    >
                      Watch on {selected.sourceName} ↗
                    </a>
                  )}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginTop: 10, fontSize: '0.78rem', color: 'var(--muted)' }}>
              <span>
                Match: <strong style={{ color: 'var(--secondary)' }}>{selected.matchTitle}</strong>
                {selected.competition ? ` · ${selected.competition}` : ''}
              </span>
              <span className="tabular">
                Verified {new Date(selected.verifiedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </span>
            </div>
          </div>

          {/* Right Companion Column: Delayed Scorecard + Collapsible Match Chat */}
          <aside className="watch-sidebar">
            <div className="watch-mobile-tabs" role="tablist" aria-label="Broadcast companion sections">
              {(['score', 'info', 'chat'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={mobileSection === tab}
                  className="filter-chip"
                  onClick={() => setMobileSection(tab)}
                >
                  {tab === 'score' ? 'Scorecard' : tab === 'info' ? 'Broadcast Info' : 'Fan Chat'}
                </button>
              ))}
            </div>

            <div className={`panel ${mobileSection !== 'score' ? 'watch-hide-mobile' : ''}`}>
              <div className="panel-header">
                <h3 className="panel-title">Linked Score Snapshot</h3>
                <span className="ext-badge ext-badge--delayed">DELAYED SNAPSHOT</span>
              </div>
              {externalMatch ? (
                <div className="tabular" style={{ display: 'grid', gap: 6, fontSize: '0.86rem' }}>
                  <strong style={{ color: 'var(--ivory)' }}>{externalMatch.title}</strong>
                  {externalMatch.score.map((s, i) => (
                    <div key={i} className="receipt-cell" style={{ padding: '6px 10px' }}>
                      {s.inning}: <strong>{s.runs}/{s.wickets}</strong> ({s.overs} ov)
                    </div>
                  ))}
                  <div style={{ color: 'var(--secondary)', fontSize: '0.8rem' }}>{externalMatch.statusText}</div>
                  <div style={{ color: 'var(--muted)', fontSize: '0.74rem' }}>
                    Fetched {new Date(externalMatch.fetchedAt).toLocaleTimeString()} · Over predictions disabled on external snapshots
                  </div>
                </div>
              ) : (
                <p style={{ margin: 0, fontSize: '0.82rem', color: 'var(--secondary)' }}>
                  Official broadcast listing linked to <code>{selected.externalMatchId}</code>. Snapshot scores populate automatically when an authorized live match feed shares this fixture ID (zero synthetic score fabrication).
                </p>
              )}
            </div>

            <div className={`panel ${mobileSection !== 'info' ? 'watch-hide-mobile' : ''}`}>
              <div className="panel-header">
                <h3 className="panel-title">Broadcast &amp; AI Transparency</h3>
              </div>
              <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--secondary)' }}>
                Source: <strong>{selected.sourceName}</strong> ({selected.provider}) · Playback streams directly from the rights holder without VM media relaying. Live sub-second ball telemetry &amp; AI Q&amp;A remain dedicated to the Always-Live Demo Instrument.
              </p>
            </div>

            <div className={mobileSection !== 'chat' ? 'watch-hide-mobile' : ''}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <span style={{ fontSize: '0.78rem', color: 'var(--secondary)' }}>
                  Match Room Chat ({selected.matchTitle})
                </span>
                <button
                  type="button"
                  className="btn-tactile btn-compact"
                  onClick={() => setChatCollapsed((c) => !c)}
                >
                  {chatCollapsed ? 'Expand Chat' : 'Collapse Chat'}
                </button>
              </div>
              {!chatCollapsed && activeRoomId && (
                <ChatPanel
                  matchId={activeRoomId}
                  messages={chatMessages}
                  user={user}
                  draft={chatDraft}
                  onDraftChange={setChatDraft}
                  isOffline={isOffline}
                  onRequireAuth={onRequireAuthChat}
                  onAuthExpired={onAuthExpired}
                />
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Broadcast & Highlights Directory Strip */}
      <div className="panel" style={{ marginTop: 14 }}>
        <div className="panel-header">
          <h3 className="panel-title">Broadcast Schedule, Countdowns &amp; Official Highlights</h3>
          <span className="tabular" style={{ fontSize: '0.76rem', color: 'var(--muted)' }}>
            {broadcasts.length} curated listings
          </span>
        </div>
        <div className="discovery-grid">
          {broadcasts.map((b) => {
            const active = selected?.id === b.id;
            const cd = b.status === 'scheduled' ? formatCountdown(b.scheduledStart, nowMs) : null;
            const isFav = b.teams.some((t) => prefs.favouriteTeams.includes(t));
            return (
              <button
                key={b.id}
                type="button"
                className="receipt-cell"
                onClick={() => setSelectedId(b.id)}
                style={{
                  textAlign: 'left',
                  cursor: 'pointer',
                  borderColor: active ? 'var(--brass-edge)' : undefined,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                  <span className={`ext-badge ext-badge--${b.status === 'live' ? 'live' : b.status === 'scheduled' ? 'scheduled' : 'completed'}`}>
                    {b.status.toUpperCase()}
                  </span>
                  <span style={{ fontSize: '0.72rem', color: 'var(--brass-edge)' }}>
                    {isFav ? '★ Fav ' : ''}{b.kind === 'highlights' ? 'Highlights' : b.kind === 'replay' ? 'Replay' : 'Live Hub'}
                  </span>
                </div>
                <strong style={{ color: 'var(--ivory)', fontSize: '0.9rem' }}>{b.matchTitle}</strong>
                <span style={{ color: 'var(--secondary)', fontSize: '0.8rem' }}>{b.title}</span>
                {cd && (
                  <span className="tabular" style={{ color: 'var(--amber)', fontSize: '0.78rem' }}>
                    Countdown: {cd}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
