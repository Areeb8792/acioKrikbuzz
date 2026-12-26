import { useRef, useState, type FormEvent } from 'react';
import type { UserPublic } from '@krikbuzz/contracts';
import { ApiError, loginUser, signupUser } from '../transport/client.js';
import { useDialogBehavior } from '../hooks/useDialogBehavior.js';

interface AuthModalProps {
  open: boolean;
  contextMessage?: string | null;
  onClose: () => void;
  onSuccess: (user: UserPublic, token: string) => void;
}

interface FieldErrors {
  name?: string;
  email?: string;
  password?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function AuthModal({ open, contextMessage, onClose, onSuccess }: AuthModalProps) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const submittingRef = useRef(false);

  const { backdropProps } = useDialogBehavior({
    open,
    onClose,
    dialogRef,
    initialFocusRef: mode === 'signup' ? nameInputRef : emailInputRef,
  });

  if (!open) return null;

  const switchMode = (nextMode: 'login' | 'signup') => {
    setMode(nextMode);
    setError(null);
    setFieldErrors({});
    window.requestAnimationFrame(() => {
      if (nextMode === 'signup') nameInputRef.current?.focus();
      else emailInputRef.current?.focus();
    });
  };

  const validateFields = (): FieldErrors => {
    const errs: FieldErrors = {};
    if (mode === 'signup') {
      const cleanName = name.trim();
      if (cleanName.length < 2) {
        errs.name = 'Display name must be at least 2 characters.';
      } else if (cleanName.length > 80) {
        errs.name = 'Display name must be 80 characters or fewer.';
      }
    }
    const cleanEmail = email.trim();
    if (!cleanEmail || !EMAIL_RE.test(cleanEmail)) {
      errs.email = 'Enter a valid email address.';
    }
    if (mode === 'signup') {
      if (password.length < 8) {
        errs.password = 'Password must be at least 8 characters.';
      }
    } else if (password.length === 0) {
      errs.password = 'Enter your password.';
    }
    return errs;
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;

    setError(null);
    const errs = validateFields();
    setFieldErrors(errs);
    if (Object.keys(errs).length > 0) {
      if (errs.name) nameInputRef.current?.focus();
      else if (errs.email) emailInputRef.current?.focus();
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      const cleanEmail = email.trim();
      const res =
        mode === 'login'
          ? await loginUser({ email: cleanEmail, password })
          : await signupUser({ email: cleanEmail, password, name: name.trim() });
      setPassword('');
      setFieldErrors({});
      setError(null);
      onSuccess(res.user, res.token);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Authentication failed. Please try again.');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" {...backdropProps}>
      <div
        ref={dialogRef}
        className="modal-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-modal-title"
      >
        <div className="panel-header">
          <h2 id="auth-modal-title" className="panel-title">
            {mode === 'login' ? 'Sign in to Krikbuzz Live' : 'Create Fan Account'}
          </h2>
          <button
            type="button"
            className="btn-tactile btn-compact"
            onClick={onClose}
            aria-label="Close authentication dialog"
          >
            Close
          </button>
        </div>

        <div className="filter-group" aria-label="Authentication mode" style={{ marginBottom: 14 }}>
          <button
            type="button"
            className="filter-chip"
            aria-pressed={mode === 'login'}
            onClick={() => switchMode('login')}
          >
            Sign in
          </button>
          <button
            type="button"
            className="filter-chip"
            aria-pressed={mode === 'signup'}
            onClick={() => switchMode('signup')}
          >
            Create account
          </button>
        </div>

        {contextMessage && (
          <div className="banner banner--recovery" role="status" style={{ marginBottom: 12 }}>
            <span>{contextMessage}</span>
          </div>
        )}

        {error && (
          <div className="banner banner--error" role="alert">
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate>
          {mode === 'signup' && (
            <div className="form-field">
              <label className="form-label" htmlFor="auth-name">
                Display name
              </label>
              <input
                ref={nameInputRef}
                id="auth-name"
                name="name"
                type="text"
                autoComplete="name"
                className={`form-input ${fieldErrors.name ? 'form-input--error' : ''}`}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (fieldErrors.name) setFieldErrors((prev) => ({ ...prev, name: undefined }));
                }}
                aria-invalid={Boolean(fieldErrors.name)}
                aria-describedby={fieldErrors.name ? 'auth-name-err' : undefined}
                placeholder="e.g. Aarav Fan"
                required
                minLength={2}
                maxLength={80}
              />
              {fieldErrors.name && (
                <span id="auth-name-err" className="field-error" role="alert">
                  {fieldErrors.name}
                </span>
              )}
            </div>
          )}

          <div className="form-field">
            <label className="form-label" htmlFor="auth-email">
              Email
            </label>
            <input
              ref={emailInputRef}
              id="auth-email"
              name="email"
              type="email"
              autoComplete="email"
              inputMode="email"
              className={`form-input ${fieldErrors.email ? 'form-input--error' : ''}`}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (fieldErrors.email) setFieldErrors((prev) => ({ ...prev, email: undefined }));
              }}
              aria-invalid={Boolean(fieldErrors.email)}
              aria-describedby={fieldErrors.email ? 'auth-email-err' : undefined}
              placeholder="fan@example.com"
              required
            />
            {fieldErrors.email && (
              <span id="auth-email-err" className="field-error" role="alert">
                {fieldErrors.email}
              </span>
            )}
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="auth-password">
              Password
            </label>
            <div className="password-input-row">
              <input
                id="auth-password"
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                className={`form-input ${fieldErrors.password ? 'form-input--error' : ''}`}
                style={{ flex: 1, width: '100%' }}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) {
                    setFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }
                }}
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={fieldErrors.password ? 'auth-password-err' : undefined}
                placeholder={mode === 'signup' ? 'At least 8 characters' : 'Enter password'}
                required
                minLength={mode === 'signup' ? 8 : 1}
              />
              <button
                type="button"
                className="btn-tactile btn-compact"
                onClick={() => setShowPassword((s) => !s)}
                aria-controls="auth-password"
                aria-label={showPassword ? 'Hide entry' : 'Reveal entry'}
                aria-pressed={showPassword}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
            {fieldErrors.password && (
              <span id="auth-password-err" className="field-error" role="alert">
                {fieldErrors.password}
              </span>
            )}
          </div>

          <button
            type="submit"
            className="btn-tactile btn-brass"
            style={{ width: '100%', marginTop: 4 }}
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
