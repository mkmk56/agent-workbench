/**
 * Spec checks for the chat-row entrance selector (motion pass, 2026-11-25).
 *
 * Run with: npm run test:chat   (node --test, no new dependencies)
 *
 * The renderer applies `.chat-msg--enter` for 170ms to the keys this returns.
 * The cases below are the ones that would look wrong in the product: the first
 * paint of a chat, "load earlier" prepends, a chat switch, and a re-render of
 * rows that already played their entrance.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entranceKeys } from '../src/lib/message-entrance.ts';

const rows = (...keys: string[]) => keys.map((key) => ({ key }));

test('the first paint of a chat animates nothing', () => {
  const entering = entranceKeys(rows('a', 'b', 'c'), null, new Set());
  assert.equal(entering.size, 0);
});

test('a message appended to the tail animates exactly once', () => {
  const seen = new Set(['a', 'b', 'c']);
  const entering = entranceKeys(rows('a', 'b', 'c', 'd'), 'c', seen);
  assert.deepEqual([...entering], ['d']);
});

test('two messages arriving together both animate', () => {
  const seen = new Set(['a', 'b']);
  const entering = entranceKeys(rows('a', 'b', 'c', 'd'), 'b', seen);
  assert.deepEqual([...entering].sort(), ['c', 'd']);
});

test('history prepended by "load earlier" never animates', () => {
  const seen = new Set(['a', 'b', 'c']);
  const entering = entranceKeys(rows('x', 'y', 'a', 'b', 'c'), 'c', seen);
  assert.equal(entering.size, 0);
});

test('rows that already played their entrance do not replay on re-render', () => {
  const seen = new Set(['a', 'b', 'c', 'd']);
  const entering = entranceKeys(rows('a', 'b', 'c', 'd'), 'd', seen);
  assert.equal(entering.size, 0);
});

test('a chat switch (anchor gone) animates nothing', () => {
  const entering = entranceKeys(rows('p', 'q'), 'c', new Set(['a', 'b', 'c']));
  assert.equal(entering.size, 0);
});

test('an empty stream is safe', () => {
  assert.equal(entranceKeys([], 'c', new Set(['c'])).size, 0);
});