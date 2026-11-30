import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { makeConfig, tempDir } from './helpers.js';

// Phase 3.1 (Q4=C, full version): worktrees are the default, a completed task's
// result is harvested into the main workspace before cleanup, overlapping
// writes fail visibly instead of overwriting, and SharedWrite / non-Git work
// degrades to a single global write slot serialised through the existing 2.3
// queue.

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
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

function fakeExecutor() {
  const contexts = {};
  return {
    contexts,
    executor: {
      start(task, ctx) {
        contexts[task.id] = ctx;
        return { pid: null, cancel: async () => ({ ok: true, method: 'no-pid' }) };
      }
    }
  };
}

function complete(contexts, taskId, text = 'done') {
  contexts[taskId].setResult({ isError: false, text });
  contexts[taskId].exit({ code: 0, signal: null });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 25));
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
  // Keep line endings stable across the worktree and the main checkout so a
  // harvested patch is byte-identical regardless of the machine's global
  // core.autocrlf.
  runGit(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'shared.txt'), 'base\n', 'utf8');
  writeFileSync(join(repo, 'remove.txt'), 'remove me\n', 'utf8');
  runGit(repo, ['add', 'shared.txt', 'remove.txt']);
  runGit(repo, ['commit', '-q', '-m', 'base']);
  return repo;
}

// ---------------------------------------------------------------------------
// Default isolation
// ---------------------------------------------------------------------------
test('3.1: an undefined taskWorktrees config defaults to isolated worktrees', () => {
  const dir = tempDir('p31-default-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    // `undefined` (not `false`) models "the built-in default", which 3.1 flips
    // to ON. makeConfig's own false value is overwritten here on purpose.
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      maxParallel: 2,
      taskWorktrees: undefined,
      worktreeBase: repo,
      worktreeRoot: join(dir, 'worktrees')
    }), { executors: { claude: executor } });

    const a = scheduler.createTask({ agent: 'claude', prompt: 'task A' });
    const b = scheduler.createTask({ agent: 'claude', prompt: 'task B' });

    assert.equal(a.workspace, 'worktree');
    assert.equal(b.workspace, 'worktree');
    const taskA = store.getTask(a.task_id);
    const taskB = store.getTask(b.task_id);
    assert.notEqual(taskA.cwd, taskB.cwd, 'each task has its own worktree');
    assert.ok(existsSync(taskA.cwd) && existsSync(taskB.cwd));

    writeFileSync(join(taskA.cwd, 'a.txt'), 'A\n', 'utf8');
    writeFileSync(join(taskB.cwd, 'b.txt'), 'B\n', 'utf8');
    assert.equal(existsSync(join(taskA.cwd, 'b.txt')), false);
    assert.equal(existsSync(join(taskB.cwd, 'a.txt')), false);

    complete(contexts, a.task_id);
    complete(contexts, b.task_id);
    assert.equal(store.getTask(a.task_id).state, 'COMPLETED');
    assert.equal(store.getTask(b.task_id).state, 'COMPLETED');
    assert.equal(existsSync(taskA.cwd), false);
    assert.equal(existsSync(taskB.cwd), false);
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// Harvest / merge
// ---------------------------------------------------------------------------
test('3.1: a completed worktree is harvested into the main workspace before cleanup', () => {
  const dir = tempDir('p31-harvest-');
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

    const created = scheduler.createTask({ agent: 'claude', prompt: 'edit files' });
    const worktree = store.getTask(created.task_id).cwd;
    assert.equal(created.workspace, 'worktree');

    writeFileSync(join(worktree, 'new.txt'), 'harvested\n', 'utf8');
    writeFileSync(join(worktree, 'shared.txt'), 'changed\n', 'utf8');
    rmSync(join(worktree, 'remove.txt')); // deletion is harvested too
    complete(contexts, created.task_id);

    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'COMPLETED');
    assert.equal(existsSync(worktree), false, 'worktree removed only after harvest');
    assert.equal(readFileSync(join(repo, 'new.txt'), 'utf8'), 'harvested\n');
    assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'changed\n');
    assert.equal(existsSync(join(repo, 'remove.txt')), false, 'deletions are harvested');

    const merge = store.listRunEvents(created.run_id)
      .filter((row) => row.kind === 'workspace_merge');
    assert.equal(merge.length, 1);
    const detail = JSON.parse(merge[0].detail_json);
    assert.equal(detail.ok, true);
    assert.deepEqual(detail.files.sort(), ['new.txt', 'remove.txt', 'shared.txt']);
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('3.1: a harvest conflict fails the task visibly and keeps the worktree', () => {
  const dir = tempDir('p31-conflict-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    // The main workspace already holds an uncommitted edit to the same file.
    writeFileSync(join(repo, 'shared.txt'), 'main-local\n', 'utf8');

    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      taskWorktrees: true,
      worktreeBase: repo,
      worktreeRoot: join(dir, 'worktrees')
    }), { executors: { claude: executor } });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'conflicting edit' });
    const worktree = store.getTask(created.task_id).cwd;
    writeFileSync(join(worktree, 'shared.txt'), 'agent\n', 'utf8');
    complete(contexts, created.task_id);

    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.blocker, 'workspace_merge');
    assert.equal(existsSync(worktree), true, 'conflicting worktree is kept for manual merge');
    assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'main-local\n',
      'the main workspace is never silently overwritten');
    assert.equal(store.getRun(created.run_id).state, 'FAILED');
    assert.match(store.getRun(created.run_id).error, /worktree merge failed/);

    const logs = store.getLogs(created.task_id).map((row) => row.line).join('\n');
    assert.match(logs, /worktree harvest failed \(conflict\)/);
    assert.match(logs, /worktree kept for inspection/);

    const merge = store.listRunEvents(created.run_id)
      .filter((row) => row.kind === 'workspace_merge');
    assert.equal(merge.length, 1);
    const detail = JSON.parse(merge[0].detail_json);
    assert.equal(detail.ok, false);
    assert.equal(detail.conflict, true);
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// SharedWrite / non-Git: one global write Run at a time
// ---------------------------------------------------------------------------
test('3.1: SharedWrite serialises write Runs through the existing queue', () => {
  const dir = tempDir('p31-shared-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      maxParallel: 3,
      taskWorktrees: true,
      worktreeBase: repo,
      worktreeRoot: join(dir, 'worktrees')
    }), { executors: { claude: executor } });

    const sharedA = scheduler.createTask({ agent: 'claude', prompt: 'shared A', workspaceMode: 'shared' });
    assert.equal(sharedA.workspace, 'shared');
    assert.equal(sharedA.workspace_exclusive, true);
    assert.equal(store.getRun(sharedA.run_id).workspace_exclusive, 1);

    // A normal worktree task is isolated and is not blocked by the write slot.
    const isolated = scheduler.createTask({ agent: 'claude', prompt: 'isolated' });
    assert.equal(isolated.workspace, 'worktree');
    assert.equal(store.getRun(isolated.run_id).state, 'RUNNING');

    // A second shared-write task must wait for sharedA.
    const sharedB = scheduler.createTask({ agent: 'claude', prompt: 'shared B', workspaceMode: 'shared' });
    assert.equal(store.getTask(sharedB.task_id).state, 'PENDING');
    assert.equal(store.getRun(sharedB.run_id).state, 'QUEUED');
    assert.match(store.getLogs(sharedB.task_id).map((row) => row.line).join('\n'),
      /global write slot held by task .*; task stays queued/);
    assert.equal(
      scheduler.statusPayload(store.getTask(sharedB.task_id)).queue.pending_reason,
      'write_slot'
    );

    // Completing the owner releases the slot; the queued write Run starts.
    complete(contexts, sharedA.task_id);
    assert.equal(store.getRun(sharedB.run_id).state, 'RUNNING');
    assert.match(store.getLogs(sharedB.task_id).map((row) => row.line).join('\n'),
      /global write slot released; starting task/);

    complete(contexts, sharedB.task_id);
    complete(contexts, isolated.task_id);
    assert.equal(store.getTask(sharedA.task_id).state, 'COMPLETED');
    assert.equal(store.getTask(sharedB.task_id).state, 'COMPLETED');
    assert.equal(store.getTask(isolated.task_id).state, 'COMPLETED');
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

test('3.1: a non-Git base degrades to the exclusive shared write slot', () => {
  const dir = tempDir('p31-nongit-');
  let store = null;
  let scheduler = null;
  try {
    const notRepo = join(dir, 'not-a-repo');
    mkdirSync(notRepo, { recursive: true });
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, schedulerConfig(dir, {
      maxParallel: 2,
      taskWorktrees: true,
      worktreeBase: notRepo,
      worktreeRoot: join(dir, 'worktrees')
    }), { executors: { claude: executor } });

    const a = scheduler.createTask({ agent: 'claude', prompt: 'first write' });
    const b = scheduler.createTask({ agent: 'claude', prompt: 'second write' });

    assert.equal(a.workspace, 'shared');
    assert.equal(store.getRun(a.run_id).workspace_exclusive, 1);
    assert.match(store.getLogs(a.task_id).map((row) => row.line).join('\n'),
      /worktree unavailable .*not a git repository/);
    assert.equal(store.getTask(b.task_id).state, 'PENDING', 'second shared write waits');
    assert.equal(
      scheduler.statusPayload(store.getTask(b.task_id)).queue.pending_reason,
      'write_slot'
    );

    complete(contexts, a.task_id);
    assert.equal(store.getRun(b.run_id).state, 'RUNNING');
    complete(contexts, b.task_id);
    assert.equal(store.getTask(a.task_id).state, 'COMPLETED');
    assert.equal(store.getTask(b.task_id).state, 'COMPLETED');
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// Cleanup policy
// ---------------------------------------------------------------------------
test('3.1: a failed worktree task keeps its worktree; a cancelled task cleans it', async () => {
  const dir = tempDir('p31-cleanup-');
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

    // Failure: exit non-zero with no result -> FAILED, worktree kept.
    const failed = scheduler.createTask({ agent: 'claude', prompt: 'fail me' });
    const failedWorktree = store.getTask(failed.task_id).cwd;
    contexts[failed.task_id].exit({ code: 1, signal: null });
    assert.equal(store.getTask(failed.task_id).state, 'FAILED');
    assert.equal(existsSync(failedWorktree), true, 'failed worktree kept for inspection');
    assert.match(store.getLogs(failed.task_id).map((row) => row.line).join('\n'),
      /worktree kept for inspection/);

    // Cancel: the executor confirms the kill -> CANCELLED, worktree cleaned.
    const cancelled = scheduler.createTask({ agent: 'claude', prompt: 'cancel me' });
    const cancelledWorktree = store.getTask(cancelled.task_id).cwd;
    const response = scheduler.cancel(cancelled.task_id);
    assert.equal(response.status, 'CANCELLING');
    // Cancellation is confirmed asynchronously, then finish() cleans the
    // worktree because no agent result needs to be recovered.
    const settled = await waitFor(() => store.getTask(cancelled.task_id).state === 'CANCELLED');
    assert.ok(settled, 'cancel is confirmed and the task settles CANCELLED');
    assert.equal(existsSync(cancelledWorktree), false, 'cancelled worktree is cleaned');
  } finally {
    stopTimers(scheduler);
    try { scheduler?.shutdown(); } catch { /* ignore */ }
    cleanup(dir, store);
  }
});