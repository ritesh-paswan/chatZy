# chatZy — Step 1.7B Stage 6 Implementation Report (Offline Only)

## 1. Executive Summary

Implemented the **Phase 1 Step 1.7B Stage 6** bounded 10-synthetic-student live TiDB load-test harness (`MM-PERF-001`), runtime abort monitoring, strict Stage 6 SQL allowlist, concurrent-writer gate, offline regression test suite, opt-in runner script, and safe offline test speedups.

- **Execution Policy:** Strictly offline implementation and verification. Zero live TiDB connections, queries, schema changes, or grant modifications were executed during this task.
- **Production Safety:** `MATCHMAKING_ENABLED=false`, production `3s / 5s / 8s` database deadlines, `8`-connection pool limit, `DatabaseAdmission` (`2` slots / `250 ms` wait on ordinary lanes, `1` slot / `1000 ms` on critical lanes), and `backend/.env` were preserved unmodified.
- **Offline Verification:** `npm --prefix backend test` passed **`840/840`** (baseline `832/832` + `8` Stage 6 regression tests after Blocker B2 fixes), reducing complete suite wall-clock runtime from **`65,518.42 ms`** to **`45,273.84 ms`** (`node --test`: `44,560.90 ms`).

---

## 2. Files Added and Modified

| File | Role |
|---|---|
| `backend/tests/helpers/matchmaking-live.js` | Added `STAGE6_LIMITS`, `isAllowedStage6WorkloadSql()`, Stage 6 configuration validation, dual Stage 6 opt-in check in `matchmakingLive()`, `<= 2` concurrent-writer TX/DML enforcement (`STAGE6_WRITER_LIMIT_EXCEEDED`), Stage 6 prepared-statement warmup reuse, batch user/session seed inserts, Stage 6 cleanup `COUNT(*)` bypass when `manifest.otps.length === 0`, SQL duration/timeout event collection (`wallAt` + `performance.now()` `at`), and `pool` handle export for Stage 6 writer-gate testing. |
| `backend/tests/helpers/matchmaking-stage6.js` | Added `Stage6AbortMonitor` implementing all Plan §E 10-second abort rules, `EXPECTED_ACK_CODES` / `classifyAckOutcome()` policy-vs-unexpected acknowledgement classifier, and `runStage6Validation()` covering `<= 10/s` ramp, `30s` warmup, `60s` steady state (cohort matching, `safety:block`, blocked-pair non-pairing check, cancels), `30s` churn (`match:skip`, rematch, leave, abrupt queued disconnect, session reconnect), continuous `>= 10s` window boundaries carrying incomplete ramp/phase slices forward, invariant assertions, and guaranteed automatic cleanup on abort or error. |
| `backend/tests/matchmaking-live/stage6.test.js` | Opt-in live runner entry point gated strictly on `CHATZY_MATCHMAKING_LIVE === '1' && CHATZY_MATCHMAKING_STAGE6_LIVE === '1'`. |
| `backend/tests/matchmaking-stage6-harness.test.js` | Eight offline regression tests verifying immutable bounds, configuration rejection, Gate 0 / protected-target / forged-proof / TLS / allowlist / unsafe-cleanup rejection, excess SQL and `> 2` concurrent writer rejection, every `Stage6AbortMonitor` threshold, true 10s slow-SQL windows across ramp -> warmup -> steady/partial slices/healthy resets, `EXPECTED_ACK_CODES` vs unexpected failure classification and `> 2%` (`>= 50` outcomes) abort, mid-run abort cleanup, and full 10-student virtual-clock Stage 6 validation. |
| `backend/tests/matchmaking-concurrency.test.js` | Parallelized independent `[2, 4, 8]` paced batches and `[4, 8]` burst batches via `Promise.all` using isolated temp directories per batch while keeping simulated WAN delays, admission/pool limits, and assertions identical. |
| `backend/package.json` | Registered `"test:matchmaking:live:stage6": "node --test --test-concurrency=1 tests/matchmaking-live/stage6.test.js"`. |
| `docs/reviews/STEP1.7B-STAGE6-IMPLEMENTATION-REPORT.md` | This implementation and verification report. |
| `docs/reviews/STEP1.7B-STAGE6-BLOCKER-B2-FIX-REPORT.md` | Detailed root-cause and verification report resolving Blocker B2 (`10s` slow-SQL windows and acknowledgement classification). |

---

## 3. Immutable Stage 6 Limits & Production Preservation

Defined in `STAGE6_LIMITS` (`backend/tests/helpers/matchmaking-live.js`):

| Control | Value / Limit | Enforcement |
|---|---|---|
| Max synthetic students (`maxUsers`) | `10` | `matchmakingLive({ stage: 'stage6' })` rejects `> 10` (`STAGE6_CONFIGURATION_INVALID`) |
| Ramp rate (`maxRampPerSecond`) | `<= 10 students/s` (`>= 100 ms` spacing) | Validated by `matchmakingLive()` and `runStage6Validation()` |
| Phase durations | Warmup `30,000 ms`, Steady `60,000 ms`, Churn `30,000 ms` | Tracked in `phaseDurationsMs`; virtual `clock` / overrides forbidden in live mode |
| SQL budgets (incl. prechecks) | Precheck `50`, Warmup `12`, Workload `600`, Cleanup `200`, **Total `800`** | Non-cleanup SQL capped at `totalLimit - cleanupLimit` so `200` cleanup reserve is never starved |
| Deadlines | SQL `3,000 ms`, Reservation `5,000 ms`, Operation `8,000 ms`, Stage `600,000 ms`, Cleanup `60,000 ms` | Production `3s / 5s / 8s` preserved; `Stage6AbortMonitor` enforces `600s` elapsed ceiling |
| Pool & concurrency | `poolConnectionLimit: 8`, `maxConcurrentWriters: 2` | Pool cap `8` + `DatabaseAdmission` preserved; `STAGE6_WRITER_LIMIT_EXCEEDED` raised before dispatching a 3rd concurrent write |

---

## 4. Runtime Abort Monitors (`Stage6AbortMonitor`)

`Stage6AbortMonitor` (`backend/tests/helpers/matchmaking-stage6.js`) evaluates each 10-second window and triggers explicit fail-closed aborts:

- `STAGE6_ABORT_SAFETY_INVARIANT`: Any invariant failure (`h.assertInvariants()`).
- `STAGE6_ABORT_RSS_ABSOLUTE` / `STAGE6_ABORT_RSS_GROWTH`: `rssBytes > 512 MiB` or `rssBytes - baselineRssBytes > 128 MiB`.
- `STAGE6_ABORT_CPU_LIMIT`: `cpuPercent > 85%` measured across 10-second windows.
- `STAGE6_ABORT_EVENT_LOOP_DELAY`: Event-loop `p95 > 100 ms` measured across 10-second windows.
- `STAGE6_ABORT_UNEXPECTED_ERROR_RATE`: Unexpected outcome ratio `> 2%` once `totalOutcomes >= 50` (computed accurately via `classifyAckOutcome()`: `EXPECTED_ACK_CODES` policy rejections increment `expectedRejections` cleanly without counting as unexpected, whereas `SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`, `ACK_TIMEOUT`, and unapproved failures count as unexpected).
- `STAGE6_ABORT_DB_TIMEOUTS`: `>= 5` database timeout events within the trailing `60,000 ms`.
- `STAGE6_ABORT_SLOW_SQL_WINDOWS`: `3` consecutive completed `>= 10s` windows with DB `p95 > 1,000 ms`. Incomplete sub-`10s` slices (such as individual `1.5s` ramp connects or ramp-to-warmup tails) carry SQL samples forward seamlessly into the next full `10,000 ms` window and never increment or reset `slowSqlWindows`; empty completed windows preserve the streak; healthy completed windows (`<= 1,000 ms`) reset it.
- `STAGE6_ABORT_ELAPSED_DEADLINE`: `elapsedMs >= 600,000 ms`.

Verified in `matchmaking-stage6-harness.test.js` that injected mid-run aborts (`STAGE6_ABORT_SLOW_SQL_WINDOWS`, `STAGE6_ABORT_DB_TIMEOUTS`, `STAGE6_ABORT_UNEXPECTED_ERROR_RATE`) immediately invoke exact-ID `h.cleanup()`, remove all synthetic rows across all six tables, clear the recovery manifest when cleanup succeeds, and emit redacted JSON failure telemetry (`executeLiveStage('stage6', ...)`). See [STEP1.7B-STAGE6-BLOCKER-B2-FIX-REPORT.md](STEP1.7B-STAGE6-BLOCKER-B2-FIX-REPORT.md) for details of both Blocker B2 monitoring fixes.

---

## 5. Stage 6 SQL Allowlist & Security Rejection Coverage

`isAllowedStage6WorkloadSql()` extends `isAllowedStage3WorkloadSql()` strictly with:
- Owned `user_blocks` queries: `SELECT created_at FROM user_blocks WHERE blocker_id=? AND blocked_id=? FOR UPDATE`, `SELECT COUNT(*) AS n FROM user_blocks WHERE blocker_id=?`, and `BLOCK_INSERT_SQL`.
- Bounded batch seeding (`<= 10` owned `users`, `<= 40` owned `auth_sessions`) matching exact column templates, domain, and UUID ownership.
- Rejects DDL, wildcard deletes, unowned IDs, `LIMIT 10001` scans during workload, `verification_otps` mutations, and admin moderation/report mutations.

Negative tests verified in `backend/tests/matchmaking-stage6-harness.test.js`:
- Missing opt-in (`CHATZY_MATCHMAKING_STAGE6_LIVE` unset) -> `MATCHMAKING_LIVE_OPT_IN_REQUIRED` before any connection.
- Protected `backend/.env` target and matching shared Starter gateway tenant prefix -> `TEST_DB_PROTECTED_TARGET`.
- Forged plain-object `targetProof` -> `TEST_DB_TARGET_UNVERIFIED` without opening any driver connection.
- Pre-existing recovery manifest -> `FIXTURE_RECOVERY_REQUIRED`.
- Non-empty database -> `FIXTURE_TARGET_NOT_EMPTY` on bounded `PRECHECK_SQL` without running `LIMIT 10001` digest scans.
- Unverified TLS stream -> `TLS_NOT_VERIFIED` on `seed()` and manifest retained on `cleanup()` TLS failure.
- Excess workload SQL and reserve collision -> `STAGE6_WORKLOAD_BUDGET_EXCEEDED` / `STAGE6_TOTAL_BUDGET_EXCEEDED` with cleanup reserve preserved.
- Excess concurrent writers (`3` concurrent writes) -> `STAGE6_WRITER_LIMIT_EXCEEDED` before dispatching the 3rd driver statement.
- Unsafe cleanup SQL (unowned ID or broad `WHERE` clause) -> `STAGE6_CLEANUP_SQL_REJECTED`.

---

## 6. Offline Measured Stage 6 Receipt & Performance Comparison

### Measured Stage 6 Full 10-Student Virtual-Clock Offline Run
Observed in `STAGE6_OFFLINE_RECEIPT` from `npm --prefix backend test`:
- Synthetic students: `10`
- Virtual phase durations: `ramp: 990 ms` (`110 ms` interval `<= 10/s`), `warmup: 30,000 ms`, `steady: 60,000 ms`, `churn: 30,000 ms`
- Outcomes: `55` total, `0` unexpected (`0.00%`)
- SQL counts (vs limits):
  - `precheckQueries`: **`44 / 50`**
  - `warmupQueries`: **`8 / 12`**
  - `workloadQueries`: **`504 / 600`**
  - `cleanupQueries`: **`73 / 200`**
  - **`totalQueries`: `629 / 800`** (`precheck + warmup + workload + cleanup = 629`, leaving `171` SQL headroom)
- `peakConcurrentWriters`: `1` during standard run (verified up to `2` with rejection at `3`), `peakPoolConnections`: `1` under mock runtime, `0` rows remaining across all 6 tables, `0` recovery manifests left.

### Offline Test Suite Speed Improvements & Benchmark

Safe speed improvements applied without relaxing any limit, deadline, or assertion:
1. Batch `seed()` (`2` SQL instead of `20` SQL for 10 users/sessions) and skipping redundant empty-OTP `COUNT(*)` in Stage 6 cleanup when `manifest.otps.length === 0`.
2. Injectable deterministic virtual `clock` in offline Stage 6 validation tests (`runStage6Validation` enforces real wall clock whenever `CHATZY_MATCHMAKING_LIVE=1 && CHATZY_MATCHMAKING_STAGE6_LIVE=1`).
3. Safe parallel execution (`Promise.all` with isolated temp directories per batch) for the independent `[2, 4, 8]` paced batches (`41,722.38 ms` -> `21,428.74 ms` / `21,477.74 ms`) and `[4, 8]` burst batches (`21,864.79 ms` -> `12,217.29 ms`) in `backend/tests/matchmaking-concurrency.test.js`.

| Run | Command | Tests | Result | Total Stopwatch Duration |
|---|---|---|---|---|
| Before changes | `npm --prefix backend test` | `832` | `832/832 PASS` | **`65,518.42 ms`** (`node --test`: `64,842.06 ms`) |
| After Stage 6 + B2 fixes & speedups | `npm --prefix backend test` | `840` | `840/840 PASS` | **`45,273.84 ms`** (`node --test`: `44,560.90 ms`) |

Additional verification runs (post-Blocker B2 fixes):
- `node --test --test-timeout=25000 backend/tests/matchmaking-stage6-harness.test.js`: **`8/8 PASS`** (`13,879.24 ms`).
- `node --test backend/tests/matchmaking-live-harness.test.js backend/tests/matchmaking-stage4-harness.test.js backend/tests/matchmaking-stage5-harness.test.js backend/tests/matchmaking-stage6-harness.test.js backend/tests/step17b-safety-remediation.test.js`: **`52/52 PASS`** (`13,907.77 ms`).
- `npm --prefix backend run test:matchmaking:live`: **`6 skipped, 0 failed, 0 DB connections`** (`EXIT=0`).
- `npm --prefix backend run test:matchmaking:live:stage6`: **`1 skipped, 0 failed, 0 DB connections`** (`EXIT=0`).
- `TEMP_MANIFESTS=0`, `git diff --check` exited `0`, and `backend/.env` and production `backend/src/**` remain untouched by this task.

---

## 7. Remaining Live Prerequisites (Not Executed)

Live Stage 6 execution against `chatzy-step17b-test` remains **unauthorized and unexecuted**. Before any operator-authorized live run:
1. Address pending Stage 5 sibling suites (`test:foundation:live` and bounded `test:integration` with `integration-sql-meter.js`) or record an explicit Gate 4 waiver per [STEP1.7B-STAGE6-READINESS-AUDIT.md](STEP1.7B-STAGE6-READINESS-AUDIT.md).
2. Re-run Gate 0 against disposable `chatzy-step17b-test` with `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg`, explicit `CHATZY_TEST_DB_TARGET`, and explicit `CHATZY_TEST_DB_TENANT_PREFIX`.
3. Verify all six tables contain zero rows, zero recovery manifests exist, and the Starter `$0` spending limit / free RU headroom are active.
4. Authorize a single execution of `npm --prefix backend run test:matchmaking:live:stage6` with `CHATZY_MATCHMAKING_LIVE=1` and `CHATZY_MATCHMAKING_STAGE6_LIVE=1` (no retries, automatic cleanup verified after exit).
