// Phase 1.4: Run is a first-class citizen.
//
// A Run is one attempt to execute a Task. Tasks own inputs and identity; Runs
// own the execution lifecycle (state, lease, heartbeat, workspace, outcome).
// A failed Run is recorded on the Run; it never deletes the Task row or its
// state history. Task state is a projection of the latest Run, with every
// projection written to run_events so the transition is auditable.
//
// State names follow the corrected CrewVela list (see UPGRADE_PLAN Q13 errata):
// Queued / Starting / Running / WaitingInput / WaitingApproval / Succeeded /
// Failed / TimedOut / Cancelled / Interrupted. "Stop unverified" is a flag,
// not a state.

export const RUN_STATE = Object.freeze({
  QUEUED: 'QUEUED',
  STARTING: 'STARTING',
  RUNNING: 'RUNNING',
  WAITING_INPUT: 'WAITING_INPUT',
  WAITING_APPROVAL: 'WAITING_APPROVAL',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  TIMED_OUT: 'TIMED_OUT',
  CANCELLED: 'CANCELLED',
  INTERRUPTED: 'INTERRUPTED'
});

export const RUN_TERMINAL_STATES = new Set([
  RUN_STATE.SUCCEEDED,
  RUN_STATE.FAILED,
  RUN_STATE.TIMED_OUT,
  RUN_STATE.CANCELLED,
  RUN_STATE.INTERRUPTED
]);

export const RUN_ACTIVE_STATES = [
  RUN_STATE.QUEUED,
  RUN_STATE.STARTING,
  RUN_STATE.RUNNING,
  RUN_STATE.WAITING_INPUT,
  RUN_STATE.WAITING_APPROVAL
];

// Event kinds recorded in run_events. `state` is a Run transition; `task_state`
// is the Task projection that resulted from it; the rest explain why.
export const RUN_EVENT = Object.freeze({
  CREATED: 'created',
  STATE: 'state',
  TASK_STATE: 'task_state',
  WORKSPACE: 'workspace',
  // Phase 3.1: the result of harvesting a worktree into the main workspace.
  WORKSPACE_MERGE: 'workspace_merge',
  CANCEL_REQUESTED: 'cancel_requested',
  STOP_UNVERIFIED: 'stop_unverified',
  RECOVERED: 'recovered',
  ERROR: 'error'
});

export function isRunTerminal(state) {
  return RUN_TERMINAL_STATES.has(state);
}

export function isRunActive(state) {
  return RUN_ACTIVE_STATES.includes(state);
}