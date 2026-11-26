import { useState } from 'react';
import { clampProgress, progressPercent } from '../lib/progress';

/**
 * Loading mode B — smooth progress bar (2026-11-26).
 *
 * Used wherever an operation reports real progress (file uploads today).
 * Contract from the design brief:
 *  - follows real progress, 600ms `cubic-bezier(0.33, 1, 0.68, 1)`;
 *  - forward-only: a smaller value is ignored, so the fill never retreats;
 *  - no jump: the movement is the CSS transition on `transform` (GPU), never
 *    an animated width.
 * `prefers-reduced-motion` drops the transition and the fill snaps forward.
 */
export function ProgressBar({
  value,
  label,
}: {
  /** 0..1. Values outside the range are clamped. */
  value: number;
  /** Accessible name, e.g. the file being uploaded. */
  label?: string;
}) {
  // The bar only ever moves forward, so the highest value reported so far is
  // the one we render. Derived during render (React's documented "adjust state
  // when props change" pattern) rather than in a ref: a render that never
  // commits must not be able to advance the bar.
  const [tracked, setTracked] = useState(0);
  const next = clampProgress(tracked, value);
  if (next !== tracked) setTracked(next);
  const percent = progressPercent(next);
  return (
    <span
      className="progress"
      role="progressbar"
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
    >
      <span className="progress__fill" style={{ transform: `scaleX(${next})` }} />
    </span>
  );
}