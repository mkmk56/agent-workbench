/**
 * Spec checks for the CANCELLING status surface (Q-C kill-confirmation window).
 *
 * The engine persists `state = CANCELLING` between "cancel accepted" and "kill
 * confirmed" (src/state.js ORCH_STATE.CANCELLING). Before this card the GUI
 * `EngineState` union had no such member, so `ENGINE_STATE_LABELS[state]` was
 * `undefined` and the task list / detail header / inspector printed a blank
 * status for the whole window.
 *
 * Run with: npm run test:chat   (node --test, no new dependencies)
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ENGINE_STATE_LABELS,
  STATUS_LABELS,
  isCancellingEngineState,
  isTerminalEngineState,
  toTaskStatus,
} from '../src/lib/labels.ts';
import type { EngineState } from '../src/types.ts';

/** Keep this list in sync with `EngineState` in src/types.ts. */
const ENGINE_STATES: EngineState[] = [
  'PENDING',
  'STARTING',
  'WORKING',
  'WAITING',
  'BLOCKED',
  'STALE',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'CANCELLING',
];

test('every engine state has a non-empty label (no blank status cell)', () => {
  for (const state of ENGINE_STATES) {
    const label = ENGINE_STATE_LABELS[state];
    assert.equal(typeof label, 'string', state);
    assert.ok(label.trim().length > 0, state);
    assert.match(label, new RegExp(state), state);
  }
});

test('CANCELLING is its own label, distinct from CANCELLED', () => {
  assert.match(ENGINE_STATE_LABELS.CANCELLING, /取消中/);
  assert.notEqual(ENGINE_STATE_LABELS.CANCELLING, ENGINE_STATE_LABELS.CANCELLED);
  assert.equal(STATUS_LABELS.cancelling, '取消中');
  assert.notEqual(STATUS_LABELS.cancelling, STATUS_LABELS.cancelled);
});

test('CANCELLING is its own task status and is not terminal', () => {
  assert.equal(toTaskStatus('CANCELLING'), 'cancelling');
  assert.equal(toTaskStatus('CANCELLED'), 'cancelled');
  assert.equal(isTerminalEngineState('CANCELLING'), false);
  assert.equal(isTerminalEngineState('CANCELLED'), true);
  assert.equal(isCancellingEngineState('CANCELLING'), true);
  assert.equal(isCancellingEngineState('CANCELLED'), false);
});

test('the pre-existing engine states keep their mapping', () => {
  assert.equal(toTaskStatus('PENDING'), 'queued');
  assert.equal(toTaskStatus('STARTING'), 'running');
  assert.equal(toTaskStatus('WORKING'), 'running');
  assert.equal(toTaskStatus('WAITING'), 'running');
  assert.equal(toTaskStatus('BLOCKED'), 'failed');
  assert.equal(toTaskStatus('STALE'), 'failed');
  assert.equal(toTaskStatus('COMPLETED'), 'success');
  assert.equal(toTaskStatus('FAILED'), 'failed');
});