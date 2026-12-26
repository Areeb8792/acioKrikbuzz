import type { UserPublic } from '@krikbuzz/contracts';
import type { ConnectionStatus } from '../state/useMatchStore.js';

export type ActiveTab = 'match' | 'watch' | 'scorecard' | 'predictions' | 'chat' | 'ask' | 'matches';

interface TopNavProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  connectionStatus: ConnectionStatus;
  user: UserPublic | null;
  onOpenAuth: () => void;
  onLogout: () => void;
}

const CONNECTION_LABELS: Record<ConnectionStatus, string> = {
  connecting: 'Connecting',
  live: 'Live',
  catching_up: 'Catching up',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
  error: 'Error',
};

const NAV_ITEMS: Array<{ id: ActiveTab; label: string }> = [
  { id: 'match', label: 'Match' },
  { id: 'watch', label: 'Watch Live' },
  { id: 'scorecard', label: 'Scorecard' },
  { id: 'predictions', label: 'Predictions' },
  { id: 'chat', label: 'Chat' },
  { id: 'ask', label: 'Ask' },
  { id: 'matches', label: 'Matches' },
];

export function TopNav({
  activeTab,
  onSelectTab,
  connectionStatus,
  user,
  onOpenAuth,
  onLogout,
}: TopNavProps) {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <a
          href="#top"
          className="brand"
          onClick={(e) => {
            e.preventDefault();
            onSelectTab('match');
          }}
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="10" stroke="#C49A52" strokeWidth="1.6" fill="#21141B" />
            <path
              d="M7.2 4.8C10.8 8.8 10.8 15.2 7.2 19.2M16.8 4.8C13.2 8.8 13.2 15.2 16.8 19.2"
              stroke="#F2CE88"
              strokeWidth="1.35"
              strokeDasharray="2 1.8"
              strokeLinecap="round"
            />
          </svg>
          <span className="brand-wordmark">KRIKBUZZ</span>
          <span className="brand-live-pill">
            <span className="live-dot" aria-hidden="true" />
            LIVE
          </span>
        </a>

        <nav className="desktop-nav" aria-label="Match sections" role="tablist">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={activeTab === item.id}
              className="nav-tab"
              onClick={() => onSelectTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="topbar-right">
          <span className="sim-tag">Simulated live</span>
          <span
            className={`conn-badge conn-badge--${connectionStatus}`}
            role="status"
            aria-live="polite"
          >
            <span className="conn-dot" aria-hidden="true" />
            {CONNECTION_LABELS[connectionStatus]}
          </span>

          {user ? (
            <button
              type="button"
              className="btn-tactile btn-compact"
              onClick={onLogout}
              title={`Signed in as ${user.name} (${user.role}). Click to sign out.`}
            >
              {user.name} · Sign out
            </button>
          ) : (
            <button
              type="button"
              className="btn-tactile btn-brass btn-compact"
              onClick={onOpenAuth}
            >
              Sign in
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
