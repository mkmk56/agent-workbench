/**
 * Spec checks for the smooth progress bar (loading mode B, 2026-11-26).
 *
 * The bar is only allowed to move forward: an upload can re-report a smaller
 * number after a retry, and a bar that jumps back reads as a broken upload.
 * Run with: npm run test:chat   (node --test, no new dependencies)
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampProgress, progressPercent } from '../src/lib/progress.ts';

test('progress is clamped into 0..1', () => {
  assert.equal(clampProgress(0, 0.42), 0.42);
  assert.equal(clampProgress(0, 1.7), 1);
  assert.equal(clampProgress(0, -0.3), 0);
});

test('progress never moves backwards', () => {
  assert.equal(clampProgress(0.62, 0.4), 0.62);
  assert.equal(clampProgress(1, 0), 1);
});

test('a non-finite reading is ignored instead of resetting the bar', () => {
  assert.equal(clampProgress(0.5, Number.NaN), 0.5);
  assert.equal(clampProgress(0.5, Number.POSITIVE_INFINITY), 0.5);
});

test('percent is the rounded, clamped value', () => {
  assert.equal(progressPercent(0.456), 46);
  assert.equal(progressPercent(1.2), 100);
  assert.equal(progressPercent(-1), 0);
});