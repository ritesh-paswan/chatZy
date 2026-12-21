# chatZy — Step 1.7B Stage 6 Live Execution Report

- **Date & Execution Window:** `2026-12-20` (`10:11:07.1974202+05:30` – `10:15:21.2409040+05:30` / `UTC: 2026-12-20T04:41:07.1994191Z` – `2026-12-20T04:45:21.2409040Z`)
- **Duration:** **`254.04 s`** wall-clock (`253,369.51 ms` Node test runner; `252,923.35 ms` `stage6.test.js` test body)
- **Branch:** `feature/phase1-step1.6`
- **Target Instance:** Disposable TiDB Cloud Starter `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`, `8.0.11-TiDB-v8.5.3-serverless`)
- **Credentials Used:** `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg` (`.stage1_dml`) for Stage 6 execution; `step17b-ro.cfg` (`.stage1_ro`) for pre/post read-only verification
- **Command Executed (Once Only, Zero Retries):** `npm --prefix backend run test:matchmaking:live:stage6` (`CHATZY_MATCHMAKING_LIVE=1`, `CHATZY_MATCHMAKING_STAGE6_LIVE=1`, `CHATZY_DISPOSABLE_TEST_DB=1`, isolated `CHATZY_TEST_DB_TARGET` & `CHATZY_TEST_DB_TENANT_PREFIX`)

---

## Final Status

**`STAGE_6_PASS`**

The single authorized bounded Stage 6 live test (`MM-PERF-001`, 10 synthetic students across ramp, warmup, steady state, and churn) passed cleanly on the first attempt (`STAGE6_EXIT=0`, `1/1` PASS, `0` failures, `0` retries): **`55/55`** outcomes succeeded (`0` unexpected failures), all **`11/11`** Socket.IO connections connected over **`TLSv1.3`** with zero admission or DB timeouts (`max` pooled SQL latency `1,798.32 ms` within the `3,000 ms` limit, `p50 = 149.78 ms`, `p95 = 441.17 ms`), consuming **`630 / 800`** SQL statements, tripping **`0`** abort monitor thresholds, cleaning up all synthetic records (`0` remaining across all 6 tables), matching exact `beforeFingerprint === afterFingerprint` parity, leaving `0` manifests and `0` state files, and preserving protected `chatzy-db` and all production settings untouched.

---

## 1. Pre-Execution Preflight & Operator Confirmations (`10:10:39–10:10:51+05:30`)

Verified immediately prior to launch (`2026-12-20T04:40:39.504Z`):
- **Gate 0 Target Proof (`step17b-ro.cfg` & `step17b-dml.cfg`):** Both passed (`expectedGatewayMatched: true`, `port: 4000`, `database: "chatzy"`, `sharedGatewayMatched: true`, `tenantPrefixConfirmed: true`, `protectedHostsChecked: 1`, `protectedUsersChecked: 1`).
- **Egress IP & `.stage1_ro` Live Check:** `EGRESS_IPV4=[REDACTED_IP_ADDRESS]` (accepted live); `TLSv1.3` (`tlsEncrypted: true`, `tlsAuthorized: true`); `database: "chatzy"`, `engineVersion: "8.0.11-TiDB-v8.5.3-serverless"`; `PRECHECK_SQL: ok: true`; all 6 application tables at **`0` rows**; `TIDB_TRX: 0`; `activeQueriesExcludingSelf: 0`; `beforeFingerprint` & `beforeLegacy` SHA-256 digests captured.
- **`.stage1_dml` Grants (`SHOW GRANTS FOR CURRENT_USER()`):** Verified over `TLSv1.3` (`USAGE ON *.*`, `SELECT,SHOW VIEW ON chatzy.*`, and `INSERT,UPDATE,DELETE` solely on the six application tables; `0` DDL/admin grants).
- **Hygiene & Production Protection:** `noRecoveryManifests: true`, `tempManifests: []`, `tempLedgersOrMeters: []`, exclusive owner-only Windows ACL on `%TEMP%\chatzy-integration-state` (`[REDACTED_MACHINE_IDENTIFIER]:(OI)(CI)(F)`), unchanged `backend/.env` & `frontend/.env` SHA-256 digests.
- **Manual Operator-Attested TiDB Cloud Console Evidence *(Non-Automated CLI)*:** Operator confirmed `$0` active spending limit, remaining free RU headroom after Gate 4 Integration (`350` SQL) for Stage 6 (`<= 800` cap), and that configured gateway + tenant prefix belong exclusively to disposable `chatzy-step17b-test`.

---

## 2. All Synthetic Student Outcomes & Phase Execution

### 2.1 Phase Timings (`phaseDurationsMs`, `stage6Summary`)

| Phase / Metric | Configured Floor / Limit | Measured Live Value | Status |
|---|---|---|---|
| **Ramp (`10` students @ `1,500 ms` spacing)** | `<= 10/s` | `24,949 ms` (`10` sequential joins + handshakes) | **PASS** |
| **Warmup** | `>= 30,000 ms` (`30s`) | `43,552 ms` *(incl. scheduled pair + cancel)* | **PASS** |
| **Steady State** | `>= 60,000 ms` (`60s`) | `100,174 ms` *(cohort matches, `safety:block`, block non-match check, cancel)* | **PASS** |
| **Churn** | `>= 30,000 ms` (`30s`) | `51,607 ms` *(`match:skip`, cross-cohort rematch, leave, queued disconnect, `u1` reconnect)* | **PASS** |
| **Monitor Elapsed (`abortMonitor.elapsedMs`)** | `<= 600,000 ms` (`600s`) | `229,018 ms` (wall total `254.04 s`) | **PASS** |

### 2.2 Outcomes & Per-Student Socket Diagnostics

- **Workflow Outcomes (`stage6Summary.outcomes`):**
  - `total`: **`55`**
  - `succeeded`: **`55`**
  - `expectedRejections`: **`0`** (`expectedCodes: {}`)
  - `unexpected`: **`0`** (`unexpectedCodes: {}`, `unexpectedRate: 0`)
- **All `11/11` Socket.IO Connections (`socketDiagnostics`, `10` initial students + `1` churn reconnect):**

| Attempt | Label | Outcome | Phase | Rej. Reason | Duration | Admission / Op Timeouts |
|---:|---|---|---|---:|---:|---|
| `1` | `stage6-u0` | `ok: true` | `connected` | `null` | `1,657.02 ms` | None (`false` / `false` / `false`) |
| `2` | `stage6-u1` | `ok: true` | `connected` | `null` | `1,028.65 ms` | None (`false` / `false` / `false`) |
| `3` | `stage6-u2` | `ok: true` | `connected` | `null` | `968.71 ms` | None (`false` / `false` / `false`) |
| `4` | `stage6-u3` | `ok: true` | `connected` | `null` | `1,041.41 ms` | None (`false` / `false` / `false`) |
| `5` | `stage6-u4` | `ok: true` | `connected` | `null` | `1,299.70 ms` | None (`false` / `false` / `false`) |
| `6` | `stage6-u5` | `ok: true` | `connected` | `null` | `1,368.81 ms` | None (`false` / `false` / `false`) |
| `7` | `stage6-u6` | `ok: true` | `connected` | `null` | `991.73 ms` | None (`false` / `false` / `false`) |
| `8` | `stage6-u7` | `ok: true` | `connected` | `null` | `1,014.16 ms` | None (`false` / `false` / `false`) |
| `9` | `stage6-u8` | `ok: true` | `connected` | `null` | `959.96 ms` | None (`false` / `false` / `false`) |
| `10` | `stage6-u9` | `ok: true` | `connected` | `null` | `1,014.58 ms` | None (`false` / `false` / `false`) |
| `11` | `stage6-u1-reconn` | `ok: true` | `connected` | `null` | `1,227.73 ms` | None (`false` / `false` / `false`) |

*(All `11` connections also recorded `waitState: true`, `admissionTimeoutLanes: []`, and `operationTimeoutLanes: []`.)*

---

## 3. SQL Consumption, Budget Reconciliation, Latencies & Timeouts

### 3.1 SQL Budget Reconciliation

| SQL Category | Enforced Ceiling | Live Measured Count | Headroom / Status |
|---|---:|---:|---|
| `precheckQueries` *(verified setup + `PRECHECK_SQL` + schema + `beforeFingerprint`)* | `50` | **`44`** | `6` under precheck limit |
| `warmupQueries` *(prepared-statement rolling warmup)* | `12` | **`8`** | `4` under warmup limit |
| `workloadQueries` *(seeding + matchmaking + safety workload)* | `600` | **`505`** | `95` under workload cap *(total non-cleanup `557 < 600`)* |
| `cleanupQueries` *(exact-ID deletes + counts + `afterFingerprint`)* | `200` | **`73`** | `127` reserve unused |
| **Combined Total (`44 + 8 + 505 + 73`)** | **`800`** | **`630`** | **`170` under ceiling (`100%` exact sum match)** |

- **Pool-Tracked Statements (`warmup + workload + cleanup`):** `8 + 505 + 73 = 586` — matching `dbQueryStats.queryLatencyMs.samples = 586` identically.
- **Concurrency & Pool Utilization:** `writerStats`: `peakConcurrentWriters = 1` (`<= 2` limit), `activeWriters = 0`; `poolStats`: `poolLimit = 8`, `peakActiveConnections = 2`, `acquisitions = 225`, `acquisitionWaitMs` = `min 0.02 / p50 0.06 / p95 0.15 / max 1,025.58 / avg 8.57 ms`.

### 3.2 Database Latency Percentiles & Admission/Timeout Counts

- **Pooled SQL Query Latency (`586` samples):**
  - `min`: **`114.02 ms`**
  - `p50`: **`149.78 ms`**
  - `p95`: **`441.17 ms`**
  - `max`: **`1,798.32 ms`** *(within production `3,000 ms` `sqlCall()` cap)*
  - `avg`: **`193.04 ms`**
- **SQL Errors (`sqlErrorsByCode`):** **`{}` (`0` errors, `0` `DB_OPERATION_TIMEOUT`)**.
- **Admission Diagnostics (`admissionDiagnostics`):**
  - `acquiresByLane`: `critical-maintenance: 15`, `authentication: 33`, `foreground: 86`, `background: 33` (`167` total).
  - `waitMsByLane` (`min` / `p50` / `p95` / `max` / `avg`):
    - `critical-maintenance`: `0.01 / 0.02 / 0.36 / 0.36 / 0.05 ms`
    - `authentication`: `0.02 / 0.04 / 0.20 / 0.26 / 0.06 ms`
    - `foreground`: `0.02 / 0.06 / 0.12 / 0.16 / 0.07 ms`
    - `background`: `0.02 / 0.04 / 0.06 / 0.16 / 0.04 ms`
  - `admissionTimeouts`: `{}`, `busyRejections`: `{}`, `operationTimeouts`: `{}`, `connectionTimeouts`: `{}`, `peakWaitingByLane`: all `0`.

---

## 4. Runtime Resources & Abort-Monitor Verification

- **Window Telemetry (`stage6Summary.abortMonitor`):**
  - `windowsChecked`: **`26`**
  - `completedWindows` (`>= 10,000 ms`): **`18`**
  - `slowSqlWindows`: **`0`** (threshold: `3` consecutive windows with `p95 > 1,000 ms`)
  - `lastAbortReason`: **`null`** (`0` aborts triggered)
- **Final Snapshot & Plan §E Threshold Comparison (`lastSnapshot`):**

| Plan §E Monitor Condition | Hard Threshold | Live Measured Value | Status |
|---|---|---:|---|
| Process RSS absolute | `<= 512 MiB` (`536,870,912 B`) | `86,720,512 B` (**`82.70 MiB`**) | **PASS** |
| Process RSS growth above `29.5s` baseline (`83,628,032 B` / `79.75 MiB`) | `<= +128 MiB` (`+134,217,728 B`) | `+3,092,480 B` (**`+2.95 MiB`**) | **PASS** |
| Process CPU (normalized 1 core, final snapshot) | `<= 85%` | **`0.79%`** | **PASS** |
| Event-loop delay `p95` | `<= 100 ms` | **`16.38 ms`** | **PASS** |
| DB timeout rate (`60s` trailing window) | `< 5 / min` | **`0`** | **PASS** |
| Consecutive slow `10s` DB `p95 > 1,000 ms` windows | `< 3` | **`0`** | **PASS** |
| Unexpected failure rate (`>= 50` outcomes) | `<= 2%` | **`0%`** (`0 / 55`) | **PASS** |
| Elapsed duration ceiling | `< 600,000 ms` | **`229,018 ms`** *(wall `254.04 s`)* | **PASS** |

---

## 5. Independent Post-Run Verification (`10:15:44–10:15:58+05:30`)

Executed independently after Stage 6 exited (`STAGE6_EXIT=0`) and all temporary Stage 6 environment variables were cleared:

1. **Harness & Exact-ID Cleanup Receipt:** `stage6Cleanup: "PASS"`, `remainingFixtures: 0`, `fingerprintsVerified: true`, `manifestRemoved: true`.
2. **Independent `.stage1_ro` Check (`2026-12-20T04:45:44.756Z`):**
   - **TLS & Identity:** `connected: true`, `tlsProtocol: "TLSv1.3"`, `tlsEncrypted: true`, `tlsAuthorized: true`, `database: "chatzy"`, `engineVersion: "8.0.11-TiDB-v8.5.3-serverless"`.
   - **Transactions & Connections:** `PRECHECK_SQL: ok: true`, `TIDB_TRX: 0`, `activeQueriesExcludingSelf: 0`.
3. **Six-Table Post-Run Counts & Before/After Fingerprint Parity (`fingerprintsExactMatch: true`, `legacyExactMatch: true`):**

| Table | Post-Run Row Count | Post-Run `rowsHash` (`before === after`) | Post-Run `ddlHash` (`before === after`) |
|---|---:|---|---|
| `users` *(legacy)* | **`0`** | `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945` | `d43a4d62732362441ce3df1abfca498560551fe4bda5008541025d50266ab167` |
| `verification_otps` *(legacy)* | **`0`** | `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945` | `69cd8a42d363609b0c90a265aa8657a6df13bf744a8bed466dac5c0d3162cfaa` |
| `auth_sessions` *(legacy)* | **`0`** | `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945` | `87c81f797447f3e542336418281561b9e54a14a62a356b54aa36257c352d23da` |
| `matches` | **`0`** | `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945` | `f5e2608fb97cd93c5df13744067de3ca14014c80fe82808f06774d5a63dbf5b0` |
| `user_blocks` | **`0`** | `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945` | `2345d93f17660e52bc8bec688de7f5965fc0f24557bb44a3ad765c5b4781f18f` |
| `user_reports` | **`0`** | `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945` | `e7ad7004918814b555b5ba3e12e3902e2e5ea66df3e34d5f8ebe66563288a57e` |

4. **Independent `.stage1_dml` Grant Verification:** Re-checked `SHOW GRANTS FOR CURRENT_USER()` over `TLSv1.3` — identical least-privilege grants (`USAGE ON *.*`, `SELECT,SHOW VIEW ON chatzy.*`, and `INSERT,UPDATE,DELETE` on only the 6 application tables; zero DDL/admin grants).
5. **Recovery Manifests, State Files & ACL Status:** `noRecoveryManifests: true`, `tempManifests: []`, `tempLedgersOrMeters: []`, `stateDirAcl.ownerRestricted: true` (`[REDACTED_MACHINE_IDENTIFIER]:(OI)(CI)(F)`), `stateDirAcl.files: []`.
6. **Production Settings & Protected `chatzy-db` Untouched:** Zero connections to `chatzy-db`; `envHashMatchesBefore: true` (`backend/.env`), `frontendEnvMatchesBefore: true` (`frontend/.env`), `DIFF_CHECK=0`, `CHATZY_MATCHMAKING_LIVE=` and `CHATZY_MATCHMAKING_STAGE6_LIVE=` cleared, and production `3s / 5s / 8s` deadlines, `DatabaseAdmission` limits, `MATCHMAKING_ENABLED=false`, schemas, and grants remain unmodified.
