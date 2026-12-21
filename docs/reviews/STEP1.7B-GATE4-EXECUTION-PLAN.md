# chatZy — Step 1.7B Gate 4 / Blocker B1 Execution & Feasibility Plan

- **Date:** 2026-12-20 *(Updated after Gate 4 Offline Remediation [`STEP1.7B-GATE4-REMEDIATION-REPORT.md`](STEP1.7B-GATE4-REMEDIATION-REPORT.md))*
- **Branch:** `feature/phase1-step1.6`
- **Target Scope:** Disposable TiDB Cloud Starter instance `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`)
- **Posture:** **Strictly read-only live planning / offline-only remediation complete.** Zero TiDB connections, zero live tests, and zero edits to `.env`, schemas, grants, production deadlines (`3,000 ms` / `5,000 ms` / `8,000 ms`), or admission settings (`connectionLimit: 8`, `2` ordinary / `1` critical slots).

---

## 1. Executive Summary & Decision Status

Both **Blocker B2** (`10`-second slow-SQL windows and acknowledgement classification in `matchmaking-stage6.js`) and all **offline Gate 4 code/harness remediations (`B1a`, `B1b`, `B1c`)** are resolved and verified (`846/846` backend, `90/90` frontend, Vite build PASS; see [STEP1.7B-GATE4-REMEDIATION-REPORT.md](STEP1.7B-GATE4-REMEDIATION-REPORT.md)). What remains open before authorizing live Stage 6 (`MM-PERF-001`) is **Blocker B1** live execution (or explicit operator waiver) of the two Gate 3/Stage 5 sibling suites (`test:foundation:live` and bounded `test:integration`) plus external live prerequisites (**Blocker B3**).

### Key Investigation & Offline Remediation Status
1. **`test:foundation:live` (`2` files sequentially, `1,600` tracked + `88` uncounted SQL cap — `B1a` Code Remediated Offline):**
   - Safe for `chatzy-step17b-test` under existing isolation, manifest-before-write, reconciled `200`-query cleanup reserve, empty-table precheck, and `.stage1_dml` grants, with **no budget collision** against Stage 6 (`<= 800`) when run serially back to `0` rows.
   - **Remediated (`B1a`):** [foundation-live.js](../../backend/tests/helpers/foundation-live.js) now concurrently warms `2` pooled TLS connections (`C1`, `C2`) with `15` allowlisted rolled-back prepared statements per connection (`warmupQueries = 30 <= 36`, excluded from `workloadQueries` while capped inside `maxTotal - maxCleanup`), mitigating Step 1.2 `MM-DB-008` cold `COM_STMT_PREPARE + COM_STMT_EXECUTE` `3,000 ms` timeout risk without relaxing `3s / 5s / 8s` production deadlines.
2. **`test:integration` (`5` files / `13` sequential `liveAuth()` harnesses, `1,680` max w/ `80` reserve — `B1b` & `B1c` Code Remediated Offline):**
   - **Remediated (`B1b`):** Updated [auth-flow.test.js:95-104](../../backend/tests/integration/auth-flow.test.js#L95-L104) and [browser.js:80-85](../../backend/tests/helpers/browser.js#L80-L85) to use current Unit 6.3 selectors (`".matchmaking-account-card h2"`, `": phase 0 · disabled"`, `dataset.screen === "disabled"`, `".matchmaking-account-card .matchmaking-signout-btn"`, `.matchmaking-account-card` reload recognition).
   - **Remediated (`B1c`):** [live-auth.js](../../backend/tests/helpers/live-auth.js) and [integration-sql-meter.js](../../backend/tests/helpers/integration-sql-meter.js) now **mandate** valid `CHATZY_INTEGRATION_CAMPAIGN_ID` (`INTEGRATION_CAMPAIGN_REQUIRED` / `INTEGRATION_CONFIGURATION_INVALID`), enforce fail-closed corrupted ledger rejection (`INTEGRATION_ACCOUNTING_CORRUPTED`), meter both `db.execute` and `db.query`, and record SQL usage even on setup or mid-cleanup failures while preserving the `1,600` tracked ceiling and `80`-query cleanup reserve. *(Note: `liveAuth()` still does not perform an initial 6-table `PRECHECK_SQL` / `databaseFingerprint`, so external `.stage1_ro` checks remain required.)*
3. **Waiver Governance:** [STEP1.7B-LIVE-TIDB-TEST-PLAN.md §4 (L119), §7 (L203-204), §8 (L215-216)](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L119) requires bounded execution of both suites prior to Stage 6 and contains **no blanket automatic waiver clause**. Skipping either still requires an explicit, operator-signed waiver documenting exact unverified live behaviors (`purgeRetention` 30d/90d cleanup queries; live `integration-sql-meter.js` child wrapping and Phase 0 TiDB auth routes).

---

## 2. Suite 1 Analysis — `npm --prefix backend run test:foundation:live`

### 2.1 Test Files, Gating & Database Operations
Defined in [backend/package.json:16](../../backend/package.json#L16) as `node --test --test-concurrency=1 tests/foundation-live/*.test.js` (skipped unless `CHATZY_FOUNDATION_INTEGRATION === '1'`):

1. **[concurrent-reporting.test.js](../../backend/tests/foundation-live/concurrent-reporting.test.js)** (`1` `foundationLive()` harness):
   - Seeds `4` synthetic users + `4` `auth_sessions`, opens `2` warm TLS connections.
   - Executes `createPending` -> `activate` -> `markPublished` -> `settledConcurrent([h.report('spam'), h.report('other')])` -> direct SQL verification on `user_reports` -> outsider `h.report(..., 2)` (`MATCH_NOT_FOUND`) -> `getMatch`.
   - Reconciles/deletes manifested reports, match, sessions, OTPs, and users; runs `inspectDatabase` + `databaseFingerprint`.
2. **[foundation.test.js](../../backend/tests/foundation-live/foundation.test.js)** (`1` `foundationLive()` harness, `7` sequential fail-fast `check()` blocks):
   - `Check 1 (MM-DB-005/010)`: Canonical `createPending`, idempotent retry, `activate`, unverified `markPublished` rejection (`PUBLICATION_PROOF_REQUIRED`), trusted publication, cross-deployment isolation.
   - `Check 2 (MM-DB-008/SAFE-010/011)`: Concurrent duplicate `report` (`settledConcurrent`), single DB row verification, outsider rejection.
   - `Check 3 (MM-SAFE-015/016/021)`: `ADMIN_FORBIDDEN`, `REVIEWING` idempotent replay, competing admin `Promise.allSettled` CAS (`REVIEW_CONFLICT`), `listReports` PII projection check.
   - `Check 4 (MM-DB-009/SAFE-001..003)`: Concurrent duplicate `block` (`settledConcurrent`), timestamp immutability, `reciprocalBlock`, idempotent `terminate`.
   - `Check 5 (MM-RACE-014/015)`: Synthetic `loseCommitReply = true` on `createPending` (`WRITE_OUTCOME_UNKNOWN`), locked `reconcileCreation` -> `PRESENT`, `terminate(..., 'ABORTED')`, report denial.
   - `Check 6 (MM-SAFE-017/018)`: Second report + `RESOLVED` / `account_suspended` atomically disabling user and revoking sessions, post-suspension `UNAUTHORIZED_SESSION`, `reconcileSafety`.
   - `Check 7 (MM-DB-011/012/SAFE-023)`: Virtual clock `+90 * DAY`, `retentionCandidates()` / `purgeRetention()` deleting `2` reports first, then re-scanning ended `matches`, deleting `active` match, and proving reciprocal block non-expiry.

### 2.2 Exact SQL Consumption Breakdown (`test:foundation:live`)
In [foundation-live.js](../../backend/tests/helpers/foundation-live.js):
- **Uncounted pre-run setup per file (`L167-186`, executed on `verified.connection` before `pool` wrapping):**
  - `verifiedConnection()` ([database-preflight.js:35-40](../../backend/src/matchmaking/database-preflight.js#L35-L40)): **`3` SQL** (`SELECT DATABASE()/VERSION()/@@version_comment`, `SHOW VARIABLES LIKE 'tidb_txn_mode'`, `SHOW COLLATION LIKE 'ascii_bin'`).
  - `PRECHECK_SQL` ([latency-diagnostic.js:52](../../backend/tests/helpers/latency-diagnostic.js#L52)): **`1` SQL** (`UNION ALL` of `SELECT EXISTS(SELECT 1 FROM \`<table>\` LIMIT 1)` across all 6 tables, `<= 6` rows read total). Runs *before* fingerprint scans.
  - `inspectDatabase({ requireEmpty: true })` ([database-preflight.js:81-86](../../backend/src/matchmaking/database-preflight.js#L81-L86), [schema.js:26-47](../../backend/src/matchmaking/schema.js#L26-L47)): **`22` SQL** (`1` `SHOW TABLES` + `12` legacy column/index/DDL/exists queries + `9` `verifyTable()` queries across `matches`, `user_blocks`, `user_reports`).
  - `databaseFingerprint()` (`foundation-live.js:134-147`): **`18` SQL** (`6 * 3` `SHOW COLUMNS`, `SHA2(...) LIMIT 10001`, `SHOW CREATE TABLE`).
  - **Uncounted subtotal:** `44` SQL per file (**`88` SQL** across 2 files).
- **Tracked SQL caps & realistic counts per file (`foundation-live.js:188-197` + `B1a` warmup):**
  - **Initial fixture seed & warmup:** **`8` tracked workload SQL** (`4` user `INSERT`s + `4` `auth_sessions` `INSERT`s) plus **`30` tracked `warmupQueries`** across `2` concurrently held TLS connections (`15` rolled-back `BEGIN PESSIMISTIC -> SELECT/FOR UPDATE -> ROLLBACK` statements per connection inside `maxWarmup = 36`), excluded from `workloadQueries` while capped within `maxTotal - maxCleanup` (`600`).
  - `concurrent-reporting.test.js` passing tracked SQL: `30` (`warmupQueries`) + `56` (`workloadQueries`: `8` seed + `10` create + `10` activate + `7` markPublished + `18` settledConcurrent + `3` read/stranger) + `72` (`cleanupQueries`: `32` deletes/counts + `40` verify) = **`158` tracked + `44` uncounted = `202` SQL**.
  - `foundation.test.js` passing tracked SQL: Historical pre-warmup measurement recorded `304` tracked SQL ([phase1-step1.2-validation.md:88](../phase1-step1.2-validation.md#L88)); with `30` `warmupQueries`, passing run uses **`~280–340` tracked + `44` uncounted = `~324–384` SQL**.

| Component (`test:foundation:live`) | Realistic Expected Total | Enforced Ceiling | Notes |
|---|---:|---:|---|
| Uncounted prechecks + baseline fingerprints (`2` files) | `88` | `88` | `44` / file; bounded `PRECHECK_SQL` stops non-empty targets before `LIMIT 10001` scans |
| Tracked Warmup SQL (`2` files, `maxWarmup: 36`/file) | `60` | Included in `600` non-cleanup cap | Excluded from `workloadQueries`; stops inside `warmup + workload <= maxTotal - maxCleanup` (`600`/file) |
| Tracked Workload SQL (`2` files, `maxWorkload: 600`/file) | `~216–266` | **`1,200`** *(incl. warmup)* | Enforced before driver dispatch in `budget()` |
| Tracked Cleanup + Verify SQL (`2` files, `maxCleanup: 200`/file) | `~160–170` | **`400`** | Includes `40` post-cleanup `inspectDatabase` + `databaseFingerprint` SQL/file |
| **Suite Total (`2` files serial)** | **`~525–585`** | **`1,688`** | Hard ceiling remains `1,600` tracked (`2 x 800`) + `88` precheck |

### 2.3 Cleanup & Recovery Protections
- Uses `resolveIsolatedTestDbConfig`, `WeakMap`-backed `assertApprovedDisposableTargetProof`, `assertNoFixtureRecovery`, and per-connection strict TLS checks (`L251-255`).
- Persists `chatzy-foundation-fixtures-<runId>.json` (`flag: 'wx'`, `mode: 0o600`) **before** any DML, recording every write intent in `manifest.operations` prior to dispatch (`L219`).
- **Remediated `F3` reserve (`L313-325`):** `cleanupOwned()` drains workers (`tracker.drain({ closeAdmission: true })`), sets `state.cleanup = true` and `state.cleanupStage = 'reconcile'` *before* calling `reconcileCreation`/`reconcileSafety`, enforces `isAllowedCleanupSql()` allowlists + exact fixture ID ownership (`L51-131`), runs reverse-order `DELETE` and `COUNT(*)` (`remaining === 0`), verifies `after.legacy` and `afterFingerprint` equality, writes diagnostics (`chatzy-foundation-evidence-*.json`), and unlinks `manifestPath` only on pass (`120s` cleanup timeout, `15,000 ms` helper SQL timeout). Any error retains `manifestPath`, blocking all later suites.

### 2.4 Concurrent-Reporting Timeout Risk (`MM-DB-008` — Offline Mitigated)
- In Step 1.2 (`2026-11-26`), `foundation.test.js` concurrent reporting failed when contender B's 2nd `SELECT id,status,college_domain,email_verified,adult_attested FROM users WHERE id=? FOR UPDATE` ([repository.js:73](../../backend/src/matchmaking/repository.js#L73)) hit the whole-call `3,000 ms` `sqlCall()` cap at **`3,008.93 ms`** ([deadline.js:88](../../backend/src/matchmaking/deadline.js#L88)), throwing `DB_OPERATION_TIMEOUT` -> `SERVICE_UNAVAILABLE` and aborting the suite ([phase1-step1.2-validation.md:1400-1435](../phase1-step1.2-validation.md#L1400-L1435)).
- Similarly, Stage 5's first `2026-12-18` run timed out (`> 3,000 ms`) on un-warmed `users FOR UPDATE` query `#14`, because `mysql2` `conn.execute(...)` incurs **two serial WAN RTTs** (`COM_STMT_PREPARE` + `COM_STMT_EXECUTE`) inside one `3,000 ms` timer ([STEP1.7B-STAGE5-FAILURE-DIAGNOSTIC.md:20-22](STEP1.7B-STAGE5-FAILURE-DIAGNOSTIC.md#L20-L22)). Stage 5 passed cleanly once `warmupPreparedStatements()` warmed `conn` (`max = 2,474.73 ms`, `p95 = 335.69 ms`).
- **Remediated Offline (`B1a`):** [foundation-live.js](../../backend/tests/helpers/foundation-live.js) now holds `2` pooled connections simultaneously and executes an allowlisted `15`-statement rolled-back warmup sequence (`BEGIN PESSIMISTIC`, `13` read/`FOR UPDATE` `execute()` templates including `users`, `auth_sessions`, `matches`, `user_blocks`, and `user_reports`, plus `ROLLBACK`) inside `15,000 ms` helper timeouts while keeping `3s / 5s / 8s` production deadlines intact. Remaining residual risk is strictly external TiDB Cloud Starter WAN latency/RU throttling variance during a live run (if ever `> 3,000 ms` on a single query, fail-closed reconciliation still protects database state).

### 2.5 Feasibility on `chatzy-step17b-test`
- **Feasible:** `.stage1_dml` holds `SELECT`/`SHOW VIEW` on `chatzy.*` plus `INSERT/UPDATE/DELETE` on all 6 tables, which covers every DDL-free `foundation-live.js` operation (including `retentionCandidates` and `purgeRetention` `DELETE`s). Production `3s / 5s / 8s` deadlines remain intact.

---

## 3. Suite 2 Analysis — `npm --prefix backend run test:integration`

### 3.1 Test Files, Harnesses & Runtime Architecture
Defined in [backend/package.json:11](../../backend/package.json#L11) as `node --test --test-concurrency=1 tests/integration/*.test.js` (skipped unless `CHATZY_INTEGRATION === '1'`). Executes **5 files containing `13` sequential `liveAuth()` harnesses** (each spawning `src/server.js` preloaded with [integration-sql-meter.js](../../backend/tests/helpers/integration-sql-meter.js), opening 1 direct `mysql2` connection + an `8`-connection child pool with `DEV_PRINT_OTP=true` and `RESEND_API_KEY=''` so zero external emails send):

1. **[auth-flow.test.js](../../backend/tests/integration/auth-flow.test.js)** (`1` `liveAuth()` + `authBrowser()` Vite + Chrome/Edge): HTTP `/health`, `/auth/request-otp`, `/auth/verify-otp`, `/auth/me`, `/auth/logout`, Socket.IO auth/rejections, JWT replay denial, and full browser sign-in/reload/sign-out flow.
2. **[auth-security.test.js](../../backend/tests/integration/auth-security.test.js)** (`8` `group()` -> `8` sequential `liveAuth()`): Email/name/attestation `400` validation (`G1–G2`), OTP expiry/wrong-code/5-attempt lockout (`G3`), 60s resend cooldown/3-per-window quota (`G4`), expired window + XFF IP rate-limit non-bypass (`G5`), disabled/banned/unverified/unattested HTTP & Socket.IO rejection + origin/cookie tamper checks (`G6`), CORS/JSON `400/413` (`G7`), concurrent `Promise.all` OTP request & verification races (`G8`).
3. **[frontend-auth.test.js](../../backend/tests/integration/frontend-auth.test.js)** (`2` `liveAuth()` + `2` `authBrowser()` DevTools CDP Fetch interception): Network/500 failure handling on `/auth/me` & `/auth/request-otp`, loading-state button lock, client digit stripping, wrong/expired OTP alert rendering, and `.back-button` reset.
4. **[production-proxy.test.js](../../backend/tests/integration/production-proxy.test.js)** (`1` `liveAuth({ nodeEnv: 'production' })`): Verifies untrusted `X-Forwarded-For` headers do not bypass `express-rate-limit` when `TRUST_PROXY_HOPS=0` in `production`. Confirmed compatible with [config.js:18-67](../../backend/src/config.js#L18-L67) (`HOST=127.0.0.1`, `DB_SSL=true`, `COOKIE_SAMESITE=lax`, `TRUST_PROXY_HOPS=0` all pass `production` checks).
5. **[session-revocation.test.js](../../backend/tests/integration/session-revocation.test.js)** (`1` `liveAuth()`): Multi-session sign-in without duplicating `users`, concurrent multi-socket tracking, selective `logout` Socket.IO room disconnects, idempotent `revoked_at` preservation, disabled-user / expired-DB-session denial, and unbacked/jti-less JWT denial.

*(Local binary check passed statically: `<chrome-binary-path>`, `<msedge-binary-path>`, and `frontend/node_modules/.bin/vite.cmd` are all present on disk.)*

### 3.2 Exact SQL Consumption Breakdown (`test:integration`)
In [live-auth.js](../../backend/tests/helpers/live-auth.js) and [integration-sql-meter.js](../../backend/tests/helpers/integration-sql-meter.js):
- **SQL per endpoint / fixture call** (note `countSql` counts `beginTransaction`, `commit`, and `rollback` as SQL calls inside `serverQueries`):
  - `server.js` startup (`L54-55`): `2` SQL (`SELECT 1`, `SELECT ... auth_sessions LIMIT 0`).
  - `h.account()` (`L228`): `1` parent SQL; `h.sessionFixture()` (`L238,241`): `2` parent SQL.
  - `/auth/request-otp` passing input validation (`auth-routes.js:54-91`): `4` server SQL. (`400`/`429` malformed or missing-field bodies fail at `L41-45` -> `0` SQL.)
  - `/auth/verify-otp` (`auth-routes.js:125-165`): `3` server SQL (expired/locked rollback), `4` (wrong code increment), `6–7` (valid signup/login commit).
  - `/auth/me` (`session.js:70`) & `/auth/logout` (`session.js:109`): `1` server SQL each when JWT passes `verifiedPayload()`, `0` SQL on invalid/absent JWT.
  - Connected Socket.IO client (`socket.js:33, 57`): `2` server SQL (`io.use` + `io.on('connection')`); middleware rejection on valid-signature disabled/expired-DB token: `1` server SQL.
  - `cleanup()` per owned email (`L276-293`): `3` SQL base + `2 * sessionCount` + `1` final `SELECT` verify per tracked `ownedSessions` entry (`1`–`2` per session).

| File (`test:integration`) | `liveAuth()` Count | Realistic Workload SQL | Realistic Cleanup SQL | Realistic Total SQL | Per-Harness Max Cap (`180+80`) |
|---|---:|---:|---:|---:|---:|
| `auth-flow.test.js` | `1` | `~54` | `~16` | **`~70`** | `260` |
| `auth-security.test.js` (`G1–G8`) | `8` | `~129` | `~68` | **`~197`** | `2,080` (`8 * 260`) |
| `frontend-auth.test.js` (`H1–H2`) | `2` | `~20` | `~7` | **`~27`** | `520` (`2 * 260`) |
| `production-proxy.test.js` | `1` | `2` | `0` | **`2`** | `260` |
| `session-revocation.test.js` | `1` | `~50` | `~14` | **`~64`** | `260` |
| **Campaign Subtotal** | **`13`** | **`~255`** | **`~105`** | **`~360`** | **Uncapped: `3,380` / With Ledger: `1,680`** |

**Mandatory Campaign Budget Enforcement (`B1c` Remediated in [live-auth.js](../../backend/tests/helpers/live-auth.js) & [integration-sql-meter.js](../../backend/tests/helpers/integration-sql-meter.js)):**
- **Fail-closed mandatory campaign ID:** `liveAuth()` now requires valid `CHATZY_INTEGRATION_CAMPAIGN_ID` (`INTEGRATION_CAMPAIGN_REQUIRED` / `INTEGRATION_CONFIGURATION_INVALID`) and `installIntegrationSqlMeter()` requires non-empty `CHATZY_INTEGRATION_LEDGER_PATH`, `METER_PATH`, `PARENT_METER_PATH`, and valid bounds before any DB connect or child `spawn`. The uncapped `3,380` bypass path is eliminated.
- **Ceiling + Cleanup Reserve + Corruption Guards:** Cumulative `1,600`-query tracking and the `80`-query exempted cleanup reserve are enforced across all `13` harnesses (`1,680` max including final cleanup), corrupted/mismatched accounting JSON fails closed (`INTEGRATION_ACCOUNTING_CORRUPTED`), `db.query` is metered alongside `db.execute`, and setup/cleanup failures still persist executed queries into the ledger.

### 3.3 Integration Browser Selectors (`B1b` Remediated Offline)
- [auth-flow.test.js:95-104](../../backend/tests/integration/auth-flow.test.js#L95-L104) and [browser.js:80-85](../../backend/tests/helpers/browser.js#L80-L85) have been updated to match current Unit 6.3 DOM structure in [frontend/src/App.jsx:176-267](../../frontend/src/App.jsx#L176-L267) and [MatchmakingPanel.jsx:210](../../frontend/src/matchmaking/MatchmakingPanel.jsx#L210):
  - Asserts `".matchmaking-account-card h2"` (`"You're connected."`), `".socket-row"` ending with `": phase 0 · disabled"`, `".matchmaking-card"` `dataset.screen === "disabled"`, `".matchmaking-account-card .account"`, and signs out cleanly via `".matchmaking-account-card .matchmaking-signout-btn"`.
  - `openAuthentication()` in `browser.js` now handles fast authenticated reloads where `.matchmaking-account-card` is already mounted. Verified offline by [gate4-remediation.test.js](../../backend/tests/gate4-remediation.test.js) and `U9` in [frontend/tests/matchmaking-ui.test.js](../../frontend/tests/matchmaking-ui.test.js).

### 3.4 Cleanup & Safety Assessment (`test:integration`)
- **Enforced:** `CHATZY_INTEGRATION=1`, `resolveIsolatedTestDbConfig`, `assertApprovedDisposableTargetProof`, `.env` SHA-256 unchanged assertion, manifest `chatzy-auth-fixtures-<runId>.json` written prior to mutations (`L232,240`), reverse-FK exact deletes (`verification_otps` -> `auth_sessions` -> `users`), manifest retained on incomplete cleanup (`L320-322`), child `server.js` runs isolated via `CHATZY_DISABLE_DOTENV=1` and `integration-sql-meter.js` (`poolConnectionLimit: 8`).
- **Missing vs `test:foundation:live` / Stage 6:** `live-auth.js` does **not** run `PRECHECK_SQL` (`6`-table emptiness check) or `beforeFingerprint`/`afterFingerprint` comparison (so empty-DB preservation before and after `test:integration` must be verified externally with `.stage1_ro`), and `cleanup()` retains `chatzy-integration-ledger-<id>.json` in `%TEMP%` until manually deleted after the suite finishes (though `assertNoFixtureRecovery()` only blocks on `chatzy-*fixtures*.json`).
- **Grants & Feasibility:** All Phase 0 and integration SQL touches `users`, `verification_otps`, and `auth_sessions` (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) — already satisfied by `.stage1_dml`.

---

## 4. Cross-Suite Budget, RU & Stage 6 Conflict Evaluation

| Dimension | `test:foundation:live` (`2` files) | `test:integration` (`13` harnesses) | Conflict with Stage 6 (`<= 800`)? |
|---|---|---|---|
| **Statement Budget Isolation** | Independent `foundationLive` budgets (`<= 1,688` total) | Independent `liveAuth` + ledger (`<= 1,680` w/ campaign ID) | **None** — Separate OS processes, separate counters, DB returns to `0` rows before Stage 6 |
| **Pool / Connection Concurrency** | `connectionLimit: 8` (`--test-concurrency=1`) | `1` parent conn + `8` pooled child conns (`--test-concurrency=1`) | **None if run serially** (`--test-concurrency=1` ensures suites never overlap on TiDB) |
| **Recovery Manifest Lockout** | Leaves `chatzy-foundation-fixtures-*.json` on failure | Leaves `chatzy-auth-fixtures-*.json` on failure | **High if aborted mid-run** — Any retained manifest triggers `FIXTURE_RECOVERY_REQUIRED` and blocks Stage 6 until reconciled & cleared |
| **TiDB Starter Free RU Drain** | `~525–585` est (`<= 1,688` cap), incl. `60` warmup + 4 table fingerprints + `purgeRetention` | `~360` est (`<= 1,680` w/ ledger) | **Cumulative quota risk** — Consumes free Starter RUs before Stage 6 (`~629` est, `800` cap); Console RU headroom & `$0` limit must be checked between stages |
| **Diagnostic Sidecar Files (`%TEMP%`)** | Leaves `chatzy-foundation-evidence-*.json` & `-flush.json` | Leaves `chatzy-integration-ledger-<id>.json` | **Low** — Not matched by `/^chatzy-.*fixtures.*\.json$/i`, though operators should archive/clean between runs |

---

## 5. Plan Governance & Waiver Analysis

Does [STEP1.7B-LIVE-TIDB-TEST-PLAN.md](STEP1.7B-LIVE-TIDB-TEST-PLAN.md) allow waiving `test:foundation:live` or `test:integration`?
- **No automatic or implicit waiver is permitted.** Plan §4 (`L119`), §5 (`L139–L140`), §7 (`L203–L204`), and §8 (`L215–L216`) explicitly place both `test:foundation:live` and bounded `test:integration` inside Gate 3 / Stage 5 before Stage 6 Gate 4.
- **Unique Unsubstituted Coverage vs Stage 2–5 PASS Evidence:**
  - What Stage 3–5 **already verified live** on `chatzy-step17b-test`: concurrent duplicate safety reports (`Stage 4`), concurrent block + admin CAS moderation (`Stage 4`), `WRITE_OUTCOME_UNKNOWN` commit-reply loss reconciliation on creation/safety/logout/suspension (`Stage 5`), and `/verify-otp` vs suspension (`Stage 5`).
  - What remains **uniquely untested live** on `chatzy-step17b-test`:
    1. From `test:foundation:live`: **`retentionCandidates()` & `purgeRetention()`** (`30d` match / `90d` report SQL scans and deletes at `repository.js:393-440`), plus un-warmed cold-prepare `foundation-live` timing.
    2. From `test:integration`: **Real live execution of [integration-sql-meter.js](../../backend/tests/helpers/integration-sql-meter.js)** inside spawned `src/server.js` ([STEP1.7B-STAGE5-FAILURE-RECOVERY-REPORT.md:77](STEP1.7B-STAGE5-FAILURE-RECOVERY-REPORT.md#L77)), `NODE_ENV=production` `trust proxy` rate-limit non-bypass (`production-proxy.test.js`), standalone Phase 0 HTTP/OTP/session/CORS checks under `auth-routes.js`, and live headless Chromium OTP/error UI E2E (`frontend-auth.test.js` + repaired `auth-flow.test.js`).
- **When a Waiver Is Legitimate:** Only via an **explicit written operator authorization** accepting the specific live verification gap(s) above (for example, waiving `auth-flow.test.js` or `test:foundation:live` while retaining Stage 3–5 evidence, or fixing `auth-flow.test.js` first). Absent explicit operator waiver, Gate 4 remains blocked (`B1`) until serial execution passes.

---

## 6. Recommended Execution Order & Preconditions (Non-Secret)

### Recommended Plan-Compliant Sequence (Zero Auto-Retries Between Commands)

1. **Step G4-0 — Offline Verification & External Preflight (`B1a`–`B1c` Offline Verified):**
   - Offline code remediations (`B1a` warmup, `B1b` selectors, `B1c` mandatory campaign protection) are completed and verified (`846/846` backend, `90/90` frontend, Vite build PASS).
   - Run Gate 0 isolation check with `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg`, explicit `CHATZY_TEST_DB_TARGET`, and explicit `CHATZY_TEST_DB_TENANT_PREFIX`.
   - Confirm in TiDB Cloud Console: `$0` spending limit active + free RU quota available.
   - Run read-only `.stage1_ro` check confirming all `6` tables empty (`0` rows) and `0` `chatzy-*-fixtures-*.json` manifests in `%TEMP%`.
2. **Step G4-1 — Execute `test:foundation:live` First (Single Run, Strict Serial):**
   - **Why first:** Tests match-safety/retention DDL tables strictly with built-in `PRECHECK_SQL` + `beforeFingerprint`/`afterFingerprint` integrity verification + new 2-connection prepared warmup, isolating any WAN latency outliers back to `0` rows before touching `integration` (`13` harnesses).
   - **Required env:** Same verified isolated Gate 0 session vars + `CHATZY_FOUNDATION_INTEGRATION=1` (`MATCHMAKING_ENABLED=false` preserved).
   - **Command (1x only):** `npm --prefix backend run test:foundation:live` (`--test-concurrency=1` built into script).
   - **Post-run gate:** Confirm exit code `0`, `warmupQueries === 30` per file, `remainingFixtures: 0`, `fingerprintsVerified: true`, `0` recovery manifests in `%TEMP%`, and clean `6`-table empty state via `.stage1_ro`.
3. **Step G4-2 — Execute Bounded `test:integration` Second (Single Run, Mandatory Campaign ID):**
   - **Why second:** Only runs after `G4-1` proves clean empty DB + RU headroom remains; `liveAuth()` now fails closed (`INTEGRATION_CAMPAIGN_REQUIRED`) unless explicit `CHATZY_INTEGRATION_CAMPAIGN_ID` is set.
   - **Required env:** Same verified isolated Gate 0 session vars + `CHATZY_INTEGRATION=1` + explicit **`CHATZY_INTEGRATION_CAMPAIGN_ID="gate4-step17b-<date>"`**. Clear temporary env immediately afterward.
   - **Command (1x only):** `npm --prefix backend run test:integration`
   - **Post-run gate:** Confirm `integrationCleanup` receipts (`remainingRecords: 0`, `originalEnvironmentFilePreserved: true`, `totalQueries <= 1600`), run `.stage1_ro` empty-6-table verification (compensating for `live-auth.js`'s lack of `databaseFingerprint`), verify `0` `chatzy-*-fixtures-*.json` manifests, and remove/archive `%TEMP%\chatzy-integration-ledger-*.json`.
4. **Step G4-3 — Pre-Stage-6 Final Gate Check -> Authorize Stage 6:**
   - Re-verify `$0` limit + remaining RU quota in TiDB Cloud Console after G4-1/G4-2 RUs, re-run Gate 0, confirm `6` empty tables and `0` manifests, then separately authorize **one** execution of `npm --prefix backend run test:matchmaking:live:stage6`.

---

## 7. Final Recommendation & Remaining Blockers

- **Recommendation:** Offline remediation for **`B1a`**, **`B1b`**, and **`B1c`** is complete. Proceed by either:
  1. **(Recommended — Fully Plan-Compliant):** Complete Gate 0 / Console `$0` + RU verification -> execute single authorized `test:foundation:live` -> verify clean DB/RU -> execute single authorized `test:integration` (with mandatory `CHATZY_INTEGRATION_CAMPAIGN_ID`) -> verify `.stage1_ro` empty 6-table state, `0` manifests, and remaining RU quota -> authorize Stage 6 (`test:matchmaking:live:stage6`); **or**
  2. **(If Operator Accepts Documented Residual Risk):** Issue an explicit operator-signed Gate 4 waiver specifying which live executions (`test:foundation:live` / `test:integration`) are waived on the basis of Stage 3–5 live passes + offline verification, confirm Console RU quota + Gate 0 + `0` rows + `0` manifests, and authorize Stage 6 directly.

### Remaining Items Before Stage 6 (`STAGE_6_READY_FOR_AUTHORIZATION`)
- **Offline Code/Test Remediation Status (`B1a` / `B1b` / `B1c`):** **COMPLETE & VERIFIED OFFLINE** ([STEP1.7B-GATE4-REMEDIATION-REPORT.md](STEP1.7B-GATE4-REMEDIATION-REPORT.md)).
- **Remaining Live Execution / Governance Gate (`B1`):** Authorized live execution (or explicit operator-signed waiver) of `test:foundation:live` and bounded `test:integration` (mandatory `CHATZY_INTEGRATION_CAMPAIGN_ID` + external `.stage1_ro` 6-table post-check).
- **Remaining External Live Preconditions (`B3`):** Operator verification of TiDB Cloud Console `$0` spending limit & free RU headroom, Gate 0 credential/target check (`step17b-dml.cfg`), `6` empty tables, and `0` `%TEMP%` fixture recovery manifests immediately prior to any authorized live run.
