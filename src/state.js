export const PROCESS_STATE = Object.freeze({
  CREATED: 'created',
  STARTING: 'starting',
  RUNNING: 'running',
  EXITING: 'exiting',
  EXITED_SUCCESS: 'exited_success',
  EXITED_FAILURE: 'exited_failure',
  // Q-C: cancellation is persisted while the kill is being confirmed.
  CANCELLING: 'cancelling',
  CANCELLED: 'cancelled'
});

export const TURN_STATE = Object.freeze({
  NONE: 'none',
  STARTING: 'starting',
  WORKING: 'working',
  IDLE: 'idle',
  BLOCKED: 'blocked',
  FAILED: 'failed'
});

export const BLOCKER = Object.freeze({
  AUTH: 'auth',
  ONBOARDING: 'onboarding',
  PERMISSION: 'permission',
  CONTEXT_LIMIT: 'context_limit',
  NO_ACTIVE_THREAD: 'no_active_thread',
  PREFLIGHT: 'preflight',
  TOOLING: 'tooling',
  // R2: the process exited 0 but the executor never produced an explicit
  // result event (or produced an empty summary).
  NO_RESULT: 'no_result',
  // R4: cancellation could not be confirmed. The run is frozen with its slot
  // held so a retry cannot start a second process next to the old one.
  STOP_UNVERIFIED: 'stop_unverified',
  // Phase 1.5 decision ①: the agent's own result block said status=blocked.
  // The task still lands FAILED, but a dedicated blocker keeps it
  // distinguishable from an ordinary executor failure (blocker=null).
  AGENT_BLOCKED: 'agent_blocked',
  // Phase 2.3 (Q12 B): a task waited in the scheduler queue beyond the queue
  // timeout and never got a concurrency slot. This is not an agent failure.
  QUEUE_TIMEOUT: 'queue_timeout',
  // Phase 3.1: the agent finished successfully in its worktree, but the
  // changes could not be harvested into the main workspace (conflict or git
  // error). The task is FAILED and the worktree is kept for manual merge; no
  // change is silently overwritten.
  WORKSPACE_MERGE: 'workspace_merge',
  // Phase 3.3: a dependency the task was waiting for ended FAILED/CANCELLED.
  // The dependent is settled immediately (never waits forever) and names the
  // failed dependency in its log/summary.
  DEPENDENCY_FAILED: 'dependency_failed',
  UNKNOWN: 'unknown'
});

export const ORCH_STATE = Object.freeze({
  PENDING: 'PENDING',
  STARTING: 'STARTING',
  WORKING: 'WORKING',
  WAITING: 'WAITING',
  BLOCKED: 'BLOCKED',
  STALE: 'STALE',
  // Q-C: persisted while a running task waits for kill confirmation. It
  // survives a restart; recovery settles it to CANCELLED or freezes it as
  // BLOCKED/stop_unverified. It is intentionally NOT terminal.
  CANCELLING: 'CANCELLING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED'
});

export const TERMINAL_STATES = new Set([
  ORCH_STATE.COMPLETED,
  ORCH_STATE.FAILED,
  ORCH_STATE.CANCELLED
]);

export function isTerminal(state) {
  return TERMINAL_STATES.has(state);
}

function isStale(task, now) {
  const last = Date.parse(task.last_activity_at || task.updated_at || task.created_at || '');
  if (!Number.isFinite(last)) return false;
  return now - last > Number(task.stale_after_ms || 0);
}

export function deriveState(task, now = Date.now()) {
  if (task.state === ORCH_STATE.CANCELLED) return ORCH_STATE.CANCELLED;
  // Q-C: the persisted cancellation wins over a stale process_state until the
  // kill is confirmed (then finish() writes CANCELLED).
  if (task.state === ORCH_STATE.CANCELLING) return ORCH_STATE.CANCELLING;
  if (task.process_state === PROCESS_STATE.CANCELLING) return ORCH_STATE.CANCELLING;
  if (task.process_state === PROCESS_STATE.EXITED_SUCCESS) return ORCH_STATE.COMPLETED;
  if (task.process_state === PROCESS_STATE.EXITED_FAILURE) return ORCH_STATE.FAILED;
  if (task.process_state === PROCESS_STATE.CANCELLED) return ORCH_STATE.CANCELLED;
  if (task.process_state === PROCESS_STATE.CREATED) return ORCH_STATE.PENDING;
  if (task.process_state === PROCESS_STATE.STARTING) return ORCH_STATE.STARTING;

  if (task.turn_state === TURN_STATE.BLOCKED) {
    return isStale(task, now) ? ORCH_STATE.STALE : ORCH_STATE.BLOCKED;
  }
  if (task.turn_state === TURN_STATE.IDLE) {
    return isStale(task, now) ? ORCH_STATE.STALE : ORCH_STATE.WAITING;
  }
  if (
    task.turn_state === TURN_STATE.WORKING ||
    task.turn_state === TURN_STATE.STARTING ||
    task.process_state === PROCESS_STATE.RUNNING ||
    task.process_state === PROCESS_STATE.EXITING
  ) {
    return isStale(task, now) ? ORCH_STATE.STALE : ORCH_STATE.WORKING;
  }
  return ORCH_STATE.PENDING;
}