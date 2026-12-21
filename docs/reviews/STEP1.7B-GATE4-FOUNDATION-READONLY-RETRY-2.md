# chatZy — Step 1.7B Gate 4: Authorized Read-Only Preflight Retry-2 Report

- **Date:** `2026-12-20` (`2026-12-20T03:48:25.914Z` / `09:18:25+05:30`)
- **Branch:** `feature/phase1-step1.6`
- **Target Scope:** Disposable TiDB Cloud Starter instance `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`)
- **Credential Used:** `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg` (`.stage1_ro` only; `.stage1_dml` was not opened or used to connect)
- **Confirmed Network Update:** Public IPv4 firewall allowlist includes `[REDACTED_IP_ADDRESS]/32` on `chatzy-step17b-test`
- **Execution Mode:** **Single authorized read-only connection attempt (`1` attempt, `0` retries)** — zero `INSERT`/`UPDATE`/`DELETE`/`DDL`, zero migrations/cleanup, zero Foundation live tests, zero edits to source code, `.env`, firewall rules, grants, schemas, or production deadlines/admission settings, and zero access to protected `chatzy-db`.

---

## Final Status

**`FOUNDATION_READONLY_PASS`**

After adding `[REDACTED_IP_ADDRESS]/32` to `chatzy-step17b-test`'s firewall allowlist, the single authorized `.stage1_ro` preflight passed Gate 0 target isolation, established a verified `TLSv1.3` connection (`chatzy`, `8.0.11-TiDB-v8.5.3-serverless`), confirmed all six application tables exist with **`0` rows** (`0` student records), verified `.stage1_ro`'s own least-privilege read-only grants, attempted read-only `.stage1_dml` grant lookup (blocked by TiDB cross-account access rules as expected for `.stage1_ro`), and verified **`0` unresolved recovery manifests** both before and afterward.

*(Note before live `test:foundation:live` authorization: TiDB blocked `.stage1_ro` from reading `.stage1_dml` grants (`errno: 1044` on database `mysql`, `0` rows returned from `INFORMATION_SCHEMA`). Confirm `.stage1_dml` privileges in the TiDB Cloud Console or via a separate authorized read-only `SHOW GRANTS FOR CURRENT_USER()` on `.stage1_dml` if fresh non-historical grant confirmation is required prior to running Foundation live tests.)*

---

## 1. Gate 0 Isolation & Recovery Manifest Verification

- **Recovery Manifests Before Run (`assertNoFixtureRecovery(os.tmpdir())`):** **PASS** — `clean: true`, `count: 0` unresolved `chatzy-*fixtures*.json` files in `%TEMP%`.
- **Gate 0 Isolation (`resolveIsolatedTestDbConfig()` + `assertApprovedDisposableTargetProof()` on `step17b-ro.cfg`):** **PASS**
  - `expectedGatewayMatched`: `true` (`[REDACTED_GATEWAY_HOST]`)
  - `accountRole`: `stage1_ro`
  - `port`: `4000`
  - `database`: `chatzy`
  - `sslStrict`: `true` (`minVersion: 'TLSv1.2'`, `rejectUnauthorized: true`, `verifyIdentity: true`)
  - `sharedGatewayMatched`: `true`
  - `tenantPrefixConfirmed`: `true`
  - `protectedHostsChecked`: `1`, `protectedUsersChecked`: `1`, `ownershipVerifiedExternally`: `false`
- **Recovery Manifests Afterward:** **PASS** — `clean: true`, `count: 0` unresolved `chatzy-*fixtures*.json` files in `%TEMP%`.

---

## 2. Single Connection, TLS & Schema Verification

- **Connection Attempts:** `1` (`0` retries; `connected: true`, `failure: null`)
- **TLS Verification (`verifiedConnection()`, [database-preflight.js:28-43](../../backend/src/matchmaking/database-preflight.js#L28-L43)):**
  - `tlsProtocol`: **`TLSv1.3`**
  - `tlsEncrypted`: **`true`**
  - `tlsAuthorized`: **`true`** (CA certificate and hostname identity verified)
- **Server Identity:**
  - `database`: **`chatzy`**
  - `engineVersion`: **`8.0.11-TiDB-v8.5.3-serverless`**
- **Schema Completeness (`SHOW TABLES`):** Exact 6 expected tables found:
  - `auth_sessions`, `matches`, `user_blocks`, `user_reports`, `users`, `verification_otps`

---

## 3. Six-Table Row Counts & Precheck Emptiness Verification

- **`PRECHECK_SQL` (`verifyEmptyDatabaseRows`):** `ok: true`, `invalidStructure: false`, `nonEmptyTables: []`

| Application Table | Live `SELECT COUNT(*)` Result |
|---|---:|
| `users` | **`0`** |
| `verification_otps` | **`0`** |
| `auth_sessions` | **`0`** |
| `matches` | **`0`** |
| `user_blocks` | **`0`** |
| `user_reports` | **`0`** |

---

## 4. Read-Only Grant Inspection Results (Secrets & Prefix Redacted)

| Query Executed (`.stage1_ro` Session) | Outcome | Sanitized Result |
|---|---|---|
| `SHOW GRANTS FOR CURRENT_USER()` | **OK** | ``GRANT USAGE ON *.* TO '<redacted>'@'%'``; ``GRANT SELECT,SHOW VIEW ON `chatzy`.* TO '<redacted>'@'%'`` |
| `SHOW GRANTS FOR '<prefix>.stage1_dml'` | **Denied (`1044` / `42000`)** | `ER_DBACCESS_DENIED_ERROR`: `"Access denied for user '<redacted>'@'%' to database 'mysql'"` *(expected for least-privilege `.stage1_ro`)* |
| `SHOW GRANTS FOR '<prefix>.stage1_dml'@'%'` | **Denied (`1044` / `42000`)** | `ER_DBACCESS_DENIED_ERROR`: `"Access denied for user '<redacted>'@'%' to database 'mysql'"` |
| `INFORMATION_SCHEMA.SCHEMA_PRIVILEGES` (`TABLE_SCHEMA = 'chatzy'`) | **OK (`0` rows)** | `rows: []` *(cross-account privileges not exposed to `.stage1_ro`)* |
| `INFORMATION_SCHEMA.TABLE_PRIVILEGES` (`TABLE_SCHEMA = 'chatzy'`) | **OK (`0` rows)** | `rows: []` *(cross-account privileges not exposed to `.stage1_ro`)* |
| `INFORMATION_SCHEMA.USER_PRIVILEGES` | **OK (`1` row)** | `[{ grantee: "'<redacted>'@'%'", privilege: "USAGE" }]` |

### Remaining Non-`.stage1_ro` Confirmation Before `test:foundation:live`

- `.stage1_dml` holds the historical Stage 5 verified least-privilege grants ([STEP1.7B-STAGE5-EXECUTION-REPORT.md:14](STEP1.7B-STAGE5-EXECUTION-REPORT.md#L14): `SELECT`/`SHOW VIEW` on `chatzy.*` plus `INSERT, UPDATE, DELETE` on the 6 tables), which `.stage1_ro` cannot re-read across accounts (`errno: 1044`). If fresh verification of `.stage1_dml` grants is required before running Gate 4 Foundation live tests, verify via the TiDB Cloud Console Security UI or authorize a separate `0`-DML read-only `SHOW GRANTS FOR CURRENT_USER()` check on `.stage1_dml`.
