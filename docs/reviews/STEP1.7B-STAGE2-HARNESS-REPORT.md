# chatZy — Phase 1 Step 1.7B: Stage 2 Matchmaking Live Harness Report

- **Date:** 2026-12-11 (Asia/Calcutta)
- **Branch / HEAD:** `feature/phase1-step1.6` (`8b0010d16340994ba92b8c1d52c958a2f4faf2ef`)
- **Normal App Configuration:** `MATCHMAKING_ENABLED=false` (`backend/.env`, protected `chatzy-db`, and `3,000 / 5,000 / 8,000 ms` safety deadlines preserved untouched)
- **Execution Mode During This Task:** **Offline implementation and mocked DB verification ONLY (`0` live TiDB queries, `0` DDL/migrations, `0` commits)**

---

## 1. Implementation Summary

Implemented the missing `test:matchmaking:live` entrypoint starting with **Stage 2 (`1` synthetic user, `2` browser tabs / sessions)** using existing disposable DB isolation, preflight verification, runtime composition, and exact-ID cleanup patterns:

| File | Role |
|---|---|
| [backend/package.json](../../backend/package.json#L15-L18) | Adds `"test:matchmaking:live": "node --test --test-concurrency=1 tests/matchmaking-live/*.test.js"` without affecting `npm test` (`tests/*.test.js`). |
| [matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js) | Core Stage 2+ live test harness (`STAGE2_LIMITS`, `isAllowedStage2WorkloadSql`, `matchmakingLive`, `runStage2Validation`). |
| [stage2.test.js](../../backend/tests/matchmaking-live/stage2.test.js#L1-L16) | Opt-in live Stage 2 test file guarded by `skip: process.env.CHATZY_MATCHMAKING_LIVE !== '1'`, ensuring `cleanup()` runs in `catch` even on mid-test failures. |
| [matchmaking-live-harness.test.js](../../backend/tests/matchmaking-live-harness.test.js#L1-L629) | Offline unit & mocked-DB integration suite verifying full Stage 2 flows, concurrent `match:join` contention, fail-closed target/TLS guards, SQL allowlists, budget/deadline exhaustion, and uncertain-outcome manifest retention. |

### Key Safety & Isolation Controls Built Into `matchmakingLive()`

1. **Zero Premature Config / `.env` Import:** `matchmakingLive()` requires `CHATZY_MATCHMAKING_LIVE === '1'`, validates `resolveIsolatedTestDbConfig()` and `assertApprovedDisposableTargetProof()`, checks `assertNoFixtureRecovery()`, applies `applySanitizedProcessEnv()` with ephemeral 64-char hex `JWT_SECRET`/`OTP_HMAC_KEY` and synthetic domain `stage2-${runId}.test`, and only then dynamically imports `src/matchmaking/runtime.js` and `src/db.js`. Importing `matchmaking-live.js` alone never triggers `dotenv.config()` or `src/config.js`.
2. **Pre-Run Empty-Target & Schema Gate:** Reuses `verifiedConnection()` (strict TLS `encrypted === true && authorized === true`, `TiDB`, `tidb_txn_mode = pessimistic`, `ascii_bin`), runs bounded `PRECHECK_SQL` (`EXISTS(... LIMIT 1)` across all 6 tables -> aborts `FIXTURE_TARGET_NOT_EMPTY` before any `LIMIT 10001` fingerprint scan), runs `inspectDatabase(..., { requireEmpty: true })`, verifies all 3 matchmaking tables exist, and records `beforeFingerprint`.
3. **Manifest-Before-Write & Strict TLS Pool Wrapper:** Writes `os.tmpdir()/chatzy-matchmaking-fixtures-${runId}.json` (`flag: 'wx'`, `mode: 0o600`, zero secrets) before seeding synthetic user/session rows. Wraps `mysql2` connections (`toMysqlConnectionOptions` + `connectionLimit: 8`, `connectTimeout: 30000`) to re-verify `stream.encrypted && stream.authorized` on every connection acquisition and track peak active leases (`<= 8`).
4. **Separate Stage-Scoped SQL Allowlists:**
   - **Workload (`!state.cleanup`):** `isAllowedStage2WorkloadSql()` blocks DDL (`CREATE`/`ALTER`/`DROP`/`TRUNCATE`), `GRANT`/`REVOKE`, SQL comments, multi-statement `;`, `INTO OUTFILE`/`SLEEP`, `LIMIT 10001`, unapproved SQL templates, and unowned user/session/domain/deploymentId parameters.
   - **Cleanup (`state.cleanup`):** Reuses `isAllowedCleanupSql()` (`foundation-live.js`) across `reconcile`, `delete`, and `verify` stages, scoping every `DELETE` and `SELECT COUNT(*)` strictly to owned manifest IDs and gating `DELETE FROM verification_otps` on `manifest.otps` so minimal `.stage1_dml` grants (`users` and `auth_sessions` only) are respected cleanly.
5. **Reconciled Teardown & Uncertain-Outcome Retention:** Composes `createMatchmakingRuntime({ enabled: true, pool: trackedPool, closePool: false, ... })`, disconnects test clients cleanly, calls `runtime.shutdown({ timeoutMs: 5000 })`, runs bounded `coordinator.reconcilePending()` / `sessions.reconcilePending()` inside the separate cleanup reserve if any unknown outcomes exist, refuses to delete the recovery manifest if `unknown > 0` or shutdown failed to drain (`STAGE2_UNCERTAIN_STATE_RETAINED`), verifies exact-ID deletes (`remaining === 0`), confirms `PRECHECK_SQL` empty state and `afterFingerprint === beforeFingerprint`, and only then unlinks `manifestPath` and closes `rawPool` / `sharedPool`.

---

## 2. Stage 2 Validation Scenarios & Mocked SQL Accounting

`runStage2Validation()` exercises the exact Stage 2 scenarios (`1` synthetic user, `2` tabs):

1. `runtime.start()` (`verifyEnabledSchema`, startup epoch recovery scan, `engine.boot` health probe) + `GET /api/health` (`availability: 'READY'`).
2. `CandidateReader.eligibility()` on the seeded synthetic session + unauthenticated (`tok: null`) and unseeded unknown-session JWT Socket.IO rejection checks.
3. Primary & secondary authenticated tabs connected over Socket.IO (`IDLE`, `ownership: 'none'`) -> primary `match:join` (`JOINED`, `QUEUED`, `ownership: 'self'`) -> secondary `match:join` (`OWNERSHIP_CONFLICT`) -> primary `match:cancel` (`CANCELLED`, `IDLE`, `ownership: 'none'`) -> primary `match:leave` (`{ searchId: null, matchId: null }`, `LEFT`). *(Plus standalone mocked concurrency test racing primary and secondary `match:join` with `Promise.all`.)*
4. `POST /api/auth/logout` revoking the primary session (`200`, socket disconnected with `session_revoked`, `GET /api/auth/me` `401`, reconnect rejected) while keeping the independent secondary session functional (`match:status` -> `STATE`).
5. Engine invariants (`assertInvariants()`), bounded peak pool leases (`<= 8`), clean shutdown, exact-ID deletion, and fingerprint equality verification.

### Measured Mocked Query Counts vs Configured Stage 2 Ceilings

The earlier pre-implementation table in [STEP1.7B-LIVE-TIDB-TEST-PLAN.md](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L135) estimated `40` workload + `40` cleanup statements (`80` total) before `runtime.start()` and `SocketGateway`/`MatchingEngine` SQL paths were measured together. Direct inspection showed `verifyEnabledSchema()` alone runs `24` SQL statements (`runtime.start()` = `26` SQL), every `SocketGateway` command triggers `inspectSession` (`1`) + `currentEligibility` (`4`) = `5` SQL, and precheck/post-verify schema+digest fingerprinting executes `44` / `19` SQL. `STAGE2_LIMITS` calibrates explicit metered caps cleanly across all three phases:

| Phase | Measured Mocked Stage 2 Run | Configured Hard Cap (`STAGE2_LIMITS`) | Deadline / Timeouts Preserved |
|---|---:|---:|---|
| **Precheck** (`verifiedConnection` + `PRECHECK_SQL` + `inspectDatabase` + `beforeFingerprint`) | **`44`** | **`50`** | `30,000 ms` connect / `15,000 ms` helper SQL |
| **Workload** (`seed` + `runtime.start` + Stage 2 scenarios + `/api/auth/logout`) | **`75`** | **`90`** | **`60,000 ms`** execution cap; repository **`3,000 / 5,000 / 8,000 ms`** intact |
| **Cleanup & Verify** (reconcile + exact-ID deletes + `COUNT(*)` + `PRECHECK_SQL` + `afterFingerprint`) | **`26`** | **`60`** | **`30,000 ms`** cleanup cap / `15,000 ms` helper SQL |
| **Grand Total (100% Metered)** | **`145`** | **`200`** | Zero unmetered SQL queries |

### SQL Statement Counts vs TiDB Cloud Request Units (RUs)

- **Statement counts do NOT bound TiDB RU consumption or billing:** A `SHOW COLUMNS` / `INFORMATION_SCHEMA` metadata query (`verifyEnabledSchema`, `inspectDatabase`, `databaseFingerprint`), pessimistic `FOR UPDATE` lock acquisition/contention, or table scan consumes different RUs than a single-row indexed `SELECT 1`.
- Client-side statement caps (`50 / 90 / 60`, `200` total) act solely as deterministic runaway-loop fuses inside external TiDB Cloud Starter console spending/RU alerts.

---

## 3. Offline Verification Results

| Check | Command | Observed Result |
|---|---|---|
| Syntax check | `node --check` on `matchmaking-live.js`, `stage2.test.js`, `matchmaking-live-harness.test.js` | **Exit `0`** |
| Targeted Stage 2 offline & skip tests | `node --test --test-timeout=5000 backend/tests/matchmaking-live-harness.test.js backend/tests/matchmaking-live/stage2.test.js` | **6/6 PASS**, **1 skipped** (`stage2.test.js` without `CHATZY_MATCHMAKING_LIVE=1`), `0` fail |
| Clean import isolation check | Subprocess `node --input-type=module` without `JWT_SECRET` / `unit-env.js` | **Exit `0`** — fails cleanly with `MATCHMAKING_LIVE_OPT_IN_REQUIRED` without touching `.env` or `config.js` |
| Complete offline backend unit suite | `npm --prefix backend test` | **812/812 PASS** (`0` fail, `0` cancelled, `0` skipped) |
| Diff hygiene & state preservation | `git diff --check`, `Get-ChildItem $env:TEMP -Filter "chatzy-*fixtures*.json"`, `backend/.env`, `deadline.js` | `DIFF_CHECK_OK`; `temp_manifests=0`; `MATCHMAKING_ENABLED` unset/defaulting `false`; `DB_SSL=true`; `3,000 / 5,000 / 8,000 ms` preserved |

- `test:integration` and `test:foundation:live` were **not executed**.
- `test:matchmaking:live` was **not executed against live TiDB**.

---

## 4. Remaining Risks & Exact Prerequisites Before Live Stage 2 Execution

### Remaining Risks & Scope Boundaries
1. **Stage 2 Scope Only (`users` & `auth_sessions`):** Stages 3–6 (2-user pairing/room activation, concurrent blocks/reports, admin reviews, failure/suspension checks, 10-client bounded check) are **not** yet implemented under `tests/matchmaking-live/`. Live execution of Stages 3–6 will also require `.stage1_dml` grants on `chatzy.matches`, `chatzy.user_blocks`, and `chatzy.user_reports` (currently `.stage1_dml` holds DML grants strictly on `users` and `auth_sessions` per Stage 1C).
2. **Cold TLS Connect Latency vs `8,000 ms` Operation Deadline:** Stage 1B measured Singapore WAN cold connection times of `811.90–1,025.96 ms` and warm SQL RTTs of `134–292 ms`. A Stage 2 `match:*` command or `/api/auth/logout` performs `5` SQL statements (`~0.8–1.2 s` warm); if pool connections are cold during startup or reconnect spikes occur simultaneously, `8,000 ms` repository deadlines remain tight and must be observed live rather than relaxed.
3. **TOCTOU Empty-DB Assumption:** Stage 2 assumes zero external writers modify `chatzy-step17b-test` during the run so `beforeFingerprint === afterFingerprint` holds.

### Exact Live Stage 2 Execution Prerequisites (Requires Separate Explicit Authorization)
1. Confirm `chatzy-step17b-test` remains blank (`0` rows across all 6 tables) and `%TEMP%` has `0` unresolved `chatzy-*fixtures*.json` manifests.
2. Verify Starter RU/spending alerts and confirm `step17b-dml.cfg` (`.stage1_dml`, distinct tenant prefix and password from `backend/.env` / `chatzy-db`) is loaded via explicit PowerShell session environment variables:
   - `CHATZY_MATCHMAKING_LIVE=1`
   - `CHATZY_DISPOSABLE_TEST_DB=1`
   - `CHATZY_TEST_DB_TARGET=<verified-chatzy-step17b-test-gateway>`
   - `CHATZY_TEST_DB_TENANT_PREFIX=<verified-15-char-prefix>`
   - `CHATZY_TEST_ENV_FILE="$env:LOCALAPPDATA\chatzy-stage1-isolated\step17b-dml.cfg"`
3. Obtain explicit operator authorization for **Stage 2 live execution** and run once:
   `npm --prefix backend run test:matchmaking:live`
