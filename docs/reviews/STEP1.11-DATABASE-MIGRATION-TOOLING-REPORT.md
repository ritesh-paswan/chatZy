# chatZy — Step 1.11 Non-Disposable Database Migration Tooling Report

- **Date:** `2026-12-21`
- **Branch:** `feature/phase1-step1.6`
- **Execution Mode:** Strictly offline implementation and verification. **Zero live TiDB connections, zero schema/grant modifications on existing clusters, zero `.env` changes, zero deployments, and zero Git commits/pushes.**

---

## 1. Final Status

**`STEP1.11_PASS_WITH_WARNINGS`**

The non-disposable incremental staging migration system is implemented and verified offline across **`867/867`** backend tests (`10/10` new staging-migration tests, `0` failures, `0` skipped; live suites skipped cleanly with zero DB connections). All existing disposable test scripts ([test-db-env.js](../../backend/src/test-db-env.js), [bootstrap-phase0.js](../../backend/scripts/bootstrap-phase0.js), [migrate-sessions.js](../../backend/scripts/migrate-sessions.js), [migrate-matchmaking-safety.js](../../backend/scripts/migrate-matchmaking-safety.js)) remain untouched and isolated from staging workflows.

`PASS_WITH_WARNINGS` reflects strictly non-defective offline constraints: live execution of `GET_LOCK`/`schema_migrations` against a real provisioned TiDB Cloud Starter staging cluster awaits separate staging provisioning/authorization, production migrations remain intentionally rejected (`MIGRATION_PRODUCTION_FORBIDDEN`), and future column-modifying `003+` SQL migrations must update expected parity specs in [schema.js](../../backend/src/matchmaking/schema.js) / [database-preflight.js](../../backend/src/matchmaking/database-preflight.js) in the same release.

---

## 2. Implemented Files & Preserved Boundaries

| Artifact | Purpose |
|---|---|
| [000_phase0_core.sql](../../backend/migrations/000_phase0_core.sql) | Extracted idempotent Phase 0 baseline DDL (`users`, `verification_otps`) matching [schema.sql](../../backend/schema.sql) exactly, paired with existing [001_auth_sessions.sql](../../backend/migrations/001_auth_sessions.sql) and [002_matchmaking_safety.sql](../../backend/migrations/002_matchmaking_safety.sql). |
| [staging-migration-env.js](../../backend/src/staging-migration-env.js) | Fail-closed staging environment resolver (`resolveStagingMigrationConfig`, `assertApprovedStagingTargetProof`) rejecting production targets, dev `.env` host/prefix/credential overlap, disposable test credentials/flags, `.root`, and runtime app users. |
| [staging-migration-sql.js](../../backend/src/staging-migration-sql.js) | Deterministic `NNN_name.sql` loader, LF-normalized SHA-256 `migrationChecksum()`, quote/comment-aware statement splitter (`splitSqlStatements`), non-destructive DDL allowlist validator, and `SHOW GRANTS FOR CURRENT_USER()` parser (`evaluateMigrationGrants`). |
| [staging-migrator.js](../../backend/src/staging-migrator.js) | Incremental migration engine implementing `schema_migrations`, `schema_migration_lock` + `GET_LOCK`, `--dry-run`, `--verify-only`, `--reconcile-version=<ver>`, per-statement progress tracking, checksum verification, and non-empty schema verification (`verifyApplicationSchema`). |
| [migrate-staging.js](../../backend/scripts/migrate-staging.js) & [backend/package.json](../../backend/package.json) | CLI entrypoint + npm scripts: `db:migrate:staging`, `db:migrate:staging:dry-run`, `db:migrate:staging:verify`. |
| [staging-migration.test.js](../../backend/tests/staging-migration.test.js) | Offline test suite (`10` test blocks) covering discovery, skip behavior, checksum/filename/disk drift, interrupted DDL recovery, advisory + lease locking, grant separation, target isolation, dry-run, schema parity, and real CLI subprocess fail-closed checks. |

---

## 3. Metadata & Concurrency Lock Tables

### `schema_migrations`
```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  filename VARCHAR(255) NOT NULL,
  checksum CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(16) NOT NULL,
  statements_total INT NOT NULL,
  statements_applied INT NOT NULL DEFAULT 0,
  execution_ms BIGINT NULL DEFAULT NULL,
  started_at BIGINT NOT NULL,
  executed_at BIGINT NULL DEFAULT NULL,
  last_error_code VARCHAR(64) NULL DEFAULT NULL
)
```
- **Historical Drift Defense:** Checksum hashes the LF-normalized (`\r\n -> \n`) UTF-8 SQL contents so cross-OS line endings never trigger false drift, while **any** SQL edit, rename (`MIGRATION_FILENAME_MISMATCH`), content change (`MIGRATION_CHECKSUM_MISMATCH`), missing applied file (`MIGRATION_MISSING_FROM_DISK`), or duplicate numeric prefix (`MIGRATION_DUPLICATE_VERSION`) aborts cleanly before executing subsequent DDL.
- **Populated DB Compatibility:** Uses non-destructive schema verification (`requireEmpty: false`), allowing re-runs on populated staging databases to skip `APPLIED` versions cleanly.

### TiDB Concurrency Control Strategy (`GET_LOCK` + `schema_migration_lock`)
Official PingCAP TiDB documentation (applying to TiDB v6.1+ and TiDB Cloud Starter) was inspected prior to selecting locking primitives:
1. **Cluster-Wide Session Advisory Lock (`GET_LOCK(?, 1)`):** TiDB advisory locks span all TiDB servers cluster-wide (`<= 64` chars) and **persist across DDL implicit commits on the same TCP session** until `RELEASE_LOCK(?)` or disconnect. However, TiDB clamps timeout `< 1` up to **`1` second** (max `3600s`), performs no automatic deadlock detection across user locks, and `IS_USED_LOCK()` does not expose the holding connection ID across sessions.
2. **DDL Implicit-Commit Hazard Avoided:** Running DDL (`CREATE TABLE`, `ALTER TABLE`) implicitly commits any open pessimistic transaction (`BEGIN PESSIMISTIC; SELECT ... FOR UPDATE`) on that connection, so a pure row transaction lock would silently drop on the first DDL statement.
3. **Combined Two-Layer Lock Implemented:** [staging-migrator.js](../../backend/src/staging-migrator.js) holds **both** `SELECT GET_LOCK('chatzy:staging:schema_migrations', 1)` (1-second minimum TiDB boundary) AND a persistent pessimistic lease row in `schema_migration_lock (lock_name, owner_token, acquired_at, lease_expires_at)` refreshed before each migration (`refreshLease()` checks `affectedRows === 1`, failing with `MIGRATION_LOCK_LOST` if stolen/expired) and released strictly by matching `owner_token` in `finally`. In `--dry-run` and `--verify-only`, neither lock nor tracking DDL executes.

---

## 4. Privilege Separation & Security Enforcement (Objectives 8, 9 & Security Requirements)

### Separated Least-Privilege Account Design

| Role | Allowed Usage | Required TiDB Privileges (`chatzy.*` only) | Prohibited Privileges / Guards |
|---|---|---|---|
| **Staging Migration Role** (`<tenant>.staging_ddl`) | `db:migrate:staging`, `--dry-run`, `--verify-only`, `--reconcile-version` | `SELECT`, `SHOW VIEW`, `CREATE`, `ALTER`, `INDEX` on `chatzy.*`; `INSERT`, `UPDATE`, `DELETE` on `chatzy.schema_migrations` and `chatzy.schema_migration_lock` (or `chatzy.*`). (`GRANT USAGE ON *.*` ignored cleanly.) | Fails closed on `.root`, `GRANT OPTION`, `SUPER`, `SHUTDOWN`, or `*.*` global privileges (`MIGRATION_EXCESSIVE_PRIVILEGES`), or missing DDL/tracking DML (`MIGRATION_MISSING_PRIVILEGES`). |
| **Dry-Run / Audit Role** (`<tenant>.staging_ro`, optional) | `--dry-run`, `--verify-only` | `SELECT`, `SHOW VIEW` on `chatzy.*`. | Reports `canApplyDDL: false` + `missingApplyPrivileges` cleanly without attempting writes. |
| **Runtime App Role** (`<tenant>.stage_app`) | Web API runtime only (`server.js`) | `SELECT`, `SHOW VIEW` on `chatzy.*`; `INSERT`, `UPDATE`, `DELETE` on the `6` application tables only. | **Zero DDL privileges.** Rejected by migrator both by account guard (`MIGRATION_RUNTIME_USER_FORBIDDEN`) and `SHOW GRANTS` verification (`MIGRATION_MISSING_PRIVILEGES`). |

### Fail-Closed Security Controls Verified
- **Staging Confirmation & Production Block:** Requires `CHATZY_MIGRATION_TARGET_ENV=staging` and exact `CHATZY_MIGRATION_CONFIRM_HOST`. Passing `production` or `prod` raises `MIGRATION_PRODUCTION_FORBIDDEN`.
- **Protected Dev & Disposable Isolation:** Rejects `NODE_OPTIONS` `dotenv`, unprefixed `DB_*`, in-repo or `.env*` config paths, protected dev `.env` host/prefix/credentials, `CHATZY_DISPOSABLE_TEST_DB=1`, `CHATZY_TEST_DB_*`, `CHATZY_TEST_ENV_FILE`, and disposable account names (`stage1_ddl`, `stage1_ro`, `stage1_dml`, `*disposable*`, `*step17*`).
- **Required TLS & Engine Checks:** Enforces `DB_SSL=true` (`minVersion: 'TLSv1.2'`, `rejectUnauthorized: true`, `verifyIdentity: true`), stream `encrypted && authorized`, `DATABASE() === 'chatzy'`, TiDB engine identity, `tidb_txn_mode === 'pessimistic'`, and `ascii_bin` collation. **Never creates databases or modifies cloud settings.**
- **Secret-Free Logging:** Errors route through `formatDbErrorFields()` ([test-db-env.js](../../backend/src/test-db-env.js)) + `StagingMigrationEnvError`, guaranteeing zero credentials, passwords, hostnames, or raw SQL strings in JSON stdout/stderr output.

---

## 5. Offline Usage & TiDB Failure Recovery Runbook (Objectives 9 & 10)

### Operator Commands (`chatzy-staging-db` Only, Credentials Outside Repo)
Supply credentials strictly via out-of-repo ACL-restricted file `CHATZY_STAGING_MIGRATION_ENV_FILE` (or prefixed `CHATZY_MIGRATION_DB_*`) alongside confirmation vars `CHATZY_MIGRATION_TARGET_ENV=staging`, `CHATZY_MIGRATION_CONFIRM_HOST`, and `CHATZY_MIGRATION_TENANT_PREFIX`:

1. **Dry-Run Preflight (Zero DDL, Zero DML):**
   ```powershell
   npm --prefix backend run db:migrate:staging:dry-run
   ```
2. **Apply Pending Incremental Migrations:**
   ```powershell
   npm --prefix backend run db:migrate:staging
   ```
3. **Read-Only Post-Deploy Verification:**
   ```powershell
   npm --prefix backend run db:migrate:staging:verify
   ```

### Handling Interrupted TiDB DDL & Partial Failures
Because TiDB DDL statements commit outside SQL multi-statement transactions:
- Before statement `0` runs, [staging-migrator.js](../../backend/src/staging-migrator.js) commits a `RUNNING` row (`statements_applied = 0`, `statements_total = N`), increments `statements_applied` after every succeeded statement, and transitions to `APPLIED` (or best-effort `FAILED` with sanitized `last_error_code`) upon exit.
- **If a migration fails mid-file or the runner crashes (`status = 'FAILED'` or stale `'RUNNING'`):**
  1. Subsequent `apply` / `--dry-run` / `--verify-only` executions **fail closed** with `MIGRATION_INCOMPLETE_RECOVERY_REQUIRED` and emit structured `recoveryDetails` without touching later files.
  2. Connect cleanly using the staging DDL console/session and inspect server state:
     - `ADMIN SHOW DDL JOBS 10;` (confirm whether an interrupted TiDB DDL job finished asynchronously or cancelled).
     - `SHOW TABLES;` and `SHOW CREATE TABLE <target_table>;` (confirm actual schema state).
     - `SELECT * FROM schema_migrations WHERE status IN ('RUNNING', 'FAILED');`
  3. **Path A — Idempotent Migration Resume (`CREATE TABLE IF NOT EXISTS` / safe re-run):**  
     Once verified safe and file checksum matches disk, reconcile and verify full schema parity cleanly:
     ```powershell
     npm --prefix backend run db:migrate:staging -- --reconcile-version=<NNN>
     ```
  4. **Path B — Non-Idempotent Partial DDL (e.g., future `ALTER TABLE ADD COLUMN` where TiDB completed DDL before client timeout):**  
     If `ADMIN SHOW DDL JOBS` confirms the SQL change already committed on TiDB after `statements_applied` lagged, finish any remaining statements carefully from DDL admin session (or skip already-committed statements), verify table DDL parity, update that single `schema_migrations` row (`status='APPLIED'`, `statements_applied=statements_total`, `executed_at=<utc_ms>`, `last_error_code=NULL`) only after verifying expected columns/indexes, then run `npm --prefix backend run db:migrate:staging:verify`.
  5. **Never** run `DELETE FROM schema_migrations`, edit historical SQL files after deployment, or issue `DROP TABLE` rollbacks on populated tables.

---

## 6. Offline Verification Results (Post-Final-Edit, Zero Live DB Connections)

| Check / Command | Outcome | Observed Result |
|---|---|---|
| `node --test backend/tests/staging-migration.test.js` | **PASS** | **`10 / 10` PASS**, `0` fail, `0` skipped (`557.69 ms`) |
| `node --test backend/tests/staging-migration.test.js backend/tests/matchmaking-schema.test.js` | **PASS** | **`16 / 16` PASS**, `0` fail, `0` skipped (verified as part of test validation run) |
| `npm --prefix backend test` | **PASS** | **`867 / 867` PASS**, `0` fail, `0` skipped (`34,877.93 ms`) |
| `npm --prefix backend run test:foundation:live` *(no opt-in flags)* | **PASS (Skipped)** | `2` skipped, `0` fail (`321.55 ms`, zero DB connections) |
| `npm --prefix backend run test:integration` *(no opt-in flags)* | **PASS (Skipped)** | `13` skipped, `0` fail (`1,100.80 ms`, zero DB connections) |
| `npm --prefix backend run test:matchmaking:live` *(no opt-in flags)* | **PASS (Skipped)** | `6` skipped, `0` fail (`1,487.89 ms`, zero DB connections) |
| `git diff --check` | **PASS** | `DIFF_CHECK_EXIT=0` (zero whitespace errors) |
| `.env` Integrity (`backend/.env`, `frontend/.env`) | **PASS** | SHA-256 hashes unchanged; zero `.env` or existing migration scripts modified |

---

## 7. Pre-Cutover Warnings

1. **Pending Live Staging Execution:** Actual TiDB Cloud Starter verification (`GET_LOCK`, `schema_migration_lock`, `SHOW GRANTS FOR CURRENT_USER()`, and real migration execution) remains pending live authorization once `chatzy-staging-db` is provisioned.
2. **Schema Parity Coupling for Future `003+` Migrations:** Adding new tables/columns/indexes in incremental `003+` SQL files requires updating expected column/index metadata in [database-preflight.js](../../backend/src/matchmaking/database-preflight.js) / [schema.js](../../backend/src/matchmaking/schema.js) alongside the SQL migration so `verifyApplicationSchema()` enforces the updated target version rather than flagging deliberate additions as schema conflict.
3. **Production Gate:** `CHATZY_MIGRATION_TARGET_ENV=production` is explicitly blocked in Step 1.11 (`MIGRATION_PRODUCTION_FORBIDDEN`) until production promotion authorizes a dedicated production target guard.
