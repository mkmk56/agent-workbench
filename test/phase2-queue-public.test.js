import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { registerTools } from '../src/tools.js';
import { buildChatContext } from '../src/context.js';
import {
  authClaude, authMaster, authMuse, makeConfig, makeServices, seedChat, seedTask, tempDir
} from './helpers.js';

// Phase 2 batch 2: 2.3 (Q12 B queue cap/timeout/failure stop) and
// 2.4 (public-only group context, turn/run provenance).

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

function stopTimers(scheduler) {
  if (!scheduler) return;
  for (const entry of scheduler.running.values()) {
    clearTimeout(entry.timeoutTimer);
    clearInterval(entry.heartbeatTimer);
  }
  try { scheduler.shutdown?.(); } catch { /* ignore */ }
}

function schedulerConfig(dir, overrides = {}) {
  return makeConfig(dir, {
    maxParallel: 1,
    dshParallel: 1,
    heartbeatMs: 60_000,
    taskTimeoutMs: 60_000,
    staleAfterMs: 60_000,
    taskWorktrees: false,
    ...overrides
  });
}

// A task that starts and stays running: the fake executor never calls exit().
function runningExecutor() {
  const contexts = {};
  return {
    contexts,
    executor: {
      start(task, ctx) {
        contexts[task.id] = ctx;
        return { pid: null, images: ['node'], cancel: async () => ({ ok: true, method: 'no-pid' }) };
      }
    }
  };
}

function makeToolRunner(services, auth) {
  const handlers = new Map();
  const server = {
    registerTool(name, _definition, handler) {
      handlers.set(name, handler);
    }
  };
  registerTools(server, services, auth);
  return {
    invoke(name, args) {
      const handler = handlers.get(name);
      assert.ok(handler, `tool ${name} is registered`);
      return handler(args);
    }
  };
}

function payload(result) {
  return JSON.parse(result.content[0].text);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// 2.3 — queue cap: the FIFO is bounded and a rejected task leaves no row.
// ---------------------------------------------------------------------------
test('2.3: a full queue rejects a new task with queue_full and no task row', () => {
  const dir = tempDir('q12-cap-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = runningExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      maxQueueTasks: 1,
      queueTimeoutMs: 60_000
    }), { executors: { claude: executor } });

    const running = scheduler.createTask({ agent: 'claude', prompt: 'occupy the slot' });
    const queued = scheduler.createTask({ agent: 'claude', prompt: 'wait in line' });
    assert.equal(scheduler.queue.length, 1);
    assert.equal(store.getTask(queued.task_id).state, 'PENDING');

    let rejected = null;
    try {
      scheduler.createTask({ agent: 'claude', prompt: 'over the cap' });
    } catch (error) {
      rejected = error;
    }
    assert.ok(rejected, 'a task beyond the queue cap is rejected');
    assert.equal(rejected.code, 'queue_full');
    assert.equal(rejected.status, 429);
    assert.equal(rejected.queue_size, 1);
    assert.equal(rejected.queue_limit, 1);
    // Pre-check happened before insertTask: no orphan task row.
    assert.equal(store.listTasks({ limit: 100 }).length, 2);
    assert.ok(store.getTask(running.task_id));
    assert.ok(store.getTask(queued.task_id));
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.3 — a PENDING task reports *why* it waits and *where* it sits, through
// task_status and task_list.
// ---------------------------------------------------------------------------
test('2.3: task_status/task_list expose pending_reason and queue_position', async () => {
  const dir = tempDir('q12-position-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = runningExecutor();
    const config = schedulerConfig(dir, { maxQueueTasks: 10, queueTimeoutMs: 60_000 });
    scheduler = new Scheduler(store, config, { executors: { claude: executor } });

    scheduler.createTask({ agent: 'claude', prompt: 'occupy the slot' });
    const first = scheduler.createTask({ agent: 'claude', prompt: 'first in line' });
    const second = scheduler.createTask({ agent: 'claude', prompt: 'second in line' });

    const firstStatus = scheduler.statusPayload(store.getTask(first.task_id));
    assert.equal(firstStatus.state, 'PENDING');
    assert.equal(firstStatus.queue.position, 1);
    assert.equal(firstStatus.queue.ahead, 0);
    assert.equal(firstStatus.queue.pending_reason, 'max_parallel');
    assert.equal(firstStatus.queue.timeout_ms, 60_000);

    const secondStatus = scheduler.statusPayload(store.getTask(second.task_id));
    assert.equal(secondStatus.queue.position, 2);
    assert.equal(secondStatus.queue.pending_reason, 'max_parallel');

    const tools = makeToolRunner({
      scheduler, store, config, messages: null, approvals: {}, chats: {}, files: {}, agents: {}
    }, authMaster);
    const listed = payload(await tools.invoke('task_list', { limit: 10 }));
    const byId = new Map(listed.tasks.map((task) => [task.task_id, task]));
    assert.equal(byId.get(first.task_id).pending_reason, 'max_parallel');
    assert.equal(byId.get(first.task_id).queue_position, 1);
    assert.equal(byId.get(second.task_id).queue_position, 2);
    assert.equal(byId.get(first.task_id).state, 'PENDING');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.3 — a queued task that never gets a slot is failed with queue_timeout and
// the origin message is marked undelivered, instead of pending forever.
// ---------------------------------------------------------------------------
test('2.3: queue timeout settles the task FAILED/queue_timeout and tells the message layer', async () => {
  const dir = tempDir('q12-timeout-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = runningExecutor();
    const config = schedulerConfig(dir, { maxQueueTasks: 10, queueTimeoutMs: 50 });
    scheduler = new Scheduler(store, config, { executors: { claude: executor } });

    scheduler.createTask({ agent: 'claude', prompt: 'occupy the slot' });
    const queued = scheduler.createTask({ agent: 'claude', prompt: 'will time out' });

    // created_at is current; wait past the 50ms policy.
    await wait(120);
    const expired = scheduler.sweepQueueTimeouts();
    assert.deepEqual(expired, [queued.task_id]);
    const task = store.getTask(queued.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.blocker, 'queue_timeout');
    const run = store.getLatestRunForTask(queued.task_id);
    assert.equal(run.state, 'FAILED');
    assert.match(String(run.error), /queue timeout/);
    const logs = store.getLogs(queued.task_id).map((row) => row.line).join('\n');
    assert.match(logs, /queue timeout after 50ms/);
    // No slot was ever allocated, so the running task is untouched.
    assert.equal(store.getTask(queued.task_id).pid, null);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.3 — Q12 failure stop: text queued behind a failed round is held, not
// auto-sent. A completed round still flushes its queue.
// ---------------------------------------------------------------------------
test('2.3: a failed task holds queued deliveries; a completed task still flushes', () => {
  const dir = tempDir('q12-failstop-');
  const services = makeServices(dir, { config: { agentAutoDeliver: true } });
  const { store, chats, messages, agents, scheduler } = services;
  try {
    agents.ensureBuiltins();
    const failedChat = seedChat(store);
    agents.addMember({ chatId: failedChat, agentId: 'claude' });
    const failedTask = seedTask(store, { agent: 'claude', chatId: failedChat, state: 'WORKING' });

    const queued = chats.send({
      auth: authMuse, chat_id: failedChat, from: 'muse', to: 'claude',
      act_recipients: ['claude'], client_msg_id: 'failstop-q1', body: 'queued behind a failing round'
    });
    assert.equal(store.getDelivery(queued.message_id, 'claude').status, 'queued');
    assert.equal(scheduler.calls.length, 0, 'queued text did not start a task while the round ran');

    store.updateTask(failedTask.id, { state: 'FAILED', process_state: 'exited_failure' });
    messages.onTaskFinished(failedTask.id);

    const heldDelivery = store.getDelivery(queued.message_id, 'claude');
    assert.equal(heldDelivery.status, 'held');
    assert.match(String(heldDelivery.error), /Q12 failure stop/);
    assert.equal(scheduler.calls.length, 0, 'no task was started for the held text');
    assert.equal(messages.aggregateMessageStatus(queued.message_id), 'held');
    const notices = store.listMessages({ chatId: failedChat, limit: 20 })
      .filter((row) => row.kind === 'system');
    assert.equal(notices.length, 1);
    assert.match(String(notices[0].body), /排队消息已暂停/);

    // Control: a COMPLETED round must still flush the queue, otherwise the
    // failure stop would silently disable normal delivery.
    const okChat = seedChat(store);
    agents.addMember({ chatId: okChat, agentId: 'claude' });
    const okTask = seedTask(store, { agent: 'claude', chatId: okChat, state: 'WORKING' });
    const okMessage = chats.send({
      auth: authMuse, chat_id: okChat, from: 'muse', to: 'claude',
      act_recipients: ['claude'], client_msg_id: 'failstop-ok', body: 'queued behind a good round'
    });
    assert.equal(store.getDelivery(okMessage.message_id, 'claude').status, 'queued');
    store.updateTask(okTask.id, { state: 'COMPLETED', process_state: 'exited_success' });
    messages.onTaskFinished(okTask.id);
    // Phase 2.5: the flush creates the sub-task, so the strong receipt is still
    // queued until the executor ACKs at start.
    assert.equal(store.getDelivery(okMessage.message_id, 'claude').status, 'dispatched');
    assert.equal(store.getDelivery(okMessage.message_id, 'claude').receipt_state, 'queued');
    assert.equal(scheduler.calls.length, 1, 'the completed round delivered its queued text');
    messages.onTaskStarted('task-1', { source: 'executor' });
    assert.equal(store.getDelivery(okMessage.message_id, 'claude').status, 'delivered');
    assert.equal(store.getDelivery(okMessage.message_id, 'claude').receipt_state, 'delivered');
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.4 — only explicitly public messages enter the group context.
// ---------------------------------------------------------------------------
test('2.4: private messages never enter the group context or arm the 409 gate', () => {
  const dir = tempDir('p24-public-');
  const services = makeServices(dir, { config: { agentAutoDeliver: false } });
  const { store, chats, agents, config } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });

    chats.send({
      auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: 'public plan'
    });
    const secret = chats.send({
      auth: authMaster, chat_id: chatId, from: 'user', to: 'claude',
      visibility: 'private', body: 'private aside'
    });
    assert.equal(secret.visibility, 'private');
    assert.equal(store.getDelivery(secret.message_id, 'claude').status, 'visible');

    const context = buildChatContext({ store, config }, chatId, { limit: 50, tokenBudget: 60_000 });
    assert.match(context.text, /public plan/);
    assert.doesNotMatch(context.text, /private aside/);
    assert.equal(context.private_omitted, 1);
    assert.match(context.text, /1 private message\(s\) are not part of this group context/);
    assert.equal(context.messages.every((message) => message.visibility === 'public'), true);

    // A chat whose only message is private must not deadlock its addressee:
    // the private row is not group-unread, so the 409 gate stays closed.
    const privateOnly = seedChat(store);
    agents.addMember({ chatId: privateOnly, agentId: 'claude' });
    chats.send({
      auth: authMaster, chat_id: privateOnly, from: 'user', to: 'claude',
      visibility: 'private', body: 'only a private note'
    });
    assert.equal(store.countUnreadMessages(privateOnly, 'claude', 0, true), 0);
    const task = seedTask(store, { agent: 'claude', chatId: privateOnly, state: 'COMPLETED' });
    const reply = chats.send({
      auth: authClaude, chat_id: privateOnly, from: 'claude', to: 'user',
      task_id: task.id, body: 'public reply'
    });
    assert.ok(reply.message_id, 'no new_messages 409 from a private-only history');
    const privateContext = buildChatContext({ store, config }, privateOnly, { limit: 50, tokenBudget: 60_000 });
    assert.doesNotMatch(privateContext.text, /only a private note/);
  } finally {
    cleanup(dir, store);
  }
});

test('2.4: private messages reject mentions and sub-task dispatch', () => {
  const dir = tempDir('p24-private-rules-');
  const services = makeServices(dir, { config: { agentAutoDeliver: false } });
  const { store, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    agents.addMember({ chatId, agentId: 'dsh' });

    assert.throws(() => chats.send({
      auth: authMaster, chat_id: chatId, from: 'user', to: 'claude',
      visibility: 'private', mentions: ['dsh'], body: 'leaky'
    }), /cannot mention/);
    assert.throws(() => chats.send({
      auth: authMuse, chat_id: chatId, from: 'muse', to: 'claude',
      visibility: 'private', act_recipients: ['claude'], client_msg_id: 'private-act', body: 'dispatch?'
    }), /cannot start sub-tasks/);
    assert.throws(() => chats.send({
      auth: authMaster, chat_id: chatId, from: 'user', to: 'muse',
      visibility: 'secret', body: 'bad tier'
    }), /visibility must be/);
  } finally {
    cleanup(dir, store);
  }
});

test('2.4: a private message neither consumes nor is blocked by the epoch budget', () => {
  const dir = tempDir('p24-budget-');
  const services = makeServices(dir, {
    config: { agentAutoDeliver: false, chatEpochAgentBudget: 1 }
  });
  const { store, chats, agents } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const task = seedTask(store, { agent: 'claude', chatId, state: 'COMPLETED' });

    chats.send({ auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: 'go' });
    agents.markRead({ chatId, agentId: 'agent_claude', upToSeq: store.maxChatSeq(chatId) });
    chats.send({
      auth: authClaude, chat_id: chatId, from: 'claude', to: 'user',
      task_id: task.id, body: 'public one'
    });
    assert.equal(store.countChatAgentMessages(chatId, store.chatEpoch(chatId), ['claude', 'dsh']), 1);

    // The group budget is now full; the private side channel still works.
    const aside = chats.send({
      auth: authClaude, chat_id: chatId, from: 'claude', to: 'user',
      task_id: task.id, visibility: 'private', body: 'private aside'
    });
    assert.equal(aside.visibility, 'private');
    assert.equal(store.countChatAgentMessages(chatId, store.chatEpoch(chatId), ['claude', 'dsh']), 1);

    // A second public message is still blocked by the budget.
    assert.throws(() => chats.send({
      auth: authClaude, chat_id: chatId, from: 'claude', to: 'user',
      task_id: task.id, body: 'public two'
    }), (error) => error?.code === 'epoch_budget_exhausted' && error?.status === 429);
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2.4 — each utterance carries its turn and the Task/Run that produced it, and
// the injected context text names them.
// ---------------------------------------------------------------------------
test('2.4: messages carry turn/task/run provenance and the context shows them', () => {
  const dir = tempDir('p24-provenance-');
  const services = makeServices(dir, { config: { agentAutoDeliver: false } });
  const { store, chats, agents, config, messages } = services;
  try {
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const task = seedTask(store, { agent: 'claude', chatId, state: 'COMPLETED' });
    const now = new Date().toISOString();
    const run = store.insertRun({
      run_id: randomUUID(),
      task_id: task.id,
      agent: 'claude',
      attempt: 1,
      state: 'SUCCEEDED',
      idempotency_key: `test:${task.id}:1`,
      session_id: task.session_id,
      cwd: task.cwd,
      workspace_mode: 'shared',
      created_at: now,
      updated_at: now
    });

    const user = chats.send({
      auth: authMaster, chat_id: chatId, from: 'user', to: 'muse', body: 'turn one'
    });
    assert.equal(user.turn, 1);
    assert.equal(user.run_id, null);
    assert.equal(user.visibility, 'public');

    agents.markRead({ chatId, agentId: 'agent_claude', upToSeq: store.maxChatSeq(chatId) });
    const reply = chats.send({
      auth: authClaude, chat_id: chatId, from: 'claude', to: 'user',
      task_id: task.id, body: 'turn two from the run'
    });
    assert.equal(reply.turn, 2);
    assert.equal(reply.task_id, task.id);
    assert.equal(reply.run_id, run.run_id);
    const described = messages.list({ chat_id: chatId, limit: 10 }).messages;
    const replyRow = described.find((row) => row.message_id === reply.message_id);
    assert.equal(replyRow.run_id, run.run_id);
    assert.equal(replyRow.turn, 2);

    const context = buildChatContext({ store, config }, chatId, { limit: 50, tokenBudget: 60_000 });
    assert.match(context.text, new RegExp(`message_id=${reply.message_id} turn=2 task=${task.id} run=${run.run_id}`));
    assert.match(context.text, /message_id=\S+ turn=1(?!\s+task=)/);
  } finally {
    cleanup(dir, store);
  }
});