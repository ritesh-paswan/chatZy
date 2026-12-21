# chatZy — Step 1.7B Stage 5 `DB_OPERATION_TIMEOUT` Diagnostic Report

- **Date:** 2026-12-19 (`UTC 2026-12-19T00:11Z`)
- **Subject:** Root-cause investigation of [`STEP1.7B-STAGE5-EXECUTION-REPORT.md`](STEP1.7B-STAGE5-EXECUTION-REPORT.md) (`STAGE_5_FAIL` on `2026-12-18`)
- **Mode:** Strictly read-only code, trace, and bounded read-only TiDB diagnostics (`chatzy-step17b-test`, `<prefix>.stage1_ro`)
- **Preservation:** No Stage 5 re-run, no Stage 6 execution, no production/deadline edits (`deadline.js` stays `3s / 5s / 8s`), no schema/grant changes, `backend/.env` and protected `chatzy-db` untouched.

---

## 1. Exact Timeout Path (`deadline.js` & `repository.js`)

1. In [`runStage5Validation`](../../backend/tests/helpers/matchmaking-live.js#L2281-L2301):
   - Precheck ran `44` SQL queries cleanly.
   - `h.seed()` ran `12` sequential `helperSql` statements (`4` `users` + `8` `auth_sessions`, `workloadQueries = 12`), acquiring and releasing connection `C1` in `rawPool`.
   - Scenario 1 immediately called `oldRepo.createPending({ id: priorEndedId, ... })` ([`repository.js:153-172`](../../backend/src/matchmaking/repository.js#L153-L172)).
2. Inside `MatchmakingRepository.createPending()`:
   - Calls `this.withDeadline({}, ...)` ([`deadline.js:18`](../../backend/src/matchmaking/deadline.js#L18), `8,000 ms` overall operation budget) -> `this.admission.run('background', ...)` ([`db-admission.js:55`](../../backend/src/db-admission.js#L55)).
   - Admission acquired `'background'` slot 1 in **`0.33 ms`** (`peakWaitingByLane.background = 0`, `admissionTimeouts = {}`) and reused the idle pool connection cleanly (`connectionTimeouts = {}`).
   - Query `#13`: `call('query', 'BEGIN PESSIMISTIC')` completed (`workloadQueries = 13`).
   - Query `#14`: `lockActors()` -> `lockUsers()` ([`repository.js:70-76`](../../backend/src/matchmaking/repository.js#L70-L76)) executed `conn.execute({ sql: 'SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE', timeout: 3000 }, [id])` (`workloadQueries = 14`).
3. At **`3,000 ms`** into statement `#14`, `sqlCall()` ([`deadline.js:88`](../../backend/src/matchmaking/deadline.js#L88)) fired `expired()` (`FoundationError('DB_OPERATION_TIMEOUT', 503)`), destroyed the socket cleanly via `control.destroy()`, rolled back/cleaned up (`47` cleanup queries, `0` remaining rows, `fingerprintsVerified: true`, `manifestRemoved: true`).
4. Because `mysql2` `conn.execute(...)` sends **two sequential wire round-trips** (`COM_STMT_PREPARE` + `COM_STMT_EXECUTE`) on the first un-cached execution of a prepared statement on a physical connection, both round-trips plus TiDB server execution had to finish inside the single `3,000 ms` `sqlCall` timer.

---

## 2. Empirical TiDB Latency & Monitoring Evidence

### A. Cross-Run Timing Comparison (`chatzy-step17b-test`, AWS Singapore `ap-southeast-1`)

| Run / Probe | Connect + TLS | Query Latency Summary | Un-cached `Prepare + Execute` (`baseline1` / `users FOR UPDATE`) | Total Elapsed |
|---|---|---|---|---|
| **Stage 1B `11-12-2026`** (`ub6Juw/evidence.json`) | `813.22 ms` | `27` cmds: p50 `153.52 ms`, p95 `176.31 ms`, max `265.06 ms` | `135.09 + 137.13 = 272.22 ms` *(warm `baseline2`: `133.90 ms`)* | `4,817.62 ms` (`PASS`) |
| **Stage 5 Live `18-12-2026`** (`task-5843`, `.stage1_dml`) | *(pooled prior to `#14`)* | `104` non-timeout SQL + `1` `3s` timeout across `32,784 ms` (**`~286 ms/stmt` mean**) | Query `#14` `users FOR UPDATE`: **`> 3,000 ms`** (`DB_OPERATION_TIMEOUT` at `deadline.js:88`) | `32,784.06 ms` (`FAIL`) |
| **Read-Only Stage 1B Re-check `19-12-2026`** (`991d03ce`, `.stage1_ro`) | `1,981.67 ms` | `27` cmds: p50 `181.25 ms`, p95 `390.25 ms`, max `464.92 ms` | `baseline1`: `317.52 + 390.25 = 707.77 ms` (`plan_match`: `464.92 ms`) | `7,536.50 ms` (`PASS`) |
| **Direct Read-Only `RO` Probe `19-12-2026`** (`.stage1_ro`) | `1,003.72 ms` (`TLSv1.3`) | `BEGIN` `227.93–278.13 ms`; `ROLLBACK` `226.57–245.10 ms` | Attempt 1 `users FOR UPDATE`: **`536.09 ms`**; Attempt 2 (cached): `419.55 ms` | Bounded RO probe (`0` writes) |

- Every `EXPLAIN FORMAT='brief'` query plan on `chatzy-step17b-test` remains optimal (`plan_user`: `Point_Get` on `table:users, clustered index:PRIMARY(id)`, `estRows: 1.00`).

### B. TiDB Monitoring / Visibility Check (`19-12-2026`, `<prefix>.stage1_ro`)

- Confirmed TiDB variables: `tidb_txn_mode = pessimistic`, `tidb_enable_prepared_plan_cache = ON`, `tidb_pessimistic_txn_fair_locking = OFF`, `tidb_replica_read = leader`, `innodb_lock_wait_timeout = 50`.
- Visible `INFORMATION_SCHEMA` tables for `.stage1_ro`: `DEADLOCKS`, `PROCESSLIST`, `TIDB_TRX`.
- **`INFORMATION_SCHEMA.SLOW_QUERY` and `INFORMATION_SCHEMA.STATEMENTS_SUMMARY`:** Both denied with **`ER_TABLEACCESS_DENIED_ERROR` (`errno: 1142`)** because least-privilege test roles intentionally hold no `PROCESS`/admin grants (`serverMetrics.available: false`, same constraint on `.stage1_dml`).
- TiDB Cloud Starter Console RU consumption/throttle graphs and network-level metrics are external Web Console telemetry only and cannot be read via SQL.

---

## 3. Evaluation of Potential Causes

| Candidate Factor | Assessment | Supporting Evidence |
|---|---|---|
| **1. `DatabaseAdmission` / Pool Acquisition Overhead** | **Ruled out as cause of `#14`** | `acquiresByLane = { background: 1 }`, `waitMs = 0.33 ms`, `peakWaiting = 0`, `connectionTimeouts = {}`. Pool already held warm connection `C1` from `h.seed()`. |
| **2. Transaction Lock Contention** | **Ruled out** | Single client (`--test-concurrency=1`), empty precheck (`0` prior rows across all 6 tables), synthetic freshly seeded row, `Point_Get` on `PRIMARY(id)`. |
| **3. Serverless Cold Start (Full Dormancy)** | **Unlikely as full cluster wakeup; partial cold plan/region cache applies** | `44` precheck queries + `12` `h.seed()` `INSERT`s + `BEGIN PESSIMISTIC` (`57` statements) executed before `#14`. However, `#14` was the **first un-cached `conn.execute` (`Prepare + Execute`) against `users`**, which adds `~120–320 ms` extra `COM_STMT_PREPARE` latency (`536–708 ms` measured on `19-12-2026`). |
| **4. TiDB Cloud Starter RU Throttling / Shared Serverless Compute or TiKV Tail Latency / WAN Jitter** | **Most likely contributor (`> 3s` single-query spike), exact split UNVERIFIED without Console RU/Latency charts** | `task-5843` (`2026-12-18`) exhibited `~286 ms/query` mean latency across `104` non-timeout SQL calls (~2x slower than `11-12-2026` Stage 1B), and `19-12-2026` Stage 1B re-verification showed tail jumps (`baseline1` `708 ms`, `plan_match` `465 ms`, connect `1,982 ms`) despite optimal `Point_Get` plans. A single >2.5–3s serverless RU/compute stall or WAN retransmission on a two-RTT `Prepare + Execute` exceeds `sqlCall`'s strict `3,000 ms` limit. Exact confirmation of RU throttling vs WAN jitter requires TiDB Cloud Console metrics (`SLOW_QUERY` unavailable due to `errno 1142`). |

---

## 4. Cleanup & Environment Verification After Diagnostics

- New bounded Stage 1B diagnostic (`%TEMP%\chatzy-latency-diagnosis-<run-id>\evidence.json`): `status = PASS`, `outcomeDisposition = PASS_VERIFIED`, `manifestDisposition = CLEARED_VERIFIED`, `fingerprintsVerified = true`, `manifestRemoved = true`, `sqlStatements = 23`.
- Direct `.stage1_ro` probe: `RO_PROBE_CLEAN_EXIT=True` (`0` DML, rolled back `BEGIN PESSIMISTIC`, temporary env cleared).
- Zero unresolved fixture recovery manifests, zero edits to `backend/.env`, `deadline.js`, schemas, or grants, and protected `chatzy-db` untouched.

---

## 5. Recommended Remediation (Without Weakening Production Deadlines)

1. **Check TiDB Cloud Console Metrics for `chatzy-step17b-test`:** Inspect `2026-12-18T02:16Z` in TiDB Cloud Console (**Monitoring -> Request Units, RU Throttling / Quota, SQL Statement P99 Latency, TiKV latency**) to confirm whether Starter free-tier RU exhaustion/throttling or noisy-neighbor serverless compute stalls occurred around `02:16Z`.
2. **Distinguish Harness Cold Setup vs Runtime Under-Deadline Paths (Test-Harness Only):** Note that in `runStage5Validation` (and `runStage3Validation`), `oldRepo.createPending` is test fixture seeding (`Scenario 1` setup), NOT a live Socket/HTTP user command. While keeping production `deadline.js` strictly at `3s / 5s / 8s` (never raising production timeouts blindly), confirm healthy Console latency (`p99 < 1,500 ms`) & available RU headroom before authorizing a retry — and note that warming prepared statements on the pool / verifying connection latency before starting `Scenario 1` removes un-cached `COM_STMT_PREPARE` extra RTT from the critical first `lockUsers` probe, if desired in a separate harness-only change.
3. **Host/Network Stability:** Ensure the workstation has stable non-throttled network connectivity to `[REDACTED_GATEWAY_HOST]` during live verification windows (WAN spikes from ~150 ms to ~286 ms baseline leave less headroom against `3,000 ms` multi-RTT prepared queries).
