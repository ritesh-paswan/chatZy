# chatZy — Step 1.7B Independent Post-Remediation Code Audit

- **Audit date:** 2026-12-10
- **Repository:** `chatZy` (`feature/phase1-step1.6`)
- **HEAD commit:** `8b0010d16340994ba92b8c1d52c958a2f4faf2ef` (dirty working tree containing Step 1.7B remediation edits, uncommitted per audit rules)
- **Normal `MATCHMAKING_ENABLED`:** `false` (verified preserved across config/environment)
- **Live TiDB connections executed during audit:** `0` (strictly offline static audit + mocked offline probes)
- **Final Verdict:** **`BLOCKED`** (for live TiDB execution; see §6–§7)

---

## 1. Executive Summary

An independent static code review and offline mocked probe verification was performed against the Step 1.7B safety remediation (`backend/src/test-db-env.js`, `backend/src/config.js`, `backend/src/db.js`, `backend/src/server.js`, `backend/src/matchmaking/database-preflight.js`, `backend/src/matchmaking/schema.js`, `backend/scripts/migrate-sessions.js`, `backend/scripts/migrate-matchmaking-safety.js`, `backend/tests/helpers/live-auth.js`, `backend/tests/helpers/foundation-live.js`, `backend/tests/helpers/foundation-tracker.js`, `backend/tests/helpers/latency-diagnostic.js`, `backend/tests/diagnostics/database-latency.js`, `backend/tests/latency-diagnostic.test.js`, `backend/tests/step17b-safety-remediation.test.js`, and the updated `docs/reviews/STEP1.7B-*.md` suite).

Core F1 (fail-closed isolated test DB resolution without loading `backend/.env`), F2 (`database-latency.js` `PRECHECK_SQL` + structural `targetProof` before `DATA_SQL`), F3 (`foundation-live.js` cleanup reserve ordering after `tracker.drain()`), F4–F5 (budget/scope reconciliation in Rev 2 plan), and F6 (Phase 0 bootstrap specification) show **substantial verified improvement**, and the offline backend unit suite passes **793/793**.

However, empirical mocked offline probes reproduced **remaining concrete defects and operational blockers**, most notably:
1. **`foundationLive` executes unbounded `SELECT COUNT(*)` queries *before* `PRECHECK_SQL`** (`foundation-live.js:66` -> `database-preflight.js:49`), masked by static mocks in `step17b-safety-remediation.test.js:234-241`.
2. **`database-latency.js:155` uses additive `Object.assign(process.env, ...)`**, retaining prior ambient env variables (`DOTENV_CONFIG_PATH`, `CHATZY_TEST_ENV_FILE`, `CHATZY_TEST_DB_*`) while blocking `dotenv.config()`, and `main()` (`lines 154-169`) has zero automated test coverage.
3. **Environment/proof validation gaps in `test-db-env.js`** (forgeable plain-object `targetProof`, unblocked `DB_USER` / `<6`-char password reuse from protected `.env`, `CHATZY_TEST_ENV_FILE` ignoring `NODE_ENV=production` / `MATCHMAKING_ENABLED=true`, and unprefixed `DB_*` acceptance).
4. **Over-broad `isAllowedCleanupSql` regex guards** (`DELETE ... WHERE 1=1`, `SELECT ... INTO OUTFILE`) and unbudgeted post-cleanup `rawPool` inspection in `foundation-live.js`.
5. **Bootstrap & script mismatch against Rev 2 §6 B3** (no DML-free script to apply `002_matchmaking_safety.sql` without running write-capable `verifyLocking()`, and missing Phase 0 schema bootstrap execution tooling).

Live TiDB execution therefore remains **`BLOCKED`** pending code fixes and external disposable TiDB Cloud / billing prerequisites.

---

## 2. Verified Fixes (What Actually Holds in Code)

### F1 — Fail-Closed Isolated Test DB Environment (`live-auth.js`, `config.js`, Migrations)
- **`backend/src/test-db-env.js`:** `resolveEnvFileConfig` (`120-156`) rejects filenames matching `/^\.env(?:\.|$)/i` and paths located inside repository or backend directories, requires `CHATZY_DISPOSABLE_TEST_DB=1` and matching `CHATZY_TEST_DB_TARGET`, rejects localhost/loopback/`.invalid` hosts, enforces `database === 'chatzy'` and `SSL === 'true'` (`TLSv1.2`, `rejectUnauthorized: true`, `verifyIdentity: true`), and blocks host or password (`length >= 6`) reuse from protected `.env` files (`collectProtectedEnvData`, `79-118`).
- **`backend/src/config.js:5-12`:** Skips `dotenv.config()` whenever any of `CHATZY_DISABLE_DOTENV`, `CHATZY_DISPOSABLE_TEST_DB`, `CHATZY_INTEGRATION`, `CHATZY_FOUNDATION_INTEGRATION`, or `CHATZY_LATENCY_DIAGNOSTIC` equals `'1'`, while preserving normal app startup and `MATCHMAKING_ENABLED=false` (`line 31`).
- **`backend/tests/helpers/live-auth.js:36-94, 179-195`:** No longer reads `backend/.env` credentials or spreads local env over `process.env`; resolves DB via `resolveIsolatedTestDbConfig`, snapshots hashes of protected `.env` files before/after (`179-181`), spawns the child `server.js` via `buildSanitizedChildEnv` (`CHATZY_DISABLE_DOTENV=1`), and sanitizes error output without secret leakage.
- **`backend/scripts/migrate-sessions.js:17` & `backend/scripts/migrate-matchmaking-safety.js:26`:** Both fail closed via `resolveIsolatedTestDbConfig` prior to any DB connection attempt, confirmed offline (`migration-scripts fail closed` test passing).

### F2 — Bounded `PRECHECK_SQL` and Target Proof in Latency Diagnostic (`database-latency.js`, `latency-diagnostic.js`)
- **`backend/tests/helpers/latency-diagnostic.js:52`:** Defines `PRECHECK_SQL` using `EXISTS(SELECT 1 FROM \`<table>\` LIMIT 1)` across all 6 `TABLE_NAMES` (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`), verified against `verifyEmptyDatabaseRows` (`54-60`).
- **`backend/tests/diagnostics/database-latency.js:71-82, 153-165`:** CLI gate (`153`) aborts immediately with `DIAG_EXPLICIT_OPT_IN_REQUIRED` if `CHATZY_LATENCY_DIAGNOSTIC !== '1'` (verified directly via `node backend/tests/diagnostics/database-latency.js` exiting code `1`); `runControlledDiagnostic` runs `assertApprovedDisposableTargetProof(targetProof)` (`71`), verifies `plan.empty_before?.sql === PRECHECK_SQL` (`72`), executes `empty_before` (`81`) strictly before `data_before` (`82`), and reserves `3` cleanup requests via `DiagnosticControl(plan, { cleanupReserve: 3 })` (`165`).

### F3 — Cleanup Reserve Ordering and Reconciliation (`foundation-live.js`, `foundation-tracker.js`)
- **`backend/tests/helpers/foundation-live.js:189-198` & `backend/tests/helpers/foundation-tracker.js:10, 219-238, 314-317`:** After workload execution (`maxWorkload <= 600`, `maxCleanup <= 200`, hard total ceiling `<= 800`), `foundationLive` calls `await tracker.drain({ closeAdmission: true })` (`190`) and only *then* flips `state.cleanup = true; state.cleanupStage = 'reconcile'` (`191-192`) before invoking `reconcileCreation` and `reconcileSafety`.
- While `closed` is set in `foundation-tracker.js`, `HARNESS_ADMISSION_CLOSED` blocks all non-maintenance operations (`isCurrentMaintenance` checks `maintenanceNames`), preserving exact-ID fixture cleanup (`reconcile` -> `delete`) even when the `600`-statement workload limit is hit, while leaving recovery manifests intact when a write outcome is `WRITE_OUTCOME_UNKNOWN` or cleanup budget exhausts (`step17b-safety-remediation.test.js` F3 tests #11–#13 PASS).

### F4–F6 — Documentation Reconciliation (`STEP1.7B-LIVE-TIDB-TEST-PLAN.md`)
- Correctly reconciles the two `foundation-live` files (up to `1,600` tracked statements plus uncounted operations), `5` integration test files / `13` `liveAuth()` harnesses, updated Stage `1B` (`23–24`/`30`), Stage `1C` (`49–58`), and Stage `1D` (`84–93`) statement budgets, and the `~3,805+` planning estimate with explicit warning that statement counts are **not** TiDB RU/billing caps.
- Includes bounded integration accounting design (§5.1) and staged Phase 0/foundation bootstrap procedure (§6 Steps B0–B3).

---

## 3. Remaining Defects (File & Line Evidence)

### D1 (High) — `foundationLive` Executes Unbounded `SELECT COUNT(*)` Before `PRECHECK_SQL`
- **Locations:** `backend/tests/helpers/foundation-live.js:66-75`, `backend/src/matchmaking/database-preflight.js:49`, `backend/scripts/migrate-matchmaking-safety.js:32`, `backend/tests/step17b-safety-remediation.test.js:234-241`
- **Mechanism:** `foundationLive` calls `await inspectDb(verified.connection)` at `foundation-live.js:66` *before* reaching `PRECHECK_SQL` at `line 74`. In real execution, `inspectDatabase()` (`database-preflight.js:49`) runs unbounded `SELECT COUNT(*) AS n FROM \`${name}\`` on `users`, `verification_otps`, and `auth_sessions` before `foundation-live.js:68` checks `entry.count !== 0`. Likewise, `migrate-matchmaking-safety.js:32` (`--preflight` and migration) invokes `inspectDatabase()` without running a `LIMIT 1` `PRECHECK_SQL` existence guard first.
- **Why missed in tests:** `step17b-safety-remediation.test.js:234-241` injected a stub `inspectDatabase` returning static `{ count: 0 }` entries, masking real SQL executed by `inspectDatabase()`.
- **Offline Mocked Probe Proof:** Running `foundationLive` with real `inspectDatabase` and mocked empty safety tables / populated legacy tables produced:
  - `PROBE1_ERR_CODE: FIXTURE_TARGET_NOT_EMPTY`
  - `PROBE1_FIRST_COUNT_IDX: 4`, `PRECHECK_IDX: -1`
  - `PROBE1_COUNT_BEFORE_PRECHECK: true`
  - `PROBE1_COUNTS_AND_PRECHECK: ["SELECT COUNT(*) AS n FROM `users`","SELECT COUNT(*) AS n FROM `verification_otps`","SELECT COUNT(*) AS n FROM `auth_sessions`"]`

### D2 (High) — `database-latency.js` `main()` Additive `Object.assign` Leak & Config Fragility
- **Locations:** `backend/tests/diagnostics/database-latency.js:154-160, 170-173`, `backend/src/test-db-env.js:336-349`
- **Mechanism:** `database-latency.js:155` runs `Object.assign(process.env, buildSanitizedChildEnv(process.env, isolated))`. Because `Object.assign` only overwrites keys present in the returned object, pre-existing ambient variables stripped by `buildSanitizedChildEnv` (`DOTENV_CONFIG_PATH`, `CHATZY_TEST_ENV_FILE`, `CHATZY_TEST_DB_*`) remain alive on `process.env`. Additionally, if required non-DB settings (`JWT_SECRET`, `OTP_HMAC_KEY`, `WEB_ORIGINS`, `ALLOWED_COLLEGE_DOMAINS`) are absent from parent `process.env`, `main()` imports `config.js` at `line 156` (with `dotenv.config()` disabled by `CHATZY_DISABLE_DOTENV=1`) and throws `Error` converted to generic `DIAG_OPERATION_FAILED` (`line 171`).
- **Offline Probe Proof:** `PROBE2_OBJECT_ASSIGN_LEAKS_OLD_KEYS: true C:\outside\my.env` (`CHATZY_TEST_ENV_FILE` persisted on target env object after `Object.assign`).

### D3 (Medium-High) — Bypass / Weak Validation Paths in `test-db-env.js` and `database-preflight.js`
- **Plain forgeable `targetProof` (`backend/src/test-db-env.js:315-330`):** `assertApprovedDisposableTargetProof()` checks only plain boolean/string keys (`approved === true`, `disposableConfirmed === true`, `isolatedFromEnvFile === true`, `database === 'chatzy'`, `target`) rather than an unforgeable `Symbol` or module-private `WeakSet` issued solely by `resolveIsolatedTestDbConfig()`.
  - *Probe:* `PROBE_FORGEABLE_TARGET_PROOF: true` on a synthesized plain object passed without calling `resolveIsolatedTestDbConfig()`.
- **Incomplete protected credential/user exclusion (`backend/src/test-db-env.js:89-92`):** `collectProtectedEnvData` checks protected `DB_HOST`s and `DB_PASSWORD`s (`>= 6` chars), omitting protected `DB_USER` reuse (`PROBE4_ALLOWS_PROTECTED_DB_USER: dev_owner`) and short protected passwords `< 6` chars (`PROBE4_ALLOWS_SHORT_PROTECTED_PASS: true`).
- **`CHATZY_TEST_ENV_FILE` ignores non-DB safety flags (`backend/src/test-db-env.js:120-156, 202-227`):** `resolveEnvFileConfig` reads only `DB_KEYS` and `CHATZY_TEST_DB_TARGET`, failing to reject `NODE_ENV=production` or `MATCHMAKING_ENABLED=true` defined inside that isolated env file (`PROBE2_FILEENV_IGNORES_PROD_AND_MM: true`). If `buildSanitizedChildEnv` is used or `config.js` runs with ambient env, those settings are only caught later if propagated to `process.env`.
- **Unprefixed `DB_*` acceptance (`backend/src/test-db-env.js:163-179`):** When `CHATZY_TEST_DB_*` keys are all unset, `readInlineValues` falls back to unprefixed `DB_*` (`source: 'explicit_db_env'`), confirmed by `PROBE5_UNPREFIXED_EXPLICIT_DB_ACCEPTED: explicit_db_env other.tidb.test`. While `protectedData` blocks exact `.env` host/password matches, pre-populated ambient `DB_*` (for example from shell exports or `NODE_OPTIONS` hooks pointing elsewhere) is treated as an explicit test config.
- **Unprotected direct entry points (`backend/src/matchmaking/database-preflight.js:12-109`):** `verifiedConnection`, `inspectDatabase`, and `verifyLocking` validate only `db.database === 'chatzy'` and TLS flags (`line 13`), without verifying `resolveIsolatedTestDbConfig()` or `assertApprovedDisposableTargetProof()`.

### D4 (Medium) — Over-Broad Cleanup SQL Predicate & Unbudgeted Post-Cleanup Inspection in `foundation-live.js`
- **Locations:** `backend/tests/helpers/foundation-live.js:17-29, 86-110, 228-231`
- **Mechanism:**
  1. `isAllowedCleanupSql` (`17-29`) in `'delete'` stage authorizes any SQL matching `^DELETE FROM <table_list> WHERE ` or `^SELECT COUNT\(\*\) AS n FROM <table_list> WHERE ` — accepting `DELETE FROM users WHERE 1=1` (`PROBE3_WHERE_1_EQUALS_1: true`) rather than binding exact fixture ID predicates.
  2. In `'reconcile'` stage, prefix matching allows `SELECT * FROM users INTO OUTFILE '/tmp/x'` (`PROBE3_SELECT_INTO_OUTFILE: true`) and does not restrict SQL operations by `record.name` (`reconcileCreation` / `reconcileSafety` vs `fixture_cleanup`).
  3. Post-cleanup verification (`foundation-live.js:228-231`) calls `inspectDatabase` and `databaseFingerprint` directly on unbudgeted `rawPool.getConnection()` after cleanup budget tracking finishes.
  4. Cleanup enforces statement count (`maxCleanup <= 200`), not an explicit overall cleanup wall-clock budget.

### D5 (Medium) — Bootstrap & Migration Gaps Relative to Rev 2 Plan
- **Locations:** `backend/scripts/migrate-sessions.js:31`, `backend/scripts/migrate-matchmaking-safety.js:26-46`, `docs/reviews/STEP1.7B-LIVE-TIDB-TEST-PLAN.md` §6 Step B3
- **Mechanism:**
  - Rev 2 §6 Step B3 states `002_matchmaking_safety.sql` DDL + `verifyTable` should be applied with **0 DML writes** before Stage 1B, yet `migrate-matchmaking-safety.js:34` unconditionally executes write/lock-capable `verifyLocking(isolated.db)` (`INSERT`/`UPDATE`/`DELETE` + `%TEMP%` manifest in `os.tmpdir()`) before `--preflight` or DDL (`37-46`). No separate DDL-only bootstrap script exists for `002` or for Phase 0 `schema.sql` (§6 Step B1).
  - `migrate-sessions.js:31` checks only that `users` and `verification_otps` table names appear in `SHOW TABLES` prior to running `001_auth_sessions.sql` DDL (`35`), deferring column-type and index validation to downstream preflight checks.
  - Multi-statement DDL in `002_matchmaking_safety.sql` (`matches`, `user_blocks`, `user_reports`) is non-atomic across tables (`ddlIsNotTransactionallyReversible: true`); failure after statement 1 or 2 requires manual inspection/cleanup.

### D6 (Low-Medium) — Diagnostic Precheck TOCTOU & Stranded Manifest on Pre-DML Stop
- **Locations:** `backend/tests/diagnostics/database-latency.js:80-83, 146`, `backend/tests/helpers/latency-diagnostic.js:234`
- **Mechanism:**
  - `database-latency.js:80-83` executes `schema_before`, `empty_before` (`PRECHECK_SQL`), `data_before` (`DATA_SQL`), and `scope_before` in separate non-locking snapshots on `mainLease` (documented TOCTOU window if external writes arrive after `PRECHECK_SQL`, though `DATA_SQL` itself remains bounded by `LIMIT 10001`).
  - `createRecovery` writes `chatzy-latency-fixtures-<runId>.json` in `os.tmpdir()` before `runControlledDiagnostic` runs (`database-latency.js:162`). Any pre-DML stop (`DIAG_DATABASE_NOT_EMPTY`, `DIAG_TLS_NOT_VERIFIED`, `DIAG_SCOPE_OVERLAP`) leaves `fingerprintsVerified = false`, so `manifestRemoved = false` (`line 146`) even when `0` DML statements ran (`PROBE_DIAG_EMPTY_RES`), blocking retries via `assertNoFixtureRecovery()` until manually cleared.

---

## 4. Migration, Schema & Bootstrap Audit

| Component | Target Validation Before Connect | DDL / DML Boundary | Idempotency & Reversibility | Findings |
|---|---|---|---|---|
| `backend/schema.sql` (Rev 2 §6 B1) | No executable wrapper script; relies on manual operator/tool targeting | Pure Phase 0 DDL (`users`, `verification_otps`) using `CREATE TABLE IF NOT EXISTS` | Not transactional; skips structural drift check if tables already exist | Must remain manual/gated until a dedicated isolated B1 bootstrap wrapper validates empty DB + TLS + column schema. |
| `backend/scripts/migrate-sessions.js` (`001_auth_sessions.sql`) | **Yes** (`resolveIsolatedTestDbConfig` at `line 17`) | DDL-only (`CREATE TABLE IF NOT EXISTS auth_sessions`) after `SHOW TABLES` (`31`) | `IF NOT EXISTS` + post-DDL column/index check (`37-46`), `45000ms` timeout | Checks only existence of `users` and `verification_otps` names before DDL (`31`), not column/index fidelity beforehand. |
| `backend/scripts/migrate-matchmaking-safety.js` (`002_matchmaking_safety.sql`) | **Yes** (`resolveIsolatedTestDbConfig` at `line 26`) + `assertNoFixtureRecovery()` (`27`) | Invokes `inspectDatabase` (`32`, 3x `SELECT COUNT(*)`) + unconditional DML `verifyLocking` (`34`) **before** DDL (`37-46`) | 3 sequential `CREATE TABLE IF NOT EXISTS` DDL statements (`ddlIsNotTransactionallyReversible: true`), `45000ms` timeout each | Incompatible with Rev 2 §6 B3 requirement to apply `002` with `0` DML writes prior to Stage 1B; `--preflight` also triggers DML `verifyLocking`. |
| Least-privilege boundary | Requires DDL privileges (`CREATE`) in Stage 1D | Scripts do not verify absence of global `SUPER`/cross-schema grants | N/A | Grant checks remain procedural Stage 1A prerequisites (`SHOW GRANTS FOR CURRENT_USER()`). |

---

## 5. Verification Results & Test Coverage Gaps

### Checks Run Directly During Audit
- **`npm --prefix backend test`** (offline backend unit suite, zero TiDB connections): **793 / 793 PASS**, `0` fail, `0` skipped (`36,430.76 ms`).
- **`node --test backend/tests/step17b-safety-remediation.test.js`:** **13 / 13 PASS**.
- **`node --test backend/tests/latency-diagnostic.test.js`:** **18 / 18 PASS**.
- **`node --check` (15 audited backend JS files):** PASS (`SYNTAX_OK: 15 files`).
- **`node backend/tests/diagnostics/database-latency.js` (no opt-in env):** Exited `1` cleanly with `{"status":"STOPPED","error":"DIAG_EXPLICIT_OPT_IN_REQUIRED","recoveryRequired":true}`.
- **`git diff --check`:** Clean exit `0` (zero whitespace errors).
- **Document integrity:** Hashes of all four prior Step 1.7B review docs preserved identically; `chatzy-unit6.1-corrections.patch` preserved; `backend/.env` untouched; zero `chatzy-*fixtures*.json` manifests left in `%TEMP%`.

### Material Mocked-vs-Production Differences & Coverage Gaps
1. **Unverified `database-latency.js` `main()` execution path (`lines 154-169`):** Tests call `runControlledDiagnostic()` directly with mock `pool` and `targetProof`, leaving CLI arg parsing, `Object.assign` env cleanup, `config.js` re-validation under `CHATZY_DISABLE_DOTENV=1`, and `mysql.createPool` TLS wiring uncovered.
2. **Mocked `inspectDatabase` masking D1 (`step17b-safety-remediation.test.js:234-241`):** Static mock hid real `SELECT COUNT(*)` queries firing ahead of `PRECHECK_SQL`.
3. **Unmetered `test:integration` harnesses (`5` files, `13` `liveAuth()` instances):** `live-auth.js` does not enforce a SQL budget tracker, cleanup reserve, or exact-fixture recovery manifest, and is not covered by a single-command offline SQL-budget simulation.
4. **Unimplemented Stage 2–6 matchmaking live suite:** `npm --prefix backend run test:matchmaking:live` does not exist in `backend/package.json`.
5. **Simulated TiDB behavior:** Offline tests mock synchronous/scripted `mysql2` error codes (`PROTOCOL_CONNECTION_LOST`) rather than real TiDB pessimistic locking latencies, TLS certificate verification, or `INFORMATION_SCHEMA.SLOW_QUERY` privilege availability on TiDB Cloud Starter.

---

## 6. Security & Database Safety Assessment

- **Credential & `.env` Protection:** Greatly improved. `live-auth.js` and migration scripts are no longer coupled to `backend/.env` fallback credentials, and `config.js` safely gates `dotenv.config()` across all five live test flags without breaking normal startup or altering `MATCHMAKING_ENABLED=false`. Remaining weaknesses in `test-db-env.js` (unblocked `DB_USER` / `<6`-char passwords, `CHATZY_TEST_ENV_FILE` non-DB flags, additive `Object.assign` in `database-latency.js`) should be hardened before live campaigns.
- **Target Isolation Safety:** Structural `targetProof` is bypassable by internal test callers, and `database-preflight.js` relies on callers (`foundationLive`, migration scripts) enforcing `resolveIsolatedTestDbConfig()` rather than guarding its own entry points. In addition, `foundationLive` (`66`) and `migrate-matchmaking-safety.js` (`32`) inspect/count legacy tables prior to `PRECHECK_SQL`.
- **Fixture & Data Integrity Safety:** Exact-ID fixture reconciliation after workload budget exhaustion (`foundation-live.js:190-192`) is genuinely fixed and preserves `WRITE_OUTCOME_UNKNOWN` recovery manifests without unsafe deletion, but the over-broad `isAllowedCleanupSql` predicate regex and unbudgeted post-cleanup `rawPool` inspection weaken defense-in-depth.

---

## 7. Required Changes Before Live Testing & Final Verdict

### Required Code Changes Before Stage 1B / 1C / 1D
1. **Fix precheck ordering (D1):** Run bounded `PRECHECK_SQL` (and verify disposable target/emptiness) *before* `inspectDatabase` executes `SELECT COUNT(*)` in `foundationLive` (`foundation-live.js:66-75`) and `migrate-matchmaking-safety.js:32` (or make `inspectDatabase` skip `COUNT(*)` behind an explicit bounded precheck flag). Replace the mock in `step17b-safety-remediation.test.js` F2 with real `inspectDatabase` SQL ordering assertions.
2. **Harden `database-latency.js` CLI env & coverage (D2):** Delete stripped ambient env keys (`DOTENV_CONFIG_PATH`, `CHATZY_TEST_ENV_FILE`, `CHATZY_TEST_DB_*`) from `process.env` instead of relying on additive `Object.assign`, surface explicit missing-config codes rather than opaque `DIAG_OPERATION_FAILED` during `config.js` validation, and add an offline subprocess/mocked `main()` test (stopping safely before real socket connect). Also confirm pre-DML abort manifest policy so operators do not misinterpret empty precheck stops as partial writes.
3. **Tighten `test-db-env.js` & `database-preflight.js` invariants (D3):** Mint an unforgeable `Symbol`/private `WeakSet` token inside `resolveIsolatedTestDbConfig()` checked by `assertApprovedDisposableTargetProof()`; reject protected `DB_USER` reuse and short protected passwords; validate `NODE_ENV` / `MATCHMAKING_ENABLED` inside `CHATZY_TEST_ENV_FILE`; require `CHATZY_TEST_DB_*` prefix for live diagnostic/migration/foundation entry points (or explicitly fence unprefixed `DB_*`); and enforce target proof in `database-preflight.js`.
4. **Tighten `foundation-live.js` cleanup SQL & budget accounting (D4):** Restrict `'delete'` SQL to exact-ID parameterized predicates, disallow `INTO OUTFILE` / `FOR UPDATE` abuses in `'reconcile'`, enforce cleanup stage-to-operation alignment and wall-clock bounds, and route post-cleanup checks through a bounded/accounted verifier or explicitly disclosed post-check allowance.
5. **Reconcile Bootstrap / Migration Scripts with Rev 2 §6 B3 (D5):** Provide an explicit DDL-only / `--no-write-probe` bootstrap mode or separated scripts so `002_matchmaking_safety.sql` can be applied and verified cleanly with `0` DML writes prior to Stage 1B, and validate Phase 0 column/index schemas before running `001_auth_sessions.sql`.

### Infrastructure & Accounting Prerequisites (Carried Forward Before Live Stages)
- Independently provisioned, empty, disposable **TiDB Cloud Starter** instance with dedicated least-privilege test credentials and verified RU/spending alerts/hard caps (Stage 1A).
- SQL statement metering and exact-fixture cleanup protections in `live-auth.js` before running `test:integration` (§5.1 design).
- Implementation of Stages 2–6 live matchmaking runner (`test:matchmaking:live`) after Stages 1A–1D pass.

### Final Verdict: **`BLOCKED`**

While the Step 1.7B remediation substantially resolved silent `backend/.env` fallback (`live-auth.js`, migration scripts), added bounded `PRECHECK_SQL` to `database-latency.js`, and repaired `foundationLive` post-exhaustion cleanup ordering, **live TiDB execution remains `BLOCKED`**. Concrete code-level bypasses and safety gaps (unbounded `SELECT COUNT(*)` ahead of `PRECHECK_SQL` in `foundationLive` and migration preflight, additive `Object.assign` leakage and untested `main()` path in `database-latency.js`, forgeable `targetProof` / `test-db-env.js` gaps, over-broad cleanup SQL allowlist, and lack of a DML-free `002` bootstrap matching Rev 2 §6 B3) must be corrected alongside external disposable TiDB Cloud provisioning and budget controls before authorizing Stage 1A/1B or any live test run.
