import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { MessageService } from '../src/messages.js';
import { makeConfig, seedChat, seedTask, tempDir, authMaster } from './helpers.js';

// Phase 3.3: task DAG scheduling, cycle rejection, chat auto-dependencies,
// same-plan baselines, dependency waits vs queue timeout, empty middle tasks,
// multi-dependency convergence/divergence and the read-only reviewer role.
// It also closes the 3.1.x E-4/E-5/E-6 and 3.2 E-8(b)(c)(d) test gaps.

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

function runGit(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return String(result.stdout ?? '');
}

function makeTempRepo(dir) {
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(repo, 'test'), { recursive: true });
  runGit(repo, ['init', '-q']);
  runGit(repo, ['config', 'user.email', 'test@example.invalid']);
  runGit(repo, ['config', 'user.name', 'Test']);
  runGit(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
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
  return { repo, store, scheduler, contexts, executor };
}

// ---------------------------------------------------------------------------
// 1. DAG scheduling and failure propagation
// ---------------------------------------------------------------------------
test('3.3 DAG: a dependent task waits for ALL dependencies and then starts', () => {
  const dir = tempDir('p33-dag-order-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A' });
    const b = scheduler.createTask({ agent: 'claude', prompt: 'B', dependsOn: a.task_id });
    assert.equal(store.getTask(b.task_id).state, 'PENDING');
    assert.equal(built.contexts[b.task_id], undefined, 'B must not start before A');
    assert.equal(
      scheduler.statusPayload(store.getTask(b.task_id)).queue.pending_reason,
      'waiting_on_dependency'
    );

    complete(built.contexts, a.task_id);
    assert.ok(built.contexts[b.task_id], 'B starts once A is COMPLETED');
    assert.equal(store.getTask(b.task_id).state, 'WORKING');
    complete(built.contexts, b.task_id);
    assert.equal(store.getTask(b.task_id).state, 'COMPLETED');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 DAG: a failed dependency settles the dependent FAILED/dependency_failed', () => {
  const dir = tempDir('p33-dag-fail-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A' });
    const b = scheduler.createTask({ agent: 'claude', prompt: 'B', dependsOn: a.task_id });
    built.contexts[a.task_id].exit({ code: 1, signal: null });

    const task = store.getTask(b.task_id);
    assert.equal(store.getTask(a.task_id).state, 'FAILED');
    assert.equal(task.state, 'FAILED', 'the dependent never waits forever');
    assert.equal(task.blocker, 'dependency_failed');
    assert.match(String(task.summary), new RegExp(a.task_id), 'the failed dependency is named');
    assert.equal(built.contexts[b.task_id], undefined, 'the dependent never started');
    const events = store.listRunEvents(b.run_id).filter((row) => row.kind === 'state');
    assert.ok(events.some((row) => JSON.parse(row.detail_json).reason === 'dependency_failed'));
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 DAG: unknown dependencies are rejected visibly', () => {
  const dir = tempDir('p33-dag-missing-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    assert.throws(
      () => scheduler.createTask({ agent: 'claude', prompt: 'X', dependsOn: 'no-such-task' }),
      (error) => error.code === 'dependency_not_found' && /no-such-task/.test(error.message)
    );
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 DAG: a persisted dependency cycle is rejected and names the cycle', () => {
  const dir = tempDir('p33-dag-cycle-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const a = seedTask(store, { id: 'cycle-a', agent: 'claude', cwd: built.repo });
    const c = seedTask(store, { id: 'cycle-c', agent: 'claude', cwd: built.repo });
    store.updateTask(a.id, { depends_on_json: JSON.stringify([c.id]) });
    store.updateTask(c.id, { depends_on_json: JSON.stringify([a.id]) });

    assert.throws(
      () => scheduler.createTask({ agent: 'claude', prompt: 'D', dependsOn: a.id }),
      (error) => error.code === 'dependency_cycle'
        && error.details.cycle.join(' -> ') === 'cycle-a -> cycle-c -> cycle-a'
    );
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2. Same-plan baseline (3.2 E-1 / E-8(c)) and empty middle task (3.1.x E-2)
// ---------------------------------------------------------------------------
test('3.3 E-1/E-8(c): a same-plan dependent worktree is re-cut on the A harvest', () => {
  const dir = tempDir('p33-same-plan-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A', writePaths: ['src/a.js'] });
    // B is created while A is still running: its plan-time worktree is HEAD.
    const b = scheduler.createTask({
      agent: 'claude', prompt: 'B', writePaths: ['src/a.js'], dependsOn: a.task_id
    });
    assert.equal(store.getRun(b.run_id).worktree_base_commit, store.getRun(a.run_id).worktree_base_commit);
    writeFileSync(join(store.getTask(a.task_id).cwd, 'src', 'a.js'), 'A change\n', 'utf8');
    complete(built.contexts, a.task_id);

    // B is launched by the same finish()->pump() and must already see A.
    assert.ok(built.contexts[b.task_id], 'B starts after A');
    assert.equal(
      readFileSync(join(store.getTask(b.task_id).cwd, 'src', 'a.js'), 'utf8'),
      'A change\n',
      'B worktree contains A change, not the stale HEAD content'
    );
    assert.equal(
      store.getRun(b.run_id).worktree_base_commit,
      store.getRun(a.run_id).harvest_commit,
      'B baseline is A harvest'
    );
    complete(built.contexts, b.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 3.1.x E-2: a zero-change middle task keeps the earlier harvest baseline', () => {
  const dir = tempDir('p33-empty-middle-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A' });
    writeFileSync(join(store.getTask(a.task_id).cwd, 'shared.txt'), 'from A\n', 'utf8');
    complete(built.contexts, a.task_id);
    const aRun = store.getRun(a.run_id);
    assert.ok(aRun.harvest_commit);

    // B changes nothing: COMPLETED with no harvest commit/branch.
    const b = scheduler.createTask({ agent: 'claude', prompt: 'B (review only)', dependsOn: a.task_id });
    complete(built.contexts, b.task_id);
    assert.equal(store.getTask(b.task_id).state, 'COMPLETED');
    assert.equal(store.getRun(b.run_id).harvest_commit, null);

    const c = scheduler.createTask({ agent: 'claude', prompt: 'C', dependsOn: b.task_id });
    assert.equal(store.getRun(c.run_id).worktree_base_commit, aRun.harvest_commit,
      'C keeps A as its baseline through the zero-change B');
    assert.equal(readFileSync(join(store.getTask(c.task_id).cwd, 'shared.txt'), 'utf8'), 'from A\n');
    complete(built.contexts, c.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 3. Multi-dependency: convergent union vs divergent rejection (3.1.x E-3)
// ---------------------------------------------------------------------------
test('3.3 multi-dependency: a linear (convergent) pair is accepted and merged by baseline', () => {
  const dir = tempDir('p33-multidep-linear-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A' });
    writeFileSync(join(store.getTask(a.task_id).cwd, 'shared.txt'), 'from A\n', 'utf8');
    complete(built.contexts, a.task_id);

    const b = scheduler.createTask({ agent: 'claude', prompt: 'B', dependsOn: a.task_id });
    writeFileSync(join(store.getTask(b.task_id).cwd, 'b.txt'), 'from B\n', 'utf8');
    complete(built.contexts, b.task_id);

    const c = scheduler.createTask({
      agent: 'claude', prompt: 'C', dependsOn: [a.task_id, b.task_id]
    });
    const cwd = store.getTask(c.task_id).cwd;
    assert.equal(readFileSync(join(cwd, 'shared.txt'), 'utf8'), 'from A\n');
    assert.equal(readFileSync(join(cwd, 'b.txt'), 'utf8'), 'from B\n');
    complete(built.contexts, c.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 multi-dependency: divergent sibling harvests are rejected at plan time', () => {
  const dir = tempDir('p33-multidep-divergent-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A' });
    writeFileSync(join(store.getTask(a.task_id).cwd, 'src', 'a.js'), 'A\n', 'utf8');
    complete(built.contexts, a.task_id);

    const b = scheduler.createTask({ agent: 'claude', prompt: 'B' });
    writeFileSync(join(store.getTask(b.task_id).cwd, 'test', 'c.js'), 'B\n', 'utf8');
    complete(built.contexts, b.task_id);

    assert.throws(
      () => scheduler.createTask({
        agent: 'claude', prompt: 'C', dependsOn: [a.task_id, b.task_id]
      }),
      (error) => error.code === 'dependency_baseline_divergence'
        && error.details.divergent_harvests.length === 2
    );
    // The rejected plan left no task row behind.
    assert.equal(store.listTasks({ limit: 10 }).filter((row) => row.prompt === 'C').length, 0);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 4. Dependency/write waits are not killed by the queue timeout (3.2 E-2/E-8(b))
// ---------------------------------------------------------------------------
test('3.3 E-2/E-8(b): dependency and write-overlap waits survive the queue timeout', () => {
  const dir = tempDir('p33-queue-timeout-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { maxParallel: 2, queueTimeoutMs: 1000 });
    ({ store, scheduler } = built);

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A', writePaths: ['src/a.js'] });
    // A different path: this task must be held by the DAG, not by write range.
    const dependent = scheduler.createTask({
      agent: 'claude', prompt: 'dep', writePaths: ['test/c.js'], dependsOn: a.task_id
    });
    // Overlaps the RUNNING writer (not a PENDING one), so plan-time accepts it
    // and the Run-start gate parks it with write_overlap.
    const overlap = scheduler.createTask({
      agent: 'claude', prompt: 'overlap', writePaths: ['src/a.js']
    });
    // `overlap` was accepted at plan time because A is already running.
    assert.equal(store.getTask(dependent.task_id).state, 'PENDING');
    assert.equal(store.getTask(overlap.task_id).state, 'PENDING');

    const future = Date.now() + 60_000;
    const expired = scheduler.sweepQueueTimeouts(future);
    assert.equal(expired.includes(dependent.task_id), false, 'a DAG wait is not a queue timeout');
    assert.equal(expired.includes(overlap.task_id), false, 'a write-overlap wait is not a queue timeout');
    assert.equal(store.getTask(dependent.task_id).state, 'PENDING');
    assert.equal(store.getTask(overlap.task_id).state, 'PENDING');
    assert.equal(scheduler.statusPayload(store.getTask(dependent.task_id)).queue.pending_reason,
      'waiting_on_dependency');
    assert.equal(scheduler.statusPayload(store.getTask(overlap.task_id)).queue.pending_reason,
      'write_overlap');

    complete(built.contexts, a.task_id);
    assert.ok(built.contexts[dependent.task_id], 'the dependent is released, not failed');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 E-8(d): non-overlapping independent tasks still run concurrently', () => {
  const dir = tempDir('p33-concurrent-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { maxParallel: 2 });
    ({ store, scheduler } = built);
    const a = scheduler.createTask({ agent: 'claude', prompt: 'A', writePaths: ['src/a.js'] });
    const b = scheduler.createTask({ agent: 'claude', prompt: 'B', writePaths: ['test/c.js'] });
    assert.ok(built.contexts[a.task_id]);
    assert.ok(built.contexts[b.task_id]);
    assert.equal(scheduler.running.size, 2, 'both non-overlapping writers are running');
    complete(built.contexts, a.task_id);
    complete(built.contexts, b.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 5. Reviewer role
// ---------------------------------------------------------------------------
test('3.3 reviewer: read-only, baseline on the reviewed harvest, verdict gates dependents', () => {
  const dir = tempDir('p33-reviewer-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const author = scheduler.createTask({ agent: 'claude', prompt: 'author' });
    writeFileSync(join(store.getTask(author.task_id).cwd, 'shared.txt'), 'author change\n', 'utf8');
    complete(built.contexts, author.task_id);
    const authorRun = store.getRun(author.run_id);
    assert.ok(authorRun.harvest_commit);

    // Asking for a review freezes the author's dependents until a verdict.
    const reviewer = scheduler.createTask({
      agent: 'claude', prompt: 'review it', role: 'reviewer', reviewOf: author.task_id
    });
    assert.ok(built.contexts[reviewer.task_id], 'the reviewer starts (it is exempt from its own target)');
    assert.equal(Number(store.getRun(reviewer.run_id).workspace_exclusive), 0, 'no write slot');
    assert.equal(store.getRun(reviewer.run_id).worktree_base_commit, authorRun.harvest_commit);
    assert.equal(
      readFileSync(join(store.getTask(reviewer.task_id).cwd, 'shared.txt'), 'utf8'),
      'author change\n',
      'the reviewer sees the reviewed harvest baseline'
    );
    assert.equal(
      scheduler.statusPayload(store.getTask(author.task_id)).review.state,
      'pending_review',
      'creating a reviewer freezes dependents until a verdict'
    );

    const dependent = scheduler.createTask({
      agent: 'claude', prompt: 'dep', dependsOn: author.task_id
    });
    assert.equal(built.contexts[dependent.task_id], undefined);
    assert.equal(
      scheduler.statusPayload(store.getTask(dependent.task_id)).queue.pending_reason,
      'waiting_on_dependency'
    );

    scheduler.submitReview({
      taskId: reviewer.task_id, verdict: 'changes_requested', comment: 'rename it'
    });
    assert.equal(scheduler.statusPayload(store.getTask(author.task_id)).review.state, 'changes_requested');
    assert.equal(store.getTask(author.task_id).state, 'COMPLETED', 'author stays COMPLETED, visibly flagged');
    assert.equal(built.contexts[dependent.task_id], undefined, 'dependents stay blocked');
    complete(built.contexts, reviewer.task_id);

    // The author's work is revised and re-reviewed; approval releases the DAG.
    const reviewer2 = scheduler.createTask({
      agent: 'claude', prompt: 'review again', role: 'reviewer', reviewOf: author.task_id
    });
    scheduler.submitReview({ taskId: reviewer2.task_id, verdict: 'approved' });
    assert.equal(scheduler.statusPayload(store.getTask(author.task_id)).review.state, 'approved');
    assert.ok(built.contexts[dependent.task_id], 'approved releases the dependent');
    complete(built.contexts, reviewer2.task_id);
    complete(built.contexts, dependent.task_id);

    // The reviewer is read-only: no harvest branch, worktree removed.
    assert.equal(runGit(built.repo, ['branch', '--list', `harvest/${reviewer.task_id}`]).trim(), '');
    assert.equal(existsSync(join(dir, 'worktrees', reviewer.task_id)), false,
      'reviewer worktree is removed');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 E-2 reviewer: shared/non-Git mode is rejected because read-only cannot be enforced', () => {
  const dir = tempDir('p33-reviewer-shared-');
  let store = null;
  let scheduler = null;
  try {
    const config = makeConfig(dir, {
      maxParallel: 2, taskWorktrees: false, executorWorkspace: dir, agentAutoDeliver: false
    });
    store = new Store(config.dbPath, config.dataDir);
    const { executor } = fakeExecutor();
    scheduler = new Scheduler(store, config, { executors: { claude: executor } });
    const author = seedTask(store, { agent: 'claude', cwd: dir, state: 'COMPLETED' });

    assert.throws(
      () => scheduler.createTask({
        agent: 'claude', prompt: 'review', role: 'reviewer', reviewOf: author.id
      }),
      (error) => {
        assert.equal(error.code, 'reviewer_requires_worktree');
        assert.equal(error.status, 409);
        assert.equal(error.details.workspace_mode, 'shared');
        return true;
      },
      'a reviewer must not run in the live shared workspace'
    );
    assert.equal(scheduler.statusPayload(store.getTask(author.id)).review, null,
      'the rejected reviewer did not freeze the target');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 reviewer: task_review rejects non-reviewer tasks and a non-COMPLETED target', () => {
  const dir = tempDir('p33-reviewer-errors-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const author = scheduler.createTask({ agent: 'claude', prompt: 'author' });
    assert.throws(
      () => scheduler.submitReview({ taskId: author.task_id, verdict: 'approved' }),
      (error) => error.code === 'not_a_reviewer'
    );
    const reviewer = scheduler.createTask({
      agent: 'claude', prompt: 'review', role: 'reviewer', reviewOf: author.task_id
    });
    // The author is still WORKING, not COMPLETED.
    assert.throws(
      () => scheduler.submitReview({ taskId: reviewer.task_id, verdict: 'approved' }),
      (error) => error.code === 'review_target_not_completed'
    );
    complete(built.contexts, author.task_id);
    complete(built.contexts, reviewer.task_id);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 E-3 reviewer: ending without a verdict is logged on the target timeline', () => {
  const dir = tempDir('p33-reviewer-noverdict-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const author = scheduler.createTask({ agent: 'claude', prompt: 'author' });
    complete(built.contexts, author.task_id);
    const reviewer = scheduler.createTask({
      agent: 'claude', prompt: 'review', role: 'reviewer', reviewOf: author.task_id
    });
    // The reviewer ends WITHOUT submitReview (e.g. it crashed or timed out).
    complete(built.contexts, reviewer.task_id);

    assert.equal(scheduler.statusPayload(store.getTask(author.task_id)).review.state,
      'pending_review', 'the target stays pending after a verdictless reviewer');
    const logs = store.getLogs(author.task_id).map((row) => row.line).join('\n');
    assert.match(logs,
      new RegExp(`reviewer task ${reviewer.task_id} ended without a verdict`),
      'the target timeline explains why dependents are still waiting');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 E-4: a rejected dependency plan leaves no session row', () => {
  const dir = tempDir('p33-plan-session-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const countSessions = () => store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
    const before = countSessions();

    assert.throws(
      () => scheduler.createTask({ agent: 'claude', prompt: 'bad', dependsOn: 'missing-task' }),
      (error) => error.code === 'dependency_not_found'
    );
    assert.equal(countSessions(), before,
      'plan-time DAG rejection happens before ensureSession');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 6. Chat auto-dependency (3.1.x E-1)
// ---------------------------------------------------------------------------
function seedChatCard(store, chatId, { id, text, createdAt, epoch = 0, replyTo = null }) {
  return store.insertChatMessageBundle({
    id,
    thread_id: `chat:${chatId}`,
    from_agent: 'muse',
    to_agent: 'claude',
    task_id: null,
    reply_to: replyTo,
    summary: text,
    body: text,
    status: 'stored',
    is_final: 0,
    created_at: createdAt,
    updated_at: createdAt,
    chat_id: chatId,
    mentions_json: JSON.stringify(['claude']),
    root_message_id: id,
    depth: 0,
    epoch
  }, {
    deliveries: [{ agent: 'claude', status: 'pending', epoch }]
  });
}

test('3.3 E-1 chat: only an explicit reply chain auto-depends; unrelated later cards do not', () => {
  const dir = tempDir('p33-chat-auto-');
  let store = null;
  let scheduler = null;
  try {
    const config = makeConfig(dir, {
      agentAutoDeliver: true,
      executorWorkspace: dir,
      taskWorktrees: false,
      maxParallel: 2
    });
    store = new Store(config.dbPath, config.dataDir);
    const { executor, contexts } = fakeExecutor();
    scheduler = new Scheduler(store, config, { executors: { claude: executor } });
    const messages = new MessageService({ store, scheduler, config });
    const chatId = seedChat(store);
    store.upsertChatParticipant({
      chat_id: chatId, participant_id: 'claude', kind: 'agent', role: 'claude',
      display_name: 'claude', auto_participate: true
    });

    const t0 = new Date(Date.now() - 60_000).toISOString();
    const first = seedChatCard(store, chatId, { id: 'card-1', text: 'first', createdAt: t0 });
    const delivered = messages.attemptChatDelivery(first.id, 'claude');
    const task1 = delivered.created.task_id;
    complete(contexts, task1);

    // E-1: a later same-agent card with NO reply link is not a follow-up,
    // even though it was created after the previous task finished. It must
    // keep its own HEAD baseline.
    const after = new Date(Date.now() + 1000).toISOString();
    const second = seedChatCard(store, chatId, { id: 'card-2', text: 'unrelated', createdAt: after });
    const delivered2 = messages.attemptChatDelivery(second.id, 'claude');
    const task2 = delivered2.created.task_id;
    assert.equal(store.getTask(task2).depends_on_json, null,
      'an unrelated later card does not inherit the previous task');
    complete(contexts, task2);

    // A genuine reply chain (reply_to -> the card that produced a COMPLETED
    // task) auto-depends, so its worktree sees the previous harvest.
    const third = seedChatCard(store, chatId, {
      id: 'card-3', text: 'reply chain', createdAt: after, replyTo: 'card-1'
    });
    const delivered3 = messages.attemptChatDelivery(third.id, 'claude');
    const task3 = delivered3.created.task_id;
    assert.equal(store.getTask(task3).depends_on_json, JSON.stringify([task1]),
      'an explicit reply chain inherits the replied task');
    complete(contexts, task3);

    // A backdated card (created while the previous task was running) is also
    // not auto-ordered: only a reply chain is.
    const parallelCreatedAt = store.getTask(task3).created_at;
    const fourth = seedChatCard(store, chatId, {
      id: 'card-4', text: 'parallel', createdAt: parallelCreatedAt
    });
    const delivered4 = messages.attemptChatDelivery(fourth.id, 'claude');
    const task4 = delivered4.created.task_id;
    assert.equal(store.getTask(task4).depends_on_json, null,
      'a parallel card without a reply link gets no auto dependency');
    complete(contexts, task4);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 E-1 chat: a stale reply-chain harvest falls back to HEAD and logs it', () => {
  const dir = tempDir('p33-chat-stale-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { agentAutoDeliver: true, maxParallel: 2 });
    ({ store, scheduler } = built);
    const messages = new MessageService({ store, scheduler, config: scheduler.config });
    const chatId = seedChat(store);
    store.upsertChatParticipant({
      chat_id: chatId, participant_id: 'claude', kind: 'agent', role: 'claude',
      display_name: 'claude', auto_participate: true
    });

    const t0 = new Date(Date.now() - 60_000).toISOString();
    const first = seedChatCard(store, chatId, { id: 'stale-1', text: 'first', createdAt: t0 });
    const delivered = messages.attemptChatDelivery(first.id, 'claude');
    const task1 = delivered.created.task_id;
    // Make a real change in the task worktree so the harvest produces a commit.
    writeFileSync(join(store.getTask(task1).cwd, 'shared.txt'), 'first change\n', 'utf8');
    complete(built.contexts, task1);
    const harvest = store.getLatestRunForTask(task1).harvest_commit;
    assert.ok(harvest, 'the first task harvested a baseline');

    // Move the base branch past the harvest: adopting the harvest now would
    // drop this newer commit, so the reply chain must fall back to HEAD.
    writeFileSync(join(built.repo, 'shared.txt'), 'newer main\n', 'utf8');
    runGit(built.repo, ['add', '-A']);
    runGit(built.repo, ['commit', '-q', '-m', 'newer main']);
    const mainHead = runGit(built.repo, ['rev-parse', 'HEAD']).trim();
    assert.notEqual(mainHead, harvest);

    const second = seedChatCard(store, chatId, {
      id: 'stale-2', text: 'reply chain', createdAt: new Date(Date.now() + 1000).toISOString(),
      replyTo: 'stale-1'
    });
    const delivered2 = messages.attemptChatDelivery(second.id, 'claude');
    const task2 = delivered2.created.task_id;
    assert.equal(store.getTask(task2).depends_on_json, null,
      'a stale harvest is not adopted as a dependency');
    assert.equal(store.getLatestRunForTask(task2).worktree_base_commit, mainHead,
      'the task bases on the current HEAD instead');
    const logs = store.getLogs(task2).map((row) => row.line).join('\n');
    assert.match(logs, /stale .*basing on HEAD/,
      'the stale-harvest fallback is visible in the task log');
    complete(built.contexts, task2);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 7. Fold-in: Windows absolute-range labels (3.2 re-review E-1)
// ---------------------------------------------------------------------------
test('3.3 fold-in E-1: out-of-repo absolute ranges compare with forward slashes', () => {
  const dir = tempDir('p33-abs-scope-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const outside = join(dir, 'outside');
    const outdir = join(outside, 'outdir');
    const other = join(outside, 'otherdir');

    const directory = scheduler._canonicalRange({
      cwd: outside, mode: 'explicit', paths: [outdir]
    });
    const child = scheduler._canonicalRange({
      cwd: outside, mode: 'explicit', paths: [join(outdir, 'f.txt')]
    });
    assert.ok(scheduler._rangesOverlap(directory, child).length > 0,
      'an absolute directory contains its child file');

    const globA = scheduler._canonicalRange({
      cwd: outside, mode: 'explicit', paths: [join(outdir, '**')]
    });
    const globB = scheduler._canonicalRange({
      cwd: outside, mode: 'explicit', paths: [join(other, '**')]
    });
    assert.equal(scheduler._rangesOverlap(globA, globB).length, 0,
      'disjoint absolute globs do not overlap');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 8. Closed test gaps from 3.1.x (E-4/E-5/E-6)
// ---------------------------------------------------------------------------
test('3.3 3.1.x E-4: missing base commit on restart retains the worktree', async () => {
  const dir = tempDir('p33-e4-recover-');
  let store = null;
  let scheduler1 = null;
  let scheduler2 = null;
  try {
    const built = build(dir);
    store = built.store;
    scheduler1 = built.scheduler;
    const created = scheduler1.createTask({ agent: 'claude', prompt: 'no base' });
    const worktree = store.getTask(created.task_id).cwd;
    writeFileSync(join(worktree, 'kept.txt'), 'must survive\n', 'utf8');
    // A legacy/unknown-base Run: harvest is unsafe, so E-1 must retain.
    store.updateRun(created.run_id, { worktree_base_commit: null });

    stopTimers(scheduler1);
    const { executor } = fakeExecutor();
    scheduler2 = new Scheduler(store, schedulerConfig(dir, built.repo), {
      executors: { claude: executor }
    });
    scheduler2.reconcile({ replay: false, reason: 'probe-missing-base' });
    await scheduler2.recoverySettled();

    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.blocker, 'workspace_merge');
    assert.ok(existsSync(worktree), 'the worktree is retained');
    assert.equal(readFileSync(join(worktree, 'kept.txt'), 'utf8'), 'must survive\n');
    const merge = store.listRunEvents(created.run_id)
      .filter((row) => row.kind === 'workspace_merge')
      .map((row) => JSON.parse(row.detail_json));
    assert.ok(merge.some((detail) => detail.ok === false && detail.retained === true),
      'a retained workspace_merge event is written');
  } finally {
    stopTimers(scheduler2);
    cleanup(dir, store);
  }
});

test('3.3 3.1.x E-5: a ref-lock failure fails the harvest and leaves the main tree clean', () => {
  const dir = tempDir('p33-e5-reflock-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const created = scheduler.createTask({ agent: 'claude', prompt: 'locked ref' });
    writeFileSync(join(store.getTask(created.task_id).cwd, 'locked.txt'), 'content\n', 'utf8');

    // Hold the harvest branch's ref lock so update-ref fails after the patch
    // was already prepared. Nothing may reach the main working tree.
    const lockDir = join(built.repo, '.git', 'refs', 'heads', 'harvest');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, `${created.task_id}.lock`), '', 'utf8');

    complete(built.contexts, created.task_id);

    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'FAILED');
    assert.equal(task.blocker, 'workspace_merge');
    assert.ok(existsSync(join(dir, 'worktrees', created.task_id)), 'worktree retained');
    assert.equal(runGit(built.repo, ['status', '--porcelain']).trim(), '',
      'the main working tree is untouched');
    const merge = store.listRunEvents(created.run_id)
      .filter((row) => row.kind === 'workspace_merge')
      .map((row) => JSON.parse(row.detail_json));
    assert.ok(merge.some((detail) => detail.ok === false && /update-ref/.test(String(detail.error))));
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.3 3.1.x E-6: an empty recovery harvest records purpose=recovery and cleans up', async () => {
  const dir = tempDir('p33-e6-empty-recovery-');
  let store = null;
  let scheduler1 = null;
  let scheduler2 = null;
  try {
    const built = build(dir);
    store = built.store;
    scheduler1 = built.scheduler;
    const created = scheduler1.createTask({ agent: 'claude', prompt: 'empty recovery' });
    const worktree = store.getTask(created.task_id).cwd;

    stopTimers(scheduler1);
    const { executor } = fakeExecutor();
    scheduler2 = new Scheduler(store, schedulerConfig(dir, built.repo), {
      executors: { claude: executor }
    });
    scheduler2.reconcile({ replay: false, reason: 'probe-empty-recovery' });
    await scheduler2.recoverySettled();

    const task = store.getTask(created.task_id);
    assert.equal(task.state, 'FAILED', 'the interrupted task still fails');
    assert.equal(task.blocker, 'tooling', 'an empty harvest is not a merge failure');
    assert.equal(existsSync(worktree), false, 'the empty recovery worktree is removed');
    const merge = store.listRunEvents(created.run_id)
      .filter((row) => row.kind === 'workspace_merge')
      .map((row) => JSON.parse(row.detail_json));
    assert.ok(merge.some((detail) => detail.ok === true
      && detail.empty === true
      && detail.purpose === 'recovery'), 'purpose=recovery empty harvest event');
  } finally {
    stopTimers(scheduler2);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 9. Schema v20 (additive + reversible)
// ---------------------------------------------------------------------------
test('3.3 schema v20 adds review_json and its inverse is executable', () => {
  const dir = tempDir('p33-schema-');
  let store = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    // Phase 3.4 appends v21 (plan_drafts) and Phase 3.5 v22
    // (run_artifacts); v20's column and inverse remain.
    assert.ok(store.schemaVersion() >= 21);
    let columns = store.db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name);
    assert.ok(columns.includes('review_json'));
    const inverse = store.db.prepare('SELECT inverse FROM schema_version WHERE version = 20').get();
    assert.match(String(inverse?.inverse), /DROP COLUMN review_json/);

    // Execute the inverse and forget the ledger row, then reopen: the column
    // must be re-created and the old data shape must still work.
    store.db.exec(inverse.inverse);
    store.db.prepare('DELETE FROM schema_version WHERE version = 20').run();
    store.close();
    store = new Store(join(dir, 'workbench.db'), dir);
    assert.ok(store.schemaVersion() >= 21);
    columns = store.db.prepare('PRAGMA table_info(tasks)').all().map((row) => row.name);
    assert.ok(columns.includes('review_json'));
  } finally {
    cleanup(dir, store);
  }
});
