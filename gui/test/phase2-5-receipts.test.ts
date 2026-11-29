/**
 * Phase 2.5 (Q15=B) — spec checks for the four-state receipt display.
 *
 * Card acceptance: "无接收方确认不显示 delivered；每条消息的回执状态可查、
 * 可区分四态；与 2.3 的队列/held 展示不冲突。"
 *
 * The GUI must never upgrade a transport status to `delivered` on its own: the
 * engine only writes `delivered` after the receiving executor ACKed, and the
 * helpers here keep that rule. `held`/`failed` recipients stay with the 2.3
 * queue surfaces and are not rendered as one of the four happy states.
 *
 * Run with: npm run test:chat   (node --test, no new dependencies)
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ackSourceLabel,
  chatReceiptSummary,
  failedReceipts,
  formatReceiptCounts,
  hasReceiverAck,
  messageReceiptState,
  messageReceipts,
  perRecipientReceipts,
  receiptAgentKey,
  receiptDetail,
  receiptMeta,
  receiptRank,
  receiptStateOf,
  RECEIPT_STATES,
} from '../src/lib/chat-receipts.ts';
import { normalizeChatStatus, normalizeMessage } from '../src/lib/chat.ts';
import type { ChatDelivery, ChatMessage } from '../src/types.ts';

const message = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  message_id: 'msg-1',
  chat_id: 'chat-1',
  seq: 1,
  from: 'muse',
  to: 'claude',
  summary: '派发给两个 agent 的消息',
  files: [],
  mentions: [],
  status: 'queued',
  deliveries: [],
  created_at: '2026-11-29T02:00:00.000Z',
  task_id: null,
  ...overrides,
});

const delivery = (overrides: Partial<ChatDelivery> = {}): ChatDelivery => ({
  agent: 'claude',
  status: 'dispatched',
  mode: 'structured',
  error: null,
  ...overrides,
});

// ---------------------------------------------------------------------------
// Acceptance: `delivered` is never claimed without a receiver acknowledgement.
// ---------------------------------------------------------------------------
test('a bare transport status never upgrades a row to delivered', () => {
  // Pre-2.5 rows carried status='delivered' with no ACK evidence.
  assert.equal(receiptStateOf({ status: 'delivered' }), 'queued');
  assert.equal(receiptStateOf({ status: 'dispatched' }), 'queued');
  assert.equal(receiptStateOf({ status: 'sent' }), 'queued');
});

test('an executor ACK is what makes a delivery delivered', () => {
  assert.equal(hasReceiverAck({ status: 'dispatched' }), false);
  assert.equal(
    receiptStateOf({
      status: 'dispatched',
      acked_at: '2026-11-29T02:01:00.000Z',
      ack_source: 'executor',
    }),
    'delivered',
  );
  // The engine's declared milestone also counts (it only writes it on ACK).
  assert.equal(receiptStateOf({ status: 'dispatched', receipt_state: 'delivered' }), 'delivered');
});

test('the four states advance in order and never regress on their own', () => {
  const base = {
    acked_at: '2026-11-29T02:01:00.000Z',
    read_at: '2026-11-29T02:02:00.000Z',
    replied_at: '2026-11-29T02:03:00.000Z',
  };
  assert.equal(receiptStateOf({ status: 'dispatched' }), 'queued');
  assert.equal(receiptStateOf({ ...base, read_at: null, replied_at: null }), 'delivered');
  assert.equal(receiptStateOf({ ...base, replied_at: null }), 'read');
  assert.equal(receiptStateOf(base), 'replied');
  assert.ok(receiptRank('queued') < receiptRank('delivered'));
  assert.ok(receiptRank('delivered') < receiptRank('read'));
  assert.ok(receiptRank('read') < receiptRank('replied'));
});

test('failure and observer states pass through instead of pretending to be queued', () => {
  assert.equal(receiptStateOf({ status: 'held' }), 'held');
  assert.equal(receiptStateOf({ status: 'failed' }), 'failed');
  assert.equal(receiptStateOf({ status: 'dead_letter' }), 'failed');
  assert.equal(receiptStateOf({ status: 'skipped' }), 'skipped');
  assert.equal(receiptStateOf({ status: 'visible' }), 'visible');
  assert.equal(receiptStateOf({}), null);
});

test('the four labels carry the product wording from the backend docs', () => {
  assert.equal(receiptMeta('queued')?.label, '未确认');
  assert.equal(receiptMeta('delivered')?.label, '已送达');
  assert.equal(receiptMeta('read')?.label, '已读');
  assert.equal(receiptMeta('replied')?.label, '已回复');
  assert.match(receiptMeta('queued')?.hint ?? '', /创建任务|排队/);
  assert.match(receiptMeta('delivered')?.hint ?? '', /ACK/);
  assert.equal(receiptMeta('held'), null);
});

// ---------------------------------------------------------------------------
// Per recipient: two agents must not collapse into one word.
// ---------------------------------------------------------------------------
test('receipts are shown per recipient, one chip each', () => {
  const row = message({
    receipts: [
      {
        agent: 'claude',
        state: 'delivered',
        status: 'dispatched',
        acked_at: '2026-11-29T02:01:00.000Z',
        ack_source: 'executor',
      },
      {
        agent: 'dsh',
        state: 'queued',
        status: 'queued',
      },
    ],
  });
  const chips = messageReceipts(row);
  assert.deepEqual(chips.map((chip) => [chip.agent, chip.state]), [
    ['claude', 'delivered'],
    ['dsh', 'queued'],
  ]);
  // One ACK must not make the whole dispatch look delivered.
  assert.equal(messageReceiptState(row), 'queued');
});

test('a legacy pre-2.5 delivery falls back to queued instead of delivered', () => {
  const row = message({
    status: 'delivered',
    deliveries: [delivery({ status: 'delivered' })],
  });
  const [chip] = messageReceipts(row);
  assert.equal(chip.state, 'queued');
  assert.equal(chip.status, 'delivered');
});

test('the engine receipt view wins over the transport rows', () => {
  const row = message({
    receipts: [{ agent: 'claude', state: 'read', status: 'dispatched', read_at: '2026-11-29T02:02:00.000Z' }],
    deliveries: [delivery({ status: 'queued' })],
  });
  assert.equal(perRecipientReceipts(row)[0].state, 'read');
  assert.equal(perRecipientReceipts(row).length, 1);
});

test('duplicate recipients render once', () => {
  const row = message({
    receipts: [
      { agent: 'claude', state: 'delivered', status: 'dispatched', acked_at: '2026-11-29T02:01:00.000Z' },
      { agent: 'claude', state: 'queued', status: 'queued' },
    ],
  });
  assert.equal(messageReceipts(row).length, 1);
  assert.equal(messageReceipts(row)[0].state, 'delivered');
});

test('held/failed recipients are not rendered as one of the four states', () => {
  const row = message({
    deliveries: [delivery({ status: 'held', error: '上一条任务失败' })],
  });
  assert.deepEqual(messageReceipts(row), []);
  const failures = failedReceipts(row);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].state, 'held');
  // The aggregate still reports the pause so callers cannot read it as queued.
  assert.equal(messageReceiptState(row), 'held');
});

test('a mixed dispatch keeps the paused recipient out of the four-state row', () => {
  const row = message({
    deliveries: [
      delivery({ agent: 'claude', status: 'dispatched', acked_at: '2026-11-29T02:01:00.000Z' }),
      delivery({ agent: 'dsh', status: 'held' }),
    ],
  });
  assert.deepEqual(messageReceipts(row).map((chip) => chip.agent), ['claude']);
  assert.deepEqual(failedReceipts(row).map((chip) => chip.agent), ['dsh']);
});

// ---------------------------------------------------------------------------
// Cross-review P2.5 E-R6: the front-end mirror must order failure states before
// read_at, exactly like `src/receipts.js#deriveReceiptState()` (E-R1). E-1 keeps
// `read_at` on a delivery that is still queued for dispatch; if it is later
// parked (Q12) or fails to launch, the bubble must not claim 已读 next to the
// 2.3 pause banner.
// ---------------------------------------------------------------------------
const READ_AT = '2026-11-29T02:02:00.000Z';

test('E-R6: a read-then-held recipient renders as held, never 已读', () => {
  const row = message({
    receipts: [{ agent: 'claude', state: 'held', status: 'held', read_at: READ_AT }],
  });
  assert.equal(receiptStateOf({ state: 'held', status: 'held', read_at: READ_AT }), 'held');
  // Not one of the four happy states: no 已读 chip.
  assert.deepEqual(messageReceipts(row), []);
  const [failure] = failedReceipts(row);
  assert.equal(failure.state, 'held');
  assert.equal(failure.meta, null);
  assert.equal(failure.read_at, READ_AT);
  // The aggregate reports the pause so no caller can read it as 已读.
  assert.equal(messageReceiptState(row), 'held');
});

test('E-R6: a read-then-failed recipient renders as failed, never 已读', () => {
  const row = message({
    receipts: [{ agent: 'claude', state: 'failed', status: 'failed', read_at: READ_AT }],
  });
  assert.equal(receiptStateOf({ state: 'failed', status: 'failed', read_at: READ_AT }), 'failed');
  assert.deepEqual(messageReceipts(row), []);
  const [failure] = failedReceipts(row);
  assert.equal(failure.state, 'failed');
  assert.equal(failure.meta, null);
  assert.equal(messageReceiptState(row), 'failed');
});

test('E-R6: transport-only failure words outrank read_at too (deliveries fallback)', () => {
  // `state` is absent; only the transport word (and the residual read_at) says
  // what happened. dead_letter is the engine's permanent failure spelling.
  assert.equal(receiptStateOf({ status: 'held', read_at: READ_AT }), 'held');
  assert.equal(receiptStateOf({ status: 'failed', read_at: READ_AT }), 'failed');
  assert.equal(receiptStateOf({ status: 'dead_letter', read_at: READ_AT }), 'failed');
  assert.equal(receiptStateOf({ status: 'skipped', read_at: READ_AT }), 'skipped');

  const row = message({
    deliveries: [
      delivery({ agent: 'claude', status: 'held', receipt_state: 'held', read_at: READ_AT }),
      delivery({ agent: 'dsh', status: 'failed', receipt_state: 'failed', read_at: READ_AT }),
    ],
  });
  assert.deepEqual(messageReceipts(row), []);
  assert.deepEqual(failedReceipts(row).map((r) => [r.agent, r.state]), [
    ['claude', 'held'],
    ['dsh', 'failed'],
  ]);
});

test('E-R6: a retry row keeps 已读 — retry is not a failure terminal state', () => {
  assert.equal(receiptStateOf({ status: 'retry', read_at: READ_AT }), 'read');
  assert.equal(receiptStateOf({ state: 'read', status: 'retry', read_at: READ_AT }), 'read');
  const row = message({
    receipts: [{ agent: 'claude', state: 'read', status: 'retry', read_at: READ_AT }],
  });
  assert.deepEqual(messageReceipts(row).map((r) => r.state), ['read']);
  assert.deepEqual(failedReceipts(row), []);
  assert.equal(messageReceipts(row)[0].meta?.label, '已读');
});

test('E-R6: the four happy states are untouched by the reordering', () => {
  // read / delivered / queued keep their meaning on healthy transports …
  assert.equal(receiptStateOf({ status: 'dispatched' }), 'queued');
  assert.equal(receiptStateOf({ status: 'dispatched', receipt_state: 'delivered' }), 'delivered');
  assert.equal(receiptStateOf({ status: 'dispatched', read_at: READ_AT }), 'read');
  assert.equal(receiptStateOf({ status: 'queued', read_at: READ_AT, replied_at: READ_AT }), 'replied');
  // … and a reply still wins over a later failure (backend parity: a reply is
  // proof the agent saw and answered the message).
  assert.equal(receiptStateOf({ status: 'failed', replied_at: READ_AT }), 'replied');
});

test('legacy backfill is flagged so the UI can label it', () => {
  const row = message({
    deliveries: [
      delivery({
        status: 'delivered',
        receipt_state: 'delivered',
        acked_at: '2026-11-28T00:00:00.000Z',
        ack_source: 'legacy-unverified',
      }),
    ],
  });
  const [chip] = messageReceipts(row);
  assert.equal(chip.state, 'delivered');
  assert.equal(chip.legacy_unverified, true);
  assert.deepEqual(receiptDetail(chip), {
    acked_at: '2026-11-28T00:00:00.000Z',
    ack_source: 'legacy-unverified',
    read_at: null,
    replied_at: null,
    legacy_unverified: true,
  });
});

test('a message with no actionable receipt yields no chips and no aggregate', () => {
  const row = message({ deliveries: [delivery({ status: 'visible' })], receipt_state: 'stored' });
  assert.deepEqual(messageReceipts(row), []);
  assert.equal(messageReceiptState(row), null);
});

// ---------------------------------------------------------------------------
// Parsing: the engine payload is copied verbatim, never inferred.
// ---------------------------------------------------------------------------
test('list_chat_messages rows keep receipt_state, receipts[] and ack fields', () => {
  const row = normalizeMessage({
    message_id: 'msg-9',
    chat_id: 'chat-1',
    seq: 9,
    from: 'muse',
    to: 'claude',
    summary: '强回执行',
    status: 'queued',
    created_at: '2026-11-29T02:00:00.000Z',
    receipt_state: 'delivered',
    receipts: [
      {
        agent: 'claude',
        state: 'delivered',
        status: 'dispatched',
        mode: 'structured',
        acked_at: '2026-11-29T02:01:00.000Z',
        ack_source: 'executor',
        read_at: null,
        replied_at: null,
      },
    ],
    deliveries: [
      {
        agent: 'claude',
        status: 'dispatched',
        mode: 'structured',
        receipt_state: 'delivered',
        acked_at: '2026-11-29T02:01:00.000Z',
        ack_source: 'executor',
        read_at: null,
        replied_at: null,
        task_id: 'task-9',
      },
    ],
  });
  assert.ok(row != null);
  assert.equal(row.receipt_state, 'delivered');
  assert.equal(row.receipts?.length, 1);
  assert.equal(row.receipts?.[0].ack_source, 'executor');
  assert.equal(row.deliveries?.[0].receipt_state, 'delivered');
  assert.equal(row.deliveries?.[0].task_id, 'task-9');
  assert.equal(messageReceipts(row)[0].state, 'delivered');
});

test('unknown recipients are dropped, a transport-only row still resolves honestly', () => {
  const row = normalizeMessage({
    message_id: 'msg-10',
    chat_id: 'chat-1',
    summary: '脏数据',
    status: 'queued',
    receipts: [
      { agent: 'nobody', state: 'delivered', status: 'dispatched' },
      // Only the transport word: accepted, but it must not become `delivered`.
      { agent: 'claude', status: 'dispatched' },
      { agent: 'dsh', state: 'read', status: 'dispatched', read_at: '2026-11-29T02:02:00.000Z' },
    ],
  });
  assert.deepEqual(row?.receipts?.map((receipt) => receipt.agent), ['claude', 'dsh']);
  assert.deepEqual(row != null ? messageReceipts(row).map((receipt) => receipt.state) : [], [
    'queued',
    'read',
  ]);
});

// Cross-review P2.5 E-F1: `normalizeReceipt` must not fold the transport
// `status` into `state`. A `receipts[]` row that only carries a bare
// status='delivered' is exactly as unverified as the deliveries[] fallback.
test('a receipts[] row with only a transport status renders 未确认, not 已送达', () => {
  const row = normalizeMessage({
    message_id: 'msg-11',
    chat_id: 'chat-1',
    summary: '只有传输词的回执行',
    status: 'queued',
    receipts: [{ agent: 'claude', status: 'delivered' }],
  });
  assert.ok(row != null);
  // The parsed row keeps the two facts apart and fabricates no engine state.
  assert.equal(row.receipts?.[0].state, null);
  assert.equal(row.receipts?.[0].status, 'delivered');
  const [chip] = messageReceipts(row);
  assert.equal(chip.state, 'queued');
  assert.equal(chip.status, 'delivered');
  assert.equal(chip.meta?.label, '未确认');
  // Same data through the deliveries[] fallback must agree.
  const legacy = message({ status: 'delivered', deliveries: [delivery({ status: 'delivered' })] });
  assert.equal(messageReceipts(legacy)[0].state, 'queued');
});

test('an engine-declared state without a transport status still renders', () => {
  // Dropping the status fallback must not drop the row (E-F1 fix note).
  const row = normalizeMessage({
    message_id: 'msg-12',
    chat_id: 'chat-1',
    summary: '只有引擎声明',
    status: 'queued',
    receipts: [{ agent: 'claude', state: 'read', read_at: '2026-11-29T02:02:00.000Z' }],
  });
  assert.ok(row != null);
  assert.equal(row.receipts?.[0].state, 'read');
  assert.equal(messageReceipts(row)[0].state, 'read');
});

// ---------------------------------------------------------------------------
// chat_status.receipts — the per-agent four-state roll-up.
// ---------------------------------------------------------------------------
test('chat_status receipts are normalized into per-agent counts', () => {
  const status = normalizeChatStatus({
    chat_id: 'chat-1',
    agents: {},
    receipts: {
      claude: { queued: 1, delivered: 2, read: 1, replied: 3 },
      dsh: { queued: 0, held: 2, failed: 1 },
    },
  });
  assert.ok(status != null);
  // Failure words pass through here on purpose; the summary renderer is the
  // place that decides not to draw them as receipts (2.3 owns paused/failed).
  assert.deepEqual(status.receipts, {
    claude: { queued: 1, delivered: 2, read: 1, replied: 3 },
    dsh: { held: 2, failed: 1 },
  });
});

test('the summary hides empty agents and excludes pause/failure counts', () => {
  const summary = chatReceiptSummary({
    claude: { queued: 1, delivered: 2, held: 4 },
    dsh: { queued: 0, read: 0 },
    muse: { replied: 1, failed: 3 },
  });
  assert.deepEqual(summary.agents.map((agent) => agent.agent), ['claude', 'muse']);
  assert.deepEqual(summary.totals, { queued: 1, delivered: 2, read: 0, replied: 1 });
  assert.equal(summary.total, 4);
});

test('formatReceiptCounts prints newest state first and hides zeros', () => {
  assert.equal(
    formatReceiptCounts({ queued: 1, delivered: 3, read: 1, replied: 2 }),
    '已回复 2 · 已读 1 · 已送达 3 · 未确认 1',
  );
  assert.equal(formatReceiptCounts({ queued: 0, delivered: 0, read: 0, replied: 0 }), '');
});

test('member rows map onto the chat_status receipt keys', () => {
  assert.equal(receiptAgentKey('agent_claude'), 'claude');
  assert.equal(receiptAgentKey('dsh'), 'dsh');
  assert.equal(receiptAgentKey('agent_claude', 'claude'), 'claude');
  assert.equal(receiptAgentKey('agent_dsh', 'dsh-agent'), 'dsh-agent');
});

test('every four-state label appears in exactly one place in the chip order', () => {
  assert.deepEqual([...RECEIPT_STATES], ['queued', 'delivered', 'read', 'replied']);
});

test('ACK sources are explained instead of shown as bare engine tokens', () => {
  assert.equal(ackSourceLabel('executor'), '执行器已接手');
  assert.equal(ackSourceLabel('pty'), 'PTY 写入成功');
  assert.equal(ackSourceLabel('legacy-unverified'), '升级前记录（无确认凭据）');
  // Unknown tokens pass through: a new engine state must not vanish.
  assert.equal(ackSourceLabel('some-new-source'), 'some-new-source');
  assert.equal(ackSourceLabel(null), null);
});