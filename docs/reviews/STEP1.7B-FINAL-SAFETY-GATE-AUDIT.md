# chatZy — Step 1.7B Independent Final Safety Gate Audit

- **Audit date:** 2026-12-10
- **Repository:** `chatZy` (`feature/phase1-step1.6`)
- **Base HEAD commit:** `8b0010d16340994ba92b8c1d52c958a2f4faf2ef` (working tree uncommitted)
- **Normal `MATCHMAKING_ENABLED`:** `false` (verified unchanged at [config.js:31,73](../../backend/src/config.js#L31))
- **Production Deadlines:** `3,000 ms` SQL / `5,000 ms` reservation / `8,000 ms` parent preserved untouched ([deadline.js:18-97](../../backend/src/matchmaking/deadline.js#L18-L97))
- **Live TiDB connections executed during audit:** `0` (strictly read-only static inspection + mocked offline probes + offline tests)
- **Offline Safety Gate Verdict:** **`OFFLINE SAFETY GATE PASSED`** *(subject to two low-severity minor hardening notes; zero blocking D1–D6 defects remaining)*
- **Live Cloud Execution Verdict (Separate Gate):** **UNAUTHORIZED / `GATED`** for Stages 1A–1D pending external disposable TiDB Cloud Starter provisioning, billing/RU controls, least-privilege roles, and operator authorization; **`BLOCKED`** for `test:integration` (§5.1 SQL metering pending) and Stages 2–6 (`test:matchmaking:live` unimplemented).

---

## 1. D1–D6 Verification Matrix

| Finding | Audited Requirement | Code Verification & Line Evidence | Result |
|---|---|---|---|
| **D1** — Inspection ordering & bounded scans | Unbounded `SELECT COUNT(*)` removed from safety preflight/legacy paths; emptiness check precedes `inspectDatabase` & `DATA_SQL`; inspection entry points enforce isolation | [database-preflight.js:43-78](../../backend/src/matchmaking/database-preflight.js#L43-L78) uses `SELECT EXISTS(... LIMIT 1)` (`inspectLegacyTables`, `verifyEmptyTables`); [foundation-live.js:167-177](../../backend/tests/helpers/foundation-live.js#L167-L177) executes `PRECHECK_SQL` before `inspectDatabase` & `databaseFingerprint`; [migrate-matchmaking-safety.js:36-40](../../backend/scripts/migrate-matchmaking-safety.js#L36-L40) runs `verifyEmptyTables` before `inspectDb(..., { requireEmpty: true })`; [migrate-sessions.js:38,55](../../backend/scripts/migrate-sessions.js#L38) uses `inspectLegacyTables`; [verifiedConnection](../../backend/src/matchmaking/database-preflight.js#L28-L31) & [verifyLocking](../../backend/src/matchmaking/database-preflight.js#L88-L90) enforce `assertApprovedDisposableTargetProof` | **VERIFIED** |
| **D2** — Diagnostic env isolation & `main()` | Forbidden inherited vars deleted (not overwritten); non-DB validation precedes `config.js` / pool; secrets never logged; `main()` path tested | [applySanitizedProcessEnv](../../backend/src/test-db-env.js#L420-L429) deletes stripped keys (`DOTENV_CONFIG_PATH`, `CHATZY_TEST_ENV_FILE`, stale `CHATZY_TEST_DB_*`, `DB_*`, `dotenv` `NODE_OPTIONS`); [validateRequiredNonDbEnv](../../backend/tests/diagnostics/database-latency.js#L35-L51) and [runLatencyDiagnosticMain](../../backend/tests/diagnostics/database-latency.js#L225-L290) validate non-DB config and directory bounds before `configLoader()` and `mysql.createPool()` (`LATENCY_EXIT:0` with D2 unit & subprocess tests) | **VERIFIED** *(see M2)* |
| **D3** — Target authorization | WeakMap proof unforgeable via plain objects; protected `DB_USER` & any-length passwords blocked; `NODE_ENV`/`MATCHMAKING_ENABLED` conflicts blocked; unprefixed `DB_*` fallback removed; local vs external cloud ownership kept distinct | `APPROVED_TARGET_PROOFS` `WeakMap` ([test-db-env.js:12,338,363-391](../../backend/src/test-db-env.js#L12)); `ownershipVerifiedExternally: false`, `authorizationScope: 'process_local_isolation_only'` ([L329-L330](../../backend/src/test-db-env.js#L329-L330)); `collectProtectedEnvData` checks `users` + any-length `passwords` ([L80-L99](../../backend/src/test-db-env.js#L80-L99)); `validateSafetyFlags` ([L126-L156](../../backend/src/test-db-env.js#L126-L156)); `readInlineValues` enforces `CHATZY_TEST_DB_*` (`TEST_DB_UNPREFIXED_FORBIDDEN`, [L199-L230](../../backend/src/test-db-env.js#L199-L230)) | **VERIFIED** *(see M1)* |
| **D4** — Cleanup SQL & budget safety | Exact SQL allowlists + owned fixture params; rejects `WHERE 1=1`, `INTO OUTFILE`, wildcards, wrong stages/ops; accounted verify; wall-clock deadline; retains `WRITE_OUTCOME_UNKNOWN` | [isAllowedCleanupSql](../../backend/tests/helpers/foundation-live.js#L18-L131) enforces `RECONCILE_ALLOWED_SQL` & `DELETE_ALLOWED_SQL` exact maps, `isApprovedVerifySql`, manifest ownership, arg counts, comment/semicolon/`OUTFILE`/`DUMPFILE`/`LOAD_FILE`/`SLEEP` bans; [foundation-live.js:230-250,351-365](../../backend/tests/helpers/foundation-live.js#L230-L250) enforces `cleanupDeadlineMs` (`120s`), statement caps (`200`), and accounted `fixture_verify` via `pool` & [foundation-tracker.js:9-10,280](../../backend/tests/helpers/foundation-tracker.js#L9) | **VERIFIED** |
| **D5** — Bootstrap & DDL/DML separation | Bootstrap requires opt-in + blank disposable target; DDL-only excludes DML lock probes; preflight excludes DDL; base schema fully validated pre-DDL; partial failure recoverable without auto-drop | [bootstrap-phase0.js](../../backend/scripts/bootstrap-phase0.js#L15-L113) requires `CHATZY_BOOTSTRAP_EMPTY_DB=1`, isolated proof, blank `SHOW TABLES` (`0` tables), 2 Phase 0 DDL statements only; [migrate-matchmaking-safety.js:27-66](../../backend/scripts/migrate-matchmaking-safety.js#L27-L66) isolates `--preflight` (`0` DDL) vs DDL (`--ddl-only`/default, `0` `verifyLock`); [migrate-sessions.js:38](../../backend/scripts/migrate-sessions.js#L38) checks full columns/types/indexes via `inspectLegacyTables` | **VERIFIED** *(see M3–M4)* |
| **D6** — Diagnostic TOCTOU & manifests | Contiguous precheck->snapshot + TOCTOU disclosure; pre-DML aborts distinguished and archived without losing evidence; uncertain/failed runs never auto-clean active recovery manifests | `PRECHECK_SQL` directly precedes `DATA_SQL` + `toctouWindow` ([database-latency.js:120-132](../../backend/tests/diagnostics/database-latency.js#L120-L132)); [DiagnosticControl](../../backend/tests/helpers/latency-diagnostic.js#L164-L218) tracks `probeStarted`/`isSettled`; [archiveSafePreLock](../../backend/tests/helpers/latency-diagnostic.js#L241-L265) writes `pre-lock-manifest.json` (`flag: 'wx'`, `fsync`) only when `control.assertSettled()` & `!probeStarted` & allowlisted pre-lock code ([database-latency.js:14-27,191-219](../../backend/tests/diagnostics/database-latency.js#L14-L27)); driver errors retain `%TEMP%` manifest (`manifestRemoved: false`, `manifestArchived: false`) | **VERIFIED** |

---

## 2. Remaining Observations (Minor / Low Severity — Exact Line Evidence)

No Critical, High, or blocking Medium defects were found across D1–D6. Four low-severity defense-in-depth observations were reproduced or verified statically:

1. **M1 (Low) — `assertApprovedDisposableTargetProof(targetProof, db)` skips falsy omitted fields on `db`:**
   - **Location:** [backend/src/test-db-env.js:378-389](../../backend/src/test-db-env.js#L378-L389), [backend/src/matchmaking/database-preflight.js:28-31](../../backend/src/matchmaking/database-preflight.js#L28-L31)
   - **Finding:** When `db` is passed, `assertApprovedDisposableTargetProof` checks `(dbHost && dbHost !== registered.host) || (db.user && db.user !== registered.user) ...`. If an internal JS caller pairs an authentic `targetProof` with a partial `db` object omitting `host`/`user` (`{ database: 'chatzy', ssl: validSsl }`), the check passes (`omittedHostAcceptedByProofCheck: true`), and `verifiedConnection()` only checks `db.database` and `db.ssl` before calling `mysql.createConnection` (where `mysql2` defaults empty `host` to `'localhost'`). All existing repository callers pass frozen `isolated.db` which always populates remote host/port/user/password.
2. **M2 (Low) — `runLatencyDiagnosticMain` mutates `env` before validating `argv[0]`:**
   - **Location:** [backend/tests/diagnostics/database-latency.js:241-260](../../backend/tests/diagnostics/database-latency.js#L241-L260)
   - **Finding:** `applySanitizedProcessEnv(env, isolated, ...)` executes at `line 241` ahead of `directory` (`argv[0]`, `lines 250-259`) and `assertNoRecovery(directoryRoot)` (`line 260`). Confirmed by probe (`argvMissingErr: "DIAG_RECOVERY_PATH"`, `mutatedEnvOnArgvFail: true`). No DB connection or manifest write occurs before failure; harmless in single-shot CLI processes, minor if called in-process with a caller-reused env object.
3. **M3 (Low) — `bootstrap-phase0.js` does not invoke `assertNoFixtureRecovery()` prior to connecting:**
   - **Location:** [backend/scripts/bootstrap-phase0.js:52-75](../../backend/scripts/bootstrap-phase0.js#L52-L75)
   - **Finding:** Safe against clobbering existing test records because `bootstrap-phase0` performs zero DML and rejects any DB where `SHOW TABLES` is non-empty (`BOOTSTRAP_TARGET_NOT_EMPTY`), though checking `assertNoFixtureRecovery()` upfront would surface stale `%TEMP%` artifacts before connecting.
4. **M4 (Low) — Un-guarded `.stream` dereference in `migrate-sessions.js` vs optional chaining in `bootstrap-phase0.js`:**
   - **Location:** [backend/scripts/migrate-sessions.js:33](../../backend/scripts/migrate-sessions.js#L33) vs [backend/scripts/bootstrap-phase0.js:63](../../backend/scripts/bootstrap-phase0.js#L63)
   - **Finding:** `connection.connection.stream.encrypted` would throw a `TypeError` (safely redacted to `INTERNAL_ERROR` by `safeErrorCode` with `connection.destroy()` in `finally`) rather than `'MIGRATION_TLS_NOT_VERIFIED'` if a custom mock/driver returned a connection lacking `.stream`.

---

## 3. Adversarial Mocked Offline Exploit / Reproduction Results

Executed in isolated `node --input-type=module` offline probes with mocked drivers/manifests (`0` DB sockets, `0` `.env` modifications):

- **D3 Forged / Swapped Target Proofs:**
  - `forgedBlocked: true` — `{ ...iso.targetProof }` shallow clone rejected (`TEST_DB_TARGET_UNVERIFIED`).
  - `hostSwapBlocked: true` — authentic `targetProof` + `{ ...iso.db, host: 'prod.tidb.example' }` rejected (`TEST_DB_TARGET_MISMATCH`).
  - `omittedHostAcceptedByProofCheck: true` — documented as M1 above (`{ database: 'chatzy', ssl }` omitting `host`/`user`).
- **D3 Credentials / Env Bypass Probes:**
  - `shortPassErr: "TEST_DB_PROTECTED_CREDENTIALS"` — blocked 2-character password `'p4'` matching protected `.env`.
  - `protUserErr: "TEST_DB_PROTECTED_CREDENTIALS"` — blocked protected username `'prod_user'`.
  - `unprefErr: "TEST_DB_UNPREFIXED_FORBIDDEN"` — blocked pure unprefixed `DB_*` ambient fallback.
  - `nodeOptErr: "TEST_DB_DOTENV_FORBIDDEN"` — blocked `NODE_OPTIONS='--require dotenv/config'`.
- **D4 Cleanup SQL & Parameter Attack Matrix (`11/11` blocked -> all `false`):**
  - `where1eq1: false` (`DELETE FROM users WHERE 1=1`)
  - `whereOr: false` (`DELETE FROM users WHERE id=? AND email=? AND college_domain=? OR 1=1`)
  - `likeWildcard: false` (`DELETE FROM users WHERE email LIKE '%@f.test'`)
  - `intoOutfileReconcile: false` (`SELECT * FROM matches INTO OUTFILE '/tmp/x' WHERE id=? AND deployment_id=?`)
  - `intoDumpfileVerify: false` (`SELECT SHA2(...) FROM users LIMIT 10001 INTO DUMPFILE '/tmp/x'`)
  - `unownedIdDelete: false` (valid `DELETE` template with `'foreign-id'`)
  - `unownedIdReconcile: false` (valid `reconcile` template with `'foreign-id'`)
  - `mismatchedStage: false` (`DELETE` executed during `'reconcile'` stage)
  - `mismatchedOp: false` (`reconcile` SQL attributed to `operationName: 'createPending'`)
  - `commentInject: false` (trailing `-- bypass`)
  - `extraArgMismatch: false` (extra bound parameter past `?` count)
- **D6 Uncertain Driver Failure Manifest Retention Probe:**
  - Simulated `ECONNRESET` during `SCHEMA_SQL` inside `runControlledDiagnostic`:
    `status: "STOPPED"`, `error.code: "ECONNRESET"`, `outcomeDisposition: "UNCERTAIN_TRANSACTION_OR_STATE"`, `manifestDisposition: "RETAINED_ACTIVE_RECOVERY"`, `manifestRemoved: false`, `manifestArchived: false`, `recoveryFileStillInTmp: true` (manifest retained untouched).

---

## 4. Test Coverage Limitations & Mock Fidelity

1. **Test-runner mocks vs live TiDB protocol/locking:** Offline tests mock `mysql2` promises and `SHOW`/`INFORMATION_SCHEMA` results synchronously or with deterministic faults (`ER_UNKNOWN_FAILURE`, `PROTOCOL_CONNECTION_LOST`, `ECONNRESET`). Real TiDB Cloud Starter behavior — TLS 1.2/1.3 cert chain + SNI, pessimistic lock-wait stalls (`ER_LOCK_WAIT_TIMEOUT`), `tidb_txn_mode=pessimistic` defaults, non-atomic cross-statement DDL latency, and `INFORMATION_SCHEMA.SLOW_QUERY` RBAC — remains unverified offline.
2. **Pre-existing `Step 1.2` mock (`createOfflineFoundationMock`):** Earlier F3 tests (`step17b-safety-remediation.test.js:234-241`) stub `inspectDatabase()`, though D1 Test (`lines 833-902`) exercises real `inspectDatabase()` and `databaseFingerprint()` end-to-end against `foundationLive()`.
3. **Subprocess `NODE_OPTIONS` `dotenv` preload timing:** When Node starts cleanly in a directory with `dotenv` installed and `NODE_OPTIONS='--require dotenv/config'`, CJS preload parses `.env` in memory before module execution, at which point `resolveIsolatedTestDbConfig()` blocks on `NODE_OPTIONS` (`TEST_DB_DOTENV_FORBIDDEN`) AND `readInlineValues()` blocks unprefixed `DB_*` fallback before connecting.
4. **Unchanged out-of-scope gaps:** `live-auth.js` (`5` files / `13` integration harnesses) remains unmetered in SQL, and `test:matchmaking:live` (Stages 2–6) is unimplemented.

---

## 5. Regressions Check & Database Safety Assessment

- **Normal Application Startup & Configuration (`config.js`, `db.js`, `server.js`):** No regressions. `config.js` preserves `dotenv.config()` outside the five explicit live-test/diagnostic flags (`isolatedTestMode`), keeps `MATCHMAKING_ENABLED=false`, rejects `'true'`, and preserves `8`-connection pool settings (`db.js`). `test:integration` & `unit-env` offline flows remain intact.
- **Production Deadlines (`deadline.js`):** Verified `3,000 ms` SQL (`sqlCall`), `5,000 ms` reservation, and `8,000 ms` parent (`withDeadline`) unchanged; long timeouts (`15s` / `30s` / `45s`) remain strictly confined to isolated test/migration/preflight harnesses.
- **Migration Ordering & Destructive Action Guards:** `db:bootstrap:phase0` is strictly DDL-only on blank targets (`SHOW TABLES` = `0`); `db:migrate:sessions` validates full legacy column/PK/index fidelity before DDL; `db:migrate:safety` executes DDL-only (`verifyLocking` isolated strictly to `--preflight` which executes `0` DDL); no automatic table drops occur on partial DDL failure.
- **Cleanup & Accounting:** Cleanup SQL is locked to exact ID-owned templates, stage/operation names, and wall-clock/statement ceilings; post-cleanup verification (`fixture_verify`) consumes budgeted cleanup statements; failed/uncertain runs never delete active recovery manifests.

---

## 6. Offline Verification Measurements & Git State

Strictly offline checks run directly during this audit (`0` live TiDB/server/migration commands):

- **`npm --prefix backend test`:** Exit `0` — **800 / 800 PASS**, `0` fail, `0` skipped (`34,955.66 ms`).
- **`node --test backend/tests/step17b-safety-remediation.test.js`:** Exit `0` — **17 / 17 PASS** (`0` fail, `0` skipped, `2,436.36 ms`).
- **`node --test backend/tests/latency-diagnostic.test.js`:** Exit `0` — **21 / 21 PASS** (`0` fail, `0` skipped, `797.04 ms`).
- **`node --check` on `19` backend JS files (`src/`, `scripts/`, `tests/`):** Exit `0` (`SYNTAX_OK:19`).
- **`git diff --check`:** Exit `0` (`DIFF_CHECK_EXIT:0`, zero whitespace errors).
- **Git & artifact state:** Branch `feature/phase1-step1.6`, HEAD `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`; `--cached` index empty; `13` modified tracked files (`backend/package.json`, `migrate-matchmaking-safety.js`, `migrate-sessions.js`, `config.js`, `database-preflight.js`, `database-latency.js`, `foundation-live.js`, `foundation-tracker.js`, `integrated-runtime.js`, `latency-diagnostic.js`, `live-auth.js`, `latency-diagnostic.test.js`, `runtime-composition.test.js`); untracked `bootstrap-phase0.js`, `test-db-env.js`, `step17b-safety-remediation.test.js`, preserved `chatzy-unit6.1-corrections.patch`, preserved Step 1.7B review docs (identical SHA-256 checksums), `backend/.env` untouched, and `0` `%TEMP%/chatzy-*fixtures*.json` manifests.

---

## 7. Remaining Infrastructure Prerequisites (Separate Cloud Readiness Gate)

1. Provision a dedicated, empty, disposable **TiDB Cloud Starter** cluster (`chatzy` schema, `0` real student rows, operator-verified cluster ID independent of `DB_NAME=chatzy`).
2. Configure and verify TiDB Cloud Starter **RU / monthly spend limits & alerts** in cloud console (statement budgets alone do not cap billing).
3. Create separated least-privilege DB credentials (`Stage 1B read+lockprobe`, temporary `DDL` bootstrap/migration, scoped runtime `DML`) stored outside repository `.env*` files.
4. Execute Stage 1A–1D sequentially with explicit human authorization per gate before attempting live testing; later implement §5.1 SQL metering in `live-auth.js` before `test:integration` and `test:matchmaking:live` before Stages 2–6.

---

## 8. Final Verdict

- **Offline Safety Gate:** **`OFFLINE SAFETY GATE PASSED`**
  *Remediation of D1–D6 satisfies offline isolation, precheck ordering, cleanup allowlist, DDL/DML separation, and recovery-manifest invariants with `800/800` passing backend offline tests and only four low-severity defense-in-depth observations (M1–M4) that do not bypass any production or test harness gate.*
- **Live Cloud Authorization:** **REMAINS SEPARATELY GATED / NOT AUTHORIZED** pending external TiDB Cloud infrastructure prerequisites (§7) and explicit per-stage operator sign-off; live TiDB testing has not been initiated.
