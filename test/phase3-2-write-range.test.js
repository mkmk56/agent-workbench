import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { MessageService } from '../src/messages.js';
import { registerTools } from '../src/tools.js';
import { normalizeWritePaths } from '../src/write-range.js';
import {
  authMaster, makeConfig, seedTask, StubScheduler, tempDir
} from './helpers.js';

// Phase 3.2: tasks declare write_paths; overlapping ranges must be serialised
// by an explicit dependency, otherwise the plan is rejected (plan time) or the
// task never starts (Run start). SharedWrite tasks own the whole shared
// workspace and participate too. No silent overwrite, ever.

function cleanup(dir, ...stores) {
  for (const store of stores) {
    try { store?.close?.(); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
}

function schedulerConfig(dir, repo, overrides = {}) {
  return makeConfig(dir, {
    maxParallel: 2,
    dshParallel: 1,
    heartbeatMs: 60_000,
    taskTimeoutMs: 60_000,
    staleAfterMs: 60_000,
    // The default shared workspace is the repository root in production; the
    // test harness otherwise points it at the temp dir (the repo's parent).
    executorWorkspace: repo,
    taskWorktrees: true,
    worktreeBase: repo,
    worktreeRoot: join(dir, 'worktrees'),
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
  mkdirSync(join(repo, 'src', 'lib'), { recursive: true });
  mkdirSync(join(repo, 'test'), { recursive: true });
  runGit(repo, ['init', '-q']);
  runGit(repo, ['config', 'user.email', 'test@example.invalid']);
  runGit(repo, ['config', 'user.name', 'Test']);
  runGit(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(repo, 'src', 'lib', 'b.js'), 'export const b = 1;\n', 'utf8');
  writeFileSync(join(repo, 'test', 'c.js'), 'export const c = 1;\n', 'utf8');
  writeFileSync(join(repo, 'shared.txt'), 'base\n', 'utf8');
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-q', '-m', 'base']);
  return repo;
}

function build(dir, overrides = {}) {
  const repo = makeTempRepo(dir);
  const store = new Store(join(dir, 'workbench.db'), dir);
  const { executor, contexts } = fakeExecutor();
  const scheduler = new Scheduler(store, schedulerConfig(dir, repo, overrides), {
    executors: { claude: executor }
  });
  return { repo, store, scheduler, contexts };
}

function worktreeCount(dir) {
  const root = join(dir, 'worktrees');
  return existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).length : 0;
}

// ---------------------------------------------------------------------------
// Plan-time enforcement
// ---------------------------------------------------------------------------
test('3.2: same-file overlap without a dependency is rejected and names both tasks + path', () => {
  const dir = tempDir('p32-plan-');
  let store = null;
  let scheduler = null;
  try {
    // maxParallel 0 keeps the first task PENDING so the check is plan-time,
    // not the Run-start gate.
    const built = build(dir, { maxParallel: 0 });
    ({ store, scheduler } = built);
    const first = scheduler.createTask({
      agent: 'claude', prompt: 'edit a', writePaths: ['src/a.js']
    });
    assert.equal(store.getTask(first.task_id).state, 'PENDING');
    assert.equal(worktreeCount(dir), 1);

    assert.throws(
      () => scheduler.createTask({ agent: 'claude', prompt: 'edit a too', writePaths: ['src/a.js'] }),
      (error) => {
        assert.equal(error.code, 'write_range_conflict');
        assert.equal(error.status, 409);
        assert.equal(error.task_id, first.task_id);
        assert.ok(error.message.includes(first.task_id), 'error names the conflicting task');
        assert.ok(error.message.includes('src/a.js'), 'error names the overlapping path');
        assert.deepEqual(error.overlapping_paths, ['src/a.js']);
        return true;
      }
    );
    // The rejected task must not leave an allocated worktree behind.
    assert.equal(worktreeCount(dir), 1);

    // The same overlap is legal once a dependency orders the two tasks.
    const dependent = scheduler.createTask({
      agent: 'claude', prompt: 'edit a after', writePaths: ['src/a.js'], dependsOn: first.task_id
    });
    assert.ok(dependent.task_id);
    assert.deepEqual(store.getTask(dependent.task_id).write_paths_json, '["src/a.js"]');
    assert.equal(store.getTask(dependent.task_id).depends_on_json, JSON.stringify([first.task_id]));
    assert.deepEqual(
      scheduler.statusPayload(store.getTask(dependent.task_id)).write_paths,
      ['src/a.js']
    );
    assert.deepEqual(
      scheduler.statusPayload(store.getTask(dependent.task_id)).depends_on,
      [first.task_id]
    );
    stopTimers(scheduler);
  } finally {
    cleanup(dir, store);
  }
});

test('3.2: overlapping directories and glob ranges are detected', () => {
  const dir = tempDir('p32-glob-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { maxParallel: 0 });
    ({ store, scheduler } = built);

    const dirTask = scheduler.createTask({ agent: 'claude', prompt: 'own src', writePaths: ['src'] });
    assert.throws(
      () => scheduler.createTask({ agent: 'claude', prompt: 'nested', writePaths: ['src/lib/b.js'] }),
      { code: 'write_range_conflict' }
    );
    // A literal directory also contains a glob's fixed prefix.
    assert.throws(
      () => scheduler.createTask({ agent: 'claude', prompt: 'glob under src', writePaths: ['src/**/*.js'] }),
      { code: 'write_range_conflict' }
    );

    const globTask = scheduler.createTask({ agent: 'claude', prompt: 'own test glob', writePaths: ['test/**/*.js'] });
    assert.notEqual(globTask.task_id, dirTask.task_id);
    assert.throws(
      () => scheduler.createTask({ agent: 'claude', prompt: 'test literal', writePaths: ['test/c.js'] }),
      { code: 'write_range_conflict' }
    );

    // Disjoint trees are accepted.
    const disjoint = scheduler.createTask({
      agent: 'claude', prompt: 'shared file', writePaths: ['shared.txt']
    });
    assert.ok(disjoint.task_id);
    stopTimers(scheduler);
  } finally {
    cleanup(dir, store);
  }
});

test('3.2: non-overlapping ranges are accepted and run concurrently', () => {
  const dir = tempDir('p32-parallel-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const a = scheduler.createTask({ agent: 'claude', prompt: 'a', writePaths: ['src/a.js'] });
    const b = scheduler.createTask({ agent: 'claude', prompt: 'b', writePaths: ['test/c.js'] });
    assert.equal(store.getTask(a.task_id).state, 'WORKING');
    assert.equal(store.getTask(b.task_id).state, 'WORKING');
    assert.ok(built.contexts[a.task_id]);
    assert.ok(built.contexts[b.task_id]);
    assert.equal(store.getTask(a.task_id).state, 'WORKING');
    complete(built.contexts, a.task_id);
    complete(built.contexts, b.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// Run-start enforcement (defence in depth)
// ---------------------------------------------------------------------------
test('3.2: a task overlapping a RUNNING writer never starts (pending_reason=write_overlap)', async () => {
  const dir = tempDir('p32-run-gate-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const a = scheduler.createTask({ agent: 'claude', prompt: 'writer A', writePaths: ['src/a.js'] });
    assert.equal(store.getTask(a.task_id).state, 'WORKING');

    // A is already running, so the plan cannot be rejected retroactively; the
    // Run-start gate must park B instead of launching a second writer.
    const b = scheduler.createTask({ agent: 'claude', prompt: 'writer B', writePaths: ['src/a.js'] });
    assert.equal(store.getTask(b.task_id).state, 'PENDING');
    const queued = scheduler.statusPayload(store.getTask(b.task_id)).queue;
    assert.equal(queued.pending_reason, 'write_overlap');
    assert.equal(built.contexts[b.task_id], undefined, 'B never reached the executor');

    // The visible log explains why the task is parked.
    const logs = store.getLogs ? store.getLogs(b.task_id) : null;
    if (logs) {
      assert.ok(logs.some((row) => String(row.line ?? '').includes('overlaps running task')));
    }

    complete(built.contexts, a.task_id);
    await waitFor(() => built.contexts[b.task_id]);
    assert.equal(store.getTask(b.task_id).state, 'WORKING');
    complete(built.contexts, b.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.2: an overlapping dependency is serialised behind the dependency', () => {
  const dir = tempDir('p32-dep-gate-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { maxParallel: 0 });
    ({ store, scheduler } = built);

    const first = scheduler.createTask({ agent: 'claude', prompt: 'first', writePaths: ['src/a.js'] });
    const second = scheduler.createTask({
      agent: 'claude', prompt: 'second', writePaths: ['src/a.js'], dependsOn: [first.task_id]
    });
    assert.equal(store.getTask(first.task_id).state, 'PENDING');
    assert.equal(store.getTask(second.task_id).state, 'PENDING');

    // Release the queue: the dependency runs first even though both were
    // created before any launch.
    scheduler.config.maxParallel = 2;
    scheduler.pump();
    assert.ok(built.contexts[first.task_id], 'the dependency starts first');
    assert.equal(store.getTask(second.task_id).state, 'PENDING');
    // Phase 3.3 makes the DAG reason precise: an unfinished dependency is
    // reported as waiting_on_dependency (and is exempt from the queue timeout)
    // instead of the 3.2 write_overlap label.
    assert.equal(
      scheduler.statusPayload(store.getTask(second.task_id)).queue.pending_reason,
      'waiting_on_dependency'
    );

    complete(built.contexts, first.task_id);
    assert.ok(built.contexts[second.task_id], 'the dependent task starts only after the writer ends');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.2: a SharedWrite task owns the whole shared workspace for overlap purposes', () => {
  const dir = tempDir('p32-shared-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { maxParallel: 0 });
    ({ store, scheduler } = built);

    const shared = scheduler.createTask({ agent: 'claude', prompt: 'shared writer', workspaceMode: 'shared' });
    assert.throws(
      () => scheduler.createTask({ agent: 'claude', prompt: 'path writer', writePaths: ['src/a.js'] }),
      { code: 'write_range_conflict' }
    );
    assert.ok(shared.task_id);
    stopTimers(scheduler);
  } finally {
    cleanup(dir, store);
  }
});

test('3.2: a RUNNING shared writer parks a path task with write_overlap', async () => {
  const dir = tempDir('p32-shared-run-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const shared = scheduler.createTask({ agent: 'claude', prompt: 'shared writer', workspaceMode: 'shared' });
    assert.equal(store.getTask(shared.task_id).state, 'WORKING');

    const pathTask = scheduler.createTask({ agent: 'claude', prompt: 'path writer', writePaths: ['src/a.js'] });
    assert.equal(store.getTask(pathTask.task_id).state, 'PENDING');
    assert.equal(
      scheduler.statusPayload(store.getTask(pathTask.task_id)).queue.pending_reason,
      'write_overlap'
    );

    complete(built.contexts, shared.task_id);
    const started = await waitFor(() => built.contexts[pathTask.task_id]);
    assert.ok(started, 'the path task starts after the shared writer settles');
    complete(built.contexts, pathTask.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// Fold-in errata + schema
// ---------------------------------------------------------------------------
test('3.2 errata E-7: retained worktrees can be listed and pruned after a manual merge', () => {
  const dir = tempDir('p32-prune-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const task = scheduler.createTask({ agent: 'claude', prompt: 'dirty failure', writePaths: ['src/a.js'] });
    const worktreePath = store.getTask(task.task_id).cwd;
    // Simulate an agent edit that is never harvested because the task fails.
    writeFileSync(join(worktreePath, 'src', 'a.js'), 'export const a = 2;\n', 'utf8');
    built.contexts[task.task_id].exit({ code: 1, signal: null });
    assert.equal(store.getTask(task.task_id).state, 'FAILED');

    const listed = scheduler.listRetainedWorktrees();
    const entry = listed.find((row) => row.task_id === task.task_id);
    assert.ok(entry, 'the retained worktree is listed');
    assert.equal(entry.dirty, true);
    assert.equal(entry.changed_files, 1);

    const refused = scheduler.pruneTaskWorktree(task.task_id);
    assert.equal(refused.ok, false);
    assert.equal(refused.dirty, true);
    assert.ok(existsSync(worktreePath), 'a dirty worktree is not pruned without force');

    const pruned = scheduler.pruneTaskWorktree(task.task_id, { force: true });
    assert.equal(pruned.ok, true);
    assert.equal(existsSync(worktreePath), false);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.2 errata E-3: an internal follow-up reusing the default workspace is shared+exclusive', () => {
  const dir = tempDir('p32-e3-');
  let store = null;
  try {
    const config = makeConfig(dir, { agentAutoDeliver: true, executorWorkspace: dir });
    store = new Store(config.dbPath, config.dataDir);
    const scheduler = new StubScheduler();
    scheduler.config = config;
    const messages = new MessageService({ store, scheduler, config });

    const source = seedTask(store, { agent: 'claude', cwd: dir });
    messages.send({
      auth: authMaster, from: 'user', to: 'claude', task_id: source.id, summary: 'please continue'
    });

    assert.equal(scheduler.calls.length, 1, 'the follow-up was delivered');
    const call = scheduler.calls[0];
    assert.equal(call.cwd, undefined, 'the default shared directory is not sent as an explicit cwd');
    assert.equal(call.workspaceMode, 'shared', 'it is classified shared, not explicit');
  } finally {
    cleanup(dir, store);
  }
});

test('3.2: schema v19 adds additive, reversible write-range columns', () => {
  const dir = tempDir('p32-schema-');
  let store = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    // Phase 3.3 appends v20 (review_json), Phase 3.4 v21 (plan_drafts) and
    // Phase 3.5 v22 (run_artifacts); the v19 write-range columns and their
    // executable inverse must remain intact.
    assert.ok(store.schemaVersion() >= 21);
    const columns = store.db.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name);
    assert.ok(columns.includes('write_paths_json'));
    assert.ok(columns.includes('depends_on_json'));
    assert.ok(columns.includes('review_json'));
    const row = store.db.prepare('SELECT inverse FROM schema_version WHERE version = 19').get();
    assert.ok(String(row?.inverse ?? '').includes('DROP COLUMN write_paths_json'));
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// Cross-review fix round (B-1 + E-3/E-4/E-5/E-6/E-7)
// ---------------------------------------------------------------------------
test('3.2 fix B-1: pruneTaskWorktree refuses traversal and unowned directories', () => {
  const dir = tempDir('p32-b1-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    // A traversal id must throw before any filesystem work. The tracked repo
    // directory and its contents survive both slash styles.
    assert.throws(() => scheduler.pruneTaskWorktree('../repo'), /invalid task_id/);
    assert.throws(() => scheduler.pruneTaskWorktree('..\\repo'), /invalid task_id/);
    assert.ok(existsSync(join(built.repo, 'src', 'a.js')), 'repo contents survive a traversal id');
    assert.ok(existsSync(built.repo), 'the repo directory survives a traversal id');

    for (const bad of ['..', '.', 'a/b', 'a\\b', '']) {
      assert.throws(() => scheduler.pruneTaskWorktree(bad));
    }

    // A single-segment directory with no task behind it is not a task
    // worktree: it is reported, never deleted.
    const ghost = join(dir, 'worktrees', 'ghost');
    mkdirSync(ghost, { recursive: true });
    const ghostResult = scheduler.pruneTaskWorktree('ghost');
    assert.equal(ghostResult.ok, false);
    assert.match(String(ghostResult.error), /refusing to prune an unowned directory/);
    assert.ok(existsSync(ghost), 'an unowned directory is never deleted');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.2 errata E-3: retry inherits depends_on and write_paths from the retried task', () => {
  const dir = tempDir('p32-retry-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const first = scheduler.createTask({ agent: 'claude', prompt: 'first', writePaths: ['test/c.js'] });
    const second = scheduler.createTask({
      agent: 'claude', prompt: 'second', writePaths: ['src/a.js'], dependsOn: first.task_id
    });
    complete(built.contexts, first.task_id);
    complete(built.contexts, second.task_id);
    assert.equal(store.getTask(second.task_id).state, 'COMPLETED');

    // The GUI replays task_status.cwd verbatim; by now the worktree is gone.
    const staleCwd = store.getTask(second.task_id).cwd;
    rmSync(staleCwd, { recursive: true, force: true });

    const retry = scheduler.createTask({ agent: 'claude', prompt: 'retry', cwd: staleCwd });
    const row = store.getTask(retry.task_id);
    assert.equal(row.depends_on_json, JSON.stringify([first.task_id]));
    assert.equal(row.write_paths_json, JSON.stringify(['src/a.js']));
    assert.deepEqual(scheduler.statusPayload(row).depends_on, [first.task_id]);
    assert.deepEqual(scheduler.statusPayload(row).write_paths, ['src/a.js']);
    if (built.contexts[retry.task_id]) complete(built.contexts, retry.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.2 errata E-4: a plan conflict keeps its structured fields through task_start', async () => {
  const dir = tempDir('p32-e4-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { maxParallel: 0 });
    ({ store, scheduler } = built);
    const handlers = new Map();
    const server = {
      registerTool(name, _definition, handler) { handlers.set(name, handler); }
    };
    registerTools(server, {
      scheduler,
      store,
      messages: null,
      approvals: {},
      chats: null,
      files: null,
      config: scheduler.config
    }, authMaster);

    const first = await handlers.get('task_start')({
      agent: 'claude', prompt: 'first', write_paths: ['src/a.js']
    });
    const firstBody = JSON.parse(first.content[0].text);

    const conflict = await handlers.get('task_start')({
      agent: 'claude', prompt: 'second', write_paths: ['src/a.js']
    });
    assert.equal(conflict.isError, true);
    const body = JSON.parse(conflict.content[0].text);
    assert.equal(body.error, 'write_range_conflict');
    assert.equal(body.status, 409);
    assert.equal(body.task_id, firstBody.task_id);
    assert.deepEqual(body.overlapping_paths, ['src/a.js']);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.2 errata E-5: an absolute path back into the repo is repo-scoped regardless of cwd', () => {
  const dir = tempDir('p32-e5-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { maxParallel: 0 });
    ({ store, scheduler } = built);
    const outside = join(dir, 'outside');
    mkdirSync(outside, { recursive: true });
    const insideFile = join(built.repo, 'src', 'a.js');

    const repoWriter = scheduler.createTask({
      agent: 'claude', prompt: 'repo writer', writePaths: ['src/a.js']
    });
    assert.throws(
      () => scheduler.createTask({
        agent: 'claude', prompt: 'outside cwd, absolute repo path', cwd: outside, writePaths: [insideFile]
      }),
      (error) => {
        assert.equal(error.code, 'write_range_conflict');
        assert.equal(error.task_id, repoWriter.task_id);
        assert.deepEqual(error.overlapping_paths, ['src/a.js']);
        return true;
      }
    );

    // Two tasks with different outside cwds that declare the same absolute
    // outside path also serialise; previously each cwd scope hid the other.
    const absFile = join(dir, 'shared-outside.txt');
    writeFileSync(absFile, 'x\n', 'utf8');
    const other = join(dir, 'outside2');
    mkdirSync(other, { recursive: true });
    const absA = scheduler.createTask({
      agent: 'claude', prompt: 'abs a', cwd: outside, writePaths: [absFile]
    });
    assert.throws(
      () => scheduler.createTask({
        agent: 'claude', prompt: 'abs b', cwd: other, writePaths: [absFile]
      }),
      { code: 'write_range_conflict' }
    );
    assert.ok(absA.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.2 errata E-6: unsupported brace globs are rejected visibly', () => {
  assert.throws(
    () => normalizeWritePaths(['src/{a,b}.js']),
    (error) => {
      assert.equal(error.code, 'invalid_write_paths');
      assert.equal(error.status, 400);
      assert.match(error.message, /unsupported write_paths glob syntax/);
      return true;
    }
  );
  // The supported syntax still normalises and compares as before.
  assert.deepEqual(normalizeWritePaths(['src/**/*.js', 'src/a.js']), ['src/**/*.js', 'src/a.js']);
});
