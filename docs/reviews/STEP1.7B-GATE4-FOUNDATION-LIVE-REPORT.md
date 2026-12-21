# chatZy — Step 1.7B Gate 4: `test:foundation:live` Execution Report

- **Date:** `2026-12-20` (`START_UTC=2026-12-20T03:53:47.9173445Z`, `END_UTC=2026-12-20T03:56:08.6102546Z` / `09:23:47–09:26:08+05:30`)
- **Branch:** `feature/phase1-step1.6`
- **Target Instance:** Disposable TiDB Cloud Starter `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`, `8.0.11-TiDB-v8.5.3-serverless`)
- **Credential Profile Used:** `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg` (`.stage1_dml`), with post-run read-only verification via `step17b-ro.cfg` (`.stage1_ro`)
- **Command Executed (Once Only, Zero Retries):** `npm --prefix backend run test:foundation:live`
- **Protected Target Check:** `chatzy-db` excluded and untouched (`backend/.env` unused for test connections and unmodified; `MATCHMAKING_ENABLED` unset/false; production `3,000 ms / 5,000 ms / 8,000 ms` deadlines, schemas, grants, and admission/pool settings unmodified)

---

## Final Status

**`FOUNDATION_LIVE_PASS`**

Both live Foundation harnesses executed sequentially (`FOUNDATION_EXIT=0`, **`9/9 PASS`**, `0` failures, `0` skipped, `139,697.784 ms` runner / `140.69 s` elapsed), with **`0`** unexpected errors, **`0`** `DB_OPERATION_TIMEOUT` failures, exact cleanup & `beforeFingerprint === afterFingerprint` parity on all six tables, **`0`** unresolved recovery manifests, and independent post-run `.stage1_ro` confirmation that all six application tables contain **`0`** rows.

---

## 1. Revalidated Preconditions (Before Execution)

| # | Precondition | Result | Evidence |
|---|---|---|---|
| **1–3** | Gate 0 target proof, gateway (`[REDACTED_GATEWAY_HOST]`), tenant prefix, and strict TLS (`TLSv1.2+`, `rejectUnauthorized: true`, `verifyIdentity: true`) | **PASS** | `resolveIsolatedTestDbConfig()` + `assertApprovedDisposableTargetProof()` against `step17b-dml.cfg`: `expectedGatewayMatched: true`, `accountRole: "stage1_dml"`, `port: 4000`, `database: "chatzy"`, `sharedGatewayMatched: true`, `tenantPrefixConfirmed: true`, `protectedHostsChecked: 1`, `protectedUsersChecked: 1` |
| **4–6** | Current egress IP allowlisted (`[REDACTED_IP_ADDRESS]/32`), cluster Available, Public Endpoint enabled, Free spend / RU headroom | **PASS** | Confirmed by operator & verified immediately prior via [STEP1.7B-GATE4-FOUNDATION-READONLY-RETRY-2.md](STEP1.7B-GATE4-FOUNDATION-READONLY-RETRY-2.md) |
| **7** | All six application tables empty | **PASS** | Confirmed by `.stage1_ro` (`0` rows each) and re-verified on startup (`PRECHECK_SQL` + `inspectDatabase({ requireEmpty: true })`) in both harnesses |
| **8** | Zero unresolved recovery manifests | **PASS** | `manifestsCount: 0` in `%TEMP%` before execution |
| **9** | `.stage1_dml` grants match least-privilege profile | **PASS** | Verified in [STEP1.7B-GATE4-DML-GRANT-PREFLIGHT.md](STEP1.7B-GATE4-DML-GRANT-PREFLIGHT.md) (`DML_GRANT_PREFLIGHT_PASS`) |
| **10** | Foundation warmup (`maxWarmup: 36`) & SQL caps (`600` / `200` / `800` per harness) intact | **PASS** | [foundation-live.js:246-329, 465-535](../../backend/tests/helpers/foundation-live.js#L246-L329), `poolLimit: 8`, `3s / 5s / 8s` preserved |

---

## 2. Harness Execution Results (`9/9 PASS`)

| Suite / Check | Duration | Result |
|---|---:|---|
| **Harness 1 — [concurrent-reporting.test.js](../../backend/tests/foundation-live/concurrent-reporting.test.js):** `Targeted MM-DB-008/SAFE-010/011 concurrent reporting` (`concurrentRequests: ["COMMITTED_INSERT", "AUTHORIZED_DUPLICATE"]`, `durableReports: 1`) | `46,910.42 ms` | **PASS** |
| **Harness 2 — [foundation.test.js](../../backend/tests/foundation-live/foundation.test.js):** `Step 1.2 real TLS TiDB isolated correctness` (outer + `7` subchecks) | `92,081.68 ms` | **PASS** |
| — `MM-DB-005/010` canonical `PENDING`, conditional `ACTIVE` & trusted publication | `8,166.52 ms` | **PASS** |
| — `MM-DB-008/SAFE-010/011` concurrent report uniqueness, original category & no sanction | `3,097.16 ms` | **PASS** |
| — `MM-SAFE-015/016/021` competing admin versions & private projection | `8,239.22 ms` | **PASS** |
| — `MM-DB-009/SAFE-001/002/003` concurrent block uniqueness & immutable first timestamp | `6,878.36 ms` | **PASS** |
| — `MM-RACE-014/015` committed reply loss (`WRITE_OUTCOME_UNKNOWN`) & fenced exact-key reconcile (`PRESENT`) | `5,482.31 ms` | **PASS** |
| — `MM-SAFE-017/018` report-derived suspension revoking all subject sessions | `9,718.65 ms` | **PASS** |
| — `MM-DB-011/012/SAFE-023` local exact-ID retention & non-expiring blocks | `8,863.90 ms` | **PASS** |
| **Test Runner Total (`node --test --test-concurrency=1`)** | **`139,697.78 ms`** (`140.69 s` wall) | **`9/9 PASS`** (`0` fail, `0` skipped) |

---

## 3. SQL Counts, Latencies, Timeouts & Error Telemetry

### 3.1 SQL Budgets & Counts

*(Hard per-harness limits preserved: `maxWorkload = 600` non-cleanup including `maxWarmup <= 36`, `maxCleanup = 200`, `maxTotal = 800` tracked SQL per harness, plus `44` uncounted read-only pre-run setup/fingerprint SQL on `verified.connection` before pool wrapping.)*

| Harness | Warmup SQL | Workload SQL | Cleanup + Verify SQL | Tracked Total / Cap | Uncounted Pre-Run Setup | Evidence File (`%TEMP%`) |
|---|---:|---:|---:|---:|---:|---|
| **Harness 1 (`concurrent-reporting`)** | `30` | `56` | `72` | **`158` / `800`** | `44` | `chatzy-foundation-evidence-84fd7ac4-fe69-474e-830d-32192de63847.json` |
| **Harness 2 (`foundation`)** | `30` | `264` | `80` | **`374` / `800`** | `44` | `chatzy-foundation-evidence-7e3c3352-507b-48a4-8581-e35dff27c643.json` |
| **Combined Campaign** | **`60`** | **`320`** | **`152`** | **`532` / `1,600`** | **`88`** | *(`620` combined live SQL total)* |

### 3.2 Latency, Timeouts & Error Audit

| Metric | Harness 1 (`concurrent-reporting`) | Harness 2 (`foundation`) |
|---|---|---|
| **TLS Protocol / Pool Limit** | `TLSv1.3` / `8` | `TLSv1.3` / `8` |
| **Tracked `SQL_CALL` Latency (`min` / `p50` / `p95` / `max` / `avg`)** | `117.83` / `160.53` / `475.57` / `5,732.71*` / `271.24 ms` (`158` samples) | `117.10` / `157.39` / `600.91` / `5,076.72*` / `245.69 ms` (`374` samples) |
| **Production Repository `sqlCall()` Latency (`3,000 ms` budget)** | `117.83` / `157.29` / `419.80` / **`1,636.52 ms`** (`47` samples) | `117.10` / `153.52` / `485.05` / **`1,632.23 ms`** (`253` samples) |
| **Driver Wall-Clock Latency (`READ`/`WRITE`/`COMMIT`)** | `118.13` / `153.81` / `359.70` / `572.06` / `185.48 ms` (`81` samples) | `116.94` / `156.59` / `640.83` / `1,489.58` / `224.53 ms` (`159` samples) |
| **Event Loop Delay (`mean` / `p95` / `max`)** | `30.80` / `32.59` / `41.48 ms` (`1,219` samples) | `30.88` / `32.44` / `41.65 ms` (`2,693` samples) |
| **`DB_OPERATION_TIMEOUT` Failures** | **`0`** | **`0`** |
| **Unexpected SQL / Request Failures** | **`0`** *(1 expected negative check: `report-17: MATCH_NOT_FOUND`)* | **`0`** *(7 expected negative checks + Check 5 intentional `PROTOCOL_CONNECTION_LOST` fault injection)* |
| **Dropped Diagnostic Observations** | `0` (`diagnosticEntries: 51`) | `0` (`diagnosticEntries: 91`) |

*\*Note on `max` `SQL_CALL` latency: the single `5,732.71 ms` call in Harness 1 (`warm_connection-9: Q11 LOCK_USER_FIRST`) and `5,076.72 ms` call in Harness 2 (`warm_connection-10: Q12 LOCK_USER_FIRST`) occurred inside the `15,000 ms`-bounded `warm_connection` prepared-statement warmup phase (`B1a`), absorbing cold TiDB `COM_STMT_PREPARE + COM_STMT_EXECUTE` latency cleanly so every production repository `sqlCall()` stayed well inside the `3,000 ms` limit (`max 1,636.52 ms` and `1,632.23 ms`).*

- **Check 5 Intentional Fault Injection Trace (Harness 2):** `createPending-36` injected `state.loseCommitReply = true` on `COMMIT` (`Q199`, `AFTER_QUERY_HOOK` -> `PROTOCOL_CONNECTION_LOST` -> `WRITE_OUTCOME_UNKNOWN`), then `reconcileCreation` confirmed `PRESENT` and cleaned up cleanly.

---

## 4. Post-Execution Verification (Cleanup, Fingerprints, `.stage1_ro` & Production State)

1. **Harness Cleanup & Fingerprint Receipts:**
   - **Harness 1 (`84fd7ac4`):** `foundationCleanup: "PASS"`, `remainingFixtures: 0`, `legacyPreserved: true`, `beforeFingerprint === afterFingerprint` (`true` on all 6 tables, `0` -> `0`), `flushReceipt: DEFERRED_DIAGNOSTIC_FLUSH COMPLETED` (`12.45 ms`), fixture manifest removed (`POST_MANIFESTS=0`).
   - **Harness 2 (`7e3c3352`):** `foundationCleanup: "PASS"`, `remainingFixtures: 0`, `legacyPreserved: true`, `beforeFingerprint === afterFingerprint` (`true` on all 6 tables, `0` -> `0`), `flushReceipt: DEFERRED_DIAGNOSTIC_FLUSH COMPLETED` (`38.71 ms`), fixture manifest removed (`POST_MANIFESTS=0`).
2. **Independent Post-Run `.stage1_ro` Database Check (`step17b-ro.cfg`):**
   - **Connection:** `connected: true`, `tlsProtocol: "TLSv1.3"`, `database: "chatzy"`, `engineVersion: "8.0.11-TiDB-v8.5.3-serverless"`.
   - **`PRECHECK_SQL` (`verifyEmptyDatabaseRows`):** `ok: true`, `invalidStructure: false`, `nonEmptyTables: []`.
   - **Exact Six-Table Row Counts:** `users: 0`, `verification_otps: 0`, `auth_sessions: 0`, `matches: 0`, `user_blocks: 0`, `user_reports: 0`.
3. **Recovery Manifests & Temporary Env Cleanup:** `0` unresolved `chatzy-*fixtures*.json` manifests in `%TEMP%`; temporary test env variables cleared immediately after execution.
4. **Production Configuration Preservation:** `backend/.env` untouched (`MATCHMAKING_ENABLED` unset/false), production `deadline.js` (`3,000 ms / 5,000 ms / 8,000 ms`), admission limits, schemas, grants, and `chatzy-db` remain unchanged. Integration live tests (`test:integration`) and Stage 6 (`stage6.test.js`) remain unexecuted pending separate authorization.
