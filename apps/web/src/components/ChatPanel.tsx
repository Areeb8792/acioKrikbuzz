import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ChatEvent, UserPublic } from '@krikbuzz/contracts';
import { ApiError, sendChatMessage } from '../transport/client.js';

interface ChatPanelProps {
  matchId: string;
  messages: ChatEvent[];
  user: UserPublic | null;
  draft: string;
  onDraftChange: (val: string) => void;
  isOffline?: boolean;
  onRequireAuth: () => void;
  onAuthExpired?: () => void;
}

export function ChatPanel({
  matchId,
  messages,
  user,
  draft,
  onDraftChange,
  isOffline = false,
  onRequireAuth,
  onAuthExpired,
}: ChatPanelProps) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldownSec, setCooldownSec] = useState(0);
  const [retryNonce, setRetryNonce] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const [unreadWhileScrolled, setUnreadWhileScrolled] = useState(0);
  const prevLenRef = useRef(messages.length);

  useEffect(() => {
    if (cooldownSec <= 0) return;
    const t = window.setTimeout(() => setCooldownSec((c) => Math.max(0, c - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [cooldownSec]);

  useEffect(() => {
    const el = listRef.current;
    const delta = Math.max(0, messages.length - prevLenRef.current);
    prevLenRef.current = messages.length;
    if (!el) return;
    const last = messages[messages.length - 1];
    const isOwnNewest = Boolean(user && last && last.userId === user.id);
    if (stickToBottomRef.current || isOwnNewest) {
      el.scrollTop = el.scrollHeight;
      setUnreadWhileScrolled(0);
    } else if (delta > 0) {
      setUnreadWhileScrolled((c) => c + delta);
    }
  }, [messages, user]);

  const handleListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
    stickToBottomRef.current = atBottom;
    if (atBottom) setUnreadWhileScrolled(0);
  };

  const sendWithNonce = async (nonce: string) => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setError(null);
    setSending(true);
    try {
      await sendChatMessage(matchId, { text: trimmed, clientNonce: nonce });
      onDraftChange('');
      setRetryNonce(null);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          onAuthExpired?.();
          return;
        }
        if (err.status === 429) {
          setCooldownSec(10);
        }
        setError(err.message);
        if (err.status === 503) {
          setRetryNonce(nonce);
        }
      } else {
        setError('Network error while sending message');
        setRetryNonce(nonce);
      }
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    const nonce = retryNonce ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await sendWithNonce(nonce);
  };

  return (
    <section className="panel" aria-label="Live fan chat">
      <div className="panel-header">
        <h2 className="panel-title">Fan Chat</h2>
        <span className="cycle-tag">5 msgs / 10s · AI moderated</span>
      </div>

      <div
        ref={listRef}
        className="feed-list"
        style={{ maxHeight: 340, marginBottom: 12 }}
        aria-live="polite"
        aria-label="Chat messages"
        onScroll={handleListScroll}
      >
        {messages.length === 0 ? (
          <div style={{ padding: '24px 8px', textAlign: 'center', color: 'var(--muted)' }}>
            No fan chat messages yet. Say hello!
          </div>
        ) : (
          messages.map((m) => (
            <div
              key={m.messageId}
              className="receipt-cell"
              style={{
                borderColor:
                  user && m.userId === user.id ? 'rgba(196, 154, 82, 0.45)' : undefined,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <strong style={{ fontSize: '0.82rem', color: 'var(--brass-edge)' }}>
                  {m.userName}
                  {user && m.userId === user.id ? ' (You)' : ''}
                </strong>
                <span className="tabular" style={{ fontSize: '0.72rem', color: 'var(--muted)' }}>
                  {new Date(m.createdAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </div>
              <div style={{ marginTop: 4, fontSize: '0.9rem', color: 'var(--ivory)', wordBreak: 'break-word' }}>
                {m.text}
              </div>
            </div>
          ))
        )}
      </div>

      {unreadWhileScrolled > 0 && (
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 8 }}>
          <button
            type="button"
            className="btn-tactile btn-compact"
            onClick={() => {
              const el = listRef.current;
              if (el) el.scrollTop = el.scrollHeight;
              stickToBottomRef.current = true;
              setUnreadWhileScrolled(0);
            }}
          >
            Jump to latest ({unreadWhileScrolled} new) ↓
          </button>
        </div>
      )}

      {error && (
        <div className="banner banner--error" role="alert">
          <span>
            {error}
            {cooldownSec > 0 ? ` (${cooldownSec}s)` : ''}
          </span>
          {retryNonce && (
            <button
              type="button"
              className="btn-tactile btn-compact"
              onClick={() => void sendWithNonce(retryNonce)}
              disabled={sending}
            >
              Retry
            </button>
          )}
        </div>
      )}

      <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <label htmlFor="chat-composer" className="sr-only">
          Write a fan chat message
        </label>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            id="chat-composer"
            className="form-input"
            style={{ flex: 1, minWidth: 0 }}
            placeholder={
              isOffline
                ? 'Offline — chat paused'
                : user
                  ? 'Discuss the delivery…'
                  : 'Write a message (Sign in to send)'
            }
            value={draft}
            onChange={(e) => {
              onDraftChange(e.target.value);
              setRetryNonce(null);
            }}
            maxLength={400}
            disabled={isOffline || sending}
          />
          <button
            type="submit"
            className="btn-tactile btn-brass"
            disabled={isOffline || sending || cooldownSec > 0 || draft.trim().length === 0}
          >
            {sending
              ? 'Sending…'
              : cooldownSec > 0
                ? `${cooldownSec}s`
                : user
                  ? 'Send'
                  : 'Sign in'}
          </button>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', color: 'var(--muted)' }}>
          <span>Cricket idioms welcome; abuse blocked.</span>
          <span className="tabular">{draft.length}/400</span>
        </div>
      </form>
    </section>
  );
}
