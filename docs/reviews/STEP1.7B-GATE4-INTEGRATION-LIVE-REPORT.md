# chatZy — Step 1.7B Gate 4: `test:integration` Live Execution Report

- **Campaign ID:** `gate4-integ-20261220-0951`
- **Date & Execution Window:** `2026-12-20T09:50:38.1449853+05:30` – `2026-12-20T09:53:18.6640671+05:30` (`UTC: 2026-12-20T04:20:38.1449853Z` – `2026-12-20T04:23:18.6640671Z`)
- **Duration:** `159,907.67 ms` (`159.91 s` Node runner) / `160.52 s` wall-clock
- **Branch:** `feature/phase1-step1.6`
- **Target Instance:** Disposable TiDB Cloud Starter `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`, `8.0.11-TiDB-v8.5.3-serverless`)
- **Credentials & Config:** `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg` (`.stage1_dml`) for isolated execution; `step17b-ro.cfg` (`.stage1_ro`) for pre/post read-only verification
- **Command Executed (Once Only, Zero Retries):** `npm --prefix backend run test:integration` (`--test-concurrency=1`, `CHATZY_INTEGRATION=1`, `CHATZY_INTEGRATION_CAMPAIGN_ID=gate4-integ-20261220-0951`)

---

## Final Status

**`INTEGRATION_LIVE_PASS`**

All `5` integration test files and all `13` sequential live harnesses (`78/78` total tests: `13` harnesses + `65` subtests) passed on the first run (`INTEG_EXIT=0`, `0` failures, `0` skipped, `0` timeouts), consuming **`350` / `1,600`** tracked SQL (`252` workload + `98` cleanup), matching exact `beforeFingerprint === afterFingerprint` parity across all six application tables, verifying exclusive owner-only `icacls` directory and ledger ACLs, and leaving `0` rows, `0` recovery manifests, and `0` active campaign state files.

---

## 1. Preflight & External Attestations Recorded Before Execution

- **Operator-Attested TiDB Cloud Console Confirmations *(Manual Evidence, Non-Automated CLI)*:**
  1. `chatzy-step17b-test` has an active `$0` spending limit.
  2. Sufficient free RU headroom remains for bounded Integration (`<= 1,680` cap) and subsequent Stage 6 (`<= 800` cap).
  3. Configured gateway `[REDACTED_GATEWAY_HOST]` and disposable tenant prefix belong to `chatzy-step17b-test`, not protected `chatzy-db`.
- **Fresh Section 1 Automated / `.stage1_ro` Verification (`2026-12-20T04:20:22.319Z`):**
  - `EGRESS_IPV4=[REDACTED_IP_ADDRESS]` (verified allowed live), `gate0Ro: PASS`, `gate0Dml: PASS` (`protectedHostsChecked: 1`, `protectedUsersChecked: 1`), `tlsProtocol: "TLSv1.3"`, `database: "chatzy"`, `PRECHECK_SQL: ok: true`, all `6` tables at `0` rows, `beforeLegacy` & `beforeFingerprint` SHA-256 snapshots captured, `stateDirAclVerified: true` (`[REDACTED_MACHINE_IDENTIFIER]:(OI)(CI)(F)`), `0` manifests/ledgers/meters, `backend/.env` & `frontend/.env` SHA-256 recorded.

---

## 2. All 13 Harness Outcomes & Per-Harness SQL Counts

*(Limits enforced across all 13 harnesses: max `180` workload SQL/harness, max `80` cleanup SQL/harness, `1,600` tracked campaign ceiling + `80` active cleanup reserve = `1,680` absolute ceiling, `poolConnectionLimit = 8`, serial `--test-concurrency=1`.)*

| # | Harness Title | Duration | Accounts / Sessions | Parent WL | Server WL | Workload SQL (`<=180`) | Cleanup SQL (`<=80`) | Harness Total | Cumulative Total (`<=1600`) | Remaining Records | Outcome |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **1** | `Stage 1: real TiDB authentication flow` | `29,831.03 ms` | `2` / `2` | `6` | `38` | `44` | `14` | `58` | `58` | `0` | **PASS** |
| **2** | `Stage 2: email validation` | `5,189.68 ms` | `1` / `0` | `1` | `2` | `3` | `3` | `6` | `64` | `0` | **PASS** |
| **3** | `Stage 2: display name and age attestation` | `6,491.49 ms` | `1` / `0` | `1` | `2` | `3` | `3` | `6` | `70` | `0` | **PASS** |
| **4** | `Stage 2: OTP validity, expiry and verification attempts` | `15,275.53 ms` | `4` / `0` | `10` | `32` | `42` | `12` | `54` | `124` | `0` | **PASS** |
| **5** | `Stage 2: OTP resend cooldown and per-email quota` | `10,465.93 ms` | `1` / `0` | `4` | `20` | `24` | `3` | `27` | `151` | `0` | **PASS** |
| **6** | `Stage 2: expired send window and request IP quota` | `7,333.69 ms` | `1` / `0` | `3` | `6` | `9` | `3` | `12` | `163` | `0` | **PASS** |
| **7** | `Stage 2: session and Socket.IO authorization` | `19,424.57 ms` | `5` / `5` | `20` | `9` | `29` | `35` | `64` | `227` | `0` | **PASS** |
| **8** | `Stage 2: HTTP and CORS error responses` | `3,245.65 ms` | `0` / `0` | `0` | `2` | `2` | `0` | `2` | `229` | `0` | **PASS** |
| **9** | `Stage 2: concurrent requests and single-use OTPs` | `12,045.62 ms` | `2` / `1` | `4` | `19` | `23` | `10` | `33` | `262` | `0` | **PASS** |
| **10** | `Stage 5: frontend reports network and backend failures` | `7,635.74 ms` | `1` / `0` | `2` | `2` | `4` | `3` | `7` | `269` | `0` | **PASS** |
| **11** | `Stage 5: frontend loading, OTP validation and error recovery` | `13,145.03 ms` | `1` / `0` | `3` | `13` | `16` | `3` | `19` | `288` | `0` | **PASS** |
| **12** | `Stage 4: production rejects rate-limit bypass through untrusted forwarding headers` | `4,568.12 ms` | `0` / `0` | `0` | `2` | `2` | `0` | `2` | `290` | `0` | **PASS** |
| **13** | `database-backed session revocation and independent sessions` | `20,772.06 ms` | `1` / `2` | `9` | `42` | `51` | `9` | `60` | `350` | `0` | **PASS** |

---

## 3. Campaign SQL Reconciliation, Errors & Latency Telemetry

### 3.1 Campaign Budget & Ledger Reconciliation
- **Ledger JSON Observed on Disk (`chatzy-integration-ledger-gate4-integ-20261220-0951.json`):**
  ```json
  {"campaignId":"gate4-integ-20261220-0951","campaignLimit":1600,"totalQueries":350,"workloadQueries":252,"cleanupQueries":98,"runs":13}
  ```
- **Sum Across All 13 Cleanup Receipts:** `parentWorkload = 63` + `serverWorkload = 189` = `252` workload SQL; `cleanup = 98` SQL; combined total = **`350`** SQL (`100%` exact match with ledger; `maxWorkloadPerHarness = 51 <= 180`; `maxCleanupPerHarness = 35 <= 80`; `350 <= 1,600` ceiling, zero cleanup-reserve overrun).

### 3.2 Expected vs Unexpected Errors & Timeouts / Latency
- **Test Outcomes:** **`78/78` PASS** (`13` harnesses + `65` subtests; `0` failed, `0` cancelled, `0` skipped).
- **Expected Negative Assertions Verified:** Unsupported/invalid/duplicate HTTP requests (`400`/`401`/`403`/`413`/`429`), expired/wrong/locked OTP rejections, invalid/revoked/disabled/unverified/unattested HTTP & Socket.IO rejections, origin rejections, and browser CDP Fetch failure simulation all matched test assertions cleanly.
- **Unexpected Errors / Budget Breaches / SQL Timeouts:** **`0`** unexpected errors, **`0`** SQL/cleanup budget breaches, **`0`** DB or request timeouts (`45,000 ms` `sqlTimeoutMs` / `60,000 ms` Socket/HTTP guards never triggered).
- **Measured Duration Distribution (`65` subtests, runner timings):** `min = 2.87 ms`, `max = 11,986.94 ms` (`browser signs in, restores session and socket after refresh, and stays signed out after logout and refresh`); slowest five subtests: `11,986.94 ms`, `5,201.59 ms` (`five incorrect codes lock the OTP`), `3,597.01 ms` (`concurrent OTP verification creates only one user`), `3,084.34 ms` (`incorrect OTP response is displayed and can be retried`), `2,902.03 ms` (`verifies OTP and creates one verified active user`). *(Per-query SQL latency histograms are not emitted by `liveAuth()` / `integration-sql-meter.js`.)*

---

## 4. Post-Run Verification (`2026-12-20T04:23:53.603Z` / `09:53:53+05:30`)

1. **Exact-ID Cleanup & Browser Profiles:** `allRemainingRecordsZero: true` (`0` across all `13` harnesses); `browserProfilesRemaining: []` (`0` `chatzy-auth-browser-*` profiles remaining).
2. **Independent `.stage1_ro` Verification:**
   - `connected: true`, `tlsProtocol: "TLSv1.3"`, `tlsEncrypted: true`, `tlsAuthorized: true`, `database: "chatzy"`, `engineVersion: "8.0.11-TiDB-v8.5.3-serverless"`.
   - `PRECHECK_SQL`: `{"ok":true,"invalidStructure":false,"nonEmptyTables":[]}`.
3. **Six-Table Row Counts & Fingerprint Parity (`before === after`):**
   - `fingerprintsExactMatch: true`, `legacyExactMatch: true`.

| Table | Post-Run Row Count | Post-Run `rowsHash` (`before === after`) | Post-Run `ddlHash` (`before === after`) |
|---|---:|---|---|
| `users` *(legacy)* | **`0`** | `4f53cda1...02b945` *(identical)* | `d43a4d62...6ab167` *(identical)* |
| `verification_otps` *(legacy)* | **`0`** | `4f53cda1...02b945` *(identical)* | `69cd8a42...62cfaa` *(identical)* |
| `auth_sessions` *(legacy)* | **`0`** | `4f53cda1...02b945` *(identical)* | `87c81f79...2d23da` *(identical)* |
| `matches` | **`0`** | `4f53cda1...02b945` *(identical)* | `f5e2608f...bf5b0` *(identical)* |
| `user_blocks` | **`0`** | `4f53cda1...02b945` *(identical)* | `2345d93f...b1f18f` *(identical)* |
| `user_reports` | **`0`** | `4f53cda1...02b945` *(identical)* | `e7ad7004...88a57e` *(identical)* |

4. **ACL & Manifest / State File Verification:**
   - Ledger file `icacls` before final archive removal: `[REDACTED_MACHINE_IDENTIFIER]:(I)(F)` (`Successfully processed 1 files; Failed processing 0 files`).
   - Completed ledger removed cleanly post-verification; `STATE_DIR_FILES=0`, `ROOT_MANIFESTS=0`, `TEMP_MANIFESTS=0`, and `icacls "$env:TEMP\chatzy-integration-state"` confirmed `[REDACTED_MACHINE_IDENTIFIER]:(OI)(CI)(F)` only.
5. **Protected Instance & Production Preservation:**
   - Zero connections to `chatzy-db`; temporary test env variables cleared immediately after run.
   - `backend/.env` SHA-256 unchanged (`[REDACTED_ENVIRONMENT_HASH]`), `frontend/.env` SHA-256 unchanged (`[REDACTED_ENVIRONMENT_HASH]`), `deadline.js` (`3s/5s/8s`), admission settings, grants, schemas, and `config.js` untouched (`DIFF_CHECK=0`). Neither Foundation Integration nor Stage 6 was re-run.
