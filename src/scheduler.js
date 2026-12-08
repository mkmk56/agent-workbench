import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import crossSpawn from 'cross-spawn';
import { BLOCKER, ORCH_STATE, PROCESS_STATE, TURN_STATE, deriveState } from './state.js';
import { RUN_EVENT, RUN_STATE, isRunTerminal } from './runs.js';
import { MODEL_SOURCE, normalizeModel, resolveAgentModel, resolveTaskModel } from './models.js';
import {
  createTaskWorktree, detectRepoRoot, harvestBranchName, harvestTaskWorktree,
  isAncestorCommit, isUnderWorktreeRoot, removeTaskWorktree, resolveCommit,
  worktreeStatus
} from './worktree.js';
import { findWriteOverlap, normalizeWritePaths } from './write-range.js';
import { claudeExecutor } from './executors/claude.js';
import { dshExecutor } from './executors/dsh.js';
import { agyExecutor } from './executors/agy.js';
import { terminateTree } from './executors/process.js';
import { issueAgentToken } from './auth.js';
import { BUILTIN_PARTICIPANTS } from './agents.js';
import { resolveAgyCommand } from './config.js';
import { cleanupTaskMcpConfig } from './mcp-config.js';
import { RunBridgeManager } from './run-bridge.js';

const TERMINAL = new Set([ORCH_STATE.COMPLETED, ORCH_STATE.FAILED, ORCH_STATE.CANCELLED]);

const EXECUTORS = { claude: claudeExecutor, dsh: dshExecutor, agy: agyExecutor };

function summaryText(value, max = 300) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max)}…(${text.length})` : text;
}

export class Scheduler {
  constructor(store, config, { executors = EXECUTORS } = {}) {
    this.store = store;
    this.config = config;
    // Injectable only so tests can launch a real Scheduler around a fake
    // executor. Production constructions use the built-in map.
    this.executors = executors;
    this.queue = [];
    this.running = new Map();
    // 1.5b/R10: task ids currently held back because another Run already owns
    // their session. Used only to log the hold once per task instead of on
    // every pump pass.
    this._sessionHoldLogged = new Set();
    // Phase 3.1: task ids currently held back because another Run owns the
    // global exclusive write slot (SharedWrite / non-Git fallback). Logged once
    // per task, mirroring _sessionHoldLogged.
    this._writeSlotHoldLogged = new Set();
    // Phase 3.2: task ids held back because a running task declares an
    // overlapping write range (and no dependency orders them). Logged once.
    this._writeRangeHoldLogged = new Set();
    // Phase 3.3: task ids held back because a dependency is not done yet.
    // Logged once so the task timeline explains why the DAG has not released it.
    this._dependencyHoldLogged = new Set();
    // The repository root is static for a Scheduler's lifetime; overlap checks
    // run on every pump/status call, so resolve it once.
    this._repoRootCache = undefined;
    this.pumping = false;
    this.versionCache = null;
    this.sweepTimer = null;
    // Phase 1.4: identity for Run leases. A Run whose lease_owner is not this
    // instance belongs to a dead engine and is recovered as INTERRUPTED.
    this.instanceId = randomUUID();
    // Recovery of persisted CANCELLING tasks is asynchronous (it verifies the
    // kill). reconcile() stays synchronous; tests can await this promise.
    this._recovery = Promise.resolve();
    // Phase 3 WakeService. Optional so scheduler-only tests keep working; when
    // present it is told about every terminal state of a tracked wake task.
    this.wake = null;
    // Phase 3.5: one loopback MCP endpoint per live Run. Disabled unless the
    // installation opts in (production config enables it; scheduler-only test
    // configs leave the flag unset so no listener is created).
    this.runBridge = config.runBridgeEnabled
      ? new RunBridgeManager({ store, config, scheduler: this })
      : null;
    // reconcile() is called explicitly by server.js after MessageService is
    // wired (P1-1). Running it in the constructor would mark tasks failed
    // before the message layer exists, so pending deliveries could not replay.
  }

  _now() {
    return new Date().toISOString();
  }

  createTask({
    agent, prompt, cwd, sessionId, model, timeoutMs, threadId, originMessageId, chatId, workspaceMode,
    dependsOn, writePaths, role, reviewOf
  }) {
    const executor = this.executors[agent];
    if (!executor) throw new Error(`unknown agent: ${agent}`);
    if (typeof prompt !== 'string' || prompt.length === 0) throw new Error('prompt must be a non-empty string');

    // Phase 2.3 (Q12 B): bound the waiting queue before allocating anything.
    // This is a pre-check, so a rejected task leaves no task row, Run, session
    // or worktree behind. Concurrency saturation is not an error: those tasks
    // stay PENDING and task_status reports their position and reason.
    const { maxQueueTasks } = this._queuePolicy();
    if (Number.isFinite(maxQueueTasks) && this.queue.length >= maxQueueTasks) {
      const error = new Error(
        `task queue is full (${this.queue.length}/${maxQueueTasks}); `
        + 'wait for running tasks to finish or cancel queued tasks');
      error.code = 'queue_full';
      error.status = 429;
      error.queue_size = this.queue.length;
      error.queue_limit = maxQueueTasks;
      throw error;
    }

    const id = randomUUID();
    const now = this._now();

    // Phase 1.6: choose the workspace before writing the task row, because cwd
    // is part of the row. Only an absent cwd means "use the default"; any cwd
    // the caller supplied is explicit and is honoured (B2). Worktree failure
    // falls back to the shared workspace.
    //
    // B3: a GUI "rerun" replays task_status.cwd verbatim. For a worktree task
    // that directory was removed at finish(), so it is a stale path under
    // worktreeRoot, not a user error. Reallocate instead of throwing, and
    // record the retry lineage (attempt N+1 of the task named by the worktree
    // directory). This is decided here once, not by each UI caller.
    const requestedCwd = cwd || null;
    const staleWorktreeCwd = requestedCwd
      && this._isTaskWorktree(requestedCwd)
      && !existsSync(requestedCwd);
    const retryOfTaskId = staleWorktreeCwd ? basename(requestedCwd) : null;
    const retrySource = retryOfTaskId ? this.store.getTask(retryOfTaskId) : null;
    const priorRun = retrySource ? this.store.getLatestRunForTask(retrySource.id) : null;
    const attempt = priorRun ? Math.max(1, Number(priorRun.attempt) || 1) + 1 : 1;

    // Phase 3.2: the declared write range (paths/globs) and the explicit
    // dependency ids are persisted with the task. The dependency ids drive
    // both the harvest baseline (3.1.x) and overlap serialisation (3.2).
    let dependencyIds = this._normalizeDependencyIds(dependsOn);
    let declaredWritePaths = normalizeWritePaths(writePaths);
    let taskRole = role === 'reviewer' ? 'reviewer' : null;
    let reviewOfId = reviewOf ? String(reviewOf).trim() : null;
    if (role != null && role !== 'reviewer' && role !== 'author') {
      const error = new Error(`unknown task role: ${role}`);
      error.code = 'invalid_task_role';
      error.status = 400;
      throw error;
    }

    // Phase 3.2 errata E-3: a GUI retry/replay passes only cwd+prompt (it
    // replays task_status.cwd), so without inheriting the retried task's
    // contract the new attempt silently loses its dependency ordering and
    // write range. Inherit both columns when the caller did not supply them,
    // then let the plan-time check below re-validate the inherited edges.
    // Phase 3.3: a reviewer retry keeps its read-only role and target.
    if (retrySource) {
      if (dependencyIds.length === 0) {
        dependencyIds = this._normalizeDependencyIds(this._dependencyIdsOf(retrySource));
      }
      if (declaredWritePaths.length === 0) {
        declaredWritePaths = normalizeWritePaths(this._declaredWritePaths(retrySource));
      }
      const priorReview = this._reviewInfo(retrySource);
      if (!taskRole && priorReview?.role === 'reviewer') {
        taskRole = 'reviewer';
        reviewOfId = priorReview.review_of ?? reviewOfId;
      }
    }

    if (taskRole === 'reviewer') {
      if (!reviewOfId) {
        const error = new Error('a reviewer task requires review_of (the task it reviews)');
        error.code = 'review_of_required';
        error.status = 400;
        throw error;
      }
      if (!this.store.getTask(reviewOfId)) {
        const error = new Error(`review_of task not found: ${reviewOfId}`);
        error.code = 'review_of_not_found';
        error.status = 404;
        error.details = { review_of: reviewOfId };
        throw error;
      }
      if (declaredWritePaths.length > 0) {
        const error = new Error('a reviewer is read-only and cannot declare write_paths');
        error.code = 'reviewer_cannot_write';
        error.status = 400;
        throw error;
      }
      dependencyIds = this._normalizeDependencyIds([reviewOfId, ...dependencyIds]);
    }

    // Phase 3.3 (plan-time DAG validation): reject unknown dependencies, self
    // edges and cycles transitively through the persisted depends_on_json.
    // Phase 3.3.x (E-4): this runs before the session row and any filesystem
    // allocation, so a rejected plan leaves no session, task row, Run or
    // worktree behind.
    this._validateDependencyGraph({ taskId: id, dependencyIds });

    // Validate the session before touching the filesystem: a bad session id
    // must not leave an allocated worktree behind. The session ROW is created
    // later (3.4 fold-in E-1): a plan rejected for divergent harvests, a
    // non-worktree reviewer or a write-range conflict must leave no session
    // row, and those checks run below.
    let resume = false;
    let sessionIdFinal = sessionId || null;
    if (sessionIdFinal) {
      const session = this.store.getSession(sessionIdFinal);
      if (!session) throw new Error(`session not found: ${sessionIdFinal}`);
      if (session.agent !== agent) throw new Error(`session ${sessionIdFinal} belongs to ${session.agent}, not ${agent}`);
      resume = true;
    } else {
      sessionIdFinal = randomUUID();
    }

    // Phase 3.1.x (E-2): a task that depends on an earlier task bases its
    // worktree on that dependency's latest harvest commit (the harvest/<id>
    // branch), so chained work sees prior results instead of a stale HEAD.
    // Phase 3.3 (E-1/E-3): multiple dependencies must converge on one harvest
    // baseline. Divergent sibling harvests are rejected visibly here when the
    // harvests already exist; otherwise the dispatch-time check rejects them.
    const dependencyBase = this._resolveWorktreeBase(dependencyIds);
    const worktreeExpected = !requestedCwd && workspaceMode !== 'shared'
      && (taskRole === 'reviewer' || this.config.taskWorktrees !== false);
    if (dependencyBase.divergent && worktreeExpected) {
      const error = new Error(
        `dependency harvests diverge: ${dependencyBase.harvests
          .filter((entry) => entry.commit)
          .map((entry) => `${entry.task_id}@${String(entry.commit).slice(0, 12)}`)
          .join(', ')}; pick one baseline explicitly (no automatic three-way merge)`
      );
      error.code = 'dependency_baseline_divergence';
      error.status = 409;
      error.details = {
        divergent_harvests: dependencyBase.harvests
          .filter((entry) => entry.commit)
          .map((entry) => ({ task_id: entry.task_id, harvest_commit: entry.commit }))
      };
      throw error;
    }
    const workspace = this._allocateWorkspace({
      taskId: id,
      requestedCwd: staleWorktreeCwd ? null : requestedCwd,
      workspaceMode,
      baseRef: dependencyBase.ref,
      readOnly: taskRole === 'reviewer'
    });
    // Phase 3.3.x (E-2): read-only can only be enforced in an isolated
    // worktree. In shared/non-Git/explicit-cwd mode the reviewer would run in
    // the live workspace; nothing would harvest or roll back its writes, so a
    // "read-only" reviewer could mutate main. Reject it visibly instead.
    if (taskRole === 'reviewer' && workspace.mode !== 'worktree') {
      const error = new Error(
        `a reviewer requires an isolated worktree; resolved workspace mode '${workspace.mode}' `
        + 'cannot enforce read-only (shared/non-Git mode is not safe for a reviewer)'
      );
      error.code = 'reviewer_requires_worktree';
      error.status = 409;
      error.details = {
        workspace_mode: workspace.mode,
        ...(workspace.error ? { workspace_error: workspace.error } : {})
      };
      throw error;
    }
    const dir = workspace.cwd;
    try {
      if (!statSync(dir).isDirectory()) throw new Error('not a directory');
    } catch {
      if (workspace.mode === 'worktree') this._removeWorktreePath(workspace.worktreePath);
      throw new Error(`cwd does not exist or is not a directory: ${dir}`);
    }

    // Phase 3.2 (plan-time enforcement): reject a plan whose declared write
    // ranges overlap a PENDING task with no dependency ordering. A range that
    // overlaps an already-running task is accepted but parked by the Run-start
    // gate (defence in depth); the caller must still add a dependency edge to
    // make the serialisation explicit.
    let runningWriteOverlaps = [];
    try {
      runningWriteOverlaps = this._validateWritePlan({
        taskId: id,
        workspace,
        writePaths: declaredWritePaths,
        dependencyIds
      });
    } catch (error) {
      if (workspace.mode === 'worktree') this._removeWorktreePath(workspace.worktreePath);
      throw error;
    }

    const timeout = Math.max(1000, Number(timeoutMs) || this.config.taskTimeoutMs);
    // Phase 2.6 (Q14=B): resolve the member's model here, once. The executor
    // receives this exact value, and both the Task and the Run record it so a
    // later config change cannot rewrite what actually ran.
    const modelInfo = resolveTaskModel(this.config, agent, model);
    const task = {
      id,
      session_id: sessionIdFinal,
      agent,
      cwd: dir,
      prompt,
      state: ORCH_STATE.PENDING,
      process_state: PROCESS_STATE.CREATED,
      turn_state: TURN_STATE.NONE,
      blocker: null,
      created_at: now,
      updated_at: now,
      last_activity_at: now,
      exit_code: null,
      pid: null,
      tokens_json: null,
      files_modified_json: null,
      summary: null,
      timeout_ms: timeout,
      stale_after_ms: this.config.staleAfterMs,
      resume: resume ? 1 : 0,
      model: modelInfo.model,
      model_source: modelInfo.source,
      // Phase 3.2: persisted declarations. JSON text keeps the schema additive
      // (v19) and reversible.
      write_paths_json: declaredWritePaths.length > 0 ? JSON.stringify(declaredWritePaths) : null,
      depends_on_json: dependencyIds.length > 0 ? JSON.stringify(dependencyIds) : null,
      // Phase 3.3: reviewer role. The verdict lives on the reviewed task; the
      // reviewer task records who it reviews.
      review_json: taskRole === 'reviewer'
        ? JSON.stringify({ role: 'reviewer', review_of: reviewOfId, verdict: null, comment: null })
        : null
    };
    // Phase 3.4 fold-in E-1: every plan-time rejection (unknown/cyclic
    // dependency, divergent harvest baseline, non-worktree reviewer, write-range
    // conflict) has now passed. Only here does the session row get written, so
    // a rejected plan leaves no task, Run, worktree or session behind.
    this.store.ensureSession(sessionIdFinal, agent);
    let run;
    try {
      this.store.insertTask(task);
      this.store.setTaskThread(id, threadId || id, originMessageId || null);
      // P1-5: one execution row per run, written at creation with the provider
      // and model we can already prove. Claude's stream-json result later fills
      // the token/cost/latency columns; dsh reports usage from its ledger or
      // stays explicitly 'unknown'.
      this.store.insertExecution({
        execution_id: id,
        task_id: id,
        agent,
        provider: this._providerFor(agent),
        model: modelInfo.model,
        session_id: sessionIdFinal,
        usage_source: 'pending',
        created_at: now,
        updated_at: now
      });
      // Phase 1.4: one Run per attempt. The idempotency key is deterministic,
      // so a recovery/retry path cannot create a second attempt for a task that
      // was already queued.
      run = this.store.insertRun({
        run_id: randomUUID(),
        task_id: id,
        agent,
        attempt,
        state: RUN_STATE.QUEUED,
        parent_run_id: priorRun?.run_id ?? null,
        session_id: sessionIdFinal,
        cwd: dir,
        workspace_mode: workspace.mode,
        worktree_path: workspace.worktreePath ?? null,
        worktree_base_ref: workspace.baseRef ?? null,
        worktree_base_commit: workspace.baseCommit ?? null,
        workspace_exclusive: workspace.exclusive ? 1 : 0,
        model: modelInfo.model,
        model_source: modelInfo.source,
        provider: modelInfo.provider,
        idempotency_key: `task:${id}:attempt:${attempt}`,
        created_at: now,
        updated_at: now
      });
      this.store.appendRunEvent(run.run_id, {
        kind: RUN_EVENT.CREATED,
        to: RUN_STATE.QUEUED,
        taskState: ORCH_STATE.PENDING,
        detail: {
          workspace_mode: workspace.mode, cwd: dir,
          model: modelInfo.model, model_source: modelInfo.source, provider: modelInfo.provider
        }
      });
    } catch (error) {
      if (workspace.mode === 'worktree') this._removeWorktreePath(workspace.worktreePath);
      throw error;
    }

    // Phase 3.3: creating a reviewer freezes the reviewed task's dependents
    // until a verdict arrives. This is written after the reviewer row exists so
    // a failed createTask never leaves the target stuck.
    if (taskRole === 'reviewer' && reviewOfId) {
      try {
        this._setReviewInfo(reviewOfId, {
          state: 'pending_review',
          verdict: null,
          reviewer_task_id: id,
          comment: null,
          updated_at: this._now()
        });
        this.store.appendLog(reviewOfId, 'system',
          `review requested by reviewer task ${id} (role=reviewer, read-only); `
          + 'dependents wait for a verdict');
      } catch (error) {
        try {
          this.store.appendLog(id, 'system', `review state write failed: ${error.message}`);
        } catch { /* ignore */ }
      }
    }

    // A chat sub-task keeps its own thread but is linked to the group chat, so
    // its conclusion can be stamped back into that chat.
    if (chatId) {
      this.store.linkChatTask(chatId, id);
      // Running a task in a chat makes the executor a participant, which is
      // also the unit of its token's read/dispatch scope.
      this.store.upsertChatParticipant({
        chat_id: chatId,
        participant_id: agent,
        kind: 'agent',
        role: agent,
        display_name: agent,
        auto_participate: true
      });
    }
    this.store.appendLog(id, 'system',
      `queued agent=${agent} run=${run?.run_id ?? 'none'} workspace=${workspace.mode} `
      + `cwd=${dir} model=${modelInfo.model ?? 'cli-default'} model_source=${modelInfo.source} `
      + `thread=${threadId || id}${chatId ? ` chat=${chatId}` : ''}`);
    if (staleWorktreeCwd) {
      this.store.appendLog(id, 'system',
        `stale worktree cwd ${requestedCwd} no longer exists; reallocated workspace=${workspace.mode} `
        + `cwd=${dir} retry_of=${retrySource?.id ?? 'unknown'} attempt=${attempt}`);
    }
    if (workspace.error) {
      this.store.appendLog(id, 'system',
        `worktree unavailable (${workspace.error}); using shared workspace ${dir}`);
    }
    for (const note of dependencyBase.notes) {
      try { this.store.appendLog(id, 'system', note); } catch { /* ignore */ }
    }
    if (declaredWritePaths.length > 0) {
      try {
        this.store.appendLog(id, 'system', `write range: ${declaredWritePaths.join(', ')}`);
      } catch { /* ignore */ }
    }
    for (const hit of runningWriteOverlaps) {
      try {
        this.store.appendLog(id, 'system',
          `write range overlaps running task ${hit.task_id} on ${hit.paths.join(', ')}; `
          + 'task stays queued until that writer finishes (add depends_on to make it explicit)');
      } catch { /* ignore */ }
    }
    if (workspace.mode === 'worktree' && dependencyBase.ref) {
      try {
        this.store.appendLog(id, 'system',
          `worktree based on dependency harvest ${dependencyBase.ref}`);
      } catch { /* ignore */ }
    }
    this.queue.push(id);
    this.pump();
    return {
      task_id: id,
      session_id: sessionIdFinal,
      status: ORCH_STATE.PENDING,
      run_id: run?.run_id ?? null,
      workspace: workspace.mode,
      workspace_exclusive: Boolean(workspace.exclusive),
      cwd: dir,
      model: modelInfo.model,
      model_source: modelInfo.source,
      provider: modelInfo.provider
    };
  }

  // Phase 1.6 (Q4=C). B2: only an ABSENT cwd means "use the default". A cwd
  // the caller supplied is always explicit and is returned untouched, even
  // when it equals executorWorkspace or root (task_start's operator argument,
  // a rerun of a shared-workspace task). Internal callers that mean "default"
  // pass no cwd at all.
  _allocateWorkspace({ taskId, requestedCwd, workspaceMode, baseRef = null, readOnly = false }) {
    // B2: an explicit cwd is always honoured verbatim. It is outside the
    // worktree/shared-write model, so it never takes the exclusive slot.
    if (requestedCwd) return { cwd: requestedCwd, mode: 'explicit', exclusive: false };
    const fallback = this.config.executorWorkspace || this.config.root;

    // Phase 3.1: an explicit SharedWrite declaration degrades to the global
    // exclusive write slot, whether or not worktrees are enabled.
    if (workspaceMode === 'shared') {
      return { cwd: fallback, mode: 'shared', exclusive: !readOnly, declared: true, read_only: readOnly };
    }

    // Operators can still opt out of worktrees entirely; that restores the
    // legacy shared behaviour (no exclusive slot) rather than serialising every
    // task.
    if (this.config.taskWorktrees === false) {
      return { cwd: fallback, mode: 'shared', exclusive: false, read_only: readOnly };
    }

    const base = this.config.worktreeBase || this.config.root;
    const repoRoot = detectRepoRoot(base);
    if (!repoRoot) {
      // Non-Git (or a base that is not a repository root): a write task cannot
      // be isolated, so it degrades to the shared workspace and must hold the
      // global exclusive write slot. A reviewer never writes, so it must not
      // take that slot (Phase 3.3).
      return {
        cwd: fallback, mode: 'shared', exclusive: !readOnly, read_only: readOnly,
        error: `not a git repository: ${base}`
      };
    }
    const worktreeRoot = this.config.worktreeRoot || join(this.config.dataDir, 'worktrees');
    const created = createTaskWorktree({
      repoRoot,
      worktreeRoot,
      taskId,
      baseRef: baseRef || this.config.worktreeBaseRef || 'HEAD'
    });
    if (!created.ok) {
      // A failed worktree allocation is a degraded shared write: serialise it.
      // A reviewer still never takes the slot because it cannot write.
      return {
        cwd: fallback, mode: 'shared', exclusive: !readOnly, read_only: readOnly,
        error: created.error
      };
    }
    return {
      cwd: created.path,
      mode: 'worktree',
      worktreePath: created.path,
      baseRef: created.base_ref,
      baseCommit: created.base_commit,
      repoRoot,
      exclusive: false,
      read_only: readOnly
    };
  }

  // Phase 3.1.x (E-2): a dependent task's worktree starts from its
  // dependency's latest harvest commit, not HEAD. The Run records
  // harvest_branch/harvest_commit at finish; the branch ref is the durable
  // fallback if the engine died between the harvest and the DB write.
  //
  // Multiple dependencies: harvest commits are siblings of the same base and
  // cannot be combined without a three-way merge (out of scope, Q4/D). When one
  // is a linear ancestor of the other we take the descendant; otherwise the
  // first is used and a visible log line records the divergence.
  _resolveWorktreeBase(dependsOn) {
    const ids = [...new Set(
      (Array.isArray(dependsOn) ? dependsOn : [dependsOn])
        .filter((value) => typeof value === 'string' && value.trim())
        .map((value) => value.trim())
    )];
    if (ids.length === 0) return { ref: null, notes: [], divergent: false, harvests: [] };

    const repoRoot = this.config.worktreeBase || this.config.root;
    const notes = [];
    const harvests = [];
    for (const depId of ids) {
      const commit = this._latestHarvestCommit(depId, repoRoot);
      harvests.push({ task_id: depId, commit: commit ?? null });
      if (!commit) {
        notes.push(`dependency ${depId} has no harvest baseline; this chain bases on HEAD`);
      }
    }

    // Phase 3.3 (3.1.x E-3): all dependencies must converge on one baseline.
    // Linear ancestors are fine (take the descendant); sibling harvest branches
    // are divergent and must be rejected, never silently reduced to the first.
    let ref = null;
    let divergent = false;
    const divergentCommits = [];
    for (const entry of harvests) {
      if (!entry.commit) continue;
      if (!ref) {
        ref = entry.commit;
        continue;
      }
      if (ref === entry.commit) continue;
      const refDescends = isAncestorCommit({ repoRoot, ancestor: ref, descendant: entry.commit });
      if (refDescends === true) {
        ref = entry.commit;
        continue;
      }
      const entryDescends = isAncestorCommit({ repoRoot, ancestor: entry.commit, descendant: ref });
      if (entryDescends === true) continue;
      // null means git could not answer; err on the side of rejecting a
      // baseline we cannot prove is linear.
      divergent = true;
      if (!divergentCommits.includes(ref)) divergentCommits.push(ref);
      if (!divergentCommits.includes(entry.commit)) divergentCommits.push(entry.commit);
    }
    if (divergent) {
      notes.push(`dependency harvests diverge (${divergentCommits.join(' vs ')}); `
        + 'no automatic merge — pick one baseline explicitly');
    }
    return { ref: divergent ? null : ref, notes, divergent, harvests };
  }

  _latestHarvestCommit(taskId, repoRoot) {
    let task = null;
    let runs = [];
    try {
      task = this.store.getTask(taskId);
      runs = this.store.listRunsForTask(taskId) || [];
    } catch { /* fall through to the branch ref */ }
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const commit = runs[i]?.harvest_commit;
      if (commit && resolveCommit({ repoRoot, ref: commit })) return commit;
    }
    // Durable fallback for a crash between the branch update and the DB write.
    const branch = resolveCommit({ repoRoot, ref: `refs/heads/${harvestBranchName(taskId)}` });
    if (branch) return branch;
    // Phase 3.3 (3.1.x E-2): a zero-change middle task has no harvest commit,
    // but the base commit it started from is still the chain baseline. Use it
    // only when the dependency actually completed; a failed attempt must not
    // silently become a baseline.
    if (task && task.state === ORCH_STATE.COMPLETED) {
      for (let i = runs.length - 1; i >= 0; i -= 1) {
        const base = runs[i]?.worktree_base_commit;
        if (base && resolveCommit({ repoRoot, ref: base })) return base;
      }
    }
    return null;
  }

  /**
   * Phase 3.3.x (E-1): can a chat follow-up safely adopt this task's harvest
   * as its worktree baseline?
   *
   * Only when the current worktree base is still contained in the harvest
   * (base is an ancestor of, or equal to, the harvest commit). If the base
   * branch moved on with commits the harvest does not contain, adopting the
   * harvest would silently drop those commits, so the caller must fall back
   * to HEAD and log it. A task with no harvest has no baseline to lose.
   */
  isAutoDependencyBaselineStale(taskId) {
    const repoRoot = this.config.worktreeBase || this.config.root;
    let harvest = null;
    try {
      harvest = this._latestHarvestCommit(taskId, repoRoot);
    } catch {
      return false;
    }
    if (!harvest) return false;
    const baseRef = this.config.worktreeBaseRef || 'HEAD';
    const baseCommit = resolveCommit({ repoRoot, ref: baseRef });
    if (!baseCommit || baseCommit === harvest) return false;
    const baseInHarvest = isAncestorCommit({
      repoRoot, ancestor: baseCommit, descendant: harvest
    });
    return baseInHarvest !== true;
  }

  // -------------------------------------------------------------------------
  // Phase 3.2: write-range declarations, overlap detection and ordering.
  //
  // A task's range is the union of its declared write_paths. A SharedWrite /
  // non-Git fallback Run that declares nothing owns the whole shared workspace
  // and therefore overlaps every declared range. Legacy shared Runs
  // (taskWorktrees=false, not exclusive) deliberately stay out of 3.2 so the
  // pre-3.2 opt-out keeps its old behaviour.
  // -------------------------------------------------------------------------

  _normalizeDependencyIds(dependsOn) {
    return [...new Set(
      (Array.isArray(dependsOn) ? dependsOn : [dependsOn])
        .filter((value) => typeof value === 'string' && value.trim())
        .map((value) => value.trim())
    )];
  }

  _parseJsonArray(value) {
    if (!value) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed)
        ? parsed.filter((entry) => typeof entry === 'string' && entry.trim())
        : [];
    } catch {
      return [];
    }
  }

  _declaredWritePaths(task) {
    return task ? this._parseJsonArray(task.write_paths_json) : [];
  }

  _dependencyIdsOf(task) {
    return task ? this._parseJsonArray(task.depends_on_json) : [];
  }

  // -------------------------------------------------------------------------
  // Phase 3.3: task DAG / reviewer role.
  // -------------------------------------------------------------------------

  _reviewInfo(task) {
    if (!task?.review_json) return null;
    try {
      const parsed = JSON.parse(task.review_json);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  _isReviewerTask(task) {
    return this._reviewInfo(task)?.role === 'reviewer';
  }

  /** Merge a review patch into a task's review_json and persist it. */
  _setReviewInfo(taskId, patch) {
    const task = this.store.getTask(taskId);
    if (!task) return null;
    const next = { ...(this._reviewInfo(task) ?? {}), ...patch };
    this.store.updateTask(taskId, { review_json: JSON.stringify(next) });
    return next;
  }

  /**
   * Phase 3.3.x (E-3) / 3.4 fold-in E-2: a reviewer that ends without a verdict
   * must explain itself on the TARGET's timeline, not only in its own log.
   * Every ending path calls this: finish(), cancel()'s queued/never-started
   * branches, queue timeout, and restart recovery's _finalizeFailedTask().
   * A reviewer that already submitted a verdict returns false: the target is
   * no longer silently waiting on it.
   */
  _noteReviewerWithoutVerdict(task, detail = null) {
    const info = this._reviewInfo(task);
    if (!info || info.role !== 'reviewer' || info.verdict) return false;
    if (!info.review_of) return false;
    try {
      this.store.appendLog(info.review_of, 'system',
        `reviewer task ${task.id} ended without a verdict${detail ? ` (${detail})` : ''}; `
        + 'this task stays pending_review and its dependents keep waiting until a reviewer produces one');
      return true;
    } catch {
      return false;
    }
  }

  _dependencyCycle(startIds) {
    const visiting = new Set();
    const done = new Set();
    const path = [];
    const visit = (id) => {
      if (visiting.has(id)) {
        const start = path.indexOf(id);
        return [...path.slice(start), id];
      }
      if (done.has(id)) return null;
      const task = this.store.getTask(id);
      if (!task) return null;
      visiting.add(id);
      path.push(id);
      for (const next of this._dependencyIdsOf(task)) {
        const cycle = visit(next);
        if (cycle) return cycle;
      }
      path.pop();
      visiting.delete(id);
      done.add(id);
      return null;
    };
    for (const id of startIds ?? []) {
      const cycle = visit(id);
      if (cycle) return cycle;
    }
    return null;
  }

  _validateDependencyGraph({ taskId, dependencyIds }) {
    if (!dependencyIds || dependencyIds.length === 0) return;
    if (dependencyIds.includes(taskId)) {
      const error = new Error(`dependency cycle: ${taskId} -> ${taskId}`);
      error.code = 'dependency_cycle';
      error.status = 409;
      error.details = { cycle: [taskId, taskId] };
      throw error;
    }
    for (const depId of dependencyIds) {
      if (!this.store.getTask(depId)) {
        const error = new Error(`dependency not found: ${depId}`);
        error.code = 'dependency_not_found';
        error.status = 404;
        error.details = { dependency_id: depId };
        throw error;
      }
    }
    // An existing edge that reaches back to the new task would be a cycle, but
    // the new id is generated here and no stored edge can name it. Keep the
    // check explicit in case a caller/tests seed the row first.
    if (this._dependencyChainContains(dependencyIds, taskId)) {
      const error = new Error(`dependency cycle involves the new task ${taskId}`);
      error.code = 'dependency_cycle';
      error.status = 409;
      error.details = { cycle: [taskId, ...dependencyIds] };
      throw error;
    }
    const cycle = this._dependencyCycle(dependencyIds);
    if (cycle) {
      const error = new Error(`dependency cycle: ${cycle.join(' -> ')}`);
      error.code = 'dependency_cycle';
      error.status = 409;
      error.details = { cycle };
      throw error;
    }
  }

  /**
   * Phase 3.3: why a task's DAG dependencies do not release it.
   * done = the dependency is COMPLETED and not awaiting a reviewer verdict
   * (pending_review / changes_requested). A reviewer task is exempt for the
   * exact task it reviews: it exists to produce that verdict, so waiting on it
   * would deadlock.
   */
  _dependencyGate(task) {
    const deps = this._dependencyIdsOf(task);
    if (deps.length === 0) return { status: 'ready', waiting: [], failed: [] };
    const review = this._reviewInfo(task);
    const isReviewer = review?.role === 'reviewer';
    const waiting = [];
    const failed = [];
    const missing = [];
    for (const id of deps) {
      const dep = this.store.getTask(id);
      if (!dep) {
        missing.push(id);
        continue;
      }
      if (dep.state === ORCH_STATE.FAILED || dep.state === ORCH_STATE.CANCELLED) {
        failed.push({ task_id: id, state: dep.state });
        continue;
      }
      if (dep.state !== ORCH_STATE.COMPLETED) {
        waiting.push({
          task_id: id, state: dep.state, review_state: this._reviewInfo(dep)?.state ?? null
        });
        continue;
      }
      if (isReviewer && id === review.review_of) continue;
      const reviewState = this._reviewInfo(dep)?.state ?? null;
      if (reviewState === 'pending_review' || reviewState === 'changes_requested') {
        waiting.push({ task_id: id, state: dep.state, review_state: reviewState });
      }
    }
    if (missing.length > 0) {
      return {
        status: 'failed',
        failed: missing.map((id) => ({ task_id: id, state: 'missing' })),
        reason: 'dependency_not_found'
      };
    }
    if (failed.length > 0) return { status: 'failed', failed, reason: 'dependency_failed' };
    if (waiting.length > 0) return { status: 'waiting', waiting, reason: 'waiting_on_dependency' };
    return { status: 'ready', waiting: [], failed: [] };
  }

  _dependencyGateLabel(gate) {
    if (!gate) return null;
    if (gate.status === 'waiting') {
      return gate.waiting.map((entry) => `${entry.task_id} (${entry.review_state || entry.state})`).join(', ');
    }
    if (gate.status === 'failed') {
      return gate.failed.map((entry) => `${entry.task_id} (${entry.state})`).join(', ');
    }
    return null;
  }

  /**
   * Settle a queued task whose dependency failed (or whose baseline cannot be
   * derived). The task never starts; its worktree is removed and the reason is
   * visible in the task row, log and Run event.
   */
  _failDependencyTask(task, { failed = [], summary, blocker = BLOCKER.DEPENDENCY_FAILED }) {
    const index = this.queue.indexOf(task.id);
    if (index >= 0) this.queue.splice(index, 1);
    this._dependencyHoldLogged.delete(task.id);
    this._sessionHoldLogged.delete(task.id);
    this._writeSlotHoldLogged.delete(task.id);
    this._writeRangeHoldLogged.delete(task.id);
    const now = this._now();
    const text = summary || `dependency failed: ${failed.map((entry) => entry.task_id).join(', ')}`;
    try {
      this.store.updateTask(task.id, {
        state: ORCH_STATE.FAILED,
        process_state: PROCESS_STATE.EXITED_FAILURE,
        turn_state: TURN_STATE.FAILED,
        blocker,
        summary: text,
        last_activity_at: now
      });
      const run = this.store.getLatestRunForTask(task.id);
      if (run && !isRunTerminal(run.state)) {
        this.store.updateRun(run.run_id, {
          state: RUN_STATE.FAILED,
          ended_at: now,
          lease_owner: null,
          lease_expires_at: null,
          error: text
        });
        this.store.appendRunEvent(run.run_id, {
          kind: RUN_EVENT.STATE,
          from: run.state,
          to: RUN_STATE.FAILED,
          taskState: ORCH_STATE.FAILED,
          detail: { reason: 'dependency_failed', dependencies: failed }
        });
      }
      this.store.appendLog(task.id, 'system', text);
      if (run?.worktree_path) {
        const result = this._removeWorktreePath(run.worktree_path) || { ok: true };
        this.store.appendLog(task.id, 'system', result.ok
          ? `worktree cleaned (${result.method ?? 'removed'})`
          : `worktree cleanup failed: ${result.error}`);
      }
    } catch (error) {
      try {
        this.store.appendLog(task.id, 'system', `dependency failure finalize failed: ${error.message}`);
      } catch { /* ignore */ }
    }
    this._notifyTaskFinished(task.id);
    this._notifyWakeTerminal(task.id, ORCH_STATE.FAILED);
    cleanupTaskMcpConfig(this.config, task.id);
  }

  /**
   * Phase 3.3 (3.2 E-1 / same-plan baseline): a dependent worktree created at
   * plan time may still be based on HEAD because its dependency had not
   * harvested yet. Re-cut it at dispatch time, once every dependency is done,
   * so B sees A's harvest (the original P6b probe). Only a clean, not-yet-run
   * worktree is re-cut; anything else fails visibly instead of discarding work.
   */
  _prepareDependencyBaseline(task) {
    const deps = this._dependencyIdsOf(task);
    if (deps.length === 0) return { ok: true };
    const run = this.store.getLatestRunForTask(task.id);
    if (!run || run.workspace_mode !== 'worktree' || !run.worktree_path) return { ok: true };
    if (!existsSync(run.worktree_path)) return { ok: true };
    const base = this._resolveWorktreeBase(deps);
    if (base.divergent) {
      return {
        ok: false,
        reason: 'divergent',
        details: base.harvests.filter((entry) => entry.commit)
      };
    }
    if (!base.ref || base.ref === run.worktree_base_commit) return { ok: true };

    // Never move a worktree backwards: if it already starts from a descendant
    // of the resolved baseline, it already contains that dependency (for
    // example a chain that was created after its dependency harvested).
    const repoRoot = detectRepoRoot(this.config.worktreeBase || this.config.root);
    if (repoRoot && run.worktree_base_commit) {
      const currentIsNewer = isAncestorCommit({
        repoRoot, ancestor: base.ref, descendant: run.worktree_base_commit
      });
      if (currentIsNewer === true) return { ok: true };
    }

    const status = worktreeStatus({ worktreePath: run.worktree_path });
    if (!status.ok) {
      return { ok: false, reason: 'worktree_unreadable', error: status.error };
    }
    if (status.dirty) {
      return {
        ok: false, reason: 'worktree_dirty', changed_files: status.count,
        error: 'refusing to re-cut a dependent worktree that already has local changes'
      };
    }
    const removed = this._removeWorktreePath(run.worktree_path);
    if (!removed?.ok) {
      return { ok: false, reason: 'worktree_remove_failed', error: removed?.error };
    }
    const worktreeRoot = this.config.worktreeRoot || join(this.config.dataDir, 'worktrees');
    const created = createTaskWorktree({
      repoRoot, worktreeRoot, taskId: task.id, baseRef: base.ref
    });
    if (!created.ok) {
      return { ok: false, reason: 'worktree_recreate_failed', error: created.error };
    }
    try {
      this.store.updateTask(task.id, { cwd: created.path });
      this.store.updateRun(run.run_id, {
        cwd: created.path,
        worktree_path: created.path,
        worktree_base_ref: created.base_ref,
        worktree_base_commit: created.base_commit
      });
      const dependencyIds = deps.join(', ');
      this.store.appendLog(task.id, 'system',
        `worktree re-cut at dispatch on dependency harvest ${String(base.ref).slice(0, 12)} `
        + `(dependencies ${dependencyIds}); previous base ${String(run.worktree_base_commit ?? 'HEAD').slice(0, 12)}`);
    } catch (error) {
      return { ok: false, reason: 'worktree_persist_failed', error: error.message };
    }
    return { ok: true, recut: true, base: base.ref };
  }

  /**
   * Phase 3.3: record a reviewer verdict. approved releases dependents;
   * changes_requested leaves them blocked and flips the reviewed task into a
   * visible changes_requested state. The orchestrator state is untouched;
   * task_status.review carries the verdict.
   */
  submitReview({ taskId, verdict, comment = null, submittedBy = null }) {
    const reviewer = this.store.getTask(taskId);
    if (!reviewer) {
      const error = new Error(`task not found: ${taskId}`);
      error.code = 'task_not_found';
      error.status = 404;
      throw error;
    }
    const review = this._reviewInfo(reviewer);
    if (review?.role !== 'reviewer') {
      const error = new Error(`task ${taskId} is not a reviewer task`);
      error.code = 'not_a_reviewer';
      error.status = 400;
      throw error;
    }
    if (verdict !== 'approved' && verdict !== 'changes_requested') {
      const error = new Error('verdict must be approved or changes_requested');
      error.code = 'invalid_review_verdict';
      error.status = 400;
      throw error;
    }
    const target = this.store.getTask(review.review_of);
    if (!target) {
      const error = new Error(`reviewed task not found: ${review.review_of}`);
      error.code = 'review_target_not_found';
      error.status = 404;
      throw error;
    }
    if (target.state !== ORCH_STATE.COMPLETED) {
      const error = new Error(
        `reviewed task ${target.id} is ${target.state}; only a COMPLETED task can be reviewed`
      );
      error.code = 'review_target_not_completed';
      error.status = 409;
      error.details = { target_task_id: target.id, target_state: target.state };
      throw error;
    }
    const now = this._now();
    const note = typeof comment === 'string' && comment.trim() ? comment.trim() : null;
    this._setReviewInfo(reviewer.id, {
      verdict, comment: note, submitted_at: now, submitted_by: submittedBy ?? null
    });
    this._setReviewInfo(target.id, {
      state: verdict,
      verdict,
      reviewer_task_id: reviewer.id,
      comment: note,
      updated_at: now
    });
    try {
      this.store.appendLog(target.id, 'system',
        `review ${verdict} by reviewer task ${reviewer.id}`
        + `${note ? `: ${note}` : ''}`
        + (verdict === 'changes_requested'
          ? '; dependents stay blocked and the task returns to the author'
          : '; dependents may proceed'));
      this.store.appendLog(reviewer.id, 'system',
        `review verdict submitted: ${verdict} for task ${target.id}`);
    } catch { /* ignore */ }
    // A verdict can unblock dependents; pump() is a no-op otherwise.
    this.pump();
    return {
      task_id: reviewer.id,
      target_task_id: target.id,
      verdict,
      review_state: verdict,
      comment: note
    };
  }

  /** True when `targetId` is reachable from `startIds` through depends-on edges. */
  _dependencyChainContains(startIds, targetId) {
    if (!targetId) return false;
    const seen = new Set();
    const queue = [...startIds];
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (id === targetId) return true;
      const task = this.store.getTask(id);
      if (!task) continue;
      for (const next of this._dependencyIdsOf(task)) queue.push(next);
    }
    return false;
  }

  /** All known (existing) task ids in the dependency closure, cycle-safe. */
  _dependencyClosure(startIds) {
    const seen = new Set();
    const queue = [...startIds];
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const task = this.store.getTask(id);
      if (!task) continue;
      for (const next of this._dependencyIdsOf(task)) queue.push(next);
    }
    return [...seen];
  }

  _repoRoot() {
    if (this._repoRootCache !== undefined) return this._repoRootCache;
    try {
      this._repoRootCache = detectRepoRoot(this.config.worktreeBase || this.config.root);
    } catch {
      this._repoRootCache = null;
    }
    return this._repoRootCache;
  }

  _scopePath(value) {
    return String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  }

  // Canonical write range as a list of scoped segments `{ scope, paths }`.
  // Paths are only comparable within the same scope. Tasks in a worktree of
  // the same repository and tasks in the repository root share the 'repo'
  // scope, so a path means the same file in both. A cwd outside the repository
  // gets its own `cwd:<abs>` scope; an absolute path outside every repository
  // gets the shared 'abs' scope.
  //
  // Errata E-5: a range may span scopes. An absolute path that points back
  // into the repository is promoted to the 'repo' scope even when the task's
  // cwd is elsewhere, so it is compared with repository/worktree writers. Two
  // tasks that declare the same absolute outside path compare in the 'abs'
  // scope regardless of which cwd declared them.
  _canonicalRange({ cwd, mode, paths }) {
    const repoRoot = this._repoRoot();
    let cwdScope = 'repo';
    let prefix = '';
    if (!(mode === 'worktree' && repoRoot)) {
      const cwdAbs = resolve(String(cwd || this.config.executorWorkspace || this.config.root));
      if (repoRoot) {
        const rel = this._scopePath(relative(resolve(repoRoot), cwdAbs));
        if (rel === '') {
          prefix = '';
        } else if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
          cwdScope = `cwd:${process.platform === 'win32' ? cwdAbs.toLowerCase() : cwdAbs}`;
        } else {
          prefix = rel;
        }
      } else {
        cwdScope = `cwd:${process.platform === 'win32' ? cwdAbs.toLowerCase() : cwdAbs}`;
      }
    }

    const cwdPaths = [];
    const repoPaths = [];
    const absPaths = [];
    for (const path of paths) {
      if (isAbsolute(path) || /^[A-Za-z]:\//.test(path)) {
        const absolute = resolve(path);
        if (repoRoot) {
          const rel = this._scopePath(relative(resolve(repoRoot), absolute));
          if (rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) {
            repoPaths.push(rel);
            continue;
          }
        }
        // 3.2 re-review E-1: write-range's prefix comparison splits on '/'.
        // Normalise the label so Windows backslashes cannot hide containment
        // (false negative) or make disjoint absolute globs look equal.
        const label = this._scopePath(absolute);
        absPaths.push(`abs:${process.platform === 'win32' ? label.toLowerCase() : label}`);
        continue;
      }
      cwdPaths.push(prefix ? `${prefix}/${path}` : path);
    }

    const segments = [];
    if (cwdPaths.length > 0) segments.push({ scope: cwdScope, paths: [...new Set(cwdPaths)] });
    if (repoPaths.length > 0) segments.push({ scope: 'repo', paths: [...new Set(repoPaths)] });
    if (absPaths.length > 0) segments.push({ scope: 'abs', paths: [...new Set(absPaths)] });
    return segments;
  }

  _rangeForWorkspace({ cwd, mode, exclusive, paths }) {
    const declared = Array.isArray(paths) ? paths.filter(Boolean) : [];
    if (declared.length > 0) return this._canonicalRange({ cwd, mode, paths: declared });
    // SharedWrite / non-Git fallback: no declaration means the whole shared
    // workspace is in scope.
    if (mode === 'shared' && exclusive) {
      return this._canonicalRange({ cwd, mode, paths: ['**'] });
    }
    return null;
  }

  // Two canonical ranges overlap only within a shared scope. Returns the
  // overlapping path labels; an empty array means provably disjoint.
  _rangesOverlap(left, right) {
    const overlaps = [];
    const seen = new Set();
    for (const a of left ?? []) {
      for (const b of right ?? []) {
        if (a.scope !== b.scope) continue;
        for (const label of findWriteOverlap(a.paths, b.paths)) {
          if (seen.has(label)) continue;
          seen.add(label);
          overlaps.push(label);
        }
      }
    }
    return overlaps;
  }

  _rangePathLabels(range) {
    return (range ?? []).flatMap((segment) => segment.paths);
  }

  _rangeForTask(task) {
    if (!task) return null;
    let run = null;
    try {
      run = this.store.getLatestRunForTask(task.id);
    } catch { /* ignore: no range without a run */ }
    return this._rangeForWorkspace({
      cwd: task.cwd,
      mode: run?.workspace_mode ?? null,
      exclusive: Boolean(run && Number(run.workspace_exclusive) === 1),
      paths: this._declaredWritePaths(task)
    });
  }

  // Plan-time enforcement. Throws a visible, structured error when the new
  // task's range overlaps a PENDING task without dependency ordering. A range
  // overlapping an already-running task is returned so createTask can log it
  // and let the Run-start gate park the task.
  _validateWritePlan({ taskId, workspace, writePaths, dependencyIds }) {
    const self = this._rangeForWorkspace({
      cwd: workspace.cwd,
      mode: workspace.mode,
      exclusive: Boolean(workspace.exclusive),
      paths: writePaths
    });
    if (!self || self.length === 0) return [];

    const runningOverlaps = [];
    let others = [];
    try {
      others = this.store.nonTerminalTasks() || [];
    } catch {
      // A store error must not turn into a silent overwrite. The normal
      // launch guards report the failure.
      return [];
    }

    for (const other of others) {
      if (!other || other.id === taskId) continue;
      const otherRange = this._rangeForTask(other);
      if (!otherRange || otherRange.length === 0) continue;
      const overlaps = this._rangesOverlap(self, otherRange);
      if (overlaps.length === 0) continue;

      const ordered = this._dependencyChainContains(dependencyIds, other.id)
        || this._dependencyChainContains(this._dependencyIdsOf(other), taskId);
      if (ordered) continue;

      if (other.state === ORCH_STATE.PENDING) {
        const error = new Error(
          `write range conflict: task ${taskId} (${this._rangePathLabels(self).join(', ')}) `
          + `overlaps pending task ${other.id} (${this._rangePathLabels(otherRange).join(', ')}) `
          + `on ${overlaps.join(', ')}; `
          + 'add depends_on to serialise the ranges, or narrow write_paths');
        error.code = 'write_range_conflict';
        error.status = 409;
        error.task_id = other.id;
        error.overlapping_paths = overlaps;
        // E-4: keep the machine-readable fields reachable through the MCP
        // boundary. tools.js asProtocolError() expands error.details.
        error.details = { task_id: other.id, overlapping_paths: overlaps };
        throw error;
      }

      // Already running/starting: cannot reject the plan retroactively. The
      // Run-start gate holds the new task with pending_reason=write_overlap.
      runningOverlaps.push({ task_id: other.id, state: other.state, paths: overlaps });
    }
    return runningOverlaps;
  }

  // Run-start enforcement (defence in depth). Returns the task/range this task
  // must wait for, or null. Only declared ranges and shared-exclusive Runs
  // participate; legacy undeclared tasks keep their pre-3.2 behaviour.
  _writeRangeHold(task) {
    const self = this._rangeForTask(task);
    if (!self || self.length === 0) return null;
    const taskDeps = this._dependencyIdsOf(task);

    for (const [id] of this.running) {
      if (id === task.id) continue;
      const other = this.store.getTask(id);
      if (!other) continue;
      const otherRange = this._rangeForTask(other);
      if (!otherRange || otherRange.length === 0) continue;
      const overlaps = this._rangesOverlap(self, otherRange);
      if (overlaps.length === 0) continue;

      // This task depends on the running task: it must be serialised behind it
      // (3.3 will schedule the whole DAG; 3.2 only serialises overlaps).
      if (this._dependencyChainContains(taskDeps, id)) {
        return { task_id: id, paths: overlaps, reason: 'write_overlap', dependency: true };
      }
      // The running task declares this task as its dependency: blocking here
      // could deadlock (it is already running and will not wait for us).
      if (this._dependencyChainContains(this._dependencyIdsOf(other), task.id)) {
        continue;
      }
      return { task_id: id, paths: overlaps, reason: 'write_overlap', dependency: false };
    }

    for (const depId of this._dependencyClosure(taskDeps)) {
      if (depId === task.id || this.running.has(depId)) continue;
      const dep = this.store.getTask(depId);
      if (!dep || TERMINAL.has(dep.state)) continue;
      // A dependency cycle is 3.3's to reject. Never deadlock the queue on it:
      // if this task is itself in the dependency's closure, do not serialise.
      if (this._dependencyChainContains(this._dependencyIdsOf(dep), task.id)) continue;
      const depRange = this._rangeForTask(dep);
      if (!depRange || depRange.length === 0) continue;
      const overlaps = this._rangesOverlap(self, depRange);
      if (overlaps.length > 0) {
        return { task_id: depId, paths: overlaps, reason: 'write_overlap', dependency: true };
      }
    }
    return null;
  }

  _isTaskWorktree(cwd) {
    return isUnderWorktreeRoot(cwd, this.config.worktreeRoot);
  }

  // A follow-up task must not inherit the previous task's (now deleted)
  // worktree. Returning undefined tells createTask to allocate a fresh one.
  resolveFollowupCwd(task) {
    if (!task?.cwd) return undefined;
    if (this._isTaskWorktree(task.cwd)) return undefined;
    return task.cwd;
  }

  _removeWorktreePath(worktreePath) {
    if (!worktreePath) return null;
    return removeTaskWorktree({
      repoRoot: this.config.worktreeBase || this.config.root,
      worktreePath
    });
  }

  // Phase 3.2 (E-7): retained worktrees (3.1.x keeps them when a harvest
  // conflicts or the base is unknown) need an operator-visible list and a
  // deliberate prune after a manual merge. Listing is read-only.
  listRetainedWorktrees() {
    const root = this.config.worktreeRoot || join(this.config.dataDir, 'worktrees');
    if (!existsSync(root)) return [];
    const entries = [];
    for (const dirent of readdirSync(root, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const taskId = dirent.name;
      const path = join(root, taskId);
      let task = null;
      let run = null;
      try { task = this.store.getTask(taskId); } catch { /* ignore */ }
      try { run = task ? this.store.getLatestRunForTask(taskId) : null; } catch { /* ignore */ }
      const status = worktreeStatus({ worktreePath: path });
      entries.push({
        task_id: taskId,
        path,
        task_state: task?.state ?? null,
        blocker: task?.blocker ?? null,
        run_id: run?.run_id ?? null,
        run_state: run?.state ?? null,
        harvest_branch: run?.harvest_branch ?? null,
        harvest_commit: run?.harvest_commit ?? null,
        dirty: status.ok ? status.dirty : null,
        changed_files: status.ok ? status.count : null,
        error: status.ok ? null : status.error
      });
    }
    return entries.sort((a, b) => String(b.task_id).localeCompare(String(a.task_id)));
  }

  pruneTaskWorktree(taskId, { force = false } = {}) {
    const id = String(taskId ?? '').trim();
    if (!id) throw new Error('task_id is required');
    // B-1: the id must name exactly one directory directly under the worktree
    // root. Reject separators and traversal segments before touching the
    // filesystem, then re-check containment on the resolved path (defence in
    // depth) so a crafted id can never reach a tracked repo directory or a
    // path outside data/worktrees.
    if (id === '.' || id === '..' || /[\\/]/.test(id)) {
      throw new Error('invalid task_id: must be a single directory name');
    }
    const root = this.config.worktreeRoot || join(this.config.dataDir, 'worktrees');
    const path = resolve(root, id);
    if (!isUnderWorktreeRoot(path, root)) {
      throw new Error('invalid task_id: resolves outside the worktree root');
    }
    if (!existsSync(path)) {
      return { ok: false, task_id: id, path, error: 'worktree not found' };
    }
    let task = null;
    try { task = this.store.getTask(id); } catch { /* tolerate a missing row */ }
    // A directory with no task behind it is not a task worktree. Refuse rather
    // than delete an unrelated directory that happens to share the name.
    if (!task) {
      return {
        ok: false, task_id: id, path,
        error: 'no task with this id; refusing to prune an unowned directory'
      };
    }
    if (!TERMINAL.has(task.state)) {
      throw new Error(`task ${id} is not terminal (${task.state}); refusing to prune a live worktree`);
    }
    if (!force) {
      const status = worktreeStatus({ worktreePath: path });
      if (status.ok && status.dirty) {
        return {
          ok: false, task_id: id, path, dirty: true, changed_files: status.count,
          error: 'worktree has uncommitted changes; merge them first or pass force=true'
        };
      }
    }
    const result = this._removeWorktreePath(path) || { ok: false, error: 'removal returned no result' };
    try {
      this.store.appendLog(id, 'system', result.ok
        ? `worktree pruned by operator (${result.method ?? 'removed'})${force ? ' force=true' : ''}`
        : `worktree prune failed: ${result.error}`);
    } catch { /* ignore */ }
    return { ...result, task_id: id, path };
  }

  // Provider/model known at task creation. Claude's env tells us the gateway
  // and model; dsh's actual model comes from its usage ledger on completion, so
  // only the configured provider and an env override are recorded here. No
  // provider means unknown (E-1): never invent 'deepseek' just to fill a field.
  _providerFor(agent) {
    if (agent === 'claude') {
      return this.config.claudeEnv?.ANTHROPIC_BASE_URL ? 'gateway' : 'anthropic';
    }
    if (agent === 'dsh') return this.config.dshProvider || null;
    return null;
  }

  _defaultModelFor(agent) {
    return resolveAgentModel(this.config, agent).model;
  }

  _limits() {
    let dsh = 0;
    let agy = 0;
    for (const entry of this.running.values()) {
      if (entry.agent === 'dsh') dsh += 1;
      else if (entry.agent === 'agy') agy += 1;
    }
    return { total: this.running.size, dsh, agy };
  }

  // 1.5b/R10 session lease: another task's Run in the same session is already
  // STARTING/RUNNING/WAITING. This task's own Run is still QUEUED, so it does
  // not count against itself.
  _sessionLeaseBusy(task) {
    try {
      return Boolean(this.store.findActiveRunForSession(task.session_id, task.id));
    } catch {
      // Failing open here would run two processes in one session; failing
      // closed would deadlock the queue on a store error. The store being
      // unreadable already prevents launch, so treat it as free and let the
      // normal launch guard report the failure.
      return false;
    }
  }

  // Phase 3.1: does this task's latest Run require the global exclusive write
  // slot? Runs launched before 3.1 have workspace_exclusive=0 and keep the old
  // behaviour. A store error fails open (the launch guard reports it).
  _taskNeedsExclusiveWrite(taskId) {
    try {
      const run = this.store.getLatestRunForTask(taskId);
      return Boolean(run && Number(run.workspace_exclusive) === 1);
    } catch {
      return false;
    }
  }

  // Returns the task id of an in-flight Run that currently owns the global
  // exclusive write slot, or null. A frozen stop_unverified entry stays in
  // this.running, so its slot is held too (Q-D).
  _exclusiveWriteOwner(taskId) {
    if (!this._taskNeedsExclusiveWrite(taskId)) return null;
    for (const [id, entry] of this.running) {
      if (id !== taskId && entry.exclusiveWrite) return id;
    }
    return null;
  }

  // Phase 2.3 (Q12 B) queue policy. The values live here rather than in
// config.js because 2.7 is being implemented in the same shared worktree;
// config overrides win, environment variables are the production fallback.
_queuePolicy() {
    const cap = Number(this.config.maxQueueTasks ?? process.env.MAX_QUEUED_TASKS ?? 100);
    const timeout = Number(this.config.queueTimeoutMs ?? process.env.QUEUE_TIMEOUT_MS ?? 10 * 60 * 1000);
    return {
      // 0/negative means unlimited; an unparseable value falls back to the
      // built-in default instead of silently disabling the guard.
      maxQueueTasks: Number.isFinite(cap) ? (cap > 0 ? Math.floor(cap) : Infinity) : 100,
      queueTimeoutMs: Number.isFinite(timeout)
        ? (timeout > 0 ? Math.floor(timeout) : 0)
        : 10 * 60 * 1000
    };
  }

  // Why a PENDING task is not running, and where it sits in the FIFO. `pump`
  // may legitimately skip a dsh-limited or session-held task, so position is
  // the queue index, and the reason names the first gate that blocks it.
  _queueInfo(task) {
    try {
      if (!task || deriveState(task) !== ORCH_STATE.PENDING) return null;
      const index = this.queue.indexOf(task.id);
      const limits = this._limits();
      const { queueTimeoutMs } = this._queuePolicy();
      const dependencyGate = this._dependencyGate(task);
      let pendingReason = 'ready';
      if (index < 0) {
        pendingReason = 'not_queued';
      } else if (dependencyGate.status === 'failed') {
        // The scheduler settles this on the next pump; report the DAG reason
        // even while the task row is still PENDING.
        pendingReason = 'dependency_failed';
      } else if (dependencyGate.status === 'waiting') {
        pendingReason = 'waiting_on_dependency';
      } else if (limits.total >= Number(this.config.maxParallel)) {
        pendingReason = 'max_parallel';
      } else if (task.agent === 'dsh' && limits.dsh >= Number(this.config.dshParallel)) {
        pendingReason = 'dsh_parallel';
      } else if (task.agent === 'agy' && limits.agy >= Number(this.config.agyParallel ?? 1)) {
        pendingReason = 'agy_parallel';
      } else if (this._sessionLeaseBusy(task)) {
        pendingReason = 'session_lease';
      } else if (this._exclusiveWriteOwner(task.id)) {
        pendingReason = 'write_slot';
      } else if (this._writeRangeHold(task)) {
        // Phase 3.2: an overlapping declared write range with no dependency
        // ordering that has already been released by the queue gates.
        pendingReason = 'write_overlap';
      }
      const created = Date.parse(task.created_at);
      return {
        position: index >= 0 ? index + 1 : null,
        ahead: index >= 0 ? index : null,
        pending_reason: pendingReason,
        pending_on: dependencyGate.status === 'waiting'
          ? dependencyGate.waiting
          : (dependencyGate.status === 'failed' ? dependencyGate.failed : null),
        queued_ms: Number.isFinite(created) ? Math.max(0, Date.now() - created) : null,
        timeout_ms: queueTimeoutMs || null
      };
    } catch {
      // Status must never fail because the store is briefly unreadable.
      return null;
    }
  }

  // Phase 2.3 (Q12 B): a task that has waited longer than queueTimeoutMs is
  // settled as FAILED/queue_timeout instead of pending forever. Every side
  // effect is best-effort so one bad row cannot abort the sweep.
  sweepQueueTimeouts(now = Date.now()) {
    const { queueTimeoutMs } = this._queuePolicy();
    if (!queueTimeoutMs) return [];
    const expired = [];
    for (const taskId of [...this.queue]) {
      const task = this.store.getTask(taskId);
      if (!task || task.state !== ORCH_STATE.PENDING) {
        const index = this.queue.indexOf(taskId);
        if (index >= 0) this.queue.splice(index, 1);
        this._sessionHoldLogged.delete(taskId);
        this._writeSlotHoldLogged.delete(taskId);
        this._writeRangeHoldLogged.delete(taskId);
        this._dependencyHoldLogged.delete(taskId);
        continue;
      }
      // Phase 3.3 (3.2 E-2): a DAG wait or an overlapping-write wait is not a
      // "no execution slot" condition. Killing either with QUEUE_TIMEOUT_MS
      // would turn serialisation into a timeout failure. They settle when the
      // dependency/writer reaches a terminal state (or fails) instead.
      if (this._dependencyGate(task).status === 'waiting') continue;
      if (this._writeRangeHold(task)) continue;
      const created = Date.parse(task.created_at);
      if (!Number.isFinite(created)) continue;
      if (now - created >= queueTimeoutMs) {
        this._expireQueuedTask(task, queueTimeoutMs);
        expired.push(taskId);
      }
    }
    if (expired.length > 0) this.pump();
    return expired;
  }

  _expireQueuedTask(task, queueTimeoutMs) {
    const index = this.queue.indexOf(task.id);
    if (index >= 0) this.queue.splice(index, 1);
    this._sessionHoldLogged.delete(task.id);
    this._writeSlotHoldLogged.delete(task.id);
    this._writeRangeHoldLogged.delete(task.id);
    this._dependencyHoldLogged.delete(task.id);
    const now = this._now();
    const reason = `queue timeout after ${queueTimeoutMs}ms: no execution slot available`;
    let run = null;
    try {
      this.store.updateTask(task.id, {
        state: ORCH_STATE.FAILED,
        process_state: PROCESS_STATE.EXITED_FAILURE,
        turn_state: TURN_STATE.FAILED,
        blocker: BLOCKER.QUEUE_TIMEOUT,
        last_activity_at: now
      });
      run = this.store.getLatestRunForTask(task.id);
      if (run && !isRunTerminal(run.state)) {
        this.store.updateRun(run.run_id, {
          state: RUN_STATE.FAILED,
          ended_at: now,
          lease_owner: null,
          lease_expires_at: null,
          error: reason
        });
        this.store.appendRunEvent(run.run_id, {
          kind: RUN_EVENT.STATE,
          from: run.state,
          to: RUN_STATE.FAILED,
          taskState: ORCH_STATE.FAILED,
          detail: { reason: 'queue_timeout', timeout_ms: queueTimeoutMs }
        });
      }
      this.store.appendLog(task.id, 'system', reason);
      if (run?.worktree_path) {
        const result = this._removeWorktreePath(run.worktree_path) || { ok: true };
        this.store.appendLog(task.id, 'system', result.ok
          ? `worktree cleaned (${result.method ?? 'removed'})`
          : `worktree cleanup failed: ${result.error}`);
      }
    } catch (error) {
      try {
        this.store.appendLog(task.id, 'system', `queue timeout finalize failed: ${error.message}`);
      } catch { /* ignore */ }
    }
    // 3.4 fold-in E-2: a reviewer that times out while queued never reaches
    // finish(); the target timeline must say why its verdict will not arrive.
    this._noteReviewerWithoutVerdict(task, 'queue timeout');
    // The message layer must see the terminal state so the origin message is
    // marked "结论未送达" and queued deliveries stop (Q12 failure stop).
    this._notifyTaskFinished(task.id);
    this._notifyWakeTerminal(task.id, ORCH_STATE.FAILED);
    cleanupTaskMcpConfig(this.config, task.id);
  }

  pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      // Phase 3.3: settle dependents whose dependency already failed even when
      // every execution slot is occupied. This is the "never wait forever"
      // half of the DAG; waiting tasks stay queued (and are exempt from the
      // queue timeout, see sweepQueueTimeouts). Iterate to a fixed point so a
      // failure propagates through a chain regardless of queue order.
      let dependencyFailureSettled = true;
      while (dependencyFailureSettled) {
        dependencyFailureSettled = false;
        for (const queuedId of [...this.queue]) {
          const queued = this.store.getTask(queuedId);
          if (!queued || queued.state !== ORCH_STATE.PENDING) continue;
          const gate = this._dependencyGate(queued);
          if (gate.status === 'failed') {
            this._failDependencyTask(queued, { failed: gate.failed });
            dependencyFailureSettled = true;
          }
        }
      }
      let index = 0;
      while (index < this.queue.length) {
        const limits = this._limits();
        if (limits.total >= this.config.maxParallel) break;
        const taskId = this.queue[index];
        const task = this.store.getTask(taskId);
        if (!task || task.state !== ORCH_STATE.PENDING) {
          this.queue.splice(index, 1);
          this._sessionHoldLogged.delete(taskId);
          this._writeSlotHoldLogged.delete(taskId);
          this._writeRangeHoldLogged.delete(taskId);
          this._dependencyHoldLogged.delete(taskId);
          continue;
        }
        // Phase 3.3: a task with a DAG dependency may not start until every
        // dependency is done. A failed/cancelled dependency settles the
        // dependent FAILED/dependency_failed, naming the failed task.
        const dependencyGate = this._dependencyGate(task);
        if (dependencyGate.status === 'failed') {
          this._failDependencyTask(task, { failed: dependencyGate.failed });
          continue;
        }
        if (dependencyGate.status === 'waiting') {
          if (!this._dependencyHoldLogged.has(taskId)) {
            this._dependencyHoldLogged.add(taskId);
            try {
              this.store.appendLog(taskId, 'system',
                `waiting on dependenc${dependencyGate.waiting.length === 1 ? 'y' : 'ies'} `
                + `${this._dependencyGateLabel(dependencyGate)}; task stays queued`);
            } catch { /* the store may be the failing component */ }
          }
          index += 1;
          continue;
        }
        if (task.agent === 'dsh' && limits.dsh >= this.config.dshParallel) {
          index += 1;
          continue;
        }
        if (task.agent === 'agy' && limits.agy >= Number(this.config.agyParallel ?? 1)) {
          index += 1;
          continue;
        }
        // Phase 3.1: SharedWrite / non-Git tasks all write the same workspace,
        // so only one such Run may be active at a time. The task keeps its
        // queue position and is launched when the owner settles; this reuses
        // the 2.3 FIFO queue rather than introducing a second queue.
        const writeOwner = this._exclusiveWriteOwner(taskId);
        if (writeOwner) {
          if (!this._writeSlotHoldLogged.has(taskId)) {
            this._writeSlotHoldLogged.add(taskId);
            try {
              this.store.appendLog(taskId, 'system',
                `global write slot held by task ${writeOwner}; task stays queued`);
            } catch { /* the store may be the failing component */ }
          }
          index += 1;
          continue;
        }
        // Phase 3.2: never launch two writers with overlapping declared
        // ranges. This is the Run-start half of the plan-time check; a task
        // that overlaps a running writer (or an unfinished overlapping
        // dependency) keeps its queue position and pending_reason.
        const writeRangeOwner = this._writeRangeHold(task);
        if (writeRangeOwner) {
          if (!this._writeRangeHoldLogged.has(taskId)) {
            this._writeRangeHoldLogged.add(taskId);
            try {
              this.store.appendLog(taskId, 'system',
                `write range overlaps task ${writeRangeOwner.task_id} on `
                + `${writeRangeOwner.paths.join(', ')}; task stays queued`);
            } catch { /* the store may be the failing component */ }
          }
          index += 1;
          continue;
        }
        // 1.5b/R10: one active Run per session (a session lease). The Run is
        // the unit that holds the lease, so this is a scheduler-level gate,
        // not a second lock in launch()/finish(). The blocked task keeps its
        // queue position and is launched when the owner settles.
        if (this._sessionLeaseBusy(task)) {
          if (!this._sessionHoldLogged.has(taskId)) {
            this._sessionHoldLogged.add(taskId);
            try {
              this.store.appendLog(taskId, 'system',
                `session ${task.session_id} already has an active run; task stays queued`);
            } catch { /* the store may be the failing component */ }
          }
          index += 1;
          continue;
        }
        this.queue.splice(index, 1);
        // E-9: log the release so a "stayed queued" line always has a matching
        // "released" line in the task log timeline.
        if (this._sessionHoldLogged.has(taskId)) {
          this._sessionHoldLogged.delete(taskId);
          try {
            this.store.appendLog(taskId, 'system',
              `session ${task.session_id} lease released; starting task`);
          } catch { /* the store may be the failing component */ }
        }
        // Same release trace for the global write slot.
        if (this._writeSlotHoldLogged.has(taskId)) {
          this._writeSlotHoldLogged.delete(taskId);
          this._writeRangeHoldLogged.delete(taskId);
          try {
            this.store.appendLog(taskId, 'system',
              'global write slot released; starting task');
          } catch { /* the store may be the failing component */ }
        }
        if (this._writeRangeHoldLogged.has(taskId)) {
          this._writeRangeHoldLogged.delete(taskId);
          try {
            this.store.appendLog(taskId, 'system',
              'overlapping write range released; starting task');
          } catch { /* the store may be the failing component */ }
        }
        if (this._dependencyHoldLogged.has(taskId)) {
          this._dependencyHoldLogged.delete(taskId);
          try {
            this.store.appendLog(taskId, 'system',
              'dependencies done; starting task');
          } catch { /* the store may be the failing component */ }
        }
        // Phase 3.3 (3.2 E-1): now that every dependency is done, make the
        // dependent worktree start from the final harvest baseline. A plan-time
        // worktree may predate the dependency's harvest (same-plan A+B), so
        // re-cut it here instead of running B on a stale HEAD.
        let baseline;
        try {
          baseline = this._prepareDependencyBaseline(task);
        } catch (error) {
          baseline = { ok: false, reason: 'baseline_error', error: error.message };
        }
        if (!baseline.ok) {
          const divergent = baseline.reason === 'divergent';
          const failed = divergent
            ? (baseline.details ?? []).map((entry) => ({
              task_id: entry.task_id, state: `harvest ${String(entry.commit).slice(0, 12)}`
            }))
            : [];
          this._failDependencyTask(task, {
            failed,
            blocker: divergent ? BLOCKER.DEPENDENCY_FAILED : BLOCKER.TOOLING,
            summary: divergent
              ? `dependency harvests diverge: ${failed.map((entry) => `${entry.task_id}@${entry.state.replace(/^harvest /, '')}`).join(', ')}; no automatic merge`
              : `dependency baseline preparation failed (${baseline.reason}): ${baseline.error}`
          });
          continue;
        }
        // R1: one bad task must not abort the whole pump loop. launch() has
        // its own guard, but keep a last-resort catch here so the slot is
        // always released and the next queued task is still considered.
        try {
          this.launch(task);
        } catch (error) {
          this._abandonLaunchSlot(task.id, error);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  launch(task) {
    const run = this.store.getLatestRunForTask(task.id);
    const entry = {
      taskId: task.id,
      agent: task.agent,
      sessionId: task.session_id,
      // Phase 1.4: the Run this entry executes. Legacy tasks (seeded tests,
      // pre-v10 rows) have no run; every run helper is a no-op for them.
      runId: run?.run_id ?? null,
      worktreePath: run?.worktree_path ?? null,
      worktreeBaseCommit: run?.worktree_base_commit ?? null,
      // Phase 3.1: a shared-write Run holds the global exclusive write slot.
      exclusiveWrite: Boolean(run && Number(run.workspace_exclusive) === 1),
      startedAt: Date.now(),
      // lastOutputAt is heartbeat bookkeeping; lastRealOutputAt is the only
      // source of truth for "silent for 15 minutes" (the wake watchdog).
      lastOutputAt: Date.now(),
      lastRealOutputAt: Date.now(),
      timeoutTimer: null,
      heartbeatTimer: null,
      cancel: null,
      result: null,
      cancelled: false,
      timedOut: false,
      finished: false
    };
    this.running.set(task.id, entry);
    // _launch is async only because the per-Run bridge binds an ephemeral port
    // (a genuinely async operation). With the bridge disabled the body still
    // runs to completion synchronously, so scheduler-only tests keep their old
    // ordering; a rejection is still settled exactly like a synchronous throw.
    // Calling the async function directly still runs its whole body
    // synchronously until the first await (the bridge bind), so a run without
    // a bridge keeps the pre-3.5 ordering that scheduler tests rely on.
    try {
      const launched = this._launch(task, entry);
      if (launched && typeof launched.catch === 'function') {
        launched.catch((error) => this._failLaunch(entry, error));
      }
    } catch (error) {
      this._failLaunch(entry, error);
    }
  }

  // Body of launch(). Any throw in here (DB write, prompt rendering, token
  // issue, executor start) must settle the entry. R1 is exactly the case where
  // an exception left the task in `running` with no timers and no finish().
  _launch(task, entry) {
    this.store.updateTask(task.id, {
      state: ORCH_STATE.STARTING,
      process_state: PROCESS_STATE.STARTING,
      turn_state: TURN_STATE.STARTING,
      last_activity_at: this._now()
    });
    this._transitionRun(entry, RUN_STATE.STARTING, { taskState: ORCH_STATE.STARTING });
    this.store.appendLog(task.id, 'system', `starting ${task.agent}`);

    const ctx = {
      config: this.config,
      log: (stream, line) => {
        entry.lastOutputAt = Date.now();
        entry.lastRealOutputAt = entry.lastOutputAt;
        this.store.appendLog(task.id, stream, line);
      },
      setSessionId: (sessionId) => {
        if (!sessionId || sessionId === entry.sessionId) return;
        const previousSessionId = entry.sessionId;
        entry.sessionId = sessionId;
        this.store.updateTask(task.id, { session_id: sessionId });
        // 1.5b/R10 + B-1: the session lease is keyed on runs.session_id. The
        // task row and the executor now use the real session id, so the Run
        // (and every task queued behind the old placeholder id) must move to
        // it in the same step. Leaving runs.session_id behind lets a second
        // createTask({sessionId: realId}) -- e.g. task_send({task_id}) --
        // find no active Run and launch a concurrent resume in one session.
        try {
          const migrated = this.store.migrateSessionLease(previousSessionId, sessionId, task.id, {
            // Only a generated placeholder is guaranteed to belong to this
            // task's lineage; a resumed real id may be shared with others.
            migrateQueued: !task.resume
          });
          if (migrated.tasks > 0) {
            this.store.appendLog(task.id, 'system',
              `session lease migrated ${previousSessionId} -> ${sessionId}; `
              + `queued tasks moved=${migrated.tasks}`);
          }
        } catch (error) {
          this.store.appendLog(task.id, 'system', `session lease migration failed: ${error.message}`);
        }
        // 1.5b/R10: the executor's real session locator must exist in the
        // sessions table (and have its updated_at refreshed), otherwise
        // getSession()/resume-by-session later reports "session not found".
        try {
          this.store.ensureSession(sessionId, task.agent);
        } catch (error) {
          this.store.appendLog(task.id, 'system', `session row update failed: ${error.message}`);
        }
      },
      setResult: (result) => {
        entry.result = result;
      },
      exit: (info) => this.finish(entry, info),
      history: task.resume ? this.store.getSessionMessages(task.session_id, 20) : []
    };

    // Agents need their own task id to call send_message; render placeholders
    // at launch time so the stored prompt stays reusable.
    const threadId = this.store.getThreadId(task.id);
    // A chat sub-task needs its chat id in the prompt so the agent can call
    // send_message with chat_id and land its conclusion in the right chat.
    const taskChatId = this.store.getChatForTask(task.id)?.chat_id ?? null;

    // Short-lived, task-bound credential. It is passed only to this executor
    // (private MCP config file / child env) and never written to the task row,
    // prompt or log. Expiry covers the task timeout plus a safety margin.
    const ttlMs = Math.max(60_000, (Number(task.timeout_ms) || this.config.taskTimeoutMs || 30 * 60 * 1000)
      + 5 * 60 * 1000);
    let authToken;
    let tokenKind = 'agent-task';
    try {
      authToken = issueAgentToken(this.config.token, {
        agent: task.agent,
        taskId: task.id,
        chatId: taskChatId,
        scope: taskChatId ? `chat:${taskChatId}` : 'task',
        ttlMs: Math.min(ttlMs, Number(this.config.agentTokenTtlMs) || ttlMs)
      });
    } catch (error) {
      // Rollback path from REFACTOR_PLAN §5.2: fall back to the static scoped
      // token and warn. Static tokens are rejected unless the installation
      // explicitly opted into the compatibility mode, so do not hand one to
      // the executor when it would only fail authentication later.
      if (!this.config.legacyAgentTokensEnabled) {
        const failure = new Error(`per-task token issue failed: ${error.message}`);
        this.store.appendLog(task.id, 'system', `failed to issue credential: ${failure.message}`);
        this.finish(entry, { code: null, signal: null, error: failure });
        return;
      }
      authToken = this.config.agentTokens?.[task.agent];
      tokenKind = 'agent-legacy';
      this.store.appendLog(task.id, 'system',
        `per-task token issue failed (${error.message}); using legacy scoped token`);
    }
    if (!authToken) throw new Error(`no credential available for agent ${task.agent}`);

    const launchContext = { threadId, taskChatId, authToken, tokenKind };

    // Phase 3.5: bind this Run's loopback MCP endpoint before the executor
    // starts. The bridge token is a separate credential from the engine token
    // and is handed to the executor only through its private config file. If
    // the listener cannot start, the Run fails closed: it must never execute
    // with a silently missing tool face.
    //
    // Binding a port is the only asynchronous step in launch. Returning this
    // chain keeps the bridge-less path fully synchronous, which R1's
    // settle-immediately contract and scheduler-only tests rely on.
    if (this.runBridge && entry.runId) {
      return this.runBridge.start({
        runId: entry.runId,
        taskId: task.id,
        agent: task.agent,
        chatId: taskChatId,
        expiresAt: Date.now() + ttlMs
      }).then(
        (bridge) => {
          if (entry.finished) return;
          entry.bridgeRunId = entry.runId;
          // No token material: run id and loopback port only.
          this.store.appendLog(task.id, 'system',
            `run bridge listening on 127.0.0.1:${bridge.port} run=${entry.runId}`);
          this._startExecutor(task, entry, ctx, launchContext,
            { url: bridge.url, token: bridge.token });
        },
        (error) => {
          this.store.appendLog(task.id, 'system', `run bridge unavailable: ${error.message}`);
          this.finish(entry, {
            code: null,
            signal: null,
            error: new Error(`run bridge unavailable: ${error.message}`)
          }, ORCH_STATE.FAILED, BLOCKER.TOOLING);
        }
      );
    }
    this._startExecutor(task, entry, ctx, launchContext, null);
  }

  // Continuation of _launch after the credential (and, when enabled, the Run
  // bridge) is ready. Kept separate so the bridge bind can be asynchronous
  // without making every other launch path asynchronous.
  _startExecutor(task, entry, ctx, { threadId, taskChatId, authToken, tokenKind }, runBridgeCredential) {
    const gateBlock = this.approvals?.promptBlock(task) || '';
    const combinedPrompt = gateBlock
      ? `${gateBlock}\n\n---\n\n${String(task.prompt)}`
      : String(task.prompt);
    const renderedPrompt = combinedPrompt
      .replaceAll('{{task_id}}', task.id)
      .replaceAll('{{session_id}}', task.session_id)
      .replaceAll('{{thread_id}}', threadId)
      .replaceAll('{{chat_id}}', taskChatId ?? '')
      .replaceAll('{{agent}}', task.agent);
    if (gateBlock) {
      this.store.appendLog(task.id, 'system',
        `approval gate enabled; request_approval contract injected (agent=${task.agent})`);
    }

    try {
      const started = this.executors[task.agent].start({
        ...task,
        prompt: renderedPrompt,
        thread_id: threadId,
        chat_id: taskChatId,
        auth_token: authToken,
        auth_token_kind: tokenKind,
        bridge: runBridgeCredential
      }, ctx);
      entry.cancel = started.cancel;
      // E1: persist the PID's accepted image names on the Run before the state
      // moves to RUNNING. A restarted engine has no child handle, so this is
      // the only way to tell "still our agent" from "PID was reused".
      this._persistProcessIdentity(entry, started.images);
      this.store.updateTask(task.id, {
        state: ORCH_STATE.WORKING,
        process_state: PROCESS_STATE.RUNNING,
        turn_state: TURN_STATE.WORKING,
        pid: started.pid ?? null,
        last_activity_at: this._now()
      });
      this._transitionRun(entry, RUN_STATE.RUNNING, {
        taskState: ORCH_STATE.WORKING,
        detail: { pid: started.pid ?? null, auth: tokenKind }
      });
      this._heartbeatRun(entry);
      this.store.appendLog(task.id, 'system',
        `running pid=${started.pid ?? 'unknown'} auth=${tokenKind}`);
      // Phase 2.5 (Q15=B): the executor accepted the prompt and returned a live
      // process. That is the protocol-level receiver ACK for any chat delivery
      // this task is carrying; a created-but-not-started task never gets here.
      try {
        // createTask() sends the prompt and launches synchronously, so at this
        // instant the delivery row may not have task_id yet. The origin
        // message id lets the message layer find the exact row it dispatched.
        const originMessageId = this.store.getTaskThread(task.id)?.origin_message_id ?? null;
        this.messages?.onTaskStarted?.(task.id, {
          pid: started.pid ?? null,
          runId: entry.runId,
          source: 'executor',
          originMessageId,
          agent: task.agent
        });
      } catch (error) {
        this.store.appendLog(task.id, 'system', `executor ACK hook failed: ${error.message}`);
      }
    } catch (error) {
      this.store.appendLog(task.id, 'system', `failed to start: ${error.message}`);
      this.finish(entry, { code: null, signal: null, error });
      return;
    }

    entry.timeoutTimer = setTimeout(() => {
      if (entry.finished) return;
      this._failTimeout(entry, task).catch((error) => {
        // Never let a rejected timeout settle crash the engine or leave the
        // slot held silently.
        try {
          this.store.appendLog(task.id, 'system', `timeout handling failed: ${error.message}`);
        } catch { /* ignore */ }
        this._markStopUnverified(entry, 'timeout handling failed');
      });
    }, task.timeout_ms);

    entry.heartbeatTimer = setInterval(() => {
      if (entry.finished) return;
      // Lease renewal is independent of output: it proves this engine still
      // owns the Run, not that the agent is productive.
      this._heartbeatRun(entry);
      if (Date.now() - entry.lastOutputAt >= this.config.heartbeatMs) {
        this.store.appendLog(task.id, 'system', 'heartbeat: no output');
        // Heartbeat cadence only. Advancing lastRealOutputAt here is what made
        // the 15-minute no-output breaker unreachable: the watchdog would see
        // a task "active" every heartbeat even though it produced nothing.
        entry.lastOutputAt = Date.now();
      }
    }, this.config.heartbeatMs);
  }

  // ---------------------------------------------------------------------------
// Phase 1.4 Run helpers. Every helper is a no-op for legacy tasks with no Run.
// ---------------------------------------------------------------------------
  _transitionRun(entry, to, { taskState = null, detail = null } = {}) {
    if (!entry.runId) return;
    try {
      const current = this.store.getRun(entry.runId);
      if (!current) return;
      const patch = { state: to };
      if (to === RUN_STATE.RUNNING && !current.started_at) patch.started_at = this._now();
      this.store.updateRun(entry.runId, patch);
      this.store.appendRunEvent(entry.runId, {
        kind: RUN_EVENT.STATE,
        from: current.state,
        to,
        taskState,
        detail
      });
    } catch (error) {
      try {
        this.store.appendLog(entry.taskId, 'system', `run transition ${to} failed: ${error.message}`);
      } catch { /* store may be the failing component */ }
    }
  }

  _runEvent(entry, { kind, from = null, to = null, taskState = null, detail = null }) {
    if (!entry.runId) return;
    try {
      this.store.appendRunEvent(entry.runId, { kind, from, to, taskState, detail });
    } catch (error) {
      try {
        this.store.appendLog(entry.taskId, 'system', `run event ${kind} failed: ${error.message}`);
      } catch { /* ignore */ }
    }
  }

  // E1: persist the executable images the OS may legitimately report for this
  // Run's PID. Recovery refuses to kill a PID whose image is not in this list.
  _persistProcessIdentity(entry, images) {
    if (!entry.runId) return;
    const list = Array.isArray(images)
      ? images.filter((value) => typeof value === 'string' && value.trim())
      : [];
    if (list.length === 0) return;
    try {
      this.store.updateRun(entry.runId, { process_images_json: JSON.stringify(list) });
    } catch (error) {
      try {
        this.store.appendLog(entry.taskId, 'system',
          `process identity persist failed: ${error.message}`);
      } catch { /* ignore */ }
    }
  }

  _persistedProcessImages(taskId) {
    try {
      const run = this.store.getLatestRunForTask(taskId);
      if (!run?.process_images_json) return [];
      const parsed = JSON.parse(run.process_images_json);
      return Array.isArray(parsed)
        ? parsed.filter((value) => typeof value === 'string' && value.trim())
        : [];
    } catch {
      return [];
    }
  }

  // E3: a timeout must wait for the kill result before finish() removes the
  // worktree. Previously it fired entry.cancel() without awaiting it and
  // immediately deleted the worktree while the child might still be using it.
  async _failTimeout(entry, task) {
    const taskId = entry.taskId;
    try {
      this.store.appendLog(taskId, 'system', `timeout after ${task.timeout_ms} ms`);
    } catch { /* ignore */ }
    entry.cancelled = true;
    // The task has no TIMED_OUT state; the Run does. This is the clearest case
    // of "Run outcome is richer than the task projection".
    entry.timedOut = true;
    let result;
    try {
      result = await entry.cancel?.();
    } catch (error) {
      result = { ok: false, reason: error.message };
    }
    if (entry.finished) return;
    if (!result && !this.store.getTask(taskId)?.pid) result = { ok: true, method: 'no-pid' };
    if (result?.ok) {
      try {
        this.store.appendLog(taskId, 'system',
          `timeout kill confirmed (${result.method ?? 'kill'}); finalizing TIMED_OUT`);
      } catch { /* ignore */ }
      this.finish(entry, { code: null, signal: null }, ORCH_STATE.FAILED, 'tooling');
      return;
    }
    const reason = result?.reason || result?.error || 'kill not confirmed';
    try {
      this.store.appendLog(taskId, 'system',
        `timeout kill not confirmed: ${reason}; freezing stop_unverified (worktree kept)`);
    } catch { /* ignore */ }
    this._markStopUnverified(entry, 'timeout kill could not be confirmed');
  }

  _heartbeatRun(entry) {
    if (!entry.runId) return;
    try {
      const leaseMs = Math.max(5_000, Number(this.config.runLeaseMs) || 30_000);
      const now = Date.now();
      this.store.updateRun(entry.runId, {
        heartbeat_at: new Date(now).toISOString(),
        lease_owner: this.instanceId,
        lease_expires_at: new Date(now + leaseMs).toISOString()
      });
    } catch (error) {
      try {
        this.store.appendLog(entry.taskId, 'system', `run heartbeat failed: ${error.message}`);
      } catch { /* ignore */ }
    }
  }

  // Phase 3.5: revoke and close the Run's loopback bridge. Called from every
  // path that ends or freezes a Run (finish, launch abort, stop_unverified,
  // engine shutdown). stop() is async only because close() waits for the
  // listener; revocation is synchronous and immediate.
  _stopRunBridge(entry) {
    if (!this.runBridge || !entry) return;
    const runId = entry.bridgeRunId || entry.runId;
    entry.bridgeRunId = null;
    if (!runId) return;
    try {
      const stopping = this.runBridge.stop(runId);
      if (stopping && typeof stopping.catch === 'function') {
        stopping.catch(() => { /* listener teardown is best effort */ });
      }
    } catch { /* manager already gone */ }
  }

  _finishRun(entry, state, { exitCode = null, summary = null, error = null, result = null } = {}) {
    if (!entry.runId) return;
    try {
      const current = this.store.getRun(entry.runId);
      // Decision ①: a Run's result keeps the executor's full result contract
      // (summary + status + files), not just the summary text, so a
      // status=blocked run stays distinguishable from an ordinary failure.
      const resultFiles = Array.isArray(result?.files)
        ? result.files.filter((file) => typeof file === 'string' && file.trim())
        : [];
      const status = typeof result?.status === 'string' ? result.status : null;
      const hasResult = Boolean(summary || status || resultFiles.length > 0);
      this.store.updateRun(entry.runId, {
        state,
        exit_code: exitCode,
        result_json: hasResult
          ? JSON.stringify({ summary: summary ?? null, status, files: resultFiles })
          : null,
        error,
        ended_at: this._now(),
        lease_owner: null,
        lease_expires_at: null
      });
      this.store.appendRunEvent(entry.runId, {
        kind: RUN_EVENT.STATE,
        from: current?.state ?? null,
        to: state,
        taskState: this.store.getTask(entry.taskId)?.state ?? null,
        detail: { exit_code: exitCode, summary: summaryText(summary, 200) }
      });
    } catch (error) {
      try {
        this.store.appendLog(entry.taskId, 'system', `run finalize failed: ${error.message}`);
      } catch { /* ignore */ }
    }
  }

  // Phase 3.1/3.1.x: apply a worktree's changes to the main workspace and
  // commit the same result onto harvest/<taskId>. Returns the
  // harvestTaskWorktree() result; the caller turns a failure into
  // FAILED/workspace_merge and keeps the worktree.
  //
  // `purpose` is 'finish' or 'recovery' and only affects log wording.
  _harvestRunWorktree({ taskId, run, worktreePath, purpose = 'finish' }) {
    const repoRoot = this.config.worktreeBase || this.config.root;
    const baseCommit = run?.worktree_base_commit || null;
    const branch = harvestBranchName(taskId);
    let result;
    try {
      result = harvestTaskWorktree({
        repoRoot,
        worktreePath,
        baseCommit,
        harvestBranch: branch,
        taskId
      });
    } catch (error) {
      result = { ok: false, error: error.message };
    }

    // Only a real branch commit is a baseline; an empty harvest has nothing to
    // record (and must not claim a branch that was never created).
    if (result.ok && result.commit && run?.run_id) {
      try {
        this.store.updateRun(run.run_id, {
          harvest_branch: result.branch ?? branch,
          harvest_commit: result.commit
        });
      } catch { /* ignore */ }
    }

    const label = purpose === 'recovery' ? 'worktree recovery harvest' : 'worktree harvest';
    try {
      if (result.ok) {
        const branchNote = result.branch
          ? `; baseline ${result.branch}@${String(result.commit ?? '').slice(0, 12)}`
          : '';
        this.store.appendLog(taskId, 'system', result.empty
          ? `${label}: no changes to merge`
          : `${label} merged ${result.files?.length ?? 0} file(s) into ${repoRoot}`
            + `${result.already_applied ? ' (already present)' : ''}${branchNote}`);
      } else {
        this.store.appendLog(taskId, 'system',
          `${label} failed${result.conflict ? ' (conflict)' : ''}: ${result.error}; `
          + '未回收，需人工合并 (worktree kept)');
      }
    } catch { /* ignore */ }

    if (run?.run_id) {
      try {
        this.store.appendRunEvent(run.run_id, {
          kind: RUN_EVENT.WORKSPACE_MERGE,
          detail: result.ok
            ? {
              ok: true, empty: Boolean(result.empty), files: result.files ?? [],
              repo_root: repoRoot, branch: result.branch ?? null,
              commit: result.commit ?? null,
              already_applied: Boolean(result.already_applied),
              purpose
            }
            : {
              ok: false, conflict: Boolean(result.conflict), error: result.error,
              files: result.files ?? [], repo_root: repoRoot, retained: true, purpose
            }
        });
      } catch { /* ignore */ }
    }
    return result;
  }

  _harvestWorktree(entry, run) {
    return this._harvestRunWorktree({
      taskId: entry.taskId,
      run: run ?? (entry.runId
        ? { run_id: entry.runId, worktree_base_commit: entry.worktreeBaseCommit }
        : null),
      worktreePath: entry.worktreePath,
      purpose: 'finish'
    });
  }

  // Remove the task worktree once its process is confirmed gone. A frozen
  // stop_unverified run keeps its worktree: the child may still be using it.
  _cleanupWorktree(entry) {
    if (!entry.worktreePath) return;
    const worktreePath = entry.worktreePath;
    entry.worktreePath = null;
    const result = this._removeWorktreePath(worktreePath) || { ok: true };
    try {
      this.store.appendLog(entry.taskId, 'system', result.ok
        ? `worktree cleaned (${result.method ?? 'removed'})`
        : `worktree cleanup failed: ${result.error}`);
    } catch { /* ignore */ }
    if (result.ok) {
      this._runEvent(entry, {
        kind: RUN_EVENT.WORKSPACE,
        detail: { worktree_path: worktreePath, cleaned: true, method: result.method ?? null }
      });
    }
  }

  // R1: launch() failed before it could hand the entry to finish(). Release
  // the concurrency slot and record a terminal FAILED state. Every step is
  // guarded because the failure itself was probably a store error.
  _failLaunch(entry, error) {
    const taskId = entry.taskId;
    try {
      this.store.appendLog(taskId, 'system', `launch failed: ${error?.message ?? error}`);
    } catch { /* store may be the failing component */ }
    try { entry.cancel?.(); } catch { /* executor never started or failed to stop */ }
    try {
      this.finish(entry, { code: null, signal: null, error }, ORCH_STATE.FAILED);
    } catch (finishError) {
      try {
        this.store.appendLog(taskId, 'system', `launch cleanup failed: ${finishError.message}`);
      } catch { /* ignore */ }
      this._abandonLaunchSlot(taskId);
    }
  }

  // Last-resort slot release. finish() normally deletes the entry; if it threw
  // before doing so, or launch() threw outside its own guard, clear it here.
  _abandonLaunchSlot(taskId, error = null) {
    const entry = this.running.get(taskId);
    if (entry) {
      entry.finished = true;
      clearTimeout(entry.timeoutTimer);
      clearInterval(entry.heartbeatTimer);
      try { entry.cancel?.(); } catch { /* ignore */ }
      this._stopRunBridge(entry);
      this.running.delete(taskId);
    }
    if (error) {
      try {
        this.store.appendLog(taskId, 'system', `pump launch error: ${error.message}`);
        const task = this.store.getTask(taskId);
        if (task && !TERMINAL.has(task.state)) {
          this.store.updateTask(taskId, {
            state: ORCH_STATE.FAILED,
            process_state: PROCESS_STATE.EXITED_FAILURE,
            blocker: BLOCKER.TOOLING
          });
          // E4: this fallback used to be the only persisted task-state change
          // with no run_event. Best-effort projection so traceability holds
          // even when finish() itself threw.
          const run = this.store.getLatestRunForTask(taskId);
          if (run) {
            this.store.appendRunEvent(run.run_id, {
              kind: RUN_EVENT.TASK_STATE,
              from: run.state,
              to: run.state,
              taskState: ORCH_STATE.FAILED,
              detail: { reason: 'launch abandoned', projection: 'task_failed' }
            });
          }
        }
      } catch { /* ignore */ }
    }
  }

  finish(entry, info, forcedState = null, forcedBlocker = null) {
    if (entry.finished) return;
    entry.finished = true;
    clearTimeout(entry.timeoutTimer);
    clearInterval(entry.heartbeatTimer);
    // Phase 3.5: no bridge outlives the Run. Revocation happens before the
    // listener closes, so an in-flight token cannot be reused during teardown.
    this._stopRunBridge(entry);
    this.running.delete(entry.taskId);

    const task = this.store.getTask(entry.taskId);
    if (!task) return;

    const wasCancelled = entry.cancelled || task.state === ORCH_STATE.CANCELLED;
    let state;
    let processState;
    let blocker = forcedBlocker;

    if (forcedState === ORCH_STATE.FAILED) {
      state = ORCH_STATE.FAILED;
      processState = PROCESS_STATE.EXITED_FAILURE;
      blocker = forcedBlocker || 'tooling';
    } else if (wasCancelled) {
      state = ORCH_STATE.CANCELLED;
      processState = PROCESS_STATE.CANCELLED;
      blocker = null;
    } else if (info?.error) {
      state = ORCH_STATE.FAILED;
      processState = PROCESS_STATE.EXITED_FAILURE;
      blocker = 'tooling';
      this.store.appendLog(task.id, 'system', `process error: ${info.error.message}`);
    } else if (entry.result?.status === 'blocked') {
      // Decision ①: the agent's own result block said it was blocked. The task
      // still lands FAILED, but a dedicated blocker keeps this distinct from
      // an ordinary failure, which has blocker=null.
      state = ORCH_STATE.FAILED;
      processState = PROCESS_STATE.EXITED_FAILURE;
      blocker = BLOCKER.AGENT_BLOCKED;
      this.store.appendLog(task.id, 'system',
        'agent result status=blocked; marked FAILED/agent_blocked');
    } else if (info?.code === 0 && !entry.result?.isError) {
      // R2 (Q1=B): exit 0 alone is not success. The executor must have set an
      // explicit result event with a non-empty summary. A missing result (for
      // example Claude's stream-json produced no `result`) or an empty summary
      // is FAILED/no_result, so the UI never shows COMPLETED and the message
      // layer marks the origin failed instead of auto-replying.
      const resultText = entry.result?.text?.trim() || null;
      if (!entry.result || !resultText) {
        state = ORCH_STATE.FAILED;
        processState = PROCESS_STATE.EXITED_FAILURE;
        blocker = BLOCKER.NO_RESULT;
        this.store.appendLog(task.id, 'system',
          'completed without result: no explicit result event or empty summary; marked FAILED');
      } else {
        state = ORCH_STATE.COMPLETED;
        processState = PROCESS_STATE.EXITED_SUCCESS;
        blocker = null;
      }
    } else {
      state = ORCH_STATE.FAILED;
      processState = PROCESS_STATE.EXITED_FAILURE;
      blocker = null;
    }

    // Phase 3.1: recover the worktree result BEFORE any cleanup. A successful
    // task's edits are applied to the main workspace; a conflict or git error
    // turns the task into a visible FAILED/workspace_merge and the worktree is
    // kept for manual merge. finish() never removes a worktree before this.
    //
    // Phase 3.3: a reviewer is read-only. Its worktree exists only to inspect
    // the dependency's harvest baseline; it is never harvested (no worktree
    // mutation) and is always removed.
    const reviewerTask = this._isReviewerTask(task);
    let mergeResult = null;
    if (!reviewerTask && state === ORCH_STATE.COMPLETED && entry.worktreePath) {
      const run = entry.runId ? this.store.getRun(entry.runId) : null;
      mergeResult = this._harvestWorktree(entry, run);
      if (!mergeResult.ok) {
        state = ORCH_STATE.FAILED;
        processState = PROCESS_STATE.EXITED_FAILURE;
        blocker = BLOCKER.WORKSPACE_MERGE;
      }
    }
    if (reviewerTask) {
      const reviewerInfo = this._reviewInfo(this.store.getTask(task.id));
      const withoutVerdict = !reviewerInfo?.verdict;
      this.store.appendLog(task.id, 'system', reviewerInfo?.verdict
        ? `reviewer finished after a ${reviewerInfo.verdict} verdict for ${reviewerInfo.review_of}`
        : `reviewer finished without a verdict; target ${reviewerInfo?.review_of ?? 'unknown'} `
          + 'stays pending_review (create or re-run a reviewer to produce a verdict)');
      // Phase 3.3.x (E-3): a reviewer that ends without a verdict leaves the
      // target's dependents waiting. The explanation must be on the TARGET's
      // timeline too, not only in the reviewer's own log. The same helper is
      // used by cancel(), queue timeout and restart recovery (3.4 E-2).
      if (withoutVerdict) this._noteReviewerWithoutVerdict(task);
    }

    const summary = entry.result?.text?.trim() || null;
    // Phase 1.5: a dsh result block also lists the files it touched. Persist
    // them so task_status.files_modified is real data instead of always [].
    // A result without files keeps whatever the row already had.
    const resultFiles = Array.isArray(entry.result?.files)
      ? entry.result.files.filter((file) => typeof file === 'string' && file.trim())
      : [];
    this.store.updateTask(task.id, {
      state,
      process_state: processState,
      turn_state: state === ORCH_STATE.FAILED ? TURN_STATE.FAILED : TURN_STATE.IDLE,
      blocker,
      exit_code: info?.code ?? null,
      summary,
      files_modified_json: resultFiles.length > 0
        ? JSON.stringify(resultFiles)
        : (task.files_modified_json ?? null),
      tokens_json: entry.result?.tokens ? JSON.stringify(entry.result.tokens) : null,
      last_activity_at: this._now()
    });
    this._recordExecutionMetrics(task, entry, summary);
    if (summary) this.store.appendSessionMessage(entry.sessionId, 'assistant', summary);
    // Phase 1.4: record the Run outcome separately from the task projection.
    // A timeout is TIMED_OUT on the Run even though the task only has FAILED.
    let runState;
    if (entry.timedOut) runState = RUN_STATE.TIMED_OUT;
    else if (state === ORCH_STATE.COMPLETED) runState = RUN_STATE.SUCCEEDED;
    else if (state === ORCH_STATE.CANCELLED) runState = RUN_STATE.CANCELLED;
    else runState = RUN_STATE.FAILED;
    if (state === ORCH_STATE.CANCELLED && entry.runId) {
      try { this.store.updateRun(entry.runId, { stop_unverified: 0, stop_reason: null }); } catch { /* ignore */ }
    }
    this._finishRun(entry, runState, {
      exitCode: info?.code ?? null,
      summary,
      result: entry.result,
      error: runState === RUN_STATE.SUCCEEDED || runState === RUN_STATE.CANCELLED
        ? null
        : (mergeResult && !mergeResult.ok
          ? `worktree merge failed: ${mergeResult.error}`
          : (info?.error?.message
            || (entry.result?.status ? `result ${entry.result.status}`
              : (entry.result?.isError ? 'result is_error' : (blocker ?? 'failed')))))
    });
    // Phase 3.1 cleanup policy: a successfully harvested or cancelled task
    // releases its worktree; a failed/blocked task keeps it for inspection.
    // stop_unverified never reaches finish(). The harvest above already ran,
    // so this is safe even when it failed (the worktree is then retained).
    if (reviewerTask || state === ORCH_STATE.COMPLETED || state === ORCH_STATE.CANCELLED) {
      // A reviewer never mutated its worktree, so it can always be removed.
      this._cleanupWorktree(entry);
    } else if (entry.worktreePath) {
      try {
        this.store.appendLog(task.id, 'system',
          `worktree kept for inspection at ${entry.worktreePath} (state=${state})`);
      } catch { /* ignore */ }
    }

    // Phase 1.5: name the result source in the same line, so a dsh run's
    // outcome is traceable to its result block (or to no_result) without a
    // second log query.
    const resultLabel = entry.result?.source
      ? ` result=${entry.result.source}${entry.result.status ? `/${entry.result.status}` : ''}`
      : '';
    this.store.appendLog(task.id, 'system',
      `finished state=${state} run=${runState} exit=${info?.code ?? 'n/a'}${resultLabel}`);
    this.pump();
    try {
      this.messages?.onTaskFinished(task.id);
    } catch (error) {
      this.store.appendLog(task.id, 'system', `message routing failed: ${error.message}`);
    }
    try {
      this.approvals?.onTaskFinished(task.id);
    } catch (error) {
      this.store.appendLog(task.id, 'system', `approval cleanup failed: ${error.message}`);
    }
    // Phase 3 wake accounting (failure counter, retry, disable). It runs after
    // message routing so an auto-reply has already been posted.
    try {
      this.wake?.onTaskFinished(task.id, state);
    } catch (error) {
      this.store.appendLog(task.id, 'system', `wake accounting failed: ${error.message}`);
    }
    try {
      this.conversation?.onTaskSettled(task.id, {
        state,
        summary: task.summary,
        text: entry.result?.text ?? ''
      });
    } catch (error) {
      this.store.appendLog(task.id, 'system', `conversation round advance failed: ${error.message}`);
    }
    cleanupTaskMcpConfig(this.config, task.id);
  }

  // Last time this task produced real output. The wake watchdog uses it to
  // enforce the 15-minute no-output circuit breaker; heartbeat lines are not
  // output and must not extend it. A task that is not running has no activity
  // timestamp.
  lastActivityAt(taskId) {
    const entry = this.running.get(taskId);
    return entry ? entry.lastRealOutputAt : null;
  }

  _recordExecutionMetrics(task, entry, summary) {
    const metrics = entry.result?.metrics ?? null;
    const wallMs = Math.max(0, Date.now() - (entry.startedAt || Date.now()));
    const latencyMs = Number.isFinite(metrics?.latency_ms) ? Number(metrics.latency_ms) : wallMs;
    const provider = metrics?.provider ?? this._providerFor(task.agent);
    // The CLI's own result is authoritative: Claude reports the model it used
    // and dsh's ledger names the model that answered. Keep the launch-time
    // prediction only when no report exists.
    const reportedModel = normalizeModel(metrics?.model);
    const model = reportedModel ?? task.model ?? this._defaultModelFor(task.agent);
    const usageSource = metrics?.usage_source ?? (task.agent === 'dsh' ? 'unknown' : null);
    try {
      this.store.updateExecution(task.id, {
        provider,
        model,
        provider_request_id: metrics?.provider_request_id ?? null,
        token_usage_json: metrics?.token_usage_json ?? null,
        cost_usd: Number.isFinite(metrics?.cost_usd) ? Number(metrics.cost_usd) : null,
        latency_ms: latencyMs,
        session_id: entry.sessionId,
        usage_source: usageSource
      });
      if (reportedModel) {
        this.store.updateTask(task.id, {
          model: reportedModel,
          model_source: MODEL_SOURCE.REPORTED
        });
        if (entry.runId) {
          this.store.updateRun(entry.runId, {
            model: reportedModel,
            model_source: MODEL_SOURCE.REPORTED,
            ...(metrics?.provider ? { provider: metrics.provider } : {})
          });
        }
      }
      // dsh always records a call row: even without a usage ledger the request
      // happened, and 'unknown' is a fact, not a zero.
      if (metrics || task.agent === 'dsh') {
        this.store.insertModelCall({
          execution_id: task.id,
          task_id: task.id,
          agent: task.agent,
          provider,
          model,
          provider_request_id: metrics?.provider_request_id ?? null,
          token_usage_json: metrics?.token_usage_json ?? null,
          cost_usd: Number.isFinite(metrics?.cost_usd) ? Number(metrics.cost_usd) : null,
          latency_ms: latencyMs,
          duration_api_ms: Number.isFinite(metrics?.duration_api_ms) ? Number(metrics.duration_api_ms) : null,
          ttft_ms: Number.isFinite(metrics?.ttft_ms) ? Number(metrics.ttft_ms) : null,
          usage_source: usageSource ?? 'unknown',
          request_summary: metrics?.request_summary ?? null,
          response_summary: metrics?.response_summary ?? summaryText(summary),
          session_id: entry.sessionId
        });
      }
      this.store.backfillMessageMetrics(task.id, {
        provider,
        model,
        tokenUsageJson: metrics?.token_usage_json ?? null,
        latencyMs
      });
    } catch (error) {
      this.store.appendLog(task.id, 'system', `execution record failed: ${error.message}`);
    }
  }

  cancel(taskId) {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('task not found');
    if (TERMINAL.has(task.state)) return { task_id: taskId, status: task.state };

    const queuedIndex = this.queue.indexOf(taskId);
    if (queuedIndex >= 0) {
      this.queue.splice(queuedIndex, 1);
      this._sessionHoldLogged.delete(taskId);
      this._writeSlotHoldLogged.delete(taskId);
      this._writeRangeHoldLogged.delete(taskId);
      this._dependencyHoldLogged.delete(taskId);
      this.store.updateTask(taskId, {
        state: ORCH_STATE.CANCELLED,
        process_state: PROCESS_STATE.CANCELLED,
        turn_state: TURN_STATE.NONE,
        blocker: null
      });
      this.store.appendLog(taskId, 'system', 'cancelled while queued');
      // 3.4 fold-in E-2: a cancelled reviewer never reaches finish(); the
      // target's dependents must still learn why the verdict will not arrive.
      this._noteReviewerWithoutVerdict(task, 'cancelled while queued');
      // Phase 1.4: the Run reaches a terminal state here too; no process was
      // ever started, so its worktree can be removed immediately.
      this._cancelQueuedRun(taskId, 'cancelled while queued');
      // R3: this path never reaches finish(), so the message layer must be
      // told explicitly. Otherwise the origin message and its chat_deliveries
      // stay "delivered" forever: the UI claims the agent got the message and
      // no reply or retry ever follows.
      this._failTaskDeliveries(taskId, 'task cancelled while queued');
      this._notifyTaskFinished(taskId);
      // This path never reaches finish(), so wake accounting has to be told
      // explicitly. Otherwise its (chat, agent) slot stays occupied forever
      // and every later event for that pair is wrongly merged.
      this._notifyWakeTerminal(taskId, ORCH_STATE.CANCELLED);
      cleanupTaskMcpConfig(this.config, taskId);
      return { task_id: taskId, status: ORCH_STATE.CANCELLED };
    }

    const entry = this.running.get(taskId);
    if (entry && !entry.finished) {
      // R4 (Q2=C): return "cancelling", not a terminal state. The task only
      // becomes CANCELLED after the executor confirms the process is gone.
      entry.cancelled = true;
      // Q-C: persist CANCELLING. Before this change it was only an API return
      // value, so a restart rewrote the row to FAILED and the operator lost
      // the fact that a kill was already in flight. It stays non-terminal;
      // recovery settles it to CANCELLED or freezes it as stop_unverified.
      this.store.updateTask(taskId, {
        state: ORCH_STATE.CANCELLING,
        process_state: PROCESS_STATE.CANCELLING,
        last_activity_at: this._now()
      });
      this._runEvent(entry, {
        kind: RUN_EVENT.CANCEL_REQUESTED,
        from: RUN_STATE.RUNNING,
        to: RUN_STATE.RUNNING,
        taskState: ORCH_STATE.CANCELLING
      });
      this.store.appendLog(taskId, 'system',
        'cancel requested; waiting for process exit confirmation');
      // R4: the confirmation loop is async and fire-and-forget. If the store
      // throws while we log/verify (the failure mode R1 guards elsewhere), do
      // not leave an unhandled rejection that can take the engine down and
      // unknown-slot the run: freeze it as stop_unverified instead.
      this._confirmCancel(entry).catch((error) => {
        try {
          this.store.appendLog(taskId, 'system', `cancel confirmation failed: ${error.message}`);
        } catch { /* store may be the failing component */ }
        this._markStopUnverified(entry);
      });
      return { task_id: taskId, status: 'CANCELLING' };
    }

    this.store.updateTask(taskId, {
      state: ORCH_STATE.CANCELLED,
      process_state: PROCESS_STATE.CANCELLED
    });
    // 3.4 fold-in E-2: the fallback cancellation path also never reaches
    // finish(); the review target must not stay silent.
    this._noteReviewerWithoutVerdict(task, 'cancelled before dispatch');
    this._cancelQueuedRun(taskId, 'cancelled before dispatch');
    this._failTaskDeliveries(taskId, 'task cancelled before dispatch');
    this._notifyTaskFinished(taskId);
    this._notifyWakeTerminal(taskId, ORCH_STATE.CANCELLED);
    return { task_id: taskId, status: ORCH_STATE.CANCELLED };
  }

  // Phase 1.4: terminal Run bookkeeping for a task that never started. Also
// removes the per-task worktree, which no process ever used.
  _cancelQueuedRun(taskId, reason) {
    try {
      const run = this.store.getLatestRunForTask(taskId);
      if (!run || isRunTerminal(run.state)) return;
      this.store.updateRun(run.run_id, {
        state: RUN_STATE.CANCELLED,
        ended_at: this._now(),
        lease_owner: null,
        lease_expires_at: null,
        error: reason
      });
      this.store.appendRunEvent(run.run_id, {
        kind: RUN_EVENT.STATE,
        from: run.state,
        to: RUN_STATE.CANCELLED,
        taskState: ORCH_STATE.CANCELLED,
        detail: { reason }
      });
      if (run.worktree_path) {
        const result = this._removeWorktreePath(run.worktree_path) || { ok: true };
        this.store.appendLog(taskId, 'system', result.ok
          ? `worktree cleaned (${result.method ?? 'removed'})`
          : `worktree cleanup failed: ${result.error}`);
      }
    } catch (error) {
      try {
        this.store.appendLog(taskId, 'system', `run cancel finalize failed: ${error.message}`);
      } catch { /* ignore */ }
    }
  }

  // R3: the dispatch row for a cancelled task must not keep claiming the agent
  // received the message. Visible rows (observers) are left alone.
  _failTaskDeliveries(taskId, reason) {
    try {
      for (const delivery of this.store.deliveriesForTask(taskId)) {
        if (delivery.status === 'visible') continue;
        this.store.updateDelivery(delivery.message_id, delivery.agent, {
          status: 'failed',
          error_kind: 'cancelled',
          error: reason,
          next_attempt_at: null
        });
      }
    } catch (error) {
      this.store.appendLog(taskId, 'system', `delivery failure mark failed: ${error.message}`);
    }
  }

  // R4: kill, verify, retry once, then freeze. Never call finish(CANCELLED)
  // on an unconfirmed kill: that was the old 5s timer, and it left the child
  // running while the DB and UI said "cancelled".
  async _confirmCancel(entry) {
    const taskId = entry.taskId;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (entry.finished) return;
      let result;
      try {
        result = await entry.cancel?.();
      } catch (error) {
        result = { ok: false, reason: error.message };
      }
      if (entry.finished) return;
      // No executor cancel hook (or no PID) means there is nothing to verify.
      if (!result && !this.store.getTask(taskId)?.pid) {
        result = { ok: true, method: 'no-pid' };
      }
      if (result?.ok) {
        this.store.appendLog(taskId, 'system',
          `cancel confirmed (${result.method ?? 'kill'}${result.attempts ? `, attempts=${result.attempts}` : ''})`);
        this.finish(entry, { code: null, signal: null }, ORCH_STATE.CANCELLED);
        return;
      }
      const reason = result?.reason || result?.error || 'kill not confirmed';
      this.store.appendLog(taskId, 'system', `cancel kill attempt ${attempt} failed: ${reason}`);
      if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    this._markStopUnverified(entry);
  }

  // CrewVela's UnverifiedStop: keep the run and its concurrency slot, mark it
  // BLOCKED/stop_unverified, and let a later task_cancel retry the kill or the
  // child's own exit settle it. Freeing the slot would allow a second process
  // to run beside one that may still be alive.
  _markStopUnverified(entry, reason = 'kill could not be confirmed') {
    const taskId = entry.taskId;
    if (entry.finished) return;
    clearTimeout(entry.timeoutTimer);
    clearInterval(entry.heartbeatTimer);
    // The Run is frozen, not ended, but its agent may still be alive. Revoke
    // the tool channel now so a cancel attempt cannot leave an authorised
    // endpoint behind.
    this._stopRunBridge(entry);
    try {
      this.store.appendLog(taskId, 'system',
        `stop unverified: ${reason}; run frozen, slot held for manual retry`);
      this.store.updateTask(taskId, {
        state: ORCH_STATE.BLOCKED,
        blocker: BLOCKER.STOP_UNVERIFIED,
        turn_state: TURN_STATE.BLOCKED,
        last_activity_at: this._now()
      });
      // Phase 1.4: stop_unverified is a flag on the Run, not a Run state. The
      // lease is released so a later engine start does not mistake the frozen
      // run for an active one; recovery preserves it instead of failing it.
      if (entry.runId) {
        this.store.updateRun(entry.runId, {
          stop_unverified: 1,
          stop_reason: reason,
          lease_owner: null,
          lease_expires_at: null,
          heartbeat_at: this._now()
        });
        this.store.appendRunEvent(entry.runId, {
          kind: RUN_EVENT.STOP_UNVERIFIED,
          from: RUN_STATE.RUNNING,
          to: RUN_STATE.RUNNING,
          taskState: ORCH_STATE.BLOCKED,
          detail: { reason }
        });
      }
    } catch (error) {
      try { this.store.appendLog(taskId, 'system', `stop unverified record failed: ${error.message}`); } catch { /* ignore */ }
    }
    // Q-B: the origin message must say "conclusion not delivered" immediately.
    // This run is frozen, so it will never reach onTaskFinished() on its own;
    // leaving the origin "delivered" is exactly the silent-success the audit
    // flagged. Q13 wants the failure visible where the operator looks.
    this._markOriginUnreported(taskId, '停止未确认 (stop_unverified)');
  }

  _markOriginUnreported(taskId, reason) {
    try {
      const link = this.store.getTaskThread(taskId);
      const originId = link?.origin_message_id;
      if (!originId) return;
      const origin = this.store.getMessage(originId);
      if (!origin || origin.status === 'answered') return;
      this.store.updateMessage(originId, {
        status: 'failed',
        error: `结论未送达：${reason}`
      });
      this.store.appendLog(taskId, 'system', `origin message ${originId} marked 结论未送达`);
    } catch (error) {
      try {
        this.store.appendLog(taskId, 'system', `origin unreported mark failed: ${error.message}`);
      } catch { /* ignore */ }
    }
  }

  _notifyTaskFinished(taskId) {
    try {
      this.messages?.onTaskFinished(taskId);
    } catch (error) {
      this.store.appendLog(taskId, 'system', `message routing failed: ${error.message}`);
    }
  }

  // Terminal states reached outside finish() still have to settle the wake
  // run that owns the task (the cancel() paths above).
  _notifyWakeTerminal(taskId, state) {
    try {
      this.wake?.onTaskFinished(taskId, state);
    } catch (error) {
      this.store.appendLog(taskId, 'system', `wake accounting failed: ${error.message}`);
    }
  }

  statusPayload(task) {
    const state = deriveState(task);
    let tokens = { input: 0, output: 0 };
    let filesModified = [];
    try { if (task.tokens_json) tokens = JSON.parse(task.tokens_json); } catch { /* ignore */ }
    try { if (task.files_modified_json) filesModified = JSON.parse(task.files_modified_json); } catch { /* ignore */ }
    const created = Date.parse(task.created_at);
    const updated = Date.parse(task.updated_at);
    const thread = this.store.getThreadForTask(task.id);
    const approval = this.approvals?.describeForTask(task.id) ?? null;
    const execution = this.store.getExecutionForTask?.(task.id) ?? null;
    const run = this.store.getLatestRunForTask?.(task.id) ?? null;
    return {
      task_id: task.id,
      session_id: task.session_id,
      agent: task.agent,
      // Phase 2.6: what ran and where that value came from. The Run is the
      // authoritative record once launch has happened.
      model: run?.model ?? task.model ?? execution?.model ?? null,
      model_source: run?.model_source ?? task.model_source ?? null,
      provider: run?.provider ?? execution?.provider ?? null,
      state,
      // Phase 2.3 (Q12 B): for a PENDING task, why it is waiting and where it
      // sits. Null once the task is no longer pending.
      queue: this._queueInfo(task),
      process_state: task.process_state,
      turn_state: task.turn_state,
      blocker: task.blocker,
      created_at: task.created_at,
      updated_at: task.updated_at,
      last_activity_at: task.last_activity_at,
      exit_code: task.exit_code,
      elapsed_ms: Number.isFinite(created) && Number.isFinite(updated) ? Math.max(0, updated - created) : 0,
      tokens,
      files_modified: filesModified,
      // Phase 3.2: the declared range and the explicit dependency edges that
      // make overlapping ranges legal. Empty arrays mean "not declared" (the
      // legacy unrestricted behaviour).
      write_paths: this._declaredWritePaths(task),
      depends_on: this._dependencyIdsOf(task),
      // Phase 3.3: reviewer role and the verdict that gates dependents.
      // `state` is pending_review / approved / changes_requested on the
      // reviewed task; a reviewer task exposes role + review_of.
      review: (() => {
        const info = this._reviewInfo(task);
        if (!info) return null;
        return {
          role: info.role ?? null,
          review_of: info.review_of ?? null,
          state: info.state ?? null,
          verdict: info.verdict ?? null,
          reviewer_task_id: info.reviewer_task_id ?? null,
          submitted_by: info.submitted_by ?? null,
          comment: info.comment ?? null,
          submitted_at: info.submitted_at ?? null,
          updated_at: info.updated_at ?? null
        };
      })(),
      summary: task.summary,
      // Phase 4 (Claude M2): the stored prompt/cwd are the original task
      // inputs, unlike `summary` (the agent's final result text). Retry/rerun
      // must reuse these verbatim, so expose them untruncated.
      prompt: task.prompt ?? null,
      cwd: task.cwd ?? null,
      thread_id: thread.thread_id,
      chat_id: this.store.getChatForTask(task.id)?.chat_id ?? null,
      thread_state: thread.state,
      waiting_for_user: thread.state === 'WAITING_USER',
      exchange_count: thread.exchange_count ?? 0,
      exchange_limit: this.config.agentMessageLimit,
      message_count: thread.message_count ?? 0,
      approval_gate: {
        enabled: Boolean(this.config.agentApprovalGate)
      },
      approval,
      // Phase 1.4: the execution attempt behind this state. Task state is a
      // projection; the Run carries the workspace, lease and richer outcome
      // (for example TIMED_OUT while the task only has FAILED).
      run: run ? {
        run_id: run.run_id,
        state: run.state,
        attempt: run.attempt,
        workspace_mode: run.workspace_mode ?? null,
        worktree_path: run.worktree_path ?? null,
        worktree_base_commit: run.worktree_base_commit ?? null,
        // Phase 3.1.x (E-2): the baseline this Run produced, if any.
        harvest_branch: run.harvest_branch ?? null,
        harvest_commit: run.harvest_commit ?? null,
        workspace_exclusive: Boolean(run.workspace_exclusive),
        model: run.model ?? null,
        model_source: run.model_source ?? null,
        provider: run.provider ?? null,
        stop_unverified: Boolean(run.stop_unverified),
        lease_expires_at: run.lease_expires_at ?? null,
        started_at: run.started_at ?? null,
        ended_at: run.ended_at ?? null,
        error: run.error ?? null
      } : null,
      execution: execution ? {
        execution_id: execution.execution_id,
        provider: execution.provider ?? null,
        model: execution.model ?? null,
        provider_request_id: execution.provider_request_id ?? null,
        token_usage: (() => {
          try { return execution.token_usage_json ? JSON.parse(execution.token_usage_json) : null; } catch { return null; }
        })(),
        cost_usd: execution.cost_usd ?? null,
        latency_ms: execution.latency_ms ?? null,
        usage_source: execution.usage_source ?? null
      } : null
    };
  }

  async waitForTask(taskId, timeoutS = 30) {
    const seconds = Math.min(40, Math.max(1, Number(timeoutS) || 30));
    const deadline = Date.now() + seconds * 1000;
    for (;;) {
      const task = this.store.getTask(taskId);
      if (!task) throw new Error('task not found');
      const payload = this.statusPayload(task);
      if (TERMINAL.has(payload.state) || Date.now() >= deadline) return payload;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  // ---------------------------------------------------------------------------
  // P1-1 startup reconciliation (D-4)
  //
  // Called by server.js after MessageService/ChatService are wired. Every
  // non-terminal task is failed with its origin message and delivery rows, then
  // pending/queued/retry-due deliveries are replayed. A periodic sweep is a
  // backstop for deliveries whose task-finished hook was lost.
  // ---------------------------------------------------------------------------
  reconcile({ replay = true, reason = 'service restart' } = {}) {
    const summary = {
      reason,
      failed_tasks: [],
      origin_messages_failed: [],
      deliveries_failed: [],
      replayed: { legacy: 0, chat: 0 },
      agents: null,
      sweep_interval_ms: null,
      // Phase 1.4 / Q-C recovery accounting.
      interrupted_runs: [],
      frozen_runs: [],
      frozen_tasks: [],
      cancelling_tasks: []
    };

    // P1-1 also covers the REA Phase 2 tables: built-in identities, canonical
    // chat_members and inbox_cursors. It runs before delivery replay so a
    // replayed task sees a consistent inbox.
    if (this.agents) {
      try {
        summary.agents = this.agents.reconcile();
      } catch (error) {
        summary.agents = { error: error.message };
        console.error(`reconcile: agent table reconciliation failed: ${error.message}`);
      }
    }

    // Runs first: an interrupted Run is the evidence for the task failure that
    // follows. A stop_unverified Run is frozen, not interrupted.
    this._reconcileRuns(reason, summary);

    for (const task of this.store.nonTerminalTasks()) {
      if (task.blocker === BLOCKER.STOP_UNVERIFIED) {
        summary.frozen_tasks.push(task.id);
        this.store.appendLog(task.id, 'system',
          `reconcile(${reason}): stop_unverified run stays frozen; no automatic retry`);
        continue;
      }
      if (task.state === ORCH_STATE.CANCELLING || task.process_state === PROCESS_STATE.CANCELLING) {
        // Q-C: the operator already asked to cancel. Do not rewrite this to
        // FAILED; settle it only after the kill is confirmed.
        summary.cancelling_tasks.push(task.id);
        this._recoverPersistedCancellation(task, reason);
        continue;
      }
      this._markTaskFailed(task, reason, summary);
    }

    if (replay && this.messages) {
      try {
        const replayed = this.messages.replayPendingDeliveries({ reason });
        summary.replayed = replayed ?? summary.replayed;
      } catch (error) {
        console.error(`reconcile: delivery replay failed: ${error.message}`);
      }
      this._startSweep();
      summary.sweep_interval_ms = this.config.deliverySweepMs ?? 30_000;
    }

    console.log(
      `reconcile(${reason}): failed_tasks=${summary.failed_tasks.length}`
      + ` origin_messages_failed=${summary.origin_messages_failed.length}`
      + ` deliveries_failed=${summary.deliveries_failed.length}`
      + ` interrupted_runs=${summary.interrupted_runs.length}`
      + ` frozen_runs=${summary.frozen_runs.length}`
      + ` cancelling_tasks=${summary.cancelling_tasks.length}`
      + ` replayed_legacy=${summary.replayed.legacy} replayed_chat=${summary.replayed.chat}`
      + ` agents_builtins=${summary.agents?.builtins_inserted ?? 0}`
      + ` agents_members=${summary.agents?.memberships_inserted ?? 0}`
      + ` agents_cursors=${summary.agents?.cursors_inserted ?? 0}`
    );
    return summary;
  }

  // Phase 1.4 recovery. A Run is recoverable by this engine only if it holds
  // this instance's lease. Every other non-terminal Run belongs to a dead
  // process: it becomes INTERRUPTED and is never re-executed (the task is
  // failed by the caller; the idempotency key blocks a duplicate attempt).
  _reconcileRuns(reason, summary) {
    let runs;
    try {
      runs = this.store.nonTerminalRuns();
    } catch (error) {
      console.error(`reconcile: run listing failed: ${error.message}`);
      return;
    }
    for (const run of runs) {
      if (run.lease_owner === this.instanceId) continue;
      const task = this.store.getTask(run.task_id);
      const frozen = Number(run.stop_unverified) === 1
        || task?.blocker === BLOCKER.STOP_UNVERIFIED;
      const cancelling = task?.state === ORCH_STATE.CANCELLING
        || task?.process_state === PROCESS_STATE.CANCELLING;
      try {
        if (cancelling) {
          // Q-C: the operator already asked to stop this run. Leave the Run
          // non-terminal so _recoverPersistedCancellation can settle it to
          // CANCELLED (or freeze it) after verifying the kill.
          this.store.updateRun(run.run_id, { lease_owner: null, lease_expires_at: null });
          this.store.appendRunEvent(run.run_id, {
            kind: RUN_EVENT.RECOVERED,
            from: run.state,
            to: run.state,
            taskState: ORCH_STATE.CANCELLING,
            detail: { pending_cancellation: true, reason }
          });
          continue;
        }
        if (frozen) {
          this.store.updateRun(run.run_id, { lease_owner: null, lease_expires_at: null });
          this.store.appendRunEvent(run.run_id, {
            kind: RUN_EVENT.RECOVERED,
            from: run.state,
            to: run.state,
            taskState: task?.state ?? null,
            detail: { frozen: true, reason: 'stop_unverified' }
          });
          summary.frozen_runs.push(run.run_id);
          continue;
        }
        this.store.updateRun(run.run_id, {
          state: RUN_STATE.INTERRUPTED,
          lease_owner: null,
          lease_expires_at: null,
          ended_at: this._now(),
          error: `engine restart: ${reason}`
        });
        this.store.appendRunEvent(run.run_id, {
          kind: RUN_EVENT.RECOVERED,
          from: run.state,
          to: RUN_STATE.INTERRUPTED,
          taskState: task?.state ?? null,
          detail: { reason }
        });
        summary.interrupted_runs.push(run.run_id);
        // B-2: do not delete the worktree while the task is still non-terminal.
        // The task loop below (_markTaskFailed) first verifies whether the PID
        // identity was persisted and awaits the kill; only a confirmed kill
        // may remove the worktree. Terminal/orphan tasks are cleaned here.
        const settledByTaskLoop = Boolean(task && !TERMINAL.has(task.state));
        if (run.worktree_path && !settledByTaskLoop) this._recoverOrphanWorktree(run, reason);
      } catch (error) {
        console.error(`reconcile: run ${run.run_id} recovery failed: ${error.message}`);
      }
    }
  }

  // Phase 3.1.x (E-1): restart recovery must never delete a worktree that may
  // hold unrecovered changes. E-1 reproduces the old behaviour: a run with a
  // worktree was removed unconditionally after a restart, losing the agent's
  // work with only a "cleaned" log line.
  //
  // New rule:
  //   - harvestable (worktree_base_commit known): harvest first, exactly like
  //     finish() does, and commit the result to harvest/<taskId>; only a
  //     successful/empty harvest may clean.
  //   - not harvestable: KEEP the worktree, set blocker=workspace_merge, write
  //     a workspace_merge run event and log “未回收，需人工合并”.
  _recoverOrphanWorktree(run, reason) {
    const worktreePath = run?.worktree_path;
    const taskId = run?.task_id;
    if (!worktreePath) return { ok: true, action: 'none' };

    if (!existsSync(worktreePath)) {
      const result = this._removeWorktreePath(worktreePath) || { ok: true };
      try {
        this.store.appendLog(taskId, 'system', result.ok
          ? `worktree already missing after ${reason}; metadata pruned`
          : `worktree metadata cleanup failed: ${result.error}`);
      } catch { /* ignore */ }
      return { ok: true, action: 'missing' };
    }

    if (!run.worktree_base_commit) {
      return this._retainWorktree(run, reason,
        'worktree base commit unknown; refusing to delete a worktree that may hold changes');
    }

    const harvested = this._harvestRunWorktree({ taskId, run, worktreePath, purpose: 'recovery' });
    if (harvested.ok) {
      const result = this._removeWorktreePath(worktreePath) || { ok: true };
      try {
        this.store.appendLog(taskId, 'system', result.ok
          ? `worktree cleaned after ${reason} (${result.method ?? 'removed'}; harvested)`
          : `worktree cleanup failed after harvest: ${result.error}`);
      } catch { /* ignore */ }
      return { ok: true, action: harvested.empty ? 'cleaned-empty' : 'harvested', harvest: harvested };
    }
    // _harvestRunWorktree already logged the failure and wrote the run event.
    return this._retainWorktree(run, reason,
      `harvest failed: ${harvested.error ?? 'unknown error'}`, { emitEvent: false });
  }

  // E-1: visible retention. The worktree stays on disk and the task carries
  // blocker=workspace_merge so the failure can never be mistaken for a clean
  // recovery.
  _retainWorktree(run, reason, detail, { emitEvent = true } = {}) {
    const taskId = run?.task_id;
    try {
      if (taskId) {
        this.store.updateTask(taskId, { blocker: BLOCKER.WORKSPACE_MERGE });
        this.store.appendLog(taskId, 'system',
          `worktree NOT recovered after ${reason}: ${detail}; `
          + `未回收，需人工合并 (kept at ${run.worktree_path})`);
      }
    } catch { /* ignore */ }
    try {
      if (emitEvent && run?.run_id) {
        this.store.appendRunEvent(run.run_id, {
          kind: RUN_EVENT.WORKSPACE_MERGE,
          detail: {
            ok: false, retained: true, reason, error: detail,
            worktree_path: run.worktree_path ?? null, purpose: 'recovery'
          }
        });
      }
    } catch { /* ignore */ }
    return { ok: false, action: 'retained', error: detail };
  }

  // Q-C: a CANCELLING task was persisted before the restart. Keep that state
  // until the kill is confirmed, then settle CANCELLED; if confirmation fails,
  // freeze it exactly like an in-process unverified stop.
  _recoverPersistedCancellation(task, reason) {
    const settle = async () => {
      // E1: after a restart there is no child handle, so isAlive() is not
      // available. Verify the PID still carries one of the images persisted at
      // launch; if the Run has no identity, refuse to kill a possibly reused
      // PID and freeze (stop_unverified) instead. Never blind-kill.
      const run = this.store.getLatestRunForTask(task.id);
      const expectedImages = this._persistedProcessImages(task.id);
      let result;
      if (!task.pid) {
        result = { ok: true, method: 'no-pid' };
      } else if (expectedImages.length === 0) {
        result = {
          ok: false,
          reason: 'no persisted process identity; refusing to kill a possibly reused PID'
        };
      } else {
        try {
          result = await terminateTree(task.pid, { expectedImages });
        } catch (error) {
          result = { ok: false, reason: error.message };
        }
      }
      if (result?.ok) {
        this.store.updateTask(task.id, {
          state: ORCH_STATE.CANCELLED,
          process_state: PROCESS_STATE.CANCELLED,
          turn_state: TURN_STATE.NONE,
          blocker: null,
          last_activity_at: this._now()
        });
        this.store.appendLog(task.id, 'system',
          `reconcile(${reason}): persisted cancellation settled (${result.method ?? 'kill'})`);
        if (run && !isRunTerminal(run.state)) {
          this.store.updateRun(run.run_id, {
            state: RUN_STATE.CANCELLED,
            ended_at: this._now(),
            lease_owner: null,
            lease_expires_at: null,
            stop_unverified: 0,
            stop_reason: null,
            error: `cancelled before ${reason}`
          });
          this.store.appendRunEvent(run.run_id, {
            kind: RUN_EVENT.RECOVERED,
            from: run.state,
            to: RUN_STATE.CANCELLED,
            taskState: ORCH_STATE.CANCELLED,
            detail: { reason, method: result.method ?? null }
          });
        }
        // E-1: a cancelled run may still hold recovered work. Harvest it (or
        // keep the worktree with blocker=workspace_merge) instead of deleting.
        if (run?.worktree_path) this._recoverOrphanWorktree(run, reason);
        this._notifyTaskFinished(task.id);
        this._notifyWakeTerminal(task.id, ORCH_STATE.CANCELLED);
      } else {
        this.store.updateTask(task.id, {
          state: ORCH_STATE.BLOCKED,
          blocker: BLOCKER.STOP_UNVERIFIED,
          turn_state: TURN_STATE.BLOCKED,
          last_activity_at: this._now()
        });
        this.store.appendLog(task.id, 'system',
          `reconcile(${reason}): persisted cancellation unconfirmed (${result?.reason ?? 'unknown'}); frozen stop_unverified`);
        if (run) {
          this.store.updateRun(run.run_id, {
            stop_unverified: 1,
            stop_reason: result?.reason ?? 'persisted cancellation could not be confirmed',
            lease_owner: null,
            lease_expires_at: null
          });
          this.store.appendRunEvent(run.run_id, {
            kind: RUN_EVENT.STOP_UNVERIFIED,
            from: run.state,
            to: run.state,
            taskState: ORCH_STATE.BLOCKED,
            detail: { reason: result?.reason ?? 'unconfirmed' }
          });
        }
        this._markOriginUnreported(task.id, '停止未确认 (stop_unverified)');
      }
      this.pump();
    };
    this._recovery = this._recovery
      .then(settle)
      .catch((error) => {
        try {
          this.store.appendLog(task.id, 'system',
            `reconcile cancellation settlement failed: ${error.message}`);
        } catch { /* ignore */ }
      });
  }

  // Await the asynchronous part of reconcile() in tests/tools.
  recoverySettled() {
    return this._recovery;
  }

  _markTaskFailed(task, reason, summary) {
    // E1/B-2: the engine restart path has no child handle, so the persisted
    // PID identity is the only safe kill gate. Decide the task's terminal
    // projection from it before touching the task row:
    //   - no pid            -> nothing can be running, FAILED is safe
    //   - pid, no identity  -> the PID may have been reused; freeze rather
    //                          than blind-kill (same as the Q-C path)
    //   - pid + identity    -> await the kill; only a confirmed kill FAILs
    if (!task.pid) {
      this._finalizeFailedTask(task, reason, summary, { cleanWorktree: true });
      return;
    }
    const expectedImages = this._persistedProcessImages(task.id);
    if (expectedImages.length === 0) {
      this._freezeStopUnverifiedTask(task, reason, summary,
        'no persisted process identity; refusing to kill a possibly reused PID');
      return;
    }
    // Keep reap/reconcile() synchronous while still awaiting the kill: the
    // settle is chained on the recovery promise that recoverySettled() returns.
    // terminateTree never rejects, so its {ok:false} reason must be read and
    // surfaced here instead of being swallowed by a .catch().
    this._recovery = this._recovery
      .then(() => this._settleFailedTaskKill(task, reason, summary, expectedImages))
      .catch((error) => {
        try {
          this.store.appendLog(task.id, 'system',
            `reconcile(${reason}): kill settle failed: ${error.message}; freezing stop_unverified`);
        } catch { /* ignore */ }
        this._freezeStopUnverifiedTask(task, reason, summary, error.message);
      });
  }

  async _settleFailedTaskKill(task, reason, summary, expectedImages) {
    let result;
    try {
      result = await terminateTree(task.pid, { expectedImages });
    } catch (error) {
      result = { ok: false, reason: error.message };
    }
    try {
      this.store.appendLog(task.id, 'system', result?.ok
        ? `recovery: kill confirmed (${result.method ?? 'kill'}`
          + `${result.attempts ? `, attempts=${result.attempts}` : ''}); finalizing FAILED`
        : `recovery: kill not confirmed: ${result?.reason ?? 'unknown'}; `
          + 'freezing stop_unverified (worktree kept)');
    } catch { /* ignore */ }
    if (!result?.ok) {
      this._freezeStopUnverifiedTask(task, reason, summary,
        result?.reason ?? 'kill not confirmed');
      return;
    }
    this._finalizeFailedTask(task, reason, summary, { cleanWorktree: true });
  }

  // B-2: a failed task whose process could not be proven gone is frozen, not
  // marked FAILED. Mirrors _markStopUnverified()/the Q-C recovery path so the
  // UI sees "stop not verified" and the worktree is kept for a later retry.
  _freezeStopUnverifiedTask(task, reason, summary, detail) {
    try {
      this.store.updateTask(task.id, {
        state: ORCH_STATE.BLOCKED,
        blocker: BLOCKER.STOP_UNVERIFIED,
        turn_state: TURN_STATE.BLOCKED,
        last_activity_at: this._now()
      });
      this.store.appendLog(task.id, 'system',
        `reconcile(${reason}): ${detail}; frozen stop_unverified (worktree kept)`);
      const run = this.store.getLatestRunForTask(task.id);
      if (run) {
        this.store.updateRun(run.run_id, {
          stop_unverified: 1,
          stop_reason: detail,
          lease_owner: null,
          lease_expires_at: null
        });
        this.store.appendRunEvent(run.run_id, {
          kind: RUN_EVENT.STOP_UNVERIFIED,
          from: run.state,
          to: run.state,
          taskState: ORCH_STATE.BLOCKED,
          detail: { reason: detail, source: 'recovery' }
        });
      }
    } catch (error) {
      console.error(`reconcile: freeze for ${task.id} failed: ${error.message}`);
    }
    // Q-B: the origin message must say the conclusion was not delivered even
    // though the task is frozen rather than FAILED.
    this._markOriginUnreported(task.id, '停止未确认 (stop_unverified)');
    if (summary) summary.frozen_tasks.push(task.id);
  }

  _finalizeFailedTask(task, reason, summary, { cleanWorktree = true } = {}) {
    // The Run that owned this task died with the engine. Find it first: E-1
    // requires the worktree to be harvested (or visibly retained) BEFORE the
    // task is projected FAILED and before anything is deleted.
    let run = null;
    try { run = this.store.getLatestRunForTask(task.id); } catch { /* ignore */ }

    // E-1: recovery harvest runs first. A successful harvest cleans the
    // worktree; a failure retains it and sets blocker=workspace_merge (already
    // recorded by _recoverOrphanWorktree/_harvestRunWorktree).
    let worktreeOutcome = null;
    if (cleanWorktree && run?.worktree_path) {
      worktreeOutcome = this._recoverOrphanWorktree(run, reason);
    }
    const blocker = worktreeOutcome && !worktreeOutcome.ok
      ? BLOCKER.WORKSPACE_MERGE
      : 'tooling';

    this.store.updateTask(task.id, {
      state: ORCH_STATE.FAILED,
      process_state: PROCESS_STATE.EXITED_FAILURE,
      turn_state: TURN_STATE.FAILED,
      blocker,
      exit_code: null
    });

    // Record the dead Run as INTERRUPTED; this is the audit evidence for the
    // task failure. Harvest fields were already written by the recovery step.
    try {
      if (run && !isRunTerminal(run.state)) {
        this.store.updateRun(run.run_id, {
          state: RUN_STATE.INTERRUPTED,
          lease_owner: null,
          lease_expires_at: null,
          ended_at: this._now(),
          error: `engine restart: ${reason}`
        });
        this.store.appendRunEvent(run.run_id, {
          kind: RUN_EVENT.RECOVERED,
          from: run.state,
          to: RUN_STATE.INTERRUPTED,
          taskState: ORCH_STATE.FAILED,
          detail: { reason, worktree: worktreeOutcome?.action ?? 'none' }
        });
      } else if (run) {
        // _reconcileRuns() already settled this Run (it normally reaches a
        // non-terminal Run first and leaves it INTERRUPTED). The task FAILED
        // projection still has to be in run_events, otherwise this task state
        // change is not traceable to the Run that explains it.
        this.store.appendRunEvent(run.run_id, {
          kind: RUN_EVENT.TASK_STATE,
          from: run.state,
          to: run.state,
          taskState: ORCH_STATE.FAILED,
          detail: { reason, projection: 'task_failed', worktree: worktreeOutcome?.action ?? 'none' }
        });
      }
    } catch (error) {
      console.error(`reconcile: run finalize for ${task.id} failed: ${error.message}`);
    }
    this.store.appendLog(task.id, 'system', `reconciled after ${reason}; marked FAILED`);
    // 3.4 fold-in E-2: restart recovery projects a reviewer FAILED without
    // reaching finish(); its target must learn that no verdict is coming.
    this._noteReviewerWithoutVerdict(task, `recovered after ${reason}`);

    // The originating message cannot be considered delivered: the task died
    // with the engine. Record the failure and the attempt so the chat history
    // explains why the agent went silent.
    const link = this.store.getTaskThread(task.id);
    if (link?.origin_message_id) {
      const origin = this.store.getMessage(link.origin_message_id);
      if (origin && origin.status !== 'answered') {
        this.store.updateMessage(origin.id, {
          status: 'failed',
          error: `task ${task.id} did not finish: ${reason}`
        });
        if (summary) summary.origin_messages_failed.push(origin.id);
      }
    }
    for (const delivery of this.store.deliveriesForTask(task.id)) {
      if (delivery.status === 'visible') continue;
      this.store.updateDelivery(delivery.message_id, delivery.agent, {
        status: 'failed',
        error_kind: 'task_failed',
        error: `task ${task.id} did not finish: ${reason}`,
        next_attempt_at: null
      });
      if (summary) summary.deliveries_failed.push(`${delivery.message_id}:${delivery.agent}`);
    }
    if (summary) summary.failed_tasks.push(task.id);
  }

  _startSweep() {
    if (this.sweepTimer) return;
    const interval = Math.max(5_000, Number(this.config.deliverySweepMs) || 30_000);
    this.sweepTimer = setInterval(() => {
      // Q12 B: queue timeouts are swept on the same cadence as delivery
      // recovery. Each side is independent so one failure cannot stop the
      // other.
      try {
        this.sweepQueueTimeouts();
      } catch (error) {
        console.error(`queue timeout sweep failed: ${error.message}`);
      }
      try {
        this.messages?.sweepDeliveries?.();
      } catch (error) {
        console.error(`delivery sweep failed: ${error.message}`);
      }
    }, interval);
    this.sweepTimer.unref?.();
  }

  _stopSweep() {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  _version(bin) {
    try {
      const result = crossSpawn.sync(bin, ['--version'], {
        encoding: 'utf8', timeout: 10000, windowsHide: true
      });
      return result.status === 0 ? String(result.stdout).trim() : null;
    } catch {
      return null;
    }
  }

  // Phase 2.6 / E-2 (cross-review): one outward key spelling for the model
  // provenance. The pure resolver calls the field `source` internally, but every
  // payload a client reads (task_status, run, agent_info) must say
  // `model_source`, otherwise a GUI that follows the docs reads `undefined`.
  _agentModelFields(agent) {
    const resolved = resolveAgentModel(this.config, agent);
    return {
      model: resolved.model,
      model_source: resolved.source,
      provider: resolved.provider
    };
  }

  agentInfo() {
    if (this.versionCache && Date.now() - this.versionCache.at < 60000) return this.versionCache.data;

    const claudeVersion = this._version(this.config.claudeBin);
    const dshVersion = this._version(this.config.dshBin);
    const agyResolved = resolveAgyCommand();
    const agyVersion = agyResolved.found ? this._version(agyResolved.command) : this._version(this.config.agyBin || 'agy');
    const claudeEnv = this.config.claudeEnv || {};
    const claudeGateway = claudeEnv.ANTHROPIC_BASE_URL
      ? { base_url: claudeEnv.ANTHROPIC_BASE_URL, model: claudeEnv.ANTHROPIC_MODEL || null }
      : null;
    let claudeLoggedIn = null;
    try {
      const result = crossSpawn.sync(this.config.claudeBin, ['auth', 'status'], {
        encoding: 'utf8', timeout: 10000, windowsHide: true
      });
      claudeLoggedIn = JSON.parse(result.stdout || '{}')?.loggedIn ?? null;
    } catch {
      claudeLoggedIn = null;
    }

    const data = {
      message_protocol: {
        enabled: true,
        exchange_limit: this.config.agentMessageLimit,
        summary_max_tokens: this.config.agentSummaryMaxTokens,
        auto_deliver: this.config.agentAutoDeliver
      },
      chat_protocol: {
        senders: ['user', ...BUILTIN_PARTICIPANTS],
        agent_statuses: ['idle', 'pending', 'working', 'waiting', 'blocked', 'completed', 'failed', 'cancelled'],
        exchange_limit_per_subtask_thread: this.config.agentMessageLimit,
        peer_mode: this.config.peerMode !== false,
        needs_muse: 'derived: a user message exists with no Muse message at or after it'
      },
      approval_gate: this.approvals?.info() ?? {
        enabled: Boolean(this.config.agentApprovalGate),
        categories: ['merge', 'delete', 'dependencies'],
        options: ['once', 'session', 'deny'],
        timeout_ms: this.config.approvalTimeoutMs
      },
      agents: [
        {
          name: 'claude',
          version: claudeVersion ? (claudeVersion.match(/\d+\.\d+\.\d+/) || [claudeVersion])[0] : null,
          available: Boolean(claudeVersion),
          capabilities: ['print_stream_json', 'resume', 'multi_turn', 'bypass_permissions'],
          resume_supported: true,
          logged_in: claudeLoggedIn,
          // Phase 2.6: the engine's per-agent model, not the CLI's global one.
          // E-2: `model_source`, matching task_status/run, not the internal `source`.
          ...this._agentModelFields('claude'),
          gateway: claudeGateway,
          notes: claudeGateway
            ? 'Uses ~/.claude/settings.json env (custom gateway); Anthropic login is not required.'
            : (claudeLoggedIn === false ? 'CLI is not logged in; run `claude auth login` once.' : null)
        },
        {
          name: 'dsh',
          version: dshVersion,
          available: Boolean(dshVersion),
          capabilities: ['headless_oneshot'],
          resume_supported: false,
          ...this._agentModelFields('dsh'),
          notes: 'Headless one-shot only; multi-turn is server-side history stitching.'
        },
        {
          name: 'agy',
          version: agyVersion ? (agyVersion.match(/\d+\.\d+\.\d+/) || [agyVersion])[0] : null,
          available: Boolean(agyVersion),
          capabilities: ['print_json', 'resume', 'multi_turn', 'bypass_permissions'],
          resume_supported: true,
          ...this._agentModelFields('agy'),
          notes: agyVersion
            ? 'Antigravity CLI (google-antigravity) peer member with native --resume and worktree isolation.'
            : 'agy CLI not found; install Antigravity CLI or set WORKBENCH_AGY_ENTRY.'
        }
      ]
    };
    this.versionCache = { at: Date.now(), data };
    return data;
  }

  // P1-1: reconcile before clearing. Running and queued tasks cannot survive
// this process, so they are failed (with their origin messages/deliveries)
// rather than left for the next start to guess about. No replay happens during
// shutdown; the next start's reconcile() replays whatever is still pending.
  shutdown({ reason = 'service shutdown' } = {}) {
    this._stopSweep();
    const summary = {
      reason, failed_tasks: [], origin_messages_failed: [], deliveries_failed: [],
      replayed: { legacy: 0, chat: 0 }, frozen_tasks: [], cancelling_tasks: []
    };
    const inflight = [
      ...this.running.values(),
      ...[...new Set(this.queue)].map((taskId) => ({ taskId, cancel: null, timeoutTimer: null, heartbeatTimer: null, runId: null }))
    ];
    for (const entry of inflight) {
      entry.cancelled = true;
      // Prevent a late child-exit callback from overwriting the state we are
      // about to write.
      entry.finished = true;
      clearTimeout(entry.timeoutTimer);
      clearInterval(entry.heartbeatTimer);
      this._stopRunBridge(entry);
      try { entry.cancel?.(); } catch { /* ignore */ }
      const task = this.store.getTask(entry.taskId);
      if (task?.blocker === BLOCKER.STOP_UNVERIFIED) {
        // A frozen run is not a normal shutdown casualty: keep it frozen so the
        // next start can retry the kill instead of auto-retrying the task.
        summary.frozen_tasks.push(task.id);
        this.store.appendLog(task.id, 'system',
          `shutdown(${reason}): stop_unverified run left frozen`);
        cleanupTaskMcpConfig(this.config, entry.taskId);
        continue;
      }
      if (task && (task.state === ORCH_STATE.CANCELLING || task.process_state === PROCESS_STATE.CANCELLING)) {
        // Q-C: a cancellation already in flight must survive the restart.
        summary.cancelling_tasks.push(task.id);
        this.store.appendLog(task.id, 'system',
          `shutdown(${reason}): cancellation still pending; CANCELLING preserved for recovery`);
        cleanupTaskMcpConfig(this.config, entry.taskId);
        continue;
      }
      if (task && !TERMINAL.has(task.state)) {
        this._markTaskFailed(task, reason, summary);
      }
      cleanupTaskMcpConfig(this.config, entry.taskId);
    }
    this.running.clear();
    this.queue = [];
    // Any bridge that never had a running entry (or whose stop was skipped
    // above) is closed here; the process is going away, so a listener must not
    // survive it.
    try { void this.runBridge?.stopAll(); } catch { /* best effort */ }
    console.log(
      `shutdown reconcile(${reason}): failed_tasks=${summary.failed_tasks.length}`
      + ` origin_messages_failed=${summary.origin_messages_failed.length}`
      + ` deliveries_failed=${summary.deliveries_failed.length}`
      + ` frozen_tasks=${summary.frozen_tasks.length}`
      + ` cancelling_tasks=${summary.cancelling_tasks.length}`
    );
    return summary;
  }
}