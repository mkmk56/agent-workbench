/**
 * D2: the engine reports the Muse connector as `{status:"online", online:true,
 * state:null}`. Before this fix that status fell through to `unknown`, which
 * the presence component treats as offline. `online` is a live, available
 * agent, so it must normalize to `idle` (and therefore render online).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENT_STATE_LABELS,
  normalizeAgentState,
  normalizeChatStatus,
} from '../src/lib/chat.ts';

test('a live "online" status is idle, never unknown', () => {
  assert.equal(normalizeAgentState('online'), 'idle');
  assert.equal(normalizeAgentState('ONLINE'), 'idle');
  assert.equal(normalizeAgentState('  online  '), 'idle');
});

test('normalizeChatStatus keeps Muse online for chat_status payloads', () => {
  const status = normalizeChatStatus({
    chat_id: 'chat-1',
    needs_muse: false,
    agents: {
      muse: { status: 'online', online: true, state: null },
      claude: { status: 'working', online: true, state: null },
      dsh: { status: 'offline', online: false, state: null },
    },
    participants: [],
  });
  assert.ok(status);
  assert.equal(status.muse.state, 'idle');
  assert.equal(status.muse.label, AGENT_STATE_LABELS.idle);
  assert.equal(status.claude.state, 'working');
  assert.equal(status.dsh.state, 'unknown');
});

test('normalizeAgentState still fails closed for genuinely unknown values', () => {
  assert.equal(normalizeAgentState('gremlin'), 'unknown');
  assert.equal(normalizeAgentState(null), 'idle');
  assert.equal(normalizeAgentState(''), 'idle');
});