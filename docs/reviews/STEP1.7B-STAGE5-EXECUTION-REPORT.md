# chatZy — Step 1.7B Stage 5 Live Execution Report

- **Date:** 2026-12-19 (UTC `2026-12-19T03:57:44Z`) *(updates prior `2026-12-18` `STAGE_5_FAIL` entry after prepared-statement warmup and latency verification)*
- **Target Instance:** Disposable TiDB Cloud Starter `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`, `8.0.11-TiDB-v8.5.3-serverless`)
- **Protected Target Check:** `chatzy-db` excluded and untouched (`backend/.env`, production runtime/deadlines `3,000 ms` / `5,000 ms` / `8,000 ms`, schemas, and grants unmodified)
- **Command Executed (Once Only, Zero Retries):** `npm --prefix backend run test:matchmaking:live:stage5`
- **Overall Result:** **`STAGE_5_PASS`**

---

## 1. Gate 0, Grants & Environment Preconditions

- **Gate 0 Result:** `PASS` (`CHATZY_DISPOSABLE_TEST_DB=1`, shared gateway + explicit verified tenant prefix via `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg`, `.stage1_dml` role, `TLSv1.3`).
- **Pre-run Database & Grants Verification:** All six tables (`auth_sessions`, `matches`, `user_blocks`, `user_reports`, `users`, `verification_otps`) verified empty (`emptyCheck.ok = true`); `.stage1_dml` verified with scoped `SELECT`/`SHOW VIEW` on `chatzy.*` and `INSERT, UPDATE, DELETE` on the six tables only; `0` unresolved recovery manifests.
- **Session Env Cleanup:** `LIVE_STAGE5_EXIT=0`, `TEMP_ENV_CLEARED=True` immediately after execution.

---

## 2. Live Execution Outcome & Telemetry (`2026-12-19` Single Authorized Retry)

- **Exit Code:** `0` (`tests 1`, `pass 1`, `fail 0`, duration `135,801.77 ms` / test runner `136,253.51 ms`)
- **Faults Injected & Recovered:** `faultsInjected.commitRepliesDropped = 5` (`sqlErrorsByCode: { PROTOCOL_CONNECTION_LOST: 5 }` — exclusively the 5 intentionally dropped commit replies, zero unexpected SQL errors).
- **Stage 5 Failure-Recovery Suite Verification (`runStage5Validation`):**
  - Non-mutating prepared-statement warmup (`8/12` warmup SQL via `warmupPreparedStatements()`, excluded from `workloadQueries`) warmed connection `C1` before Scenario 1 setup without modifying `3s / 5s / 8s` deadlines.
  - Scenarios 1–5 completed cleanly against live TiDB: prior-epoch recovery (`PENDING`, `ACTIVE/UNPUBLISHED`, `ENDED/UNPUBLISHED`), `createPending` post-`COMMIT` reply drop & reconciliation, safety report/block & `/api/auth/logout` & `account_suspended` uncertain-commit recovery/rollbacks, `MM-DB-016` `/api/auth/verify-otp` vs suspension race, and `MM-PERF-010` critical-lane progress under saturation.
- **Socket Diagnostics:**
  - `attemptId 1–4` (`stage5-userA-tab1`, `stage5-userB-tab1`, `stage5-userB-tab2`, `stage5-userC-tab1`): connected (`ok: true`, `1,122.98–1,384.13 ms`, zero timeouts).
  - `attemptId 5` (post-suspension socket probe): expected rejection (`ok: false`, `phase: middleware_rejected`, `rejectionReason: AUTH_REQUIRED_OR_ADMISSION_FAILURE`, `14.66 ms`).
- **Admission & Pool Telemetry:**
  - `acquiresByLane`: `{ background: 20, foreground: 91, critical-maintenance: 20, authentication: 18, critical-interactive: 8 }`
  - `admissionTimeouts`: `{ critical-maintenance: 1, foreground: 1 }` *(controlled saturation/admission probe; zero `operationTimeouts`, zero `connectionTimeouts`)*
  - `poolStats`: `poolLimit = 8`, `peakActiveConnections = 2`, `acquisitions = 225`, `acquisitionWaitMs = { min: 0.02, p50: 0.06, p95: 0.23, max: 985.01, avg: 27.2 }`
- **Database Query Latency (`618` timed samples):**
  - `min`: **`127.01 ms`**, `p50`: **`164.12 ms`**, `p95`: **`335.69 ms`**, `avg`: **`201.52 ms`**, `max`: **`2,474.73 ms`** (all within the preserved `3,000 ms` `sqlCall` deadline; `0` `DB_OPERATION_TIMEOUT` failures).

---

## 3. Observed SQL Budgets & Caps Compliance

| Phase | Observed Live SQL | Stage 5 Cap | Outcome |
|---|---:|---:|---|
| **Precheck** | `44` | `50` | Within cap |
| **Warmup (non-mutating)** | `8` | `12` | Within cap *(excluded from `workloadQueries`)* |
| **Workload** | `541` | `650` | Within cap |
| **Cleanup & Verify** | `69` | `140` | Within cap |
| **Total** | **`662`** | **`840`** | Within cap (`44 + 8 + 541 + 69 = 662`) |

---

## 4. Cleanup & Recovery-State Verification

- **Harness Cleanup Receipt:**
  - `stage5Cleanup`: **`PASS`**
  - `remainingFixtures`: **`0`**
  - `fingerprintsVerified`: **`true`** *(all 6 tables matched `beforeFingerprint`)*
  - `manifestRemoved`: **`true`**
- **Independent Post-Run Read-Only Database & Manifest Check (`step17b-ro.cfg`, `.stage1_ro`):**
  - `tlsProtocol`: **`TLSv1.3`**, `database`: **`chatzy`**, `engineVersion`: **`8.0.11-TiDB-v8.5.3-serverless`**
  - `emptinessOk`: **`true`** — `users: 0`, `verification_otps: 0`, `auth_sessions: 0`, `matches: 0`, `user_blocks: 0`, `user_reports: 0`
  - `recoveryManifests`: **`0`** unresolved fixture recovery manifests in `%TEMP%`

---

## 5. Historical Note (`2026-12-18` Prior Attempt)

- The initial `2026-12-18T02:16:50Z` live attempt returned `STAGE_5_FAIL` on query `#14` (`DB_OPERATION_TIMEOUT` at `deadline.js:88` on un-warmed `users FOR UPDATE`, `105/840` SQL, cleanly rolled back with `0` rows).
- After isolated read-only latency diagnostics ([STEP1.7B-STAGE5-FAILURE-DIAGNOSTIC.md](STEP1.7B-STAGE5-FAILURE-DIAGNOSTIC.md)) and Stage 5 harness prepared-statement warmup ([STEP1.7B-STAGE5-WARMUP-REPORT.md](STEP1.7B-STAGE5-WARMUP-REPORT.md)), the single authorized `2026-12-19` retry passed cleanly (`STAGE_5_PASS`, `662/840` SQL, `0` remaining fixtures, `0` recovery manifests). Stage 6 remains unstarted pending separate authorization.
