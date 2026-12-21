# chatZy — Step 1.7B Stage 5 Controlled Failure Recovery Report

- **Date:** 2026-12-17
- **Branch:** `feature/phase1-step1.6`
- **Stage:** Phase 1 Step 1.7B — Stage 5 Controlled Failure Recovery & Integration SQL Accounting (**Offline Implementation & Verification Only**)
- **Authorization Posture:** Offline implementation, fault injection, and regression testing completed. **No live TiDB failure tests, DDL, migrations, or production changes were executed.**

---

## 1. Prescribed Stage 5 Requirements & Coverage Matrix

Extracted from [`STEP1.7B-LIVE-TIDB-TEST-PLAN.md`](STEP1.7B-LIVE-TIDB-TEST-PLAN.md) (§4 & §5.1) and [`phase1-test-plan.md`](../phase1-test-plan.md):

| Prescribed Scenario / Control | Live Stage 5 Runner (`runStage5Validation`) | Offline Harness & Regression Suite (`matchmaking-stage5-harness.test.js`) | Existing Step 1.2 / Phase 0 (`foundation-live`, `integration`) |
|---|---|---|---|
| **Prior-epoch restart recovery (`MM-DB-004/005`, `MM-RACE-018/030`)** | Seeds prior-epoch `ENDED/UNPUBLISHED`, `PENDING/UNPUBLISHED`, and `ACTIVE/UNPUBLISHED` rows in `h.scope`; `runtime.start()` recovers `3` rows (`UNCERTAIN` vs `ABORTED`, `end_reason: 'server_restart'`). | Covered in full suite + dedicated foreign-deployment (`deployment_id !== h.scope`) isolation test proving foreign `PENDING` rows remain untouched across restart. | Covered in `runtime-composition.test.js` & `lifecycle-recovery.test.js`. |
| **Match creation commit-reply loss (`WRITE_OUTCOME_UNKNOWN`, `MM-DB-009/011`, `MM-RACE-014`)** | Arms `injectNextCommitReplyLoss({ count: 1, afterSqlPrefix: 'INSERT INTO matches' })` before `b1` joins -> drops `COMMIT` reply -> engine aborts attempt (`ENDED/ABORTED`), exits outage cleanly, and re-pairs `(a1, b1)` once without duplicate matches. | Covered in full suite + pre-commit `commit-before` fault variant proving `reconcileCreation()` observes `ABSENT` before single retry match publication. | Covered in `foundation.test.js` (`createPending` `loseCommitReply`) without Socket.IO/engine. |
| **Safety write commit-reply losses (`safety:report`, `safety:block`, `MM-DB-008/010/012`)** | Drops `COMMIT` reply on `INSERT INTO user_reports` (`SERVICE_UNAVAILABLE`, `unresolvedReports === 1`) and `INSERT INTO user_blocks` (`unresolvedPairs === 1`), reconciles via `coordinator.reconcilePending()`, confirms idempotent `DUPLICATE_REPORT` / `BLOCK_ALREADY_EXISTS`, match termination, and reciprocal block. | Covered deterministically end-to-end with manifest-before-write ID capture (`matches`, `reports`, `blocks`) verified in `h.manifestPath`. | Covered in `foundation-live` at standalone repository layer. |
| **HTTP `/api/auth/logout` commit-reply loss & rollback** | Drops `COMMIT` reply on `UPDATE auth_sessions SET revoked_at` (`500`, `recoveryGauges().unknown === 1`), proves fail-closed `500` on `/api/auth/me` & rejected reconnect while `PENDING`, then reconciles to `REVOKED` (`401`, `revoked_at !== null`). | Covered in full suite + `ER_LOCK_DEADLOCK` pre-commit `/logout` rollback variant proving `unknown === 0` and valid session preservation. | `session-revocation.test.js` tests normal revocation on isolated TiDB. |
| **Admin review rollbacks & uncertain `account_suspended`** | Exercises `409 OPERATION_ID_REUSED` and `409 REVIEW_CONFLICT` rollbacks; drops `COMMIT` reply on `account_suspended` (`503 WRITE_OUTCOME_UNKNOWN`, `unresolvedReviews === 1`, fail-closed `500` on `/api/auth/me`), reconciles (`status='disabled'`, sessions revoked, socket disconnected, `401`). | Covered in full suite and isolated gate tests. | Stage 4 covers normal happy-path moderation. |
| **`/api/auth/verify-otp` vs suspension (`MM-DB-016`)** | Tests deterministic post-suspension OTP rollback (`403`, zero active sessions) and concurrent `verify-otp` vs `account_suspended` race (`[200, 403]`, post-race `status='disabled'` and `0` active sessions across all cookies). | Forces **both lock orderings** deterministically: (1) suspension commits before `verify-otp` acquires TX lock (`403` rollback); (2) `verify-otp` commits new `auth_sessions` row first, then suspension revokes it (`401`). | Covered offline only previously. |
| **Critical lanes under ordinary lane saturation (`MM-PERF-010`)** | Saturates all `2` `foreground` + `2` `background` `DatabaseAdmission` permits concurrently (`4` of `8` pool connections held); proves extra `foreground` read hits `DB_ADMISSION_TIMEOUT` while concurrent `critical-interactive` and `critical-maintenance` transactions succeed cleanly within `<= 8` pool connections. | Covered inside full Stage 5 validation run. | Covered offline in `bounded-load.test.js` (`T11`). |
| **Existing `test:foundation:live` & bounded `test:integration` (§5.1)** | Separate suites invoked sequentially via `--test-concurrency=1` under separate opt-in gates (`CHATZY_FOUNDATION_INTEGRATION=1` / `CHATZY_INTEGRATION=1`). | Added `integration-sql-meter.js` preload (`--import ./tests/helpers/integration-sql-meter.js`) + `live-auth.js` parent/cleanup/ledger budgets with offline unit coverage. | Unchanged semantics when opt-ins are unset; `step17b-safety-remediation.test.js` (`22/22`) remains green. |

---

## 2. Implemented Changes

### Stage 5 Matchmaking Failure-Recovery Harness
- [`backend/tests/helpers/matchmaking-live.js`](../../backend/tests/helpers/matchmaking-live.js):
  - Added `STAGE5_LIMITS`, `isAllowedStage5WorkloadSql`, `seedOtp()`, `injectNextCommitReplyLoss({ count, afterSqlPrefix, predicate })`, and `runStage5Validation(h)`.
  - `wrapConnection()` in `stage === 'stage5'` tracks `lastTxWriteSql` per transaction and injects synthetic `PROTOCOL_CONNECTION_LOST` **only after `baseQuery('COMMIT')` has executed on the isolated database**, strictly scoped to `!state.cleanup` and resetting before cleanup begins.
  - `authorizeAndCountSql()` records dynamically issued `INSERT INTO auth_sessions` (from `verify-otp`) and `INSERT INTO verification_otps` identities into `manifest.sessions`, `sessions`, and `manifest.otps` **on disk before wire SQL execution**.
  - Updated Stage 2–5 allowlist isolation tests to confirm Stages 2–4 still reject Stage 5 OTP/spaced-session SQL while Stage 5 rejects unowned emails, non-UUID session IDs, broad `DELETE`s, and dangerous SQL.
- [`backend/tests/matchmaking-live/stage5.test.js`](../../backend/tests/matchmaking-live/stage5.test.js) and [`backend/package.json`](../../backend/package.json):
  - Added guarded live entrypoint (`test:matchmaking:live:stage5`) requiring both `CHATZY_MATCHMAKING_LIVE=1` and `CHATZY_MATCHMAKING_STAGE5_LIVE=1`.
- [`backend/tests/matchmaking-stage5-harness.test.js`](../../backend/tests/matchmaking-stage5-harness.test.js):
  - Added 5 deterministic offline test groups covering allowlist isolation, full `runStage5Validation(h)`, fault variants (`commit-before`, deadlock rollback, foreign-deployment restart isolation, both `MM-DB-016` lock orders), safety/manifest gates, and §5.1 SQL metering.

### Bounded Integration SQL Accounting (§5.1)
- [`backend/tests/helpers/integration-sql-meter.js`](../../backend/tests/helpers/integration-sql-meter.js):
  - Inert unless `CHATZY_INTEGRATION=1` and `CHATZY_INTEGRATION_SQL_LIMIT` are explicitly supplied inside the spawned `test:integration` child process.
  - Wraps `mysql.createPool`, `pool.{execute,query,getConnection}`, and connection `{execute,query,beginTransaction,commit,rollback}` asynchronously, bounding `connectionLimit <= 8`, reading parent counter (`CHATZY_INTEGRATION_PARENT_METER_PATH`), persisting child `serverQueries` (`CHATZY_INTEGRATION_METER_PATH`, `mode: 0o600`, zero SQL text/PII), and failing closed with `INTEGRATION_SQL_BUDGET_EXCEEDED` / `INTEGRATION_CAMPAIGN_BUDGET_EXCEEDED` before dispatch.
- [`backend/tests/helpers/live-auth.js`](../../backend/tests/helpers/live-auth.js):
  - Exports `DEFAULT_INTEGRATION_LIMITS`, tracks separate `parentWorkloadQueries` and reserved `cleanupQueries`, enforces optional cumulative campaign ledgers via `CHATZY_INTEGRATION_CAMPAIGN_ID` / `ledgerPath` before opening a DB connection, spawns `['--import', './tests/helpers/integration-sql-meter.js', 'src/server.js']` with sanitized env (`CHATZY_DISABLE_DOTENV=1`, `MATCHMAKING_ENABLED=false`), and emits numeric SQL counts in `integrationCleanup`.

---

## 3. Separate SQL Budgets, Deadlines & Connection Limits

| Suite / Stage | Precheck Cap | Workload Cap | Cleanup Reserve | Total Stmt Cap | Pool / Writers | Timeouts / Deadlines |
|---|---:|---:|---:|---:|---|---|
| **Stage 5 Live** (`test:matchmaking:live:stage5`) | `50` *(measured `44`)* | `650` *(measured `530`)* | `140` *(measured `69`)* | **`840`** *(measured `643`, +23% workload margin)* | `poolConnectionLimit: 8` (`6/8` max active in `MM-PERF-010`) | Connect `30s`, helper SQL `15s`, repo SQL `3s`, repo op `8s`, workload `180s`, cleanup `60s` |
| **Step 1.2 Live** (`test:foundation:live`, `2` files serial) | `PRECHECK_SQL` + schema/fingerprint (`~90` / file) | `600` / file (`1,200` total) | `200` / file (`400` total) | **`800` tracked / file** (`1,600` + `~180` uncounted) | `connectionLimit: 8` (`--test-concurrency=1`) | Connect `30s`, repo SQL `3s`, repo op `8s`, fingerprint/cleanup SQL `15s`, cleanup `120s` |
| **Phase 0 Integration** (`test:integration`, `5` files / `13` harnesses) | `0` extra prechecks | `180` / harness *(parent + child pool)* | `80` / harness *(preserved on workload exhaustion)* | **`1,600` campaign cap** via `CHATZY_INTEGRATION_CAMPAIGN_ID` | `poolConnectionLimit: 8` + `1` fixture `createConnection` | Direct fixture SQL `45s`, connect `30s`, HTTP `60s`, socket `45s/60s` |

- Production admission limits ([`db-admission.js`](../../backend/src/db-admission.js)), matchmaking deadlines (`3s` SQL / `5s` reservation / `8s` operation), `db.js`, `server.js`, and [`backend/.env`](../../backend/.env) (matchmaking unset/disabled; `chatzy-db` untouched) remain completely unchanged.
- Note: SQL statement counts do **not** establish TiDB Cloud Starter Request Unit (RU) consumption; RU quota and `$0` spending limits must still be confirmed independently before live authorization.

---

## 4. Offline Verification Summary & Artifact Hashes

| Verification Check | Result | Notes |
|---|---|---|
| `node --check` on all 5 added/modified `.js` files | **PASS** | `integration-sql-meter.js`, `live-auth.js`, `matchmaking-live.js`, `stage5.test.js`, `matchmaking-stage5-harness.test.js` |
| `node --test backend/tests/matchmaking-stage5-harness.test.js` | **5/5 PASS** | `STAGE5_MOCK_RECEIPT`: `44/50` precheck, `530/650` workload, `69/140` cleanup, `643/840` total, `5` commit-reply drops, `0` remaining fixtures |
| `node --test backend/tests/step17b-safety-remediation.test.js` | **22/22 PASS** | Confirms unchanged `liveAuth`, isolation, TLS, and safety gates |
| `npm --prefix backend test` | **831/831 PASS** | Full backend unit suite passed (`exit 0`, `0` skipped, `0` failed) |
| Live opt-in skip guards (`foundation:live`, `integration`, `matchmaking:live`, `stage5`) | **PASS (SKIPPED)** | `2/2`, `13/13`, `5/5`, `1/1` skipped with zero live TiDB connections |
| `git diff --check` | **PASS (`exit 0`)** | No whitespace errors |
| Leftover recovery manifests in `%TEMP%` | **`0`** | Zero unresolved `chatzy-*(fixtures)*` manifests |
| Normal `backend/.env` `MATCHMAKING_ENABLED` | **Unchanged** | Remains disabled/unset (`chatzy-db` untouched) |

*Note on remaining offline vs live boundaries:*
1. Foreign-deployment (`deployment_id !== h.scope`) prior-epoch isolation (`MM-DB-004`) is proven offline in `runtime-composition.test.js` and `matchmaking-stage5-harness.test.js`, because live cleanup allowlists in `foundation-live.js` restrict `DELETE FROM matches` strictly to `deployment_id = h.scope`.
2. `integration-sql-meter.js` child-process wrapping against real `src/server.js` `pool` calls is verified offline via mocked `mysqlLib.createPool` and `liveAuth` mock spawn; live child process enforcement will be observed for the first time during an authorized `test:integration` live run.

---

## 5. Exact Prerequisites Before Any Live Stage 5 Authorization

1. Verify Git baseline, empty index, clean working tree of `backend/.env`, `db-admission.js`, `deadline.js`, and protected `chatzy-db`.
2. Re-run Gate 0 offline isolation checks against `chatzy-step17b-test` (`step17b-dml.cfg`, explicit `CHATZY_TEST_DB_TARGET` and `CHATZY_TEST_DB_TENANT_PREFIX`), confirm strict TLS (`TLSv1.3`), `$0` spending limit + free RU headroom, all 6 tables empty (`0` rows), and `0` unresolved recovery manifests.
3. Confirm `.stage1_dml` privileges cover `SELECT/INSERT/UPDATE/DELETE` on `users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, and `user_reports` without DDL/admin grants.
4. Execute **separately and serially** (`--test-concurrency=1`, single invocation only, zero automatic retries), verifying empty 6-table cleanup and `0` remaining manifests after each step:
   - `CHATZY_MATCHMAKING_LIVE=1` + `CHATZY_MATCHMAKING_STAGE5_LIVE=1` -> `npm --prefix backend run test:matchmaking:live:stage5`
   - Separately authorized `CHATZY_FOUNDATION_INTEGRATION=1` -> `npm --prefix backend run test:foundation:live`
   - Separately authorized `CHATZY_INTEGRATION=1` + `CHATZY_INTEGRATION_CAMPAIGN_ID=<run-id>` -> `npm --prefix backend run test:integration`
5. Preserve any retained manifest (`FIXTURE_RECOVERY_REQUIRED` / `STAGE5_RECOVERY_REQUIRED` / `chatzy-auth-fixtures-*.json`) on uncertain failure and stop immediately.
