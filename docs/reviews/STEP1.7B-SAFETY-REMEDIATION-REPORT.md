# chatZy — Step 1.7B Safety Blocker Remediation Report

- **Date:** 2026-12-10 (Asia/Calcutta)
- **Branch:** `feature/phase1-step1.6`
- **HEAD:** `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`
- **Normal configuration preserved:** `MATCHMAKING_ENABLED=false`
- **Production deadlines preserved:** `3,000 ms` SQL / `5,000 ms` reservation / `8,000 ms` parent ([deadline.js:18-71](../../backend/src/matchmaking/deadline.js#L18-L71))
- **Live DB / network operations executed:** **None** (`0` TiDB connections, `0` live SQL queries, `0` DDL runs, `0` live servers spawned)

---

## 1. Files Changed and Rationale

| Status | File | Rationale / Change Summary |
|---|---|---|
| Created | [backend/src/test-db-env.js](../../backend/src/test-db-env.js) | Implements fail-closed `resolveIsolatedTestDbConfig()`, `assertApprovedDisposableTargetProof()`, `buildSanitizedChildEnv()`, and `envFileSnapshotHash()`. Requires `CHATZY_DISPOSABLE_TEST_DB=1` + matching `CHATZY_TEST_DB_TARGET`, rejects `.env` / repository env files (`TEST_DB_DOTENV_FORBIDDEN`), rejects partial/mixed prefixes (`TEST_DB_CONFIG_AMBIGUOUS`), rejects conflicts (`TEST_DB_CONFIG_CONFLICT`), blocks connecting to protected dev/prod hosts/credentials parsed in-memory from `.env*` (`TEST_DB_PROTECTED_TARGET` / `TEST_DB_PROTECTED_CREDENTIALS`), and suppresses secrets in errors. |
| Modified | [backend/src/config.js](../../backend/src/config.js) | Guards `dotenv.config()` so isolated test/diagnostic/disposable flags (`CHATZY_DISABLE_DOTENV=1`, `CHATZY_DISPOSABLE_TEST_DB=1`, `CHATZY_INTEGRATION=1`, `CHATZY_FOUNDATION_INTEGRATION=1`, `CHATZY_LATENCY_DIAGNOSTIC=1`) never silently fall back to `backend/.env`, while preserving normal Phase 0 server configuration loading and `MATCHMAKING_ENABLED=false`. |
| Modified | [backend/tests/helpers/live-auth.js](../../backend/tests/helpers/live-auth.js) | Removes direct `.env` credential parsing and `{ ...process.env, ...local }` override; enforces `resolveIsolatedTestDbConfig()`, strips ambient `DB_*`/`CHATZY_TEST_*`/`DOTENV_CONFIG_PATH`, passes `CHATZY_DISABLE_DOTENV=1` + isolated DB credentials to child `server.js`, verifies `.env` preservation purely by SHA-256 hash comparison, and preserves sanitized error codes while accepting offline test dependencies. |
| Modified | [backend/scripts/migrate-sessions.js](../../backend/scripts/migrate-sessions.js) | Replaces direct `config.js` import with `resolveIsolatedTestDbConfig()` before connecting so `db:migrate:sessions` fails closed without reading `backend/.env` unless an isolated disposable target is explicitly supplied; exports `runSessionMigration()` for mocked offline testing. |
| Modified | [backend/scripts/migrate-matchmaking-safety.js](../../backend/scripts/migrate-matchmaking-safety.js) | Replaces direct `config.js` import with `resolveIsolatedTestDbConfig()` before preflight or DDL so `db:preflight:safety` / `db:migrate:safety` cannot fall back to `backend/.env`; exports `runSafetyMigration()` for mocked offline testing. |
| Modified | [backend/src/matchmaking/database-preflight.js](../../backend/src/matchmaking/database-preflight.js) | Parameterizes `assertNoFixtureRecovery(directory = os.tmpdir())` cleanly for isolated offline test runs while preserving default `os.tmpdir()` guard behavior. |
| Modified | [backend/tests/helpers/foundation-tracker.js](../../backend/tests/helpers/foundation-tracker.js) | Tracks `maintenance` flag per record, restricts `{ maintenance: true }` strictly to allowlisted operations (`reconcileCreation`, `reconcileSafety`, `fixture_cleanup`), and exposes `isCurrentMaintenance()` to fence cleanup queries. |
| Modified | [backend/tests/helpers/foundation-live.js](../../backend/tests/helpers/foundation-live.js) | Removes static `config.js` import; integrates `resolveIsolatedTestDbConfig()` + `assertApprovedDisposableTargetProof()`; runs bounded `PRECHECK_SQL` (`EXISTS(... LIMIT 1)`) BEFORE `databaseFingerprint()` (`F2`); fixes `cleanupOwned()` ordering by setting `state.cleanup = true; state.cleanupStage = 'reconcile'` AFTER `tracker.drain({ closeAdmission: true })` and BEFORE reconciliation (`F3`); enforces separate `workloadQueries <= 600` / `cleanupQueries <= 200` budgets, `tracker.isCurrentMaintenance()`, and `isAllowedCleanupSql()`. |
| Modified | [backend/tests/helpers/latency-diagnostic.js](../../backend/tests/helpers/latency-diagnostic.js) | Adds `PRECHECK_SQL`, `verifyEmptyDatabaseRows()`, `assertEmptyDatabase()`, `empty_before` step in `buildPlan()`, and configurable `cleanupReserve` (`>= 2 && <= 5`) in `DiagnosticControl`. |
| Modified | [backend/tests/diagnostics/database-latency.js](../../backend/tests/diagnostics/database-latency.js) | Resolves `resolveIsolatedTestDbConfig()` BEFORE importing `config.js` in `main()`, uses `cleanupReserve: 3`, enforces `assertApprovedDisposableTargetProof(targetProof)` inside `runControlledDiagnostic()` before connection usage, and runs `empty_before` (`PRECHECK_SQL`) strictly BEFORE `data_before` (`DATA_SQL`). |
| Modified | [backend/tests/latency-diagnostic.test.js](../../backend/tests/latency-diagnostic.test.js) | Updates offline `memoryPool` & rehearsal tests for `PRECHECK_SQL` (`23` total statements, valid offline `targetProof`) while preserving every existing invariant, and adds 3 new regression tests for populated-DB precheck abort before `DATA_SQL`, missing `targetProof` abort before connecting, and `assertEmptyDatabase()`. |
| Created | [backend/tests/step17b-safety-remediation.test.js](../../backend/tests/step17b-safety-remediation.test.js) | Adds 13 mocked offline regression tests covering `F1` environment isolation, `F2` precheck-before-scan enforcement, and `F3` budget exhaustion reconciliation, cleanup-stage SQL fencing, and partial/uncertain fixture setup cleanup. |
| Updated | [docs/reviews/STEP1.7B-LIVE-TIDB-TEST-PLAN.md](STEP1.7B-LIVE-TIDB-TEST-PLAN.md) | Updated to Rev 2: corrects `F4–F5` suite/budget counts (`2` foundation-live files / `1,600` tracked + `~180` uncounted; `5` integration files / `13` `liveAuth()` harnesses; Stage `1B` `23–24`/`30`, `1C` `49–58`, `1D` `84–93`, `~3,805+` planning estimate; RU non-equivalence), documents bounded integration accounting design (§5.1), and specifies empty-DB Phase 0 bootstrap procedure (`F6`, §6). |
| Updated | [docs/reviews/STEP1.7B-PLAN-CORRECTIONS.md](STEP1.7B-PLAN-CORRECTIONS.md) | Adds audit amendment banner noting Rev 2 in [STEP1.7B-LIVE-TIDB-TEST-PLAN.md](STEP1.7B-LIVE-TIDB-TEST-PLAN.md) supersedes earlier `800`/`8` groups/`~2,805` estimates. |
| Created | [docs/reviews/STEP1.7B-SAFETY-REMEDIATION-REPORT.md](STEP1.7B-SAFETY-REMEDIATION-REPORT.md) | This remediation summary and offline verification report. |

*(Preserved unmodified: `backend/.env*`, [chatzy-unit6.1-corrections.patch](../../chatzy-unit6.1-corrections.patch), [STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md](STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md), frontend sources, production matchmaking repositories/runtime, and migrations.)*

---

## 2. F1–F6 Remediation Status

| Finding | Severity | Remediation Status | Verification Basis |
|---|---|---|---|
| **F1 — Environment & `.env` Fallback / Target-Routing Risk** | `CRITICAL` | **REMEDIATED (Code + Unit Tests)** | Centralized fail-closed `resolveIsolatedTestDbConfig()` wired into `live-auth.js`, `config.js`, `foundation-live.js`, `database-latency.js`, `migrate-sessions.js`, and `migrate-matchmaking-safety.js`; proven via mocked env/config/`mysql`/`spawn` tests (`step17b-safety-remediation.test.js`). |
| **F2 — `LIMIT 10001` Fingerprint Scans Before Target/Emptiness Proof** | `MEDIUM-HIGH` | **REMEDIATED (Code + Unit Tests)** | `assertApprovedDisposableTargetProof()` and bounded `PRECHECK_SQL` (`EXISTS(... LIMIT 1)` across 6 tables, `<= 6` inspected rows) run strictly BEFORE `DATA_SQL` (`database-latency.js`) and `databaseFingerprint()` (`foundation-live.js`); proven offline in both suites. |
| **F3 — `foundation-live.js` Cleanup Reserve Ordering Defect** | `HIGH` | **REMEDIATED (Code + Unit Tests)** | Moved `state.cleanup = true; state.cleanupStage = 'reconcile'` AFTER `tracker.drain({ closeAdmission: true })` and BEFORE `reconcileCreation`/`reconcileSafety`; split `workloadQueries <= 600` from `cleanupQueries <= 200`; enforced `tracker.isCurrentMaintenance()` + `isAllowedCleanupSql()`. |
| **F4 — `test:integration` Scope & Unmetered SQL Accounting** | `MEDIUM` | **PLAN & DESIGN REMEDIATED (Implementation Deferred Pending Gate)** | Updated plan documents `5` files / `13` `liveAuth()` harnesses and specifies dual-side parent+child SQL accounting design (§5.1). Note: per-harness `serverQueries` counter code is intentionally deferred to pre-Stage-5 harness build approval (`B6`). |
| **F5 — Statement Budgets, Reserves & RU Caveats** | `LOW-MEDIUM` | **REMEDIATED (Docs + Code Reserve)** | Updated Stage `1B` (`23–24`/`30`, `cleanupReserve: 3` in `main()`), `1C` (`49–58`), `1D` (`84–93`), `test:foundation:live` (`2 x 800 = 1,600` tracked + `~180` uncounted), and `~3,805+` planning estimate (not a guaranteed ceiling); clarified SQL counts != RU/billing caps. |
| **F6 — Missing Blank-DB Base-Table Bootstrap Specification** | `MEDIUM` | **REMEDIATED (Specification Documented; Zero DDL Executed)** | Added Step `B0–B3` manual bootstrap procedure (§6 of Rev 2 plan) covering `users` & `verification_otps` (`schema.sql:2-24`), `db:migrate:sessions`, and `002` ordering before Stage 1B, requiring explicit human authorization per step. |

---

## 3. Offline Verification & Regression Test Results

All local verification commands run in this remediation task were strictly **offline** (`0` live TiDB connections, `0` live servers, `0` migrations):

| Check / Command | Status | Scope & Observed Result |
|---|---|---|
| `node --check` on all 12 modified/created `.js` files | **PASS** | `SYNTAX_OK`, exit code `0` (`test-db-env.js`, `config.js`, `database-preflight.js`, `migrate-sessions.js`, `migrate-matchmaking-safety.js`, `live-auth.js`, `foundation-tracker.js`, `foundation-live.js`, `latency-diagnostic.js`, `database-latency.js`, `latency-diagnostic.test.js`, `step17b-safety-remediation.test.js`). |
| `node --test backend/tests/latency-diagnostic.test.js` | **PASS** | `18/18` passed (`fail 0`, `skipped 0`, `3` new `F2` precheck & `targetProof` regression tests included). |
| `node --test backend/tests/step17b-safety-remediation.test.js` | **PASS** | `13/13` passed (`fail 0`, `skipped 0`: mocked `F1` env/config/`liveAuth`/migration tests, `F2` `foundationLive` precheck abort, `F3` budget exhaustion reconciliation, SQL fencing, cleanup exhaustion retention, partial/uncertain setup cleanup). |
| `npm --prefix backend test` (`node --test tests/*.test.js`) | **PASS** | **`793/793` passed** (`fail 0`, `cancelled 0`, `skipped 0`, `27349.4775 ms`; up from `777/777` pre-edit baseline via `+16` new offline tests). Uses `tests/helpers/unit-env.js` (`DB_HOST=unit.invalid`) and excludes `tests/foundation-live/` & `tests/integration/`. |
| `git diff --check` | **PASS** | Exit code `0`, `0` whitespace errors. |
| Untouched audit artifact check | **PASS** | [STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md](STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md) SHA-256 unchanged (`6512405DCD5DBFCACF08B477F508BCDB69861BE37633AC4166BC0DA88D9ADFD1`); `0` `chatzy-*fixtures*.json` manifests in `%TEMP%`. |
| `npm --prefix backend run test:foundation:live` / `test:integration` / `db:migrate:*` / live `database-latency.js` | **SKIPPED** | Live-database / live-service entrypoints intentionally **not executed** under strict offline restriction (skip/fail-closed behavior verified offline in mocked unit tests). |

---

## 4. Remaining Open Blockers (External Infra & Separately Authorized Harnesses)

1. **[CRITICAL — Infra] Provisioning & auditing an isolated empty disposable TiDB Cloud Starter instance (`B1`):** External operator must provision a dedicated blank Starter target (`chatzy` schema, `0` real student records, separate least-privilege DB users) and supply its explicit credentials + `CHATZY_DISPOSABLE_TEST_DB=1` + `CHATZY_TEST_DB_TARGET`.
2. **[HIGH — Cloud Cost Controls] Verifying TiDB Cloud Starter RU / billing limits (`B5`):** Starter monthly/daily RU caps, alerts, and `INFORMATION_SCHEMA.SLOW_QUERY` column availability remain unverified externally until checked in TiDB Cloud.
3. **[HIGH — Live Latency Question] Unresolved Step 1.2 concurrent-report timeout (`B4`):** Remote TLS WAN RTT vs `3,000 ms` / `5,000 ms` / `8,000 ms` application deadlines has not yet been measured by an authorized Stage 1B run.
4. **[MEDIUM — Schema Bootstrap] Executing authorized blank-DB bootstrap (`B2`, `F6`):** A fresh Starter instance still requires separately authorized creation of `users`, `verification_otps` (`schema.sql:2-24`), `auth_sessions`, and `002_matchmaking_safety.sql`.
5. **[MEDIUM — Missing Harness & Accounting Code] Building Stages 2–6 live harness & `test:integration` SQL metering (`B6`, `F4`):** `test:matchmaking:live` and §5.1 SQL counters for the `13` `liveAuth()` harnesses require a separate build/audit task before Stages 2–6.

---

## 5. Updated Git Status

*(Read-only snapshot prior to committing/staging; index empty `git diff --cached --stat` empty)*

- **Branch & HEAD:** `feature/phase1-step1.6` @ `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`
- **Modified tracked files (`10`):**
  - `backend/scripts/migrate-matchmaking-safety.js`
  - `backend/scripts/migrate-sessions.js`
  - `backend/src/config.js`
  - `backend/src/matchmaking/database-preflight.js`
  - `backend/tests/diagnostics/database-latency.js`
  - `backend/tests/helpers/foundation-live.js`
  - `backend/tests/helpers/foundation-tracker.js`
  - `backend/tests/helpers/latency-diagnostic.js`
  - `backend/tests/helpers/live-auth.js`
  - `backend/tests/latency-diagnostic.test.js`
- **Untracked files (`7`):**
  - `backend/src/test-db-env.js` *(new)*
  - `backend/tests/step17b-safety-remediation.test.js` *(new)*
  - `chatzy-unit6.1-corrections.patch` *(pre-existing, preserved)*
  - `docs/reviews/STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md` *(audit snapshot, preserved byte-for-byte)*
  - `docs/reviews/STEP1.7B-LIVE-TIDB-TEST-PLAN.md` *(updated Rev 2)*
  - `docs/reviews/STEP1.7B-PLAN-CORRECTIONS.md` *(audit amendment added)*
  - `docs/reviews/STEP1.7B-SAFETY-REMEDIATION-REPORT.md` *(this report)*

---

## 6. Explicit Live-Testing Readiness Verdict

- **Verdict:** **READY FOR INDEPENDENT RE-REVIEW ONLY — LIVE TiDB EXECUTION REMAINS `NOT AUTHORIZED` / `BLOCKED` PENDING EXTERNAL PREREQUISITES (`B1`, `B2`, `B4`, `B5`, `B6`)**
- Local code and documentation blockers (**F1** env/target isolation, **F2** bounded precheck/target proof before large scans, **F3** `foundation-live.js` cleanup reconciliation budget & maintenance fencing, **F4–F5** accurate plan budgets & accounting design, **F6** manual empty-DB bootstrap specification) are remediated and verified offline (`793/793` offline tests passing, `0` failures).
- **No live database connection, SQL execution, bootstrap DDL, migration, server launch, staging, commit, or push is authorized or performed by this remediation.**
