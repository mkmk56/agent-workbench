import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { authMaster, makeConfig, makeServices, seedChat, tempDir } from './helpers.js';

// Phase 1.4 (Run as a first-class citizen), 1.6 (per-task worktree) and the
// two confirmed decisions Q-B (stop_unverified marks the origin unreported)
// and Q-C (CANCELLING survives a restart).

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Q-B (3.4 fold-in E-5): a fixed wait is load-sensitive. Poll the state the
// test actually asserts instead, so a parallel full-tree run cannot race the
// CANCELLING -> BLOCKED confirmation.
async function waitForCondition(predicate, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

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

function stopTimers(scheduler) {
  for (const entry of scheduler.running.values()) {
    clearTimeout(entry.timeoutTimer);
    clearInterval(entry.heartbeatTimer);
  }
}

function fakeExecutor({ result = 'done', pid = null } = {}) {
  const contexts = {};
  return {
    contexts,
    executor: {
      start(task, ctx) {
        contexts[task.id] = ctx;
        void result;
        return { pid, cancel: async () => ({ ok: true, method: 'no-pid' }) };
      }
    }
  };
}

function runGit(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return String(result.stdout ?? '');
}

function makeTempRepo(dir) {
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  runGit(repo, ['init', '-q']);
  runGit(repo, ['config', 'user.email', 'test@example.invalid']);
  runGit(repo, ['config', 'user.name', 'Test']);
  runGit(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'shared.txt'), 'base\n', 'utf8');
  runGit(repo, ['add', 'shared.txt']);
  runGit(repo, ['commit', '-q', '-m', 'base']);
  return repo;
}

// ---------------------------------------------------------------------------
// 1.4 — Run is a first-class citizen
// ---------------------------------------------------------------------------
test('1.4: every task state change is traceable to a Run event', () => {
  const dir = tempDir('run-trace-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir), { executors: { claude: executor } });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'do the thing' });
    assert.ok(created.run_id, 'createTask returns the Run id');
    const runId = created.run_id;

    // createTask -> pump -> launch is synchronous, so the Run is already
    // RUNNING and holds this engine instance's lease.
    const running = store.getRun(runId);
    assert.equal(running.state, 'RUNNING');
    assert.equal(running.lease_owner, scheduler.instanceId);
    assert.equal(created.workspace, 'shared');

    contexts[created.task_id].setResult({ isError: false, text: 'finished cleanly' });
    contexts[created.task_id].exit({ code: 0, signal: null });

    const run = store.getRun(runId);
    assert.equal(run.state, 'SUCCEEDED');
    assert.equal(run.lease_owner, null);
    assert.ok(run.ended_at);
    assert.equal(store.getTask(created.task_id).state, 'COMPLETED');

    const events = store.listRunEvents(runId);
    const taskStates = events.filter((row) => row.task_state).map((row) => row.task_state);
    for (const expected of ['PENDING', 'STARTING', 'WORKING', 'COMPLETED']) {
      assert.ok(taskStates.includes(expected), `run_events records task state ${expected}`);
    }
    const transitions = events
      .filter((row) => row.kind === 'state')
      .map((row) => `${row.from_state}->${row.to_state}`);
    assert.deepEqual(transitions, [
      'QUEUED->STARTING',
      'STARTING->RUNNING',
      'RUNNING->SUCCEEDED'
    ]);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('1.4: a failed Run keeps the task row and its inputs; the idempotency key prevents a duplicate attempt', () => {
  const dir = tempDir('run-fail-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    scheduler = new Scheduler(store, schedulerConfig(dir), {
      executors: {
        claude: {
          start() { throw new Error('executor refused to start'); }
        }
      }
    });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'original prompt', cwd: dir });
    const run = store.getRun(created.run_id);
    assert.equal(run.state, 'FAILED');
    assert.match(run.error, /refused to start/);

    // Run failure != task loss: identity and inputs are still there.
    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.prompt, 'original prompt');
    assert.equal(task.cwd, dir);
    assert.equal(task.session_id, created.session_id);

    // The idempotency key is the duplicate guard: recovery/retry cannot insert
    // a second attempt row for the same key.
    const duplicate = store.insertRun({
      run_id: 'should-not-be-used',
      task_id: created.task_id,
      agent: 'claude',
      state: 'QUEUED',
      idempotency_key: `task:${created.task_id}:attempt:1`
    });
    assert.equal(duplicate.run_id, created.run_id);
    assert.equal(store.listRunsForTask(created.task_id).length, 1);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('1.4: a Run left by a dead engine is INTERRUPTED on restart and never re-executed', () => {
  const dir = tempDir('run-recover-');
  let first = null;
  let second = null;
  let schedulerA = null;
  let schedulerB = null;
  try {
    first = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = fakeExecutor();
    schedulerA = new Scheduler(first, schedulerConfig(dir), { executors: { claude: executor } });
    const created = schedulerA.createTask({ agent: 'claude', prompt: 'long run', cwd: dir });
    assert.equal(first.getRun(created.run_id).state, 'RUNNING');

    // Simulate a crash: the process is gone, so stop its timers without
    // letting shutdown() write a graceful terminal state.
    stopTimers(schedulerA);

    second = new Store(join(dir, 'workbench.db'), dir);
    schedulerB = new Scheduler(second, schedulerConfig(dir), { executors: { claude: executor } });
    const summary = schedulerB.reconcile({ replay: false, reason: 'simulated crash' });

    assert.ok(summary.interrupted_runs.includes(created.run_id));
    assert.equal(second.getRun(created.run_id).state, 'INTERRUPTED');
    assert.equal(second.getTask(created.task_id).state, 'FAILED');
    assert.equal(second.listRunsForTask(created.task_id).length, 1,
      'recovery never creates a second attempt for the same task');
    const recovered = second.listRunEvents(created.run_id).filter((row) => row.kind === 'recovered');
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].to_state, 'INTERRUPTED');
    // The task FAILED projection is itself a run event, so the restart's task
    // state change is traceable even though _reconcileRuns() settled the Run
    // first.
    const taskStates = second.listRunEvents(created.run_id)
      .filter((row) => row.task_state === 'FAILED');
    assert.ok(taskStates.length >= 1, 'run_events records the task FAILED projection');
  } finally {
    if (schedulerA) schedulerA.running.clear();
    if (schedulerB) schedulerB.running.clear();
    cleanup(dir, first, second);
  }
});

test('1.4: a timeout is TIMED_OUT on the Run while the task stays FAILED', async () => {
  const dir = tempDir('run-timeout-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, { taskTimeoutMs: 20 }), {
      executors: { claude: executor }
    });
    const created = scheduler.createTask({
      agent: 'claude', prompt: 'hang', cwd: dir, timeoutMs: 1000
    });
    await wait(1200);
    const run = store.getRun(created.run_id);
    assert.equal(run.state, 'TIMED_OUT');
    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.blocker, 'tooling');
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// Q-C — CANCELLING persistence
// ---------------------------------------------------------------------------
test('Q-C: CANCELLING is persisted and settled after a restart instead of becoming FAILED', async () => {
  const dir = tempDir('run-cancelling-');
  let first = null;
  let second = null;
  let schedulerA = null;
  let schedulerB = null;
  try {
    first = new Store(join(dir, 'workbench.db'), dir);
    schedulerA = new Scheduler(first, schedulerConfig(dir), {
      executors: {
        claude: {
          start() {
            return {
              pid: null,
              // Never resolves: the confirmation is still in flight when we
              // simulate the engine dying.
              cancel: () => new Promise(() => {})
            };
          }
        }
      }
    });
    const created = schedulerA.createTask({ agent: 'claude', prompt: 'cancel me', cwd: dir });

    const response = schedulerA.cancel(created.task_id);
    assert.equal(response.status, 'CANCELLING');
    const persisted = first.getTask(created.task_id);
    assert.equal(persisted.state, 'CANCELLING');
    assert.equal(persisted.process_state, 'cancelling');
    assert.ok(first.listRunEvents(created.run_id)
      .some((row) => row.kind === 'cancel_requested'),
    'the Run records the cancellation request');

    // Crash while the kill is unconfirmed.
    stopTimers(schedulerA);

    second = new Store(join(dir, 'workbench.db'), dir);
    schedulerB = new Scheduler(second, schedulerConfig(dir), {
      executors: { claude: { start() { return { pid: null, cancel: async () => ({ ok: true }) }; } } }
    });
    const summary = schedulerB.reconcile({ replay: false, reason: 'restart during cancel' });
    assert.ok(summary.cancelling_tasks.includes(created.task_id));
    assert.notEqual(second.getTask(created.task_id).state, 'FAILED',
      'a persisted cancellation is not rewritten to FAILED by a restart');

    await schedulerB.recoverySettled();
    assert.equal(second.getTask(created.task_id).state, 'CANCELLED');
    assert.equal(second.getTask(created.task_id).process_state, 'cancelled');
    assert.equal(second.getRun(created.run_id).state, 'CANCELLED');
    assert.equal(second.listRunsForTask(created.task_id).length, 1);
  } finally {
    if (schedulerA) schedulerA.running.clear();
    if (schedulerB) schedulerB.running.clear();
    cleanup(dir, first, second);
  }
});

test('Q-C: graceful shutdown preserves CANCELLING for the next start', () => {
  const dir = tempDir('run-cancelling-shutdown-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    scheduler = new Scheduler(store, schedulerConfig(dir), {
      executors: {
        claude: {
          start() { return { pid: null, cancel: () => new Promise(() => {}) }; }
        }
      }
    });
    const created = scheduler.createTask({ agent: 'claude', prompt: 'cancel me', cwd: dir });
    scheduler.cancel(created.task_id);
    assert.equal(store.getTask(created.task_id).state, 'CANCELLING');

    const summary = scheduler.shutdown({ reason: 'service shutdown' });
    assert.ok(summary.cancelling_tasks.includes(created.task_id));
    assert.equal(summary.failed_tasks.includes(created.task_id), false);
    assert.equal(store.getTask(created.task_id).state, 'CANCELLING');
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// Q-B — stop_unverified origin visibility
// ---------------------------------------------------------------------------
test('Q-B: stop_unverified immediately marks the origin message 结论未送达', async () => {
  const dir = tempDir('run-unreported-');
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
      body: '请处理并回报', mentions: ['claude']
    });

    scheduler = new Scheduler(store, services.config, {
      executors: {
        claude: {
          start() {
            return {
              pid: 424244,
              cancel: async () => ({ ok: false, reason: 'taskkill exit 5: Access denied' })
            };
          }
        }
      }
    });
    scheduler.messages = messages;

    const created = scheduler.createTask({ agent: 'claude', prompt: 'work', cwd: dir, chatId });
    store.setTaskThread(created.task_id, `chat:${chatId}`, origin.message_id);
    store.updateDelivery(origin.message_id, 'claude', { status: 'delivered', task_id: created.task_id });

    assert.equal(scheduler.cancel(created.task_id).status, 'CANCELLING');
    // attempt 1, 500ms backoff, attempt 2, freeze — poll instead of a fixed wait.
    assert.ok(
      await waitForCondition(() => store.getTask(created.task_id).state === 'BLOCKED'),
      'cancel confirmation settles to BLOCKED under parallel load'
    );

    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'BLOCKED');
    assert.equal(task.blocker, 'stop_unverified');
    const run = store.getRun(created.run_id);
    assert.equal(Number(run.stop_unverified), 1);
    assert.equal(run.state, 'RUNNING', 'stop_unverified is a flag, not a Run state');

    const message = store.getMessage(origin.message_id);
    assert.equal(message.status, 'failed');
    assert.match(message.error, /结论未送达/);
    assert.match(store.getLogs(created.task_id).map((row) => row.line).join('\n'),
      /marked 结论未送达/);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, services?.store);
  }
});

// ---------------------------------------------------------------------------
// 1.6 — per-task worktrees
// ---------------------------------------------------------------------------
test('1.6: concurrent tasks write isolated worktrees, then harvest and clean up', () => {
  const dir = tempDir('run-worktree-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      maxParallel: 2,
      taskWorktrees: true,
      worktreeBase: repo,
      worktreeRoot: join(dir, 'worktrees')
    }), { executors: { claude: executor } });

    const a = scheduler.createTask({ agent: 'claude', prompt: 'task A' });
    const b = scheduler.createTask({ agent: 'claude', prompt: 'task B' });

    const taskA = store.getTask(a.task_id);
    const taskB = store.getTask(b.task_id);
    assert.equal(a.workspace, 'worktree');
    assert.equal(b.workspace, 'worktree');
    assert.notEqual(taskA.cwd, taskB.cwd, 'each task has its own worktree');
    assert.ok(taskA.cwd.startsWith(join(dir, 'worktrees')));
    assert.ok(existsSync(taskA.cwd) && existsSync(taskB.cwd));

    // Distinct files keep this test focused on isolation + clean harvest; the
    // overlapping-edit case is the deliberate conflict path covered by the
    // Phase 3.1 suite.
    writeFileSync(join(taskA.cwd, 'a.txt'), 'A\n', 'utf8');
    writeFileSync(join(taskB.cwd, 'b.txt'), 'B\n', 'utf8');
    assert.equal(readFileSync(join(taskA.cwd, 'a.txt'), 'utf8'), 'A\n');
    assert.equal(readFileSync(join(taskB.cwd, 'b.txt'), 'utf8'), 'B\n');
    assert.equal(existsSync(join(taskA.cwd, 'b.txt')), false,
      'task A cannot see task B worktree edits');
    assert.equal(existsSync(join(taskB.cwd, 'a.txt')), false,
      'task B cannot see task A worktree edits');

    for (const created of [a, b]) {
      contexts[created.task_id].setResult({ isError: false, text: `${created.task_id} done` });
      contexts[created.task_id].exit({ code: 0, signal: null });
    }
    assert.equal(store.getTask(a.task_id).state, 'COMPLETED');
    assert.equal(store.getTask(b.task_id).state, 'COMPLETED');
    assert.equal(existsSync(taskA.cwd), false, 'worktree A removed after harvest');
    assert.equal(existsSync(taskB.cwd), false, 'worktree B removed after harvest');
    // Phase 3.1: both results were harvested into the main working tree.
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'A\n');
    assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), 'B\n');
    const listed = runGit(repo, ['worktree', 'list', '--porcelain']);
    assert.equal(listed.includes(taskA.cwd), false);
    assert.equal(listed.includes(taskB.cwd), false);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('1.6: a non-git base falls back to the shared workspace and records why', () => {
  const dir = tempDir('run-worktree-fallback-');
  let store = null;
  let scheduler = null;
  try {
    const notRepo = join(dir, 'not-a-repo');
    mkdirSync(notRepo, { recursive: true });
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      taskWorktrees: true,
      worktreeBase: notRepo,
      worktreeRoot: join(dir, 'worktrees')
    }), { executors: { claude: executor } });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'fallback' });
    const run = store.getRun(created.run_id);
    assert.equal(run.workspace_mode, 'shared');
    assert.equal(created.workspace, 'shared');
    assert.equal(store.getTask(created.task_id).cwd, dir);
    assert.match(store.getLogs(created.task_id).map((row) => row.line).join('\n'),
      /worktree unavailable .*not a git repository/);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('1.6: resolveFollowupCwd does not inherit a removed task worktree', () => {
  const dir = tempDir('run-worktree-followup-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      taskWorktrees: true,
      worktreeBase: join(dir, 'not-a-repo'),
      worktreeRoot: join(dir, 'worktrees')
    }), { executors: { claude: { start() { return { pid: null, cancel: async () => ({ ok: true }) }; } } } });

    assert.equal(scheduler.resolveFollowupCwd({ cwd: join(dir, 'worktrees', 'dead-task') }), undefined);
    assert.equal(scheduler.resolveFollowupCwd({ cwd: join(dir, 'somewhere-else') }),
      join(dir, 'somewhere-else'));
    assert.equal(scheduler.resolveFollowupCwd(null), undefined);
  } finally {
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});