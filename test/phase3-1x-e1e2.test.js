import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { createTaskWorktree, harvestTaskWorktree } from '../src/worktree.js';
import { makeConfig, tempDir } from './helpers.js';

// Phase 3.1.x: E-1 (restart recovery must not silently delete an unharvested
// worktree) and E-2 option ② (harvest auto-commits to harvest/<taskId>, and a
// dependent task's worktree starts from its dependency's harvest commit).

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
  for (const entry of scheduler?.running?.values() ?? []) {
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

function workspaceConfig(dir, repo, overrides = {}) {
  return schedulerConfig(dir, {
    taskWorktrees: true,
    worktreeBase: repo,
    worktreeRoot: join(dir, 'worktrees'),
    ...overrides
  });
}

// ---------------------------------------------------------------------------
// E-2: harvest branch creation and recording
// ---------------------------------------------------------------------------
test('3.1.x E-2: a completed harvest creates harvest/<taskId> and records it', () => {
  const dir = tempDir('p31x-branch-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, workspaceConfig(dir, repo), { executors: { claude: executor } });

    const created = scheduler.createTask({ agent: 'claude', prompt: 'harvest me' });
    const worktree = store.getTask(created.task_id).cwd;
    writeFileSync(join(worktree, 'new.txt'), 'harvested\n', 'utf8');
    writeFileSync(join(worktree, 'shared.txt'), 'changed\n', 'utf8');
    complete(contexts, created.task_id);

    const run = store.getRun(created.run_id);
    const branch = `harvest/${created.task_id}`;
    assert.equal(run.harvest_branch, branch);
    assert.ok(run.harvest_commit);

    // The branch points at the recorded commit, parented by the worktree base.
    assert.equal(runGit(repo, ['rev-parse', branch]).trim(), run.harvest_commit);
    assert.equal(runGit(repo, ['rev-parse', `${branch}^`]).trim(), run.worktree_base_commit);
    assert.equal(runGit(repo, ['show', `${branch}:new.txt`]), 'harvested\n');
    assert.equal(runGit(repo, ['show', `${branch}:shared.txt`]), 'changed\n');

    // The main working tree still receives the uncommitted harvest (3.1
    // semantics unchanged); the branch is additive.
    assert.equal(readFileSync(join(repo, 'new.txt'), 'utf8'), 'harvested\n');
    assert.match(runGit(repo, ['status', '--porcelain']), /new\.txt/);

    const payload = scheduler.statusPayload(store.getTask(created.task_id));
    assert.equal(payload.run.harvest_branch, branch);
    assert.equal(payload.run.harvest_commit, run.harvest_commit);

    const merge = store.listRunEvents(created.run_id)
      .filter((row) => row.kind === 'workspace_merge');
    assert.equal(merge.length, 1);
    const detail = JSON.parse(merge[0].detail_json);
    assert.equal(detail.ok, true);
    assert.equal(detail.branch, branch);
    assert.equal(detail.commit, run.harvest_commit);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.1.x E-2: re-harvest is idempotent and does not duplicate branch commits', () => {
  const dir = tempDir('p31x-idem-');
  try {
    const repo = makeTempRepo(dir);
    const worktreeRoot = join(dir, 'worktrees');
    const created = createTaskWorktree({
      repoRoot: repo, worktreeRoot, taskId: 'task-idem', baseRef: 'HEAD'
    });
    assert.equal(created.ok, true);
    writeFileSync(join(created.path, 'new.txt'), 'once\n', 'utf8');

    const args = {
      repoRoot: repo,
      worktreePath: created.path,
      baseCommit: created.base_commit,
      harvestBranch: 'harvest/task-idem',
      taskId: 'task-idem'
    };
    const first = harvestTaskWorktree(args);
    assert.equal(first.ok, true);
    assert.equal(first.already_applied, false);
    assert.ok(first.commit);

    const second = harvestTaskWorktree(args);
    assert.equal(second.ok, true, 're-harvest must not report a fake conflict');
    assert.equal(second.already_applied, true);
    assert.equal(second.commit, first.commit, 'the existing branch commit is reused');

    assert.equal(
      runGit(repo, ['rev-list', '--count', `harvest/task-idem`, `^${created.base_commit}`]).trim(),
      '1',
      'exactly one harvest commit on top of the base'
    );
    assert.equal(readFileSync(join(repo, 'new.txt'), 'utf8'), 'once\n');
  } finally {
    cleanup(dir);
  }
});

test('3.1.x E-2: dependent worktrees base on the dependency harvest chain', () => {
  const dir = tempDir('p31x-dep-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, workspaceConfig(dir, repo), { executors: { claude: executor } });

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A' });
    writeFileSync(join(store.getTask(a.task_id).cwd, 'shared.txt'), 'from A\n', 'utf8');
    complete(contexts, a.task_id);
    const aRun = store.getRun(a.run_id);
    assert.equal(store.getTask(a.task_id).state, 'COMPLETED');
    assert.ok(aRun.harvest_commit);

    const b = scheduler.createTask({ agent: 'claude', prompt: 'B', dependsOn: a.task_id });
    assert.equal(b.workspace, 'worktree');
    const bGate = store.getRun(b.run_id);
    assert.equal(bGate.worktree_base_commit, aRun.harvest_commit,
      'B starts from A harvest instead of HEAD');
    assert.equal(readFileSync(join(store.getTask(b.task_id).cwd, 'shared.txt'), 'utf8'), 'from A\n');
    writeFileSync(join(store.getTask(b.task_id).cwd, 'b.txt'), 'B file\n', 'utf8');
    complete(contexts, b.task_id);
    const bRun = store.getRun(b.run_id);
    assert.equal(runGit(repo, ['rev-parse', `harvest/${b.task_id}^`]).trim(), aRun.harvest_commit,
      'B harvest is parented by A harvest');

    // Chain: C sees both A's and B's harvested work.
    const c = scheduler.createTask({ agent: 'claude', prompt: 'C', dependsOn: b.task_id });
    assert.equal(store.getRun(c.run_id).worktree_base_commit, bRun.harvest_commit);
    const cCwd = store.getTask(c.task_id).cwd;
    assert.equal(readFileSync(join(cCwd, 'shared.txt'), 'utf8'), 'from A\n');
    assert.equal(readFileSync(join(cCwd, 'b.txt'), 'utf8'), 'B file\n');
    complete(contexts, c.task_id);
    assert.equal(store.getTask(c.task_id).state, 'COMPLETED');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// E-1: restart recovery
// ---------------------------------------------------------------------------
test('3.1.x E-1: restart recovery harvests an unharvested worktree (probe P1)', async () => {
  const dir = tempDir('p31x-recover-');
  let store = null;
  let scheduler1 = null;
  let scheduler2 = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = fakeExecutor();
    scheduler1 = new Scheduler(store, workspaceConfig(dir, repo), { executors: { claude: executor } });

    const created = scheduler1.createTask({ agent: 'claude', prompt: 'restart me' });
    const worktree = store.getTask(created.task_id).cwd;
    writeFileSync(join(worktree, 'recovered.txt'), 'saved by E-1\n', 'utf8');
    assert.equal(store.getTask(created.task_id).state, 'WORKING');

    // Simulate an engine restart: a new Scheduler instance (new lease owner)
    // reconciles the persisted RUNNING Run.
    stopTimers(scheduler1);
    scheduler2 = new Scheduler(store, workspaceConfig(dir, repo), { executors: { claude: executor } });
    scheduler2.reconcile({ replay: false, reason: 'probe-restart' });
    await scheduler2.recoverySettled();

    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'FAILED', 'the interrupted task still fails');
    assert.equal(task.blocker, 'tooling', 'harvest succeeded, so no merge blocker');
    assert.equal(existsSync(worktree), false, 'the recovered worktree may be cleaned');
    assert.equal(readFileSync(join(repo, 'recovered.txt'), 'utf8'), 'saved by E-1\n',
      'changes are harvested instead of silently deleted');

    const run = store.getRun(created.run_id);
    assert.equal(run.state, 'INTERRUPTED');
    assert.equal(run.harvest_branch, `harvest/${created.task_id}`);
    assert.ok(run.harvest_commit);
    assert.equal(runGit(repo, ['show', `${run.harvest_branch}:recovered.txt`]), 'saved by E-1\n');

    const merge = store.listRunEvents(created.run_id)
      .filter((row) => row.kind === 'workspace_merge');
    assert.equal(merge.length, 1);
    const detail = JSON.parse(merge[0].detail_json);
    assert.equal(detail.ok, true);
    assert.equal(detail.purpose, 'recovery');

    const logs = store.getLogs(created.task_id).map((row) => row.line).join('\n');
    assert.match(logs, /worktree recovery harvest merged/);
    assert.doesNotMatch(logs, /worktree cleaned after probe-restart \(git-worktree-remove\);?$/m);
  } finally {
    stopTimers(scheduler1);
    stopTimers(scheduler2);
    cleanup(dir, store);
  }
});

test('3.1.x E-1: a conflicting recovery harvest keeps the worktree and signals workspace_merge', async () => {
  const dir = tempDir('p31x-recover-conflict-');
  let store = null;
  let scheduler1 = null;
  let scheduler2 = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = fakeExecutor();
    scheduler1 = new Scheduler(store, workspaceConfig(dir, repo), { executors: { claude: executor } });

    const created = scheduler1.createTask({ agent: 'claude', prompt: 'conflict on restart' });
    const worktree = store.getTask(created.task_id).cwd;
    writeFileSync(join(worktree, 'shared.txt'), 'agent\n', 'utf8');
    // The main tree already diverged, so the recovery harvest must conflict.
    writeFileSync(join(repo, 'shared.txt'), 'main-local\n', 'utf8');

    stopTimers(scheduler1);
    scheduler2 = new Scheduler(store, workspaceConfig(dir, repo), { executors: { claude: executor } });
    scheduler2.reconcile({ replay: false, reason: 'probe-restart-conflict' });
    await scheduler2.recoverySettled();

    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.blocker, 'workspace_merge', 'unrecovered work is visible');
    assert.equal(existsSync(worktree), true, 'the worktree is kept for manual merge');
    assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'main-local\n',
      'nothing is silently overwritten');

    const merge = store.listRunEvents(created.run_id)
      .filter((row) => row.kind === 'workspace_merge');
    assert.equal(merge.length, 1);
    const detail = JSON.parse(merge[0].detail_json);
    assert.equal(detail.ok, false);
    assert.equal(detail.retained, true);

    const logs = store.getLogs(created.task_id).map((row) => row.line).join('\n');
    assert.match(logs, /未回收，需人工合并/);
    assert.match(logs, /worktree NOT recovered after probe-restart-conflict/);
  } finally {
    stopTimers(scheduler1);
    stopTimers(scheduler2);
    cleanup(dir, store);
  }
});

test('3.1.x E-1: persisted cancellation recovery harvests before cleaning', async () => {
  const dir = tempDir('p31x-cancel-recover-');
  let store = null;
  let scheduler1 = null;
  let scheduler2 = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor } = fakeExecutor();
    scheduler1 = new Scheduler(store, workspaceConfig(dir, repo), { executors: { claude: executor } });

    const created = scheduler1.createTask({ agent: 'claude', prompt: 'cancel then restart' });
    const worktree = store.getTask(created.task_id).cwd;
    writeFileSync(join(worktree, 'cancelled-work.txt'), 'keep me\n', 'utf8');
    // Persist the Q-C CANCELLING marker exactly as cancel() would, then restart
    // before the kill can be confirmed (no pid -> no-pid settles immediately).
    store.updateTask(created.task_id, { state: 'CANCELLING', process_state: 'cancelling' });

    stopTimers(scheduler1);
    scheduler2 = new Scheduler(store, workspaceConfig(dir, repo), { executors: { claude: executor } });
    scheduler2.reconcile({ replay: false, reason: 'probe-cancel-restart' });
    await scheduler2.recoverySettled();

    assert.equal(store.getTask(created.task_id).state, 'CANCELLED');
    assert.equal(readFileSync(join(repo, 'cancelled-work.txt'), 'utf8'), 'keep me\n');
    assert.equal(existsSync(worktree), false, 'a successful recovery harvest cleans the worktree');

    const merge = store.listRunEvents(created.run_id)
      .filter((row) => row.kind === 'workspace_merge');
    assert.equal(merge.length, 1);
    assert.equal(JSON.parse(merge[0].detail_json).purpose, 'recovery');
  } finally {
    stopTimers(scheduler1);
    stopTimers(scheduler2);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// P7 visibility: without a declared dependency the stale-base conflict stays
// visible and never overwrites the previous harvest.
// ---------------------------------------------------------------------------
test('3.1.x P7: a non-dependent task still fails visibly on a stale harvest base', () => {
  const dir = tempDir('p31x-p7-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, workspaceConfig(dir, repo), { executors: { claude: executor } });

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A' });
    writeFileSync(join(store.getTask(a.task_id).cwd, 'shared.txt'), 'A change\n', 'utf8');
    complete(contexts, a.task_id);
    assert.equal(store.getTask(a.task_id).state, 'COMPLETED');

    // No dependsOn -> HEAD base, so B does not see A's harvested edit.
    const b = scheduler.createTask({ agent: 'claude', prompt: 'B' });
    const bCwd = store.getTask(b.task_id).cwd;
    assert.equal(readFileSync(join(bCwd, 'shared.txt'), 'utf8'), 'base\n');
    writeFileSync(join(bCwd, 'shared.txt'), 'B change\n', 'utf8');
    complete(contexts, b.task_id);

    assert.equal(store.getTask(b.task_id).state, 'FAILED');
    assert.equal(store.getTask(b.task_id).blocker, 'workspace_merge');
    assert.equal(existsSync(bCwd), true, 'conflicting worktree kept');
    assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'A change\n',
      "A's harvested change is not silently overwritten");

    const merge = store.listRunEvents(b.run_id)
      .filter((row) => row.kind === 'workspace_merge');
    assert.equal(merge.length, 1);
    assert.equal(JSON.parse(merge[0].detail_json).ok, false);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});