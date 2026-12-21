# chatZy — Step 1.7B Gate 4: `test:integration` Final External Preflight Report

- **Execution Window:** `2026-12-20T09:43:46.1472703+05:30` – `2026-12-20T09:43:52.1569862+05:30` (`UTC: 2026-12-20T04:13:51.657Z`)
- **Branch:** `feature/phase1-step1.6`
- **Target Scope:** Disposable TiDB Cloud Starter `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`)
- **Read-Only Credential:** `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-ro.cfg` (`.stage1_ro`), plus Gate 0 offline proof validation of `step17b-dml.cfg` (`.stage1_dml`)
- **Restrictions Honored:** `0` integration live tests, `0` Stage 6 runs, `0` TiDB writes/DDL, `0` edits to grants, schemas, credentials, `backend/.env`, frontend `.env`, or production settings, `0` connections to protected `chatzy-db`.

---

## Final Status

**`INTEGRATION_PREFLIGHT_NOT_READY`**

All eight verifiable local and `.stage1_ro` live checks **PASS** cleanly on fresh execution at `09:43:46–09:43:52+05:30`. However, three external TiDB Cloud Console prerequisites cannot be observed from local CLI/SQL (`$0` spending limit, sufficient remaining free RU headroom after Foundation's `620` SQL queries, and external cluster ownership beyond `ownershipVerifiedExternally: false`) and await explicit operator Console confirmation before `test:integration` is authorized.

---

## 1. Fresh Preflight Verification Results (`2026-12-20T09:43+05:30`)

| # | Required Check | Result | Fresh Observed Evidence & Timestamp |
|---|---|---|---|
| **1** | **Current public egress IPv4 & firewall allowlist comparison** | **PASS** *(live-accepted; full Console list external)* | `EGRESS_IPV4=[REDACTED_IP_ADDRESS]` (via `api4.ipify.org`, matching operator-confirmed allowlist entry `[REDACTED_IP_ADDRESS]/32`); live `.stage1_ro` connection to `chatzy-step17b-test` succeeded immediately (`connected: true`). *(Full remote firewall allowlist UI entries remain viewable only in TiDB Cloud Console.)* |
| **2** | **Execute prepared `.stage1_ro` read-only preflight against `chatzy-step17b-test` only** | **PASS** | Single `.stage1_ro` connection (`attempted: true`, `connected: true`, `failure: null`, `0` retries, `0` writes/DDL) executed at `2026-12-20T04:13:51.657Z` (`database: "chatzy"`, `engineVersion: "8.0.11-TiDB-v8.5.3-serverless"`). |
| **3** | **Verify `TLSv1.3`** | **PASS** | `tlsProtocol: "TLSv1.3"`, `tlsEncrypted: true`, `tlsAuthorized: true` (certificate and hostname identity verified). |
| **4** | **Verify zero rows in all six application tables** | **PASS** | `SHOW TABLES`: `["auth_sessions","matches","user_blocks","user_reports","users","verification_otps"]`; `PRECHECK_SQL`: `{"ok":true,"invalidStructure":false,"nonEmptyTables":[]}`; live `SELECT COUNT(*)`: `users: 0`, `verification_otps: 0`, `auth_sessions: 0`, `matches: 0`, `user_blocks: 0`, `user_reports: 0`. |
| **5** | **Verify zero recovery manifests, campaign ledgers, and leftover test artifacts** | **PASS** *(active state clean; historical archive noted)* | **`0`** recovery manifests (`chatzy-*-fixtures-*.json`), **`0`** campaign ledgers (`chatzy-integration-ledger-*.json`), **`0`** integration meters (`chatzy-auth-*.json`), and `stateDirFilesRemaining: []` (`0` files in `%TEMP%\chatzy-integration-state`). *(Archived historical items in `%TEMP%` root: `17` `chatzy-foundation-evidence-*.json` / `-flush.json` receipts and `59` older Step 1.2–1.7A `chatzy-*` folders/logs including `chatzy-step14-live-gate-0UbTIg\owned-fixtures-private.json` from `03-12-2026`, none blocking recovery.)* |
| **6** | **Verify no connection to protected `chatzy-db`** | **PASS** | `protectedDbContacted: false`, `protectedHostsChecked: 1`, `protectedUsersChecked: 1`, distinct tenant prefix (`sharedGatewayMatched: true`, `tenantPrefixConfirmed: true`), `envHashPreserved: true` (`backend/.env` untouched). |
| **7** | **Verify dedicated integration temporary-directory and file ACLs using `icacls`** | **PASS** | Both directory (`%TEMP%\chatzy-integration-state`) and a self-cleaned file probe inside it (`writeRestrictedIntegrationFile`) passed `verifyWindowsRestrictedAcl()` and raw `icacls` inspection with exclusive owner-only ACEs (`[REDACTED_MACHINE_IDENTIFIER]`), zero unrelated users/groups, and credential store `%LOCALAPPDATA%\chatzy-stage1-isolated` untouched. |
| **8** | **Verify Gate 0 target proof & disposable tenant isolation** | **PASS locally** *(external ownership separate)* | Fresh Gate 0 checks on both `step17b-ro.cfg` (`stage1_ro`) and `step17b-dml.cfg` (`stage1_dml`): `expectedGatewayMatched: true` (`[REDACTED_GATEWAY_HOST]`), `port: 4000`, `database: "chatzy"`, `sslStrict: true`, `sharedGatewayMatched: true`, `tenantPrefixConfirmed: true`, `protectedHostsChecked: 1`, `protectedUsersChecked: 1`, `ownershipVerifiedExternally: false`. |

---

## 2. Actual Command Outputs & Timestamps (`09:43:46–09:43:52+05:30`)

### 2.1 Public Egress, `.stage1_ro` & Gate 0 Command Output

```text
PREFLIGHT_START_LOCAL=2026-12-20T09:43:46.1472703+05:30
EGRESS_IPV4=[REDACTED_IP_ADDRESS]
timestampUtc=2026-12-20T04:13:51.657Z
PREFLIGHT_END_LOCAL=2026-12-20T09:43:52.1569862+05:30
```

- **Database connection:** `tlsProtocol: "TLSv1.3"`, `tlsEncrypted: true`, `tlsAuthorized: true`, `database: "chatzy"`, `engineVersion: "8.0.11-TiDB-v8.5.3-serverless"`.
- **Six-table counts:** `users: 0`, `verification_otps: 0`, `auth_sessions: 0`, `matches: 0`, `user_blocks: 0`, `user_reports: 0`.
- **Protected DB check:** `protectedDbContacted: false`, `envHashPreserved: true`.

### 2.2 Dedicated Directory & File `icacls` Command Outputs

- **Directory ACL (`icacls`):**
  ```text
  %TEMP%\chatzy-integration-state [REDACTED_MACHINE_IDENTIFIER]:(OI)(CI)(F)

  Successfully processed 1 files; Failed processing 0 files
  ```
- **Inherited File ACL Probe Inside Directory (`icacls` on `acl-preflight-verify.tmp.json`, deleted immediately in `finally`):**
  ```text
  %TEMP%\chatzy-integration-state\acl-preflight-verify.tmp.json [REDACTED_MACHINE_IDENTIFIER]:(I)(F)

  Successfully processed 1 files; Failed processing 0 files
  ```
- **Post-Probe Directory Contents (`stateDirFilesRemaining`):** `[]` (`0` files).
- **Credential Directory Intact (`%LOCALAPPDATA%\chatzy-stage1-isolated`):** All 5 files unchanged (`11-12-2026`).

### 2.3 Prior Offline Regression Baseline (Verified Without Subsequent Code Edits)

- `node --test backend/tests/gate4-remediation.test.js`: **7/7 PASS** (`11,408.31 ms`)
- `npm --prefix backend test`: **847/847 PASS** (`45,077.81 ms`)
- `npm --prefix frontend test`: **90/90 PASS** (`33,513.40 ms`)
- Live opt-in skip guards (`test:integration` `[13]`, `test:foundation:live` `[2]`, `test:matchmaking:live:stage6` `[1]`): **All skipped cleanly (`0` DB connections)**

---

## 3. Unresolved Checks (External Operator Confirmations Only)

1. **TiDB Cloud `$0` Spending Limit Confirmation:** Not readable via SQL/CLI; operator must confirm active `$0` spending limit on `chatzy-step17b-test` in TiDB Cloud Console.
2. **Sufficient Free RU Headroom (Post-Foundation):** `test:foundation:live` executed `620` SQL queries (`03:53–03:56Z`); operator must confirm sufficient free RU quota remains for bounded `test:integration` (`~360` est / `<= 1,680` cap) plus Stage 6 (`<= 800` cap).
3. **External Disposable Cluster Ownership (`ownershipVerifiedExternally: false`):** Gate 0 validates local config/prefix separation; operator must confirm in TiDB Cloud Console that the target gateway and tenant prefix identify solely disposable `chatzy-step17b-test` (not `chatzy-db`).
