# chatZy — Step 1.7B Second Safety Remediation Report (D1–D6)

- **Date:** 2026-12-10
- **Branch:** `feature/phase1-step1.6`
- **Base HEAD commit:** `8b0010d16340994ba92b8c1d52c958a2f4faf2ef` (working tree intentionally uncommitted per remediation rules)
- **Normal `MATCHMAKING_ENABLED`:** `false` (preserved; runtime & config guard unchanged; production deadlines `3,000 / 5,000 / 8,000 ms` unchanged)
- **Live TiDB connections executed:** `0` (strictly offline remediation + mocked/subprocess offline verification)
- **Audit reference:** [STEP1.7B-POST-REMEDIATION-AUDIT.md](STEP1.7B-POST-REMEDIATION-AUDIT.md)
- **Final Execution Readiness Verdict:** **Locally Remediated for D1–D6 (Pending Re-Audit); Live Execution Remains `GATED / BLOCKED` Pending External Disposable TiDB Cloud Prerequisites & Missing Integration/Runtime Harnesses**

---

## 1. D1–D6 Root Causes, Implemented Fixes & Explicit Limitations

### D1 — Unbounded `SELECT COUNT(*)` Before Emptiness Checks
- **Root cause:**
  1. `foundationLive()` called `inspectDatabase(verified.connection)` before `PRECHECK_SQL`, causing `database-preflight.js` to run unbounded `SELECT COUNT(*) AS n FROM \`${name}\`` queries on `users`, `verification_otps`, and `auth_sessions` ahead of bounded `LIMIT 1` checks.
  2. `migrate-matchmaking-safety.js` called `inspectDatabase()` with no `LIMIT 1` emptiness check, and `migrate-sessions.js` ran `(SELECT COUNT(*) FROM users)` / `(SELECT COUNT(*) FROM verification_otps)` before and after DDL.
  3. Static mocks in `step17b-safety-remediation.test.js` bypassed `inspectDatabase()` and masked SQL execution ordering.
- **Fixes implemented:**
  - `backend/src/matchmaking/database-preflight.js`: replaced `SELECT COUNT(*) AS n` inside shared `inspectLegacyTables` (`L43-L65`) with bounded `SELECT EXISTS(SELECT 1 FROM \`${name}\` LIMIT 1) AS has_rows` (returning `{ ddlHash, hasRows }` and failing closed if `hasRows !== 0` when `requireEmpty` is set); added `verifyEmptyTables(connection, tableNames)` (`L67-L78`) using a single bounded `EXISTS(... LIMIT 1)` union probe over present tables.
  - `backend/tests/helpers/foundation-live.js`: runs `PRECHECK_SQL` (`EXISTS(... LIMIT 1)` across all 6 tables) immediately after `verifiedConnection()` and **before** `inspectDatabase()` or `databaseFingerprint()`, failing closed with `FIXTURE_TARGET_NOT_EMPTY` (or missing-migration guidance on `ER_NO_SUCH_TABLE`/`42S02`).
  - `backend/scripts/migrate-matchmaking-safety.js`: executes `verifyEmptyTables()` prior to `inspectDatabase(..., { requireEmpty: true })`.
  - `backend/scripts/migrate-sessions.js`: switched legacy table validation to shared `inspectLegacyTables()` (`EXISTS(... LIMIT 1)`, zero `COUNT(*)` queries).
  - Updated existing schema pool stubs in `backend/tests/helpers/integrated-runtime.js` (`L162-L166`) and `backend/tests/runtime-composition.test.js` (`L152-L156`) to handle `SELECT EXISTS(... LIMIT 1) AS has_rows` identically to `inspectDatabase()`.
- **Limitations:** `verifyEmptyTables()` checks only tables currently listed in `SHOW TABLES`, and `databaseFingerprint()` in `foundation-live.js` remains capped at `LIMIT 10001` rows after precheck succeeds.

### D2 — Diagnostic Environment Leakage & Untested `main()` Execution Path
- **Root cause:** `database-latency.js` `main()` merged `buildSanitizedChildEnv()` onto `process.env` via additive `Object.assign`, leaving dropped ambient variables (`DOTENV_CONFIG_PATH`, `CHATZY_TEST_ENV_FILE`, extra `CHATZY_TEST_DB_*`) alive on `process.env`; imported `config.js` before validating required non-DB variables (converting missing `JWT_SECRET`/`OTP_HMAC_KEY` into opaque `DIAG_OPERATION_FAILED`); and had zero automated coverage of `main()`.
- **Fixes implemented:**
  - `backend/src/test-db-env.js`: added `applySanitizedProcessEnv(targetEnv, isolatedConfig, extraEnv)` (`L420-L429`), explicitly deleting stripped keys (`DOTENV_CONFIG_PATH`, `CHATZY_TEST_ENV_FILE`, stale `CHATZY_TEST_DB_*`, ambient `DB_*`, `dotenv` `NODE_OPTIONS` preloads) from `targetEnv` before assigning clean child env values.
  - `backend/tests/diagnostics/database-latency.js`: extracted `validateRequiredNonDbEnv(env)` (`L35-L51`) validating `NODE_ENV`, `MATCHMAKING_ENABLED`, `HOST`, `JWT_SECRET`, `OTP_HMAC_KEY`, `WEB_ORIGINS`, `ALLOWED_COLLEGE_DOMAINS`, `TRUST_PROXY_HOPS`, and `COOKIE_SAMESITE` **before** importing `config.js` or creating a pool (never embedding secret values in `DiagnosticError`); extracted `runLatencyDiagnosticMain()` (`L225-L290`) called by `main()` (`L292-L296`) so CLI startup, path validation, `assertNoFixtureRecovery()`, `configLoader()`, and `mysql.createPool()` are testable offline.
- **Limitations:** If invoked with `NODE_OPTIONS=--require dotenv/config` and `dotenv` installed, Node's own CJS preloader executes before module code; `resolveIsolatedTestDbConfig()` blocks any `NODE_OPTIONS` matching `/dotenv/i` (`TEST_DB_DOTENV_FORBIDDEN`) prior to reading config or opening any connection.

### D3 — Forgeable Target Proofs & Weak Environment/Credential Validation
- **Root cause:** `assertApprovedDisposableTargetProof()` accepted any plain forged object with matching boolean/string keys; `collectProtectedEnvData()` ignored `DB_USER` and protected passwords shorter than `6` chars; `resolveEnvFileConfig()` ignored `NODE_ENV`/`MATCHMAKING_ENABLED` inside `CHATZY_TEST_ENV_FILE`; `readInlineValues()` fell back to unprefixed `DB_*` when `CHATZY_TEST_DB_*` was absent; and `database-preflight.js` entry points did not enforce `targetProof`.
- **Fixes implemented (`backend/src/test-db-env.js` & entry points):**
  - Replaced structural trust with a module-private `WeakMap` (`APPROVED_TARGET_PROOFS`, `L12`, registered exclusively in `resolveIsolatedTestDbConfig()`, `L329`) checked by `assertApprovedDisposableTargetProof(targetProof, db)` (`L363-L391`), validating host/port/user/database equality when `db` is supplied.
  - Preserved explicit separation between local isolation checks and external cloud ownership (`ownershipVerifiedExternally: false`, `authorizationScope: 'process_local_isolation_only'`, `L321-L322`).
  - Updated `collectProtectedEnvData` (`L80-L124`) to collect protected `DB_USER`s and protected `DB_PASSWORD`s of **any** non-empty non-placeholder length (removing the `length >= 6` threshold).
  - Extracted `validateSafetyFlags()` (`L126-L156`) rejecting forbidden/conflicting `NODE_ENV` and `MATCHMAKING_ENABLED` values across both ambient `env` and `CHATZY_TEST_ENV_FILE`.
  - Removed unprefixed `DB_*` fallback in `readInlineValues()` (`L199-L230`: `TEST_DB_UNPREFIXED_FORBIDDEN` for unprefixed-only DB settings; `TEST_DB_CONFIG_AMBIGUOUS` preserved for partial mixes; `TEST_DB_CONFIG_CONFLICT` preserved for mismatches).
  - Enforced `assertApprovedDisposableTargetProof(targetProof, db)` at `verifiedConnection()` (`database-preflight.js:28-31`), `verifyLocking()` (`database-preflight.js:88-90`), `liveAuth()` (`live-auth.js:42`), `foundationLive()` (`foundation-live.js:206`), `runPhase0Bootstrap()` (`bootstrap-phase0.js:55`), `runSessionMigration()` (`migrate-sessions.js:21`), and `runSafetyMigration()` (`migrate-matchmaking-safety.js:28`).
- **Limitations:** `targetProof` proves process-local configuration isolation inside the current Node process and does **not** verify external TiDB Cloud project/cluster ownership or branch emptiness; operator Stage 1A verification remains mandatory.

### D4 — Broad Cleanup SQL Predicates, Deadline Absence & Unbudgeted Post-Cleanup Inspection
- **Root cause:** `isAllowedCleanupSql()` permitted regex prefixes like `DELETE FROM users WHERE ...` (allowing `WHERE 1=1`) and `SELECT ... INTO OUTFILE`, ignored operation/stage/parameter checks, enforced no overall cleanup deadline, and ran post-cleanup `inspectDatabase` + `databaseFingerprint` on unbudgeted `rawPool.getConnection()`.
- **Fixes implemented (`backend/tests/helpers/foundation-live.js`, `foundation-tracker.js`):**
  - Replaced regex `WHERE` matching in `isAllowedCleanupSql(statement, stage, context)` (`L51-L132`) with exact-SQL lookup maps:
    - `'reconcile'`: accepts only transaction control plus exact parameterized reconciliation statements from `MatchmakingRepository` (and bounded `SELECT id FROM matches WHERE creation_key=? FOR UPDATE` compatibility), requires operation name in `['reconcileCreation', 'reconcileSafety']` when provided, checks exact `?` arg counts, and binds IDs to owned manifest/scope IDs (`matchesOwnedReconcileValues`).
    - `'delete'`: accepts only the exact `12` exact-ID parameterized `DELETE` / `SELECT COUNT(*) AS n` templates (`WHERE id=? AND ...`), requires `operationName === 'fixture_cleanup'` when provided, and validates parameter ownership against `manifest` (`matchesOwnedDeleteValues`) — rejecting `DELETE FROM users WHERE 1=1`, `LIKE` wildcards, unowned IDs, comments (`--`, `/*`, `#`), `;`, `INTO OUTFILE`, `INTO DUMPFILE`, `LOAD_FILE`, `SLEEP`, and `BENCHMARK`.
    - `'verify'`: added explicit stage accepting only `fixture_verify` read-only schema/existence/bounded `LIMIT 10001` digest queries (`isApprovedVerifySql`).
  - Passed `{ values, operationName, maintenance }` from `FoundationTracker.wrapPool` (`foundation-tracker.js:280`) into `foundationLive`'s `budget(statement, meta)` (`foundation-live.js:230-252`).
  - Added bounded cleanup wall-clock deadline (`cleanupDeadlineMs`, default `120,000 ms`, `foundation-live.js:216, 250, 313`) retaining `manifestPath` on expiration.
  - Routed post-cleanup `inspectDatabase()` and `databaseFingerprint()` through `tracker.run('fixture_verify', ..., { maintenance: true })` and TLS-verified `pool.getConnection()` (`foundation-live.js:355-367`), bringing post-cleanup checks inside `cleanupQueries <= maxCleanup` (`200`) and `maxTotal` (`800`).
- **Limitations:** Standalone calls to `isAllowedCleanupSql(sql, stage)` without `context.values`/`context.manifest` verify exact template structure only; `'verify'` digest validation verifies identifiers/tables cleanly within `LIMIT 10001`.

### D5 — Bootstrap & Migration Alignment with Rev 2 §6
- **Root cause:** No DDL-only script existed for Rev 2 §6 B1 (`schema.sql` `users`/`verification_otps`), `migrate-matchmaking-safety.js` executed write-capable `verifyLocking()` inside DDL migrations (`0` DML requirement in §6 B3 violated), and `migrate-sessions.js` checked only `SHOW TABLES` table names before executing `001_auth_sessions.sql`.
- **Fixes implemented:**
  - Created `backend/scripts/bootstrap-phase0.js` (`db:bootstrap:phase0` in `backend/package.json:12`), gated on explicit `CHATZY_BOOTSTRAP_EMPTY_DB=1` + `resolveIsolatedTestDbConfig()` + `assertApprovedDisposableTargetProof()`. Validates strictly 2 Phase 0 DDL statements (`phase0Statements`, `users` & `verification_otps`), rejects non-blank DBs (`BOOTSTRAP_TARGET_NOT_EMPTY`), executes DDL with zero DML writes, verifies exact schema/empty state via `inspectLegacyTables()`, and reports partial DDL failures cleanly (`appliedBeforeFailure`, `attemptedDDL`, `statementAcknowledged`, `ddlIsNotTransactionallyReversible: true`).
  - Separated concerns cleanly in `backend/scripts/migrate-matchmaking-safety.js` (`L22-L64`):
    - `--preflight` (`db:preflight:safety`): runs bounded `verifyEmptyTables()` + `inspectDatabase()` + write-capable `verifyLocking()` (**0 DDL**, `ddlExecuted: false`).
    - `--ddl-only` or default (`db:migrate:safety`): runs bounded `verifyEmptyTables()` + `inspectDatabase()` + `002_matchmaking_safety.sql` DDL + `verifyTable()` + post-DDL `inspectDatabase()` (**0 DML writes / 0 `verifyLocking()` calls**).
    - Rejects combined `['--preflight', '--ddl-only']` (`INVALID_MIGRATION_OPTION`).
  - Updated `backend/scripts/migrate-sessions.js` (`L31-L58`) to validate full `users` and `verification_otps` column names, types, nullability, PKs, and indexes via `inspectLegacyTables()` before executing DDL, keeping DDL-only (`0` DML, bounded `EXISTS`).
  - Updated [STEP1.7B-LIVE-TIDB-TEST-PLAN.md](STEP1.7B-LIVE-TIDB-TEST-PLAN.md) (§2.1, §3.2, §4 Stages 1B–1D, §5 Stage 1D budget/note, §6 B1–B3 recovery procedure, §7 command matrix) to match the exact script contracts and manual partial-DDL recovery rules.
- **Limitations:** Multi-table DDL (`2` tables in `bootstrap-phase0.js`, `3` tables in `migrate-matchmaking-safety.js`) remains non-atomic on TiDB (`ddlIsNotTransactionallyReversible: true`); operator inspection of `SHOW TABLES` and `SHOW CREATE TABLE` is still required after any mid-sequence DDL failure.

### D6 — Diagnostic Precheck TOCTOU & Pre-DML vs Uncertain Recovery Manifest Handling
- **Root cause:** Non-locking precheck/snapshot steps had no explicit TOCTOU disclosure, and pre-DML aborts (e.g. `DIAG_DATABASE_NOT_EMPTY`) stranded active `PENDING_UNKNOWN` fixture manifests in `os.tmpdir()` alongside genuinely uncertain `ROLLBACK`/`UNKNOWN` failures without distinguishing safe aborts or preserving archive evidence.
- **Fixes implemented (`database-latency.js`, `latency-diagnostic.js`):**
  - Enforced contiguous `empty_before` (`PRECHECK_SQL`) immediately before `data_before` (`DATA_SQL`, `LIMIT 10001`) and recorded explicit `toctouWindow` disclosure in `result.preflight` (`database-latency.js:126-134`) and `STEP1.7B-LIVE-TIDB-TEST-PLAN.md` Stage 1B.
  - Added `probeStarted` and `isSettled()` on `DiagnosticControl` (`latency-diagnostic.js:162-171, 211`) and `SAFE_PRE_LOCK_CODES` + `outcomeDisposition` classification (`PASS_VERIFIED`, `STOPPED_VERIFIED_PRESERVATION`, `SAFE_PRE_LOCK_ABORT`, `UNCERTAIN_TRANSACTION_OR_STATE`) in `database-latency.js` (`L13-L26, L204-L220`).
  - Added `recovery.archiveSafePreLock()` (`latency-diagnostic.js:239-260`) requiring `control.assertSettled()`, `control.probeStarted === false`, and `control.transaction === 'NONE'`: atomically writes (`flag: 'wx'`, `fs.fsyncSync`, `mode: 0o600`) complete forensic scope/operation evidence to `pre-lock-manifest.json` inside the run directory (`attempt.json` still prevents re-runs) before clearing `os.tmpdir()/chatzy-latency-fixtures-*.json`, leaving `manifestRemoved: false`, `manifestArchived: true`, and `manifestDisposition: 'ARCHIVED_SAFE_PRE_LOCK'`.
  - Any failure where `probe1_begin` started, `transaction !== 'NONE'`, `settlementError` exists, or an unallowlisted error occurred leaves `manifestDisposition: 'RETAINED_ACTIVE_RECOVERY'`, retains `recovery.file` untouched in `os.tmpdir()`, and never authorizes automatic cleanup SQL.
- **Limitations:** Stage 1B reads (`schema_before`, `empty_before`, `data_before`) remain non-locking snapshots and assume zero concurrent external writers during diagnostic execution.

---

## 2. Offline Verification Results (Post-Final-Edit)

All checks ran strictly offline (`0` TiDB connections, `0` live SQL statements, `0` live migrations/DDLs):

- **`npm --prefix backend test` (complete offline backend unit suite):** **800 / 800 PASS** (`0` fail, `0` skipped, `34,506.90 ms`).
- **`node --test backend/tests/step17b-safety-remediation.test.js`:** **17 / 17 PASS** (`0` fail, `0` skipped) — preserves all 13 F1–F3 tests plus 4 new multi-case D1, D3, D4, D5 regression tests (`createRealisticSchemaConnection`, real `inspectDatabase` SQL order, forged/mismatched proof, `DB_USER`/short-password/file/unprefixed blocks, unsafe cleanup SQL/deadline/accounted `fixture_verify`, `bootstrap-phase0`, base-table schema mismatch in `migrate-sessions`, DDL vs `--preflight` separation in `migrate-matchmaking-safety`).
- **`node --test backend/tests/latency-diagnostic.test.js`:** **21 / 21 PASS** (`0` fail, `0` skipped, `824.96 ms`) — preserves all 18 tests plus 3 new D2/D6 tests (`runLatencyDiagnosticMain()` env purge/non-DB validation/`main()` flow, CLI subprocess fails closed on missing opt-in & `NODE_OPTIONS` `dotenv` preload with zero secret exposure, `archiveSafePreLock()` blocks archiving after `probe1_begin`), plus strengthened D6 TOCTOU/archive assertions inside existing rehearsal tests.
- **`node --check` on all 18 modified/new backend JS files:** PASS (`exit code 0`).
- **`git diff --check`:** Clean exit `0` (zero whitespace errors).
- **Temp artifact / `.env` / WIP preservation checks:** `0` `chatzy-*fixtures*.json` files remaining in `%TEMP%`; `backend/.env` untouched; `chatzy-unit6.1-corrections.patch` preserved untouched.

---

## 3. Security Regression Assessment

- **Credential & `.env` isolation:** Protected against silent `backend/.env` fallback, additive `Object.assign` residue, `DB_USER` / short `<6`-char protected password reuse, unprefixed ambient `DB_*` credentials, `NODE_OPTIONS` `dotenv` preloads, and `CHATZY_TEST_ENV_FILE` safety-flag conflicts (`NODE_ENV`/`MATCHMAKING_ENABLED`).
- **Target & SQL bounding:** Process-local opaque `WeakMap` `targetProof` binds target validation across `verifiedConnection`, `verifyLocking`, `foundationLive`, `liveAuth`, `bootstrap-phase0`, `migrate-sessions`, `migrate-matchmaking-safety`, and `database-latency`. Bounded `EXISTS(... LIMIT 1)` prechecks precede schema/fingerprint inspection cleanly without unbounded `SELECT COUNT(*)` scans.
- **Cleanup & manifest safety:** Exact-ID parameterized cleanup templates, owned-manifest parameter checks, cleanup wall-clock deadlines, and accounted post-cleanup `fixture_verify` close arbitrary `DELETE`/`SELECT INTO OUTFILE`/unbudgeted verification paths while retaining `WRITE_OUTCOME_UNKNOWN` manifests on uncertain writes and never letting failed tests auto-clean.

---

## 4. Remaining External Infrastructure Prerequisites & Final Readiness Verdict

1. **External infrastructure (must be satisfied by operator before Stage 1A/1B):**
   - Provision a dedicated, empty, disposable **TiDB Cloud Starter** instance (`chatzy` schema, `0` real student rows).
   - Verify TiDB Cloud Starter plan **RU/billing spend alerts & hard caps** (cannot be guaranteed by SQL statement counting).
   - Configure separated least-privilege DB roles (`read+lockprobe`, temporary `DDL`, runtime `DML`) and obtain explicit per-stage authorization.
2. **Code items intentionally outside this D1–D6 unit remediation (carried forward before Stages 2–6 / `test:integration`):**
   - §5.1 SQL metering harness in `live-auth.js` for the `5` integration test files (`13` `liveAuth()` harnesses).
   - Stage 2–6 live matchmaking runner (`test:matchmaking:live`).

### Final Execution Readiness Verdict
- **D1–D6 local code remediation:** **COMPLETE offline** (`800/800` backend tests PASS; pending independent audit verification).
- **Live TiDB execution:** **STILL UNAUTHORIZED / `GATED`** — Stage 1B–1D require independent re-audit sign-off plus external Starter instance/billing cap/role provisioning and explicit authorization; `test:integration` and Stages 2–6 remain **`BLOCKED`** pending §5.1 SQL accounting and `test:matchmaking:live`.

---

## 5. Complete Git Change Inventory (vs `HEAD 8b0010d16340994ba92b8c1d52c958a2f4faf2ef`)

Git index (`--cached`) is empty. No staged commits, pushes, or `.env` changes occurred.

### Tracked Modified Files (`13`)
- [backend/package.json](../../backend/package.json) (`db:bootstrap:phase0` script entry)
- [backend/src/config.js](../../backend/src/config.js) (F1 isolated flag `dotenv` suppression; unchanged in D1–D6 pass)
- [backend/src/matchmaking/database-preflight.js](../../backend/src/matchmaking/database-preflight.js) (`PHASE0_REQUIRED_TABLES`, `inspectLegacyTables`, `verifyEmptyTables`, `verifiedConnection` & `verifyLocking` `targetProof` gates, bounded `EXISTS(... LIMIT 1)`)
- [backend/scripts/migrate-sessions.js](../../backend/scripts/migrate-sessions.js) (`targetProof` check, full schema verification before DDL via `inspectLegacyTables`, bounded checks, `0` `COUNT(*)`)
- [backend/scripts/migrate-matchmaking-safety.js](../../backend/scripts/migrate-matchmaking-safety.js) (`targetProof`, `verifyEmptyTables` before `inspectDatabase`, strict `--preflight` DML-only vs DDL-only separation)
- [backend/tests/diagnostics/database-latency.js](../../backend/tests/diagnostics/database-latency.js) (`validateRequiredNonDbEnv`, `applySanitizedProcessEnv`, `runLatencyDiagnosticMain`, contiguous TOCTOU `PRECHECK_SQL -> DATA_SQL`, `outcomeDisposition` & `archiveSafePreLock`)
- [backend/tests/helpers/foundation-live.js](../../backend/tests/helpers/foundation-live.js) (precheck before `inspectDatabase`, strict exact allowlists in `isAllowedCleanupSql` across `reconcile`/`delete`/`verify`, manifest ownership param checks, `cleanupDeadlineMs`, accounted `fixture_verify`)
- [backend/tests/helpers/foundation-tracker.js](../../backend/tests/helpers/foundation-tracker.js) (`fixture_verify` maintenance registration & `{ values, operationName, maintenance }` metadata forwarded to `beforeQuery`)
- [backend/tests/helpers/integrated-runtime.js](../../backend/tests/helpers/integrated-runtime.js) (`SELECT EXISTS(... LIMIT 1) AS has_rows` support matching `inspectLegacyTables`)
- [backend/tests/helpers/latency-diagnostic.js](../../backend/tests/helpers/latency-diagnostic.js) (`DiagnosticControl.probeStarted`/`isSettled`, `createRecovery.archiveSafePreLock`, `PRECHECK_SQL`)
- [backend/tests/helpers/live-auth.js](../../backend/tests/helpers/live-auth.js) (`resolveIsolatedTestDbConfig` + `assertApprovedDisposableTargetProof` gate, sanitized env)
- [backend/tests/latency-diagnostic.test.js](../../backend/tests/latency-diagnostic.test.js) (21 tests: 18 existing + D2/D6 regression coverage)
- [backend/tests/runtime-composition.test.js](../../backend/tests/runtime-composition.test.js) (`SELECT EXISTS(... LIMIT 1) AS has_rows` support in inline runtime pool stub)

### Untracked New Files & Preserved Artifacts (`10`)
- [backend/src/test-db-env.js](../../backend/src/test-db-env.js) (D3 opaque `WeakMap` target proofs, full `DB_USER`/short password protection, file safety flag validation, removal of unprefixed `DB_*` fallback, `applySanitizedProcessEnv`)
- [backend/scripts/bootstrap-phase0.js](../../backend/scripts/bootstrap-phase0.js) (D5 gated DDL-only empty-DB Phase 0 bootstrap)
- [backend/tests/step17b-safety-remediation.test.js](../../backend/tests/step17b-safety-remediation.test.js) (17 tests covering F1–F3 and D1/D3/D4/D5)
- [docs/reviews/STEP1.7B-LIVE-TIDB-TEST-PLAN.md](STEP1.7B-LIVE-TIDB-TEST-PLAN.md)
- [docs/reviews/STEP1.7B-SECOND-REMEDIATION-REPORT.md](STEP1.7B-SECOND-REMEDIATION-REPORT.md) *(this report)*
- **Preserved prior Step 1.7B review docs & unrelated WIP:**
  - [chatzy-unit6.1-corrections.patch](../../chatzy-unit6.1-corrections.patch)
  - [STEP1.7B-PLAN-CORRECTIONS.md](STEP1.7B-PLAN-CORRECTIONS.md)
  - [STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md](STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md)
  - [STEP1.7B-SAFETY-REMEDIATION-REPORT.md](STEP1.7B-SAFETY-REMEDIATION-REPORT.md)
  - [STEP1.7B-POST-REMEDIATION-AUDIT.md](STEP1.7B-POST-REMEDIATION-AUDIT.md)
