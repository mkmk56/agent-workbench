/**
 * Phase 2.3 (Q12 B) — spec checks for the queue surfaces.
 *
 * Card acceptance: "打满后新任务在界面上明确 pending 原因与位置；held 的排队消息
 * 明确显示已暂停、不显示成排队中."
 *
 * Run with: npm run test:chat   (node --test, no new dependencies)
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatWait,
  parseTaskStartError,
  queueReasonLabel,
  queueRemainingMs,
  taskQueueView,
  taskRowQueueHint,
} from '../src/lib/task-queue.ts';
import {
  agentQueueState,
  chatQueueNotice,
  chatQueueSummary,
  deliveryStatusMeta,
  heldDeliveryReason,
  messageDeliveryStatus,
} from '../src/lib/chat-queue-status.ts';
import { normalizeMessage, normalizeParticipant } from '../src/lib/chat.ts';
import { toTaskRow } from '../src/lib/labels.ts';
import type { ChatMessage, ChatParticipant, EngineTaskSummary } from '../src/types.ts';

const NOW = Date.parse('2026-11-29T02:00:00.000Z');

const summary = (overrides: Partial<EngineTaskSummary> = {}): EngineTaskSummary => ({
  task_id: 'task-1',
  session_id: 'session-1',
  agent: 'claude',
  state: 'PENDING',
  created_at: '2026-11-29T01:58:00.000Z',
  updated_at: '2026-11-29T01:58:00.000Z',
  title: 'queued task',
  summary: null,
  ...overrides,
});

const message = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  message_id: 'msg-1',
  chat_id: 'chat-1',
  seq: 1,
  from: 'muse',
  to: 'claude',
  summary: '排队中的派发',
  files: [],
  mentions: [],
  status: 'queued',
  deliveries: [],
  created_at: '2026-11-29T01:00:00.000Z',
  task_id: null,
  ...overrides,
});

const participant = (overrides: Partial<ChatParticipant> = {}): ChatParticipant => ({
  id: 'claude',
  name: 'Claude',
  role: 'agent',
  status: 'working',
  state: 'WORKING',
  task_id: null,
  updated_at: null,
  ...overrides,
});

// ---------------------------------------------------------------------------
// Task queue: position + pending reason are visible in the list and detail.
// ---------------------------------------------------------------------------
test('a PENDING task row carries its queue position and reason', () => {
  const row = toTaskRow(summary({ pending_reason: 'max_parallel', queue_position: 2 }));
  assert.equal(row.status, 'queued');
  assert.equal(row.pendingReason, 'max_parallel');
  assert.equal(row.queuePosition, 2);
  assert.equal(taskRowQueueHint(row), '第 2 位 · 并发已满，等待其他任务结束');

  // A running task has no queue fields; the list must not print a stale line.
  const running = toTaskRow(summary({ state: 'WORKING' }));
  assert.equal(running.pendingReason, null);
  assert.equal(taskRowQueueHint(running), null);

  // Unknown reason tokens stay readable instead of disappearing.
  const odd = toTaskRow(summary({ pending_reason: 'some_new_gate', queue_position: 4 }));
  assert.match(taskRowQueueHint(odd) ?? '', /第 4 位 · some_new_gate/);
});

test('queue reason wording is explicit and falls back to the raw token', () => {
  assert.match(queueReasonLabel('max_parallel'), /并发已满/);
  assert.match(queueReasonLabel('dsh_parallel'), /dsh/);
  assert.match(queueReasonLabel('session_lease'), /会话/);
  assert.match(queueReasonLabel('ready'), /等待执行槽位/);
  assert.equal(queueReasonLabel('mystery_gate'), 'mystery_gate');
  assert.match(queueReasonLabel(null), /未给出原因/);
});

test('the detail view shows position, wait time and the remaining window', () => {
  const view = taskQueueView(
    { position: 3, ahead: 2, pending_reason: 'max_parallel', queued_ms: 65_000, timeout_ms: 600_000 },
    NOW,
  );
  assert.ok(view);
  assert.equal(view.title, '排队第 3 位');
  assert.match(view.detail, /已等待 1 分 5 秒/);
  assert.match(view.detail, /约剩 8 分 55 秒后超时/);
  assert.equal(view.expired, false);
  assert.equal(view.tone, 'warning');

  // No reported position: still honest ("排队中"), never a made-up number.
  const noPosition = taskQueueView(
    { position: null, ahead: null, pending_reason: 'session_lease', queued_ms: 5_000, timeout_ms: 60_000 },
    NOW,
  );
  assert.equal(noPosition?.title, '排队中');
  assert.match(noPosition?.detail ?? '', /同一会话/);

  // No window / no wait data: say so instead of rendering "0 秒".
  assert.equal(formatWait(null), '未知');
  assert.equal(queueRemainingMs({ queued_ms: null, timeout_ms: null }), null);
  assert.equal(queueRemainingMs({ queued_ms: 1_000, timeout_ms: null }), null);
});

test('an expired queue window says it timed out and waits for settlement', () => {
  const view = taskQueueView(
    { position: 1, ahead: 0, pending_reason: 'max_parallel', queued_ms: 700_000, timeout_ms: 600_000 },
    NOW,
  );
  assert.ok(view);
  assert.equal(view.expired, true);
  assert.equal(view.tone, 'error');
  assert.match(view.detail, /约剩 0 秒后超时|已超时/);
  assert.match(view.detail, /已超时，等待引擎结算/);
});

test('formatWait keeps the units it actually knows', () => {
  assert.equal(formatWait(45_000), '45 秒');
  assert.equal(formatWait(130_000), '2 分 10 秒');
  assert.equal(formatWait(3_900_000), '1 小时 5 分');
  assert.equal(formatWait(-1), '未知');
});

test('a full queue becomes an actionable notice, other failures pass through', () => {
  const full = parseTaskStartError(
    'task queue is full (1/1); wait for running tasks to finish or cancel queued tasks',
  );
  assert.equal(full.kind, 'queue_full');
  assert.match(full.title, /队列已满/);
  assert.match(full.detail, /1\/1/);
  assert.match(full.detail, /不会创建任务行/);
  assert.equal(full.queueSize, 1);
  assert.equal(full.queueLimit, 1);

  const other = parseTaskStartError('unknown agent: gpt');
  assert.equal(other.kind, 'other');
  assert.match(other.detail, /unknown agent/);

  const empty = parseTaskStartError('');
  assert.match(empty.detail, /未返回错误详情/);
});

// ---------------------------------------------------------------------------
// Chat deliveries: held means paused, never queued.
// ---------------------------------------------------------------------------
test('a held delivery reads as paused, not as still queued', () => {
  const held = message({
    status: 'queued', // the message-row aggregate can lag behind the delivery
    deliveries: [{
      agent: 'claude',
      status: 'held',
      error: 'previous task task-1 ended FAILED; queued delivery held (Q12 failure stop)',
    }],
  });
  const status = messageDeliveryStatus(held);
  assert.equal(status?.label, '已暂停');
  assert.notEqual(status?.label, '排队中');
  assert.equal(status?.tone, 'warning');
  assert.match(heldDeliveryReason(held) ?? '', /Q12 failure stop/);

  // A genuinely queued message keeps saying so.
  const queued = message({ deliveries: [{ agent: 'claude', status: 'queued' }] });
  assert.equal(messageDeliveryStatus(queued)?.label, '排队中');

  // Delivered and failed keep their own labels.
  assert.equal(
    messageDeliveryStatus(message({ status: 'delivered', deliveries: [{ agent: 'claude', status: 'delivered' }] }))?.label,
    '已投递',
  );
  assert.equal(
    messageDeliveryStatus(message({ status: 'failed', deliveries: [{ agent: 'claude', status: 'failed' }] }))?.label,
    '投递失败',
  );
  // No delivery rows (older engine) still uses the message status.
  assert.equal(messageDeliveryStatus(message({ status: 'answered' }))?.label, '已回复');
  assert.equal(messageDeliveryStatus(message({ status: '' })), null);
});

test('delivery labels cover every state the engine can send', () => {
  assert.equal(deliveryStatusMeta('held')?.label, '已暂停');
  assert.equal(deliveryStatusMeta('queued')?.label, '排队中');
  assert.equal(deliveryStatusMeta('retry')?.label, '重试中');
  assert.equal(deliveryStatusMeta('dead_letter')?.label, '投递失败');
  assert.equal(deliveryStatusMeta('some_new_state')?.label, 'some_new_state');
  assert.equal(deliveryStatusMeta(null), null);
});

test('normalizeMessage keeps per-delivery state from list_chat_messages', () => {
  const raw = {
    message_id: 'msg-9',
    seq: 9,
    from: 'muse',
    to: 'claude',
    status: 'queued',
    deliveries: [{ agent: 'claude', status: 'held', mode: 'structured', error: 'held by Q12' }],
  };
  const parsed = normalizeMessage(raw);
  assert.ok(parsed);
  assert.equal(parsed.deliveries?.length, 1);
  assert.equal(parsed.deliveries?.[0].status, 'held');
  assert.equal(messageDeliveryStatus(parsed)?.label, '已暂停');
});

test('chat_status counts become a warning banner that distinguishes paused from queued', () => {
  const participants = [
    participant({ delivery_status: { queued: 2, held: 1 }, pending_deliveries: 2 }),
    participant({ id: 'dsh', name: 'dsh', delivery_status: { queued: 1 }, pending_deliveries: 1 }),
  ];
  const summaryState = chatQueueSummary(participants);
  assert.equal(summaryState.queued, 3);
  assert.equal(summaryState.held, 1);
  assert.equal(summaryState.agents.length, 2);

  const notice = chatQueueNotice(summaryState);
  assert.ok(notice);
  assert.equal(notice.tone, 'warning');
  assert.match(notice.title, /已暂停/);
  assert.match(notice.detail, /不会自动外发/);
  assert.match(notice.detail, /3 条仍在正常排队/);
  assert.match(notice.detail, /claude 1 条/);

  // Nothing waiting at all: no banner.
  assert.equal(chatQueueNotice(chatQueueSummary([participant()])), null);
  assert.equal(chatQueueSummary([participant()]).agents.length, 0);
});

test('a chat with only normal queueing gets an informational banner', () => {
  const summaryState = chatQueueSummary([
    participant({ delivery_status: { queued: 2 }, pending_deliveries: 2 }),
  ]);
  const notice = chatQueueNotice(summaryState);
  assert.ok(notice);
  assert.equal(notice.tone, 'info');
  assert.match(notice.title, /2 条消息排队中/);
  assert.match(notice.detail, /自动外发/);
  assert.doesNotMatch(notice.title, /暂停/);
});

test('normalizeParticipant reads the delivery counters, ignoring zero/absent data', () => {
  const parsed = normalizeParticipant({
    participant_id: 'claude',
    kind: 'agent',
    role: 'claude',
    display_name: 'Claude',
    status: 'working',
    pending_deliveries: 2,
    delivery_status: { queued: 2, held: 0 },
  });
  assert.ok(parsed);
  assert.equal(parsed.pending_deliveries, 2);
  assert.deepEqual(parsed.delivery_status, { queued: 2 });
  assert.equal(agentQueueState(parsed)?.held, 0);

  const bare = normalizeParticipant({ participant_id: 'dsh', status: 'idle' });
  assert.ok(bare);
  assert.equal(bare.pending_deliveries, undefined);
  assert.equal(bare.delivery_status, undefined);
  assert.equal(agentQueueState(bare), null);
});