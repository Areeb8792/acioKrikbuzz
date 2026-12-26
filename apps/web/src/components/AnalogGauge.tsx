import { useId, useState } from 'react';

interface AnalogGaugeProps {
  label: string;
  valueText: string;
  subText?: string;
  numericValue: number | null;
  maxScale: number;
  ticks: Array<{ value: number; label: string }>;
  formulaTitle: string;
  formulaBody: string;
  overflowed?: boolean;
}

export function AnalogGauge({
  label,
  valueText,
  subText,
  numericValue,
  maxScale,
  ticks,
  formulaTitle,
  formulaBody,
  overflowed = false,
}: AnalogGaugeProps) {
  const [open, setOpen] = useState(false);
  const popoverId = useId();

  // Sweep from -112 deg (min) to +112 deg (max) around upper hub (cy=88)
  const clamped =
    numericValue === null ? 0 : Math.max(0, Math.min(maxScale, numericValue));
  const ratio = maxScale > 0 ? clamped / maxScale : 0;
  const angleDeg = -112 + ratio * 224;

  return (
    <div
      className="gauge-shell"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        className="gauge-button"
        aria-expanded={open}
        aria-controls={popoverId}
        aria-label={`${label}: ${valueText}${subText ? ` (${subText})` : ''}. Activate to inspect calculation.`}
        onClick={() => setOpen((v) => !v)}
        onBlur={() => setOpen(false)}
      >
        <svg viewBox="0 0 200 200" className="gauge-svg" aria-hidden="true">
          <defs>
            <linearGradient id={`rim-${popoverId}`} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#F2CE88" stopOpacity="0.9" />
              <stop offset="45%" stopColor="#7C633A" />
              <stop offset="100%" stopColor="#262930" />
            </linearGradient>
            <radialGradient id={`face-${popoverId}`} cx="42%" cy="35%" r="68%">
              <stop offset="0%" stopColor="#202329" />
              <stop offset="100%" stopColor="#0C0E12" />
            </radialGradient>
          </defs>

          {/* Outer machined brass bezel */}
          <circle cx="100" cy="100" r="95" fill={`url(#rim-${popoverId})`} />
          <circle cx="100" cy="100" r="88" fill="#131519" />
          <circle cx="100" cy="100" r="84" fill={`url(#face-${popoverId})`} stroke="#4C3F2B" strokeWidth="1.2" />

          {/* Calibrated tick marks across upper 224 deg */}
          {Array.from({ length: 25 }).map((_, idx) => {
            const deg = -112 + (idx / 24) * 224;
            const rad = ((deg - 90) * Math.PI) / 180;
            const isMajor = idx % 4 === 0;
            const r1 = isMajor ? 66 : 71;
            const r2 = 79;
            return (
              <line
                key={idx}
                x1={100 + r1 * Math.cos(rad)}
                y1={88 + r1 * Math.sin(rad)}
                x2={100 + r2 * Math.cos(rad)}
                y2={88 + r2 * Math.sin(rad)}
                stroke={isMajor ? '#C49A52' : '#5E5B55'}
                strokeWidth={isMajor ? 2 : 1}
                strokeLinecap="round"
              />
            );
          })}

          {/* Scale numerals */}
          {ticks.map((t) => {
            const deg = -112 + (Math.min(maxScale, t.value) / maxScale) * 224;
            const rad = ((deg - 90) * Math.PI) / 180;
            const rText = 54;
            return (
              <text
                key={t.label}
                x={100 + rText * Math.cos(rad)}
                y={88 + rText * Math.sin(rad) + 3.5}
                textAnchor="middle"
                fill="#C0B9AE"
                fontSize="9.5"
                fontFamily="JetBrains Mono, monospace"
                fontWeight="600"
              >
                {t.label}
              </text>
            );
          })}

          {/* Overflow arc marker if > maxScale */}
          {overflowed && (
            <path
              d="M 155 130 A 74 74 0 0 1 166 112"
              fill="none"
              stroke="#D65752"
              strokeWidth="4"
              strokeLinecap="round"
            />
          )}

          {/* Brass needle pivoted at (100, 88) */}
          <g
            className="gauge-needle"
            style={{ transformOrigin: '100px 88px', transform: `rotate(${angleDeg}deg)` }}
          >
            <polygon points="97.5,92 102.5,92 100.7,26 99.3,26" fill="#F2CE88" />
            <polygon points="97.5,92 102.5,92 101.4,102 98.6,102" fill="#8B6930" />
          </g>

          {/* Cricket-ball seam hub pin */}
          <circle cx="100" cy="88" r="9" fill="#2A2218" stroke="#C49A52" strokeWidth="1.8" />
          <path
            d="M 94.5 83.5 C 98 87 98 89 94.5 92.5 M 105.5 83.5 C 102 87 102 89 105.5 92.5"
            stroke="#F2CE88"
            strokeWidth="1.1"
            fill="none"
            strokeLinecap="round"
          />
        </svg>

        <div className="gauge-readout">
          <div className="gauge-label">{label}</div>
          <div className="gauge-value tabular">
            {valueText}
            {overflowed ? '+' : ''}
          </div>
          {subText && <div className="gauge-sub tabular">{subText}</div>}
        </div>
      </button>

      {open && (
        <div id={popoverId} role="tooltip" className="gauge-popover">
          <div style={{ fontWeight: 700, color: 'var(--brass-edge)', marginBottom: 4 }}>
            {formulaTitle}
          </div>
          <div style={{ color: 'var(--secondary)' }}>{formulaBody}</div>
        </div>
      )}
    </div>
  );
}
