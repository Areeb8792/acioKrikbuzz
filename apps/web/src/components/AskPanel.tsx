import { useRef, useState, type FormEvent } from 'react';
import type { AskResponse, BallEvent } from '@krikbuzz/contracts';
import { ApiError, askMatchQuestion, fetchBallBySeq } from '../transport/client.js';

interface AskPanelProps {
  matchId: string;
  balls: BallEvent[];
  onInspectBall: (ball: BallEvent) => void;
}

interface SpeechRecLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

const SUGGESTED_QUESTIONS = [
  'Who is the top scorer?',
  'How many runs in the last completed over?',
  'Who has the best bowling figures?',
  'Why did the captain choose this bowler?',
];

export function AskPanel({ matchId, balls, onInspectBall }: AskPanelProps) {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AskResponse | null>(null);
  const recognitionRef = useRef<SpeechRecLike | null>(null);

  const SpeechRecCtor =
    typeof window !== 'undefined'
      ? ((window as unknown as { SpeechRecognition?: new () => SpeechRecLike; webkitSpeechRecognition?: new () => SpeechRecLike })
          .SpeechRecognition ??
        (window as unknown as { webkitSpeechRecognition?: new () => SpeechRecLike })
          .webkitSpeechRecognition)
      : undefined;

  const toggleVoiceAsk = () => {
    if (!SpeechRecCtor) return;
    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      setListening(false);
      return;
    }

    setError(null);
    const rec = new SpeechRecCtor();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      const transcript = e.results[0]?.[0]?.transcript?.trim();
      if (transcript) setQuestion(transcript);
    };
    rec.onerror = (e) => {
      setListening(false);
      if (e.error === 'not-allowed') {
        setError('Microphone permission denied. Type your question below instead.');
      } else {
        setError('Voice capture unavailable; please type your question.');
      }
    };
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  };

  const runAsk = async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) return;
    setQuestion(trimmed);
    setError(null);
    setLoading(true);
    try {
      const res = await askMatchQuestion(matchId, trimmed);
      setResult(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to answer question');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await runAsk(question);
  };

  const openCitation = async (seq: number) => {
    const local = balls.find((b) => b.seq === seq);
    if (local) {
      onInspectBall(local);
      return;
    }
    try {
      const { ball } = await fetchBallBySeq(matchId, seq);
      onInspectBall(ball);
    } catch {
      setError(`Could not load delivery #${seq}`);
    }
  };

  return (
    <section className="panel" aria-label="Ask the match">
      <div className="panel-header">
        <h2 className="panel-title">Ask the Match</h2>
        <span className="cycle-tag">Grounded DB stats only</span>
      </div>

      <div className="filter-group" style={{ marginBottom: 12 }}>
        {SUGGESTED_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            className="filter-chip"
            onClick={() => void runAsk(q)}
            disabled={loading}
          >
            {q}
          </button>
        ))}
      </div>

      <form onSubmit={handleSubmit} style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <label htmlFor="ask-input" className="sr-only">
          Ask a factual question about the match
        </label>
        <input
          id="ask-input"
          className="form-input"
          style={{ flex: 1, minWidth: 0 }}
          placeholder="Ask about top scorer, last over, wickets, extras… (Press /)"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          maxLength={300}
          disabled={loading}
        />
        {SpeechRecCtor ? (
          <button
            type="button"
            className="btn-tactile"
            aria-pressed={listening}
            aria-label={listening ? 'Stop voice dictation' : 'Push to talk voice question'}
            title="Push-to-talk Voice Ask (editable transcript)"
            onClick={toggleVoiceAsk}
          >
            {listening ? 'Stop' : 'Mic'}
          </button>
        ) : (
          <span className="sr-only" data-testid="voice-unsupported">
            Voice input unavailable in this browser; use text question input.
          </span>
        )}
        <button
          type="submit"
          className="btn-tactile btn-brass"
          disabled={loading || question.trim().length === 0}
        >
          {loading ? 'Checking…' : 'Ask'}
        </button>
      </form>

      {error && (
        <div className="banner banner--error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {result && (
        <div
          className="receipt-cell"
          style={{
            borderColor: result.grounded === false ? 'rgba(214, 87, 82, 0.45)' : 'rgba(196, 154, 82, 0.45)',
          }}
          aria-live="polite"
        >
          <p style={{ margin: '0 0 8px', color: 'var(--ivory)', fontSize: '0.95rem' }}>
            {result.answer}
          </p>

          {result.scope && (
            <div className="tabular" style={{ fontSize: '0.75rem', color: 'var(--secondary)' }}>
              Scope: Cycle #{result.scope.cycle} · Innings {result.scope.innings ?? '—'} · as of Seq #{result.scope.asOfSeq}
            </div>
          )}

          {result.citations && result.citations.length > 0 && (
            <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: '0.75rem', color: 'var(--secondary)' }}>
                Verify supporting deliveries:
              </span>
              {result.citations.map((seq) => (
                <button
                  key={seq}
                  type="button"
                  className="filter-chip tabular"
                  onClick={() => void openCitation(seq)}
                >
                  Receipt #{seq}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
