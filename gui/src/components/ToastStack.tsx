import { AlertTriangle, CircleCheck, CircleX, Info, X } from '../ui/icons';
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { dismissToast, getToasts, subscribeToasts, type ToastTone } from '../lib/toast';

/**
 * The one authored motion moment of the visual upgrade (DESIGN_PLAN §2/§3,
 * Bencho): a spring-in toast stack, at most three cards, 220ms exit.
 *
 * Entrance is a real damped spring (stiffness 380, damping 34, mass 1)
 * integrated per frame instead of a CSS curve, so a second toast arriving
 * mid-flight does not restart a canned animation. Only `transform` moves;
 * opacity rides a short CSS animation. The exit is the Bencho dismissal:
 * 220ms, cubic-bezier(0.4, 0, 1, 1), +60px on X, then the store drops the row.
 *
 * `prefers-reduced-motion` keeps the opacity cross-fade, drops every
 * translate/scale and turns the overlapped stack into a plain 10px-gap column.
 * Nothing here animates layout properties.
 */

const TONES: Record<ToastTone, ReactNode> = {
  info: <Info size={14} aria-hidden="true" />,
  success: <CircleCheck size={14} aria-hidden="true" />,
  warning: <AlertTriangle size={14} aria-hidden="true" />,
  error: <CircleX size={14} aria-hidden="true" />,
};

/** Spring constants (Bencho / DESIGN_PLAN §2-§3). */
const STIFFNESS = 380;
const DAMPING = 34;
const MASS = 1;
/** Entrance displacement: 12px below the resting position. */
const ENTRANCE_OFFSET = 12;
/** Visually-at-rest thresholds (a quarter pixel / 2px per second). */
const SETTLED_POSITION = 0.25;
const SETTLED_VELOCITY = 2;
/**
 * Hard stop. The red line is sub-300ms, and a spring's mathematical tail is
 * longer than its visible one: past this point the sub-pixel remainder is
 * dropped so no inline transform is written any more.
 */
const MAX_ENTRANCE_MS = 250;

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  );
  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (query == null) {
      return;
    }
    const onChange = () => setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

/**
 * Animate one card from +12px to 0 with the spring above. Runs once per mount
 * (a toast is never re-entered), and stops immediately if the card starts
 * leaving so the CSS exit transform is not fought by an inline one.
 */
function useSpringEntrance(leaving: boolean, reduced: boolean) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (element == null) {
      return;
    }
    if (reduced || leaving) {
      element.style.transform = '';
      return;
    }
    let frame = 0;
    let position = ENTRANCE_OFFSET;
    let velocity = 0;
    let last = performance.now();
    const started = last;
    const step = (now: number) => {
      // Clamp dt so a backgrounded window does not explode the integration.
      const dt = Math.min((now - last) / 1000, 0.032);
      last = now;
      const acceleration = (-STIFFNESS * position - DAMPING * velocity) / MASS;
      velocity += acceleration * dt;
      position += velocity * dt;
      if (
        now - started >= MAX_ENTRANCE_MS ||
        (Math.abs(position) < SETTLED_POSITION && Math.abs(velocity) < SETTLED_VELOCITY)
      ) {
        element.style.transform = '';
        return;
      }
      element.style.transform = `translateY(${position.toFixed(2)}px)`;
      frame = requestAnimationFrame(step);
    };
    element.style.transform = `translateY(${ENTRANCE_OFFSET}px)`;
    frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
      element.style.transform = '';
    };
  }, [leaving, reduced]);
  return ref;
}

function ToastCard({
  id,
  tone,
  title,
  text,
  leaving,
  index,
  reduced,
}: {
  id: number;
  tone: ToastTone;
  title: string;
  text?: string;
  leaving: boolean;
  index: number;
  reduced: boolean;
}) {
  const ref = useSpringEntrance(leaving, reduced);
  return (
    <div
      className={`toast${leaving ? ' toast--leaving' : ''}`}
      style={{ '--toast-index': index } as CSSProperties}
    >
      <div
        className={`toast__card toast__card--${tone}`}
        ref={ref}
        role="status"
        aria-live="polite"
      >
        <span className="toast__icon" aria-hidden="true">
          {TONES[tone]}
        </span>
        <div className="toast__body">
          <p className="toast__title">{title}</p>
          {text != null && text.length > 0 && <p className="toast__text">{text}</p>}
        </div>
        <button
          type="button"
          className="toast__close"
          aria-label="关闭通知"
          onClick={() => dismissToast(id)}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/** Mounted once in AppFrame; renders whatever `lib/toast.ts` currently holds. */
export function ToastStack() {
  const toasts = useSyncExternalStore(subscribeToasts, getToasts);
  const reduced = useReducedMotion();

  if (toasts.length === 0) {
    return null;
  }
  // Newest card sits nearest the corner (index 0); older cards peek behind it.
  const ordered = [...toasts].reverse();

  return (
    <div className="toast-stack" role="region" aria-label="通知">
      {ordered.map((toast, index) => (
        <ToastCard
          key={toast.id}
          id={toast.id}
          tone={toast.tone}
          title={toast.title}
          text={toast.text}
          leaving={toast.leaving}
          index={index}
          reduced={reduced}
        />
      ))}
    </div>
  );
}