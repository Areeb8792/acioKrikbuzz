import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error.message || 'Unexpected rendering error' };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary]', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="app-shell">
          <div className="panel" role="alert">
            <h1 className="panel-title">Instrument Recovery</h1>
            <p style={{ color: 'var(--secondary)' }}>{this.state.message}</p>
            <button
              type="button"
              className="btn-tactile btn-brass"
              onClick={() => window.location.reload()}
            >
              Reload Match Instrument
            </button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}
