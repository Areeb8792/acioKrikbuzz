import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { UserPublic } from '@krikbuzz/contracts';
import { ApiError, loginUser, signupUser } from '../transport/client.js';

interface AuthModalProps {
  open: boolean;
  onClose: () => void;
  onSuccess: (user: UserPublic, token: string) => void;
}

export function AuthModal({ open, onClose, onSuccess }: AuthModalProps) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    emailInputRef.current?.focus();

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
  }, [open, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res =
        mode === 'login'
          ? await loginUser({ email, password })
          : await signupUser({ email, password, name });
      onSuccess(res.user, res.token);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-sheet" role="dialog" aria-modal="true" aria-labelledby="auth-modal-title">
        <div className="panel-header">
          <h2 id="auth-modal-title" className="panel-title">
            {mode === 'login' ? 'Sign in to Krikbuzz Live' : 'Create Fan Account'}
          </h2>
          <button type="button" className="btn-tactile btn-compact" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="filter-group" style={{ marginBottom: 14 }}>
          <button
            type="button"
            className="filter-chip"
            aria-pressed={mode === 'login'}
            onClick={() => {
              setMode('login');
              setError(null);
            }}
          >
            Sign in
          </button>
          <button
            type="button"
            className="filter-chip"
            aria-pressed={mode === 'signup'}
            onClick={() => {
              setMode('signup');
              setError(null);
            }}
          >
            Create account
          </button>
        </div>

        {error && (
          <div className="banner banner--error" role="alert">
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit}>
          {mode === 'signup' && (
            <div className="form-field">
              <label className="form-label" htmlFor="auth-name">Display name</label>
              <input
                id="auth-name"
                className="form-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={80}
              />
            </div>
          )}

          <div className="form-field">
            <label className="form-label" htmlFor="auth-email">Email</label>
            <input
              ref={emailInputRef}
              id="auth-email"
              type="email"
              className="form-input"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="auth-password">Password</label>
            <input
              id="auth-password"
              type="password"
              className="form-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={mode === 'signup' ? 8 : 1}
            />
          </div>

          <button
            type="submit"
            className="btn-tactile btn-brass"
            style={{ width: '100%' }}
            disabled={submitting}
          >
            {submitting
              ? 'Submitting…'
              : mode === 'login'
                ? 'Sign in as Fan'
                : 'Create Fan Account'}
          </button>
        </form>
      </div>
    </div>
  );
}
