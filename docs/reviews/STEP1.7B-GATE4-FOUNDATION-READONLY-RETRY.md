# chatZy — Step 1.7B Gate 4: Authorized Read-Only Retry Report

- **Date:** `2026-12-20` (`2026-12-20T03:45:25.981Z` / `09:15:25+05:30`)
- **Branch:** `feature/phase1-step1.6`
- **Target Scope:** Disposable TiDB Cloud Starter instance `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`)
- **Credential Used:** `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg` (`.stage1_ro` only; `.stage1_dml` was not opened or used)
- **Execution Mode:** **Single authorized read-only connection attempt (`1` attempt, `0` retries)** — zero `INSERT`/`UPDATE`/`DELETE`/`DDL`, zero migrations/cleanup, zero Foundation live tests, zero edits to source code, `.env`, firewall rules, grants, schemas, or production deadlines/admission settings, and zero access to protected `chatzy-db`.

---

## Final Status

**`FOUNDATION_READONLY_NOT_READY`**

The single authorized `.stage1_ro` connection passed Gate 0 target isolation and reached TiDB Cloud Starter gateway `[REDACTED_GATEWAY_HOST]:4000` over IPv4, where cluster `[REDACTED_CLUSTER_ID]` (`chatzy-step17b-test`) rejected the MySQL handshake because the live observed public IPv4 egress address is **`[REDACTED_IP_ADDRESS]`**, which is not currently in the cluster's firewall allowlist (distinct from the allowlisted `[REDACTED_IP_ADDRESS]`).

---

## 1. Gate 0 Isolation & Manifest Verification

- **Fixture Recovery Manifest Check (`assertNoFixtureRecovery(os.tmpdir())`):** **PASS** — `manifests.clean = true`, `count = 0` unresolved `chatzy-*fixtures*.json` files in `%TEMP%`.
- **Gate 0 Isolation (`resolveIsolatedTestDbConfig()` + `assertApprovedDisposableTargetProof()` on `step17b-ro.cfg`):** **PASS**
  - `expectedGatewayMatched`: `true` (`[REDACTED_GATEWAY_HOST]`)
  - `accountRole`: `stage1_ro`
  - `port`: `4000`
  - `database`: `chatzy`
  - `sslStrict`: `true` (`minVersion: 'TLSv1.2'`, `rejectUnauthorized: true`, `verifyIdentity: true`)
  - `sharedGatewayMatched`: `true`
  - `tenantPrefixConfirmed`: `true`
  - `protectedHostsChecked`: `1`, `protectedUsersChecked`: `1`, `ownershipVerifiedExternally`: `false`

---

## 2. Single Connection Attempt & Exact Failure Stage

- **Attempt Count:** `1` (`0` retries)
- **Exact Failure Stage:** **`mysql_create_connection_handshake`** — failed inside `verifiedConnection()` -> `mysql.createConnection(toMysqlConnectionOptions(db, { connectTimeout: 30000 }))` ([database-preflight.js:31](../../backend/src/matchmaking/database-preflight.js#L31)) prior to TLS stream assertion (`L32-34`), `SELECT DATABASE()` identity verification (`L36`), row-count queries, or grant inspection.
- **Connection State:** `attempted: true`, `connected: false` (`0` SQL statements executed).
- **Sanitized Error Output (credentials, tenant prefix, passwords, and DSNs stripped):**
  - `errorCode`: **`ER_UNKNOWN_ERROR`**
  - `errno`: **`1105`**
  - `sqlState`: **`HY000`**
  - `fatal`: `null`
  - `sanitizedMessage`: `"Host '[REDACTED_IP_ADDRESS]' is not allowed to connect to your cluster '[REDACTED_CLUSTER_ID]'. See https://docs.pingcap.com/tidbcloud/configure-serverless-firewall-rules-for-public-endpoints"`
  - `sanitizedSqlMessage`: `"Host '[REDACTED_IP_ADDRESS]' is not allowed to connect to your cluster '[REDACTED_CLUSTER_ID]'. See https://docs.pingcap.com/tidbcloud/configure-serverless-firewall-rules-for-public-endpoints"`

---

## 3. Root Cause Resolved & Table / Grant Inspection Status

- **Exact Cause Proven:** Firewall public-IP mismatch caused by ISP/carrier NAT IPv4 rotation (or split egress between browser session and workstation TCP egress). TiDB Cloud gateway `[REDACTED_GATEWAY_HOST]` resolved cleanly over IPv4 (`[REDACTED_IP_ADDRESS]`), confirmed cluster `[REDACTED_CLUSTER_ID]` (`chatzy-step17b-test`) is reachable/active, and rejected `[REDACTED_IP_ADDRESS]` against an allowlist containing `[REDACTED_IP_ADDRESS]` (mirroring earlier NAT rotations on this host: `[REDACTED_IP_ADDRESS]` -> `[REDACTED_IP_ADDRESS]` -> `[REDACTED_IP_ADDRESS]`).
- **Six-Table Row Counts (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`):** **NOT QUERIED** (`rowCounts: {}` — session never established due to `errno: 1105` firewall block).
- **Read-Only Grant Inspection (`CURRENT_USER()`, `.stage1_dml`, `INFORMATION_SCHEMA`):** **NOT QUERIED** (blocked by `errno: 1105` prior to session establishment).

---

## 4. Required Next Action Before Re-Authorizing Preflight

1. **Update `chatzy-step17b-test` (`[REDACTED_CLUSTER_ID]`) Firewall Allowlist in TiDB Cloud Console:** Add **`[REDACTED_IP_ADDRESS]/32`** (or the current carrier NAT CIDR/IP range for this session) to `chatzy-step17b-test` only — do **not** modify `chatzy-db` or enable unconstrained open access permanently unless specifically authorized for a temporary test window. *(Note: because this connection uses dynamic/rotating carrier-NAT IPv4s, verify the workstation's active public IPv4 right before authorizing any retry.)*
2. **Re-Authorize One Bounded `.stage1_ro` Read-Only Check:** Once `[REDACTED_IP_ADDRESS]` (and/or current active egress CIDR) is allowlisted on `chatzy-step17b-test`, authorize one read-only `.stage1_ro` run to verify `TLSv1.3`, `0` rows across all 6 tables, and grant status before requesting Stage 4 / Gate 4 write authorization.
