import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { MessageService } from '../src/messages.js';
import { ChatService } from '../src/chats.js';
import {
  authClaude, authMaster, authMuse, makeConfig, makeServices, seedChat, seedTask, tempDir
} from './helpers.js';

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

function addAgent(store, chatId, agentId) {
  store.upsertChatParticipant({
    chat_id: chatId,
    participant_id: agentId,
    kind: 'agent',
    role: agentId,
    display_name: agentId,
    auto_participate: true
  });
}

function actionMessage(chats, store, { chatId, clientMsgId = 'p25-act' } = {}) {
  return chats.send({
    auth: authMuse,
    chat_id: chatId,
    from: 'muse',
    to: 'claude',
    act_recipients: ['claude'],
    client_msg_id: clientMsgId,
    body: 'do the thing'
  });
}

// ---------------------------------------------------------------------------
// 2.5 schema v16 + migration
// ---------------------------------------------------------------------------
test('2.5: schema v16 adds the receipt columns and labels legacy delivered rows', () => {
  const dir = tempDir('p25-schema-');
  let store = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    assert.ok(store.schemaVersion() >= 16, `expected schema >= 16, got ${store.schemaVersion()}`);
    for (const column of ['receipt_state', 'acked_at', 'ack_source', 'read_at', 'replied_at']) {
      assert.ok(store._columns('chat_deliveries').includes(column), `missing ${column}`);
    }

    // Build one delivery, then simulate a v15 database: drop the v16 columns
    // and ledger row. Reopening must reapply the migration and backfill the
    // legacy `delivered` row with an explicit provenance label.
    const chatId = seedChat(store);
    const message = new MessageService({
      store,
      scheduler: { createTask: () => { throw new Error('not used'); } },
      config: makeConfig(dir, { agentAutoDeliver: false })
    }).send({
      auth: authMuse,
      from: 'muse',
      to: 'user',
      chat_id: chatId,
      body: 'legacy delivered row',
      client_msg_id: 'p25-legacy'
    });
    store.db.prepare(
      "UPDATE chat_deliveries SET status = 'delivered', receipt_state = 'queued', "
      + 'acked_at = NULL, ack_source = NULL WHERE message_id = ?'
    ).run(message.message_id);
    for (const column of ['replied_at', 'read_at', 'ack_source', 'acked_at', 'receipt_state']) {
      store.db.exec(`ALTER TABLE chat_deliveries DROP COLUMN ${column}`);
    }
    store.db.prepare('DELETE FROM schema_version WHERE version = 16').run();
    store.close();
    store = null;

    store = new Store(join(dir, 'workbench.db'), dir);
    // Later phases add their own schema versions (3.1 = v17); this test only
    // proves the v16 migration was reapplied and backfilled.
    assert.ok(store.schemaVersion() >= 16, `expected schema >= 16, got ${store.schemaVersion()}`);
    const row = store.getDelivery(message.message_id, 'user');
    assert.equal(row.receipt_state, 'delivered');
    assert.ok(row.acked_at, 'legacy row gets an acked_at timestamp');
    assert.equal(row.ack_source, 'legacy-unverified');
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.5 strong semantics: a created task is not delivery
// ---------------------------------------------------------------------------
test('2.5: a dispatched task stays queued until the executor ACK, then delivered', () => {
  const dir = tempDir('p25-ack-');
  const { store, chats, messages } = makeServices(dir, { config: { agentAutoDeliver: true } });
  try {
    const chatId = seedChat(store);
    addAgent(store, chatId, 'claude');
    const sent = actionMessage(chats, store, { chatId });

    let delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'dispatched');
    assert.equal(delivery.receipt_state, 'queued');
    assert.equal(delivery.acked_at, null, 'task creation is not a receiver ACK');

    let described = messages.describeMessage(store.getMessage(sent.message_id), { deliveries: true });
    assert.equal(described.receipt_state, 'queued');
    assert.equal(described.deliveries.find((d) => d.agent === 'claude').receipt_state, 'queued');
    assert.equal(described.deliveries.find((d) => d.agent === 'claude').status, 'dispatched');

    const ack = messages.onTaskStarted('task-1', { source: 'executor', pid: 111 });
    assert.equal(ack.acked, 1);

    delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'delivered');
    assert.equal(delivery.receipt_state, 'delivered');
    assert.equal(delivery.ack_source, 'executor');
    assert.ok(delivery.acked_at);
    assert.equal(messages.aggregateMessageStatus(sent.message_id), 'delivered');

    described = messages.describeMessage(store.getMessage(sent.message_id), { deliveries: true });
    assert.equal(described.receipt_state, 'delivered');
    assert.equal(described.deliveries.find((d) => d.agent === 'claude').receipt_state, 'delivered');
    assert.equal(described.deliveries.find((d) => d.agent === 'claude').ack_source, 'executor');

    // ACK is idempotent: a relaunch must not rewrite the first ack.
    const firstAck = delivery.acked_at;
    messages.onTaskStarted('task-1', { source: 'executor' });
    assert.equal(store.getDelivery(sent.message_id, 'claude').acked_at, firstAck);
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.5 read/replied milestones
// ---------------------------------------------------------------------------
test('2.5: read and replied are separate milestones, and reading itself ACKs', () => {
  const dir = tempDir('p25-read-reply-');
  const { store, chats, messages } = makeServices(dir, { config: { agentAutoDeliver: true } });
  try {
    const chatId = seedChat(store);
    addAgent(store, chatId, 'claude');

    // Read path: the agent pulls the exact message through a read surface.
    const readMessage = actionMessage(chats, store, { chatId, clientMsgId: 'p25-read' });
    const readCount = messages.markReadReceiptsForMessages({
      chatId,
      agent: 'claude',
      messageIds: [readMessage.message_id]
    });
    assert.equal(readCount, 1);
    const readDelivery = store.getDelivery(readMessage.message_id, 'claude');
    assert.equal(readDelivery.receipt_state, 'read');
    assert.equal(readDelivery.ack_source, 'read-tool');
    assert.ok(readDelivery.acked_at);
    assert.ok(readDelivery.read_at);
    assert.equal(messages.aggregateMessageReceipt(readMessage.message_id), 'read');

    // Reply path: the agent answers the origin with reply_to.
    const origin = actionMessage(chats, store, { chatId, clientMsgId: 'p25-reply' });
    messages.onTaskStarted('task-2', { source: 'executor' });
    assert.equal(store.getDelivery(origin.message_id, 'claude').receipt_state, 'delivered');

    const ownedTask = seedTask(store, { agent: 'claude', chatId });
    messages.send({
      auth: authClaude,
      from: 'claude',
      to: 'muse',
      chat_id: chatId,
      task_id: ownedTask.id,
      reply_to: origin.message_id,
      body: 'here is the conclusion'
    });

    const replied = store.getDelivery(origin.message_id, 'claude');
    assert.equal(replied.receipt_state, 'replied');
    assert.ok(replied.replied_at);
    assert.ok(replied.read_at, 'a reply implies the message was read');
    assert.equal(messages.aggregateMessageReceipt(origin.message_id), 'replied');
    assert.equal(
      messages.describeMessage(store.getMessage(origin.message_id), { deliveries: true }).receipt_state,
      'replied'
    );
    // The transport message status still converges to answered.
    assert.equal(store.getMessage(origin.message_id).status, 'answered');
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.5 E-1: a private user message is a side channel, not a new epoch
// ---------------------------------------------------------------------------
test('2.5 E-1: a private user message neither bumps the epoch nor kills queued dispatches', () => {
  const dir = tempDir('p25-e1-');
  const { store, chats, messages, scheduler } = makeServices(dir, { config: { agentAutoDeliver: true } });
  try {
    const chatId = seedChat(store); // epoch 0
    addAgent(store, chatId, 'claude');
    const active = seedTask(store, { agent: 'claude', chatId, state: 'WORKING' });

    const queued = actionMessage(chats, store, { chatId, clientMsgId: 'p25-e1-public' });
    assert.equal(store.getDelivery(queued.message_id, 'claude').status, 'queued');

    const privateMessage = messages.send({
      auth: authMaster,
      from: 'user',
      to: 'muse',
      chat_id: chatId,
      visibility: 'private',
      body: 'side-channel note'
    });
    assert.equal(privateMessage.visibility, 'private');
    assert.equal(store.chatEpoch(chatId), 0, 'a private user message must not bump the epoch');
    assert.equal(store.getDelivery(queued.message_id, 'claude').status, 'queued',
      'the queued public dispatch is still queued, not skipped');

    // The queued public dispatch survives the private message and is delivered
    // once the occupying round finishes. Before the E-1 fix the epoch bump made
    // this a permanent `epoch mismatch` skip.
    store.updateTask(active.id, { state: 'COMPLETED', process_state: 'exited_success' });
    messages.processQueuedChatDeliveries(chatId);
    const after = store.getDelivery(queued.message_id, 'claude');
    assert.notEqual(after.status, 'skipped');
    assert.match(String(after.error ?? ''), /^(?!.*epoch mismatch)/);
    assert.equal(after.status, 'dispatched');
    assert.equal(scheduler.calls.length, 1, 'the public dispatch still started a task');
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.5 E-2: failure-stop holds retry rows too (queue_full -> retry -> stopped)
// ---------------------------------------------------------------------------
test('2.5 E-2: failure-stop holds an in-flight retry instead of auto-sending it', () => {
  const dir = tempDir('p25-e2-');
  let store = null;
  try {
    const calls = [];
    const failingScheduler = {
      calls,
      createTask(input) {
        calls.push(input);
        const error = new Error('task queue is full (1/1)');
        error.code = 'queue_full';
        error.status = 429;
        throw error;
      },
      statusPayload(task) { return { task_id: task.id, agent: task.agent, state: task.state }; },
      cancel() { return { status: 'CANCELLED' }; },
      lastActivityAt() { return null; },
      agentInfo() { return { agents: [] }; }
    };
    const services = makeServices(dir, {
      config: { agentAutoDeliver: true },
      scheduler: failingScheduler
    });
    store = services.store;
    const { chats, messages } = services;
    const chatId = seedChat(store);
    addAgent(store, chatId, 'claude');

    // queue_full is transient, so the delivery lands in `retry`.
    const queued = actionMessage(chats, store, { chatId, clientMsgId: 'p25-e2-retry' });
    const retry = store.getDelivery(queued.message_id, 'claude');
    assert.equal(retry.status, 'retry');
    assert.ok(retry.next_attempt_at);
    assert.equal(calls.length, 1);

    // A different round for the same agent/chat fails and triggers failure-stop.
    const failedTask = seedTask(store, { agent: 'claude', chatId, state: 'FAILED' });
    messages.onTaskFinished(failedTask.id);

    const held = store.getDelivery(queued.message_id, 'claude');
    assert.equal(held.status, 'held', 'the retry row is held by the failure stop');
    assert.equal(held.next_attempt_at, null);
    assert.match(String(held.error), /Q12 failure stop/);
    assert.equal(messages.aggregateMessageStatus(queued.message_id), 'held');
    assert.equal(calls.length, 1, 'no new task was started for the held retry');

    const notices = store.listMessages({ chatId, limit: 20 }).filter((row) => row.kind === 'system');
    assert.equal(notices.length, 1);
    assert.match(String(notices[0].body), /排队消息已暂停/);
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.5 errata E-1: reading a still-queued delivery must not drop the dispatch
// ---------------------------------------------------------------------------
test('2.5 errata E-1: a queued delivery read while the agent is busy still dispatches', () => {
  const dir = tempDir('p25-errata-e1-');
  const { store, chats, messages, scheduler } = makeServices(dir, {
    config: { agentAutoDeliver: true }
  });
  try {
    const chatId = seedChat(store);
    addAgent(store, chatId, 'claude');
    const active = seedTask(store, { agent: 'claude', chatId, state: 'WORKING' });

    // The agent is busy, so the dispatch waits in the Q12 queue.
    const queued = actionMessage(chats, store, { chatId, clientMsgId: 'p25-errata-e1' });
    assert.equal(store.getDelivery(queued.message_id, 'claude').status, 'queued');

    // Real scenario: the busy agent is told to pull new messages (409) and
    // reads the queued text through a read surface before the slot frees.
    const read = messages.markReadReceiptsForMessages({
      chatId,
      agent: 'claude',
      messageIds: [queued.message_id]
    });
    assert.equal(read, 1);
    let delivery = store.getDelivery(queued.message_id, 'claude');
    assert.equal(delivery.status, 'queued',
      'a read must not move an undispatched row out of the Q12 dispatch set');
    assert.equal(delivery.acked_at, null,
      'reading before dispatch is not an executor ACK');
    assert.equal(delivery.receipt_state, 'queued');
    assert.ok(delivery.read_at, 'the read fact is still recorded');

    // The occupying round finishes: the queue must flush the row it kept.
    store.updateTask(active.id, { state: 'COMPLETED', process_state: 'exited_success' });
    messages.processQueuedChatDeliveries(chatId);
    delivery = store.getDelivery(queued.message_id, 'claude');
    assert.equal(delivery.status, 'dispatched', 'the queued dispatch is not silently lost');
    assert.equal(scheduler.calls.length, 1, 'exactly one task was started for the queued text');
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.5 errata E-2: a synchronous executor.start() throw settles the delivery
// ---------------------------------------------------------------------------
test('2.5 errata E-2: a synchronous executor start failure never leaves dispatched', () => {
  const dir = tempDir('p25-errata-e2-');
  let store = null;
  let scheduler = null;
  try {
    const config = makeConfig(dir, {
      agentAutoDeliver: true,
      maxParallel: 1,
      dshParallel: 1,
      taskWorktrees: false,
      heartbeatMs: 60_000,
      taskTimeoutMs: 60_000,
      staleAfterMs: 60_000
    });
    store = new Store(join(dir, 'workbench.db'), dir);
    // Real trigger: the CLI binary cannot be found, so start() throws before
    // returning a process. createTask() then finishes FAILED synchronously,
    // inside its own pump(), before the delivery row has a task_id.
    const brokenExecutor = {
      start() { throw new Error('spawn claude ENOENT'); }
    };
    scheduler = new Scheduler(store, config, { executors: { claude: brokenExecutor } });
    const messages = new MessageService({ store, scheduler, config });
    scheduler.messages = messages;
    const chats = new ChatService({ store, messages, config });

    const chatId = seedChat(store);
    addAgent(store, chatId, 'claude');
    const sent = actionMessage(chats, store, { chatId, clientMsgId: 'p25-errata-e2' });

    const delivery = store.getDelivery(sent.message_id, 'claude');
    assert.ok(delivery.task_id, 'the failed task is still linked to the delivery');
    assert.equal(delivery.status, 'failed',
      'a sync start failure must not leave the delivery dispatched');
    assert.equal(delivery.error_kind, 'not_acknowledged');
    assert.match(String(delivery.error), /before the executor acknowledged/);
    assert.equal(delivery.acked_at, null);
    const task = store.getTask(delivery.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(messages.aggregateMessageStatus(sent.message_id), 'failed');
    assert.equal(messages.aggregateMessageReceipt(sent.message_id), 'failed');

    // Not replayable and not falsely queued: a later sweep must not resurrect
    // the same failed row (it is neither pending/queued/retry nor due).
    const due = store.listDeliveriesDue({ staleQueuedBefore: new Date().toISOString() });
    assert.equal(due.filter((row) => row.message_id === sent.message_id).length, 0);
  } finally {
    if (scheduler) {
      for (const entry of scheduler.running.values()) {
        clearTimeout(entry.timeoutTimer);
        clearInterval(entry.heartbeatTimer);
      }
    }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.5 errata E-R1: a read queued row that later fails reports the failure
// ---------------------------------------------------------------------------
test('2.5 errata E-R1: a read queued delivery that fails to launch reports failed, not read', () => {
  const dir = tempDir('p25-errata-er1-');
  let store = null;
  let scheduler = null;
  try {
    const config = makeConfig(dir, {
      agentAutoDeliver: true,
      maxParallel: 1,
      dshParallel: 1,
      taskWorktrees: false,
      heartbeatMs: 60_000,
      taskTimeoutMs: 60_000,
      staleAfterMs: 60_000
    });
    store = new Store(join(dir, 'workbench.db'), dir);
    // Same real trigger as the E-2 case: the CLI binary cannot be found, so
    // executor.start() throws inside createTask()'s own pump.
    scheduler = new Scheduler(store, config, {
      executors: { claude: { start() { throw new Error('spawn claude ENOENT'); } } }
    });
    const messages = new MessageService({ store, scheduler, config });
    scheduler.messages = messages;
    const chats = new ChatService({ store, messages, config });

    const chatId = seedChat(store);
    addAgent(store, chatId, 'claude');
    const active = seedTask(store, { agent: 'claude', chatId, state: 'WORKING' });

    // The agent is busy: the dispatch waits in the Q12 queue.
    const sent = actionMessage(chats, store, { chatId, clientMsgId: 'p25-errata-er1' });
    assert.equal(store.getDelivery(sent.message_id, 'claude').status, 'queued');

    // E-1: the busy agent reads the queued text; only read_at is recorded and
    // the row stays queued with read_at set.
    assert.equal(messages.markReadReceiptsForMessages({
      chatId, agent: 'claude', messageIds: [sent.message_id]
    }), 1);
    let delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'queued');
    assert.equal(delivery.acked_at, null);
    assert.ok(delivery.read_at);

    // The slot frees, the flush launches, and executor.start() throws
    // synchronously: the row settles as failed/not_acknowledged (E-2) while
    // the earlier read_at fact remains on it.
    store.updateTask(active.id, { state: 'COMPLETED', process_state: 'exited_success' });
    messages.processQueuedChatDeliveries(chatId);

    delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'failed');
    assert.equal(delivery.error_kind, 'not_acknowledged');
    assert.ok(delivery.read_at, 'the read fact is still recorded');

    // E-R1: every public receipt surface reports the failure, not `read`.
    const described = messages.describeMessage(store.getMessage(sent.message_id), { deliveries: true });
    assert.equal(described.receipt_state, 'failed');
    assert.equal(described.deliveries.find((d) => d.agent === 'claude').receipt_state, 'failed');
    assert.equal(messages.aggregateMessageReceipt(sent.message_id), 'failed');
    assert.deepEqual(messages.receiptsForMessage(sent.message_id).map((row) => row.state), ['failed']);
    const summary = messages.receiptSummary(chatId);
    assert.equal(summary.claude.failed, 1);
    assert.equal(summary.claude.read, undefined, 'a failed delivery must not be counted as read');
  } finally {
    if (scheduler) {
      for (const entry of scheduler.running.values()) {
        clearTimeout(entry.timeoutTimer);
        clearInterval(entry.heartbeatTimer);
      }
    }
    cleanup(dir, store);
  }
});

test('2.5 errata E-R1: a read queued delivery parked by the Q12 failure stop reports held', () => {
  const dir = tempDir('p25-errata-er1-held-');
  const { store, chats, messages } = makeServices(dir, { config: { agentAutoDeliver: true } });
  try {
    const chatId = seedChat(store);
    addAgent(store, chatId, 'claude');
    const active = seedTask(store, { agent: 'claude', chatId, state: 'WORKING' });

    const sent = actionMessage(chats, store, { chatId, clientMsgId: 'p25-errata-er1-held' });
    assert.equal(store.getDelivery(sent.message_id, 'claude').status, 'queued');
    assert.equal(messages.markReadReceiptsForMessages({
      chatId, agent: 'claude', messageIds: [sent.message_id]
    }), 1);

    // The occupying round ends FAILED; Q12 parks the queued row as held while
    // read_at from the earlier read is still present.
    store.updateTask(active.id, { state: 'FAILED', process_state: 'exited_failure' });
    messages.onTaskFinished(active.id);

    const delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'held');
    assert.equal(delivery.error_kind, 'held');
    assert.ok(delivery.read_at);

    const described = messages.describeMessage(store.getMessage(sent.message_id), { deliveries: true });
    assert.equal(described.receipt_state, 'held');
    assert.equal(described.deliveries.find((d) => d.agent === 'claude').receipt_state, 'held');
    assert.equal(messages.aggregateMessageReceipt(sent.message_id), 'held');
    assert.deepEqual(messages.receiptsForMessage(sent.message_id).map((row) => row.state), ['held']);
    const summary = messages.receiptSummary(chatId);
    assert.equal(summary.claude.held, 1);
    assert.equal(summary.claude.read, undefined, 'a held delivery must not be counted as read');
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.5 executor integration: the real scheduler emits the ACK at process start
// ---------------------------------------------------------------------------
test('2.5: a real Scheduler ACKs the delivery when executor.start() succeeds', () => {
  const dir = tempDir('p25-scheduler-ack-');
  let store = null;
  let scheduler = null;
  try {
    const config = makeConfig(dir, {
      agentAutoDeliver: true,
      maxParallel: 1,
      dshParallel: 1,
      taskWorktrees: false,
      heartbeatMs: 60_000,
      taskTimeoutMs: 60_000,
      staleAfterMs: 60_000
    });
    store = new Store(join(dir, 'workbench.db'), dir);
    const fakeExecutor = {
      start() {
        return { pid: 4242, cancel: async () => ({ ok: true, method: 'no-pid' }) };
      }
    };
    scheduler = new Scheduler(store, config, { executors: { claude: fakeExecutor } });
    const messages = new MessageService({ store, scheduler, config });
    scheduler.messages = messages;
    const chats = new ChatService({ store, messages, config });

    const chatId = seedChat(store);
    addAgent(store, chatId, 'claude');
    const sent = actionMessage(chats, store, { chatId, clientMsgId: 'p25-real-scheduler' });

    // createTask -> pump -> launch -> executor.start -> onTaskStarted, all
    // inside send(); the delivery is acknowledged without any manual ACK.
    const delivery = store.getDelivery(sent.message_id, 'claude');
    assert.equal(delivery.status, 'delivered');
    assert.equal(delivery.receipt_state, 'delivered');
    assert.equal(delivery.ack_source, 'executor');
    assert.ok(delivery.acked_at);
  } finally {
    if (scheduler) {
      for (const entry of scheduler.running.values()) {
        clearTimeout(entry.timeoutTimer);
        clearInterval(entry.heartbeatTimer);
      }
    }
    cleanup(dir, store);
  }
});