# chatZy — Step 1.7B: Test Instance Connection Preparation

- **Date:** 2026-12-10 (Asia/Calcutta)
- **Repository:** `chatZy` (`feature/phase1-step1.6`)
- **Base HEAD Commit:** `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`
- **Target Disposable Instance:** `chatzy-step17b-test`
- **Target Cloud / Region:** TiDB Cloud Starter — **AWS Singapore (`ap-southeast-1`)**
- **Endpoint / Transport:** Public Endpoint, **TLS required** (`minVersion: TLSv1.2`, `rejectUnauthorized: true`, `verifyIdentity: true`)
- **Expected Application Database:** `chatzy`
- **Protected Development Instance (Must Never Be Targeted):** `chatzy-db` (`backend/.env`)
- **Operations Executed During This Preparation:** **None** (`0` TiDB connections, `0` SQL/DDL commands, `0` migrations, `0` deploys, `0` edits to `backend/.env` or source code)
- **Execution Authorization Status:** **PREPARED ONLY — LIVE CONNECTION & `CREATE DATABASE` REMAIN SEPARATELY GATED / UNAUTHORIZED**

---

## 1. Existing Isolation Contract & Stage 1A Baseline Review

This runbook aligns directly with [backend/src/test-db-env.js](../../backend/src/test-db-env.js), [backend/src/config.js](../../backend/src/config.js), [backend/src/matchmaking/database-preflight.js](../../backend/src/matchmaking/database-preflight.js), [backend/scripts/bootstrap-phase0.js](../../backend/scripts/bootstrap-phase0.js), and [STEP1.7B-STAGE1A-CLOUD-READINESS.md](STEP1.7B-STAGE1A-CLOUD-READINESS.md).

### Key Technical Constraints Discovered in Existing Code
1. **`resolveIsolatedTestDbConfig()` mandates `CHATZY_TEST_DB_NAME=chatzy` ([test-db-env.js:284-287,314-321](../../backend/src/test-db-env.js#L284-L287)):**
   - Isolated target resolution fails with `TEST_DB_NAME_INVALID` unless `CHATZY_TEST_DB_NAME === 'chatzy'` and sets `isolated.db.database = 'chatzy'`.
   - **Handshake consequence (`ER_BAD_DB_ERROR`):** Newly created TiDB Cloud Starter instances typically initialize only default database `test` plus system catalogs (`INFORMATION_SCHEMA`, `mysql`, etc.). If database `chatzy` has not been created on `chatzy-step17b-test` yet, passing `isolated.db` verbatim to `mysql.createConnection(isolated.db)` (or calling `db:bootstrap:phase0` / `verifiedConnection`) will fail at MySQL handshake with `ER_BAD_DB_ERROR (Unknown database 'chatzy')`.
   - Section 4 solves this cleanly for strictly read-only discovery *without* bypassing `test-db-env.js` or modifying source files.
2. **External file rules ([test-db-env.js:58-60,158-197](../../backend/src/test-db-env.js#L58-L60)):**
   - Any file passed via `CHATZY_TEST_ENV_FILE` MUST reside **outside** `<repo-root>` AND its filename MUST NOT start with `.env` (`hasPathLikeDotenvName`: `/^\.env(?:\.|$)/i` -> `TEST_DB_DOTENV_FORBIDDEN`).
   - Inside that external file, variables MUST use the `CHATZY_TEST_DB_*` prefix (`readInlineValues(fileEnv)` at `line 265` rejects unprefixed `DB_*` inside the file with `TEST_DB_UNPREFIXED_FORBIDDEN`).
   - Inline `$env:DB_*` and `$env:CHATZY_TEST_DB_*` shell variables MUST NOT be mixed with `CHATZY_TEST_ENV_FILE` (`TEST_DB_CONFIG_CONFLICT`, `lines 176-180`).
3. **Protected instance (`chatzy-db`) checks ([test-db-env.js:80-124,300-306](../../backend/src/test-db-env.js#L80-L124)):**
   - `backend/.env` is confirmed present locally (`ENV_EXISTS:True`), `.env` at repo root is absent, `os.tmpdir()` contains `0` `chatzy-*fixtures*.json` manifests, and M1 proof validation enforces full matching `{ host, port, user, database, ssl }` inside `APPROVED_TARGET_PROOFS` (`WeakMap`).

---

## 2. Exact Test-Only Environment Variables & Secure Credential-Loading Procedure

### 2.1 Mandatory Outer Variables (All Connection Runs)
Set these strictly in the ephemeral Windows PowerShell session (never saved to repo `.env*` files):

| Variable | Required Value | Purpose |
|---|---|---|
| `CHATZY_DISPOSABLE_TEST_DB` | `1` | Explicit opt-in required by [test-db-env.js:251-253](../../backend/src/test-db-env.js#L251-L253) (`TEST_DB_DISPOSABLE_REQUIRED`) and [config.js:6](../../backend/src/config.js#L6) (disables implicit `dotenv.config()`). |
| `CHATZY_TEST_DB_TARGET` | `<gateway-host-from-chatzy-step17b-test>` *(or `<host>/chatzy`)* | Explicit target confirmation; must normalize cleanly to `CHATZY_TEST_DB_HOST` (`TEST_DB_TARGET_MISMATCH`). |
| `NODE_ENV` | `development` | Must NOT be `production` (`TEST_DB_PRODUCTION_FORBIDDEN`). |
| `MATCHMAKING_ENABLED` | `false` | Preserves disabled safety state (`TEST_DB_MATCHMAKING_ENABLED_FORBIDDEN`). |

Also ensure **unset / absent** before loading credentials: `DOTENV_CONFIG_PATH`, `NODE_OPTIONS` (any `dotenv` preload -> `TEST_DB_DOTENV_FORBIDDEN`), and all unprefixed `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL`.

### 2.2 Credential-Loading Modes (Pick Exactly One)

#### Mode A — External Restricted Credential File (Recommended for Stage 1A Read-Only & Scripts)
Store outside the repository with Windows ACL restricted to the current user only, e.g.:
`%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg` *(note: NEVER name it `.env` or `.env.*`)*.

File contents (for Stage 1A read-only inspection, use **only** the read-only user `<prefix>.stage1_ro` — NEVER `<prefix>.root` and NEVER `chatzy-db` values):

```ini
CHATZY_TEST_DB_HOST=<public-endpoint-host-of-chatzy-step17b-test>
CHATZY_TEST_DB_PORT=4000
CHATZY_TEST_DB_USER=<cluster-prefix>.stage1_ro
CHATZY_TEST_DB_PASSWORD=<unique-password-distinct-from-backend-env>
CHATZY_TEST_DB_NAME=chatzy
CHATZY_TEST_DB_SSL=true
```

PowerShell attaches only `$env:CHATZY_TEST_ENV_FILE = "$env:LOCALAPPDATA\chatzy-stage1-isolated\step17b-ro.cfg"` alongside `CHATZY_DISPOSABLE_TEST_DB`, `CHATZY_TEST_DB_TARGET`, `NODE_ENV`, and `MATCHMAKING_ENABLED` (with all inline `CHATZY_TEST_DB_HOST/PORT/USER/PASSWORD/NAME/SSL` and `DB_*` cleared from `$env:`).

#### Mode B — Ephemeral Memory-Only Shell Variables (No Password Written to Disk)
Prompt masked password at runtime (`Read-Host -AsSecureString`), set `$env:CHATZY_TEST_DB_HOST`, `$env:CHATZY_TEST_DB_PORT='4000'`, `$env:CHATZY_TEST_DB_USER`, `$env:CHATZY_TEST_DB_PASSWORD`, `$env:CHATZY_TEST_DB_NAME='chatzy'`, `$env:CHATZY_TEST_DB_SSL='true'`, ensure `CHATZY_TEST_ENV_FILE` / `DOTENV_CONFIG_PATH` / `DB_*` are removed, and clear all `CHATZY_TEST_*` variables from `$env:` immediately after the run.

*(Do NOT use PowerShell persistent `[Environment]::SetEnvironmentVariable(..., 'User')` for passwords, and do NOT print `Get-Content` of the credential file or `$env:CHATZY_TEST_DB_*` values into transcripts or terminals.)*

---

## 3. Verification That Protected Instance `chatzy-db` Cannot Be Selected

| Layer | Enforcement Mechanism | Protection Guarantee for `chatzy-db` | Residual Gap Requiring Human Check |
|---|---|---|---|
| **1. Path & `.env` Block** | `hasPathLikeDotenvName()` & `isInsideDirectory()` ([test-db-env.js:58-60,171-174](../../backend/src/test-db-env.js#L58-L60)) | Refuses `backend/.env` and any dot-prefixed or in-repo env file (`TEST_DB_DOTENV_FORBIDDEN`). | None if callers go through `test-db-env.js`. |
| **2. Implicit `dotenv` Disabled** | `NODE_OPTIONS` `dotenv` ban (`lines 246-248`) & `isolatedTestMode` ([config.js:5-12](../../backend/src/config.js#L5-L12)) | Prevents Node `-r dotenv/config` or `config.js` from silently loading `backend/.env` (`chatzy-db`). | Direct ad-hoc scripts must import `test-db-env.js` and avoid calling `dotenv.config()`. |
| **3. No Unprefixed `DB_*` Fallback** | `readInlineValues()` ([test-db-env.js:199-230](../../backend/src/test-db-env.js#L199-L230)) | Any unprefixed `DB_*` throws `TEST_DB_UNPREFIXED_FORBIDDEN`, `TEST_DB_CONFIG_AMBIGUOUS`, or `TEST_DB_CONFIG_CONFLICT`. | None for `resolveIsolatedTestDbConfig()` callers. |
| **4. In-Memory `backend/.env` Cross-Check** | `collectProtectedEnvData()` ([test-db-env.js:80-124,300-306](../../backend/src/test-db-env.js#L80-L124)) | Parses existing `.env*` in memory without printing secrets; rejects identical `DB_HOST` (`TEST_DB_PROTECTED_TARGET`), `DB_USER`, or any-length `DB_PASSWORD` (`TEST_DB_PROTECTED_CREDENTIALS`). | If `chatzy-db` had a distinct secondary CNAME/alias not written in `backend/.env`, host string check alone wouldn't see the alias; **AND** if `backend/.env` were empty/deleted, `protectedHostsChecked` would be `0`. The offline precheck asserts `targetProof.protectedHostsChecked >= 1 && targetProof.protectedUsersChecked >= 1`. |
| **5. Unforgeable Complete Proof** | `APPROVED_TARGET_PROOFS` `WeakMap` + `assertApprovedDisposableTargetProof(targetProof, db)` (`lines 338, 363-420`) | Requires exact registered `host`, `port`, `user`, `database='chatzy'`, and TLS `minVersion`/`rejectUnauthorized`/`verifyIdentity` (`TEST_DB_TARGET_MISMATCH`). | Explicitly marks `ownershipVerifiedExternally: false`; human operator must visually confirm in TiDB Cloud Console that the hostname belongs to `chatzy-step17b-test` (`ap-southeast-1`) and NOT `chatzy-db`. |

---

## 4. Identity & Schema-Discovery Procedure (`chatzy-step17b-test`, Read-Only)

Execute strictly **0 DML writes** and **0 DDL statements** across two sequential substeps when authorized:

### Substep 4A — Cloud Console Visual Verification *(0 local DB connections)*
In the TiDB Cloud Console for instance **`chatzy-step17b-test`**:
1. Confirm **Cluster Name** = `chatzy-step17b-test` (distinct from `chatzy-db`).
2. Confirm **Region** = `AWS Asia Pacific (Singapore) (ap-southeast-1)` and **Public Endpoint** enabled.
3. Verify **Billing / Quota:** `$0` USD Spending Limit configured (recommended) and organization free Starter headroom (`< 5` Starter instances, unused monthly RUs).
4. In **Connect** dialog / **Overview**, copy the public gateway host (for example `[REDACTED_GATEWAY_HOST]`) and exact tenant prefix `<cluster-prefix>`. Do NOT copy or reuse credentials from `chatzy-db`.
5. Check **Databases / SQL Editor** visually: record whether database `chatzy` already exists or only `test` exists, and confirm **`0` user rows / empty state**.
6. Create the separate **read-only user `<cluster-prefix>.stage1_ro`** (Section 7) with a new unique password, and save its credentials into Mode A (`%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg`).

### Substep 4B — Local Sanitized Read-Only Discovery Probe *(Authorized Stage 1A-Connect Only)*
When separately authorized, run the PowerShell probe in Section 8.4. It:
1. Calls `resolveIsolatedTestDbConfig()` and `assertApprovedDisposableTargetProof(isolated.targetProof, isolated.db)` FIRST (enforcing every `chatzy-db` block, `protectedHostsChecked >= 1`, `protectedUsersChecked >= 1`, and complete TLS proof).
2. Connects with `const { database: _omitDefaultDb, ...discoveryConfig } = isolated.db;` (`connectTimeout: 30000`) so handshake succeeds **even if `chatzy` does not yet exist** (avoiding premature `ER_BAD_DB_ERROR`).
3. Inspects live `connection.connection.stream` (`encrypted === true`, `authorized === true`, `getProtocol()`, `getCipher()`, peer cert issuer & SAN match — zero private keys/passwords logged).
4. Runs strictly read-only metadata/precheck statements (`timeout: 15000`, `<= 8 + presentTableCount` queries total, zero `INSERT`/`UPDATE`/`DELETE`/`CREATE`/`DROP`/`ALTER`):
   - `SELECT CURRENT_USER() AS current_user_val, DATABASE() AS selected_db, VERSION() AS engine_version, @@version_comment AS engine_comment, CONNECTION_ID() AS conn_id`
   - `SHOW VARIABLES WHERE Variable_name IN ('tidb_txn_mode', 'transaction_isolation', 'lower_case_table_names')`
   - `SHOW COLLATION LIKE 'ascii_bin'`
   - `SHOW DATABASES`
   - If `chatzy` is present in `SHOW DATABASES`:
     - `SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = 'chatzy'`
     - `SHOW TABLES FROM \`chatzy\``
     - For each table in `chatzy` (using validated identifier check): `SELECT EXISTS(SELECT 1 FROM \`chatzy\`.\`<table>\` LIMIT 1) AS has_rows` + `SHOW COLUMNS FROM \`chatzy\`.\`<table>\``
   - **Also verify non-system non-`chatzy` databases:** report names of any non-system databases (`!= information_schema/performance_schema/mysql/metrics_schema/sys`) and `SHOW TABLES` count on `test` (`0` tables expected).
5. **Hard Stop Conditions:** Abort any progression immediately if `engine_version` is not TiDB, `tidb_txn_mode !== 'pessimistic'`, `ascii_bin` is absent, TLS stream check fails, unexpected non-empty tables/rows exist, or `chatzy-db` host/user checks (`protectedHostsChecked < 1`) fail.

---

## 5. Separately Authorized Procedure for Creating Database `chatzy` *(If Absent)*

Creating database `chatzy` is **DDL** (`0` app tables, `0` DML rows) and **requires separate explicit authorization (Gate 1A-DB)** *after* Section 4 confirms:
- Host & cluster identity belong strictly to `chatzy-step17b-test` (`ap-southeast-1`),
- `tidb_txn_mode = pessimistic` and `ascii_bin` are supported, and
- `chatzy` does **not** exist yet (`SHOW DATABASES` lacks `'chatzy'`).

### Rules for Creating `chatzy`
1. **Do NOT grant global `*.*` `CREATE` / DDL permissions to `<prefix>.stage1_ro` or later runtime `DML` credentials.**
2. **Preferred Execution Path — TiDB Cloud Console SQL Editor (`chatzy-step17b-test`):**
   Execute only this single idempotent DDL statement under the authorized Console admin session, followed by verification:
   ```sql
   CREATE DATABASE IF NOT EXISTS `chatzy`
     CHARACTER SET utf8mb4
     COLLATE utf8mb4_bin;

   SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME
   FROM INFORMATION_SCHEMA.SCHEMATA
   WHERE SCHEMA_NAME = 'chatzy';

   SHOW TABLES FROM `chatzy`;
   ```
   - Expected: `SCHEMA_NAME = 'chatzy'`, `DEFAULT_CHARACTER_SET_NAME = 'utf8mb4'`, `DEFAULT_COLLATION_NAME = 'utf8mb4_bin'`, and `SHOW TABLES FROM chatzy` returns **`0` rows** (matching blank state required by `bootstrap-phase0.js`).
   - *Note:* Explicit column-level `CHAR(36) CHARACTER SET ascii COLLATE ascii_bin` in `migrations/002_matchmaking_safety.sql` (`schema.sql:41`) works identically inside `utf8mb4` databases (`latency-diagnostic.test.js:32` expects `collation: 'utf8mb4_bin'`).
3. **Post-Creation Verification (`database: 'chatzy'` Direct Check):**
   Once `chatzy` exists (either already present or created via Gate 1A-DB), run the Section 8.5 PowerShell check passing `isolated.db` **with** `database: 'chatzy'` intact to prove `SELECT DATABASE() AS selected_db` resolves `'chatzy'` using `<prefix>.stage1_ro` and verified TLS before requesting Gate B1 (`db:bootstrap:phase0`).

---

## 6. TLS CA Verification & Hostname Verification Requirements

Inspected directly in [test-db-env.js:313](../../backend/src/test-db-env.js#L313), [config.js:89](../../backend/src/config.js#L89), [database-preflight.js:29-40](../../backend/src/matchmaking/database-preflight.js#L29-L40), and installed `mysql2@3.12.0` [connection.js:424-476](../../backend/node_modules/mysql2/lib/base/connection.js#L424-L476):

1. **Driver SSL Option Object (Hard-Enforced):**
   ```js
   { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }
   ```
2. **CA Verification:**
   - Setting `rejectUnauthorized: true` forces Node's TLS stack (`Tls.connect({ rejectUnauthorized: true, requestCert: true })`) to validate the server certificate chain against Node's bundled Mozilla root CA store (`rootCertificates: 144` checked locally on Node `v25.6.1`, OpenSSL `3.5.5`, containing `ISRG Root X1`).
   - Official PingCAP TiDB Cloud Starter documentation states public endpoints use an independent trusted third-party CA so a custom `ca` file is normally unnecessary in Node.js — however, **actual chain acceptance by this Windows host against `chatzy-step17b-test`'s Singapore gateway certificate remains unverified until the first authorized connection**.
3. **Hostname Verification & TLS SNI:**
   - Because `CHATZY_TEST_DB_HOST` is a DNS hostname (not an IP address), `mysql2` (`connection.js:431-433, 459`) automatically sets TLS SNI `servername = host` (required by TiDB Cloud Starter's multi-tenant public gateway).
   - `verifyIdentity: true` configures `checkServerIdentity: Tls.checkServerIdentity` and runs an explicit post-handshake `Tls.checkServerIdentity(servername, peerCert)` check (`connection.js:464-475`) to verify SAN/CN DNS hostname match (`*.ap-southeast-1.prod.aws.tidbcloud.com` or exact SAN).
4. **Post-Connect Application Assertions Required:**
   - Check `connection?.connection?.stream?.encrypted === true && connection?.connection?.stream?.authorized === true`.
   - Record negotiated `getProtocol()` (expect `TLSv1.3` or `TLSv1.2`).
5. **Failure Policy (Fail Closed):**
   - Never set `DB_SSL=false`, `CHATZY_TEST_DB_SSL=false`, `rejectUnauthorized: false`, `verifyIdentity: false`, or `NODE_TLS_REJECT_UNAUTHORIZED=0`.
   - If certificate chain verification fails locally on Node `v25.6.1`, inspect `getPeerCertificate(true)` metadata (issuer/subject — zero secrets) cleanly via authorized diagnostic and provide the legitimate issuer root CA via Node's `NODE_EXTRA_CA_CERTS` (Wait: note `resolveIsolatedTestDbConfig()` and `config.js` do not disable `NODE_EXTRA_CA_CERTS`, though certificate mismatch/unknown root must be treated as a **STOP / Blocker** for operator investigation rather than loosening `rejectUnauthorized`).

---

## 7. Minimum Database Privileges: Read-Only Inspection vs Later Bootstrap

*(Verify exact tenant username prefix syntax `<cluster-prefix>.<name>` and SQL `GRANT` behavior in the `chatzy-step17b-test` TiDB Cloud Console.)*

| Role / User | Applicable Gate | Exact Minimum Privileges Needed | Explicitly Prohibited Privileges |
|---|---|---|---|
| **Read-Only Discovery (`<prefix>.stage1_ro`)** | **Stage 1A Connection Check** | Global: `USAGE`, `SHOW DATABASES` *(if Starter allows global `SHOW DATABASES` to detect whether `chatzy` exists before `chatzy` is created)*; Schema: `SELECT`, `SHOW VIEW` on `chatzy.*` (`REQUIRE SSL`). *If `chatzy` already exists and global `SHOW DATABASES` is omitted:* `SELECT`, `SHOW VIEW` strictly on `chatzy.*` only. | `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `INDEX`, `CREATE USER`, `GRANT OPTION`, `FILE`, `SUPER`, `*.*` writes/DDL. |
| **Stage 1B Diagnostic (`<prefix>.diag_ro_lock`)** *(Later Gate 1B)* | **Stage 1B (`database-latency.js`)** | `SELECT`, `SHOW VIEW` on `chatzy.*` + transactional `BEGIN PESSIMISTIC`, `SELECT ... FOR UPDATE`, `ROLLBACK` (`SELECT` covers `FOR UPDATE` locking reads; `SHOW CREATE TABLE` covered by `SHOW VIEW` + `SELECT`). Check in Stage 1A/1B whether `INFORMATION_SCHEMA.SLOW_QUERY` is visible without `PROCESS` (`UNKNOWN`; script works either way). | Same prohibitions (`0` DML writes, `0` DDL, `0` `COMMIT` on app data). |
| **Temporary DDL Bootstrap (`<prefix>.stage1_ddl`)** *(Later Gate B1 & 1D)* | **Gate B1 (`db:bootstrap:phase0`)** & **Stage 1D (`db:migrate:sessions`, `db:migrate:safety -- --ddl-only`)** | On `chatzy.*` **only**: `SELECT`, `CREATE`, `INDEX`, `SHOW VIEW` (`REQUIRE SSL`). Note `CREATE DATABASE` for `chatzy` itself is kept separate in Console / Gate 1A-DB so `<prefix>.stage1_ddl` never holds `*.*` creation rights. **Drop or revoke DDL grants immediately after Stage 1D passes.** | `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `TRUNCATE`, `REFERENCES`, `CREATE USER`, `GRANT OPTION`, `SUPER`, `*.*`. |

---

## 8. Exact Windows PowerShell Commands *(Preparation Only — DO NOT Execute Database Commands Now)*

*(All commands target Windows PowerShell 5.1 from `<repo-root>` using `;` instead of `&&`.)*

### 8.1 Offline Pre-Check (Safe Locally — `0` DB Connections, `0` Secrets Printed)

```powershell
# Verify clean repository preservation and zero stranded fixture manifests
git branch --show-current
git rev-parse HEAD
git diff --cached --name-only
Get-ChildItem -Path $env:TEMP -Filter "chatzy-*fixtures*.json" -ErrorAction SilentlyContinue
```

### 8.2 Initialize Restricted Isolated Credential Directory & Mode A Template *(Local Disk Only — Fill Real Read-Only Creds Only When Provisioned)*

```powershell
# 1. Create restricted folder strictly outside <repo-root>
$isoDir = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated'
New-Item -ItemType Directory -Path $isoDir -Force | Out-Null
icacls $isoDir /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null

# 2. Create template file (NOTE: basename MUST NOT start with ".env")
$roEnvFile = Join-Path $isoDir 'step17b-ro.cfg'
@'
CHATZY_TEST_DB_HOST=<gateway-host-for-chatzy-step17b-test>
CHATZY_TEST_DB_PORT=4000
CHATZY_TEST_DB_USER=<cluster-prefix>.stage1_ro
CHATZY_TEST_DB_PASSWORD=<unique-password-never-in-backend-env>
CHATZY_TEST_DB_NAME=chatzy
CHATZY_TEST_DB_SSL=true
'@ | Set-Content -Path $roEnvFile -Encoding ASCII

icacls $roEnvFile /inheritance:r /grant:r "$($env:USERNAME):F" | Out-Null
```

### 8.3 Offline Isolation Dry-Run Check *(Safe After Filling `step17b-ro.cfg` — `0` Network Connections)*

Proves `resolveIsolatedTestDbConfig()` accepts `step17b-ro.cfg`, loads `backend/.env` in memory to confirm **zero host/user/password overlap with `chatzy-db`**, enforces M1 proof completeness, and prints zero secrets:

```powershell
# Clear any stale DB_* or inline CHATZY_TEST_* vars first
foreach ($k in 'HOST','PORT','USER','PASSWORD','NAME','SSL') {
  Remove-Item "Env:DB_$k" -ErrorAction SilentlyContinue
  Remove-Item "Env:CHATZY_TEST_DB_$k" -ErrorAction SilentlyContinue
}
Remove-Item Env:DOTENV_CONFIG_PATH -ErrorAction SilentlyContinue
Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue

$env:NODE_ENV = 'development'
$env:MATCHMAKING_ENABLED = 'false'
$env:CHATZY_DISPOSABLE_TEST_DB = '1'
$env:CHATZY_TEST_DB_TARGET = '<gateway-host-for-chatzy-step17b-test>'
$env:CHATZY_TEST_ENV_FILE = Join-Path $env:LOCALAPPDATA 'chatzy-stage1-isolated\step17b-ro.cfg'

@'
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof } from './backend/src/test-db-env.js';

const iso = resolveIsolatedTestDbConfig();
assertApprovedDisposableTargetProof(iso.targetProof, iso.db);
if (iso.targetProof.protectedHostsChecked < 1 || iso.targetProof.protectedUsersChecked < 1) {
  throw new Error('Protected backend/.env baseline was not inspected cleanly.');
}
console.info(JSON.stringify({
  offlineIsolationCheck: 'PASS',
  source: iso.source,
  database: iso.db.database,
  port: iso.db.port,
  sslConfigured: Boolean(iso.db.ssl?.rejectUnauthorized && iso.db.ssl?.verifyIdentity),
  protectedHostsChecked: iso.targetProof.protectedHostsChecked,
  protectedUsersChecked: iso.targetProof.protectedUsersChecked,
  ownershipVerifiedExternally: iso.targetProof.ownershipVerifiedExternally
}));
'@ | node --input-type=module -
```

### 8.4 Read-Only Identity & Schema-Discovery Probe *(SEPARATELY AUTHORIZED — DO NOT RUN UNTIL APPROVED)*

Executes strictly read-only SQL (`<= 8` metadata queries plus `EXISTS(... LIMIT 1)` on any present `chatzy` tables; **`0` DDL, `0` DML**), connecting without forcing default `database: 'chatzy'` until existence is confirmed:

```powershell
# Requires same clean env setup as Section 8.3 (with CHATZY_TEST_DB_USER = <prefix>.stage1_ro)
@'
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof } from './backend/src/test-db-env.js';
import mysql from './backend/node_modules/mysql2/promise.js';

const iso = resolveIsolatedTestDbConfig();
assertApprovedDisposableTargetProof(iso.targetProof, iso.db);
if (iso.targetProof.protectedHostsChecked < 1 || iso.targetProof.protectedUsersChecked < 1) {
  throw new Error('Protected backend/.env baseline was not inspected cleanly.');
}

// Omit default database during initial discovery so absent `chatzy` does not throw ER_BAD_DB_ERROR before inspection.
const { database: _expectedDb, ...discoveryDb } = iso.db;
const conn = await mysql.createConnection({ ...discoveryDb, connectTimeout: 30000 });
const query = (sql, values = []) => conn.query({ sql, timeout: 15000 }, values);

try {
  const stream = conn?.connection?.stream;
  if (stream?.encrypted !== true || stream?.authorized !== true) {
    throw new Error('TLS_NOT_VERIFIED');
  }
  const tlsProtocol = typeof stream.getProtocol === 'function' ? stream.getProtocol() : null;
  const tlsCipher = typeof stream.getCipher === 'function' ? stream.getCipher()?.name || null : null;
  const cert = typeof stream.getPeerCertificate === 'function' ? stream.getPeerCertificate(false) : null;

  const [[idRow]] = await query('SELECT DATABASE() AS selected_db, VERSION() AS engine_version, @@version_comment AS engine_comment, CONNECTION_ID() AS conn_id');
  const [vars] = await query("SHOW VARIABLES WHERE Variable_name IN ('tidb_txn_mode','transaction_isolation','lower_case_table_names')");
  const [coll] = await query("SHOW COLLATION LIKE 'ascii_bin'");
  const [dbs] = await query('SHOW DATABASES');
  const databases = dbs.map(r => Object.values(r)[0]);
  const chatzyExists = databases.includes('chatzy');
  const testTableCount = databases.includes('test') ? (await query('SHOW TABLES FROM `test`'))[0].length : null;

  let chatzySchema = null;
  let chatzyTables = [];
  const tableState = {};
  if (chatzyExists) {
    const [sch] = await query("SELECT SCHEMA_NAME, DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME='chatzy'");
    chatzySchema = sch[0] || null;
    const [tbls] = await query('SHOW TABLES FROM `chatzy`');
    chatzyTables = tbls.map(r => Object.values(r)[0]);
    for (const t of chatzyTables) {
      if (!/^[a-zA-Z0-9_]+$/.test(t)) throw new Error('Unexpected table identifier.');
      const [[existsRow]] = await query('SELECT EXISTS(SELECT 1 FROM `chatzy`.`' + t + '` LIMIT 1) AS has_rows');
      tableState[t] = { hasRows: Number(existsRow?.has_rows) === 1 };
    }
  }

  console.info(JSON.stringify({
    discoveryResult: 'PASS',
    tls: {
      encrypted: stream.encrypted,
      authorized: stream.authorized,
      protocol: tlsProtocol,
      cipher: tlsCipher,
      certIssuerO: cert?.issuer?.O || null,
      certSubjectCN: cert?.subject?.CN || null
    },
    engineVersion: idRow.engine_version,
    engineComment: idRow.engine_comment,
    sysVars: Object.fromEntries(vars.map(v => [v.Variable_name, v.Value])),
    asciiBinAvailable: coll.length > 0,
    visibleNonSystemDatabases: databases.filter(d => !['information_schema', 'performance_schema', 'mysql', 'metrics_schema', 'sys'].includes(d.toLowerCase())),
    testTableCount,
    chatzyExists,
    chatzySchema,
    chatzyTables,
    tableState,
    protectedHostsChecked: iso.targetProof.protectedHostsChecked
  }));
} finally {
  conn?.destroy?.();
}
'@ | node --input-type=module -
```

### 8.5 Direct `database: 'chatzy'` Read-Only Handshake Check *(Run AFTER `chatzy` Exists)*

Confirms normal `isolated.db` connectivity (`SELECT DATABASE() = 'chatzy'`) needed by `db:bootstrap:phase0`, migrations, and diagnostics:

```powershell
@'
import { resolveIsolatedTestDbConfig, assertApprovedDisposableTargetProof } from './backend/src/test-db-env.js';
import mysql from './backend/node_modules/mysql2/promise.js';

const iso = resolveIsolatedTestDbConfig();
assertApprovedDisposableTargetProof(iso.targetProof, iso.db);
const conn = await mysql.createConnection({ ...iso.db, connectTimeout: 30000 });
try {
  const stream = conn?.connection?.stream;
  if (stream?.encrypted !== true || stream?.authorized !== true) throw new Error('TLS_NOT_VERIFIED');
  const [[row]] = await conn.query({ sql: 'SELECT DATABASE() AS selected_db, VERSION() AS engine_version', timeout: 15000 });
  const [tables] = await conn.query({ sql: 'SHOW TABLES', timeout: 15000 });
  console.info(JSON.stringify({ chatzyDirectHandshake: 'PASS', selectedDb: row.selected_db, engineVersion: row.engine_version, tableCount: tables.length, tlsProtocol: stream.getProtocol?.() || null }));
} finally {
  conn?.destroy?.();
}
'@ | node --input-type=module -
```

### 8.6 Clean Shell Session Variable Cleanup *(Run After Completing Probe)*

```powershell
foreach ($k in 'HOST','PORT','USER','PASSWORD','NAME','SSL','TARGET') {
  Remove-Item "Env:CHATZY_TEST_DB_$k" -ErrorAction SilentlyContinue
  Remove-Item "Env:DB_$k" -ErrorAction SilentlyContinue
}
Remove-Item Env:CHATZY_DISPOSABLE_TEST_DB -ErrorAction SilentlyContinue
Remove-Item Env:CHATZY_TEST_ENV_FILE -ErrorAction SilentlyContinue
Remove-Item Env:CHATZY_BOOTSTRAP_EMPTY_DB -ErrorAction SilentlyContinue
Remove-Item Env:CHATZY_LATENCY_DIAGNOSTIC -ErrorAction SilentlyContinue
```

---

## 9. Explicit Blockers Before First Connection to `chatzy-step17b-test`

Do not attempt any network connection to `chatzy-step17b-test` until every item below is cleared:

1. **No Live Connection Authorization Granted Yet:** This task covers offline preparation only; explicit operator approval is required separately for **Substep 4B (Read-Only Connection & Discovery)** and, if needed, **Gate 1A-DB (`CREATE DATABASE chatzy`)**.
2. **External Endpoint, Billing Cap & Credential Setup Unverified in TiDB Cloud Console (`Substep 4A`):**
   - Exact public gateway hostname for `chatzy-step17b-test` (`ap-southeast-1`) and tenant username prefix (`<cluster-prefix>`) must be obtained from Console.
   - Spending Limit (`$0 USD` free quota recommended) / org free Starter count (`< 5`) / RU headroom must be verified in Console before connecting.
   - Dedicated read-only account `<prefix>.stage1_ro` (never `<prefix>.root` and never `chatzy-db` credentials) must be created and written to `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg` (`Mode A`).
3. **Database `chatzy` Existence Unknown (Potential `ER_BAD_DB_ERROR` Trap):**
   - Existing codebase helpers (`resolveIsolatedTestDbConfig`, `bootstrap-phase0.js`, `database-preflight.js`, `config.js`) all fail unless database `chatzy` already exists.
   - If Substep 4A/4B finds `chatzy` absent, **Gate 1A-DB (`CREATE DATABASE IF NOT EXISTS chatzy`)** must be separately authorized and executed before Section 8.5 or `db:bootstrap:phase0`.
4. **Live Cluster Privilege & TLS Chain Unknowns (`Verify on First Read-Only Connect`):**
   - Unverified on the live cluster: whether `<prefix>.stage1_ro` sees `chatzy` cleanly via `SHOW DATABASES` before/after schema grants (`USAGE` vs `SHOW DATABASES` vs `GRANT ... ON chatzy.*`), whether custom roles can read `INFORMATION_SCHEMA.SLOW_QUERY` without `PROCESS`, and whether Windows Node `v25.6.1` CA store verifies `chatzy-step17b-test`'s exact certificate issuer without `NODE_EXTRA_CA_CERTS`.
5. **Post-Connection Readiness Sequence Remains Gated:**
   - Even after read-only inspection and empty `chatzy` creation succeed, **Gate B1** (`db:bootstrap:phase0`) and **Stage 1D** (`db:migrate:sessions`, `db:migrate:safety -- --ddl-only`) remain separately gated prerequisites before Stage 1B (`database-latency.js`) or Stage 1C (`db:preflight:safety`) can execute.
