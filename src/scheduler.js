import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import crossSpawn from 'cross-spawn';
import { BLOCKER, ORCH_STATE, PROCESS_STATE, TURN_STATE, deriveState } from './state.js';
import { RUN_EVENT, RUN_STATE, isRunTerminal } from './runs.js';
import {
  createTaskWorktree, detectRepoRoot, isUnderWorktreeRoot, removeTaskWorktree
} from './worktree.js';
import { claudeExecutor } from './executors/claude.js';
import { dshExecutor } from './executors/dsh.js';
import { killTree, terminateTree } from './executors/process.js';
import { issueAgentToken } from './auth.js';
import { cleanupTaskMcpConfig } from './mcp-config.js';

const TERMINAL = new Set([ORCH_STATE.COMPLETED, ORCH_STATE.FAILED, ORCH_STATE.CANCELLED]);

// Compare paths the way the filesystem does on this platform. A requested cwd
// equal to the configured default is not "explicit"; it means "use the default
// workspace", which Phase 1.6 turns into a per-task worktree.
function pathKey(value) {
  if (!value) return null;
  try {
    const real = realpathSync.native(String(value));
    return process.platform === 'win32' ? real.toLowerCase() : real;
  } catch {
    const abs = resolve(String(value));
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  }
}

const EXECUTORS = { claude: claudeExecutor, dsh: dshExecutor };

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
    // reconcile() is called explicitly by server.js after MessageService is
    // wired (P1-1). Running it in the constructor would mark tasks failed
    // before the message layer exists, so pending deliveries could not replay.
  }

  _now() {
    return new Date().toISOString();
  }

  createTask({ agent, prompt, cwd, sessionId, model, timeoutMs, threadId, originMessageId, chatId }) {
    const executor = this.executors[agent];
    if (!executor) throw new Error(`unknown agent: ${agent}`);
    if (typeof prompt !== 'string' || prompt.length === 0) throw new Error('prompt must be a non-empty string');

    const id = randomUUID();
    const now = this._now();

    // Validate the session before touching the filesystem: a bad session id
    // must not leave an allocated worktree behind.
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
    this.store.ensureSession(sessionIdFinal, agent);

    // Phase 1.6: choose the workspace before writing the task row, because cwd
    // is part of the row. Default callers (no cwd, or the configured default
    // workspace) get a per-task worktree; an explicit non-default cwd is
    // honoured. Worktree failure falls back to the shared workspace.
    const workspace = this._allocateWorkspace({ taskId: id, requestedCwd: cwd });
    const dir = workspace.cwd;
    try {
      if (!statSync(dir).isDirectory()) throw new Error('not a directory');
    } catch {
      if (workspace.mode === 'worktree') this._removeWorktreePath(workspace.worktreePath);
      throw new Error(`cwd does not exist or is not a directory: ${dir}`);
    }

    const timeout = Math.max(1000, Number(timeoutMs) || this.config.taskTimeoutMs);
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
      model: model || null
    };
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
        model: model || this._defaultModelFor(agent),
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
        attempt: 1,
        state: RUN_STATE.QUEUED,
        session_id: sessionIdFinal,
        cwd: dir,
        workspace_mode: workspace.mode,
        worktree_path: workspace.worktreePath ?? null,
        worktree_base_ref: workspace.baseRef ?? null,
        idempotency_key: `task:${id}:attempt:1`,
        created_at: now,
        updated_at: now
      });
      this.store.appendRunEvent(run.run_id, {
        kind: RUN_EVENT.CREATED,
        to: RUN_STATE.QUEUED,
        taskState: ORCH_STATE.PENDING,
        detail: { workspace_mode: workspace.mode, cwd: dir }
      });
    } catch (error) {
      if (workspace.mode === 'worktree') this._removeWorktreePath(workspace.worktreePath);
      throw error;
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
      + `cwd=${dir} thread=${threadId || id}${chatId ? ` chat=${chatId}` : ''}`);
    if (workspace.error) {
      this.store.appendLog(id, 'system',
        `worktree unavailable (${workspace.error}); using shared workspace ${dir}`);
    }
    this.queue.push(id);
    this.pump();
    return {
      task_id: id,
      session_id: sessionIdFinal,
      status: ORCH_STATE.PENDING,
      run_id: run?.run_id ?? null,
      workspace: workspace.mode,
      cwd: dir
    };
  }

  // Phase 1.6 (Q4=C, first step). `cwd` is explicit only when it differs from
  // the configured default workspace; internal callers pass the default, so
  // chat/wake/tool tasks all receive an isolated worktree.
  _allocateWorkspace({ taskId, requestedCwd }) {
    const fallback = requestedCwd || this.config.executorWorkspace || this.config.root;
    if (this.config.taskWorktrees === false) {
      return { cwd: fallback, mode: requestedCwd ? 'explicit' : 'shared' };
    }
    const defaults = new Set(
      [this.config.executorWorkspace, this.config.root].filter(Boolean).map((p) => pathKey(p))
    );
    if (requestedCwd && !defaults.has(pathKey(requestedCwd))) {
      return { cwd: requestedCwd, mode: 'explicit' };
    }
    const base = this.config.worktreeBase || this.config.root;
    const repoRoot = detectRepoRoot(base);
    if (!repoRoot) {
      return { cwd: fallback, mode: 'shared', error: `not a git repository: ${base}` };
    }
    const worktreeRoot = this.config.worktreeRoot || join(this.config.dataDir, 'worktrees');
    const created = createTaskWorktree({
      repoRoot,
      worktreeRoot,
      taskId,
      baseRef: this.config.worktreeBaseRef || 'HEAD'
    });
    if (!created.ok) return { cwd: fallback, mode: 'shared', error: created.error };
    return {
      cwd: created.path,
      mode: 'worktree',
      worktreePath: created.path,
      baseRef: created.base_ref,
      repoRoot
    };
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

  // Provider/model known at task creation. Claude's env tells us the gateway
  // and model; dsh's actual model comes from its usage ledger on completion, so
  // only the provider and an env override are recorded here.
  _providerFor(agent) {
    if (agent === 'claude') {
      return this.config.claudeEnv?.ANTHROPIC_BASE_URL ? 'gateway' : 'anthropic';
    }
    if (agent === 'dsh') return this.config.dshProvider || 'deepseek';
    return null;
  }

  _defaultModelFor(agent) {
    if (agent === 'claude') return this.config.claudeEnv?.ANTHROPIC_MODEL || null;
    if (agent === 'dsh') return this.config.dshModel || null;
    return null;
  }

  _limits() {
    let dsh = 0;
    for (const entry of this.running.values()) if (entry.agent === 'dsh') dsh += 1;
    return { total: this.running.size, dsh };
  }

  pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      let index = 0;
      while (index < this.queue.length) {
        const limits = this._limits();
        if (limits.total >= this.config.maxParallel) break;
        const taskId = this.queue[index];
        const task = this.store.getTask(taskId);
        if (!task || task.state !== ORCH_STATE.PENDING) {
          this.queue.splice(index, 1);
          continue;
        }
        if (task.agent === 'dsh' && limits.dsh >= this.config.dshParallel) {
          index += 1;
          continue;
        }
        this.queue.splice(index, 1);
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
    try {
      this._launch(task, entry);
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
        entry.sessionId = sessionId;
        this.store.updateTask(task.id, { session_id: sessionId });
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
        auth_token_kind: tokenKind
      }, ctx);
      entry.cancel = started.cancel;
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
    } catch (error) {
      this.store.appendLog(task.id, 'system', `failed to start: ${error.message}`);
      this.finish(entry, { code: null, signal: null, error });
      return;
    }

    entry.timeoutTimer = setTimeout(() => {
      if (entry.finished) return;
      this.store.appendLog(task.id, 'system', `timeout after ${task.timeout_ms} ms`);
      entry.cancelled = true;
      // The task has no TIMED_OUT state; the Run does. This is the clearest
      // case of "Run outcome is richer than the task projection".
      entry.timedOut = true;
      try { entry.cancel?.(); } catch { /* ignore */ }
      this.finish(entry, { code: null, signal: null }, ORCH_STATE.FAILED, 'tooling');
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

  _finishRun(entry, state, { exitCode = null, summary = null, error = null } = {}) {
    if (!entry.runId) return;
    try {
      const current = this.store.getRun(entry.runId);
      this.store.updateRun(entry.runId, {
        state,
        exit_code: exitCode,
        result_json: summary ? JSON.stringify({ summary }) : null,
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
        }
      } catch { /* ignore */ }
    }
  }

  finish(entry, info, forcedState = null, forcedBlocker = null) {
    if (entry.finished) return;
    entry.finished = true;
    clearTimeout(entry.timeoutTimer);
    clearInterval(entry.heartbeatTimer);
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
      error: runState === RUN_STATE.SUCCEEDED || runState === RUN_STATE.CANCELLED
        ? null
        : (info?.error?.message || (entry.result?.isError ? 'result is_error' : (blocker ?? 'failed')))
    });
    // The process is confirmed gone on every path that reaches finish(), so
    // the per-task worktree can be removed. stop_unverified never gets here.
    this._cleanupWorktree(entry);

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
    const model = metrics?.model ?? task.model ?? this._defaultModelFor(task.agent);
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
      this.store.updateTask(taskId, {
        state: ORCH_STATE.CANCELLED,
        process_state: PROCESS_STATE.CANCELLED,
        turn_state: TURN_STATE.NONE,
        blocker: null
      });
      this.store.appendLog(taskId, 'system', 'cancelled while queued');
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
  _markStopUnverified(entry) {
    const taskId = entry.taskId;
    if (entry.finished) return;
    clearTimeout(entry.timeoutTimer);
    clearInterval(entry.heartbeatTimer);
    try {
      this.store.appendLog(taskId, 'system',
        'stop unverified: kill could not be confirmed; run frozen, slot held for manual retry');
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
          stop_reason: 'kill could not be confirmed',
          lease_owner: null,
          lease_expires_at: null,
          heartbeat_at: this._now()
        });
        this.store.appendRunEvent(entry.runId, {
          kind: RUN_EVENT.STOP_UNVERIFIED,
          from: RUN_STATE.RUNNING,
          to: RUN_STATE.RUNNING,
          taskState: ORCH_STATE.BLOCKED,
          detail: { reason: 'kill could not be confirmed' }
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
      state,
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
        if (run.worktree_path) this._cleanupOrphanWorktree(run, reason);
      } catch (error) {
        console.error(`reconcile: run ${run.run_id} recovery failed: ${error.message}`);
      }
    }
  }

  _cleanupOrphanWorktree(run, reason) {
    const result = this._removeWorktreePath(run.worktree_path) || { ok: true };
    try {
      this.store.appendLog(run.task_id, 'system', result.ok
        ? `worktree cleaned after ${reason} (${result.method ?? 'removed'})`
        : `worktree cleanup failed: ${result.error}`);
    } catch { /* ignore */ }
  }

  // Q-C: a CANCELLING task was persisted before the restart. Keep that state
  // until the kill is confirmed, then settle CANCELLED; if confirmation fails,
  // freeze it exactly like an in-process unverified stop.
  _recoverPersistedCancellation(task, reason) {
    const settle = async () => {
      let result;
      try {
        result = await terminateTree(task.pid);
      } catch (error) {
        result = { ok: false, reason: error.message };
      }
      const run = this.store.getLatestRunForTask(task.id);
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
        if (run?.worktree_path) this._cleanupOrphanWorktree(run, reason);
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
            stop_reason: 'persisted cancellation could not be confirmed',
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
    if (task.pid) {
      try {
        process.kill(task.pid, 0);
        killTree(task.pid);
      } catch { /* already gone */ }
    }
    this.store.updateTask(task.id, {
      state: ORCH_STATE.FAILED,
      process_state: PROCESS_STATE.EXITED_FAILURE,
      turn_state: TURN_STATE.FAILED,
      blocker: 'tooling',
      exit_code: null
    });
    // The Run that owned this task died with the engine. Record it as
    // INTERRUPTED; this is the audit evidence for the task failure below.
    try {
      const run = this.store.getLatestRunForTask(task.id);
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
          detail: { reason }
        });
        if (run.worktree_path) this._cleanupOrphanWorktree(run, reason);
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
          detail: { reason, projection: 'task_failed' }
        });
      }
    } catch (error) {
      console.error(`reconcile: run finalize for ${task.id} failed: ${error.message}`);
    }
    this.store.appendLog(task.id, 'system', `reconciled after ${reason}; marked FAILED`);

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

  agentInfo() {
    if (this.versionCache && Date.now() - this.versionCache.at < 60000) return this.versionCache.data;

    const claudeVersion = this._version(this.config.claudeBin);
    const dshVersion = this._version(this.config.dshBin);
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
        senders: ['user', 'muse', 'claude', 'dsh'],
        agent_statuses: ['idle', 'pending', 'working', 'waiting', 'blocked', 'completed', 'failed', 'cancelled'],
        exchange_limit_per_subtask_thread: this.config.agentMessageLimit,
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
          notes: 'Headless one-shot only; multi-turn is server-side history stitching.'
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