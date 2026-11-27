# Phase 1 P0 fixes — R1 / R2 / R3+R4

> Date: 2026-11-27 · Branch: `gui/group-chat-upgrade` · Base HEAD: `8d6a69c`
> Owner: claude · Status: **implemented, locally verified, awaiting cross-review (dsh)**
> Decisions applied: **Q1=B** (explicit result required), **Q2=C** (cancel confirms before terminal + kill failures surfaced)

Scope was limited to the three P0 cards. No push, no engine restart, no
`app.asar` install, no `engine.env`/token changes. Q5 (log retention) and the
unrelated toast/theme items were not touched.

---

## 1.1 R1 — concurrent slot leak

**Defect.** `pump()` spliced the queue and called `launch()` without a guard.
`launch()` inserted the entry into `running` and then performed several calls
outside the executor `try` (`updateTask`, `appendLog`, `getThreadId`,
`approvalBlock`, prompt rendering, `if (!authToken) throw`). Any throw left the
entry in `running` with no timers, no `finish()`, and no queue row; after
`maxParallel` such failures `pump()` broke forever.

**Fix.** `src/scheduler.js`
- `launch()` now reserves the entry and delegates to a new `_launch()` body
  inside `try/catch`. The catch calls `_failLaunch()`, which logs, cancels a
  possibly-started child, and routes through `finish(..., FAILED)` so the slot,
  task row, message layer and wake accounting all settle.
- `_failLaunch()` is itself guarded; if the store is the failing component it
  falls back to `_abandonLaunchSlot()`, which clears timers, deletes the
  `running` entry and writes FAILED when possible. The slot is released even
  when every store call throws.
- `pump()` wraps `launch()` in a last-resort catch (`_abandonLaunchSlot`) so one
  bad task cannot abort the scheduling loop.

**Acceptance probe** (`test/phase1-p0.test.js`): the first four tasks throw on
the pre-`try` `"starting <agent>"` log write (simulated store failure). All four
settle `FAILED`; the fifth task still reaches the executor and becomes `WORKING`
with the only `running` slot. This is the "4 failures, engine still schedules"
case from the card.

---

## 1.2 R2 — empty result counted as success

**Defect.** `finish()` used `info.code === 0 && !entry.result?.isError`;
`entry.result === null` made `!undefined` true, so a run with no result event
(Claude stream-json without `result`, dsh with no stdout) became `COMPLETED`,
and the message layer auto-replied.

**Fix (Q1=B).** `src/scheduler.js` success branch now requires both an explicit
result event and a non-empty trimmed summary:

```js
const resultText = entry.result?.text?.trim() || null;
if (!entry.result || !resultText) {
  state = FAILED; processState = EXITED_FAILURE; blocker = 'no_result';
  // log: "completed without result: ..."
} else { COMPLETED }
```

Consequences:
- Task row is `FAILED`, `process_state=exited_failure`, `blocker=no_result`
  (`BLOCKER.NO_RESULT` added in `src/state.js`), so `deriveState()` cannot
  surface `COMPLETED`.
- `messages.onTaskFinished()` sees `task.state !== 'COMPLETED'` and marks the
  origin failed; no auto-reply is posted.
- Wake accounting receives FAILED, so retry/failure counters are honest.

**Tests:** no result event → FAILED/no_result + no auto-reply + origin failed;
whitespace-only summary → FAILED/no_result; non-empty result still COMPLETED.

**Residual (for cross-review).** dsh has no structured end marker distinct from
stdout: its `onExit` always sets a result and uses `out.trim()` as the summary.
Empty stdout now fails, but a run that prints progress text and no final answer
would still pass. Adding a dsh end-marker protocol is a larger executor change
and was out of scope for this card.

---

## 1.3 R3 / R4 — cancellation convergence

### R3 — queued cancel never reached the message layer

`cancel()`'s queued branch only notified wake. The origin message and its
`chat_deliveries` stayed `delivered` forever.

**Fix.** The queued branch (and the no-entry fallback) now:
1. marks non-visible deliveries `failed` with `error_kind='cancelled'`
   (`_failTaskDeliveries`), then
2. calls `messages.onTaskFinished()`, which marks the origin failed via the
   existing `task.state !== COMPLETED` path (R2's rule also covers this), and
3. keeps the existing wake-terminal notification.

**Test:** queued task cancelled → delivery `failed`/`cancelled`, origin
`failed`, log `cancelled while queued`.

### R4 — cancellation was decorative

Old behaviour: `cancel()` returned `CANCELLED` immediately, a 5s timer wrote
`finish(CANCELLED)` without retrying the kill, `killTree` ignored `taskkill`'s
exit code, and `finish()` removed the entry from `running` — leaving a possibly
live child untracked.

**Fix (Q2=C).**

`src/executors/process.js`
- New `terminateTree(pid, { expectedImages, isAlive })` returns
  `{ok, method, reason, attempts}` and never rejects.
- PID identity: before killing, reads the live image via `tasklist` (Windows)
  or `process.kill(pid, 0)` + `/proc/<pid>/comm` (POSIX). If the live image is
  known and not in the launch chain, the kill is **refused** and reported.
  `isAlive` additionally prevents taskkill on a PID Node has already seen exit
  (PID-reuse guard).
- `taskkill /T /F` exit code is checked; a second force kill follows the first
  failure; `128` / "not found" is treated as already-exited.
- `killTree(pid, done)` kept as a backward-compatible fire-and-forget wrapper.

`src/executors/claude.js`, `src/executors/dsh.js`
- `cancel` returns `terminateTree(...)` with the resolved command, shim entry,
  `cmd` and `node` as accepted images (cross-spawn shims), plus an `isAlive`
  closure over the child handle.

`src/scheduler.js`
- Running cancel now returns `{status: 'CANCELLING'}` and sets
  `entry.cancelled`; `_confirmCancel()` awaits the executor's kill result.
- On `ok`: logs `cancel confirmed`, finishes `CANCELLED`, frees the slot.
- On failure: logs `cancel kill attempt N failed: <reason>`, retries once after
  500ms, then `_markStopUnverified()`: `state=BLOCKED`,
  `blocker='stop_unverified'` (`BLOCKER.STOP_UNVERIFIED`), timers cleared, and
  **the running entry and its slot are retained** (CrewVela `UnverifiedStop`
  model). Freeing the slot would let a second process run beside the old one.
- A later `task_cancel` on the frozen run retries the kill; the child's own
  exit also settles it through the normal `finish()` path.
- The async confirmation loop is invoked with a `.catch`: if the store throws
  while logging/verifying (the same failure mode R1 hardens), the run is frozen
  through `_markStopUnverified()` instead of surfacing an unhandled rejection
  that could take the engine down.

**Tests:** running cancel → `CANCELLING`, not terminal, then `CANCELLED` after
confirmation with the slot released; denied taskkill → two logged attempts,
`BLOCKED`/`stop_unverified`, slot retained, later retry succeeds; `terminateTree`
refuses an identity-mismatched PID (child stays alive), confirms a real kill,
and treats an absent PID as already exited.

**UI note.** `CANCELLING` is an API response value, not a persisted task state;
the task row remains `WORKING` until confirmation, then `CANCELLED` (or
`BLOCKED`/`stop_unverified`). This avoids adding a state the GUI type union and
kanban do not know. `blocker=stop_unverified` is visible through `task_status`.

---

## Files changed

| File | Change |
|---|---|
| `src/scheduler.js` | R1 launch guard; R2 result requirement; R3 delivery/message notification; R4 CANCELLING + confirm/freeze |
| `src/state.js` | `BLOCKER.NO_RESULT`, `BLOCKER.STOP_UNVERIFIED` |
| `src/executors/process.js` | `terminateTree`, image verification, kill-result reporting, retries |
| `src/executors/claude.js` / `dsh.js` | cancel returns verified termination result |
| `test/phase1-p0.test.js` | 9 new regression tests |

## Verification (this machine)

- `npm run typecheck` → 60 files, **0 failures**.
- `npm test` → **173 tests, 172 pass, 1 fail**. The single failure is the
  pre-existing environmental P0-1 item
  (`security-isolation.test.js:285`, untracked `workbench.env` readable from
  the repo root). Baseline was 164/163/1 with the same failure; no new failures.
- Focused run `node --test test/phase1-p0.test.js` → **9/9 pass**.

## Verdict

| Card | Verdict |
|---|---|
| 1.1 R1 slot leak | **FIXED + VERIFIED** (probe: 4 failures, 5th schedules) |
| 1.2 R2 empty result | **FIXED + VERIFIED** (FAILED/no_result, no auto-reply) |
| 1.3 R3 queued cancel | **FIXED + VERIFIED** (delivery + origin failed) |
| 1.3 R4 cancel convergence | **FIXED + VERIFIED** (CANCELLING → confirmed CANCELLED; unconfirmed → frozen BLOCKED with slot held) |

**Awaiting dsh cross-review.** Not pushed, not installed, engine not restarted.