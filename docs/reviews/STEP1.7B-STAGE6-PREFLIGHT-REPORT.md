# chatZy — Step 1.7B Stage 6 Readiness Audit and Live Preflight Report

- **Date / Preflight Window:** `2026-12-20` (`10:01:14.108+05:30` – `10:01:25.343+05:30` / `UTC: 2026-12-20T04:31:14.413Z`)
- **Branch:** `feature/phase1-step1.6`
- **Target Scope:** Disposable TiDB Cloud Starter `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`)
- **Posture:** **Preparation & read-only preflight ONLY.** Zero Stage 6 live tests executed, zero live opt-in flags enabled, zero DML/DDL mutations executed, zero edits to source code, `.env` files, schemas, grants, admission settings, or `3s / 5s / 8s` production deadlines, and zero access to protected `chatzy-db`.

---

## Final Status

**`STAGE_6_PREFLIGHT_READY`**

Both Gate 4 blockers from [STEP1.7B-STAGE6-READINESS-AUDIT.md](STEP1.7B-STAGE6-READINESS-AUDIT.md) are resolved:
- **Blocker B1 (`test:foundation:live` & `test:integration`):** Completed cleanly on `chatzy-step17b-test` with **`FOUNDATION_LIVE_PASS`** ([STEP1.7B-GATE4-FOUNDATION-LIVE-REPORT.md](STEP1.7B-GATE4-FOUNDATION-LIVE-REPORT.md)) and **`INTEGRATION_LIVE_PASS`** ([STEP1.7B-GATE4-INTEGRATION-LIVE-REPORT.md](STEP1.7B-GATE4-INTEGRATION-LIVE-REPORT.md)).
- **Blocker B2 (`10s` slow-SQL windows & ack classification):** Fixed in [matchmaking-stage6.js](../../backend/tests/helpers/matchmaking-stage6.js) per [STEP1.7B-STAGE6-BLOCKER-B2-FIX-REPORT.md](STEP1.7B-STAGE6-BLOCKER-B2-FIX-REPORT.md) and re-verified offline (`8/8` Stage 6 tests, `847/847` full backend suite).
- **Fresh Preflight & Operator Attestations (B3):** Gate 0, egress IPv4 (`[REDACTED_IP_ADDRESS]`), `TLSv1.3`, 6 empty tables, `0` active transactions, `0` manifests/ledgers/state files, owner-only `icacls`, and least-privilege `.stage1_dml` grants all **PASS** on fresh read-only checks, alongside manual operator-attested TiDB Cloud Console confirmations covering Integration (`350` SQL actual) and the subsequent Stage 6 test. Live Stage 6 remains **unexecuted** pending separate explicit operator authorization.

---

## 1. Stage 6 Implementation & Safety Control Audit

Direct inspection of [matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js), [matchmaking-stage6.js](../../backend/tests/helpers/matchmaking-stage6.js), [stage6.test.js](../../backend/tests/matchmaking-live/stage6.test.js), [test-db-env.js](../../backend/src/test-db-env.js), and [backend/package.json](../../backend/package.json):

| Control / Requirement | Status | Verified Implementation Evidence |
|---|---|---|
| **Dual live opt-in flags required** | **PASS** | [stage6.test.js:5-11](../../backend/tests/matchmaking-live/stage6.test.js#L5-L11) skips unless `CHATZY_MATCHMAKING_LIVE === '1' && CHATZY_MATCHMAKING_STAGE6_LIVE === '1'`; `matchmakingLive()` independently rejects missing `CHATZY_MATCHMAKING_LIVE` or `CHATZY_MATCHMAKING_STAGE6_LIVE` with `MATCHMAKING_LIVE_OPT_IN_REQUIRED` ([matchmaking-live.js:663-682](../../backend/tests/helpers/matchmaking-live.js#L663-L682)). |
| **Gate 0 fail-closed disposable isolation** | **PASS** | `resolveIsolatedTestDbConfig()` and `WeakMap`-backed `assertApprovedDisposableTargetProof()` enforce `CHATZY_DISPOSABLE_TEST_DB=1`, explicit `CHATZY_TEST_DB_TARGET`, non-env-file sourcing, shared Starter gateway explicit `CHATZY_TEST_DB_TENANT_PREFIX` mismatch checks against protected `.env`, placeholder rejection, and sanitized `applySanitizedProcessEnv()` ([test-db-env.js:262-546](../../backend/src/test-db-env.js#L262-L546)). |
| **Mandatory strict TLS verification** | **PASS** | `verifiedConnection()` ([database-preflight.js:28-43](../../backend/src/matchmaking/database-preflight.js#L28-L43)) and `wrapConnection()` ([matchmaking-live.js:1009](../../backend/tests/helpers/matchmaking-live.js#L1009)) require `rejectUnauthorized: true`, `verifyIdentity: true`, `minVersion: 'TLSv1.2'`, `stream.encrypted === true`, and `stream.authorized === true`. |
| **Explicit SQL allowlists** | **PASS** | `isAllowedStage6WorkloadSql()` ([matchmaking-live.js:495-544](../../backend/tests/helpers/matchmaking-live.js#L495-L544)) permits Stage 3 matchmaking SQL plus bounded batch user/session seeds (`<= 10` / `<= 40`) and owned `user_blocks` queries/inserts; warmup allows only `isAllowedStage5WarmupSql()`; cleanup restricts SQL to `isAllowedCleanupSql()` (`STAGE6_SQL_NOT_APPROVED` / `STAGE6_CLEANUP_SQL_REJECTED`). |
| **Pre-write manifests & exact-ID cleanup** | **PASS** | `manifestPath` written (`flag: 'wx'`, `mode: 0o600`) at [matchmaking-live.js:852](../../backend/tests/helpers/matchmaking-live.js#L852) prior to DML; new matches/blocks saved pre-dispatch ([L920-937](../../backend/tests/helpers/matchmaking-live.js#L920-L937)); `cleanup()` reconciles pending outcomes, deletes exact manifested IDs in reverse FK order, verifies `remaining === 0` + `PRECHECK_SQL` + `afterFingerprint === beforeFingerprint`, and retains the manifest on any error ([L1642-1786](../../backend/tests/helpers/matchmaking-live.js#L1642-L1786)). |
| **Accurate bounded SQL accounting** | **PASS** | `precheckQueries` starts at `3` (`verifiedConnection`), counts `PRECHECK_SQL`, `inspectDatabase`, and `databaseFingerprint`; `authorizeAndCountSql()` enforces `precheckQueries + warmupQueries + workloadQueries < totalLimit - cleanupLimit` (`600`), protecting the `200`-query cleanup reserve inside `totalQueries <= 800` ([matchmaking-live.js:884-974](../../backend/tests/helpers/matchmaking-live.js#L884-L974)). |
| **Rolling 10s DB windows & ack classification** | **PASS** | `Stage6AbortMonitor` updates `slowSqlWindows` only when `windowCompleted && windowDurationMs >= 10_000` (`windowStartClockMs` / `windowStartSampleIndex` carry ramp and partial slices across phase boundaries cleanly), while `EXPECTED_ACK_CODES` / `classifyAckOutcome()` exclude `SERVICE_UNAVAILABLE` and count unexpected failures accurately ([matchmaking-stage6.js:9-128, 184-310](../../backend/tests/helpers/matchmaking-stage6.js#L9-L128)). |
| **Production config & admission unchanged** | **PASS** | `git diff --stat -- backend/src backend/.env frontend/src frontend/.env` confirms only earlier Step 1.7B safety-hardening files `backend/src/config.js` and `backend/src/matchmaking/database-preflight.js` were modified; `db.js` (`connectionLimit: 8`), `db-admission.js` (`2/32/250` auth/fg, `2/16/250` bg, `1/32/1000` critical), `deadline.js` (`3s/5s/8s`), `runtime.js`, `repository.js`, and `MATCHMAKING_ENABLED=false` remain intact. |

---

## 2. Offline Verification Results & Skip-Guard Evidence

Executed strictly offline prior to the read-only preflight, with zero code changes afterward:

| Verification Check | Result | Exact Measured Output |
|---|---|---|
| Stage 6 unit & harness tests (`node --test --test-timeout=25000 backend/tests/matchmaking-stage6-harness.test.js`) | **PASS (`8/8`)** | `8` passed, `0` failed, `0` skipped (`13,983.59 ms`). Emitted `STAGE6_OFFLINE_RECEIPT`: `10` users, `55/55` outcomes (`0` unexpected), `44` precheck + `8` warmup + `504` workload + `73` cleanup = **`629 / 800`** SQL, `peakConcurrentWriters: 1`, `peakPoolConnections: 1`, `0` leftovers. |
| Stage 2–6, concurrency & safety offline suite (`matchmaking-live-harness.test.js`, `matchmaking-stage4-harness.test.js`, `matchmaking-stage5-harness.test.js`, `matchmaking-stage6-harness.test.js`, `matchmaking-concurrency.test.js`, `step17b-safety-remediation.test.js`) | **PASS (`56/56`)** | `56` passed, `0` failed, `0` skipped (`33,951.49 ms`). |
| Full backend offline suite (`npm --prefix backend test`) | **PASS (`847/847`)** | `847` passed, `0` failed, `0` skipped (`46,295.98 ms`), using `tests/helpers/unit-env.js` and in-memory mocked DB pools (no external TiDB sockets opened). |
| Stage 6 skip guard — both opt-in flags unset (`npm --prefix backend run test:matchmaking:live:stage6`) | **PASS (`1 skipped`)** | `0` failed, `1` skipped (`210.63 ms`), `0` DB connections. |
| Stage 6 skip guard — `CHATZY_MATCHMAKING_LIVE=1` only (`CHATZY_MATCHMAKING_STAGE6_LIVE` unset) | **PASS (`1 skipped`)** | `0` failed, `1` skipped (`206.10 ms`), proving Stage 6 secondary flag fails closed even when `CHATZY_MATCHMAKING_LIVE=1`. |
| Sibling live skip guards with flags unset (`test:matchmaking:live`, `test:foundation:live`, `test:integration`) | **PASS (`all skipped`)** | `test:matchmaking:live`: `6` skipped (`1,342.17 ms`); `test:foundation:live`: `2` skipped (`315.14 ms`); `test:integration`: `13` skipped (`968.81 ms`); `0` failed, `0` DB connections. |
| Git & workspace hygiene (`git diff --check`) | **PASS (`exit 0`)** | `DIFF_CHECK=0`; `TEMP_MANIFESTS=0`; `STATE_DIR_FILES=0`. |

---

## 3. Fresh Disposable-Instance Read-Only Preflight (`2026-12-20T10:01:14–10:01:25+05:30`)

Executed read-only against disposable `chatzy-step17b-test` using `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg` (`.stage1_ro`) and a single `SHOW GRANTS FOR CURRENT_USER()` query via `step17b-dml.cfg` (`.stage1_dml`), with zero DML/DDL and zero access to protected `chatzy-db`:

| # | Preflight Check | Verdict | Observed Evidence (`2026-12-20T04:31:14.413Z`) |
|---|---|---|---|
| **1** | Gate 0 target identity (`step17b-ro.cfg` & `step17b-dml.cfg`) | **PASS** | Both `gate0Ro` and `gate0Dml`: `expectedGatewayMatched: true` (`[REDACTED_GATEWAY_HOST]`), `port: 4000`, `database: "chatzy"`, `sharedGatewayMatched: true`, `tenantPrefixConfirmed: true`, `protectedHostsChecked: 1`, `protectedUsersChecked: 1`. |
| **2** | Current public egress IPv4 & firewall allowlist | **PASS** | `EGRESS_IPV4=[REDACTED_IP_ADDRESS]`; accepted live immediately by `chatzy-step17b-test` (consistent with operator allowlist rule `[REDACTED_IP_ADDRESS]/32`). |
| **3** | `.stage1_ro` connection TLS verification | **PASS** | `connected: true`, `tlsProtocol: "TLSv1.3"`, `tlsEncrypted: true`, `tlsAuthorized: true` (cert + hostname verified). |
| **4** | Database & TiDB engine identity | **PASS** | `database: "chatzy"`, `engineVersion: "8.0.11-TiDB-v8.5.3-serverless"`, `engineComment: "TiDB Server (Apache License 2.0) Community Edition, MySQL 8.0 compatible"`, `tidb_txn_mode = 'pessimistic'`, `ascii_bin` collation present. |
| **5** | Six-table schema & zero-row counts | **PASS** | `SHOW TABLES`: `["auth_sessions","matches","user_blocks","user_reports","users","verification_otps"]`; `inspectDatabase({ requireEmpty: true })` verified all 3 legacy + 3 Stage 1 tables; `precheckOk: true`; live `SELECT COUNT(*)`: `users: 0`, `verification_otps: 0`, `auth_sessions: 0`, `matches: 0`, `user_blocks: 0`, `user_reports: 0`. |
| **6** | Active transactions & recovery manifests | **PASS** | `INFORMATION_SCHEMA.TIDB_TRX`: **`0`** (`tidbTrxError: null`); `SHOW PROCESSLIST`: `totalConnectionsVisible: 1`, `activeQueriesExcludingSelf: 0`; `noRecoveryManifests: true`, `tempManifests: []`. |
| **7** | Campaign ledgers, meter files & repo root | **PASS** | `tempLedgersOrMeters: []`, `repoLedgersOrManifests: []`, `stateDirFiles: []` (`17` archived non-manifest `chatzy-*evidence*.json` receipts in `%TEMP%` do not match manifest lockouts). |
| **8** | Dedicated integration state directory ACL | **PASS** | `verifyWindowsRestrictedAcl('%TEMP%\\chatzy-integration-state', { isDirectory: true })`: `ownerRestricted: true`, exclusive ACE `[REDACTED_MACHINE_IDENTIFIER]:(OI)(CI)(F)`. |
| **9** | `.stage1_dml` least-privilege grants (`SHOW GRANTS FOR CURRENT_USER()`) | **PASS** | Connected once over verified **`TLSv1.3`** (`1` query, `0` DML/DDL): `GRANT USAGE ON *.*`, `GRANT SELECT,SHOW VIEW ON chatzy.*`, and `GRANT INSERT,UPDATE,DELETE` exclusively on the 6 application tables (`auth_sessions`, `matches`, `user_blocks`, `user_reports`, `users`, `verification_otps`); zero DDL, `GRANT OPTION`, or admin grants. |
| **10** | Protected `chatzy-db` untouched | **PASS** | Zero connections attempted to `chatzy-db`; `.env` host/user exclusion active (`protectedHostsChecked: 1`, `protectedUsersChecked: 1`). |
| **11** | `backend/.env` & production config unchanged | **PASS** | `backend/.env` SHA-256 unchanged (`[REDACTED_ENVIRONMENT_HASH]`); `frontend/.env` SHA-256 unchanged (`[REDACTED_ENVIRONMENT_HASH]`); `MATCHMAKING_ENABLED=false`; production `3s/5s/8s` deadlines and admission limits untouched. |

---

## 4. Stage 6 Budget, Limits & Abort-Monitor Reconciliation

### 4.1 Hard Limits ([STAGE6_LIMITS](../../backend/tests/helpers/matchmaking-live.js#L105-L135))

| Parameter | Stage 6 Plan Limit | Implemented Value (`STAGE6_LIMITS` / `matchmakingLive`) | Offline Measured / Match |
|---|---:|---|---|
| Synthetic students | `10` | `maxUsers: 10` (`> 10` rejected) | **Exact** (`10` used offline) |
| Ramp rate | `<= 10/sec` | `maxRampPerSecond: 10` (`rampIntervalMs >= 100`, live default `1,500 ms`) | **Exact** |
| Warmup duration | `30 s` | `warmupMs: 30_000` | **Exact** (`30,000 ms`) |
| Steady-state duration | `60 s` | `steadyMs: 60_000` | **Exact** (`60,000 ms`) |
| Churn duration | `30 s` | `churnMs: 30_000` | **Exact** (`30,000 ms`) |
| Workload SQL cap | `600` | `workloadQueries: 600` (and `precheck + warmup + workload < 600` Reserve Guard) | **Exact** (`504` offline) |
| Cleanup SQL cap | `200` | `cleanupQueries: 200` (strictly reserved; cannot be spent on workload) | **Exact** (`73` offline) |
| Total SQL cap | `800` | `totalQueries: 800` (incl. `precheckLimit: 50`, `warmupLimit: 12`, `workload`, `cleanup`) | **Exact** (`629` total offline) |
| Hard duration cap | `600 s` | `workloadDeadlineMs: 600_000` (`cleanupDeadlineMs: 60_000`) | **Exact** |
| Concurrent writers | `2` | `maxConcurrentWriters: 2` + `limits.reservationWorkers: 2` (`STAGE6_WRITER_LIMIT_EXCEEDED` on 3rd writer) | **Exact** (`peak 1` offline, `2` tested) |
| Connection limit | `8` | `poolConnectionLimit: 8` (`pool.connectionLimit: 8`) | **Exact** |
| Production SQL deadlines | `3s / 5s / 8s` | `repoSqlTimeoutMs: 3_000`, `repoReservationDeadlineMs: 5_000`, `repoOperationDeadlineMs: 8_000` | **Exact** (`deadline.js` untouched) |

### 4.2 Plan §E Abort Conditions ([Stage6AbortMonitor](../../backend/tests/helpers/matchmaking-stage6.js#L55-L128))

| Plan §E Abort Condition | `STAGE6_LIMITS` Constant | Abort Code & Behavior |
|---|---|---|
| `>= 5` DB timeouts per minute | `maxTimeoutRatePerMin: 5` (`60_000 ms` trailing window) | `STAGE6_ABORT_DB_TIMEOUTS` |
| `3` consecutive `10s` DB `p95 > 1,000 ms` windows | `maxSlowSqlWindows: 3`, `slowSqlWindowMs: 10_000`, `slowSqlP95ThresholdMs: 1_000` | `STAGE6_ABORT_SLOW_SQL_WINDOWS` (partial `<10s` slices carry forward without false aborts; healthy completed window resets) |
| `> 2%` unexpected failures at `>= 50` outcomes | `maxUnexpectedOutcomeRate: 0.02`, `minOutcomesForRateCheck: 50` | `STAGE6_ABORT_UNEXPECTED_ERROR_RATE` (`EXPECTED_ACK_CODES` excluded from numerator) |
| Process CPU `> 85%` of 1 core (`10s` window) | `maxCpuPercent: 85` | `STAGE6_ABORT_CPU_LIMIT` |
| Event-loop `p95 > 100 ms` (`10s` window) | `maxEventLoopP95Ms: 100` | `STAGE6_ABORT_EVENT_LOOP_DELAY` |
| RSS `> 512 MiB` | `maxRssBytes: 512 * 1024 * 1024` | `STAGE6_ABORT_RSS_ABSOLUTE` |
| RSS growth `> +128 MiB` above post-warmup baseline | `maxRssGrowthBytes: 128 * 1024 * 1024` (`baselineRssBytes` at `29.5s`) | `STAGE6_ABORT_RSS_GROWTH` |
| Safety/privacy invariant failure | `h.assertInvariants()` | `STAGE6_ABORT_SAFETY_INVARIANT` |
| Elapsed duration ceiling | `workloadDeadlineMs: 600_000` | `STAGE6_ABORT_ELAPSED_DEADLINE` |

---

## 5. External TiDB Cloud Console Evidence & Gate 4 History

- **Operator-Attested TiDB Cloud Console Confirmations *(Manual Evidence — Non-Automated CLI)*:**
  In this conversation immediately prior to Gate 4 Integration, the operator explicitly confirmed in Console for `chatzy-step17b-test`:
  1. An active **`$0` spending limit**.
  2. Sufficient **free RU headroom remaining for Integration and the later Stage 6 test**.
  3. The configured **gateway and tenant prefix belong to disposable `chatzy-step17b-test`**, not protected `chatzy-db`.
  *(Gate 4 Integration subsequently consumed `350` SQL statements out of its `1,680` cap, keeping usage well below the planned budget.)*
- **Completed Gate 4 Sibling Suite Evidence:**
  - [STEP1.7B-GATE4-FOUNDATION-LIVE-REPORT.md](STEP1.7B-GATE4-FOUNDATION-LIVE-REPORT.md): **`FOUNDATION_LIVE_PASS`** (`9/9 PASS`, `532/1,600` tracked SQL + `88` precheck, `0` timeouts, `0` remaining rows/manifests).
  - [STEP1.7B-GATE4-INTEGRATION-LIVE-REPORT.md](STEP1.7B-GATE4-INTEGRATION-LIVE-REPORT.md): **`INTEGRATION_LIVE_PASS`** (`78/78 PASS`, `350/1,600` tracked SQL, `0` timeouts, exact 6-table `before === after` fingerprint parity, `0` remaining rows/manifests/ledgers).

---

## 6. Residual Risks & Operational Notes (Non-Blocking)

1. **Tight Non-Cleanup SQL Headroom (`44` Precheck + `8` Warmup + `~504` Workload vs `600` Reserve Guard):** Offline virtual-clock verification consumed `556` non-cleanup SQL (`44` precheck + `8` warmup + `504` workload) against the `600` (`totalLimit - cleanupLimit`) cutoff, leaving `~44` workload queries of margin for live retries before fail-closed `STAGE6_WORKLOAD_BUDGET_EXCEEDED` preserves the `200`-query cleanup reserve.
2. **Writer-Slot Accounting Boundary:** `acquireWriterSlot()` enforces `state.activeWriters < 2` on `INSERT|UPDATE|DELETE` DML statements through transaction end (`limits.reservationWorkers: 2` and `DatabaseAdmission` lanes also active), whereas read-only `SELECT ... FOR UPDATE` pre-reads do not acquire a writer slot until DML executes and drained sequential cleanup bypasses the workload writer counter.
3. **External TiDB Cloud Starter WAN Latency / RU Variance:** Single-query latency outliers (`> 3,000 ms` `sqlCall()`) or multi-window stalls (`3 x 10s > 1,000 ms`) on Starter serverless cannot be eliminated offline; if triggered live, `Stage6AbortMonitor` and exact-ID `cleanup()` protect database integrity and retain any recovery manifest on cleanup uncertainty. As an operational sanity check, confirm in TiDB Cloud Console right before authorization that `chatzy-step17b-test` remains Available, `$0`-capped, and within free RU headroom, and that current public IP `[REDACTED_IP_ADDRESS]` remains allowlisted.

**Stage 6 live execution was NOT run and remains blocked on separate explicit operator authorization.**
