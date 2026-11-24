/**
 * Spec checks for the toast queue (motion pass, 2026-11-25).
 *
 * Run with: npm run test:chat   (node --test, no new dependencies)
 *
 * These pin the queue rules the design asked for: at most three visible
 * toasts, a fourth evicts the oldest, dismissal walks through a 220ms exit
 * before the row disappears, and the auto-dismiss timer is per toast. The
 * spring itself is a rendering concern (ToastStack.tsx) and is not asserted
 * here — only the state machine the renderer reads.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TOAST_EXIT_MS,
  TOAST_MAX_VISIBLE,
  dismissToast,
  getToasts,
  pushToast,
  resetToasts,
  subscribeToasts,
} from '../src/lib/toast.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('the stack shows at most three toasts', () => {
  resetToasts();
  assert.equal(TOAST_MAX_VISIBLE, 3);
  pushToast({ title: '一' });
  pushToast({ title: '二' });
  pushToast({ title: '三' });
  assert.equal(getToasts().length, 3);
  assert.deepEqual(
    getToasts().map((toast) => toast.title),
    ['一', '二', '三'],
  );
});

test('a fourth toast evicts the oldest one through the exit animation', async () => {
  resetToasts();
  const first = pushToast({ title: '一' });
  pushToast({ title: '二' });
  pushToast({ title: '三' });
  pushToast({ title: '四' });

  const leaving = getToasts().find((toast) => toast.id === first);
  assert.equal(leaving?.leaving, true, 'the oldest toast starts leaving immediately');
  // The row stays mounted while the 220ms exit runs, so the animation is seen.
  await sleep(TOAST_EXIT_MS + 80);
  assert.equal(
    getToasts().some((toast) => toast.id === first),
    false,
    'the evicted toast is dropped after the exit',
  );
  assert.equal(getToasts().filter((toast) => !toast.leaving).length, 3);
});

test('dismissToast marks the row leaving, then removes it', async () => {
  resetToasts();
  const id = pushToast({ title: '复制成功' });
  dismissToast(id);
  assert.equal(getToasts()[0]?.leaving, true);
  await sleep(TOAST_EXIT_MS + 80);
  assert.equal(getToasts().length, 0);
});

test('dismissing twice is a no-op (no double timer, no negative list)', async () => {
  resetToasts();
  const id = pushToast({ title: '一次' });
  dismissToast(id);
  dismissToast(id);
  await sleep(TOAST_EXIT_MS + 80);
  assert.equal(getToasts().length, 0);
});

test('the auto-dismiss timer is per toast and duration 0 keeps it', async () => {
  resetToasts();
  pushToast({ title: '短暂', durationMs: 40 });
  pushToast({ title: '常驻', durationMs: 0 });
  await sleep(TOAST_EXIT_MS + 120);
  assert.deepEqual(
    getToasts().map((toast) => toast.title),
    ['常驻'],
    'only the timed toast left',
  );
});

test('subscribers are notified on push and on dismissal', () => {
  resetToasts();
  let calls = 0;
  const unsubscribe = subscribeToasts(() => {
    calls += 1;
  });
  const id = pushToast({ title: '通知' });
  const afterPush = calls;
  dismissToast(id);
  const afterDismiss = calls;
  unsubscribe();
  pushToast({ title: '不再通知' });
  assert.ok(afterPush >= 1, 'push notified the subscriber');
  assert.ok(afterDismiss > afterPush, 'dismissal notified the subscriber');
  assert.equal(calls, afterDismiss, 'an unsubscribed listener is not called');
});