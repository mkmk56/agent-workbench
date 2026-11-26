# D4 residual fix — wake-throttle replay lookback

> Date: 2026-11-26 · Branch: `gui/group-chat-upgrade` · Owner: claude · Status: **awaiting cross-review**

## Defect

D4 (wake throttle swallowed retries) was fixed in `93dfbe9`: a `min_interval`
throttled wake event is re-examined by the periodic sweep once the interval
elapses, instead of being dropped forever.

The cross-review of that fix (`7d1d341` + `7f07288`) left one non-blocking
residual: the replay window was

```js
lookback = minInterval + max(60_000, wakeSweepMs)
```

which is only ~one interval plus one sweep span (~11 min with defaults). If the
sweeper was paused for longer than that — e.g. a 12-minute engine outage or
restart — the throttled row fell outside the lookback and was never replayed,
so the retry was still permanently lost.

## Change

`src/wake.js` — bound the replay lookback at **max(2h, minInterval × 6)**:

```js
const lookback = Math.max(2 * 60 * 60 * 1000, minInterval * 6);
```

With defaults (10 min interval) that is 120 min instead of ~11 min, comfortably
covering a 12-minute pause. The upper bound keeps the sweep cheap and bounded.
Nothing else changes: the replay still re-applies every gate (switch, active
run, daily caps, superseding later events), so widening the query window cannot
bypass the design's limits.

Scope: this commit touches only D4. Toast comment wording and theme-switch
duration are intentionally untouched (owner decision: fix D4 only).

## Tests

Added to `test/rea-phase3.test.js`:

- `D4: a long sweep pause still replays a min-interval throttled wake` — no
  sweep for 90 min (well past the old ~11-min window, inside 2h) → replayed.
- `D4: a min-interval throttled wake older than the lookback is not replayed` —
  age 130 min (> 2h) remains throttled, pinning the upper bound.

Existing D4 test still passes; the "inside the interval is not released" case is
governed by `lastRun`, not the lookback.

## Verification

- `npm run typecheck` → 60 files, **0 failures**.
- `npm test` → **164 tests, 163 pass, 1 fail**; the only failure is the known
  environmental P0-1 item (`security-isolation`: untracked `workbench.env` at
  the repo root is readable), unchanged from the prior baseline.
- D4-focused run: **3/3 pass**.

## Verdict

Fix implemented and locally verified. **Awaiting cross-review**; not installed,
not pushed, engine not restarted.