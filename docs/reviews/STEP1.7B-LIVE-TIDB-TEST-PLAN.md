# chatZy — Phase 1 Step 1.7B: Controlled Live TiDB Integration & Verification Plan

- **Status:** Remediated static plan and local harness controls (**Rev 2**) — **NO TiDB connection, SQL query, DDL migration, cloud provisioning, or live test execution performed or authorized**
- **Date:** 2026-12-10 (Asia/Calcutta)
- **Branch:** `feature/phase1-step1.6`
- **HEAD:** `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`
- **Normal config preserved:** `MATCHMAKING_ENABLED=false`
- **Revision note:** Remediates Findings **F1–F6** from [STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md](STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md): adds fail-closed disposable DB environment isolation ([test-db-env.js](../../backend/src/test-db-env.js)), fixes `foundation-live.js` reconciliation cleanup reserve ordering (`F3`), adds bounded empty-DB `PRECHECK_SQL` + target proof before `LIMIT 10001` fingerprint scans (`F2`), updates `foundation-live` (`2` files / `1,600` tracked + `~180` uncounted) and `test:integration` (`5` files / `13` `liveAuth()` harnesses / `~3,805+` planning estimate) budgets (`F4–F5`), proposes bounded integration accounting (`F4`), and specifies an explicitly gated empty-DB bootstrap procedure (`F6`).

---

## 1. Purpose, Baseline & Missing Step 1.7A Coverage

Step 1.7A completed offline verification up to 250 synthetic clients (`195` matches, `16.43 ms` activation p95, `0` unplanned socket losses, `22/22` reconnects, `+22.15 MiB` RSS growth vs `128 MiB` ceiling, exact in-memory cleanup; local commit `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`). Because Step 1.7A ran against an in-memory SQL model, its reports retain:

> `persistence: "in-memory SQL boundary; real SQL/network/locks NOT VERIFIED"`
>
> `realDatabaseCriteria: "PENDING separate authorization; no live database accessed"`

### Verified Non-Secret Repository State (Static Only)
- **Git & untouched WIP:** Branch `feature/phase1-step1.6` at HEAD `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`; [chatzy-unit6.1-corrections.patch](../../chatzy-unit6.1-corrections.patch) and all Step 1.7A evidence preserved untouched.
- **Runtime configuration gates ([config.js](../../backend/src/config.js#L1-L27), [backend/.env.example](../../backend/.env.example#L35)):** `MATCHMAKING_ENABLED` defaults `'false'` (startup throws if `'true'`, `config.matchmaking.enabled` is frozen `false`), `SAFETY_ADMIN_USER_IDS` is empty, `MATCHMAKING_DEPLOYMENT_ID` is unset, `DB_SSL=true` enforces `TLSv1.2+` (`rejectUnauthorized: true`, `verifyIdentity: true`), and isolated test/diagnostic/disposable flags disable implicit `dotenv.config()`.
- **Local `.env` preservation:** `backend/.env` remains untouched and isolated from test harnesses via [test-db-env.js](../../backend/src/test-db-env.js). No live query has inspected `backend/.env`'s configured host.
- **Local temp manifests matching `chatzy-*-fixtures-*.json` in `os.tmpdir()`:** `0`.

### Gaps Requiring Live TiDB Verification
1. **TLS & engine verification (`MM-DB-001..003`, `MM-DB-014`):** Real `mysql2` TLS 1.2/1.3 cert/hostname validation, `tidb_txn_mode=pessimistic`, `REPEATABLE-READ`, and `ascii_bin` binary UUID semantics.
2. **Real optimizer plans & protocol behavior:** Proof via `EXPLAIN FORMAT='brief'` (`Point_Get`/`IndexRangeScan`, `<= 4` estRows on block probe) plus text-protocol `query()` handling for `LIMIT ?` (`ER_WRONG_ARGUMENTS 1210` observed in Step 1.2).
3. **WAN RTT vs tight production deadlines (`3s / 5s / 8s`):** Multi-round-trip pessimistic transactions (`BEGIN PESSIMISTIC -> lockUsers -> lockSessions -> lockedMatch -> FOR UPDATE -> INSERT/UPDATE -> COMMIT`) over remote TLS WAN. In [phase1-step1.2-validation.md](../phase1-step1.2-validation.md#L3), final `test:foundation:live` concurrent reporting failed with `DB_OPERATION_TIMEOUT` / `SERVICE_UNAVAILABLE`; latency measurement must precede multi-writer testing.
4. **Canonical pessimistic locking & contention (`MM-DB-006/016`, `MM-RACE-001/002/010/011`):** Mutual exclusion across concurrent `SELECT ... FOR UPDATE` transactions and serialization with Phase 0 `/verify-otp` (`OTP -> users`) and `/logout`.
5. **Uncertain `COMMIT` & socket disposal (`MM-DB-007/019`, `MM-RACE-014/016/026`, `MM-SAFE-007/020`):** Real `stream.destroy()` cleanup (`control.destroy()`) and `critical-maintenance` locked reconciliation (`reconcileCreation`, `reconcileSafety`, `sessionRuntime.reconcile`).
6. **Integrated runtime & Phase 0 non-interference (`MM-QUEUE-003/019`, `MM-OWN-001/005/009`, `MM-ROOM-005/009/012`, `MM-SAFE-001..017`, `MM-DB-004/013`, `MM-PERF-001/008/010`, `MM-REG-002`):** Running `createMatchmakingRuntime({ enabled: true, pool })` on a real TLS `mysql2` pool, leaving real/unrelated rows untouched.

---

## 2. Database Isolation, Hard Blockers & Prerequisites

### 2.1 Fail-Closed Disposable Target Isolation (Corrections 2 & F1/F2)
- **Preferred target:** A **distinct, empty, disposable TiDB Cloud Starter instance** dedicated exclusively to integration/latency verification, whose test database schema is named `chatzy`.
- **Code-enforced environment isolation ([test-db-env.js](../../backend/src/test-db-env.js)):**
  - Applied uniformly across [live-auth.js](../../backend/tests/helpers/live-auth.js), [foundation-live.js](../../backend/tests/helpers/foundation-live.js), [database-latency.js](../../backend/tests/diagnostics/database-latency.js), [database-preflight.js](../../backend/src/matchmaking/database-preflight.js), [bootstrap-phase0.js](../../backend/scripts/bootstrap-phase0.js), [migrate-sessions.js](../../backend/scripts/migrate-sessions.js), [migrate-matchmaking-safety.js](../../backend/scripts/migrate-matchmaking-safety.js), and [config.js](../../backend/src/config.js).
  - Requires explicit `CHATZY_DISPOSABLE_TEST_DB=1`, matching `CHATZY_TEST_DB_TARGET=<host>` (or `<host>/chatzy`), `CHATZY_TEST_DB_*`-prefixed credentials (unprefixed `DB_*` fallback eliminated: `TEST_DB_UNPREFIXED_FORBIDDEN`), `CHATZY_TEST_DB_NAME=chatzy`, `CHATZY_TEST_DB_SSL=true`, and valid non-loopback non-placeholder credentials.
  - Issues an opaque, process-local `targetProof` backed by an unforgeable `WeakMap` (`ownershipVerifiedExternally: false`, distinguishing local isolation from external cloud verification), rejects `backend/.env` or any repository/dot-prefixed `.env*` file (`TEST_DB_DOTENV_FORBIDDEN`), rejects `NODE_OPTIONS` `dotenv` preloads, rejects conflicting/forbidden `NODE_ENV` or `MATCHMAKING_ENABLED` inside `CHATZY_TEST_ENV_FILE`, and blocks protected dev/prod hosts, usernames (`DB_USER`), or passwords of **any** length parsed in-memory from `.env*` (`TEST_DB_PROTECTED_TARGET` / `TEST_DB_PROTECTED_CREDENTIALS`).
  - Never prints credentials, hosts, passwords, or secrets in errors (`TestDbEnvError`) or diagnostic logs.
- **Why `DB_NAME=chatzy` does not prove isolation:** All verification scripts require `database === 'chatzy'`, so matching database name never distinguishes a disposable test cluster from another instance. Both `assertApprovedDisposableTargetProof` and external operator verification of the cloud instance ID are mandatory.
- **Branch inheritance warning:** Do NOT assume a TiDB Cloud branch is empty; verify explicitly that all tables have `0` rows before authorization.
- **Mandatory Hard-Fail Conditions:** Abort immediately before Stage 1B or any write test if:
  1. Target instance identity (`CHATZY_TEST_DB_TARGET`, cloud instance/project ID) is unverified as an approved disposable Starter target;
  2. Bounded emptiness precheck (`PRECHECK_SQL`: `EXISTS(SELECT 1 FROM \`<table>\` LIMIT 1)` across all 6 tables, inspecting `<= 6` rows total) detects any row in a supposedly empty database (`DIAG_DATABASE_NOT_EMPTY` / `FIXTURE_TARGET_NOT_EMPTY`), preventing `LIMIT 10001` fingerprint scans from running;
  3. Any unresolved `chatzy-*-fixtures-*.json` recovery manifest exists in `os.tmpdir()`;
  4. Normal `backend/.env` would be modified or relied upon for test credentials.

### 2.2 Remaining Blockers & Prerequisites (Post-F1/F2/F3 Code Remediation)

| ID | Blocker / Unverified Prerequisite | Status After Remediation | Resolution Required Before Live Execution |
|---|---|---|---|
| **B1** | Dedicated empty disposable TiDB Cloud Starter instance + separated test-only credentials | **External Infra Prerequisite (OPEN)** *(Env isolation code F1/F2 now enforced locally)* | Provision empty Starter instance (`chatzy` schema), create least-privilege roles (`read+lockprobe`, `test-DML`, temporary `DDL`), verify `0` real student rows, supply isolated `CHATZY_TEST_DB_*` + `CHATZY_DISPOSABLE_TEST_DB=1` + `CHATZY_TEST_DB_TARGET`. |
| **B2** | Empty Starter base schema (`users`, `verification_otps`) bootstrap | **Documented Spec Ready (OPEN — No DDL executed)** | Blank Starter instances lack `users` and `verification_otps` (`schema.sql:1-25`); authorize and run Step **B0/B1** bootstrap specification (§6) before `db:migrate:sessions`, Stage 1B, 1C, or 1D. |
| **B3** | Normal `.env` coupling & `live-auth.js` target leak (**F1**) | **Code Remediated Offline** | Resolved in [test-db-env.js](../../backend/src/test-db-env.js), [config.js](../../backend/src/config.js), [live-auth.js](../../backend/tests/helpers/live-auth.js), and migration/diagnostic entrypoints; proven via mocked offline unit tests. |
| **B4** | Unresolved Step 1.2 concurrent-report timeout ([phase1-step1.2-validation.md:3](../phase1-step1.2-validation.md#L3)) | **Pending Live Diagnostic (OPEN)** | Run separately authorized Stage 1B non-mutating latency/EXPLAIN/lock probe against the disposable Starter instance to measure WAN RTT vs `3s / 5s / 8s` deadlines before authorizing multi-writer Stage 4 or `test:foundation:live`. |
| **B5** | TiDB Cloud Starter RU/monthly spend caps & `SLOW_QUERY` schema support **UNVERIFIED** | **External Cloud Prerequisite (OPEN)** | Verify Starter plan RU/billing alerts & hard caps in TiDB Cloud console and check `INFORMATION_SCHEMA.SLOW_QUERY` exposure before authorizing Stage 1B. |
| **B6** | Missing Stage 2–6 integrated runtime runner (`test:matchmaking:live`) + unmetered `test:integration` SQL counter | **Design Complete / Implementation Pending (OPEN)** | Separately authorize and implement isolated `test:matchmaking:live` + bounded SQL accounting wrapper (§5.1) before Stages 2–6; do not enable `MATCHMAKING_ENABLED=true` globally ([config.js:21](../../backend/src/config.js#L21)). |

---

## 3. Security, Privacy, Permissions & Recovery Architecture

### 3.1 Test Identity Isolation & Zero PII Policy
- **Synthetic identifiers:** `runId = randomUUID()`, unique domain `step17b-${runId}.test`, unique `deploymentId = randomUUID()`, unique `serverEpoch = randomUUID()`, UUID v4 `userId`/`sessionId`/`matchId`/`creationKey`/`reportId`/`operationId`, `student${n}@step17b-${runId}.test`.
- **Secrets & OTP handling:** `RESEND_API_KEY=''` (zero external email delivery). Ephemeral `JWT_SECRET`/`OTP_HMAC_KEY`/`cursorSecret` per isolated run (runtime checks require `jwtSecret === config.jwtSecret` & `otpHmacKey === config.otpHmacKey`, so isolated child `process.env` supplies them with `CHATZY_DISABLE_DOTENV=1`). Synthetic dev OTPs stay in-memory only.
- **Administrative accounts:** Generated synthetic users passed via process-local `adminUserIds`; `SAFETY_ADMIN_USER_IDS` stays empty normally.

### 3.2 Minimum Database Privileges (Least Privilege)
- **Bootstrap / Stage 1D Role (Temporary DDL — explicitly authorized only):** `SELECT`, `CREATE`, `INDEX`, `SHOW VIEW` on `chatzy.*` plus read metadata on `INFORMATION_SCHEMA`; **NO** `DROP`, `ALTER`, `TRUNCATE`, `DELETE`, `SUPER`, `GRANT OPTION`, or `*.*`. *(Separated cleanly: `db:bootstrap:phase0`, `db:migrate:sessions`, and `db:migrate:safety` are strictly DDL + metadata verification with **0 DML writes**, while `verifyLocking()` runs exclusively under `db:preflight:safety` / `--preflight`.)*
- **Stage 1B Non-Mutating Diagnostic Role:** `SELECT`, `SHOW VIEW`, `SHOW CREATE TABLE`, `SHOW VARIABLES LIKE 'tidb_txn_mode'`, `SHOW COLLATION LIKE 'ascii_bin'` on `chatzy.*`, and `INFORMATION_SCHEMA` (`TABLES`, `COLUMNS`, `STATISTICS`, `TABLE_CONSTRAINTS`, optional `SLOW_QUERY`). Needs transactional lock+rollback read privileges (`BEGIN PESSIMISTIC`, `SELECT ... FOR UPDATE`, `ROLLBACK`) with **zero `INSERT`/`UPDATE`/`DELETE`/`CREATE`/`DROP`/`ALTER`/`COMMIT` grants**. *(All existence checks use `SELECT EXISTS(... LIMIT 1)` rather than unbounded `COUNT(*)`.)*
- **Stages 1C, 2–6 Runtime Test Role:** `SELECT`, `INSERT`, `UPDATE`, `DELETE` strictly on `chatzy.{users, verification_otps, auth_sessions, matches, user_blocks, user_reports}`; `SHOW` metadata read; **NO DDL**, **NO** `SUPER`, **NO** cross-schema grants.

### 3.3 Pool Limits, Production Deadlines vs Script Timeouts & Safety Cleanups
- **Shared pool limits ([db.js:4-12](../../backend/src/db.js#L4-L12), [db-admission.js:6-12](../../backend/src/db-admission.js#L6-L12)):** `connectionLimit: 8`, `maxIdle: 4`, `idleTimeout: 60000`, `enableKeepAlive: true`, `timezone: 'Z'`; 5 lanes (`authentication: 2`, `foreground: 2`, `background: 2`, `critical-interactive: 1`, `critical-maintenance: 1`), `250 ms` ordinary / `1,000 ms` critical permit waits, `3,000 ms` `connectionTimeoutMs`.
- **Preserved production deadlines ([deadline.js:18-71](../../backend/src/matchmaking/deadline.js#L18-L71)):** `3,000 ms` per-SQL whole-call cap, `5,000 ms` reservation lease, `8,000 ms` parent operation deadline — never relaxed.
- **Disclosed longer harness/script timeouts:** `database-preflight.js` (`30s` connect, `15s` SQL), `migrate-sessions.js` & `migrate-matchmaking-safety.js` (`30s` connect, `45s` DDL), `foundation-live.js` (`30s` connect, `15s` helper/fingerprint SQL, `45s` drain, `600s` run deadline; repo operations keep `3s/5s/8s`), `live-auth.js` (`30s` connect, `45s` SQL, `60s` HTTP/socket).
- **Manifest-before-write & reconciled cleanup (`F3` Remediated):**
  1. Write `os.tmpdir()/chatzy-<scope>-fixtures-<runId>.json` (`flag: 'wx'`, `mode: 0o600`, zero secrets) BEFORE any SQL write, logging intents BEFORE dispatch.
  2. Never treat `WRITE_OUTCOME_UNKNOWN` as rollback; destroy transport (`control.destroy()`), drain workers (`tracker.drain({ closeAdmission: true })`), reject non-maintenance operations (`HARNESS_ADMISSION_CLOSED`, `tracker.isCurrentMaintenance()`), enter `state.cleanup = true; state.cleanupStage = 'reconcile'` under reserved cleanup budget (`<= 200` cleanup SQLs separate from `<= 600` workload limit), run canonical read-only locked reconciliation (`reconcileCreation`/`reconcileSafety`), then `cleanupStage = 'delete'` for exact registered-ID deletes in reverse dependency order (`user_reports` -> `user_blocks` -> `matches` -> `auth_sessions` -> `verification_otps` -> `users`).
  3. Zero wildcard/prefix/age deletes (`LIKE`, `TRUNCATE`, `DROP`). Do **NOT** delete or reset any disposable Starter instance/branch while ANY unresolved recovery manifest remains on disk without explicit operator review.

---

## 4. Staged Live Validation Plan (Separately Authorized Stages)

### Stage 1 — Split into Bootstrap + Four Independent Authorization Gates

#### Bootstrap Gate (B0 / B1 — Blank Database Only; §6 Specification)
- Mandatory BEFORE Stage 1B–1D on a newly provisioned empty Starter instance lacking `users` and `verification_otps`. Separate authorization required; zero auto-bootstrap.

#### Stage 1A — Environment, Target & Cloud Cap Verification *(0 DB connections / 0 SQL)*
- Verify disposable TiDB Cloud Starter instance identity, `chatzy` schema isolation, `backend/.env` non-overlap (`resolveIsolatedTestDbConfig`), RU/spend controls (Blocker B5), least-privilege roles, and `0` prior temp manifests.

#### Stage 1B — Non-Mutating Latency & Lock Probe Diagnostic ([database-latency.js](../../backend/tests/diagnostics/database-latency.js))
- **Classification:** Read + bounded precheck + 2 rolled-back `BEGIN PESSIMISTIC -> SELECT ... FOR UPDATE -> ROLLBACK` probes (`noDML: true`, `DIAG_SQL_NOT_APPROVED` excludes all DML/DDL/`COMMIT`).
- **Preconditions:** `CHATZY_LATENCY_DIAGNOSTIC=1`, `CHATZY_DISPOSABLE_TEST_DB=1`, matching `CHATZY_TEST_DB_TARGET`, non-repo isolated env (never `backend/.env`), pre-created `%TEMP%\chatzy-latency-diagnosis-*` `argv[2]`, `0` prior manifests.
- **Execution checks & budgets:** Validates process-local `assertApprovedDisposableTargetProof(targetProof, db)` and `validateRequiredNonDbEnv` after stripping forbidden ambient env vars (`applySanitizedProcessEnv`) before opening any pool or importing `config.js`; executes `empty_before` (`PRECHECK_SQL`: `EXISTS(... LIMIT 1)` across all 6 tables) immediately before `data_before` (`DATA_SQL`), aborting `DIAG_DATABASE_NOT_EMPTY` before scanning data. Distinguishes `SAFE_PRE_LOCK_ABORT` (no `BEGIN PESSIMISTIC` started, settled idle state -> archives `pre-lock-manifest.json` in diagnostic directory without issuing cleanup SQL) from `UNCERTAIN_TRANSACTION_OR_STATE` (retains `%TEMP%/chatzy-latency-fixtures-*.json`). External non-locking TOCTOU assumption: concurrent external writers are prohibited on the disposable instance during Stage 1B. Built-in plan issues **`23` statements** (`24` if `SLOW_QUERY` available: `18–19` non-cleanup + `2` rollback + `3` post-run cleanup) within a **`30` statement hard cap** (`cleanupReserve: 3`). `1` connection lease, `1` worker, `<= 3,000 ms` SQL, `30,000 ms` connect, `60s` workload / `90s` hard cap.

#### Stage 1C — Synthetic Write & Locking Preflight (`npm --prefix backend run db:preflight:safety`)
- **Classification:** **Write-capable DML + locking test** (`migrate-matchmaking-safety.js --preflight` -> `resolveIsolatedTestDbConfig` -> `verifiedConnection` -> `verifyEmptyTables` -> `inspectDatabase` -> **`verifyLocking()`**; **0 DDL**). Requires separate write authorization.
- **Exact statement footprint:** **`49–58` SQL statements** (`3` in `verifiedConnection`, `2` bounded emptiness precheck, `13–22` in `inspectDatabase` with bounded `EXISTS(... LIMIT 1)`, `33` across `2` direct connections in `verifyLocking()`), `connectTimeout: 30,000 ms`, `timeout: 15,000 ms`. Retains manifest (`PREFLIGHT_PROBE_OR_CLEANUP_FAILED`) on uncertainty.

#### Stage 1D — Schema Migration (`db:migrate:sessions` / `db:migrate:safety`)
- **Classification:** **Separately authorized DDL-only migrations** (`0` DML writes). Require isolated disposable env via [test-db-env.js](../../backend/src/test-db-env.js).
- **Exact statement footprint:**
  - `db:migrate:sessions`: **`~24` SQL statements** (`45,000 ms` DDL timeout; validates full `users` & `verification_otps` column/PK/index schemas via `inspectLegacyTables` + bounded `EXISTS(... LIMIT 1)` before & after `001_auth_sessions.sql` DDL).
  - `db:migrate:safety` (`--ddl-only` or default): **`46–56` SQL statements** (`verifiedConnection` + bounded `verifyEmptyTables` + `inspectDatabase` + `3` DDL at `45,000 ms` timeout + `9` `verifyTable()` + `22` post-DDL `inspectDatabase()` + `SELECT 1`; **0 DML / 0 `verifyLocking()` calls**). Reports `appliedBeforeFailure`, `attemptedDDL`, `statementAcknowledged`, and `ddlIsNotTransactionallyReversible: true` on partial DDL failure for manual operator inspection.

### Stages 2–6 — Integrated Runtime Validation *(Design Only — Requires Missing Test Harness & B1/B4/B5/B6)*
*(No stage below may run until Stage 1 passes, isolated `test:matchmaking:live` + bounded `test:integration` accounting §5.1 are implemented and audited, and separate operator sign-off is granted.)*
- **Stage 2 (`1` user, `2` tabs):** `createMatchmakingRuntime({ enabled: true, pool })` -> `verifyEnabledSchema()`, `CandidateReader.eligibility()`, Socket auth rejection, `match:join`, secondary `OWNERSHIP_CONFLICT`, `match:cancel`, `IDLE` null-resource `match:leave`, `/api/auth/logout`.
- **Stage 3 (`2` users):** `createPending -> RoomManager.prepare/verify -> activate -> markPublished` against `5,000 ms` reservation lease, `match:skip` cooldown, `match:leave`, scoped epoch recovery (`MM-DB-004/005/010`).
- **Stage 4 (`4` users: `2` participants, `2` admins):** Concurrent duplicate `safety:report` (`settledConcurrent`), reciprocal `safety:block`, CAS admin `review()`, `account_suspended` session revocation & socket disconnect.
- **Stage 5 (Controlled failures, existing Step 1.2 & Phase 0):** `WRITE_OUTCOME_UNKNOWN` recovery checks, `/verify-otp` vs suspension deadlock check (`MM-DB-016`), lane saturation (`MM-PERF-010`), plus existing `test:foundation:live` (**2 files** sequentially) and bounded `test:integration` (**5 files, 13 `liveAuth()` harnesses** after adding SQL accounting §5.1).
- **Stage 6 (`10`-client check `MM-PERF-001` only — requires post-Stage-5 sign-off):** `10` synthetic users, `<= 10/s` ramp, `30s` warmup, `60s` steady, `30s` churn, exact cleanup. **Live 50 / 100 / 250 / 500 tiers remain prohibited.**

---

## 5. Reconciled Resource Budgets, Timeouts & Cost Safeguards (F4–F5 Corrected)

All stages execute **serially (`--test-concurrency=1`, `0` prior manifests)**. Notice `test:foundation:live` runs **two files** with independent `800`-query tracked ceilings (`1,600` total tracked + `~180` uncounted preflight/verification queries), and `test:integration` spans **five files / `13` `liveAuth()` harnesses** currently unmetered in SQL.

| Stage / Suite | Workload Cap | Cleanup Reserve | Total Stmt Ceiling / Estimate | Concurrency / Writers | Execution Deadline | Actual SQL / Connect Timeouts | Abort on Exhaustion |
|---|---:|---:|---:|---|---|---|---|
| **Bootstrap (B0/B1)** *(Blank Starter only)* | `2` DDL | N/A *(DDL-only)* | `~10` est *(checks + 2 CREATE)* | `1` DDL connection | Operator manual | `30s` connect / `45s` DDL | Abort immediately if any existing tables/rows found |
| **Stage 1A** *(Admin/Precheck)* | `0` | `0` | `0` | `0` DB connections | N/A | N/A | Stop before any connection if target/RU unverified |
| **Stage 1B** (`database-latency.js`) | `27` cap (`18–19` built-in) | `3` reserve (`5` tagged incl. 2 rollback) | **`30` hard cap** (`23–24` built-in) | `connectionLimit: 8` (`1` lease held, `1` worker) | **`60s` workload / `90s` hard** | **`3,000 ms` SQL / `30,000 ms` connect** | `DIAG_DATABASE_NOT_EMPTY` before `DATA_SQL`; `DIAG_WORKLOAD_STOPPED` / `DIAG_ATTEMPT_DEADLINE` destroys socket, verifies preservation or retains manifest |
| **Stage 1C** (`db:preflight:safety`) | `~43–52` fixed | `~6` inline deletes | **`49–58` est** *(fixed script)* | `2` direct connections (`200ms` lock check) | Per-query SQL timeout | **`15,000 ms` SQL / `30,000 ms` connect** | Rollbacks, destroys connections, retains manifest |
| **Stage 1D** (`db:migrate:sessions` / `:safety`) | `~24` / `~46–56` fixed | N/A *(DDL-only)* | **`~24` + `46–56` est** | `1` DDL connection | Per-query SQL timeout | **`45,000 ms` DDL; `15,000 ms` precheck; `30s` connect** | Stops DDL, reports `appliedBeforeFailure` & `ddlIsNotTransactionallyReversible: true` |
| **Stage 2** *(Proposed `1` user)* | **`40`** | **`40`** | **`80` cap** | `connectionLimit: 8`, `<= 2` writers | **`60 s`** | **`3s / 5s / 8s`** (`30s` connect, `15s` cleanup) | Freeze admissions, enter reserved reconciled cleanup |
| **Stage 3** *(Proposed `2` users)* | **`90`** | **`60`** | **`150` cap** | `connectionLimit: 8`, `<= 2` writers | **`120 s`** | **`3s / 5s / 8s`** (`30s` connect, `15s` cleanup) | Freeze admissions, enter reserved reconciled cleanup |
| **Stage 4** *(Proposed `4` users)* | **`150`** | **`80`** | **`230` cap** | `connectionLimit: 8`, `<= 2` writers | **`150 s`** | **`3s / 5s / 8s`** (`30s` connect, `15s` cleanup) | Freeze admissions, enter reserved reconciled cleanup |
| **Stage 5** *(Proposed Failure/Reconcile)* | **`180`** | **`100`** | **`280` cap** | `connectionLimit: 8`, `<= 2` writers | **`180 s`** | **`3s / 5s / 8s`** (`30s` connect, `15s` cleanup) | Freeze admissions, enter reserved reconciled cleanup |
| **Existing Step 1.2** (`test:foundation:live`, **`2` files**) | **`600` / file** (`1,200` total) | **`200` / file** (`400` total) | **`1,600` tracked (`2 x 800`) + `~180` uncounted** (`~1,780`) | `connectionLimit: 8`, `<= 2` writers (`--test-concurrency=1`) | **`600 s` / file** (`45s` drain) | `3s / 8s` repo; **`15,000 ms` helper/fingerprint**; `30s` connect | Empty-DB precheck stops before scans; cleanup reserve reconciles `WRITE_OUTCOME_UNKNOWN` even after workload hits `600`, retains manifest if cleanup hits `200` |
| **Existing Phase 0** (`test:integration`, **`5` files / `13` `liveAuth()` harnesses**) | *Currently unmetered in SQL* (`~350+` planning est) | Inline exact-ID deletes per harness | ***`~350+` planning est (NOT a hard cap until §5.1 implemented)*** | `1` pooled backend (`limit 8`) + `1` fixture `createConnection` per harness (+ Vite/Chromium) | HTTP **`60s`**, socket **`45/60s`** | Direct SQL **`45,000 ms`**, `30s` connect | Group cleanup fails loudly & retains `chatzy-auth-fixtures-*.json`; **§5.1 SQL metering required before authorization** |
| **Stage 6** *(Proposed `10`-client check)* | **`600`** | **`200`** | **`800` cap** | `connectionLimit: 8` (`<= 2` BG leases, `<= 2` writers) | **`600 s` (`10 min`)** | **`3s / 5s / 8s`** (`30s` connect, `15s` cleanup) | Plan §E abort criteria; stops workload, reconciles, verifies fingerprint |
| **Campaign Planning Estimate** | ~`2,900+` | ~`905+` *(excl. uncounted/inline)* | **`~3,805+` planning estimate** *(NOT a guaranteed maximum)* | Strictly sequential | Per-stage bounded | All production budgets intact | Halt immediately on any abort, unmetered run > cap, or retained manifest |

*Note on Stage 1C + 1D ordering:* Separating DML from DDL makes Stage 1D strictly DDL-only (`24` sessions + `56` safety = `80` est), yielding **`~3,792+`** without running Stage 1C separately, or **`~3,850+`** planning estimate if Stage 1C (`db:preflight:safety`, up to `58` queries) also runs separately after Stage 1B.

### Cost & Request Unit (RU) Caveat
- **SQL statement counts do NOT establish TiDB RU or billing limits:** Request Units scale with row/index scans, transaction contention/lock retries, TLS connection churn, DDL/metadata calls, and result payload sizes — not query count alone.
- **Required external prerequisite:** Before authorizing Stage 1B or any bootstrap DDL, verify the specific TiDB Cloud Starter plan's RU/spending cap controls, configure conservative billing/RU limits in TiDB Cloud, inspect remaining RU headroom before each stage, and abort immediately on `RESOURCE_EXHAUSTED` or anomalous RU usage.
- **Additional runtime abort thresholds (Plan §E):** `>= 5` DB timeouts/min, `3` consecutive 10s windows with DB SQL p95 `> 1,000 ms`, unexpected outcome rate `> 2%` (`>= 50` outcomes), CPU `> 85%`, event-loop p95 `> 100 ms`, RSS `> 512 MiB` or `> +128 MiB`, invariant failure (`I1..I18`), or any non-synthetic row overlap.

### 5.1 Proposed Bounded Integration Accounting Design *(Design Only — No Live Code / Run)*
To close Finding **F4** (`test:integration`'s `13` unmetered `liveAuth()` harnesses) cleanly without modifying production code when `MATCHMAKING_ENABLED=false` or in production startup:
1. **Dual-Side Query Metering (Parent Fixture + Child Server Pool):**
   - **Parent side (`live-auth.js`):** Instrument the direct `db.execute` / `db.query` wrapper to record `directWorkloadQueries` and `directCleanupQueries` against explicit per-harness caps (e.g., `perHarnessWorkloadCap = 60`, `perHarnessCleanupReserve = 25`), failing closed before dispatching SQL if exceeded.
   - **Child server side (`test:integration` only):** Spawn `src/server.js` using a test-only `--import` preload helper (`NODE_ENV` dev/test only, never active outside explicit `CHATZY_INTEGRATION=1` test runs) that wraps `pool.query` / `pool.execute` in `src/db.js`, counting server-side SQL statements separately (`serverQueries`), rejecting excess server workload queries above per-harness ceiling, and emitting a zero-PII integer summary over an IPC channel (`process.send`) before shutdown.
2. **Campaign-Wide Budget Ledger File:**
   - Persist a temporary campaign counter file in `os.tmpdir()/chatzy-integration-budget-<suiteRunId>.json` (`mode: 0o600`, containing strictly numeric `{ harnessesCompleted, directWorkloadQueries, directCleanupQueries, serverQueries, totalQueries, cap }` — zero SQL strings, parameters, tokens, or PII).
   - Before each of the `13` `liveAuth()` harnesses starts, assert `totalQueries + perHarnessCeiling <= campaignCap` (e.g., `600` SQL ceiling across the `integration` suite); otherwise fail closed BEFORE opening DB connections or launching Vite/Chromium for subsequent tests.
3. **Reserved Cleanup Priority & RU Separation:**
   - Dedicated `directCleanupQueries` reserve MUST remain usable even when `directWorkloadQueries` or `serverQueries` hit cap so exact-ID `DELETE` cleanup completes cleanly and `chatzy-auth-fixtures-*.json` manifests do not strand needlessly.
   - Enforce statement bounds as an application-level safety fuse *inside* external TiDB Cloud Starter RU/spending caps — never treat query counts as a billing guarantee.

---

## 6. Empty-Database Phase 0 Bootstrap Specification (F6 — Spec Only)

### Why Bootstrap Is Required (Verified Against `backend/schema.sql`)
On a newly provisioned, blank TiDB Cloud Starter instance (only database/schema `chatzy` exists, `SHOW TABLES` = `[]`):
- `db:migrate:sessions` ([migrate-sessions.js:22](../../backend/scripts/migrate-sessions.js#L22)) aborts with `LEGACY_AUTH_TABLES_MISSING` unless `users` and `verification_otps` already exist.
- `db:preflight:safety` and `db:migrate:safety` ([database-preflight.js:36](../../backend/src/matchmaking/database-preflight.js#L36)) abort with `LEGACY_SCHEMA_MISSING` unless `users`, `verification_otps`, and `auth_sessions` already exist.
- `database-latency.js` (`schemaFingerprint`, [latency-diagnostic.js:92-108](../../backend/tests/helpers/latency-diagnostic.js#L92-L108)) aborts with `DIAG_SCHEMA_INVALID` unless all six tables (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`) exist with matching column definitions and indexes.

### Strict Manual Bootstrap Safety Procedure *(Zero Auto-Creation / Zero Auto-Reset)*
**Prohibitions:** No CLI script or helper may automatically create databases, reset existing databases, `DROP`/`TRUNCATE` tables, or apply DDL without separate explicit written human authorization per step.

1. **Step B0 — Target & Blank-State Verification *(Explicit Authorization Gate B0; 0 DML, 0 DDL)*:**
   - Using isolated disposable credentials (`resolveIsolatedTestDbConfig`: `CHATZY_DISPOSABLE_TEST_DB=1`, matching `CHATZY_TEST_DB_TARGET`, verified TLS, non-protected host) under read-only metadata privileges, verify:
     - `SELECT DATABASE() AS db, VERSION() AS ver` -> `db = 'chatzy'`, `TiDB` engine.
     - `SHOW VARIABLES LIKE 'tidb_txn_mode'` -> `'pessimistic'`.
     - `SHOW COLLATION LIKE 'ascii_bin'` -> non-empty.
     - `SHOW TABLES` -> **`0` tables** (or ONLY expected tables verified with `0` rows). **HARD ABORT** if any unexpected table or non-zero row count exists (`> 0` rows proves database is NOT an empty fresh disposable instance!).
2. **Step B1 — Base Phase 0 Table Creation *(Separate Explicit Authorization Gate B1; `db:bootstrap:phase0`)*:**
   - Authenticate using a temporary **DDL-scoped test user** granted strictly `CREATE`, `INDEX`, `SELECT`, `SHOW VIEW` on `chatzy.*` (**NO** `DROP`, `ALTER`, `TRUNCATE`, `DELETE`, `SUPER`, `*.*`).
   - Set `CHATZY_BOOTSTRAP_EMPTY_DB=1` plus explicit isolated `CHATZY_TEST_DB_*` (`resolveIsolatedTestDbConfig` + `assertApprovedDisposableTargetProof`) and run `npm --prefix backend run db:bootstrap:phase0` ([bootstrap-phase0.js](../../backend/scripts/bootstrap-phase0.js)). It verifies `SHOW TABLES` returns `0` existing tables (`BOOTSTRAP_TARGET_NOT_EMPTY` otherwise), extracts and executes **only** the two additive `CREATE TABLE IF NOT EXISTS` statements (`users`, `verification_otps`) from [backend/schema.sql:2-24](../../backend/schema.sql#L2-L24) (`45s` timeout), and verifies exact columns, types, PKs, indexes, and empty state (`hasRows: false`) via `inspectLegacyTables` (`0` DML writes).
   - **Partial DDL Failure & Recovery:** Because DDL statements are non-transactional across tables (`ddlIsNotTransactionallyReversible: true`), any failure mid-bootstrap or mid-migration logs `{ appliedBeforeFailure, attemptedDDL: { table, statementAcknowledged, reinspectionRequired: true }, ddlIsNotTransactionallyReversible: true }`. On failure, do **NOT** automatically `DROP` tables or rerun blind retries: inspect `SHOW TABLES` and `SHOW CREATE TABLE` on the isolated disposable target, resolve/drop only the verified partial disposable target after operator review, and re-run from Step B0.
3. **Step B2 — Session Table Migration (`001_auth_sessions.sql`) *(Separate Explicit Authorization Gate B2)*:**
   - Invoke `npm --prefix backend run db:migrate:sessions` under explicit isolated disposable env (`CHATZY_DISPOSABLE_TEST_DB=1`, `CHATZY_TEST_DB_TARGET=...`) to validate full Phase 0 `users` & `verification_otps` column/PK/index fidelity, create `auth_sessions` (`~21` queries, `45s` DDL timeout), and verify `hasRows: false` preserved (`0` DML).
4. **Step B3 — Clean DDL vs Locking Order (Stage 1B before Write-Capable Stage 1C):**
   - [migrate-matchmaking-safety.js](../../backend/scripts/migrate-matchmaking-safety.js) now strictly separates DDL (`db:migrate:safety` / `--ddl-only`, **0 DML writes**) from write-capable lock probing (`db:preflight:safety` / `--preflight`, **0 DDL**):
     - **Required sequence:** With explicit DDL authorization, apply `002_matchmaking_safety.sql` (`npm --prefix backend run db:migrate:safety -- --ddl-only`, `46–56` SQL, `0` DML) and drop DDL privileges from routine test roles -> run non-mutating **Stage 1B** (`database-latency.js`, `0` DML, empty precheck + rolled-back `FOR UPDATE` probes) -> run write-capable **Stage 1C** (`npm --prefix backend run db:preflight:safety`) under separate write authorization.

---

## 7. Audited Command & Entrypoint Classification Matrix

| Command / Entrypoint | Implementation Status | Required Isolated Env & Prerequisites | Write / Schema Effect | Authorization Needed |
|---|---|---|---|---|
| `npm --prefix backend run db:bootstrap:phase0` | **Implemented & D5 hardened** | `CHATZY_BOOTSTRAP_EMPTY_DB=1`, `CHATZY_DISPOSABLE_TEST_DB=1`, `CHATZY_TEST_DB_TARGET`, `CHATZY_TEST_DB_*` + DDL role, empty DB (`SHOW TABLES` = `0`) | **DDL ONLY (`0` DML)** (`users`, `verification_otps`) | **Bootstrap Gate B1 authorization** |
| `node backend/tests/diagnostics/database-latency.js "<dir>"` | **Implemented & D2/D3/D6 hardened** | `CHATZY_LATENCY_DIAGNOSTIC=1`, `CHATZY_DISPOSABLE_TEST_DB=1`, matching `CHATZY_TEST_DB_TARGET`, `CHATZY_TEST_DB_*`, valid non-DB config (`JWT_SECRET`, etc.), `%TEMP%\chatzy-latency-diagnosis-*` `<dir>`, `0` temp manifests, all 6 empty tables | Bounded empty-DB precheck + non-mutating metadata + **2 rolled-back `FOR UPDATE` probes** (`noDML: true`) | **Stage 1B authorization** (after Bootstrap/002 schema present & RU cap verified) |
| `npm --prefix backend run db:preflight:safety` | **Implemented & D1/D3/D5 hardened** | `CHATZY_DISPOSABLE_TEST_DB=1`, matching `CHATZY_TEST_DB_TARGET`, `CHATZY_TEST_DB_*`, `0` prior manifests, `users`/`verification_otps`/`auth_sessions` present & empty | **WRITE-CAPABLE ONLY (`0` DDL)** (`INSERT`/`UPDATE`/`DELETE` 2 synthetic users/sessions in `verifyLocking`, `49–58` est SQL) | **Stage 1C authorization** (separate write gate) |
| `npm --prefix backend run db:migrate:sessions` | **Implemented & D1/D3/D5 hardened** | `CHATZY_DISPOSABLE_TEST_DB=1`, matching `CHATZY_TEST_DB_TARGET`, `CHATZY_TEST_DB_*` + DDL role, valid `users`/`verification_otps` schema | **DDL ONLY (`0` DML)** (`CREATE TABLE IF NOT EXISTS auth_sessions`, `~24` est SQL) | **Bootstrap Step B2 / Stage 1D authorization** |
| `npm --prefix backend run db:migrate:safety` | **Implemented & D1/D3/D5 hardened** | Same as `db:migrate:sessions` + `auth_sessions` present & empty (supports explicit `--ddl-only`) | **DDL ONLY (`0` DML)** (`002_matchmaking_safety.sql` + `verifyTable`, `46–56` est SQL) | **Bootstrap Step B3 / Stage 1D authorization** |
| `$env:CHATZY_FOUNDATION_INTEGRATION="1"; npm --prefix backend run test:foundation:live` | **Implemented & F1/F2/F3 hardened** | Isolated disposable env (`CHATZY_DISPOSABLE_TEST_DB=1` + `CHATZY_TEST_DB_TARGET`), all 6 empty tables, `0` manifests | **WRITE-CAPABLE** (`2` files sequentially, `1,600` tracked ceiling + `~180` uncounted) | **Stage 4/5 authorization** (after Stage 1B RTT check clears Step 1.2 timeout concern) |
| `$env:CHATZY_INTEGRATION="1"; npm --prefix backend run test:integration` | **Implemented & F1 hardened** *(Accounting §5.1 pending)* | Isolated disposable env (`CHATZY_DISPOSABLE_TEST_DB=1` + `CHATZY_TEST_DB_TARGET`), never reads `backend/.env` creds, Chromium (`browser.js`), `0` manifests | **WRITE-CAPABLE** (`5` files / `13` `liveAuth()` harnesses, unmetered SQL `~350+` est) | **Hold pending §5.1 SQL accounting & Stage 5 authorization** |
| `test:matchmaking:live` / Stage 2–6 runner | **NOT YET IMPLEMENTED** | Requires separate build + audit task composing `createMatchmakingRuntime({ enabled: true, pool })` cleanly | **WRITE-CAPABLE** | **Separate build approval + per-stage gates (2, 3, 4, 5, 6)** |

---

## 8. Explicit Authorization Gates & Hard Stops

1. **No live TiDB operation is authorized by this document.**
2. **Gate 0 (Infra + B0/B1/B2 Bootstrap):** Provision empty disposable TiDB Cloud Starter instance, configure Starter RU/billing limits, verify isolated env & non-overlap with `backend/.env`, apply authorized empty-DB bootstrap (`users`, `verification_otps`, `auth_sessions`, and approved `002` schema if separating DDL from Stage 1C DML).
3. **Gate 1 (Stage 1A/1B):** Verify disposable target & empty state (`<= 6` row precheck), run non-mutating `database-latency.js`, validate WAN RTT vs `3s / 5s / 8s`.
4. **Gate 2 (Stage 1C / optional 1D):** Separately authorize `db:preflight:safety` (write locking probe) and verify cleanup manifest = `0`.
5. **Gate 3 (Harness Accounting & Stage 2–5):** Implement bounded SQL accounting (§5.1) for `test:integration` and missing `test:matchmaking:live` harness before running Stages 2–5 or `test:foundation:live` / `test:integration` serially.
6. **Gate 4 (Stage 6):** Separate approval after Stages 2–5 pass for the small `10`-client check only. Never automatically delete a disposable instance/branch while unresolved fixture manifests remain.
