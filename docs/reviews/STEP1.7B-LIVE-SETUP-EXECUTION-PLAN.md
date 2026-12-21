# chatZy — Step 1.7B: Complete TiDB Test Environment Setup Execution Plan

- **Date:** 2026-12-10 (Asia/Calcutta)
- **Repository:** `chatZy` (`feature/phase1-step1.6`)
- **Base HEAD Commit:** `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`
- **Target Disposable Instance:** `chatzy-step17b-test` (TiDB Cloud Starter — AWS Singapore `ap-southeast-1`, Public Endpoint, TLS required)
- **Expected Application Database:** `chatzy`
- **Protected Instance (Never Targeted):** `chatzy-db` (`backend/.env`)
- **Normal App Configuration Preserved:** `MATCHMAKING_ENABLED=false` ([config.js:29-31,73](../../backend/src/config.js#L29)), runtime deadlines `3,000 ms` / `5,000 ms` / `8,000 ms` ([deadline.js:18-97](../../backend/src/matchmaking/deadline.js#L18-L97))
- **Status:** **READY FOR GATE-BY-GATE OPERATOR EXECUTION — STOPPED BEFORE FIRST LIVE SQL OPERATION** (`0` TiDB connections, `0` SQL/DDL queries, `0` migrations, `0` edits to `backend/.env`, `0` Git commits/pushes/deploys)

---

## 1. Confirmed Prerequisites & Local Environment State

The following prerequisites were directly verified locally in this preparation pass (`0` live TiDB queries executed):

1. **Isolation Engine & Code Gate Baseline ([test-db-env.js](../../backend/src/test-db-env.js)):**
   - Offline Safety Gate Audit passed ([STEP1.7B-FINAL-SAFETY-GATE-AUDIT.md](STEP1.7B-FINAL-SAFETY-GATE-AUDIT.md)) and minor audit observations **M1–M4** were resolved and verified (`803/803` offline backend tests, `19/19` remediation tests, `22/22` latency diagnostic tests).
   - `resolveIsolatedTestDbConfig()` blocks repository `.env*` files (`TEST_DB_DOTENV_FORBIDDEN`), blocks unprefixed ambient `DB_*` credentials (`TEST_DB_UNPREFIXED_FORBIDDEN`), blocks `NODE_OPTIONS` `dotenv` preloads, cross-checks `backend/.env` in memory to reject reused `DB_HOST` (`TEST_DB_PROTECTED_TARGET`) or reused `DB_USER`/`DB_PASSWORD` (`TEST_DB_PROTECTED_CREDENTIALS`), rejects `MATCHMAKING_ENABLED=true` or `NODE_ENV=production`, and binds `WeakMap` `targetProof` to complete `{ host, port, user, database='chatzy', ssl }`.
2. **Secure Local Credential Storage Prepared Outside Repository (`ISO_DIR_EXISTS -> True`):**
   - Created `%LOCALAPPDATA%\chatzy-stage1-isolated` (`%LOCALAPPDATA%\chatzy-stage1-isolated`), stripped inherited Windows ACLs, and restricted full permissions strictly to the current local Windows account (`<MACHINE>\<USERNAME>:(OI)(CI)(F)`).
   - Initialized three ACL-locked, fail-closed placeholder credential templates (never named `.env*`):
     - `step17b-ro.cfg` (`241 B`) — Stage 1A read-only discovery & Stage 1B `database-latency.js`
     - `step17b-ddl.cfg` (`243 B`) — Temporary DDL role for Gate B1 & Stage 1D scripts only
     - `step17b-dml.cfg` (`245 B`) — Stage 1C `db:preflight:safety` (`runtime_dml` role)
3. **Pre-Connection Fail-Closed Dry-Run Verified Against All 5 Entrypoints (`0` Network Calls):**
   Running every Stage 3 & Stage 4 script against the placeholder templates aborted cleanly **before** attempting any TCP/TLS handshake and without falling back to `backend/.env`:
   - `npm --prefix backend run db:bootstrap:phase0` -> exit `1`, `errorCode: "TEST_DB_CREDENTIALS_PLACEHOLDER"`, `attemptedDDL: null`
   - `npm --prefix backend run db:migrate:sessions` -> exit `1`, `errorCode: "TEST_DB_CREDENTIALS_PLACEHOLDER"`, `statementAcknowledged: false`
   - `npm --prefix backend run db:migrate:safety -- --ddl-only` -> exit `1`, `errorCode: "TEST_DB_CREDENTIALS_PLACEHOLDER"`, `attemptedDDL: null`
   - `npm --prefix backend run db:preflight:safety` -> exit `1`, `errorCode: "TEST_DB_CREDENTIALS_PLACEHOLDER"`, `fixtureRecoveryRequired: false`
   - `node backend/tests/diagnostics/database-latency.js $env:TEMP` -> exit `1`, `error: "TEST_DB_CREDENTIALS_PLACEHOLDER"`, `recoveryRequired: false`
4. **Local TLS Stack & Host Baseline Verified:**
   - Node `v25.6.1`, OpenSSL `3.5.5`, `144` built-in trusted root CAs (including `ISRG Root X1`).
   - Driver `ssl` hardcoded to `{ minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }` ([connection.js:424-476](../../backend/node_modules/mysql2/lib/base/connection.js#L424-L476) enforces SNI `servername = host`, PKIX CA chain verification, and `Tls.checkServerIdentity`).
5. **Protected Environment & Recovery Manifest Hygiene Verified:**
   - `backend/.env` exists (`ENV_EXISTS:True`), untouched (`0` secret values printed or modified); repo root `.env` does not exist (`ROOT_ENV_EXISTS:False`).
   - `%TEMP%` contains **`0` active fixture recovery manifests** (`chatzy-*fixtures*.json`). *(Note: one historical `23-11-2026` artifact folder `chatzy-latency-diagnosis-kyl84p` exists in `%TEMP%`; Stage 1B generates a new GUID-suffixed directory so it never conflicts.)*

---

## 2. Remaining Operator Actions *(Before Any Live SQL Operation)*

Complete these manual checks in the **TiDB Cloud Console** and local credential files before requesting authorization for Gate 1A:

1. **Verify Cluster Identity, Billing Cap & Empty State on `chatzy-step17b-test`:**
   - Confirm Cluster Name = `chatzy-step17b-test` (distinct from `chatzy-db`), Cloud/Region = **AWS Singapore (`ap-southeast-1`)**, Public Endpoint enabled, and `0` real student rows / empty state (`SHOW DATABASES` / Databases tab).
   - Verify **Spending Limit = `$0` USD** (or approved Starter cap) and unused organization free Starter quota (`< 5` Starter instances, available RUs).
   - Copy the cluster's exact **Public Endpoint gateway hostname** (`<host>`) and **username tenant prefix** (`<prefix>`) from the **Connect** modal. Confirm `<host>` is completely distinct from `chatzy-db`'s endpoint.
2. **Determine Whether `chatzy` Database Already Exists & Provision Least-Privilege Credentials:**
   - In Console -> Databases (or via **Gate 1A** Console SQL check), check whether `chatzy` already exists or only `test` exists.
   - Create separated SQL accounts on `chatzy-step17b-test` using **new, unique strong passwords** (`REQUIRE SSL` recommended; **never** reuse `chatzy-db` passwords or `<prefix>.root` in scripts):
     - **`<prefix>.stage1_ro`** (Stage 1A read-only discovery & Stage 1B `database-latency.js`)
     - **`<prefix>.stage1_ddl`** (Temporary ONLY for Gate B1 + Stage 1D migrations; revoke/drop once Stage 1D passes)
     - **`<prefix>.runtime_dml`** (Stage 1C `db:preflight:safety` only)
   - *Privilege SQL templates (execute in Console SQL Editor ONLY under separate Gate 1A-DB / User Setup authorization):*
     - First ensure `chatzy` exists (if absent, authorize & execute Stage 2 `CREATE DATABASE` first so `chatzy.*` schema grants bind cleanly — note global `USAGE`/`SHOW DATABASES` behavior in Starter SQL Editor must be verified in Console).
     - Read-only / diagnostic role:
       ```sql
       CREATE USER IF NOT EXISTS '<prefix>.stage1_ro'@'%' IDENTIFIED BY '<unique-ro-password>' REQUIRE SSL;
       GRANT SELECT, SHOW VIEW ON `chatzy`.* TO '<prefix>.stage1_ro'@'%';
       -- Grant SHOW DATABASES ONLY if schema discovery runs before `chatzy` exists:
       -- GRANT SHOW DATABASES ON *.* TO '<prefix>.stage1_ro'@'%';
       ```
     - Temporary DDL migration role:
       ```sql
       CREATE USER IF NOT EXISTS '<prefix>.stage1_ddl'@'%' IDENTIFIED BY '<unique-ddl-password>' REQUIRE SSL;
       GRANT SELECT, CREATE, INDEX, SHOW VIEW ON `chatzy`.* TO '<prefix>.stage1_ddl'@'%';
       ```
     - Runtime write-test role (for Gate 1C `db:preflight:safety` ONLY):
       ```sql
       CREATE USER IF NOT EXISTS '<prefix>.runtime_dml'@'%' IDENTIFIED BY '<unique-dml-password>' REQUIRE SSL;
       GRANT SELECT, INSERT, UPDATE, DELETE, SHOW VIEW ON `chatzy`.* TO '<prefix>.runtime_dml'@'%';
       ```
     *(If Starter Console requires UI role creation or disallows SQL `REQUIRE SSL`/`SHOW DATABASES`, provision equivalent read-only / DDL / read-write users in Console Security -> SQL Users and record exact active grants.)*
3. **Populate Restricted External `.cfg` Files Locally:**
   - Replace the placeholder values in `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg`, `step17b-ddl.cfg`, and `step17b-dml.cfg` with the real `<host>`, `<prefix>.<role>`, and unique passwords (`CHATZY_TEST_DB_NAME=chatzy`, `CHATZY_TEST_DB_PORT=4000`, `CHATZY_TEST_DB_SSL=true`).
   - Run the offline dry-run check (§4 Gate 0) to confirm `protectedHostsChecked >= 1`, `protectedUsersChecked >= 1`, and `TEST_DB_PROTECTED_*` pass cleanly (`0` DB sockets).

---

## 3. Sequential Execution Order, Authorization Gates & Effects

Every stage below is **non-transitive**. Pass criteria and clean `%TEMP%` manifest status (`0` leftover manifests) must be confirmed after each gate before authorizing the next gate.

### Exact Required Order

1. **Gate 0 (Offline Verification — No Auth Needed Beyond Local Dry Run):** Confirm populated `.cfg` files pass `resolveIsolatedTestDbConfig()` (`protectedHostsChecked >= 1`, `protectedUsersChecked >= 1`, `0` `chatzy-*fixtures*.json` manifests).
2. **Gate 1A-Discover (Read-Only TLS & Schema Discovery):** Verify `chatzy-step17b-test` TLS handshake, TiDB `pessimistic` mode, `ascii_bin` collation, and whether `chatzy` exists (`0` DML, `0` DDL).
3. **Gate 1A-DB (Database Initialization — ONLY If `chatzy` Absent):** Create empty database `chatzy` (`utf8mb4` / `utf8mb4_bin`) and verify direct `database: 'chatzy'` handshake using `<prefix>.stage1_ro`.
4. **Gate B1 (`db:bootstrap:phase0` — Blank `chatzy` Required):** Create base Phase 0 tables (`users`, `verification_otps`) (`2` DDL, `0` DML, `14` total SQL).
5. **Gate 1D-1 (`db:migrate:sessions`):** Validate `users`/`verification_otps` schema + create `auth_sessions` (`1` DDL, `0` DML, `24` total SQL).
6. **Gate 1D-2 (`db:migrate:safety -- --ddl-only`):** Validate all 3 Phase 0/session tables empty + create `matches`, `user_blocks`, `user_reports` (`3` DDL, `0` DML, `0` `verifyLocking`, `53` SQL fresh / `62` idempotent). **Immediately revoke/drop `<prefix>.stage1_ddl` grants after Gate 1D-2 passes!**
7. **Gate 1B (`database-latency.js` — Non-Mutating Latency & Lock Probe):** Run `noDML: true` precheck + metadata + `EXPLAIN` plans + `2` rolled-back `FOR UPDATE` probes across all `6` empty tables using `<prefix>.stage1_ro` (`23–24` actual SQL, `30` hard cap, `<= 3,000 ms` SQL) to measure real Singapore WAN RTT vs `3s / 5s / 8s` deadlines BEFORE any write test runs.
8. **Gate 1C (`db:preflight:safety` — Write-Capable Pessimistic Lock Probe):** Run `--preflight` (`verifyLocking`: 2 synthetic users/sessions `INSERT -> FOR UPDATE -> UPDATE -> DELETE -> COMMIT`, `0` DDL, `60` SQL post-`002`) using `<prefix>.runtime_dml`.

*(Notice **Blocked Exclusions**: Do NOT run `$env:CHATZY_INTEGRATION="1"; npm --prefix backend run test:integration` — still 100% unmetered in SQL across 13 harnesses — and do NOT run `test:matchmaking:live` — unimplemented. Running `test:foundation:live` requires separate post-Stage-1 authorization after reviewing Stage 1B RTT vs Step 1.2's earlier timeout.)*

---

## 4. Exact Safe PowerShell Commands, Effects & Expected Outcomes

*(All commands use Windows PowerShell 5.1 syntax from `<repo-root>`. Do NOT execute live SQL stages without explicit operator authorization for that exact gate.)*

### Shared Environment Helper Pattern *(Run Before Switching Credentials)*
```powershell
foreach ($k in 'HOST','PORT','USER','PASSWORD','NAME','SSL','TARGET') {
  Remove-Item "Env:DB_$k" -ErrorAction SilentlyContinue
  Remove-Item "Env:CHATZY_TEST_DB_$k" -ErrorAction SilentlyContinue
}
Remove-Item Env:DOTENV_CONFIG_PATH -ErrorAction SilentlyContinue
Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
Remove-Item Env:CHATZY_BOOTSTRAP_EMPTY_DB -ErrorAction SilentlyContinue
Remove-Item Env:CHATZY_LATENCY_DIAGNOSTIC -ErrorAction SilentlyContinue

$env:NODE_ENV = 'development'
$env:MATCHMAKING_ENABLED = 'false'
$env:CHATZY_DISPOSABLE_TEST_DB = '1'
$env:CHATZY_TEST_DB_TARGET = '<gateway-host-of-chatzy-step17b-test>'
```

### Gate 0 — Offline Protected-Host & Isolation Verification (`0` DB Sockets)
```powershell
$env:CHATZY_TEST_ENV_FILE = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated\step17b-ro.cfg'
Get-ChildItem -Path $env:TEMP -Filter 'chatzy-*fixtures*.json' -ErrorAction SilentlyContinue

@'
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof } from './backend/src/test-db-env.js';
const iso = resolveIsolatedTestDbConfig();
assertApprovedDisposableTargetProof(iso.targetProof, iso.db);
if (iso.targetProof.protectedHostsChecked < 1 || iso.targetProof.protectedUsersChecked < 1) {
  throw new Error('Protected backend/.env baseline was not inspected.');
}
console.info(JSON.stringify({
  gate0OfflineCheck: 'PASS',
  source: iso.source,
  database: iso.db.database,
  port: iso.db.port,
  sslStrict: Boolean(iso.db.ssl?.rejectUnauthorized && iso.db.ssl?.verifyIdentity),
  protectedHostsChecked: iso.targetProof.protectedHostsChecked,
  protectedUsersChecked: iso.targetProof.protectedUsersChecked,
  ownershipVerifiedExternally: iso.targetProof.ownershipVerifiedExternally
}));
'@ | node --input-type=module -
```
- **Expected Outcome:** `gate0OfflineCheck: "PASS"`, `protectedHostsChecked >= 1`, `protectedUsersChecked >= 1`, `0` `%TEMP%` manifests, zero secret values printed.

### Gate 1A-Discover — Read-Only TLS & Schema Discovery *(Requires Live Gate 1A Authorization)*
```powershell
$env:CHATZY_TEST_ENV_FILE = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated\step17b-ro.cfg'
@'
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof } from './backend/src/test-db-env.js';
import mysql from './backend/node_modules/mysql2/promise.js';

const iso = resolveIsolatedTestDbConfig();
assertApprovedDisposableTargetProof(iso.targetProof, iso.db);
const { database: _expectedDb, ...discoveryDb } = iso.db;
const conn = await mysql.createConnection({ ...discoveryDb, connectTimeout: 30000 });
const query = (sql, values = []) => conn.query({ sql, timeout: 15000 }, values);

try {
  const stream = conn?.connection?.stream;
  if (stream?.encrypted !== true || stream?.authorized !== true) throw new Error('TLS_NOT_VERIFIED');
  const [[idRow]] = await query('SELECT DATABASE() AS selected_db, VERSION() AS engine_version, @@version_comment AS engine_comment');
  const [vars] = await query("SHOW VARIABLES WHERE Variable_name IN ('tidb_txn_mode','transaction_isolation','lower_case_table_names')");
  const [coll] = await query("SHOW COLLATION LIKE 'ascii_bin'");
  const [dbs] = await query('SHOW DATABASES');
  const databases = dbs.map(r => Object.values(r)[0]);
  const chatzyExists = databases.includes('chatzy');
  let chatzySchema = null, chatzyTables = [], nonEmpty = [];
  if (chatzyExists) {
    const [sch] = await query("SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME='chatzy'");
    chatzySchema = sch[0] || null;
    const [tbls] = await query('SHOW TABLES FROM `chatzy`');
    chatzyTables = tbls.map(r => Object.values(r)[0]);
    for (const t of chatzyTables) {
      if (!/^[a-zA-Z0-9_]+$/.test(t)) throw new Error('Unexpected table identifier.');
      const [[existsRow]] = await query('SELECT EXISTS(SELECT 1 FROM `chatzy`.`' + t + '` LIMIT 1) AS has_rows');
      if (Number(existsRow?.has_rows) !== 0) nonEmpty.push(t);
    }
  }
  console.info(JSON.stringify({
    gate1ADiscovery: 'PASS',
    tlsProtocol: stream.getProtocol?.() || null,
    engineVersion: idRow.engine_version,
    tidbTxnMode: vars.find(v => v.Variable_name === 'tidb_txn_mode')?.Value || null,
    asciiBinAvailable: coll.length > 0,
    chatzyExists,
    chatzySchema,
    chatzyTables,
    nonEmptyTables: nonEmpty
  }));
} finally {
  conn?.destroy?.();
}
'@ | node --input-type=module -
```
- **SQL Effects:** `0` DML, `0` DDL (`<= 6` read-only queries if `chatzy` absent; plus bounded `EXISTS(... LIMIT 1)` per existing table).
- **Expected Outcome:** `tlsProtocol: "TLSv1.3"` (or `TLSv1.2`), `engineVersion` contains `TiDB`, `tidbTxnMode: "pessimistic"`, `asciiBinAvailable: true`, `nonEmptyTables: []`, `chatzyExists: true|false`.

### Gate 1A-DB — Create `chatzy` Schema *(Separately Authorized ONLY If `chatzyExists: false`)*
Execute in TiDB Cloud Console SQL Editor for `chatzy-step17b-test` (not on local read-only role):
```sql
CREATE DATABASE IF NOT EXISTS `chatzy`
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_bin;

SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME
FROM INFORMATION_SCHEMA.SCHEMATA
WHERE SCHEMA_NAME = 'chatzy';

SHOW TABLES FROM `chatzy`;
```
Then confirm direct `database: 'chatzy'` TLS handshake locally with `<prefix>.stage1_ro`:
```powershell
$env:CHATZY_TEST_ENV_FILE = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated\step17b-ro.cfg'
@'
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof } from './backend/src/test-db-env.js';
import mysql from './backend/node_modules/mysql2/promise.js';
const iso = resolveIsolatedTestDbConfig();
assertApprovedDisposableTargetProof(iso.targetProof, iso.db);
const conn = await mysql.createConnection({ ...iso.db, connectTimeout: 30000 });
try {
  const stream = conn?.connection?.stream;
  if (stream?.encrypted !== true || stream?.authorized !== true) throw new Error('TLS_NOT_VERIFIED');
  const [[row]] = await conn.query({ sql: 'SELECT DATABASE() AS selected_db', timeout: 15000 });
  const [tbls] = await conn.query({ sql: 'SHOW TABLES', timeout: 15000 });
  console.info(JSON.stringify({ directChatzyCheck: 'PASS', selectedDb: row.selected_db, tableCount: tbls.length, tlsProtocol: stream.getProtocol?.() || null }));
} finally { conn?.destroy?.(); }
'@ | node --input-type=module -
```
- **SQL Effects:** `1` idempotent `CREATE DATABASE` + `2` verification reads (`0` app tables, `0` DML).
- **Expected Outcome:** `directChatzyCheck: "PASS"`, `selectedDb: "chatzy"`, `tableCount: 0`.

### Gate B1 — Phase 0 Base Bootstrap (`db:bootstrap:phase0`, *Requires Gate B1 Auth*)
```powershell
$env:CHATZY_BOOTSTRAP_EMPTY_DB = '1'
$env:CHATZY_TEST_ENV_FILE = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated\step17b-ddl.cfg'
npm --prefix backend run db:bootstrap:phase0
```
- **SQL Effects (`14` SQL total, DDL-only, `0` DML):** Checks `0` existing tables (`BOOTSTRAP_TARGET_NOT_EMPTY` otherwise), creates `users` and `verification_otps` (`45s` DDL timeout), validates exact Phase 0 columns/types/indexes and empty rows via `inspectLegacyTables`.
- **Expected Outcome:** JSON log `{ "bootstrap": "PASS", "ddlOnly": true, "dmlExecuted": false, "applied": ["users", "verification_otps"], "connectivity": 1 }` (both `hasRows: false`).

### Gate 1D-1 — Sessions Table Migration (`db:migrate:sessions`, *Requires Gate 1D-1 Auth*)
```powershell
Remove-Item Env:CHATZY_BOOTSTRAP_EMPTY_DB -ErrorAction SilentlyContinue
$env:CHATZY_TEST_ENV_FILE = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated\step17b-ddl.cfg'
npm --prefix backend run db:migrate:sessions
```
- **SQL Effects (`24` SQL total, DDL-only, `0` DML):** Verifies full `users` + `verification_otps` column/PK/index schemas, runs `001_auth_sessions.sql` (`CREATE TABLE IF NOT EXISTS auth_sessions`, `45s` timeout), validates `auth_sessions` columns/indexes and preserved empty legacy hashes.
- **Expected Outcome:** JSON log `{ "migrationApplied": true, "sessionSchemaVerified": true, "legacyPreserved": true, "connectionTest": 1 }`.

### Gate 1D-2 — Matchmaking & Safety Tables Migration (`db:migrate:safety -- --ddl-only`, *Requires Gate 1D-2 Auth*)
```powershell
$env:CHATZY_TEST_ENV_FILE = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated\step17b-ddl.cfg'
npm --prefix backend run db:migrate:safety -- --ddl-only
```
*(After this succeeds, revoke/drop `<prefix>.stage1_ddl` privileges in TiDB Cloud Console before Stage 1B.)*
- **SQL Effects (`53` fresh / `62` idempotent SQL, DDL-only, `0` DML, `0` `verifyLocking`):** Verifies `TiDB`, `pessimistic`, `ascii_bin`, bounded `verifyEmptyTables`, pre-DDL `inspectDatabase`, applies `002_matchmaking_safety.sql` (`matches`, `user_blocks`, `user_reports` at `45s` DDL timeout), runs `verifyTable` per table and post-DDL `inspectDatabase`.
- **Expected Outcome:** `{ "migration": "002_matchmaking_safety.sql", "result": "PASS", "ddlOnly": true, "dmlExecuted": false, "applied": ["matches", "user_blocks", "user_reports"], "legacyPreserved": true, "connectivity": 1 }`.

### Gate 1B — Non-Mutating Latency & Lock Diagnostic (`database-latency.js`, *Requires Gate 1B Auth*)
```powershell
$diagDir = Join-Path $env:TEMP ('chatzy-latency-diagnosis-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $diagDir | Out-Null

# Ephemeral non-DB settings required so validateRequiredNonDbEnv() and config.js accept dev context without backend/.env
$env:HOST = '127.0.0.1'
$env:TRUST_PROXY_HOPS = '0'
$env:COOKIE_SAMESITE = 'lax'
$env:WEB_ORIGINS = 'http://localhost:5173'
$env:ALLOWED_COLLEGE_DOMAINS = 'diagnostic.test'
$env:JWT_SECRET = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:OTP_HMAC_KEY = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"

$env:CHATZY_LATENCY_DIAGNOSTIC = '1'
$env:CHATZY_TEST_ENV_FILE = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated\step17b-ro.cfg'
node backend/tests/diagnostics/database-latency.js $diagDir
```
- **SQL & Local Effects (`23–24` actual SQL, `30` hard cap, `noDML: true`):** Creates `$diagDir\attempt.json` + `%TEMP%\chatzy-latency-fixtures-*.json`, runs `identity`, `mode`, `SCHEMA_SQL`, contiguous `PRECHECK_SQL -> DATA_SQL`, `6` `EXPLAIN` checks, `2` rolled-back `BEGIN PESSIMISTIC -> FOR UPDATE -> ROLLBACK` probes (`<= 3,000 ms` SQL, `60s` work / `90s` hard cap), optional `SLOW_QUERY`, verifies unchanged fingerprints, writes `$diagDir\evidence.json` + `settlement.json`, clears manifest on pass.
- **Expected Outcome:** `{ "status": "PASS", "outcomeDisposition": "PASS_VERIFIED", "manifestDisposition": "CLEARED_VERIFIED", "sqlStatements": 23 (or 24), "physicalConnections": 1, "probes": 2, "fingerprintsVerified": true, "manifestRemoved": true }`. Inspect measured RTT in `$diagDir\evidence.json` vs `3,000 ms` / `8,000 ms` deadlines before authorizing Stage 1C!

### Gate 1C — Synthetic Write & Locking Preflight (`db:preflight:safety`, *Requires Separate Gate 1C Auth*)
```powershell
Remove-Item Env:CHATZY_LATENCY_DIAGNOSTIC -ErrorAction SilentlyContinue
$env:CHATZY_TEST_ENV_FILE = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated\step17b-dml.cfg'
npm --prefix backend run db:preflight:safety
```
- **SQL & Local Effects (`51` pre-`002` / `60` post-`002` SQL, `0` DDL, `15s` SQL timeout):** Verifies engine, TLS, empty tables, and `inspectDatabase`, writes `%TEMP%\chatzy-foundation-fixtures-*.json` (`mode: 0o600`), executes `verifyLocking()` (`2` synthetic users/sessions `INSERT -> ordered FOR UPDATE -> 200ms contention wait -> UPDATE -> COMMIT -> exact-ID DELETE -> remaining=0` verify), removes manifest.
- **Expected Outcome:** `{ "preflight": "PASS", "target": "chatzy", "ddlExecuted": false, "tlsCertificateAndHostnameVerified": true, "locking": { "pessimisticLocks": true, "currentLockingReadAfterCommit": true, "canonicalUserAndSessionLocks": true, "syntheticUsers": 2, "remainingFixtures": 0 } }`.

---

## 5. Failure Handling & Recovery Procedures

1. **Pre-Connection Validation Failure (`TEST_DB_*`, `DIAG_RECOVERY_PATH`, `FIXTURE_RECOVERY_REQUIRED`):**
   - Safe pre-network abort (`0` SQL issued). Do NOT override safety flags (`CHATZY_DISPOSABLE_TEST_DB`, `CHATZY_TEST_DB_TARGET`, `rejectUnauthorized`). Resolve missing config or inspect existing `%TEMP%\chatzy-*fixtures*.json` before retrying.
2. **Partial Non-Transactional DDL Failure (`Gate B1`, `1D-1`, `1D-2`):**
   - `bootstrap-phase0.js`, `migrate-sessions.js`, and `migrate-matchmaking-safety.js` set `ddlIsNotTransactionallyReversible: true` and emit `appliedBeforeFailure`, `attemptedDDL` (`table`, `statementAcknowledged`, `reinspectionRequired: true`).
   - **Rule:** Never execute automatic `DROP TABLE` or blind immediate retries. Inspect `SHOW TABLES` and `SHOW CREATE TABLE` in Console/read-only query, verify schema state of the partially applied `attemptedDDL` table, and decide whether to drop/fix only the verified empty `chatzy-step17b-test` schema manually before restarting.
3. **Stage 1B Safe Pre-Lock Abort vs Uncertain Transaction (`database-latency.js`):**
   - `SAFE_PRE_LOCK_ABORT` (for example `DIAG_DATABASE_NOT_EMPTY` before `BEGIN PESSIMISTIC`): `pre-lock-manifest.json` is atomically written inside `$diagDir` and `%TEMP%\chatzy-latency-fixtures-*.json` is cleaned safely (`0` DML, `0` locks acquired).
   - `UNCERTAIN_TRANSACTION_OR_STATE` (e.g., lost `ROLLBACK` reply or mid-probe socket error): `%TEMP%\chatzy-latency-fixtures-*.json` is **retained (`manifestRemoved: false`, `manifestArchived: false`)**. Do NOT re-run diagnostics or delete `%TEMP%` manifests until inspecting `settlement.json`/`evidence.json` and verifying cluster state (`0` residual locks/transactions).
4. **Stage 1C Write/Locking Failure (`PREFLIGHT_PROBE_OR_CLEANUP_FAILED`):**
   - Retains `%TEMP%\chatzy-foundation-fixtures-*.json` containing the exact synthetic `users` / `auth_sessions` UUIDs and domain `foundation-<runId>.test`.
   - **Rule:** Halt all subsequent live gates. Recover using canonical locked reads (`SELECT ... FOR UPDATE` on those exact `users` / `auth_sessions` IDs) and exact-ID ordered deletes (`auth_sessions` -> `users`), confirming `0` remaining rows before deleting the single manifest. Wildcard/`LIKE`/truncate deletes and cluster wipes while manifests remain unresolved are prohibited.
5. **Post-Run Cleanup:** Clear all temporary and ephemeral session variables (matching [STEP1.7B-TEST-CONNECTION-PREPARATION.md §8.6](STEP1.7B-TEST-CONNECTION-PREPARATION.md#L361-L372)):
   ```powershell
   foreach ($k in 'HOST','PORT','USER','PASSWORD','NAME','SSL','TARGET') {
     Remove-Item "Env:CHATZY_TEST_DB_$k" -ErrorAction SilentlyContinue
     Remove-Item "Env:DB_$k" -ErrorAction SilentlyContinue
   }
   Remove-Item Env:CHATZY_DISPOSABLE_TEST_DB,Env:CHATZY_TEST_ENV_FILE,Env:CHATZY_BOOTSTRAP_EMPTY_DB,Env:CHATZY_LATENCY_DIAGNOSTIC,Env:JWT_SECRET,Env:OTP_HMAC_KEY -ErrorAction SilentlyContinue
   ```
