import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { makeConfig, tempDir } from './helpers.js';

// Phase 1 fix card (2026-11-27): 1.6 B1/B2/B3, E1, decision ① (blocked
// blocker), decision ② (session lease + setSessionId sessions sync), plus
// targeted coverage for E3/E4.

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await wait(25);
  }
  return predicate();
}

function schedulerConfig(dir, overrides = {}) {
  return makeConfig(dir, {
    maxParallel: 2,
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
  writeFileSync(join(repo, 'shared.txt'), 'base\n', 'utf8');
  runGit(repo, ['add', 'shared.txt']);
  runGit(repo, ['commit', '-q', '-m', 'base']);
  return repo;
}

function fakeExecutor({ images = ['node'], cancel = async () => ({ ok: true, method: 'no-pid' }) } = {}) {
  const contexts = {};
  return {
    contexts,
    executor: {
      start(task, ctx) {
        contexts[task.id] = ctx;
        return { pid: null, images, cancel };
      }
    }
  };
}

// ---------------------------------------------------------------------------
// B1 — worktrees default OFF; a default task runs in the shared workspace and
// its artifacts survive finish().
// ---------------------------------------------------------------------------
test('B1: production config defaults taskWorktrees to false (worktrees off)', () => {
  const script = "import { config } from './src/config.js';"
    + "process.stdout.write('RESULT:' + JSON.stringify({ taskWorktrees: config.taskWorktrees }) + '\\n');";
  const env = {
    ...process.env,
    MCP_BEARER_TOKEN: 'test-master-token-0123456789abcdef0123456789',
    MCP_HUMAN_TOKEN: 'test-human-token-0123456789abcdef0123456789',
    MCP_MUSE_TOKEN: 'test-muse-token-0123456789abcdef0123456789',
    // Empty string makes boolEnv fall back to the built-in default, and
    // applyEnv() will not overwrite an already-present key. This isolates the
    // assertion from whatever engine.env says on this machine.
    WORKBENCH_TASK_WORKTREES: ''
  };
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(), env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(result.status, 0, result.stderr);
  const line = String(result.stdout).split(/\r?\n/).find((row) => row.startsWith('RESULT:'));
  assert.ok(line, `no RESULT line in: ${result.stdout}`);
  assert.equal(JSON.parse(line.slice('RESULT:'.length)).taskWorktrees, false);
});

test('B1: default (worktrees off) runs in the shared workspace and keeps artifacts', () => {
  const dir = tempDir('b1-shared-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir), { executors: { claude: executor } });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'write an artifact' });
    assert.equal(created.workspace, 'shared');
    const task = store.getTask(created.task_id);
    assert.equal(task.cwd, dir, 'no cwd -> configured executorWorkspace');
    const artifact = join(task.cwd, 'artifact.txt');
    writeFileSync(artifact, 'kept\n', 'utf8');

    contexts[created.task_id].setResult({ isError: false, text: 'done' });
    contexts[created.task_id].exit({ code: 0, signal: null });

    assert.equal(store.getTask(created.task_id).state, 'COMPLETED');
    assert.equal(existsSync(artifact), true, 'shared-workspace artifact survives finish()');
    assert.equal(store.getRun(created.run_id).worktree_path, null);
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// B2 — an explicit cwd is always honoured, including the default directory.
// ---------------------------------------------------------------------------
test('B2: explicit cwd equal to executorWorkspace/root stays explicit (not a worktree)', () => {
  const dir = tempDir('b2-explicit-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    const config = schedulerConfig(dir, {
      taskWorktrees: true,
      worktreeBase: repo,
      worktreeRoot: join(dir, 'worktrees')
    });
    scheduler = new Scheduler(store, config, { executors: { claude: executor } });

    // Requested cwd == executorWorkspace (dir), worktrees enabled.
    const a = scheduler.createTask({ agent: 'claude', prompt: 'explicit workspace', cwd: dir });
    assert.equal(a.workspace, 'explicit');
    assert.equal(store.getTask(a.task_id).cwd, dir);
    assert.equal(store.getRun(a.run_id).workspace_mode, 'explicit');

    // Requested cwd == config.root (the repo root in tests), worktrees enabled.
    const b = scheduler.createTask({ agent: 'claude', prompt: 'explicit root', cwd: config.root });
    assert.equal(b.workspace, 'explicit');
    assert.equal(store.getTask(b.task_id).cwd, config.root);

    for (const created of [a, b]) {
      contexts[created.task_id].setResult({ isError: false, text: 'done' });
      contexts[created.task_id].exit({ code: 0, signal: null });
    }
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// B3 — a rerun of a task whose worktree was deleted reallocates; it does not
// throw "cwd does not exist". Attempt 2 and parent_run_id record the lineage.
// ---------------------------------------------------------------------------
test('B3: rerun with a deleted worktree cwd reallocates and records attempt 2', () => {
  const dir = tempDir('b3-retry-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      taskWorktrees: true,
      worktreeBase: repo,
      worktreeRoot: join(dir, 'worktrees')
    }), { executors: { claude: executor } });

    const first = scheduler.createTask({ agent: 'claude', prompt: 'original' });
    const firstTask = store.getTask(first.task_id);
    const oldCwd = firstTask.cwd;
    assert.equal(first.workspace, 'worktree');
    assert.ok(existsSync(oldCwd));

    contexts[first.task_id].setResult({ isError: false, text: 'first done' });
    contexts[first.task_id].exit({ code: 0, signal: null });
    assert.equal(existsSync(oldCwd), false, 'worktree removed at finish');

    // GUI retry replays task_status.cwd verbatim.
    const retried = scheduler.createTask({ agent: 'claude', prompt: 'original', cwd: oldCwd });
    const retriedTask = store.getTask(retried.task_id);
    assert.notEqual(retriedTask.cwd, oldCwd, 'stale worktree path is not reused');
    assert.equal(retried.workspace, 'worktree');
    assert.ok(existsSync(retriedTask.cwd));

    const retriedRun = store.getRun(retried.run_id);
    assert.equal(retriedRun.attempt, 2);
    assert.equal(retriedRun.parent_run_id, first.run_id);
    assert.equal(retriedRun.idempotency_key, `task:${retried.task_id}:attempt:2`);

    const logs = store.getLogs(retried.task_id).map((row) => row.line).join('\n');
    assert.match(logs, /stale worktree cwd .* no longer exists; reallocated workspace=worktree/);

    contexts[retried.task_id].setResult({ isError: false, text: 'retry done' });
    contexts[retried.task_id].exit({ code: 0, signal: null });
    assert.equal(store.getTask(retried.task_id).state, 'COMPLETED');
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// E1 — restart recovery never blind-kills a PID; it needs persisted images.
// ---------------------------------------------------------------------------
function seedCancellingTask(store, { pid = 999999, images = null } = {}) {
  const now = new Date().toISOString();
  const taskId = randomUUID();
  const runId = randomUUID();
  store.insertTask({
    id: taskId,
    session_id: `session-${taskId}`,
    agent: 'claude',
    cwd: process.cwd(),
    prompt: 'was cancelling',
    state: 'CANCELLING',
    process_state: 'cancelling',
    turn_state: 'none',
    created_at: now,
    updated_at: now,
    last_activity_at: now,
    timeout_ms: 600000,
    stale_after_ms: 600000,
    resume: 0,
    pid
  });
  store.insertRun({
    run_id: runId,
    task_id: taskId,
    agent: 'claude',
    attempt: 1,
    state: 'RUNNING',
    session_id: `session-${taskId}`,
    cwd: process.cwd(),
    workspace_mode: 'shared',
    process_images_json: images ? JSON.stringify(images) : null,
    idempotency_key: `task:${taskId}:attempt:1`,
    created_at: now,
    updated_at: now
  });
  return { taskId, runId };
}

test('E1: a persisted CANCELLING task without process identity is frozen, not blind-killed', async () => {
  const dir = tempDir('e1-no-identity-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    scheduler = new Scheduler(store, schedulerConfig(dir), { executors: {} });
    const { taskId, runId } = seedCancellingTask(store, { images: null });

    await scheduler.reconcile({ replay: false, reason: 'test' });
    await scheduler.recoverySettled();

    const task = store.getTask(taskId);
    assert.equal(task.state, 'BLOCKED');
    assert.equal(task.blocker, 'stop_unverified');
    assert.equal(store.getRun(runId).stop_unverified, 1);
    const logs = store.getLogs(taskId).map((row) => row.line).join('\n');
    assert.match(logs, /no persisted process identity; refusing to kill a possibly reused PID/);
  } finally {
    cleanup(dir, store);
  }
});

test('E1: with persisted identity, an already-exited PID settles the cancellation', async () => {
  const dir = tempDir('e1-with-identity-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    scheduler = new Scheduler(store, schedulerConfig(dir), { executors: {} });
    const { taskId, runId } = seedCancellingTask(store, { images: ['node'] });

    await scheduler.reconcile({ replay: false, reason: 'test' });
    await scheduler.recoverySettled();

    assert.equal(store.getTask(taskId).state, 'CANCELLED');
    assert.equal(store.getRun(runId).state, 'CANCELLED');
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// Decision ① — status=blocked lands FAILED with a dedicated blocker; a plain
// failed status keeps blocker=null so the two are distinguishable.
// ---------------------------------------------------------------------------
test('decision 1: status=blocked -> FAILED/agent_blocked, result_json keeps status+files', () => {
  const dir = tempDir('blocked-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir), { executors: { claude: executor } });

    const blocked = scheduler.createTask({ agent: 'claude', prompt: 'blocked', cwd: dir });
    contexts[blocked.task_id].setResult({
      isError: true, text: 'I need input', status: 'blocked', files: ['notes.md']
    });
    contexts[blocked.task_id].exit({ code: 0, signal: null });

    const blockedTask = store.getTask(blocked.task_id);
    assert.equal(blockedTask.state, 'FAILED');
    assert.equal(blockedTask.blocker, 'agent_blocked');
    const result = JSON.parse(store.getRun(blocked.run_id).result_json);
    assert.deepEqual(result, { summary: 'I need input', status: 'blocked', files: ['notes.md'] });

    const failed = scheduler.createTask({ agent: 'claude', prompt: 'failed', cwd: dir });
    contexts[failed.task_id].setResult({ isError: true, text: 'it broke', status: 'failed', files: [] });
    contexts[failed.task_id].exit({ code: 0, signal: null });
    const failedTask = store.getTask(failed.task_id);
    assert.equal(failedTask.state, 'FAILED');
    assert.equal(failedTask.blocker, null, 'plain failure stays distinguishable from agent_blocked');
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// Decision ② / R10 — one active Run per session + setSessionId syncs sessions.
// ---------------------------------------------------------------------------
test('decision 2: a second task in the same session waits for the active Run', () => {
  const dir = tempDir('session-lease-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, { maxParallel: 4 }), {
      executors: { claude: executor }
    });

    const first = scheduler.createTask({ agent: 'claude', prompt: 'first' });
    assert.equal(store.getRun(first.run_id).state, 'RUNNING');

    const second = scheduler.createTask({
      agent: 'claude', prompt: 'second', sessionId: first.session_id
    });
    assert.equal(store.getRun(second.run_id).state, 'QUEUED', 'session lease holds the second Run');
    assert.equal(store.getTask(second.task_id).state, 'PENDING');
    assert.match(store.getLogs(second.task_id).map((row) => row.line).join('\n'),
      /already has an active run; task stays queued/);

    contexts[first.task_id].setResult({ isError: false, text: 'first done' });
    contexts[first.task_id].exit({ code: 0, signal: null });

    assert.equal(store.getRun(second.run_id).state, 'RUNNING', 'second Run launches after the first settles');

    contexts[second.task_id].setResult({ isError: false, text: 'second done' });
    contexts[second.task_id].exit({ code: 0, signal: null });
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('R10: setSessionId creates/refreshes the sessions row', () => {
  const dir = tempDir('session-row-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir), { executors: { claude: executor } });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'resume me', cwd: dir });
    const realSession = 'claude-real-session-xyz';
    contexts[created.task_id].setSessionId(realSession);

    assert.equal(store.getTask(created.task_id).session_id, realSession);
    const session = store.getSession(realSession);
    assert.ok(session, 'sessions row exists for the executor-reported id');
    assert.equal(session.agent, 'claude');

    contexts[created.task_id].setResult({ isError: false, text: 'done' });
    contexts[created.task_id].exit({ code: 0, signal: null });
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// E3 — timeout waits for the kill confirmation before removing the worktree.
// ---------------------------------------------------------------------------
test('E3: timeout with an unconfirmed kill freezes instead of deleting the worktree', async () => {
  const dir = tempDir('e3-timeout-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = fakeExecutor({
      cancel: async () => ({ ok: false, reason: 'taskkill denied' })
    });
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      taskWorktrees: true,
      worktreeBase: repo,
      worktreeRoot: join(dir, 'worktrees')
    }), { executors: { claude: executor } });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'hang', timeoutMs: 1000 });
    const worktree = store.getTask(created.task_id).cwd;
    assert.ok(existsSync(worktree));

    const settled = await waitFor(() => {
      const task = store.getTask(created.task_id);
      return task.state === 'BLOCKED' ? task : null;
    }, 4000);
    assert.ok(settled, 'timeout froze the task');
    assert.equal(settled.blocker, 'stop_unverified');
    assert.equal(existsSync(worktree), true, 'worktree is kept while the kill is unconfirmed');
    const run = store.getRun(created.run_id);
    assert.equal(run.stop_unverified, 1);
    assert.match(run.stop_reason, /timeout/);
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// E4 — the last-resort launch-slot path still records a task_state event.
// ---------------------------------------------------------------------------
test('E4: _abandonLaunchSlot records the FAILED projection in run_events', () => {
  const dir = tempDir('e4-abandon-');
  let store = null;
  let scheduler = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir), { executors: { claude: executor } });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'abandon me' });
    scheduler._abandonLaunchSlot(created.task_id, new Error('boom'));

    assert.equal(store.getTask(created.task_id).state, 'FAILED');
    const events = store.listRunEvents(created.run_id);
    assert.ok(events.some((row) =>
      row.kind === 'task_state' && row.task_state === 'FAILED'
      && String(row.detail_json || '').includes('launch abandoned')));
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});