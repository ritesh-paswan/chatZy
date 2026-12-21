# chatZy — Step 1.7B Gate 4 TiDB Connection Failure Diagnostic (`errno: 1105` / `HY000`)

- **Date:** `2026-12-20` (`09:05+05:30`)
- **Branch:** `feature/phase1-step1.6`
- **Target Scope:** Disposable TiDB Cloud Starter instance `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`) via `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg` (`.stage1_ro`)
- **Diagnostic Mode:** **Strictly offline static and local forensic inspection** (`0` live TiDB TCP/TLS retries, `0` SQL statements executed, `0` firewall/source/`.env`/grant/schema modifications, `0` access to protected `chatzy-db`, `0` exposed credentials or passwords)

---

## Executive Diagnosis

**Most likely cause: Either (A) Cluster Scale-to-Zero / Paused State or Quota Suspension on `chatzy-step17b-test` (cluster ID `[REDACTED_CLUSTER_ID]`), OR (B) Client Egress / Firewall Mismatch (such as dual-stack IPv6 egress bypassing an IPv4-only allowlist if `[REDACTED_GATEWAY_HOST]` resolves an `AAAA` record, a transient NAT IPv4 difference at `08:23:37 IST`, or the allowlist/Public Endpoint differing on cluster `[REDACTED_CLUSTER_ID]`).**

- **Local configuration, gateway hostname, port `4000`, TLS options, 15-character tenant prefix, and database name (`chatzy`) are verified valid and ruled out as root causes.** `step17b-ro.cfg` (`247` bytes, unmodified since `2026-12-11T01:50:41.758Z`) passed Gate 0 offline checks identically and successfully connected over `TLSv1.3` less than 24 hours earlier during Stage 5 (`2026-12-19T03:57:44Z`).
- **Gateway routing (`[REDACTED_GATEWAY_HOST]`) reached the MySQL protocol layer:** `ER_UNKNOWN_ERROR` (`errno: 1105`, `sqlState: HY000`) is a MySQL Server/Proxy ERR packet returned over the wire during `mysql.createConnection(...)` (`database-preflight.js:31`) — not a local socket failure (`ECONNREFUSED`/`ETIMEDOUT`) or local TLS certificate error (`HANDSHAKE_SSL_ERROR`/`TLS_NOT_VERIFIED`).
- **Exact server message gap:** Turn 73 (`2026-12-20T02:53:37Z` / `08:23:37 IST`) formatted the failure via `formatDbErrorFields()` (`test-db-env.js:685-694`), which deliberately strips `error.message` / `sqlMessage`. Unlike earlier local artifacts (`gate-b1-1105-diagnostic.json` and `stage2-firewall-blocker.json`), the exact server text behind the `2026-12-20` `1105` packet was suppressed and cannot be differentiated further without an authorized console check or single-shot diagnostic.

---

## 1. Sanitized Previous Connection Error & Historical Local Evidence

### 1.1 Turn 73 Read-Only Preflight Failure (`2026-12-20T02:53:37Z` / `08:23:37 IST`)

- **Trigger:** Read-only Gate 4 preflight ([STEP1.7B-GATE4-FOUNDATION-READONLY-REPORT.md](STEP1.7B-GATE4-FOUNDATION-READONLY-REPORT.md#L15-L36)) passed offline Gate 0 checks on both `.stage1_ro` (`step17b-ro.cfg`) and `.stage1_dml` (`step17b-dml.cfg`), confirmed `0` fixture recovery manifests in `%TEMP%`, and called `verifiedConnection(isolatedRo.db, { targetProof: isolatedRo.targetProof })` at [database-preflight.js:28-43](../../backend/src/matchmaking/database-preflight.js#L28-L43).
- **Exact failing call:** `mysql.createConnection(toMysqlConnectionOptions(db, { connectTimeout: 30000 }))` ([database-preflight.js:31](../../backend/src/matchmaking/database-preflight.js#L31)). Execution never reached the post-connect TLS stream assertion (`L32-34`) or first SQL statement (`SELECT DATABASE()`, `L36`).
- **Sanitized failure output recorded:**
  ```json
  {
    "connection": { "connected": false },
    "precheck": null,
    "rowCounts": {},
    "dmlGrantInspection": {},
    "connectionError": {
      "errorCode": "ER_UNKNOWN_ERROR",
      "errno": 1105,
      "sqlState": "HY000"
    }
  }
  ```
- **Why exact reason text was missing:** `formatDbErrorFields()` ([test-db-env.js:685-694](../../backend/src/test-db-env.js#L685-L694)) suppresses `error.message` and `sqlMessage` so raw hosts or credentials never print.

### 1.2 Earlier `errno: 1105 / HY000` Artifacts in `%LOCALAPPDATA%\chatzy-stage1-isolated`

Two preserved local files from earlier Step 1.7B runs confirm the exact `1105` proxy signature on cluster ID **`[REDACTED_CLUSTER_ID]`**:

| Artifact | Timestamp (UTC) | Stage | Observed Sanitized Proxy Error |
|---|---|---|---|
| Gate B1 initial `gate-b1-1105-diagnostic.json` *(transcript record prior to overwrite at `01:33:30Z`)* | `2026-12-11T01:18:09.694Z` | `connect_and_auth` (`.stage1_ddl`) | `ER_UNKNOWN_ERROR`, `errno: 1105`, `sqlState: "HY000"` — `"Host '[REDACTED_IP_ADDRESS]' is not allowed to connect to your cluster '[REDACTED_CLUSTER_ID]'. See https://docs.pingcap.com/tidbcloud/configure-serverless-firewall-rules-for-public-endpoints"` |
| Gate B1 final `gate-b1-1105-diagnostic.json` *(on disk after firewall update)* | `2026-12-11T01:33:30.400Z` | `diagnose-gate-b1` retry after IP update | `connect_and_auth: ok: true`, `TLSv1.3` (`authorized: true`), `databaseName: "chatzy"`, `stage1_ddl` grants verified |
| `stage2-firewall-blocker.json` *(on disk)* | `2026-12-11T12:47:55.354Z` | `Stage 2 live preflight connect` (`.stage1_dml`) | `ER_UNKNOWN_ERROR`, `errno: 1105`, `sqlState: "HY000"` — `"Host '[REDACTED_IP_ADDRESS]' is not allowed to connect to your cluster '[REDACTED_CLUSTER_ID]'. See https://docs.pingcap.com/tidbcloud/configure-serverless-firewall-rules-for-public-endpoints"` |

**Key timeline observation:** `[REDACTED_IP_ADDRESS]` was the workstation IPv4 on `2026-12-11` (`01:18Z`), rotated to `[REDACTED_IP_ADDRESS]` by `12:47Z`, and `.stage1_ro` (`step17b-ro.cfg`) later connected cleanly over `TLSv1.3` on **`2026-12-19`** ([STEP1.7B-STAGE5-EXECUTION-REPORT.md:57-59](STEP1.7B-STAGE5-EXECUTION-REPORT.md#L57-L59)).

---

## 2. Firewall Configuration, Target Identity & Local Network Evidence

### 2.1 Offline Identity & Config Cross-Checks (`0` Secrets Exposed)

All isolated `.cfg` files in `%LOCALAPPDATA%\chatzy-stage1-isolated` were parsed and compared against protected `backend/.env` using non-reversible SHA-256 12-hex prefixes:

| Artifact | Role Suffix | MTime (UTC) | Bytes / Format | Gateway Host Match (`[REDACTED_ENVIRONMENT_HASH]`) | Tenant Prefix Hash | Password Hash |
|---|---|---|---|---|---|---|
| `step17b-ddl.cfg` | `.stage1_ddl` | `2026-12-11T00:40:51.415Z` | `233 B`, no BOM, LF, `0` format issues | `[REDACTED_GATEWAY_HOST]` (`true`) | `[REDACTED_ENVIRONMENT_HASH]` (`15` chars) | `[REDACTED_ENVIRONMENT_HASH]` (`16` chars) |
| **`step17b-ro.cfg`** | **`.stage1_ro`** | `2026-12-11T01:50:41.758Z` | `247 B`, no BOM, LF, `0` format issues | `[REDACTED_GATEWAY_HOST]` (`true`) | `[REDACTED_ENVIRONMENT_HASH]` (`15` chars) | `[REDACTED_ENVIRONMENT_HASH]` (`32` chars) |
| `step17b-dml.cfg` | `.stage1_dml` | `2026-12-11T02:04:53.811Z` | `248 B`, no BOM, LF, `0` format issues | `[REDACTED_GATEWAY_HOST]` (`true`) | `[REDACTED_ENVIRONMENT_HASH]` (`15` chars) | `[REDACTED_ENVIRONMENT_HASH]` (`32` chars) |
| `backend/.env` *(protected)* | `.root` | *protected* | *protected* | Shared gateway match (`[REDACTED_ENVIRONMENT_HASH]`) | **`[REDACTED_ENVIRONMENT_HASH]`** *(distinct)* | **`[REDACTED_ENVIRONMENT_HASH]`** *(distinct)* |

- **Gate 0 Offline Execution Check (`step17b-ro.cfg`):** Calling `resolveIsolatedTestDbConfig()` + `assertApprovedDisposableTargetProof()` returned `ok: true`, `port: 4000`, `database: "chatzy"`, `ssl: { minVersion: "TLSv1.2", rejectUnauthorized: true, verifyIdentity: true }`, `sharedGatewayMatched: true`, `tenantPrefixConfirmed: true`, `protectedHostsChecked: 1`, `protectedUsersChecked: 1`, `ownershipVerifiedExternally: false`.
- **Conclusion on Target Identity:** `step17b-ro.cfg` unambiguously targets the exact same disposable cluster tenant (`[REDACTED_ENVIRONMENT_HASH]`) used in Stage 1B, Stage 2, Stage 3, Stage 4, and Stage 5, and **not** `chatzy-db` (`[REDACTED_ENVIRONMENT_HASH]`).

### 2.2 Local Network Stack & Firewall Verification Limits

Local Windows network state (`2026-12-20 09:00+05:30`, zero outbound probes) shows:
- **Dual-Stack Wi-Fi Interface (`Wi-Fi`, index `18`):**
  - **IPv4:** Private NAT address `[REDACTED_IP_ADDRESS]` (DHCP), default route `0.0.0.0/0` -> `[REDACTED_IP_ADDRESS]` (`RouteMetric: 0`, `InterfaceMetric: 50`), DNS server `[REDACTED_IP_ADDRESS]`. Public IPv4 (`[REDACTED_IP_ADDRESS]` as confirmed by the operator) sits behind upstream router/ISP NAT.
  - **IPv6:** **Two active global unicast addresses** (`[REDACTED_IP_ADDRESS]` temporary, `[REDACTED_IP_ADDRESS]` link-based; `PrefixOrigin: RouterAdvertisement`), live IPv6 default route `::/0` -> `[REDACTED_IP_ADDRESS]` (`RouteMetric: 16`, `InterfaceMetric: 50`), and IPv6 DNS server `[REDACTED_IP_ADDRESS]`.
- **Proxy State:** `Direct access (no proxy server)` via WinHTTP; `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` are all unset.
- **DNS Cache (`Get-DnsClientCache`):** No cached `tidbcloud` records remained in the local Windows DNS client cache. Because live network/DNS queries were not executed under diagnostic restrictions, whether `[REDACTED_GATEWAY_HOST]` publishes an `AAAA` (IPv6) record alongside `A` (IPv4) cannot be confirmed strictly offline.
- **Cloud Console Limitation:** TiDB Cloud's remote firewall allowlist for cluster `'[REDACTED_CLUSTER_ID]'` cannot be inspected locally offline; only the operator's confirmation (`[REDACTED_IP_ADDRESS]` present in `chatzy-step17b-test` allowlist) is available.

---

## 3. TLS, Gateway, Port 4000, Tenant Prefix, Database & `mysql2` Driver Verification

1. **TLS Configuration & Handshake Order:**
   - `toMysqlConnectionOptions()` ([test-db-env.js:612-621](../../backend/src/test-db-env.js#L612-L621)) supplies `{ minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true }`.
   - `mysql2` ([client_handshake.js:306-332](../../backend/node_modules/mysql2/lib/commands/client_handshake.js#L306-L332), [base/connection.js:446-475](../../backend/node_modules/mysql2/lib/base/connection.js#L446-L475)) receives the initial server greeting (`ServerHello`), requests SSL upgrade, validates server certificate + hostname (`Tls.checkServerIdentity`), and then sends credentials.
   - A TLS trust/hostname failure emits `HANDSHAKE_SSL_ERROR` or Node `CERT_*` codes, and a missing TLS stream emits `TLS_NOT_VERIFIED` — **none** of those occurred (`ER_UNKNOWN_ERROR`, `errno: 1105`, `HY000`).
2. **Gateway Hostname & Port `4000`:** `[REDACTED_GATEWAY_HOST]:4000` is unchanged across every passing Stage 1B–5 run and Stage 4 config. Receiving MySQL packet `1105 / HY000` confirms port `4000` on `[REDACTED_GATEWAY_HOST]` accepted TCP and emitted a MySQL-layer ERR packet.
3. **Socket Address Family (`mysql2` / Node `v25.6.1`):** [base/connection.js:102](../../backend/node_modules/mysql2/lib/base/connection.js#L102) calls `Net.connect(opts.config.port, opts.config.host)` with **no `{ family: 4 }` constraint** (and `toMysqlConnectionOptions()` passes no `family` option). Under Node `v25.6.1`, if DNS returns both `AAAA` and `A` records, IPv6 can be selected via RFC 6724 / Happy Eyeballs.
4. **Tenant Prefix & Database `chatzy`:** `step17b-ro.cfg` supplies `CHATZY_TEST_DB_NAME=chatzy` and the exact 15-char prefix (`[REDACTED_ENVIRONMENT_HASH]`) + `.stage1_ro` untouched since `2026-12-11` and verified working on `2026-12-19`.

---

## 4. Root-Cause Classification Across Candidates

| Category | Likelihood | Evidence & Reasoning |
|---|---|---|
| **Local Config / TLS / Port `4000` / Tenant Prefix / Database Name** | **Ruled out** | Zero format defects, identical `hostSha12`/`prefixSha12` to `.stage1_dml`/`.stage1_ddl`, Gate 0 `PASS`, byte-unchanged since working `2026-12-19` `TLSv1.3` Stage 5 verification. |
| **Cluster State (`chatzy-step17b-test` Scale-to-Zero Cold Resume, `Paused`, or RU-Quota Suspension)** | **High** *(especially if `[REDACTED_IP_ADDRESS]` IPv4 was already allowed on `[REDACTED_CLUSTER_ID]` at `08:23:37 IST`)* | ~23 hours elapsed between `Stage 5 PASS` (`2026-12-19T03:57:44Z`) and Turn 73 (`2026-12-20T02:53:37Z`). Per PingCAP TiDB Cloud Starter behavior, idle clusters scale compute to zero and the **first** connection triggers wake-up/reprovisioning, which can return `ERROR 1105 (HY000)` until compute nodes finish resuming (or persistently reject if the cluster is manually paused/suspended). Turn 73 executed **one single attempt** with `0` retries and stopped immediately on `1105`. |
| **Firewall / Egress Mismatch (IPv6 Egress vs IPv4 Allowlist, Transient `08:23 IST` IPv4 Rotation, or Allowlist Applied to Wrong Cluster / Disabled Public Endpoint)** | **High** *(co-equal candidate pending `error.message` or DNS check)* | (1) Active global IPv6 (`[REDACTED_IP_ADDRESS]`) + IPv6 default route `::/0` + unpinned `Net.connect(port, host)` would bypass an IPv4-only rule (`[REDACTED_IP_ADDRESS]/32`) *if* `[REDACTED_GATEWAY_HOST]` returns `AAAA` records (unverified offline). (2) Historical logs prove this NAT/hotspot environment rotated public IPv4 (`[REDACTED_IP_ADDRESS]` -> `[REDACTED_IP_ADDRESS]`) producing identical `1105 / HY000` firewall errors on cluster `[REDACTED_CLUSTER_ID]`. (3) Both `chatzy-db` and `chatzy-step17b-test` share `[REDACTED_GATEWAY_HOST]`, so verifying/updating rules on the wrong cluster or having Public Endpoint disabled/toggled on `chatzy-step17b-test` produces `1105`. |
| **Authentication (`.stage1_ro` Credentials)** | **Low** | Same untouched `step17b-ro.cfg` succeeded on `2026-12-19`; password mismatch in TiDB returns `errno 1045 (ER_ACCESS_DENIED_ERROR)`, not `1105 / HY000` (unless `.stage1_ro` was removed or altered externally in TiDB Console). |
| **Gateway (`[REDACTED_GATEWAY_HOST]`) Outage** | **Very Low** | Receiving MySQL ERR packet `1105 / HY000` demonstrates `[REDACTED_GATEWAY_HOST]:4000` was reachable and actively speaking the MySQL wire protocol. |

---

## 5. Recommended Next Action (Safe, Zero-Mutation Sequence)

1. **Operator Inspection in TiDB Cloud Console (specifically on `chatzy-step17b-test` / Cluster ID `[REDACTED_CLUSTER_ID]`, NOT `chatzy-db`):**
   - **Overview / Status:** Verify `chatzy-step17b-test` is **`Available`** (not **`Paused`** or waking from idle; if `Paused`, resume it). Confirm `$0` spending cap and sufficient free RU headroom.
   - **Networking -> Firewall / Public Endpoint:** Confirm Public Endpoint is **Enabled** on **`chatzy-step17b-test`** (`[REDACTED_CLUSTER_ID]`), confirm `[REDACTED_IP_ADDRESS]` (as `/32` or active CIDR) is saved on **that specific cluster** (and check whether any IPv6 rule is listed or disallowed).
   - **Security / Users *(bonus while in Console)*:** Confirm `.stage1_ro` exists and confirm `.stage1_dml` holds only `SELECT`/`SHOW VIEW` on `chatzy.*` plus `INSERT, UPDATE, DELETE` on the 6 tables (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`).
2. **Optional Local Pre-Check (DNS Only, No DB Connection):**
   - In PowerShell, check `Resolve-DnsName [REDACTED_GATEWAY_HOST]` to see whether DNS returns only IPv4 `A` records or also IPv6 `AAAA` records. If `AAAA` records exist alongside `[REDACTED_IP_ADDRESS]` on Wi-Fi, either enforce IPv4-only egress on the test network path (or separately authorize `{ family: 4 }` in test connection options) before retrying.
3. **Separate Operator Authorization for Read-Only `.stage1_ro` Retry:**
   - Once Console status (`Available`) + Public Endpoint + `[REDACTED_IP_ADDRESS]` allowlist on `chatzy-step17b-test` are confirmed, authorize **one** read-only `.stage1_ro` check (`0` DML/DDL). If it encounters `errno: 1105` again, capture **prefix-redacted** `err.message` into `%LOCALAPPDATA%\chatzy-stage1-isolated` (matching `gate-b1-1105-diagnostic.json` hygiene) so scale-to-zero vs firewall IP mismatch is proven unambiguously in one pass.
