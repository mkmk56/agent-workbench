# Phase 1.4 + 1.6 — Run as a first-class citizen, per-task worktrees (plus Q-B / Q-C)

> Date: 2026-11-27 · Branch: `gui/group-chat-upgrade` · Base HEAD: `c016e26`
> Owner: claude · Status: **implemented, locally verified, awaiting cross-review (dsh)**
> Decisions applied: **Q4=C** (per-task git worktree), **Q-B** (stop_unverified origin marked “结论未送达”), **Q-C** (CANCELLING persisted across restart). Q1=B / Q2=C behavior from the P0 round is preserved.

Scope was limited to Phase 1 cards 1.4 and 1.6 plus the two decisions confirmed
on 2026-11-27 13:48. No push, no engine restart, no `app.asar` install, no
`engine.env`/token changes, no GUI files (dsh owns `gui/`). Log retention (Q5)
and Phase 2 work were not touched.

---

## 1. 1.4 — Run is a first-class citizen

### Data model (schema v9 → v10)

Two new tables in `src/store.js`; migration ledger entry **v10
`phase1-run-model`** with an explicit inverse (`DROP TABLE run_events; DROP TABLE
runs;`). Existing `tasks` rows are not rewritten.

`runs` (one row per execution attempt):

| Column group | Columns |
|---|---|
| identity | `run_id`, `task_id`, `agent`, `attempt`, `parent_run_id`, `idempotency_key UNIQUE` |
| state | `state`, `stop_unverified`, `stop_reason`, `exit_code`, `result_json`, `error` |
| lease | `lease_owner`, `lease_expires_at`, `heartbeat_at` |
| workspace | `cwd`, `workspace_mode` (`worktree`/`shared`/`explicit`), `worktree_path`, `worktree_base_ref` |
| lifecycle | `session_id`, `started_at`, `ended_at`, `created_at`, `updated_at` |

`run_events` (`run_id`, `seq`, `task_id`, `kind`, `from_state`, `to_state`,
`task_state`, `detail_json`, `created_at`) is the audit trail. Kinds:
`created`, `state`, `task_state`, `workspace`, `cancel_requested`,
`stop_unverified`, `recovered`, `error`.

Run states follow the corrected CrewVela list (`src/runs.js`): `QUEUED`,
`STARTING`, `RUNNING`, `WAITING_INPUT`, `WAITING_APPROVAL`, `SUCCEEDED`,
`FAILED`, `TIMED_OUT`, `CANCELLED`, `INTERRUPTED`. “Stop unverified” is a flag,
not a state.

### Lifecycle

- `createTask()` inserts one Run with the deterministic idempotency key
  `task:<task_id>:attempt:1` and writes a `created` event (task `PENDING`).
  `insertRun()` returns the existing row for a duplicate key, so recovery/retry
  cannot create a second attempt for the same task.
- Launch: `QUEUED → STARTING → RUNNING`; `RUNNING` claims
  `lease_owner = scheduler.instanceId` and a `lease_expires_at`. The existing
  15 s heartbeat interval also renews the lease (`heartbeat_at`).
- Finish: `SUCCEEDED` / `FAILED` / `CANCELLED` / `TIMED_OUT` with `ended_at`,
  `exit_code`, `result_json`, `error`; lease cleared. Every transition appends a
  `state` event and, where relevant, the projected `task_state`.
- Timeout is the clearest example of the split: the **Run** is `TIMED_OUT`
  while the **Task** only has `FAILED`/`blocker=tooling`.
- A failed Run never deletes the Task row: identity (`task_id`, `session_id`),
  inputs (`prompt`, `cwd`) and the Run history stay queryable. With the
  idempotency key, a future retry adds `attempt:2` instead of overwriting or
  duplicating attempt 1.

### Recovery strategy (`reconcile()`)

1. `_reconcileRuns()` scans non-terminal Runs before tasks.
2. Any Run whose `lease_owner` is not this engine instance belongs to a dead
   process → `INTERRUPTED`, lease cleared, `recovered` event, and its worktree
   is removed. It is **never re-executed**; the idempotency key blocks a
   duplicate attempt.
3. A `stop_unverified` Run is **frozen**, not interrupted: state unchanged,
   lease cleared, `recovered {frozen:true}` event. Its task is not failed.
4. A `CANCELLING` task’s Run is left non-terminal for the cancellation
   recovery below.
5. The task loop then applies the task projection (FAILED for interrupted
   runs, CANCELLED for settled cancellations, frozen for stop_unverified).

### Acceptance mapping

| Acceptance | Evidence |
|---|---|
| Run 状态机可查询 | `store.getRun()`, `listRunsForTask()`, `listRunEvents()`, `statusPayload().run` |
| 所有 task 状态变化可溯源到 Run 事件 | `test/phase1-run-worktree.test.js` asserts `PENDING → STARTING → WORKING → COMPLETED` in `run_events`, and `QUEUED→STARTING→RUNNING→SUCCEEDED` state transitions; recovery also records the `FAILED` task projection (`kind=task_state`) when `_reconcileRuns()` settled the Run first |
| Run 失败不导致任务状态丢失 | failed-start test: Run `FAILED` with error; task row keeps `prompt`, `cwd`, `session_id`; duplicate idempotency key returns the same Run |
| 崩溃后回收过期租约、不重复执行 | simulated-crash test: new engine → Run `INTERRUPTED`, task `FAILED`, still exactly 1 Run |
| 停止未确认的 Run 被冻结 | P0 R4 test + Q-B test: Run stays `RUNNING` with `stop_unverified=1`, task `BLOCKED` |

---

## 2. 1.6 — per-task git worktree (Q4=C, first step)

- `src/worktree.js`: `detectRepoRoot`, `createTaskWorktree` (detached HEAD:
  `git worktree add --detach <root>/<taskId> HEAD`), `removeTaskWorktree`
  (`git worktree remove --force`, prune + directory-delete fallback).
- `detectRepoRoot()` accepts **only the configured base itself** as the
  repository root; it never walks up into a parent repository. This keeps a
  temp directory inside a checkout from silently becoming a task worktree.
- `Scheduler._allocateWorkspace()`:
  - `taskWorktrees=false` → old shared behavior.
  - explicit `cwd` different from `executorWorkspace`/`root` → honored
    (`workspace_mode=explicit`) for backward compatibility.
  - no `cwd`, or the default workspace → new worktree
    (`workspace_mode=worktree`).
  - non-git base or `git worktree add` failure → shared workspace fallback,
    logged as `worktree unavailable (<reason>); using shared workspace ...`.
- The Run records `cwd`, `workspace_mode`, `worktree_path`,
  `worktree_base_ref`; `statusPayload().run` exposes them.
- Cleanup: on every terminal path that confirms the process is gone
  (`finish()`, queued cancel, recovery of an interrupted Run). A
  `stop_unverified` Run keeps its worktree because the child may still be alive.
- Follow-ups (`messages.js`): `scheduler.resolveFollowupCwd(sourceTask)`
  returns `undefined` when the source cwd was a task worktree, so the new task
  gets a fresh worktree instead of a deleted path. Non-worktree cwds are still
  inherited for compatibility.
- Config (`src/config.js`): `WORKBENCH_TASK_WORKTREES` (default `1` at the
  time of this card; **changed to `0` by the 1.6 fix card, see
  `PHASE1_FIX_B1B2B3_2026-11-27.md`**),
  `WORKBENCH_WORKTREE_BASE` (default repo root), `WORKBENCH_WORKTREE_DIR`
  (default `data/worktrees`), `WORKBENCH_WORKTREE_BASE_REF` (default `HEAD`).

### Acceptance mapping

| Acceptance | Evidence |
|---|---|
| 两个并发任务各改同一文件不冲突 | test creates two worktrees, writes `shared.txt` in both, reads back `A` / `B` independently |
| 任务结束 worktree 清理 | after both tasks complete, both paths are gone and `git worktree list` no longer contains them |
| 旧任务目录可清理 | recovery test removes the orphan worktree of an interrupted Run |
| 附件路径解析通过 | not changed in this card: chat files remain absolute under `data/chat-files`; the executor cwd change does not affect them (Phase 3.1 will revisit artifact paths) |

---

## 3. Q-B — stop_unverified marks the origin “结论未送达”

- `Scheduler._markStopUnverified()` now calls `_markOriginUnreported(taskId,
  reason)` immediately (before any manual retry). It sets the origin message
  `status='failed'` with `error='结论未送达：停止未确认 (stop_unverified)'` and
  writes a task log line. `answered` messages are left alone.
- This closes the gap where a frozen task never reaches `onTaskFinished()` and
  the origin stayed `delivered` forever — the same silent-success class as R31 /
  Q13.
- Test: after two failed taskkill attempts, task `BLOCKED/stop_unverified`, Run
  `stop_unverified=1`, origin message `failed` + `/结论未送达/`, task log
  `/marked 结论未送达/`.

## 4. Q-C — CANCELLING is persisted

- `ORCH_STATE.CANCELLING` and `PROCESS_STATE.CANCELLING` added
  (`src/state.js`); `deriveState()` surfaces `CANCELLING`. It is **not**
  terminal.
- `cancel()` on a running task now writes `state=CANCELLING` /
  `process_state=cancelling` before the async kill confirmation, and appends a
  `cancel_requested` Run event. It still returns `{status:'CANCELLING'}`.
- `nonTerminalTasks()` includes `CANCELLING`.
- Recovery (`reconcile()`): a persisted `CANCELLING` task is **not** rewritten
  to `FAILED`. `_recoverPersistedCancellation()` re-runs `terminateTree()`:
  - confirmed → task `CANCELLED`, Run `CANCELLED`, origin/deliveries settled;
  - unconfirmed → task `BLOCKED/stop_unverified`, Run flag set, origin marked
    “结论未送达”.
  `reconcile()` stays synchronous; the async part is exposed as
  `scheduler.recoverySettled()` for tests/tools.
- Graceful `shutdown()` preserves `CANCELLING` (and frozen
  `stop_unverified`) rows for the next start instead of failing them.
- Tests: persisted `CANCELLING` survives a simulated restart and settles to
  `CANCELLED` (never `FAILED`); graceful shutdown keeps `CANCELLING`.

---

## 5. Files changed

| File | Change |
|---|---|
| `src/runs.js` | **new** — Run states, terminal/active sets, event kinds |
| `src/worktree.js` | **new** — repo detection, create/remove task worktrees |
| `src/store.js` | `runs` + `run_events` DDL; migration v10; Run CRUD/event methods; `nonTerminalTasks()` includes `CANCELLING` |
| `src/state.js` | `CANCELLING` task/process states; `deriveState()` |
| `src/scheduler.js` | workspace allocation; Run lifecycle + lease/heartbeat; run finalize + events; queued/running cancel bookkeeping; Q-B origin marking; Q-C persistence; Run recovery; shutdown preservation; `statusPayload().run` |
| `src/messages.js` | follow-up cwd does not inherit a removed task worktree |
| `src/config.js` | worktree + run-lease config |
| `test/helpers.js` | worktrees disabled by default for existing tests; worktree/lease config fields |
| `test/phase1-run-worktree.test.js` | **new** — 10 tests (1.4, 1.6, Q-B, Q-C) |
| `test/refactor-p1.test.js`, `test/rea-phase2..5.test.js` | schema version assertions 9 → 10 |

## 6. Verification (this machine, 2026-11-27)

Environment note: `TEMP`/`TMP` were redirected outside the repo and the
untracked root `workbench.env` remains, so the known P0-1 environmental test is
expected to fail exactly as before.

- `npm run typecheck` → **62 files, 0 failures**.
- `npm test` → **183 tests, 182 pass, 1 fail**. The single failure is the
  pre-existing environmental P0-1 item. The failing assertion depends on where
  `TEMP/TMP` point: with the Bash tool's in-repo `.tmp-sandbox` it fails first
  at `security-isolation.test.js:285` (TEMP inside the repo); with TEMP outside
  the repo it fails at `:292` (the untracked repository `workbench.env` is
  readable). Same pre-existing item, same failure count (E6).
  Baseline before this round was **173/172/1** with the same failure; the 10
  new tests all pass and no existing test regressed.
- Focused: `node --test test/phase1-run-worktree.test.js` → **10/10 pass**.

## 7. Residuals / explicit limitations

1. **GUI type union**: `gui/src/types.ts` does not know `CANCELLING`. The
   backend now exposes it. `gui/` is dsh’s area and was not touched; the type
   union / labels should learn `CANCELLING` in a follow-up (backend/UI contract
   change, non-breaking for unknown states).
2. **Worktree from HEAD**: a task worktree is a clean checkout of
   `worktreeBaseRef`; uncommitted changes in the main tree (including dsh’s gui
   work) and gitignored directories (`node_modules`) are not present. Full
   shared-write/`SharedWrite` degradation and artifact relocation are Phase 3.1,
   not this card. `WORKBENCH_TASK_WORKTREES=0` restores the old behavior.
3. **No automatic retry**: recovery marks Runs `INTERRUPTED` and fails the task;
   it intentionally does not re-execute. A retry API/attempt-2 flow is future
   work (the schema and idempotency key already support it).
4. **Frozen worktree retention**: a `stop_unverified` run keeps its worktree
   and slot by design; manual `task_cancel`/process exit is required to settle
   it.
5. **Run events are append-only**: no pruning policy yet (Q5 log retention is
   not in this round).

**Not pushed, not installed, engine not restarted. Awaiting dsh cross-review.**

---

## 8. Amendment — task-projection traceability (post-1.5 re-verification)

While re-verifying at `6b5ce26` (1.5 on top of this card), one acceptance gap was
found and closed: on a restart, `_reconcileRuns()` settles a dead Run as
`INTERRUPTED` first, so `_markTaskFailed()` saw a terminal Run and skipped its
own event. The task row became `FAILED`, but no `run_events` row recorded that
projection. `_markTaskFailed()` now appends a `kind=task_state` /
`taskState=FAILED` event when the Run is already terminal, and the recovery test
asserts it. No behavior outside the audit trail changed.

Re-verification at `6b5ce26` + this fix: `npm run typecheck` 62 files / 0
failures; `npm test` **198 tests, 197 pass, 1 fail** — the same pre-existing
P0-1 environmental item (the operator’s untracked `workbench.env` is readable;
the exact line is `:285` or `:292` depending on where `TEMP/TMP` point — see
§6 and E6), unchanged by this round.