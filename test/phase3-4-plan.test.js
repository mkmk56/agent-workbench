import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { PlanService } from '../src/plans.js';
import { registerTools } from '../src/tools.js';
import {
  authHuman, authMuse, makeConfig, seedChat, seedTask, tempDir
} from './helpers.js';

// Phase 3.4: PlanDraft validation and the confirmation card backend.
//
// A planning member emits a JSON PlanDraft; the backend validates it without
// allocating anything; the user confirms; only then are exactly the draft's
// tasks created. It also carries the 3.3.x re-review fold-ins E-1..E-5.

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
  const config = schedulerConfig(dir, repo, { maxParallel: 0, ...overrides });
  const scheduler = new Scheduler(store, config, { executors: { claude: executor } });
  const plans = new PlanService({ store, config, scheduler });
  return { repo, store, scheduler, plans, contexts, executor };
}

const countSessions = (store) => store.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
const countTasks = (store) => store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
const countRuns = (store) => store.db.prepare('SELECT COUNT(*) AS n FROM runs').get().n;

function worktreeEntries(dir) {
  const root = join(dir, 'worktrees');
  return existsSync(root) ? readdirSync(root) : [];
}

function goodDraft(overrides = {}) {
  return {
    name: 'plan',
    tasks: [
      { key: 'a', agent: 'claude', prompt: 'task A', write_paths: ['src/a.js'] },
      {
        key: 'b', agent: 'claude', prompt: 'task B',
        write_paths: ['test/c.js'], dependsOn: ['a']
      }
    ],
    ...overrides
  };
}

function errorCodes(plan) {
  return (plan.validation?.errors ?? []).map((entry) => entry.code);
}

// ---------------------------------------------------------------------------
// 1. Lifecycle: validated -> confirmed -> landed
// ---------------------------------------------------------------------------
test('3.4 plan: a valid draft validates without allocating anything', () => {
  const dir = tempDir('p34-validate-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const plan = built.plans.submit({ draft: goodDraft(), createdBy: 'muse' });
    assert.equal(plan.state, 'validated');
    assert.deepEqual(plan.validation.errors, []);
    assert.equal(plan.created_by, 'muse');
    assert.equal(countTasks(store), 0, 'validation must not create tasks');
    assert.equal(countRuns(store), 0, 'validation must not create Runs');
    assert.equal(countSessions(store), 0, 'validation must not create sessions');
    assert.deepEqual(worktreeEntries(dir), [], 'validation must not create worktrees');
    assert.ok(plan.validated_hash);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 plan: confirmation lands exactly the draft tasks with mapped dependencies', () => {
  const dir = tempDir('p34-land-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const plan = built.plans.submit({ draft: goodDraft() });
    const landed = built.plans.confirm({ planId: plan.plan_id, confirmedBy: 'user' });

    assert.equal(landed.state, 'landed');
    assert.equal(landed.confirmed_by, 'user');
    assert.ok(landed.confirmed_at && landed.landed_at);
    assert.equal(landed.landed_tasks.length, 2);
    assert.equal(countTasks(store), 2, 'exactly the draft tasks were created');
    assert.equal(countRuns(store), 2);
    assert.equal(countSessions(store), 2);

    const idByKey = new Map(landed.landed_tasks.map((entry) => [entry.key, entry.task_id]));
    const a = store.getTask(idByKey.get('a'));
    const b = store.getTask(idByKey.get('b'));
    assert.equal(a.prompt, 'task A');
    assert.equal(b.prompt, 'task B');
    assert.deepEqual(JSON.parse(b.depends_on_json), [a.id], 'b depends on the landed a id');
    assert.deepEqual(JSON.parse(b.write_paths_json), ['test/c.js']);
    assert.equal(b.state, 'PENDING', 'the queued task is visible before any execution');

    // Confirmation is idempotent-safe: a second call must not create more tasks.
    assert.throws(
      () => built.plans.confirm({ planId: plan.plan_id, confirmedBy: 'user' }),
      (error) => error.code === 'plan_already_confirmed'
    );
    assert.equal(countTasks(store), 2);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 plan: an unconfirmed or unvalidated plan never creates tasks', () => {
  const dir = tempDir('p34-unconfirmed-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    // Validated but never confirmed.
    const validated = built.plans.submit({ draft: goodDraft() });
    assert.equal(validated.state, 'validated');
    assert.equal(countTasks(store), 0);

    // Editing the draft clears validation; confirm refuses.
    built.plans.update({
      planId: validated.plan_id,
      draft: goodDraft({ name: 'edited' })
    });
    assert.equal(built.plans.get({ planId: validated.plan_id }).state, 'draft');
    assert.throws(
      () => built.plans.confirm({ planId: validated.plan_id }),
      (error) => error.code === 'plan_not_validated'
    );

    // A rejected draft also refuses confirmation.
    const rejected = built.plans.submit({ draft: { tasks: [] } });
    assert.equal(rejected.state, 'rejected');
    assert.throws(
      () => built.plans.confirm({ planId: rejected.plan_id }),
      (error) => error.code === 'plan_not_validated'
    );
    assert.equal(countTasks(store), 0, 'nothing landed');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 plan: a stale validation cannot land', () => {
  const dir = tempDir('p34-stale-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const plan = built.plans.submit({ draft: goodDraft() });
    assert.equal(plan.state, 'validated');

    // Simulate a draft mutated behind the service's back (a stale validation).
    const tampered = goodDraft();
    tampered.tasks[0].prompt = 'changed after validation';
    store.updatePlan(plan.plan_id, { draft_json: JSON.stringify(tampered) });

    assert.throws(
      () => built.plans.confirm({ planId: plan.plan_id }),
      (error) => error.code === 'plan_stale_validation'
    );
    assert.equal(built.plans.get({ planId: plan.plan_id }).state, 'draft');
    assert.equal(countTasks(store), 0, 'a stale plan never lands');

    // Re-validating the edited draft makes it confirmable again.
    assert.equal(built.plans.validate({ planId: plan.plan_id }).state, 'validated');
    assert.equal(built.plans.confirm({ planId: plan.plan_id }).state, 'landed');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 plan: a rejected plan is re-submittable after fixing', () => {
  const dir = tempDir('p34-refix-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const rejected = built.plans.submit({
      draft: { tasks: [{ key: 'a', agent: 'nobody', prompt: 'x' }] }
    });
    assert.equal(rejected.state, 'rejected');
    assert.ok(errorCodes(rejected).includes('plan_member_not_executor'));

    built.plans.update({ planId: rejected.plan_id, draft: goodDraft() });
    const fixed = built.plans.validate({ planId: rejected.plan_id });
    assert.equal(fixed.state, 'validated');
    assert.equal(built.plans.confirm({ planId: rejected.plan_id }).state, 'landed');
    assert.equal(countTasks(store), 2);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 2. Malformed drafts, cycles and write-range ordering
// ---------------------------------------------------------------------------
test('3.4 plan: malformed drafts are rejected with structured errors', () => {
  const dir = tempDir('p34-malformed-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const cases = [
      { draft: { tasks: [] }, code: 'plan_empty' },
      { draft: { tasks: [{ key: 'a', agent: 'claude', prompt: 'x' }], extra: 1 }, code: 'plan_unknown_field' },
      { draft: { tasks: [{ key: 'a', agent: 'claude', prompt: 'x', cwd: '/tmp' }] }, code: 'plan_unknown_task_field' },
      { draft: { tasks: [{ key: 'a', prompt: 'x' }] }, code: 'plan_agent_required' },
      { draft: { tasks: [{ key: 'a', agent: 'claude' }] }, code: 'plan_prompt_required' },
      {
        draft: { tasks: [
          { key: 'a', agent: 'claude', prompt: 'x' },
          { key: 'a', agent: 'claude', prompt: 'y' }
        ] },
        code: 'plan_duplicate_key'
      },
      { draft: { tasks: [{ key: 'a', agent: 'claude', prompt: 'x', dependsOn: ['a'] }] }, code: 'plan_self_dependency' },
      { draft: { tasks: [{ key: 'a', agent: 'claude', prompt: 'x', dependsOn: ['nope'] }] }, code: 'plan_unknown_dependency' },
      { draft: { tasks: [{ key: 'a', agent: 'claude', prompt: 'x', role: 'reviewer' }] }, code: 'plan_review_of_required' }
    ];
    for (const entry of cases) {
      const plan = built.plans.submit({ draft: entry.draft });
      assert.equal(plan.state, 'rejected', `expected rejected for ${entry.code}`);
      assert.ok(errorCodes(plan).includes(entry.code),
        `expected ${entry.code}, got ${errorCodes(plan).join(',')}`);
    }
    assert.equal(countTasks(store), 0);
    assert.equal(countSessions(store), 0);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 plan: a dependency cycle is rejected and names the cycle', () => {
  const dir = tempDir('p34-cycle-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const plan = built.plans.submit({
      draft: {
        tasks: [
          { key: 'a', agent: 'claude', prompt: 'A', dependsOn: ['b'] },
          { key: 'b', agent: 'claude', prompt: 'B', dependsOn: ['a'] }
        ]
      }
    });
    assert.equal(plan.state, 'rejected');
    const error = plan.validation.errors.find((entry) => entry.code === 'plan_dependency_cycle');
    assert.ok(error, 'the cycle is named');
    assert.ok(error.cycle.length >= 3);
    assert.equal(error.cycle[0], error.cycle[error.cycle.length - 1]);
    assert.equal(countTasks(store), 0);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 plan: overlapping write ranges need an explicit dependency order', () => {
  const dir = tempDir('p34-write-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const conflict = built.plans.submit({
      draft: {
        tasks: [
          { key: 'a', agent: 'claude', prompt: 'A', write_paths: ['src/a.js'] },
          { key: 'b', agent: 'claude', prompt: 'B', write_paths: ['src/a.js'] }
        ]
      }
    });
    assert.equal(conflict.state, 'rejected');
    const error = conflict.validation.errors.find((entry) => entry.code === 'plan_write_range_conflict');
    assert.ok(error, 'the overlap is rejected');
    assert.deepEqual(error.tasks.sort(), ['a', 'b']);
    assert.deepEqual(error.overlapping_paths, ['src/a.js']);

    const ordered = built.plans.submit({
      draft: {
        tasks: [
          { key: 'a', agent: 'claude', prompt: 'A', write_paths: ['src/a.js'] },
          { key: 'b', agent: 'claude', prompt: 'B', write_paths: ['src/a.js'], dependsOn: ['a'] }
        ]
      }
    });
    assert.equal(ordered.state, 'validated');
    assert.equal(countTasks(store), 0);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 plan: an existing pending task with an overlapping range rejects the plan', () => {
  const dir = tempDir('p34-existing-write-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const running = scheduler.createTask({ agent: 'claude', prompt: 'existing', writePaths: ['src/a.js'] });
    const plan = built.plans.submit({
      draft: { tasks: [{ key: 'a', agent: 'claude', prompt: 'new', write_paths: ['src/a.js'] }] }
    });
    assert.equal(plan.state, 'rejected');
    const error = plan.validation.errors.find((entry) => entry.code === 'plan_write_range_conflict');
    assert.ok(error);
    assert.deepEqual(error.tasks.sort(), [running.task_id, 'a'].sort());
    assert.deepEqual(error.overlapping_paths, ['src/a.js']);
    assert.equal(countTasks(store), 1, 'the existing task is untouched');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 3. Reviewer rules
// ---------------------------------------------------------------------------
test('3.4 plan: reviewer drafts must be complete, read-only and worktree-capable', () => {
  const dir = tempDir('p34-reviewer-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const base = { key: 'a', agent: 'claude', prompt: 'author' };
    const reviewer = (extra = {}) => ({
      key: 'r', agent: 'claude', prompt: 'review', role: 'reviewer', ...extra
    });

    const missing = built.plans.submit({ draft: { tasks: [base, reviewer()] } });
    assert.equal(missing.state, 'rejected');
    assert.ok(errorCodes(missing).includes('plan_review_of_required'));

    const writes = built.plans.submit({
      draft: { tasks: [base, reviewer({ review_of: 'a', write_paths: ['src/a.js'] })] }
    });
    assert.equal(writes.state, 'rejected');
    assert.ok(errorCodes(writes).includes('reviewer_cannot_write'));

    const unknown = built.plans.submit({
      draft: { tasks: [base, reviewer({ review_of: 'nope' })] }
    });
    assert.equal(unknown.state, 'rejected');
    assert.ok(errorCodes(unknown).includes('plan_review_of_unknown'));

    // A same-plan reviewer is valid, and the implied review_of edge is
    // persisted as a dependency on landing.
    const valid = built.plans.submit({
      draft: { tasks: [base, reviewer({ review_of: 'a' })] }
    });
    assert.equal(valid.state, 'validated');
    const landed = built.plans.confirm({ planId: valid.plan_id });
    const byKey = new Map(landed.landed_tasks.map((entry) => [entry.key, entry.task_id]));
    const reviewerRow = store.getTask(byKey.get('r'));
    assert.deepEqual(JSON.parse(reviewerRow.review_json), {
      role: 'reviewer', review_of: byKey.get('a'), verdict: null, comment: null
    });
    assert.deepEqual(JSON.parse(reviewerRow.depends_on_json), [byKey.get('a')]);

    // Shared/non-worktree mode cannot enforce read-only: rejected visibly.
    const sharedDir = tempDir('p34-reviewer-shared-');
    let sharedStore = null;
    let sharedScheduler = null;
    try {
      const sharedConfig = makeConfig(sharedDir, {
        maxParallel: 0, taskWorktrees: false, executorWorkspace: sharedDir
      });
      sharedStore = new Store(sharedConfig.dbPath, sharedConfig.dataDir);
      const { executor } = fakeExecutor();
      sharedScheduler = new Scheduler(sharedStore, sharedConfig, { executors: { claude: executor } });
      const sharedPlans = new PlanService({
        store: sharedStore, config: sharedConfig, scheduler: sharedScheduler
      });
      const author = seedTask(sharedStore, { agent: 'claude', cwd: sharedDir, state: 'COMPLETED' });
      const sharedPlan = sharedPlans.submit({
        draft: {
          tasks: [
            { key: 'a', agent: 'claude', prompt: 'author' },
            { key: 'r', agent: 'claude', prompt: 'review', role: 'reviewer', review_of: author.id }
          ]
        }
      });
      assert.equal(sharedPlan.state, 'rejected');
      assert.ok(errorCodes(sharedPlan).includes('reviewer_requires_worktree'));
      assert.equal(countTasks(sharedStore), 1, 'only the seeded author exists');
    } finally {
      stopTimers(sharedScheduler);
      cleanup(sharedDir, sharedStore);
    }
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 plan: an existing COMPLETED task is a valid review target', () => {
  const dir = tempDir('p34-review-existing-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const author = seedTask(store, { agent: 'claude', cwd: built.repo, state: 'COMPLETED' });

    const valid = built.plans.submit({
      draft: {
        tasks: [{ key: 'r', agent: 'claude', prompt: 'review', role: 'reviewer', review_of: author.id }]
      }
    });
    assert.equal(valid.state, 'validated');
    const landed = built.plans.confirm({ planId: valid.plan_id });
    const reviewerId = landed.landed_tasks[0].task_id;
    assert.deepEqual(JSON.parse(store.getTask(reviewerId).depends_on_json), [author.id]);

    const pending = seedTask(store, { agent: 'claude', cwd: built.repo, state: 'PENDING' });
    const invalid = built.plans.submit({
      draft: {
        tasks: [{ key: 'r2', agent: 'claude', prompt: 'review', role: 'reviewer', review_of: pending.id }]
      }
    });
    assert.equal(invalid.state, 'rejected');
    assert.ok(errorCodes(invalid).includes('plan_review_of_not_completed'));
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 plan: chat-scoped member validation', () => {
  const dir = tempDir('p34-chat-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);
    const chatId = seedChat(store);

    const missingMember = built.plans.submit({
      draft: { chat_id: chatId, tasks: [{ key: 'a', agent: 'claude', prompt: 'x' }] }
    });
    assert.equal(missingMember.state, 'rejected');
    assert.ok(errorCodes(missingMember).includes('plan_member_not_in_chat'));

    store.upsertChatParticipant({
      chat_id: chatId, participant_id: 'claude', kind: 'agent', role: 'claude', display_name: 'claude'
    });
    const valid = built.plans.submit({
      draft: { chat_id: chatId, tasks: [{ key: 'a', agent: 'claude', prompt: 'x' }] }
    });
    assert.equal(valid.state, 'validated');
    assert.equal(valid.chat_id, chatId);

    const unknownChat = built.plans.submit({
      draft: { chat_id: 'no-such-chat', tasks: [{ key: 'a', agent: 'claude', prompt: 'x' }] }
    });
    assert.equal(unknownChat.state, 'rejected');
    assert.ok(errorCodes(unknownChat).includes('plan_chat_not_found'));
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 4. Tool surface and confirmation authority
// ---------------------------------------------------------------------------
test('3.4 plan tools: Muse may plan but only the user may confirm', async () => {
  const dir = tempDir('p34-tools-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const makeHandlers = (auth) => {
      const handlers = new Map();
      registerTools({
        registerTool(name, _definition, handler) { handlers.set(name, handler); }
      }, {
        scheduler, store, messages: null, approvals: {}, chats: null, files: null,
        config: scheduler.config, plans: built.plans
      }, auth);
      return handlers;
    };

    const muse = makeHandlers(authMuse);
    const submitted = await muse.get('plan_submit')({ draft: goodDraft() });
    assert.equal(submitted.isError, undefined);
    const submittedBody = JSON.parse(submitted.content[0].text);
    assert.equal(submittedBody.state, 'validated');

    const denied = await muse.get('plan_confirm')({ plan_id: submittedBody.plan_id });
    assert.equal(denied.isError, true);
    const deniedBody = JSON.parse(denied.content[0].text);
    assert.equal(deniedBody.error, 'forbidden');
    assert.equal(deniedBody.status, 403);
    assert.equal(countTasks(store), 0);

    const human = makeHandlers(authHuman);
    const confirmed = await human.get('plan_confirm')({ plan_id: submittedBody.plan_id });
    assert.equal(confirmed.isError, undefined);
    const confirmedBody = JSON.parse(confirmed.content[0].text);
    assert.equal(confirmedBody.state, 'landed');
    assert.equal(confirmedBody.confirmed_by, 'user');
    assert.equal(countTasks(store), 2);

    const status = await muse.get('plan_status')({ plan_id: submittedBody.plan_id });
    const statusBody = JSON.parse(status.content[0].text);
    assert.equal(statusBody.state, 'landed');
    assert.equal(statusBody.landed_tasks.length, 2);

    const list = await muse.get('plan_list')({ state: 'landed' });
    assert.equal(JSON.parse(list.content[0].text).plans.length, 1);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 5. Fold-in E-1: rejected plans leave no session row
// ---------------------------------------------------------------------------
test('3.4 E-1: a write-range rejection leaves no session row', () => {
  const dir = tempDir('p34-e1-write-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir);
    ({ store, scheduler } = built);

    const first = scheduler.createTask({ agent: 'claude', prompt: 'first', writePaths: ['src/a.js'] });
    const sessionsAfterFirst = countSessions(store);
    assert.equal(sessionsAfterFirst, 1);

    assert.throws(
      () => scheduler.createTask({ agent: 'claude', prompt: 'second', writePaths: ['src/a.js'] }),
      (error) => error.code === 'write_range_conflict'
    );
    assert.equal(countSessions(store), sessionsAfterFirst,
      'the write-range rejection happens before ensureSession');
    assert.equal(store.getTask(first.task_id).state, 'PENDING');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 E-1: a divergent-harvest rejection leaves no session row', () => {
  const dir = tempDir('p34-e1-divergent-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { maxParallel: 2 });
    ({ store, scheduler } = built);

    const a = scheduler.createTask({ agent: 'claude', prompt: 'A' });
    writeFileSync(join(store.getTask(a.task_id).cwd, 'src', 'a.js'), 'A\n', 'utf8');
    complete(built.contexts, a.task_id);

    const b = scheduler.createTask({ agent: 'claude', prompt: 'B' });
    writeFileSync(join(store.getTask(b.task_id).cwd, 'test', 'c.js'), 'B\n', 'utf8');
    complete(built.contexts, b.task_id);

    const sessionsBefore = countSessions(store);
    assert.throws(
      () => scheduler.createTask({
        agent: 'claude', prompt: 'C', dependsOn: [a.task_id, b.task_id]
      }),
      (error) => error.code === 'dependency_baseline_divergence'
    );
    assert.equal(countSessions(store), sessionsBefore,
      'the divergence rejection happens before ensureSession');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 6. Fold-in E-2: every verdictless reviewer ending explains itself
// ---------------------------------------------------------------------------
test('3.4 E-2: a reviewer cancelled while queued explains itself on the target timeline', () => {
  const dir = tempDir('p34-e2-cancel-');
  let store = null;
  let scheduler = null;
  try {
    const built = build(dir, { maxParallel: 1 });
    ({ store, scheduler } = built);

    const author = scheduler.createTask({ agent: 'claude', prompt: 'author' });
    complete(built.contexts, author.task_id);
    assert.equal(store.getTask(author.task_id).state, 'COMPLETED');

    // Occupy the only execution slot so the reviewer stays queued.
    const blocker = scheduler.createTask({ agent: 'claude', prompt: 'blocker' });
    assert.equal(store.getTask(blocker.task_id).state, 'WORKING');

    const reviewer = scheduler.createTask({
      agent: 'claude', prompt: 'review', role: 'reviewer',
      reviewOf: author.task_id, dependsOn: blocker.task_id
    });
    assert.equal(store.getTask(reviewer.task_id).state, 'PENDING');
    assert.ok(scheduler.queue.includes(reviewer.task_id));

    scheduler.cancel(reviewer.task_id);
    assert.equal(store.getTask(reviewer.task_id).state, 'CANCELLED');
    assert.equal(scheduler.statusPayload(store.getTask(author.task_id)).review.state, 'pending_review');

    const logs = store.getLogs(author.task_id).map((row) => row.line).join('\n');
    assert.match(logs, new RegExp(`reviewer task ${reviewer.task_id} ended without a verdict`),
      'the target timeline explains why its dependents still wait');
    assert.match(logs, /cancelled while queued/);
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});

test('3.4 E-2: restart recovery of a verdictless reviewer explains itself on the target timeline', async () => {
  const dir = tempDir('p34-e2-restart-');
  let store = null;
  let scheduler1 = null;
  let scheduler2 = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const config = schedulerConfig(dir, repo, { maxParallel: 2 });
    const { executor, contexts } = fakeExecutor();
    scheduler1 = new Scheduler(store, config, { executors: { claude: executor } });

    const author = scheduler1.createTask({ agent: 'claude', prompt: 'author' });
    complete(contexts, author.task_id);
    assert.equal(store.getTask(author.task_id).state, 'COMPLETED');

    const reviewer = scheduler1.createTask({
      agent: 'claude', prompt: 'review', role: 'reviewer', reviewOf: author.task_id
    });
    assert.equal(store.getTask(reviewer.task_id).state, 'WORKING');
    assert.equal(scheduler1.statusPayload(store.getTask(author.task_id)).review.state, 'pending_review');

    // Simulate an engine restart: the new instance owns a different lease.
    stopTimers(scheduler1);
    scheduler2 = new Scheduler(store, config, { executors: { claude: executor } });
    scheduler2.reconcile({ replay: false, reason: 'p34 restart' });
    await scheduler2.recoverySettled();

    assert.equal(store.getTask(reviewer.task_id).state, 'FAILED');
    assert.equal(scheduler2.statusPayload(store.getTask(author.task_id)).review.state, 'pending_review');
    const logs = store.getLogs(author.task_id).map((row) => row.line).join('\n');
    assert.match(logs, new RegExp(`reviewer task ${reviewer.task_id} ended without a verdict`),
      'the target timeline explains the missing verdict after recovery');
    assert.match(logs, /recovered after p34 restart/);
  } finally {
    stopTimers(scheduler1);
    stopTimers(scheduler2);
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 7. Schema v21 (additive + reversible)
// ---------------------------------------------------------------------------
test('3.4 schema v21 adds plan_drafts and its inverse is executable', () => {
  const dir = tempDir('p34-schema-');
  let store = null;
  try {
    store = new Store(join(dir, 'workbench.db'), dir);
    // Later phases add their own migrations; this test only requires that v21
    // itself applied (max >= 21).
    assert.ok(store.schemaVersion() >= 21);
    const tables = () => store.db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'"
    ).all().map((row) => row.name);
    assert.ok(tables().includes('plan_drafts'));
    const inverse = store.db.prepare('SELECT inverse FROM schema_version WHERE version = 21').get();
    assert.match(String(inverse?.inverse), /DROP TABLE IF EXISTS plan_drafts/);

    store.db.exec(inverse.inverse);
    store.db.prepare('DELETE FROM schema_version WHERE version = 21').run();
    store.close();
    store = new Store(join(dir, 'workbench.db'), dir);
    assert.ok(store.schemaVersion() >= 21);
    assert.ok(tables().includes('plan_drafts'), 'the table is re-created by the migration');
  } finally {
    cleanup(dir, store);
  }
});

// ---------------------------------------------------------------------------
// 8. Fold-in E-4 (3.4 review): an empty executor set must not accept anyone
// ---------------------------------------------------------------------------
test('3.4 E-4: no configured executors rejects every member at validation time', () => {
  const dir = tempDir('p34-e4-exec-');
  let store = null;
  let scheduler = null;
  try {
    const repo = makeTempRepo(dir);
    store = new Store(join(dir, 'workbench.db'), dir);
    const config = schedulerConfig(dir, repo, { maxParallel: 0 });
    // Deliberately empty: middleware can only hit this in a test-injected
    // scheduler, and it used to let any agent string through to landing.
    scheduler = new Scheduler(store, config, { executors: {} });
    const plans = new PlanService({ store, config, scheduler });

    const plan = plans.submit({ draft: goodDraft() });
    assert.equal(plan.state, 'rejected');
    assert.deepEqual(errorCodes(plan), ['plan_no_executors', 'plan_no_executors']);
    assert.equal(countTasks(store), 0, 'a rejected plan creates no tasks');
    assert.equal(countSessions(store), 0, 'a rejected plan creates no sessions');
  } finally {
    stopTimers(scheduler);
    cleanup(dir, store);
  }
});
