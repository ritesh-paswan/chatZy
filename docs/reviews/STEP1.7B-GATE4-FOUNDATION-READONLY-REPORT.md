# chatZy — Step 1.7B Gate 4: Authorized Read-Only Foundation Preflight Report

- **Date:** 2026-12-20
- **Branch:** `feature/phase1-step1.6`
- **Target:** Disposable TiDB Cloud Starter instance `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`)
- **Credential Used:** `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg` (`.stage1_ro` only)
- **Strict Restrictions Preserved:** Zero access to protected `chatzy-db`; zero `INSERT`, `UPDATE`, `DELETE`, `DDL`, migrations, cleanup, or live workload tests executed; zero edits to source code, `.env`, grants, schemas, production deadlines, or admission controls; zero automatic retries executed.

---

## Final Preflight Status

**`FOUNDATION_READONLY_NOT_READY`**

The single authorized read-only connection attempt via `.stage1_ro` (`verifiedConnection()`) failed during MySQL/TiDB handshake/authentication with sanitized driver error **`ER_UNKNOWN_ERROR`** (`errno: 1105`, `sqlState: HY000`). No SQL queries executed against `chatzy-step17b-test`, so live row counts and live `.stage1_dml` grant inspection could not be observed.

---

## 1. Gate 0 Isolation, TLS & Manifest Verification Summary

| Check | Result | Verified Non-Secret Details |
|---|---|---|
| **Gate 0 Offline Check (`.stage1_ro` — `step17b-ro.cfg`)** | **PASS** *(Local)* | `accountRole: "stage1_ro"`, `expectedGatewayMatched: true`, `port: 4000`, `database: "chatzy"`, `sslStrict: true`, `sharedGatewayMatched: true`, `tenantPrefixConfirmed: true`, `protectedHostsChecked: 1`, `protectedUsersChecked: 1`, `ownershipVerifiedExternally: false`. |
| **Gate 0 Offline Check (`.stage1_dml` — `step17b-dml.cfg`)** | **PASS** *(Local)* | `accountRole: "stage1_dml"`, `expectedGatewayMatched: true`, `port: 4000`, `database: "chatzy"`, `sslStrict: true`, `sharedGatewayMatched: true`, `tenantPrefixConfirmed: true`, `protectedHostsChecked: 1`, `protectedUsersChecked: 1`, `ownershipVerifiedExternally: false`. |
| **Mandatory TLS Configuration** | **PASS** | `CHATZY_TEST_DB_SSL=true`, `ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }` passed into `verifiedConnection()`. |
| **Recovery Manifests (`%TEMP%`)** | **PASS** | `assertNoFixtureRecovery(os.tmpdir())` confirmed clean: **`0`** `chatzy-*fixtures*.json` unresolved recovery manifests. |
| **Protected Target (`chatzy-db` / `backend/.env`)** | **UNTOUCHED** | Excluded by Gate 0 shared-gateway prefix separation and distinct credentials; zero connections attempted to `chatzy-db`. |

---

## 2. Live `.stage1_ro` Read-Only Connection & SQL Inspection Outcome

- **Attempted Operation (`1` attempt, `0` retries):** `verifiedConnection(isolatedRo.db, { targetProof: isolatedRo.targetProof })` using `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg` (`stage1_ro`).
- **Connection Outcome:** `connected: false`
- **Sanitized Error:** `errorCode: "ER_UNKNOWN_ERROR"`, `errno: 1105`, `sqlState: "HY000"` (`database-preflight.js:31-42`).
- **Interpretation Note:** In TiDB Cloud Starter gateway handshakes, `errno 1105` / `HY000` commonly occurs when the public IP firewall allowlist blocks the workstation's current egress IP or on gateway/cluster rejection; raw non-sanitized message text was suppressed to prevent credential/host exposure and no automatic retry was performed.

### Table Row Counts (`6` Required Application Tables)

Because the `.stage1_ro` connection failed before reaching SQL execution, **current live row counts could not be queried**:

| Table | Fresh Live Row Count (`.stage1_ro`) | Last Prior Confirmed Baseline (`2026-12-19` `STAGE_5_PASS`) |
|---|---:|---:|
| `users` | **NOT QUERIED** *(blocked by `1105`)* | `0` *(historical)* |
| `verification_otps` | **NOT QUERIED** *(blocked by `1105`)* | `0` *(historical)* |
| `auth_sessions` | **NOT QUERIED** *(blocked by `1105`)* | `0` *(historical)* |
| `matches` | **NOT QUERIED** *(blocked by `1105`)* | `0` *(historical)* |
| `user_blocks` | **NOT QUERIED** *(blocked by `1105`)* | `0` *(historical)* |
| `user_reports` | **NOT QUERIED** *(blocked by `1105`)* | `0` *(historical)* |

### `.stage1_dml` Grant Verification Outcome

- **Live Grant Inspection Status:** **NOT VERIFIED** (`dmlGrantInspection: {}`, blocked because `.stage1_ro` could not establish a database session due to `errno: 1105`).
- *(Procedural Note: Even after connectivity is restored, read-only `.stage1_ro` queries such as `SHOW GRANTS FOR '<prefix>.stage1_dml'@'%'` or `INFORMATION_SCHEMA` privilege tables can only display `.stage1_dml` privileges if TiDB allows `.stage1_ro` to inspect other accounts; otherwise operator Console screenshot/output or an authorized `SHOW GRANTS FOR CURRENT_USER()` check on `.stage1_dml` is required.)*

---

## 3. Missing Confirmations & Required Actions Before Re-Attempting Read-Only Preflight

1. **Resolve TiDB Cloud Connectivity (`errno: 1105` / `HY000`) on `chatzy-step17b-test`:** Verify in TiDB Cloud Console for `chatzy-step17b-test` that the public IP firewall allowlist includes the current workstation egress IP and the cluster is active (do **not** alter `chatzy-db`).
2. **External Operator Verification of `chatzy-step17b-test` Identity, `$0` Limit & RU Quota:** Confirm TiDB Cloud Console `CHATZY_TEST_DB_TARGET`, `CHATZY_TEST_DB_TENANT_PREFIX`, active `$0` USD spend cap, and sufficient free RU headroom.
3. **Re-Authorize One Read-Only `.stage1_ro` Preflight Check (after firewall/cluster confirmation):** Re-run the `.stage1_ro` connection to record verified `TLS` protocol, fresh `0` row counts on all `6` tables (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`), and grant visibility status.
4. **Confirm `.stage1_dml` Least-Privilege Grants (`chatzy.*` read + DML on the `6` tables only, no DDL/admin):** Either confirm via `.stage1_ro` if TiDB permits `SHOW GRANTS` / `INFORMATION_SCHEMA` inspection, confirm in TiDB Cloud Console Security UI, or separately authorize a read-only `SHOW GRANTS FOR CURRENT_USER()` check via `.stage1_dml` (`0` DML/DDL).

---

**`FOUNDATION_READONLY_NOT_READY`**
