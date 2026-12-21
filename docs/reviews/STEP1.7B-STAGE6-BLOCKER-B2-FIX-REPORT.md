# chatZy — Step 1.7B Stage 6 Blocker B2 Monitoring Fix Report (Offline Only)

- **Date:** 2026-12-20
- **Branch:** `feature/phase1-step1.6`
- **Scope:** Resolves **Blocker B2** and its acknowledgement-classification caveat identified in [STEP1.7B-STAGE6-READINESS-AUDIT.md](STEP1.7B-STAGE6-READINESS-AUDIT.md) using strictly offline implementation and verification.
- **Preserved:** `backend/.env`, production `backend/src/**` (`db.js`, `db-admission.js`, `deadline.js` `3s/5s/8s`), database schemas/grants, Stage 2–5 behavior, and normal `MATCHMAKING_ENABLED=false`. No TiDB connection or live test was executed.

---

## 1. Root Causes Corrected

### Defect 1: Slow-SQL Window Evaluation on Sub-10s Connect Ticks (`matchmaking-stage6.js`)
- **Prior Behavior:** `runStage6Validation()` called `checkAbortWindow('ramp')` after each individual user connection (`~1.5 s` cadence in live mode) and sliced `sqlTimingSamples` on every call into `Stage6AbortMonitor.evaluate({ sqlWindowDurationsMs })`. Neither `checkAbortWindow()` nor `Stage6AbortMonitor` checked whether `>= 10,000 ms` (`slowSqlWindowMs`) had elapsed, allowing three slow individual ramp handshakes within `~4.5 s` to trip `STAGE6_ABORT_SLOW_SQL_WINDOWS` before one `10`-second window elapsed.
- **Fix Applied ([matchmaking-stage6.js:75–85, 206–295](../../backend/tests/helpers/matchmaking-stage6.js#L206-L295)):**
  - Added `windowDurationMs` and `windowCompleted` parameters to `Stage6AbortMonitor.evaluate()`. `slowSqlWindows` is updated **only** when `windowCompleted === true && windowDurationMs >= this.limits.slowSqlWindowMs` (`10_000 ms`) and `sqlWindowDurationsMs.length > 0`. Partial/incomplete slices neither increment nor reset `slowSqlWindows`.
  - Replaced per-call sample slicing in `runStage6Validation()` with a continuous open-window tracker (`windowStartClockMs`, `windowStartSampleIndex`). Partial checks (individual ramp connections, fault hooks, final check) still evaluate immediate safety rules (`invariant`, `rss`, `timeoutsLastMinute`, `unexpectedRate`, `elapsedMs`) while leaving `windowStartClockMs` and `windowStartSampleIndex` untouched so incomplete ramp/phase SQL samples carry seamlessly across phase transitions (`ramp -> warmup -> steady -> churn`) until a full `>= 10,000 ms` window finishes.
  - Updated `advancePhaseWithMonitors()` to schedule window ticks at `msToNextWindow = max(0, slowSqlWindowMs - (clock.now() - windowStartClockMs))` and unified `windowCompleted` to `windowDurationMs >= STAGE6_LIMITS.slowSqlWindowMs` so partial ramp tails (e.g., `3,000 ms` after `10.5s` inside a `13.5s` live-cadence ramp) complete accurately `7,000 ms` into `warmup`.

### Defect 2: Policy Acknowledgement Classification vs Strict Assertions & `> 2%` Abort (`matchmaking-stage6.js`)
- **Prior Behavior:**
  1. `EXPECTED_ACK_CODES` included `'SERVICE_UNAVAILABLE'` (plus already-`ok: true` codes `'ALREADY_QUEUED'`/`'ALREADY_ENDED'`), which maps unhandled/database errors in `gateway-contract.js:65`, risking silently counting backend failures as expected outcomes.
  2. Every call site in `runStage6Validation()` immediately ran `assert.equal(ack.ok, true)` after `emitChecked()`, crashing on `AssertionError` on the very first non-`ok` acknowledgement before `EXPECTED_ACK_CODES` could count expected policy rejections cleanly or `Stage6AbortMonitor` could enforce the Plan §E `> 2%` unexpected-failure threshold at `>= 50` outcomes.
- **Fix Applied ([matchmaking-stage6.js:9–41, 174–204, 299–365, 391–525](../../backend/tests/helpers/matchmaking-stage6.js#L9-L41)):**
  - Exported policy-only `EXPECTED_ACK_CODES` (`SKIP_COOLDOWN`, `OWNERSHIP_CONFLICT`, `ALREADY_MATCHED`, `QUEUE_FULL`, `RATE_LIMIT_EXCEEDED`, `BUSY`, `BLOCK_NOT_PERMITTED`, `BLOCK_LIMIT_REACHED`, `REPORT_NOT_PERMITTED`) and `classifyAckOutcome(ack)` separating `success` (`ack.ok === true`), `expected_rejection` (`EXPECTED_ACK_CODES`), and `unexpected_failure` (including `SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`, `INVALID_PAYLOAD`, `ACK_TIMEOUT`, and null acks).
  - Removed immediate `assert.equal(ack.ok, true)` crashes inside `pairMatchAndConfirm()`, `warmup`, `steady`, and `churn`, guarding follow-up queue/match waits cleanly when an ack is non-`ok` while strictly preserving invariant checks (`foundB.matchId === matchId`, `matches === 0`, `rooms === 0`, `h.assertInvariants()`).
  - `emitChecked()` triggers immediate `checkAbortWindow('outcome-rate')` if `totalOutcomes >= 50` and `unexpectedOutcomes / totalOutcomes > 0.02`, raising `STAGE6_ABORT_UNEXPECTED_ERROR_RATE` and running exact-ID cleanup; `stage6Summary.outcomes` reports `{ total, succeeded, expectedRejections, unexpected, expectedCodes, unexpectedCodes }`.

---

## 2. Regression Tests Added ([matchmaking-stage6-harness.test.js](../../backend/tests/matchmaking-stage6-harness.test.js))

1. **Unit & End-to-End Slow-SQL 10s Window Suite (`8/8` tests in file):**
   - `Stage6AbortMonitor`: verifies partial windows (`1,500 ms`, `9,999 ms`, `windowCompleted: false`) preserve `slowSqlWindows`, `2` slow + `1` healthy resets to `0`, empty completed windows preserve streak, and `3` consecutive completed slow `10s` windows trigger `STAGE6_ABORT_SLOW_SQL_WINDOWS`.
   - Integrated `runStage6Validation` (`rampIntervalMs: 1500`): injects `1500 ms` SQL samples on every ramp connection (`u0..u9`), proving `10` individual ramp connects produce only `1` completed `10s` window (`t = 10.5s`, zero false abort), ramp tail carries `3s` into `warmup`, and healthy steady/warmup resets `slowSqlWindows === 0` (`stage6Cleanup: 'PASS'`).
   - Integrated two-slow + healthy-reset (`1,200 ms`, `1,200 ms`, `80 ms`, `1,200 ms` across completed windows plus `2,500 ms` noise on every partial slice) proves no abort and clean teardown.
   - Integrated three consecutive slow steady `10s` windows triggers `STAGE6_ABORT_SLOW_SQL_WINDOWS` with automatic removal of all seeded rows and manifest (`0` leftovers).
2. **Acknowledgement Classification & `> 2%` Threshold Crossing Suite:**
   - Unit checks verify all `EXPECTED_ACK_CODES` return `expected_rejection` (`unexpected: false`) while `SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`, `INVALID_PAYLOAD`, `ACK_TIMEOUT`, and `null` return `unexpected_failure` (`unexpected: true`).
   - End-to-end `runStage6Validation` with `10` injected policy rejections (`SKIP_COOLDOWN`, `BUSY`, `RATE_LIMIT_EXCEEDED`, `QUEUE_FULL`, `OWNERSHIP_CONFLICT`, `ALREADY_MATCHED`, `BLOCK_LIMIT_REACHED`): completes `PASS` with `expectedRejections: 10, unexpected: 0`.
   - End-to-end `1` injected `SERVICE_UNAVAILABLE` out of `>= 50` outcomes (`1.79% <= 2%`): accurately counted (`unexpected: 1`) without aborting.
   - End-to-end `2` injected unexpected failures (`SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`) crossing `> 2%` at `>= 50` outcomes: triggers `STAGE6_ABORT_UNEXPECTED_ERROR_RATE` and automatically removes all rows across all 6 tables and deletes `manifestPath`.

---

## 3. Exact Offline Verification Results (Post-Final Code Edit)

| Command | Result | Observed Metrics / Details |
|---|---|---|
| `node --check backend/tests/helpers/matchmaking-stage6.js` & `matchmaking-stage6-harness.test.js` | **PASS (`exit 0`)** | Clean ESM syntax |
| `node --test --test-timeout=25000 backend/tests/matchmaking-stage6-harness.test.js` | **8/8 PASS (`13,879.24 ms`)** | All slow-SQL window, ack classification, threshold, security, writer-cap, and 10-user E2E tests passed (`STAGE6_OFFLINE_RECEIPT`: `629/800` SQL, `55/55` outcomes, `0` leftovers) |
| `node --test backend/tests/matchmaking-live-harness.test.js backend/tests/matchmaking-stage4-harness.test.js backend/tests/matchmaking-stage5-harness.test.js backend/tests/matchmaking-stage6-harness.test.js backend/tests/step17b-safety-remediation.test.js` | **52/52 PASS (`13,907.77 ms`)** | Stage 2–5 and safety remediation suites preserved unchanged (`STAGE4_MOCK_RECEIPT`: `598/790`, `STAGE5_MOCK_RECEIPT`: `652/840`) |
| `npm --prefix backend test` | **840/840 PASS (`44,560.90 ms`, stopwatch `45,273.84 ms`)** | Zero failures, zero skips |
| `npm --prefix backend run test:matchmaking:live` | **6 skipped, 0 failed (`1,213.15 ms`)** | Zero live DB connections |
| `npm --prefix backend run test:matchmaking:live:stage6` | **1 skipped, 0 failed (`216.15 ms`)** | Zero live DB connections |
| Temp manifest & whitespace hygiene (`$env:TEMP`, `git diff --check`) | **`TEMP_MANIFESTS=0`, `DIFF_CHECK=0`** | No leaked recovery manifests or whitespace errors |

---

## 4. Current Authorization Posture

- **Blocker B2 is resolved offline.**
- Live Stage 6 remains **unexecuted and unauthorized** pending remaining non-B2 audit items in [STEP1.7B-STAGE6-READINESS-AUDIT.md](STEP1.7B-STAGE6-READINESS-AUDIT.md): resolving or waiving pending Gate 4 sibling live suites (`test:foundation:live` & bounded `test:integration`, Blocker B1) and completing external Gate 0 / empty-DB / Console RU headroom verification (Blocker B3).
