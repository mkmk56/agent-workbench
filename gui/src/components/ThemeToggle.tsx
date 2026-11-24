import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useReducedMotion } from '../lib/useReducedMotion';

/**
 * Pixel-dissolve theme switch (appended item C, 2026-11-25).
 *
 * The reference was a short clip the user liked: a capsule track with a
 * rounded-square thumb holding a pixel moon (dark) or a pixel sun (light). On
 * toggle the old icon breaks into its pixels, the pixels scatter outwards and
 * fade with a stagger, the theme flips while the thumb is moving, and the new
 * icon's pixels fly back together. No material is copied: both icons are
 * 7x7 pixel maps below, drawn from scratch.
 *
 * Motion contract (review-animations red lines + the delight exception this
 * item was granted):
 *  - only `transform` and `opacity` animate; the glow is two static shadows
 *    cross-faded by opacity, never an animated `box-shadow`;
 *  - total ~720-800ms, which is the sanctioned delight exception for an
 *    infrequent action; reduced motion switches instantly with no dissolve;
 *  - every step is a CSS transition, so a second click interrupts and reverses
 *    from wherever the pixels currently are.
 */

type ThemeMode = 'light' | 'dark';

/** Crescent moon (opens to the upper right), sampled from two discs. */
const MOON = [
  '  ##   ',
  ' ###   ',
  '##     ',
  '##     ',
  '###    ',
  ' ####  ',
  '  ##   ',
];

/** Sun: disc plus eight ray dots. */
const SUN = [
  '   #   ',
  ' #   # ',
  '  ###  ',
  '# ### #',
  '  ###  ',
  ' #   # ',
  '   #   ',
];

/** Old icon scatters and fades (last pixel finishes at ~300ms). */
const OUT_MS = 300;

type Phase = 'idle' | 'out' | 'enter';

type Pixel = {
  key: string;
  style: CSSProperties;
};

function pixelsOf(map: readonly string[]): Pixel[] {
  const cells: Pixel[] = [];
  map.forEach((row, y) => {
    [...row].forEach((cell, x) => {
      if (cell !== '#') {
        return;
      }
      const dx = (x - 3) * 4;
      const dy = (y - 3) * 4;
      // Outer pixels leave first, so the shape reads as dissolving outwards.
      const delay = (Math.abs(x - 3) + Math.abs(y - 3)) * 10;
      cells.push({
        key: `${x}:${y}`,
        style: {
          gridColumn: x + 1,
          gridRow: y + 1,
          '--pixel-dx': `${dx}px`,
          '--pixel-dy': `${dy}px`,
          '--pixel-delay': `${delay}ms`,
        } as CSSProperties,
      });
    });
  });
  return cells;
}

const MOON_PIXELS = pixelsOf(MOON);
const SUN_PIXELS = pixelsOf(SUN);

export function ThemeToggle({ mode, onToggle }: { mode: ThemeMode; onToggle: () => void }) {
  const reduced = useReducedMotion();
  const [icon, setIcon] = useState<ThemeMode>(mode);
  const [phase, setPhase] = useState<Phase>('idle');
  const modeRef = useRef<ThemeMode>(mode);
  const timers = useRef<number[]>([]);

  modeRef.current = mode;

  const clearTimers = () => {
    for (const timer of timers.current) {
      window.clearTimeout(timer);
    }
    timers.current = [];
  };

  useEffect(() => clearTimers, []);

  // A theme change from anywhere else (settings, system) must not leave the
  // icon on the old shape.
  useEffect(() => {
    if (phase === 'idle') {
      setIcon(mode);
    }
  }, [mode, phase]);

  const handleClick = () => {
    if (reduced) {
      setIcon(modeRef.current === 'light' ? 'dark' : 'light');
      onToggle();
      return;
    }
    clearTimers();
    // Reverse from the current visuals if a switch is already running.
    setPhase('out');
    timers.current.push(
      window.setTimeout(() => {
        const next = modeRef.current === 'light' ? 'dark' : 'light';
        setIcon(next);
        // Scattered start without a transition, then rest on the next frame.
        setPhase('enter');
        // The theme flips while the old pixels are gone, so the background
        // change is covered by the dissolve instead of cutting.
        onToggle();
        timers.current.push(
          window.setTimeout(() => {
            requestAnimationFrame(() => setPhase('idle'));
          }, 16),
        );
      }, OUT_MS),
    );
  };

  const pixels = icon === 'light' ? SUN_PIXELS : MOON_PIXELS;

  return (
    <button
      type="button"
      className="theme-toggle"
      data-phase={phase}
      data-mode={mode}
      role="switch"
      aria-checked={mode === 'dark'}
      // A switch keeps one stable name; the state is carried by aria-checked,
      // not by swapping the label between "turn on" and "turn off" verbs.
      aria-label="深色模式"
      title="切换主题"
      onClick={handleClick}
    >
      <span className="theme-toggle__track" aria-hidden="true">
        <span className="theme-toggle__thumb">
          <span className="theme-toggle__glow theme-toggle__glow--cool" />
          <span className="theme-toggle__glow theme-toggle__glow--warm" />
          <span className="theme-toggle__pixels" data-icon={icon}>
            {pixels.map((pixel) => (
              <span key={pixel.key} className="theme-toggle__pixel" style={pixel.style} />
            ))}
          </span>
        </span>
      </span>
    </button>
  );
}