/**
 * Progress normalisation for the smooth progress bar (loading mode B,
 * 2026-11-26).
 *
 * Two rules come from the design brief: the bar follows real progress and it
 * never moves backwards nor jumps. "Never jumps" is handled by the 600ms CSS
 * easing on `transform`; "never backwards" has to be remembered, because an
 * upload can legitimately report a smaller number after a retry or a chunked
 * re-read. The caller keeps the previous value and asks for the next one.
 */

/** Clamp to 0..1 and never go below `previous`. Non-finite input is ignored. */
export function clampProgress(previous: number, next: number): number {
  if (!Number.isFinite(next)) {
    return previous;
  }
  const normalized = Math.min(1, Math.max(0, next));
  return Math.max(previous, normalized);
}

/** 0..1 -> integer percent, for the aria value and the label text. */
export function progressPercent(value: number): number {
  return Math.round(clampProgress(0, value) * 100);
}