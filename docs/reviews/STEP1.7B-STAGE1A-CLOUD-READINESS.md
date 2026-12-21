# chatZy — Phase 1 Step 1.7B: Stage 1A TiDB Cloud Readiness Preparation

- **Date:** 2026-12-10 (Asia/Calcutta)
- **Repository:** `chatZy` (`feature/phase1-step1.6`)
- **Base HEAD Commit:** `8b0010d16340994ba92b8c1d52c958a2f4faf2ef` *(working tree holds audited Step 1.7B safety remediation + M1–M4 fixes cleanly uncommitted)*
- **Normal `MATCHMAKING_ENABLED`:** `false` (verified intact in [config.js:29-31,73](../../backend/src/config.js#L29))
- **Production Deadlines:** `3,000 ms` `sqlCall` / `5,000 ms` reservation / `8,000 ms` `withDeadline` (verified intact in [deadline.js:18-97](../../backend/src/matchmaking/deadline.js#L18-L97))
- **Audit Gate Baseline:** Offline Safety Gate **PASSED** ([STEP1.7B-FINAL-SAFETY-GATE-AUDIT.md](STEP1.7B-FINAL-SAFETY-GATE-AUDIT.md)); M1–M4 minor audit observations resolved locally in this pass
- **Live Operations Executed:** **0** (`0` TiDB connections, `0` SQL/DDL queries, `0` cloud provisioning actions, `0` `.env` modifications)
- **Stage 1A Preparation Verdict:** **`STAGE 1A DOCUMENTATION & CODE READY — LIVE EXECUTION REMAINS GATED / UNAUTHORIZED`** *(awaiting manual external TiDB Cloud Starter provisioning, operator verification of `UNKNOWN` console items, and explicit per-gate authorization)*

---

## 1. Phase 1 Code Hardening: Audit Observations M1–M4 Resolved

The four non-blocking minor observations from [STEP1.7B-FINAL-SAFETY-GATE-AUDIT.md §2](STEP1.7B-FINAL-SAFETY-GATE-AUDIT.md#L27-L42) were resolved offline with unit regression coverage:

| ID | File & Line Evidence | Change Implemented | Offline Regression Verification |
|---|---|---|---|
| **M1** | [test-db-env.js:338,363-419](../../backend/src/test-db-env.js#L338) | Stored `ssl` alongside `{ host, port, user, database }` in `APPROVED_TARGET_PROOFS`. Updated `assertApprovedDisposableTargetProof(targetProof, db)` to verify full target completeness inside `APPROVED_TARGET_PROOFS` AND, whenever non-null `db` is supplied, require an object with exact matching `host`, exact `port` integer, non-empty matching `user`, matching `database='chatzy'`, and valid TLS (`rejectUnauthorized === true`, `verifyIdentity === true`, `minVersion` in `TLSv1.2`/`TLSv1.3`). Omitted or falsy `db` properties now fail closed with `TEST_DB_TARGET_MISMATCH`. | Test `M1` in [step17b-safety-remediation.test.js](../../backend/tests/step17b-safety-remediation.test.js) (11 incomplete/weak `db` variants blocked + `TLSv1.2`/`TLSv1.3` complete match passes) |
| **M2** | [database-latency.js:240-266](../../backend/tests/diagnostics/database-latency.js#L240) | Moved single-argument directory validation (`argv.length === 1`, `fs.realpathSync`, `fs.statSync(realDir).isDirectory()`, `directoryRoot` confinement, `chatzy-latency-diagnosis-` prefix) and `assertNoRecovery(directoryRoot)` **ahead** of `applySanitizedProcessEnv(env, ...)`. Note `resolveIsolatedTestDbConfig`, `assertApprovedDisposableTargetProof`, and `validateRequiredNonDbEnv` remain strictly read-only on `env` prior to sanitization so failing CLI probes (e.g. `TEST_DB_DOTENV_FORBIDDEN`) do not lose error specificity while guaranteeing zero `env` mutation on argument or manifest rejection. | Test `M2` in [latency-diagnostic.test.js](../../backend/tests/latency-diagnostic.test.js) (5 invalid `argv`/manifest cases assert deep-equal unchanged `env`) |
| **M3** | [bootstrap-phase0.js:6,39-58](../../backend/scripts/bootstrap-phase0.js#L6) | Added `assertNoRecovery(manifestDirectory)` (defaulting to `assertNoFixtureRecovery`) right after target proof verification and before `mysqlLib.createConnection(...)`. Existing blank-DB gate (`SHOW TABLES` length `0` -> `BOOTSTRAP_TARGET_NOT_EMPTY`) and post-DDL `inspectLegacyTables(..., { requireEmpty: true })` remain unchanged. | Test `M3 & M4` in [step17b-safety-remediation.test.js](../../backend/tests/step17b-safety-remediation.test.js) (manifest present aborts with `FIXTURE_RECOVERY_REQUIRED` before connect; empty manifest dir + existing table still rejects `BOOTSTRAP_TARGET_NOT_EMPTY`) |
| **M4** | [migrate-sessions.js:33,72](../../backend/scripts/migrate-sessions.js#L33), [database-preflight.js:33-42](../../backend/src/matchmaking/database-preflight.js#L33), [bootstrap-phase0.js:64-66,113](../../backend/scripts/bootstrap-phase0.js#L64) | Made migration and preflight TLS stream inspection strictly null-safe (`const stream = connection?.connection?.stream; if (stream?.encrypted !== true \|\| stream?.authorized !== true)`) and used optional chaining on `connection?.destroy?.()` in `finally` / `catch`, failing closed cleanly with `MIGRATION_TLS_NOT_VERIFIED`, `BOOTSTRAP_TLS_NOT_VERIFIED`, or `TLS_NOT_VERIFIED` instead of `TypeError` (`INTERNAL_ERROR`). | Test `M3 & M4` in [step17b-safety-remediation.test.js](../../backend/tests/step17b-safety-remediation.test.js) (6 missing/null/unencrypted/unauthorized/`'yes'` stream mocks all fail closed with expected TLS codes and destroy connection) |

---

## 2. TiDB Cloud Resource Specification & Cloud Setup Checklist

### 2.1 Target Instance Specification
- **Plan:** Dedicated, newly provisioned, empty **TiDB Cloud Starter** instance (`database` / schema named `chatzy`; `0` real student rows; `tidb_txn_mode=pessimistic`; MySQL 8.0 compatible).
- **Branches prohibited unless verified empty:** Do not point tests at a branch cloned from a populated parent database unless every table in `SHOW TABLES` is independently proven to have `0` rows. Prefer a fresh Starter instance with zero seeded data.
- **Provider tier behavior (documented in official PingCAP TiDB Cloud docs; account-specific state must still be verified live in Stage 1A):**
  - Free Starter quota per eligible free instance: `50 million RUs/month`, `5 GiB` row-based storage, `5 GiB` columnar storage, up to `5` free Starter instances per organization (`400` concurrent connections on `$0` spending-limit instances).
  - Starter instances enforce TLS on client connections and fix `tidb_txn_mode` read-only at `pessimistic`.

### 2.2 Region Selection Considerations (Latency from India)
- **Why latency directly governs pass/fail:** [deadline.js](../../backend/src/matchmaking/deadline.js#L18-L97) enforces a strict `3,000 ms` per-SQL `sqlCall` cap inside a `5,000 ms` reservation / `8,000 ms` `withDeadline` parent across multi-step pessimistic transactions (`BEGIN PESSIMISTIC` -> ordered `FOR UPDATE` row locks -> DML -> `COMMIT`, `~5–8` sequential network round-trips per operation). Remote WAN RTT previously coincided with Step 1.2's concurrent-reporting `DB_OPERATION_TIMEOUT` ([phase1-step1.2-validation.md:3](../phase1-step1.2-validation.md#L3)).
- **Region priority for India test runners:**
  1. **AWS Asia Pacific (Mumbai) (`ap-south-1`):** Closest major cloud region to India. PingCAP documentation lists `ap-south-1` on TiDB Cloud tiers, **but current Starter consumption-tier availability in `ap-south-1` within the operator's TiDB Cloud organization is `UNKNOWN` until checked in the Console "Create Instance -> Region" dropdown**. Select `ap-south-1` if available.
  2. **AWS Asia Pacific (Singapore) (`aws-ap-southeast-1`):** Documented TiDB Cloud Starter region and lowest-latency fallback from India if Mumbai is absent from the Starter dropdown.
  3. **Disallowed for latency-sensitive Stage 1B+ if Asia is available:** US/EU regions (`us-west-2`, `us-east-1`, `eu-central-1`), whose baseline RTT (~180–280 ms per SQL round-trip) risks compounding 8-round-trip transactions near the `3s/5s/8s` budget under lock contention.
- **Expected baseline WAN RTT from India (`ap-south-1` or `ap-southeast-1`):** **`UNKNOWN`** prior to Stage 1B; measuring single-SQL, prepared-statement, and `BEGIN PESSIMISTIC -> FOR UPDATE -> ROLLBACK` round-trip latency is the exact purpose of Stage 1B.

### 2.3 TLS Requirements
- Application code ([test-db-env.js:313](../../backend/src/test-db-env.js#L313), [config.js:89](../../backend/src/config.js#L89), [database-preflight.js:33](../../backend/src/matchmaking/database-preflight.js#L33)) hard-requires:
  - `minVersion: 'TLSv1.2'` (prefers `TLSv1.3` when negotiated)
  - `rejectUnauthorized: true`
  - `verifyIdentity: true`
  - Active encrypted & authorized socket (`stream?.encrypted === true && stream?.authorized === true`)
- Never set `DB_SSL=false`, `CHATZY_TEST_DB_SSL=false`, or `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- **Unverified detail (`UNKNOWN`):** Whether the Windows test host's default Node/OS CA store verifies the newly created Starter instance's certificate chain without a custom CA certificate (`ca` option) — note current harnesses do not pass a custom `ssl.ca` path (`ssl = { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }`). Verify handshake directly during authorized Stage 1B; do not weaken TLS checks if handshake fails.

### 2.4 Minimum Privilege Matrix & Credential Separation

Three distinct SQL accounts must be provisioned on the disposable Starter instance — **never** reusing `backend/.env`'s `DB_USER` or `DB_PASSWORD`, and **never** running routine workload tests under the `root` / admin account:

| Credential Role | Intended Stages | Exact Minimum SQL Privileges Required | Explicitly Forbidden Grants |
|---|---|---|---|
| **1. `diag_ro_lock` (Read + Pessimistic Lock-Probe)** | **Stage 1B** (`database-latency.js`) | `SELECT`, `SHOW VIEW` on `chatzy.*`; read access on `INFORMATION_SCHEMA`; transactional `BEGIN PESSIMISTIC` + `SELECT ... FOR UPDATE` + `ROLLBACK` (`REQUIRE SSL` recommended). | `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `COMMIT` on app data, `FILE`, `SUPER`, `GRANT OPTION`, `*.*`. |
| **2. `ddl_bootstrap` (Temporary Schema Provisioning)** | **Bootstrap `db:bootstrap:phase0`**, **Stage 1D** (`db:migrate:sessions`, `db:migrate:safety`) | `SELECT`, `CREATE`, `INDEX`, `SHOW VIEW` on `chatzy.*` + read `INFORMATION_SCHEMA` (`TABLES`, `COLUMNS`, `STATISTICS`, `TABLE_CONSTRAINTS`, `SHOW CREATE TABLE`, `SHOW VARIABLES LIKE`, `SHOW COLLATION LIKE`) (`REQUIRE SSL` recommended). | `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `TRUNCATE`, `REFERENCES`, `SUPER`, `GRANT OPTION`, `*.*`. **Delete or revoke DDL grants immediately after Stage 1D finishes.** |
| **3. `runtime_dml` (Write-Test & Foundation/Integration Role)** | **Stage 1C** (`db:preflight:safety`), future **Stages 2–6**, `test:foundation:live`, `test:integration` | `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `SHOW VIEW` strictly on `chatzy.users`, `chatzy.verification_otps`, `chatzy.auth_sessions`, `chatzy.matches`, `chatzy.user_blocks`, `chatzy.user_reports` + read `INFORMATION_SCHEMA` (`COLUMNS`, `TABLE_CONSTRAINTS`) (`REQUIRE SSL` recommended). | `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `INDEX`, `REFERENCES`, `FILE`, `SUPER`, `GRANT OPTION`, cross-schema grants (`*.*`). |

- **Provider-specific `UNKNOWN` items to check in TiDB Cloud Console during provisioning:**
  1. Exact tenant username prefix requirement on the disposable Starter cluster (`<cluster-prefix>.<username>` vs bare username).
  2. Whether custom non-root SQL users on TiDB Cloud Starter can read `INFORMATION_SCHEMA.SLOW_QUERY` columns without elevated `PROCESS` privilege *(note: [database-latency.js:154-160](../../backend/tests/diagnostics/database-latency.js#L154-L160) already handles missing `SLOW_QUERY` metrics cleanly via `slowQueryMetricsAvailable: false` without requiring elevated privileges)*.
  3. Whether `CREATE USER ... REQUIRE SSL` and custom SQL `GRANT` statements execute cleanly under the Starter console SQL Editor admin role or must be created via TiDB Cloud Console UI -> Security -> SQL Users.

### 2.5 Secure Credential Storage
- **Forbidden locations:** Never write test credentials into `backend/.env`, `backend/.env.*`, any dot-prefixed `.env*` file, any file under `<repo-root>\`, Git history, command-line logs archived to `docs/`, or evidence JSONs. ([test-db-env.js:172](../../backend/src/test-db-env.js#L172) enforces `TEST_DB_DOTENV_FORBIDDEN` on any dot-prefixed or in-repo path.)
- **Approved storage:** Keep isolated credentials outside the repository in a single-user-ACL-restricted directory (for example `%LOCALAPPDATA%\chatzy-stage1-isolated\disposable-stage1b.env` created only when a stage is authorized, or PowerShell session variables `$env:CHATZY_TEST_DB_*` cleared immediately after use), referencing only ONE role per stage (`diag_ro_lock` for 1B, `ddl_bootstrap` for 1D, `runtime_dml` for 1C).
- Never print `DB_PASSWORD`, `CHATZY_TEST_DB_PASSWORD`, `JWT_SECRET`, or `OTP_HMAC_KEY` in console output, bug reports, or screenshots.

### 2.6 Resource, RU Monitoring & Spending-Limit Safeguards
- **Monitoring requirements (Console + Local):**
  - Check **Organization Quota & Free Starter Count**, **Remaining Monthly Request Units (`RUs`)**, **Storage (`GiB`)**, **Active Connections**, and **Slow Queries / Request Unit charts** in TiDB Cloud Console before AND after each authorized run.
  - Inspect local run receipts: `<dir>\evidence.json` + `<dir>\settlement.json` (Stage 1B) and `%TEMP%\chatzy-foundation-evidence-*.json` (future foundation tests).
- **Cost & Spending Safeguards:**
  - **Recommended hard cap setting:** Configure **Spending Limit = `$0` USD (no credit card / no paid overage)** on the disposable Starter instance so exceeding free monthly quota denies new connections rather than billing unexpected charges.
  - **If Spending Limit `> $0` USD:** Official PingCAP documentation states TiDB Cloud creates an automatic Starter Spending Limit budget with email alerts at `75%`, `90%`, and `100%` of the limit and rejects new connections at `100%`.
  - **Explicit `UNKNOWN` provider / account facts (MUST verify in TiDB Cloud Console before Stage 1B):**
    1. Current count of Starter instances already present in the operator's TiDB Cloud organization (free quota covers only the first `5` Starter instances / `250M` RUs org-wide).
    2. Whether a payment method / credit card is already attached to the organization and whether organization-wide default Starter spending limit is `$0` or `> $0`.
    3. Exact delay between hitting `$0`/monthly quota or `100%` spending limit and in-flight query termination (new connections are denied; existing connections may throttle rather than drop immediately).
    4. Exact RU cost multiplier on TiDB Cloud Starter for `INFORMATION_SCHEMA` queries, `DATA_SQL` scans, `CREATE TABLE` DDL, and pessimistic `FOR UPDATE` contention probes (**statement counts never cap RUs or billing**).
    5. Exact alert delivery recipients verified in Organization Billing / Alert settings.

### 2.7 Cloud Setup Pre-Provisioning Checklist (Operator Only — Do Not Execute Now)
- [ ] Log into TiDB Cloud Console and verify organization billing mode (`Spending Limit = $0 USD` unless paid budget explicitly approved) and unused free Starter instance slot (`< 5` Starter instances).
- [ ] Verify whether AWS Mumbai (`ap-south-1`) is selectable for **TiDB Cloud Starter**; otherwise select AWS Singapore (`aws-ap-southeast-1`) and record chosen region.
- [ ] Provision a dedicated, empty disposable **TiDB Cloud Starter** instance named unambiguously for Stage 1 testing (not dev/prod).
- [ ] Confirm schema `chatzy` exists (or create empty `chatzy` database) with `0` tables / `0` rows.
- [ ] Configure Spending Limit (`$0` USD recommended), verify org/billing email alerts, and confirm RU / Storage / Connection metric visibility.
- [ ] Create separated least-privilege accounts (`diag_ro_lock`, `ddl_bootstrap`, `runtime_dml` with tenant prefix if enforced, `REQUIRE SSL`) with unique strong passwords never matching `backend/.env`.
- [ ] Save stage-specific isolated config strictly outside the repository (no dot-prefix `.env` filename), keeping separate role files so `1B` never holds DDL/DML credentials.

---

## 3. Target Isolation Verification Checklist (Zero Secret Exposure)

Complete every check independently before any Stage 1B, 1C, or 1D authorization is requested. **Do not read `backend/.env` secret values into logs, terminals, or reports, and never query the existing `backend/.env` host during these checks.**

- [ ] **Instance identity & ownership (`ownershipVerifiedExternally`):** Confirm the disposable TiDB Cloud Organization ID, Project ID, Instance ID, Instance Name, Cloud Provider, and Region in the TiDB Cloud Console belong solely to the authorized disposable test cluster (code `targetProof` only checks process-local config isolation: `authorizationScope: 'process_local_isolation_only'`).
- [ ] **Dedicated disposable status:** Confirm the instance was created strictly as a blank test cluster (or if branched, confirmed `0` inherited tables/rows in every schema) and is unrelated to any existing dev/staging/prod environment.
- [ ] **No real student data:** Verify in TiDB Cloud Console Table/SQL Overview (before running scripts) that `chatzy` contains `0` tables (`SHOW TABLES` = empty pre-bootstrap) or `0` rows across all tables (`EXISTS(SELECT 1 FROM ... LIMIT 1) = 0`), confirming zero real student emails, OTPs, or sessions exist.
- [ ] **Approved database name (`chatzy`):** Confirm both `CHATZY_TEST_DB_NAME=chatzy` and `SELECT DATABASE() = 'chatzy'` target `chatzy` only (knowing `DB_NAME=chatzy` alone never proves cluster isolation).
- [ ] **Correct host & region:** Verify `CHATZY_TEST_DB_TARGET` equals the disposable Starter instance's Console host endpoint (`gateway*.region.prod.aws.tidbcloud.com`), in the intended Asia region (`ap-south-1` or `aws-ap-southeast-1`), and passes `resolveIsolatedTestDbConfig()` (`TEST_DB_PROTECTED_TARGET` ensures it does not match any `.env*` host without printing hosts).
- [ ] **No protected development or production credentials:** Confirm `resolveIsolatedTestDbConfig()` checks all repository `.env*` files in-memory and verifies distinct username AND distinct password (`TEST_DB_PROTECTED_CREDENTIALS` blocks protected `DB_USER` and any-length `DB_PASSWORD`). Confirm `DOTENV_CONFIG_PATH`, ambient `DB_*`, `CHATZY_DISPOSABLE_TEST_DB`, and `NODE_OPTIONS` `dotenv` preloads are absent/clean.
- [ ] **Least-privilege roles active:** Confirm the Stage 1B credential fails if tested against `DDL`/`DML` privilege lists in Console/Grants (`SHOW GRANTS` on disposable target), and the Stage 1C credential lacks `CREATE`/`DROP`/`ALTER`; confirm `ddl_bootstrap` will only be attached for Bootstrap/`1D` and removed afterward.
- [ ] **Recovery manifest state (`0` active manifests):** Confirm `%TEMP%` (resolved `os.tmpdir()`) contains **`0` files** matching `^chatzy-.*fixtures.*\.json$` AND target diagnostic directories `chatzy-latency-diagnosis-*` do not reuse prior attempted paths (`attempt.json` / `pre-lock-manifest.json`).

---

## 4. Stage 1 Execution Gates, Exact Commands & Safety Effects

**Strict Gate Rule:** Authorization is **non-transitive**. Approving Stage 1A **does not** authorize Stage 1B; approving Stage 1B **does not** authorize Stage 1C or Stage 1D. Each stage requires explicit written approval *after* reviewing the preceding stage's output, RU headroom, and clean manifest state (`0` `%TEMP%` manifests).

### Gate Sequence Notice (`Bootstrap -> 1D Sessions/Safety DDL -> 1B Diagnostic -> 1C Write Preflight`)
- **Stage 1A (Target & Cost Verification)** executes **0 DB connections / 0 SQL** via Cloud Console + local offline environment checks before anything connects.
- If the disposable Starter cluster is blank (`SHOW TABLES` = empty):
  1. **Bootstrap (`db:bootstrap:phase0`)** creates `users` & `verification_otps` (`0` DML).
  2. **Stage 1D DDL (`db:migrate:sessions`, then `db:migrate:safety -- --ddl-only`)** creates `auth_sessions`, `matches`, `user_blocks`, and `user_reports` (`0` DML). *(Revoke/rotate temporary DDL role immediately after Stage 1D passes!)*
  3. **Stage 1B (`database-latency.js`)** runs **non-mutating** schema/empty/EXPLAIN/2x rolled-back `FOR UPDATE` probes using read+lock-probe credentials (`noDML: true`) — verifying RTT vs `3s / 5s / 8s` deadlines BEFORE any write test runs! Note `database-latency.js` (`schemaFingerprint`) **requires all 6 tables to already exist**, which is why Bootstrap + 1D DDL precede 1B on a blank cluster.
  4. **Stage 1C (`db:preflight:safety`)** runs the **write-capable DML + locking probe** (`verifyLocking`: 2 synthetic users/sessions `INSERT -> FOR UPDATE -> UPDATE -> DELETE -> COMMIT`, `0` DDL) only after 1B confirms healthy RTT/TLS/plans.

### Stage-by-Stage Gate Specifications & Prepared Commands *(DO NOT EXECUTE NOW)*

| Gate | Explicit Authorization Scope | Exact Prepared Command *(PowerShell — Repo Root)* | Prerequisites & Isolated Env | Exact Database & Local Effects | Stop / Abort Criteria |
|---|---|---|---|---|---|
| **Stage 1A** | **Target, Isolation & Cloud Cost Gate** | Console UI audit + offline precheck only:<br>`Get-ChildItem $env:TEMP -Filter "chatzy-*fixtures*.json"` | Cloud console access only; zero DB credentials loaded; `backend/.env` untouched | **0 DB connections, 0 SQL, 0 DDL, 0 DML**. Verifies `0` local manifests, cluster ID, region, `$0` spending cap, RU headroom, and least-privilege roles. | Stop if spending limit unverified, instance non-empty, region unsuitable without sign-off, or manifests > `0`. |
| **Gate B1 / Step 1D-0** | **Phase 0 Empty-DB Bootstrap Gate *(Blank DB Only)*** | `$env:CHATZY_BOOTSTRAP_EMPTY_DB="1"; $env:CHATZY_DISPOSABLE_TEST_DB="1"; $env:CHATZY_TEST_DB_TARGET="<host>"; $env:CHATZY_TEST_ENV_FILE="<external-ddl-file>"; npm --prefix backend run db:bootstrap:phase0` | Temporary `ddl_bootstrap` role; blank `chatzy` (`SHOW TABLES` = `0`); `0` temp manifests | **DDL-only (`0` DML)**: checks empty DB, executes `CREATE TABLE IF NOT EXISTS` for `users` & `verification_otps` (`45s` DDL timeout), validates schema + empty rows (`14` SQL total). Logs `appliedBeforeFailure` on partial failure; zero auto-drop. | Abort immediately if `SHOW TABLES` > `0` (`BOOTSTRAP_TARGET_NOT_EMPTY`) or any partial failure (requires manual `SHOW TABLES`/`SHOW CREATE TABLE` inspection). |
| **Stage 1D-1** | **Session Table DDL Gate** | `$env:CHATZY_DISPOSABLE_TEST_DB="1"; $env:CHATZY_TEST_DB_TARGET="<host>"; $env:CHATZY_TEST_ENV_FILE="<external-ddl-file>"; npm --prefix backend run db:migrate:sessions` | Temporary `ddl_bootstrap` role; verified empty `users` & `verification_otps`; `0` temp manifests | **DDL-only (`0` DML)**: verifies `users` + `verification_otps` full column/PK/index fidelity, applies `001_auth_sessions.sql` (`45s` timeout), checks indexes/columns/unchanged legacy hashes (`24` SQL total). | Abort on `LEGACY_SCHEMA_CONFLICT` / `SESSION_SCHEMA_*` or mid-DDL error; never blind-retry without inspection. |
| **Stage 1D-2** | **Matchmaking & Safety DDL Gate** | `$env:CHATZY_DISPOSABLE_TEST_DB="1"; $env:CHATZY_TEST_DB_TARGET="<host>"; $env:CHATZY_TEST_ENV_FILE="<external-ddl-file>"; npm --prefix backend run db:migrate:safety -- --ddl-only` | Temporary `ddl_bootstrap` role; verified empty `users`/`verification_otps`/`auth_sessions`; `0` temp manifests | **DDL-only (`0` DML, `0` `verifyLocking`)**: checks `TiDB`, `pessimistic` mode, `ascii_bin`, bounded `verifyEmptyTables`, pre/post `inspectDatabase`, creates `matches`, `user_blocks`, `user_reports` (`45s` DDL timeout), runs `verifyTable` (`53` SQL fresh / `62` idempotent). **Revoke DDL role after pass.** | Abort on any conflict/partial DDL (`ddlIsNotTransactionallyReversible: true`); inspect target before next step. |
| **Stage 1B** | **Non-Mutating Latency & Lock-Probe Gate** | `$diagDir = Join-Path $env:TEMP ("chatzy-latency-diagnosis-" + [guid]::NewGuid()); New-Item -ItemType Directory -Path $diagDir \| Out-Null`<br>`$env:CHATZY_LATENCY_DIAGNOSTIC="1"; $env:CHATZY_DISPOSABLE_TEST_DB="1"; $env:CHATZY_TEST_DB_TARGET="<host>"; $env:CHATZY_TEST_ENV_FILE="<external-diag-file>";` *(+ ephemeral test non-DB vars `JWT_SECRET`, `OTP_HMAC_KEY`, `WEB_ORIGINS`, `ALLOWED_COLLEGE_DOMAINS`)* `; node backend/tests/diagnostics/database-latency.js $diagDir` | `diag_ro_lock` role; all 6 tables empty; no concurrent writers; non-DB env valid; `$diagDir` newly created | **Read + metadata + 2 rolled-back `FOR UPDATE` lock probes (`noDML: true`)**: writes `$diagDir\attempt.json` + `%TEMP%\chatzy-latency-fixtures-*.json`, verifies empty precheck before `DATA_SQL` (`LIMIT 10001`), runs `6` `EXPLAIN` plans + `2` rolled-back probes, verifies fingerprints, clears manifest on `PASS` or archives `pre-lock-manifest.json` on safe pre-lock abort (**`23–24` SQL**, hard cap `30`). Writes `$diagDir\evidence.json` & `settlement.json`. | Abort if DB non-empty (`DIAG_DATABASE_NOT_EMPTY`), broad `EXPLAIN` (`DIAG_BLOCK_PLAN_NOT_BOUNDED`), unconfirmed rollback, TLS failure, or RU/timeout anomaly (retain `%TEMP%` manifest if uncertain). |
| **Stage 1C** | **Write-Capable Synthetic Locking Preflight Gate** | `$env:CHATZY_DISPOSABLE_TEST_DB="1"; $env:CHATZY_TEST_DB_TARGET="<host>"; $env:CHATZY_TEST_ENV_FILE="<external-dml-file>"; npm --prefix backend run db:preflight:safety` | **Separate write authorization AFTER 1B RTT review**; `runtime_dml` role; all 6 tables empty; `0` manifests | **Write-capable DML (`0` DDL)**: checks engine/TLS/empty tables/schema, creates `%TEMP%\chatzy-foundation-fixtures-*.json`, opens `2` connections in `verifyLocking()`, `INSERT`s `2` synthetic users/sessions, tests `200 ms` `FOR UPDATE` exclusion + current-read after `UPDATE`, `DELETE`s exact owned IDs, verifies zero remaining, unlinks manifest (**`51` pre-`002` / `60` post-`002` SQL**, `15s` SQL timeout). | If probe/cleanup fails (`PREFLIGHT_PROBE_OR_CLEANUP_FAILED`), preserve manifest for exact-ID manual reconciliation; halt all further live gates. |

---

## 5. Reconciled Execution Budgets, Unmetered Commands & Cost/Billing Distinctions

### 5.1 Four Independent Metrics (Never Conflate)
1. **Application SQL Statement Count:** Number of `query()`/`execute()` driver calls dispatched by client scripts. Enforced selectively inside `database-latency.js` and `foundation-live.js` to stop runaway test loops.
2. **TiDB Request Units (`RUs`):** Server-side resource consumption weighted by rows scanned (`DATA_SQL` scans `<= 10,001` rows/table twice; metadata `INFORMATION_SCHEMA` scans schema dictionaries), lock waits, transaction writes, and payload bytes. **`1` SQL statement != `1` RU.**
3. **Query Latency (`ms`):** Measured per-statement RTT + queue/parse/compile/execution/lock-wait (`<= 3,000 ms` `sqlCall`, `<= 8,000 ms` parent in runtime vs `15s/45s` script timeouts).
4. **Actual Monetary Billing (`$ USD`):** Governed exclusively by TiDB Cloud Organization quota (`50M` free RUs/instance when `$0` cap holds) and Spending Limit settings — **never capped by SQL statement counts**.

### 5.2 Reconciled Budget Table (Verified Against Current Source Files)

| Stage / Suite / Command | Metering Enforcement Status | Unmetered Setup / Fixed Ops | Workload Cap / Count | Cleanup Reserve / Post-Check | Reconciled Total SQL per Run | Concurrency & Connection Limits | Script / SQL Timeouts vs Runtime `3s / 5s / 8s` |
|---|---|---|---|---|---|---|---|
| **Bootstrap (`db:bootstrap:phase0`)** | **Unmetered fixed script** (`0` loops) | Fixed 14-stmt sequence | `2` DDL + `4` metadata checks | `8` post-DDL `inspectLegacy` + `SELECT 1` | **`14` exact** (`2` DDL, `12` read, `0` DML) | `1` direct connection | `30s` connect / `45s` DDL |
| **Stage 1D-1 (`db:migrate:sessions`)** | **Unmetered fixed script** (`0` loops) | Fixed 24-stmt sequence | `1` DDL + `10` pre-checks | `13` post-DDL checks + `SELECT 1` | **`24` exact** (`1` DDL, `23` read, `0` DML) | `1` direct connection | `30s` connect / `45s` DDL |
| **Stage 1D-2 (`db:migrate:safety -- --ddl-only`)** | **Unmetered fixed script** (`0` loops) | Fixed 53–62 stmt sequence | `3` DDL + `18` (`27` re-run) pre-checks | `9` `verifyTable` + `22` post-inspect + `SELECT 1` | **`53` fresh / `62` re-run** (`3` DDL, `0` DML) | `1` direct connection | `30s` connect / `15s` precheck / `45s` DDL |
| **Stage 1B (`database-latency.js`)** | **100% Metered (`DiagnosticControl`)** | **`0` unmetered SQL** | `27` cap (`18–19` built-in read/EXPLAIN/lock-probe) | `3` cleanup reserve (`5` tagged incl. 2 rollbacks) | **`23–24` actual** (**`30` hard cap**) | Pool limit `8`; `1` active lease; `1` worker | **`<= 3,000 ms` SQL** / `30s` connect / `60s` work / `90s` hard |
| **Stage 1C (`db:preflight:safety`)** | **Unmetered fixed script** (`0` loops) | Fixed 51–60 stmt sequence | `18` (`27` post-`002`) checks + `27` lock-probe DML/reads (`6` tx/verify) | `4` exact-ID `DELETE` + `2` verify inside `verifyLocking` | **`51` pre-`002` / `60` post-`002`** (`33` in `verifyLocking`, `0` DDL) | `1` check conn; `2` sequential direct lock conns (`200 ms` wait) | `30s` connect / **`15,000 ms` SQL** |
| **Existing Step 1.2 (`test:foundation:live`, `2` files serially)** *(Post-Stage 1 only)* | **Partial (`FoundationTracker` meters workload + cleanup + `fixture_verify`)** | **`44` unmetered setup SQL per file (`88` across `2` files)**: `verifiedConn(3)` + `PRECHECK(1)` + `inspectDb(22)` + `fingerprint(18)` | **`600` / file** (`1,200` across `2` files) | **`200` / file** (`400` across `2` files; includes `~40` `fixture_verify` post-cleanup checks) | **`844` / file -> `1,688` ceiling across `2` files** *(reconciled down from pre-D4 `1,780` estimate)* | Pool `8`, `<= 2` writers (`--test-concurrency=1`) | Runtime ops keep **`3s / 5s / 8s`**; helpers/fp **`15s`**; drain `45s`; `600s` run / `120s` cleanup |
| **Existing Phase 0 (`test:integration`, `5` files / `13` harnesses)** *(BLOCKED until §5.1)* | **100% UNMETERED in SQL** | Every parent `db.execute` and child `server.js` pool query is unmetered | `0` enforced query cap | Inline exact-ID `DELETE` + verify per harness | **`~350+` planning estimate (`NO CAP ENFORCED`)** | `1` direct fixture conn + `1` child pool (`limit 8`) x `13` sequentially (+ Vite/Chromium) | `30s` connect / **`45s` SQL** / `60s` HTTP/socket |
| **Proposed Stages 2–6 (`test:matchmaking:live`)** *(Design Only)* | **NOT YET IMPLEMENTED** | TBD (target `0` via `FoundationTracker`) | Stage 2–5: `40/90/150/180`; Stage 6 (`10`-client): `600` | Stages 2–5: `40/60/80/100`; Stage 6: `200` | `Stage 2..5 = 740` cap; `Stage 6 = 800` cap | Pool `8`, `<= 2` writers | **`3s / 5s / 8s`** runtime deadlines intact |
| **Full Campaign Planning Estimate** | Mixed (Stage 1B + `foundation-live` metered; `1C/1D/Bootstrap` fixed; `test:integration` unmetered; `2–6` unbuilt) | `~239` fixed/unmetered Stage 1 + setup (`14+24+53+60+88`) + unbuilt/unmetered suites | — | — | **`~3,755+` planning estimate** *(NOT a hard cap and NOT an RU/billing limit)* | Strictly sequential | All runtime `3s / 5s / 8s` preserved |

### 5.3 Reconciled Command Safety Classification Matrix

| Command | Implementation Status | DB Mutation Class | Statement Metering | Readiness Verdict |
|---|---|---|---|---|
| `npm --prefix backend test` | Implemented & passing (**803/803** offline incl. M1–M4) | None (`0` network sockets, mocked) | Offline | **Authorized & Executed Offline** |
| `npm --prefix backend run db:bootstrap:phase0` | Implemented & D5/M3/M4 hardened | **DDL ONLY (`0` DML)** (`users`, `verification_otps`) | Unmetered fixed (`14` SQL) | **Ready for Operator Gate B1** *(blank DB + DDL role + RU cap required)* |
| `npm --prefix backend run db:migrate:sessions` | Implemented & D1/D3/D5/M4 hardened | **DDL ONLY (`0` DML)** (`auth_sessions`) | Unmetered fixed (`24` SQL) | **Ready for Operator Gate 1D-1** *(empty `users`/`verification_otps` + DDL role required)* |
| `npm --prefix backend run db:migrate:safety -- --ddl-only` | Implemented & D1/D3/D5/M4 hardened | **DDL ONLY (`0` DML, `0` `verifyLocking`)** (`002_matchmaking_safety.sql`) | Unmetered fixed (`53`/`62` SQL) | **Ready for Operator Gate 1D-2** *(empty Phase 0/`auth_sessions` + DDL role required)* |
| `node backend/tests/diagnostics/database-latency.js "<dir>"` | Implemented & D2/D3/D6/M2 hardened | **Read + 2 Rolled-Back `FOR UPDATE` Probes (`noDML: true`)** | **100% Metered (`23–24`, hard cap `30`)** | **Ready for Operator Gate 1B** *(6 empty tables + `diag_ro_lock` + non-DB env + new `%TEMP%` dir)* |
| `npm --prefix backend run db:preflight:safety` | Implemented & D1/D3/D5/M4 hardened | **WRITE-CAPABLE DML (`0` DDL)** (`verifyLocking`: 2 synthetic users/sessions) | Unmetered fixed (`51`/`60` SQL) | **Ready for Operator Gate 1C** *(separate write approval AFTER Stage 1B RTT check)* |
| `$env:CHATZY_FOUNDATION_INTEGRATION="1"; npm --prefix backend run test:foundation:live` | Implemented & F1/F2/F3/D1/D4 hardened | **WRITE-CAPABLE DML + lost-`COMMIT` simulation** | `1,600` tracked + `88` unmetered setup = `1,688` | **GATED on Stage 1 passing** (specifically Stage 1B WAN RTT vs Step 1.2 timeout) |
| `$env:CHATZY_INTEGRATION="1"; npm --prefix backend run test:integration` | Implemented & F1 hardened | **WRITE-CAPABLE DML** (`5` files / `13` `liveAuth()` harnesses + Vite/Chromium) | **100% UNMETERED (`NO CAP`)** | **BLOCKED** pending [STEP1.7B-LIVE-TIDB-TEST-PLAN.md §5.1](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L151-L162) SQL accounting wrapper |
| `test:matchmaking:live` (Stages 2–6) | **NOT YET IMPLEMENTED** | Would be WRITE-CAPABLE DML (`1–10` users) | Designed `80..800` | **BLOCKED / UNBUILT** (requires separate implementation + audit after Stage 1) |

---

## 6. Remaining Blockers & Stage 1A Preparation Verdict

### 6.1 Unresolved Blockers Before Live Cloud Execution
1. **External Infrastructure Provisioning (Manual Operator Action):** Empty disposable TiDB Cloud Starter instance with `chatzy` schema, `ap-south-1` vs `ap-southeast-1` region availability verified in Console, verified `$0` spending limit / RU headroom (`<= 5` org free instances), and 3 separated least-privilege TLS roles stored outside the repository.
2. **TiDB Cloud Provider/Cluster Specifics Currently `UNKNOWN`:** Starter AWS Mumbai (`ap-south-1`) availability in the operator's account, current org free Starter quota/card attachment state, username prefix syntax, custom-role visibility of `INFORMATION_SCHEMA.SLOW_QUERY`, whether OS/Node CA root certificates validate Starter's host CA chain without a custom `ssl.ca` path, and actual WAN RTT from India vs `3s / 5s / 8s`.
3. **Unresolved Prior Live Failure (B4):** Concurrent reporting timeout (`DB_OPERATION_TIMEOUT` / `SERVICE_UNAVAILABLE`) from Step 1.2 ([phase1-step1.2-validation.md:3](../phase1-step1.2-validation.md#L3)) remains open until measured via Stage 1B and retested afterward.
4. **Pending Later-Phase Code Items (Stages 2–6 only):** §5.1 SQL metering for `test:integration` (`13` harnesses) and building/auditing `test:matchmaking:live`. Note `test:integration` also runs `production-proxy.test.js` (`nodeEnv: 'production'`), whose child HTTP isolation must remain cleanly separated from outer `resolveIsolatedTestDbConfig()` checks.

### 6.2 Final Stage 1A Preparation Verdict

- **M1–M4 Local Audit Resolution & Offline Verification:** **COMPLETE** (pending offline regression check run recorded after final edit).
- **Stage 1A Cloud Readiness Documentation:** **COMPLETE** (`0` live TiDB connections, `0` cloud provisioning actions, `0` `.env` edits, `MATCHMAKING_ENABLED=false` and `3,000 / 5,000 / 8,000 ms` deadlines preserved).
- **Live Cloud Authorization Status:** **STILL UNAUTHORIZED / `GATED`**. This preparation package prepares Stage 1A verification checklists and Stage 1B–1D gate definitions only; an operator must independently provision and verify the disposable Starter cluster and grant explicit gate-by-gate authorization before any database command runs.
