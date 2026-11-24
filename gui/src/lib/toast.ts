/**
 * Toast queue (GUI motion pass, 2026-11-25).
 *
 * One tiny external store instead of a context provider: any module can call
 * `pushToast(...)` (a file download, an archive action) without threading a
 * callback through the tree, and `<ToastStack />` re-renders from
 * `useSyncExternalStore`.
 *
 * Bencho parameters from DESIGN_PLAN §2/§3: at most 3 visible toasts, 220ms
 * dismissal along +X with cubic-bezier(0.4, 0, 1, 1). The entrance spring
 * (stiffness 380 / damping 34 / mass 1) lives in ToastStack.tsx because it is
 * animated frame by frame, not by CSS.
 *
 * No timers are started before a toast exists; `resetToasts` exists only so a
 * test can start from a clean queue.
 */

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export type ToastItem = {
  id: number;
  tone: ToastTone;
  title: string;
  text?: string;
  /** Set while the 220ms exit animation runs; the card is no longer clickable. */
  leaving: boolean;
};

export type ToastInput = {
  title: string;
  text?: string;
  tone?: ToastTone;
  /** Auto-dismiss after this many ms; 0 keeps the toast until dismissed. */
  durationMs?: number;
};

/** Bencho SHOWN=3: a fourth toast evicts the oldest one. */
export const TOAST_MAX_VISIBLE = 3;
/** Exit animation length; the store removes the item after this. */
export const TOAST_EXIT_MS = 220;
const DEFAULT_DURATION_MS = 4_000;

let items: ToastItem[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getToasts(): ToastItem[] {
  return items;
}

export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function clearTimer(id: number): void {
  const timer = timers.get(id);
  if (timer != null) {
    clearTimeout(timer);
    timers.delete(id);
  }
}

/** Start the 220ms exit; the row stays mounted until the animation ends. */
export function dismissToast(id: number): void {
  const current = items.find((item) => item.id === id);
  if (current == null || current.leaving) {
    return;
  }
  clearTimer(id);
  items = items.map((item) => (item.id === id ? { ...item, leaving: true } : item));
  emit();
  const timer = setTimeout(() => {
    timers.delete(id);
    items = items.filter((item) => item.id !== id);
    emit();
  }, TOAST_EXIT_MS);
  timers.set(id, timer);
}

/** Queue a toast. Returns its id so a caller can dismiss it early. */
export function pushToast(input: ToastInput): number {
  const id = nextId++;
  const item: ToastItem = {
    id,
    tone: input.tone ?? 'info',
    title: input.title,
    text: input.text,
    leaving: false,
  };

  const visible = items.filter((entry) => !entry.leaving);
  items = [...items, item];
  const overflow = visible.length + 1 - TOAST_MAX_VISIBLE;
  if (overflow > 0) {
    for (const evicted of visible.slice(0, overflow)) {
      dismissToast(evicted.id);
    }
  }
  emit();

  const duration = input.durationMs ?? DEFAULT_DURATION_MS;
  if (duration > 0) {
    timers.set(
      id,
      setTimeout(() => dismissToast(id), duration),
    );
  }
  return id;
}

/** Test hook: drop every toast and timer without animating. */
export function resetToasts(): void {
  for (const id of [...timers.keys()]) {
    clearTimer(id);
  }
  items = [];
  emit();
}