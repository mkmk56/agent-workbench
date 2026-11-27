import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { terminateTree } from '../src/executors/process.js';
import { authMaster, makeConfig, makeServices, seedChat, tempDir } from './helpers.js';

// Phase 1 P0 regressions: R1 concurrent-slot leak, R2 empty result as success,
// R3 queued cancellation never reaching the message layer, R4 unconfirmed
// cancellation / PID-reuse safety.

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function schedulerConfig(dir, overrides = {}) {
  return makeConfig(dir, {
    maxParallel: 1,
    dshParallel: 1,
    heartbeatMs: 60_000,
    taskTimeoutMs: 60_000,
    staleAfterMs: 60_000,
    ...overrides
  });
}

// ---------------------------------------------------------------------------
// R1
// ---------------------------------------------------------------------------
test('R1: a throw inside launch() releases the slot and later tasks still run', () => {
  const dir = tempDir('p0-r1-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const launched = [];
    scheduler = new Scheduler(store, schedulerConfig(dir), {
      executors: {
        claude: {
          start(task) {
            launched.push(task.id);
            return { pid: null, cancel: async () => ({ ok: true, method: 'no-pid' }) };
          }
        }
      }
    });

    // Probe: fail the first four "starting" log writes. That log happens
    // before the executor-start try block, exactly the R1 window.
    const originalAppend = store.appendLog.bind(store);
    let probes = 4;
    store.appendLog = (taskId, stream, line) => {
      if (line.startsWith('starting ') && probes > 0) {
        probes -= 1;
        throw new Error('probe: store failure before executor start');
      }
      return originalAppend(taskId, stream, line);
    };

    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(scheduler.createTask({ agent: 'claude', prompt: `task ${i}`, cwd: dir }).task_id);
    }

    assert.deepEqual(
      ids.slice(0, 4).map((id) => store.getTask(id).state),
      ['FAILED', 'FAILED', 'FAILED', 'FAILED'],
      'each failed launch settles terminal instead of leaking its slot'
    );
    assert.equal(launched.length, 1, 'the fifth task reached the executor');
    assert.equal(launched[0], ids[4]);
    assert.equal(store.getTask(ids[4]).state, 'WORKING');
    assert.deepEqual([...scheduler.running.keys()], [ids[4]],
      'only the fifth task holds a concurrency slot');
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// R2
// ---------------------------------------------------------------------------
test('R2: exit 0 with no result event is FAILED/no_result and gets no auto-reply', () => {
  const dir = tempDir('p0-r2-');
  let services = null;
  let scheduler = null;
  try {
    services = makeServices(dir, { config: schedulerConfig(dir) });
    const { store, chats, messages, agents } = services;
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const origin = chats.send({
      auth: authMaster, chat_id: chatId, from: 'user', to: 'muse',
      body: '请汇报结果', mentions: ['claude']
    });

    let ctxRef = null;
    scheduler = new Scheduler(store, services.config, {
      executors: {
        claude: {
          start(task, ctx) {
            ctxRef = ctx;
            return { pid: null, cancel: async () => ({ ok: true, method: 'no-pid' }) };
          }
        }
      }
    });
    scheduler.messages = messages;

    const created = scheduler.createTask({ agent: 'claude', prompt: 'do it', cwd: dir, chatId });
    store.setTaskThread(created.task_id, `chat:${chatId}`, origin.message_id);
    store.updateDelivery(origin.message_id, 'claude', { status: 'delivered', task_id: created.task_id });

    ctxRef.exit({ code: 0, signal: null }); // exited cleanly, but setResult was never called

    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.process_state, 'exited_failure');
    assert.equal(task.blocker, 'no_result');
    const log = store.getLogs(created.task_id).map((row) => row.line).join('\n');
    assert.match(log, /completed without result/);
    assert.equal(store.getMessage(origin.message_id).status, 'failed',
      'the origin is failed rather than answered by a fabricated auto-reply');
    assert.equal(
      store.listMessages({ chatId, limit: 50 }).filter((row) => row.from_agent === 'claude').length,
      0,
      'no auto-reply was posted'
    );
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, services?.store);
  }
});

test('R2: exit 0 with a whitespace-only summary is FAILED/no_result', () => {
  const dir = tempDir('p0-r2b-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    let ctxRef = null;
    scheduler = new Scheduler(store, schedulerConfig(dir), {
      executors: {
        claude: {
          start(task, ctx) {
            ctxRef = ctx;
            return { pid: null, cancel: async () => ({ ok: true, method: 'no-pid' }) };
          }
        }
      }
    });
    const { task_id: taskId } = scheduler.createTask({ agent: 'claude', prompt: 'do it', cwd: dir });
    ctxRef.setResult({ isError: false, text: '   \n  ', tokens: null, metrics: null });
    ctxRef.exit({ code: 0, signal: null });

    const task = store.getTask(taskId);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.blocker, 'no_result');
    assert.equal(task.summary, null);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('R2: a non-empty explicit result still completes', () => {
  const dir = tempDir('p0-r2c-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    let ctxRef = null;
    scheduler = new Scheduler(store, schedulerConfig(dir), {
      executors: {
        claude: {
          start(task, ctx) {
            ctxRef = ctx;
            return { pid: null, cancel: async () => ({ ok: true, method: 'no-pid' }) };
          }
        }
      }
    });
    const { task_id: taskId } = scheduler.createTask({ agent: 'claude', prompt: 'do it', cwd: dir });
    ctxRef.setResult({ isError: false, text: '结论：3/3 PASS', tokens: null, metrics: null });
    ctxRef.exit({ code: 0, signal: null });

    const task = store.getTask(taskId);
    assert.equal(task.state, 'COMPLETED');
    assert.equal(task.blocker, null);
    assert.equal(task.summary, '结论：3/3 PASS');
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// R3
// ---------------------------------------------------------------------------
test('R3: cancelling a queued task fails its delivery and origin message', () => {
  const dir = tempDir('p0-r3-');
  let services = null;
  let scheduler = null;
  try {
    services = makeServices(dir, { config: schedulerConfig(dir) });
    const { store, chats, messages, agents } = services;
    agents.ensureBuiltins();
    const chatId = seedChat(store);
    agents.addMember({ chatId, agentId: 'claude' });
    const origin = chats.send({
      auth: authMaster, chat_id: chatId, from: 'user', to: 'muse',
      body: '请处理', mentions: ['claude']
    });

    scheduler = new Scheduler(store, services.config, {
      executors: {
        claude: {
          start() { return { pid: null, cancel: async () => ({ ok: true, method: 'no-pid' }) }; }
        }
      }
    });
    scheduler.messages = messages;

    // Occupy the only parallel slot so the target stays queued.
    scheduler.createTask({ agent: 'claude', prompt: 'occupy the slot', cwd: dir });
    const queued = scheduler.createTask({ agent: 'claude', prompt: 'queued', cwd: dir, chatId }).task_id;
    store.setTaskThread(queued, `chat:${chatId}`, origin.message_id);
    store.updateDelivery(origin.message_id, 'claude', { status: 'delivered', task_id: queued });

    assert.equal(store.getTask(queued).state, 'PENDING');
    assert.deepEqual(scheduler.queue, [queued]);

    const result = scheduler.cancel(queued);
    assert.equal(result.status, 'CANCELLED');
    assert.equal(store.getTask(queued).state, 'CANCELLED');
    assert.equal(store.getDelivery(origin.message_id, 'claude')?.status, 'failed',
      'the delivery no longer claims the agent received the message');
    assert.equal(store.getDelivery(origin.message_id, 'claude')?.error_kind, 'cancelled');
    assert.equal(store.getMessage(origin.message_id).status, 'failed');
    assert.match(store.getLogs(queued).map((row) => row.line).join('\n'), /cancelled while queued/);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, services?.store);
  }
});

// ---------------------------------------------------------------------------
// R4
// ---------------------------------------------------------------------------
test('R4: a running cancel returns CANCELLING and converges after kill confirmation', async () => {
  const dir = tempDir('p0-r4a-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    scheduler = new Scheduler(store, schedulerConfig(dir), {
      executors: {
        claude: {
          start() {
            return { pid: 424242, cancel: async () => ({ ok: true, method: 'taskkill', attempts: 1 }) };
          }
        }
      }
    });
    const { task_id: taskId } = scheduler.createTask({ agent: 'claude', prompt: 'run', cwd: dir });
    assert.equal(store.getTask(taskId).state, 'WORKING');

    const result = scheduler.cancel(taskId);
    assert.equal(result.status, 'CANCELLING', 'the API reports a pending cancellation');
    assert.notEqual(store.getTask(taskId).state, 'CANCELLED',
      'the task is not terminal before the kill is confirmed');

    await wait(30);
    assert.equal(store.getTask(taskId).state, 'CANCELLED');
    assert.equal(store.getTask(taskId).process_state, 'cancelled');
    assert.equal(scheduler.running.has(taskId), false, 'the slot is released only now');
    assert.match(store.getLogs(taskId).map((row) => row.line).join('\n'), /cancel confirmed/);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('R4: an unconfirmed kill freezes the run as stop_unverified and keeps the slot', async () => {
  const dir = tempDir('p0-r4b-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    let mode = 'fail';
    scheduler = new Scheduler(store, schedulerConfig(dir), {
      executors: {
        claude: {
          start() {
            return {
              pid: 424243,
              cancel: async () => (mode === 'ok'
                ? { ok: true, method: 'taskkill' }
                : { ok: false, reason: 'taskkill exit 5: Access denied' })
            };
          }
        }
      }
    });
    const { task_id: taskId } = scheduler.createTask({ agent: 'claude', prompt: 'run', cwd: dir });

    assert.equal(scheduler.cancel(taskId).status, 'CANCELLING');
    await wait(800); // first attempt, 500ms backoff, second attempt, freeze

    const task = store.getTask(taskId);
    assert.equal(task.state, 'BLOCKED');
    assert.equal(task.blocker, 'stop_unverified');
    assert.equal(scheduler.running.has(taskId), true,
      'the slot stays held because the old process may still be alive');
    const log = store.getLogs(taskId).map((row) => row.line).join('\n');
    assert.match(log, /cancel kill attempt 1 failed: taskkill exit 5/);
    assert.match(log, /cancel kill attempt 2 failed/);
    assert.match(log, /stop unverified/);

    // A later task_cancel retries the kill; success settles the frozen run.
    mode = 'ok';
    assert.equal(scheduler.cancel(taskId).status, 'CANCELLING');
    await wait(30);
    assert.equal(store.getTask(taskId).state, 'CANCELLED');
    assert.equal(scheduler.running.has(taskId), false);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('R4: terminateTree refuses a PID whose image does not match and confirms a real kill', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore', windowsHide: true
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  try {
    const mismatch = await terminateTree(child.pid, { expectedImages: ['definitely-not-this-image'] });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.reason, /identity mismatch/);
    assert.equal(child.exitCode, null, 'a mismatched PID is never killed');

    const killed = await terminateTree(child.pid, {
      expectedImages: [process.execPath],
      isAlive: () => child.exitCode === null
    });
    assert.equal(killed.ok, true);
    await Promise.race([
      new Promise((resolve) => { if (child.exitCode !== null) resolve(); else child.once('exit', resolve); }),
      wait(5000)
    ]);
    assert.notEqual(child.exitCode, null, 'the process is gone after a confirmed kill');
  } finally {
    try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
    try { child.kill(); } catch { /* ignore */ }
  }
});

test('R4: terminateTree treats an absent PID as already exited', async () => {
  const result = await terminateTree(2 ** 31 - 1, { expectedImages: ['node'] });
  assert.equal(result.ok, true);
  assert.equal(result.method, 'already-exited');
});