# Phase 1 Step 1.7B — Stage 5 Test-Harness Prepared-Statement Warmup Report

- **Date:** 2026-12-19
- **Mode:** Strictly offline test-harness improvement and verification (zero live TiDB connections executed).
**Preserved baselines:** Production `3,000 ms` SQL timeout / `5,000 ms` reservation / `8,000 ms` operation deadlines (`backend/src/matchmaking/deadline.js`, `backend/src/matchmaking/repository.js`), `DatabaseAdmission` (`backend/src/db-admission.js`), `backend/.env`, database grants/schemas, protected `chatzy-db` exclusion, and `MATCHMAKING_ENABLED=false` remain untouched.

---

## 1. Purpose & Design Summary

Following [STEP1.7B-STAGE5-FAILURE-DIAGNOSTIC.md](STEP1.7B-STAGE5-FAILURE-DIAGNOSTIC.md), the first `MatchmakingRepository.createPending()` call in Stage 5 Scenario 1 (query `#14`, `lockUsers` `SELECT ... FROM users WHERE id=? FOR UPDATE`) suffered the two-RTT cold-prepare penalty (`COM_STMT_PREPARE` + `COM_STMT_EXECUTE`) inside a single `3,000 ms` `sqlCall` budget on a newly warmed TCP connection (`C1`) opened by `h.seed()`.

To eliminate cold binary-protocol `COM_STMT_PREPARE` RTT overhead before Scenario 1 fixture setup without modifying production timeouts or production code, a non-mutating, target-guarded warmup step was added solely to the Stage 5 test harness (`runStage5Validation`).

---

## 2. Exact Files Changed (This Task)

1. `backend/tests/helpers/matchmaking-live.js`
   - Added `warmupQueries: 12` to `STAGE5_LIMITS` while keeping `precheckQueries: 50`, `workloadQueries: 650`, `cleanupQueries: 140`, `totalQueries: 840`, `repoSqlTimeoutMs: 3000`, `repoOperationDeadlineMs: 8000`, and `helperSqlTimeoutMs: 15000` unchanged.
   - Added `isAllowedStage5WarmupSql(statement, values, context)`: read-only SQL allowlist permitting only `BEGIN PESSIMISTIC`, `ROLLBACK`, `SELECT 1 AS ok`, and the exact 6 parameterized `SELECT ... FOR UPDATE` probes matching `MatchmakingRepository.createPending()` / `lockedMatch()` strictly bound to owned fixture `users`, `sessions`, probe UUIDs (`probeIds`), and active test `deploymentId` (explicitly rejecting DML, DDL, `COMMIT`, unowned IDs, missing `deploymentId`, comments/multiple statements, and `LIMIT 10001`).
   - Added `executeStage5WarmupSequence({ targetProof, db, getConnection, statements, context, timeoutMs })`: enforces `assertApprovedDisposableTargetProof(targetProof, db)` and `isAllowedStage5WarmupSql(...)` **before** acquiring a pool connection, enforces `assertStrictTlsConnection(conn)` immediately on acquisition, runs each statement under `STAGE5_LIMITS.helperSqlTimeoutMs` (`15000 ms`), and destroys/closes the connection on any failure without issuing extra SQL or returning a tainted connection to the pool.
   - Added `h.warmupPreparedStatements(warmOptions)` on the `stage5` harness handle and called `await h.warmupPreparedStatements()` immediately after `await h.seed()` in `runStage5Validation(h)`. It acquires one pooled connection (reusing `C1` created by `h.seed()`), executes an 8-statement rolled-back sequence (`BEGIN PESSIMISTIC`, 6 `conn.execute` `SELECT ... FOR UPDATE` queries for `users`, `auth_sessions`, `matches(creation_key)`, `matches(deployment_id/status)`, `user_blocks`, and `matches(id/deployment_id)`, followed by `ROLLBACK`), and releases `C1` cleanly back to `rawPool`.
   - Updated `authorizeAndCountSql`, `metrics()`, `receipt`, and `executeLiveStage` failure reporting so warmup SQL increments `state.warmupQueries` and `state.queries` (hence `totalQueries`), **never** increments `state.workloadQueries`, is bounded by `warmupLimit` (`12`) via `STAGE5_WARMUP_BUDGET_EXCEEDED`, and together with `precheckQueries + state.workloadQueries` cannot erode `cleanupLimit` (`140`) or breach `totalQueries` (`840`).
2. `backend/tests/matchmaking-stage5-harness.test.js`
   - Updated full offline Stage 5 assertions and `STAGE5_MOCK_RECEIPT` logging to verify `warmupQueries === 8`, `limits.warmupQueries === 12`, and `precheckQueries + warmupQueries + workloadQueries + cleanupQueries === totalQueries <= 840`.
   - Added offline regression suite `Stage 5 prepared-statement warmup: blocks protected targets/forged proofs, excludes warmup from workloadQueries, and honors total cap` covering:
     - `isAllowedStage5WarmupSql` acceptance and fail-closed rejection (DML, `COMMIT`, foreign IDs, missing `deploymentId`).
     - Refusal of protected database hosts/credentials via `executeLiveStage`, forged `targetProof` (`TEST_DB_TARGET_UNVERIFIED`), swapped protected `db` against valid disposable proof (`TEST_DB_TARGET_MISMATCH`), and unencrypted/unauthorized TLS (`TLS_NOT_VERIFIED`) with zero pool connections and zero SQL executed.
     - Verification that `warmupPreparedStatements` uses `query` only for `BEGIN PESSIMISTIC` / `ROLLBACK` and `execute` with `helperSqlTimeoutMs` (`15000 ms`) for the 6 `SELECT ... FOR UPDATE` queries, leaves `workloadQueries` unchanged (`12`), accounts all 8 warmup queries in `totalQueries`, and leaves production repository deadlines untouched (`3000 ms` SQL / `8000 ms` operation).
     - Verification of `STAGE5_SQL_NOT_APPROVED` rejection, `STAGE5_WARMUP_BUDGET_EXCEEDED` enforcement at `warmupLimit`, combined pre-cleanup cap enforcement (`precheck + warmup + workload <= total - cleanup`), and intact `140`-query cleanup reserve with zero leftover rows/manifests.
3. `docs/reviews/STEP1.7B-STAGE5-WARMUP-REPORT.md` (this report).

No changes were made in this task to `backend/.env`, `backend/src/**`, migrations, schemas, or database grants.

---

## 3. SQL Budget Accounting Verification (Mocked Offline Stage 5 Run)

Measured from `STAGE5_MOCK_RECEIPT` during `npm --prefix backend test`:

| Counter | Value | Cap | Notes |
|---|---:|---:|---|
| `precheckQueries` | 44 | 50 | Gate 0 connection identity, txn/collation, empty precheck, schema & fingerprint |
| `warmupQueries` | 8 | 12 | Non-mutating `BEGIN PESSIMISTIC` + 6 `SELECT ... FOR UPDATE` + `ROLLBACK` |
| `workloadQueries` | 531 | 650 | Stage 5 workload only (excludes warmup) |
| `cleanupQueries` | 69 | 140 | Exact-ID deletes, count checks, post-verify, fingerprint |
| `totalQueries` | 652 | 840 | Exact sum: `44 + 8 + 531 + 69 = 652` |

Non-cleanup total budget check: `precheckQueries + state.warmupQueries + state.workloadQueries < totalLimit - cleanupLimit` (`50 + 650 = 700`), preserving the full `140`-statement cleanup reserve inside the `840` Stage 5 total cap.

---

## 4. Offline Verification Results

- **Syntax checks:**
  - `node --check backend/tests/helpers/matchmaking-live.js` -> PASS
  - `node --check backend/tests/matchmaking-stage5-harness.test.js` -> PASS
- **Targeted Stage 5 & Step 1.7B safety suites:**
  - `node --test backend/tests/matchmaking-stage5-harness.test.js backend/tests/step17b-safety-remediation.test.js` -> **28/28 PASS** (`0` fail, `0` skip)
- **Full offline backend suite:**
  - `npm --prefix backend test` -> **832/832 PASS** (`0` fail, `0` skip, `65,288.42 ms`)
- **Live Stage 5 default skip verification:**
  - `npm --prefix backend run test:matchmaking:live:stage5` -> **0 fail, 1 skipped** (`STAGE5_SKIP_EXIT=0`, requires opt-in flags)
- **Hygiene & cleanup state:**
  - `git diff --check` -> exit `0`
  - Temp fixture recovery manifests (`chatzy-matchmaking-fixtures-*.json`): `0`

---

## 5. Remaining Risks

1. **Per-connection client cache scope:** `mysql2` caches prepared statements per physical `Connection` object. Warming `C1` prepares Scenario 1's sequential `oldRepo` queries on `C1`, whereas any newly opened concurrent connections (`C2..Cn`) created later under parallel Stage 5 load will still perform `COM_STMT_PREPARE` once on their first execution of a statement (and write `INSERT INTO matches` is intentionally not executed during read-only warmup, so its first execution still prepares once).
2. **TiDB Cloud Starter latency/throttling variance:** Because production `sqlCall` (`3,000 ms`) and `withDeadline` (`8,000 ms`) are intentionally preserved, transient multi-second TiDB Starter serverless compute wakeups, RU throttling, or network stalls exceeding `3,000 ms` on a single query (including a warm `COM_STMT_EXECUTE` or `COM_STMT_PREPARE` for write SQL or secondary connections) can still legitimately raise `DB_OPERATION_TIMEOUT`.
3. **Offline validation scope:** Offline tests verify warmup sequencing, target-proof enforcement, TLS checks, budget separation, and mock `execute`/`query` dispatch, but real TiDB binary-protocol prepared-statement latency improvement can only be observed in a separately authorized live Stage 5 execution.
