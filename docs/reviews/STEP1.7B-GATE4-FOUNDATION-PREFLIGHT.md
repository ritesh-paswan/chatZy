# chatZy — Step 1.7B Gate 4: `test:foundation:live` Read-Only Preflight Report

- **Date:** 2026-12-20
- **Branch:** `feature/phase1-step1.6`
- **Intended Target:** Disposable TiDB Cloud Starter instance `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`)
- **Preflight Mode:** **Strictly offline read-only inspection** (`0` TiDB connections, `0` live SQL/tests executed, `0` modifications to code, configuration, `.env`, grants, schemas, production deadlines `3s / 5s / 8s`, or `DatabaseAdmission`).

---

## Final Preflight Status

**`FOUNDATION_PREFLIGHT_NOT_READY`**

All local code, budget, warmup allowlist, TLS, manifest-hygiene, and Gate 0 file-isolation checks pass offline (`0` secrets displayed). Live authorization remains **not ready** solely due to unverified external live prerequisites that require separate read-only TiDB approval and operator TiDB Cloud Console confirmation.

---

## 1. Nine-Point Preflight Verification Matrix

| # | Preflight Requirement | Outcome | Verified Evidence (Zero Secrets Exposed) |
|---|---|---|---|
| **1** | **Gate 0 points exclusively to disposable `chatzy-step17b-test`** | **PASS Locally / External Confirmation Required** | Offline `resolveIsolatedTestDbConfig()` + `assertApprovedDisposableTargetProof()` ([test-db-env.js:262-507](../../backend/src/test-db-env.js#L262-L507)) against `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg` and protected `backend/.env` returned `gate0OfflineCheck: "PASS"`: `expectedGatewayMatched: true` (`[REDACTED_GATEWAY_HOST]`), `port: 4000`, `database: "chatzy"`, `sharedGatewayMatched: true`, `tenantPrefixConfirmed: true` (distinct prefix from `backend/.env`), `protectedHostsChecked: 1`, `protectedUsersChecked: 1`. Because [test-db-env.js:395](../../backend/src/test-db-env.js#L395) sets `ownershipVerifiedExternally: false`, independent operator confirmation of the `chatzy-step17b-test` tenant prefix against TiDB Cloud Console remains required. |
| **2** | **Correct `.stage1_dml` credentials file is configured** | **PASS Locally / Live Grants Unchecked Offline** | `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg` exists (`dmlCfgExists: true`) alongside `step17b-ro.cfg` (`roCfgExists: true`); `backend/.env` is untouched (`backendEnvExists: true`); `TEST_DB_CREDENTIALS_PLACEHOLDER` did not trigger; parsed role suffix is **`stage1_dml`**; `MATCHMAKING_ENABLED=false` safety checks passed. Fresh live `SHOW GRANTS` verification requires separate read-only TiDB connection approval (last verified on `2026-12-19` during `STAGE_5_PASS`). |
| **3** | **TLS verification is mandatory** | **PASS** | [test-db-env.js:315-317,379](../../backend/src/test-db-env.js#L315-L379) requires `CHATZY_TEST_DB_SSL=true` and freezes `ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }` (`sslStrict: true`). [foundation-live.js:225,330-334](../../backend/tests/helpers/foundation-live.js#L225-L334) enforces `verifiedConnection()` upfront and verifies `conn.connection.stream.encrypted === true && conn.connection.stream.authorized === true` in `tlsPool.getConnection()` for warmup, workload, reconciliation, deletion, and verify. |
| **4** | **All six application tables are empty** | **NOT VERIFIED LIVE** *(Code Guard Verified)* | No live TiDB connection was authorized during this preflight, so current row counts on `chatzy-step17b-test` (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`) were **not** freshly queried. Last recorded post-Stage-5 `.stage1_ro` check (`2026-12-19T03:57:44Z`, [STEP1.7B-STAGE5-EXECUTION-REPORT.md:57-60](STEP1.7B-STAGE5-EXECUTION-REPORT.md#L57-L60)) reported `0` rows across all 6 tables. In-harness fail-closed `PRECHECK_SQL` + `inspectDatabase({ requireEmpty: true })` ([foundation-live.js:228-235](../../backend/tests/helpers/foundation-live.js#L228-L235)) blocks populated targets before `databaseFingerprint()`, but a fresh live `.stage1_ro` empty-table check is still missing. |
| **5** | **No unresolved recovery manifests exist** | **PASS** | `assertNoFixtureRecovery(os.tmpdir())` passed (`tempDirRecoveryClean: true`, **`tempManifestMatches: 0`** `chatzy-*fixtures*.json` files in `%TEMP%`). Historical diagnostic/evidence artifacts in `%TEMP%` do not match `/^chatzy-.*fixtures.*\.json$/i`. |
| **6** | **Foundation warmup SQL stays within its strict allowlist** | **PASS** | [foundation-live.js:51-107](../../backend/tests/helpers/foundation-live.js#L51-L107) defines `WARMUP_ALLOWED_SQL` (`16` exact non-mutating templates: `BEGIN PESSIMISTIC`, `ROLLBACK`, `SELECT 1 AS ok`, and `13` parameterized read/`FOR UPDATE` queries scoped to owned `users`, `sessions`, `probeIds`, and active `deploymentId`). Rejects DML (`INSERT`/`UPDATE` other than `FOR UPDATE`/`DELETE`), DDL, `COMMIT`, comments (`--`, `/*`, `#`), stacked `;`, and unowned identifiers, enforced both upfront (`L483-487`) and per query inside `budget()` (`L289-292`). Verified offline (`6/6` in [gate4-remediation.test.js](../../backend/tests/gate4-remediation.test.js)). |
| **7** | **Foundation workload and cleanup budgets are correct** | **PASS** | Per-file limits ([foundation-live.js:246-261](../../backend/tests/helpers/foundation-live.js#L246-L261)): `maxWorkload = 600`, `maxCleanup = 200`, `maxWarmup = 36` (`30` used across 2 connections), `maxTotal = 800` (`1,600` tracked across both sequential files in [foundation.test.js](../../backend/tests/foundation-live/foundation.test.js) + [concurrent-reporting.test.js](../../backend/tests/foundation-live/concurrent-reporting.test.js) + `88` uncounted initial precheck/fingerprint SQL = `1,688` ceiling vs `~525–585` expected), `maxCleanupMs = 120,000 ms`, `workloadDeadline = 600,000 ms`. Pre-cleanup accounting (`L294, L301`) bounds `warmupQueries + workloadQueries < maxTotal - maxCleanup` (`600`), protecting the full `200`-query `reconcile -> delete -> verify` cleanup reserve (`L392-455`) and retaining `manifestPath` on failure. |
| **8** | **Concurrent-reporting timeout remediation is covered** | **PASS** | Both [concurrent-reporting.test.js:12](../../backend/tests/foundation-live/concurrent-reporting.test.js#L12) and [foundation.test.js:27](../../backend/tests/foundation-live/foundation.test.js#L27) contend on two concurrent writers (`settledConcurrent([report, report])`). [foundation-live.js:465-567](../../backend/tests/helpers/foundation-live.js#L465-L567) holds 2 physical pooled connections simultaneously across a barrier (`maxConcurrentConnections >= 2`) and warms binary-protocol `conn.execute()` statements (`users`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`) inside rolled-back transactions before tests execute, eliminating cold 2-RTT `COM_STMT_PREPARE + COM_STMT_EXECUTE` overhead inside `3,000 ms` `sqlCall()` (`deadline.js:88`) while keeping `3s / 5s / 8s` production deadlines and `connectionLimit: 8` / `ObservedAdmission` untouched. *(Note: `INSERT INTO matches`/`user_reports` remain outside warmup to preserve 0 DML during warmup, and external TiDB Starter RU/WAN jitter remains a live runtime factor.)* |
| **9** | **TiDB Cloud Console `$0` limit & free RU quota available** | **NOT VERIFIED** | External TiDB Cloud Console billing/quota status cannot be read offline from repository or local config files. Operator confirmation of `$0` spending limit and sufficient free Starter RU headroom for `test:foundation:live` (`~525–585` expected / `<= 1,688` max SQL) is missing. |

---

## 2. Offline Verification Evidence Collected

- **Sanitized Gate 0 & Recovery Inspection (`0` network calls, `0` credentials displayed):**
  - `dmlCfgExists: true`, `roCfgExists: true`, `backendEnvExists: true`
  - `tempDirRecoveryClean: true`, `tempManifestMatches: 0`
  - `gate0OfflineCheck: "PASS"`, `expectedGatewayMatched: true`, `accountRole: "stage1_dml"`, `port: 4000`, `database: "chatzy"`, `sslStrict: true`, `sharedGatewayMatched: true`, `tenantPrefixConfirmed: true`, `protectedHostsChecked: 1`, `protectedUsersChecked: 1`, `ownershipVerifiedExternally: false`
- **Previously Verified Offline Remediation Baseline ([STEP1.7B-GATE4-REMEDIATION-REPORT.md](STEP1.7B-GATE4-REMEDIATION-REPORT.md)):**
  - `backend/tests/gate4-remediation.test.js`: `6/6 PASS` (`509.48 ms`)
  - `npm --prefix backend test`: `846/846 PASS` (`45,563.60 ms`)
  - `npm --prefix backend run test:foundation:live` (without opt-in): `2 skipped, 0 failed` (`318.25 ms`, `0` DB connections)

---

## 3. Missing External Confirmations Blocking `FOUNDATION_PREFLIGHT_READY`

Before authorizing a single run of `npm --prefix backend run test:foundation:live`, the following external items must be confirmed and supplied:

1. **Operator Cloud Target & Tenant Prefix Confirmation (Requirement #1):** Independently verify in TiDB Cloud Console for `chatzy-step17b-test` (not `chatzy-db`) the exact `CHATZY_TEST_DB_TARGET` and `CHATZY_TEST_DB_TENANT_PREFIX` values used to authorize the live run.
2. **TiDB Cloud Console `$0` Limit & Free RU Headroom (Requirement #9):** Confirm in TiDB Cloud Console that the Starter spending cap remains `$0` USD and sufficient free RU quota is available for `test:foundation:live` (`~525–585` expected SQL, `1,688` max cap) without starving subsequent Gate 4 / Stage 6 checks.
3. **Authorized Read-Only Live Check of Six Empty Tables & `.stage1_ro` / `.stage1_dml` Grants (Requirements #2 & #4):** Separately authorize a bounded read-only `.stage1_ro` verification (or authorize combined Gate 0 + read-only preflight check) confirming that all `6` tables in `chatzy` (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`) currently contain `0` rows and `.stage1_dml` still holds the expected DML-only privileges on `chatzy` without DDL/admin grants.

---

**`FOUNDATION_PREFLIGHT_NOT_READY`**
