import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONVERSATION_MODE_OPTIONS,
  buildDynamicMemberSlots,
  canInterruptRound,
  modeOptionById,
  relayBadgeText,
} from '../src/lib/peer-conversation.ts';

test('P.5 conversation mode options expose parallel, discussion, exchange and chat', () => {
  assert.deepEqual(
    CONVERSATION_MODE_OPTIONS.map((m) => m.id),
    ['parallel', 'discussion', 'exchange', 'chat'],
  );
  assert.equal(modeOptionById('discussion').label, '依次讨论');
  assert.equal(modeOptionById('unknown').id, 'parallel');
});

test('P.5 buildDynamicMemberSlots renders all peer members dynamically without fixed museSlot', () => {
  const slots = buildDynamicMemberSlots(
    { muse: 'idle', claude: 'working', dsh: 'idle', agy: 'working' },
    [],
  );
  assert.equal(slots.length, 4);
  const agy = slots.find((s) => s.id === 'agy');
  assert.ok(agy);
  assert.equal(agy.displayName, 'Antigravity');
  assert.equal(agy.status, 'working');
  assert.equal(agy.isBuiltin, true);
});

test('P.5 interrupt control and human-relay badge reflect real round/message state', () => {
  assert.equal(
    canInterruptRound({
      round_id: 'r1',
      mode: 'exchange',
      status: 'running',
      turns_completed: 1,
      max_turns: 6,
      participants: ['claude', 'agy'],
    }),
    true,
  );
  assert.equal(
    canInterruptRound({
      round_id: 'r1',
      mode: 'exchange',
      status: 'completed',
      turns_completed: 2,
      max_turns: 6,
      participants: ['claude', 'agy'],
    }),
    false,
  );
  assert.equal(relayBadgeText({ from: 'muse', relay_for: 'human' }), '经 Muse 代人类转达');
  assert.equal(relayBadgeText({ from: 'muse', relay_for: null }), null);
});
