# chatZy — Phase 1 Step 1.7B: Stage 4 Safety Sequence & Controlled Offline Concurrency Plan

- **Date:** 2026-12-11 (Asia/Calcutta)
- **Branch / HEAD:** `feature/phase1-step1.6` (`8b0010d16340994ba92b8c1d52c958a2f4faf2ef`)
- **Latest Passed Live Stage:** Stage 3 on disposable `chatzy-step17b-test` (two synthetic students matched, 4 tabs validated ownership conflicts, 3 match lifecycles, zero unexpected timeouts, `386/510` SQL statements, zero leftover rows or manifests)
- **Normal Configuration:** `MATCHMAKING_ENABLED=false` (verified `config.matchmaking.enabled === false`), `backend/.env` unmodified, `3,000 / 5,000 / 8,000 ms` matchmaking deadlines & `DatabaseAdmission` defaults preserved
- **Execution Mode:** **Offline implementation & deterministic WAN-simulated verification ONLY (`0` live TiDB queries, `0` DDL/migrations, `0` Stage 3 live stress probe runs, `0` commits/pushes)**

---

## 1. Authoritative Step 1.7B Sequence & How This Concurrency Harness Fits

Per [STEP1.7B-LIVE-TIDB-TEST-PLAN.md §4–§5](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L114-L149), the approved Step 1.7B progression after Stage 3 is:

1. **Authoritative Next Live Stage — Stage 4: Safety & Admin Moderation (`4` users: `2` participants + `2` admins):**
   - Scope: Concurrent duplicate `safety:report` (`settledConcurrent`), reciprocal `safety:block`, CAS admin `review()`, and `account_suspended` session revocation / socket disconnect.
   - Budget ceiling: **`150` workload / `80` cleanup / `230` total est**, `150 s` deadline (`<= 2` writers, `connectionLimit: 8`).
   - Current status: **Unimplemented in live harness** and **blocked on live DB grants** because `.stage1_dml` currently holds `INSERT, UPDATE, DELETE` only on `users`, `auth_sessions`, and `matches` (not `user_blocks` or `user_reports`).
2. **Stage 5: Controlled Failures, Foundation Live, and Bounded Integration:**
   - Scope: `WRITE_OUTCOME_UNKNOWN` recovery, `/verify-otp` vs suspension deadlock check (`MM-DB-016`), lane saturation (`MM-PERF-010`), `test:foundation:live` (`2` files, `1,600` tracked + `~180` uncounted), and bounded `test:integration` (`5` files / `13` `liveAuth()` harnesses after implementing §5.1 SQL accounting).
3. **Stage 6: Bounded `10`-Client Load Check (`MM-PERF-001` only — requires post-Stage-5 sign-off):**
   - Scope: `10` synthetic users, `<= 10/s` ramp, `600` workload / `200` cleanup / `800` total cap, `600 s` deadline. Live `50 / 100 / 250 / 500`-client tests remain prohibited.

### Sequencing Guarantee

To preserve the prescribed Step 1.7B order without bypassing Stage 4 or Stage 5:
- The controlled `2 / 4 / 8`-user concurrency suite was built strictly as an **offline rehearsal and bottleneck-measurement harness** (`stage: 'concurrency'`, ceiling `CONCURRENCY_LIMITS.maxUsers = 8 < 10`, ceiling `<= 600` workload / `<= 800` total queries).
- **No new live npm script** was added to [backend/package.json](../../backend/package.json#L7-L21) so `test:matchmaking:live` cannot skip Stage 4 Safety & Admin Moderation, and `test:matchmaking:live:stage3:probe` remains unexecuted offline.

---

## 2. Production Admission, Pool & Matchmaking Limits Inspected (Preserved Unmodified)

All production runtime files (`backend/src/db.js`, `backend/src/db-admission.js`, `backend/src/matchmaking/engine.js`, `backend/src/matchmaking/deadline.js`, `backend/src/matchmaking/policy.js`, `backend/src/safety/coordinator.js`) remain **unmodified**.

| Layer / Component | Preserved Production Settings | Concurrency Impact |
|---|---|---|
| **MySQL / TiDB Pool** ([db.js](../../backend/src/db.js)) | `connectionLimit: 8`, `maxIdle: 4`, `idleTimeout: 60000`, `enableKeepAlive: true`, `timezone: 'Z'` | Pool headroom stayed sufficient (`peakActiveConnections <= 4 / 8`) under `2–8` users because admission throttled concurrency upstream. |
| **`DatabaseAdmission`** ([db-admission.js](../../backend/src/db-admission.js)) | `authentication`: `2` slots / `32` queue / `250 ms` wait<br>`foreground`: `2` slots / `32` queue / `250 ms` wait<br>`background`: `2` slots / `16` queue / `250 ms` wait<br>`critical-interactive`: `1` slot / `32` queue / `1000 ms` wait<br>`critical-maintenance`: `1` slot / `32` queue / `1000 ms` wait<br>`connectionTimeoutMs: 3000` ms | Primary upstream gatekeeper: `> 2` concurrent operations holding a lane for `> 125–250 ms` (e.g., over WAN latency) shed load cleanly via `DB_ADMISSION_TIMEOUT`. |
| **Matchmaking & Safety Deadlines** ([deadline.js](../../backend/src/matchmaking/deadline.js#L18-L36)) | `repoSqlTimeoutMs: 3,000 ms`; reservation lease & `SafetyCoordinator` `settleTimeoutMs`: `5,000 ms`; overall operation deadline: `8,000 ms`; `POLICY.reservationWorkers = 4` | Under WAN DB RTT, `4` concurrent reservation workers contend for `2` `background` slots (`250 ms` wait), trading activation latency/retries for safety. |

---

## 3. Offline Concurrency Harness Architecture & Files Changed

| File | Role |
|---|---|
| [backend/tests/helpers/matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js#L57-L1607) | Exports `CONCURRENCY_LIMITS`, `summarizeLatencyMs()`, `stage: 'concurrency'` isolation & Stage 3 SQL allowlist enforcement, pre-dispatch `manifest.matches` persistence, non-invasive harness-local instrumentation (`admissionDiagnostics()`, `dbQueryDiagnostics()`, `poolDiagnostics()`), and `CONCURRENCY_WORKLOAD_BUDGET_EXCEEDED` / `CONCURRENCY_CLEANUP_BUDGET_EXCEEDED` recovery handling. |
| [backend/tests/helpers/matchmaking-concurrency.js](../../backend/tests/helpers/matchmaking-concurrency.js#L1-L422) | Implements `runConcurrencyScenario(h, { mode: 'paced' \| 'burst', settleTimeoutMs, leaveActiveMatches })` for batch sizes `2`, `4`, and `8`, measuring all 7 required metrics and separating expected overload rejections from unexpected/invariant failures. |
| [backend/tests/matchmaking-concurrency.test.js](../../backend/tests/matchmaking-concurrency.test.js#L1-L408) | Four deterministic offline tests with simulated WAN DB latency (`createSimulatedWanDb`), verifying preserved bounds, `2/4/8` paced batches, `4/8` burst batches + negative invariant injection, and workload budget exhaustion with exact-ID cleanup reserve. |

### Expected Overload vs. Unexpected Failure Classification

Implemented in [`classifyConnectFailure()`](../../backend/tests/helpers/matchmaking-concurrency.js#L29-L47) and [`classifyAckOutcome()`](../../backend/tests/helpers/matchmaking-concurrency.js#L49-L57):

- **Expected Overload / Contention (`PASS_WITH_EXPECTED_OVERLOAD` when `unexpectedFailureCount === 0`):**
  - Socket connect: `hadDbAdmissionTimeout`, `hadAuthAdmissionTimeout`, `hadDbOperationTimeout`, or socket reason in `{ AUTH_REQUIRED_OR_ADMISSION_FAILURE, CLIENT_CONNECT_TIMEOUT, io_server_disconnect, server_namespace_disconnect }`.
  - Matchmaking / runtime acks: `{ SERVICE_UNAVAILABLE, BUSY, RATE_LIMIT_EXCEEDED, OWNERSHIP_CONFLICT, ALREADY_MATCHED, QUEUE_FULL, STALE_MATCH, ALREADY_ENDED }` and admission/operation timeout counters reported cleanly by `DatabaseAdmission`.
- **Unexpected Failures (`FAIL`):**
  - Any `500` / `INTERNAL` error, unhandled socket error or invalid payload (`non-UUIDv4 matchId`, self-match, duplicate active match for the same `userId`), unexpected leave rejection, `engine.assertInvariants()` failure, or cleanup / fingerprint verification failure.

---

## 4. Measured Offline Concurrency Telemetry (`822/822` Backend Suite PASS)

### A. Paced Mode (`2, 4, 8` Synthetic Users — Simulated WAN Profile: `55 ms` reads, `85 ms` locks/writes)

Observed verbatim from `CONCURRENCY_PACED_TELEMETRY` during `npm --prefix backend test` (`822/822 PASS, 0 fail`):

| Metric | `2` Users (`paced`) | `4` Users (`paced`) | `8` Users (`paced`) |
|---|---:|---:|---:|
| **Elapsed Time** | `7,599.98 ms` | `12,583.55 ms` | `21,360.50 ms` |
| **Socket Connects** | `2/2` (`100%`) | `4/4` (`100%`) | `8/8` (`100%`) |
| **Connect Duration (p50 / p95)** | `579.08 / 653.42 ms` | `576.20 / 580.06 ms` | `568.01 / 570.37 ms` |
| **Admission Acquires / Overload Rate** | `28` / `0%` (`0` TO) | `53` / `0%` (`0` TO) | `91` / `1.10%` (`1` FG adm TO, `1` BG op TO) |
| **Peak Admission Waiters (`auth / fg / bg`)** | `0 / 0 / 0` | `0 / 0 / 0` | `0 / 0 / 0` (`fg` wait max `264.40 ms`) |
| **Joins Attempted / Accepted / Expected Rejects** | `2 / 2 / 0` | `4 / 4 / 0` | `8 / 4 / 4` (`SERVICE_UNAVAILABLE`) |
| **Matches Found & Published (of Accepted Pairs)** | `1/1` (`100%`) | `2/2` (`100%`) | `2/2` (`100%`) |
| **Match Activation Latency (p50 / p95)** | `3,013.49 / 3,013.49 ms` | `4,155.12 / 4,873.35 ms` | `9,401.13 / 9,682.82 ms` |
| **Reservations Started / Published / Recoveries** | `1 / 1 / 1` | `2 / 2 / 2` | `4 / 2 / 4` (`2` aborted/expired) |
| **SQL Statements (`pre + work + clean = total / cap`)** | `44 + 103 + 31 = 178 / 370` | `44 + 178 + 43 = 265 / 490` | `44 + 276 + 65 = 385 / 770` |
| **DB Query Latency (p50 / p95 / max)** | `69.37 / 95.79 / 376.84 ms` | `92.13 / 122.80 / 778.23 ms` | `92.70 / 96.38 / 1,060.77 ms` |
| **Pool Active Peak / Limit (Wait Max)** | `2 / 8` (`0.10 ms`) | `3 / 8` (`0.10 ms`) | `4 / 8` (`0.13 ms`) |
| **Exact Cleanup & Invariants** | `PASS` (`0` rows, intact) | `PASS` (`0` rows, intact) | `PASS` (`0` rows, intact) |
| **Classification Verdict** | **`PASS`** (`0` / `0`) | **`PASS`** (`0` / `0`) | **`PASS_WITH_EXPECTED_OVERLOAD`** (`5` exp / `0` unexp) |

### B. Burst Mode (`4, 8` Simultaneous Users — Simulated WAN Profile: `75 ms` reads, `100 ms` locks/writes)

Observed verbatim from `CONCURRENCY_BURST_TELEMETRY`:

| Metric | `4` Users (`burst`) | `8` Users (`burst`) |
|---|---:|---:|
| **Elapsed Time** | `9,567.35 ms` | `11,722.48 ms` |
| **Socket Connects** | `2/4` (`50.0%`; `2` `io_server_disconnect`) | `3/8` (`37.5%`; `5` `io_server_disconnect`) |
| **Connect Duration (p50 / p95)** | `734.46 / 1,175.64 ms` | `1,153.94 / 1,840.01 ms` |
| **Admission Acquires / Overload Rate** | `36` / `5.56%` (`2` FG adm TO) | `54` / `11.11%` (`6` FG adm TO) |
| **Peak Admission Waiters (`auth / fg`)** | `1 / 1` (`fg` wait p95 `252.03 ms`) | `5 / 5` (`auth` p95 `248.20 ms`, `fg` p95 `264.10 ms`) |
| **Joins Attempted / Accepted / Expected Rejects** | `2 / 2 / 0` | `3 / 2 / 1` (`SERVICE_UNAVAILABLE`) |
| **Matches Found & Published (of Accepted Pairs)** | `1/1` (`100%`) | `1/1` (`100%`) |
| **Match Activation Latency (p50 / p95)** | `3,447.84 / 3,447.84 ms` | `3,440.38 / 3,440.38 ms` |
| **SQL Statements (`pre + work + clean = total / cap`)** | `44 + 113 + 41 = 198 / 490` | `44 + 138 + 61 = 243 / 770` |
| **DB Query Latency (p50 / p95 / max)** | `77.86 / 111.63 / 439.60 ms` | `78.37 / 110.98 / 437.35 ms` |
| **Pool Active Peak / Limit** | `4 / 8` (`wait max 0.09 ms`) | `4 / 8` (`wait max 0.97 ms`) |
| **Exact Cleanup & Invariants** | `PASS` (`0` rows, intact) | `PASS` (`0` rows, intact) |
| **Classification Verdict** | **`PASS_WITH_EXPECTED_OVERLOAD`** (`2` exp / `0` unexp) | **`PASS_WITH_EXPECTED_OVERLOAD`** (`6` exp / `0` unexp) |

- **Negative Classification Verification (`matchmaking-concurrency.test.js` Test 3):** Injecting a synthetic `'INVARIANT_FAILURE'` condition inside the burst classification harness sets `verdict: 'FAIL'`, `unexpectedFailureCount >= 1`, and `invariantsIntact: false`.
- **Budget Exhaustion & Cleanup Reserve Verification (`matchmaking-concurrency.test.js` Test 4):** Exhausting `workloadLimit: 24` on an `8`-user handle raises `CONCURRENCY_WORKLOAD_BUDGET_EXCEEDED`, stops further workload SQL, executes exact-ID cleanup via the reserved `cleanupLimit`, leaves `0` fixture rows, verifies `fingerprintsVerified: true`, and removes the manifest (`TEMP_MANIFESTS=0`).

### C. Identified Architectural Bottlenecks

1. **Ingress Admission Bottleneck (`2` `authentication` + `2` `foreground` slots / `250 ms` wait):** Under simultaneous handshakes (`4`- and `8`-user bursts with `75 ms` read WAN latency), `SocketGateway` admission timeouts reject `50%` (`4`-burst) and `62.5%` (`8`-burst) of simultaneous connect attempts cleanly via `DB_ADMISSION_TIMEOUT` (`fg` p95 wait `252–264 ms`), before `pool.connectionLimit = 8` (peak `4`) is saturated.
2. **Background Worker Contention (`POLICY.reservationWorkers = 4` vs `2` `background` slots / `250 ms` wait):** With `8` paced users submitting `4` pairs quickly (`55 ms` read / `85 ms` lock/write), `4` concurrent reservation workers outnumber `2` `background` admission slots. This triggers `1` `DB_OPERATION_TIMEOUT` (`background`), temporary engine outage/recovery (`recoveriesOrAborts: 4`, `2` aborted reservations, `4` expected `match_join:SERVICE_UNAVAILABLE` rejections during recovery), and `9.40–9.68 s` match activation for the `2` published pairs — without violating a single state or DB invariant.

---

## 5. Concurrency Budgets (`CONCURRENCY_LIMITS`), Cost Safeguards & RU Caveat

Configured in [matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js#L57-L72) and enforced deterministically by `matchmakingLive({ stage: 'concurrency' })`:

| Control | Value | Purpose |
|---|---:|---|
| **`maxUsers`** | **`8`** | Strictly below Stage 6's `10`-client cap (`CONCURRENCY_CONFIGURATION_INVALID` if `userCount > 8`). |
| **`precheckQueries`** | **`50`** | Empty-database `PRECHECK_SQL` (`EXISTS(... LIMIT 1)`), schema checks, initial `beforeFingerprint` (`44` used). |
| **`workloadQueriesByBatch`** | **`2 -> 160`, `4 -> 280`, `8 -> 560`** | Calibrated from observed offline usage (`103`, `178`, `276` paced) with bounded retry headroom (`maxWorkloadQueries: 600`). |
| **`cleanupQueries`** | **`160`** (`maxCleanupQueries: 200`) | Dedicated reserve exclusively for exact-ID `reconcilePending`, `DELETE` cleanup, `COUNT(*)`, `PRECHECK_SQL`, and `afterFingerprint` even when workload hits cap. |
| **`maxTotalQueries`** | **`800`** | Never exceeds Stage 6's `800`-statement ceiling (`370`, `490`, `770` per batch; `560 + 50 + 160 = 770 <= 800`). |
| **Deadlines & Timeouts** | Connect `30,000 ms`, helper SQL `15,000 ms`, workload `180,000 ms`, cleanup `60,000 ms`, repo `3,000 / 5,000 / 8,000 ms` | Preserves all production matchmaking and safety timeouts verbatim. |
| **Cleanup & Manifests** | Manifest-before-write + `cleanupStage = 'delete'` allowlist | Retains manifest (`FIXTURE_RECOVERY_REQUIRED` -> `CONCURRENCY_UNCERTAIN_STATE_RETAINED` / `CONCURRENCY_CLEANUP_BUDGET_EXCEEDED`) on any uncertain write or failed cleanup. |

**SQL Counts vs. TiDB Request Units (RUs):** Local statement caps (`CONCURRENCY_LIMITS`) prevent runaway loops; they do **not** bound TiDB Cloud RU billing, which depends on transactional lock contention, retries, TLS connection churn, metadata introspection, and index/row reads. TiDB Cloud Starter `$0` spending limits and RU quota checks remain mandatory before any live execution.

---

## 6. Offline Verification Summary (Latest Run)

| Verification Check | Command | Observed Result |
|---|---|---|
| Clean module import check | `node -e "import('./backend/tests/helpers/matchmaking-live.js').then(() => import('./backend/tests/helpers/matchmaking-concurrency.js')).then(() => console.log('IMPORT_OK'))"` | **Exit `0` (`IMPORT_OK`)** |
| Complete backend unit suite | `npm --prefix backend test` | **Exit `0` — `822/822 PASS`** (`0` fail, `0` cancelled, `0` skipped, `64,925.89 ms`) |
| Production code & `.env` diff check | `git diff -- backend/src/ backend/.env` | Zero edits from this task (`db.js`, `db-admission.js`, `engine.js`, `deadline.js`, `safety/coordinator.js`, `backend/.env` untouched; pre-existing Step 1.7B remediation diffs in `config.js` / `database-preflight.js` preserved) |
| Diff hygiene & leftover manifests | `git diff --check`; `$env:TEMP\chatzy-*fixtures*.json` | **Exit `0`**, **`TEMP_MANIFESTS=0`** |

---

## 7. Prerequisites Before Any Future Live Database Execution

1. **Immediate Next Authorized Step — Implement & Execute Stage 4 Safety & Admin Moderation (`4` users):**
   - Implement Stage 4 safety/block/report/admin-review scenarios using synthetic users/admins, verify offline mocked tests, verify `$0` TiDB Cloud Starter spending cap, and grant `.stage1_dml` **only**:
     ```sql
     GRANT INSERT, UPDATE, DELETE ON `chatzy`.`user_blocks` TO '<prefix>.stage1_dml'@'%';
     GRANT INSERT, UPDATE, DELETE ON `chatzy`.`user_reports` TO '<prefix>.stage1_dml'@'%';
     ```
2. **Stage 5 Failure / Deadlock / Bounded Integration Progression:**
   - Complete Stage 5 controlled failures (`MM-PERF-010`, `MM-DB-016`, `WRITE_OUTCOME_UNKNOWN`), run `test:foundation:live` (`2` files serially), and implement §5.1 SQL metering before running `test:integration`.
3. **Prerequisites for Live Multi-User Concurrency or Stage 6 (`<= 10` clients):**
   - Obtain separate explicit operator sign-off after Stages 4–5 pass cleanly with `0` manifests and empty DB verification.
   - Verify free RU headroom and TiDB Cloud Starter `$0` spending cap before each batch.
   - **Expectation for burst traffic:** Without altering production `2`-slot / `250 ms` admission settings, paced client arrival (`<= 2` handshakes / WAN RTT) is required for `100%` socket connect success over Singapore WAN; burst arrival (`4–8` simultaneous connects) is expected to produce cleanly classified `DB_ADMISSION_TIMEOUT` load-shedding rather than crashes. Any decision to tune `authentication`/`background` admission slots for WAN RTT requires a separate architectural review rather than test relaxation.
