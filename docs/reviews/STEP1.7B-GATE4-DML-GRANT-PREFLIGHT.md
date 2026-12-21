# chatZy — Step 1.7B Gate 4: `.stage1_dml` Read-Only Grant Preflight Report

- **Date:** `2026-12-20` (`2026-12-20T03:51:21.213Z` / `09:21:21+05:30`)
- **Branch:** `feature/phase1-step1.6`
- **Target Scope:** Disposable TiDB Cloud Starter instance `chatzy-step17b-test` (`[REDACTED_GATEWAY_HOST]:4000`, database `chatzy`)
- **Credential Used:** `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg` (`.stage1_dml`)
- **Execution Mode:** Strictly read-only privilege check (`1` connection, `1` SQL query: `SHOW GRANTS FOR CURRENT_USER()`, zero `INSERT`/`UPDATE`/`DELETE`/`DDL`, zero schema/grant modifications, zero Foundation live tests, zero access to protected `chatzy-db`, zero exposed credentials).

---

## Final Status

**`DML_GRANT_PREFLIGHT_PASS`**

The `.stage1_dml` account on disposable `chatzy-step17b-test` passed Gate 0 target isolation, connected once over verified **`TLSv1.3`**, returned clean least-privilege `SHOW GRANTS FOR CURRENT_USER()` output with `SELECT` + `SHOW VIEW` on `chatzy.*`, `INSERT` + `UPDATE` + `DELETE` exclusively on the six application tables, and **zero** `CREATE`, `ALTER`, `DROP`, `GRANT OPTION`, or administrative privileges, closed cleanly, and left **`0`** unresolved recovery manifests.

---

## 1. Gate 0 Isolation, TLS Connection & Manifest Hygiene

- **Gate 0 Isolation (`resolveIsolatedTestDbConfig()` + `assertApprovedDisposableTargetProof()` on `step17b-dml.cfg`):** **PASS**
  - `expectedGatewayMatched`: `true` (`[REDACTED_GATEWAY_HOST]`)
  - `accountRole`: `stage1_dml`
  - `port`: `4000`
  - `database`: `chatzy`
  - `sslStrict`: `true` (`minVersion: 'TLSv1.2'`, `rejectUnauthorized: true`, `verifyIdentity: true`)
  - `sharedGatewayMatched`: `true`
  - `tenantPrefixConfirmed`: `true`
  - `protectedHostsChecked`: `1`, `protectedUsersChecked`: `1`, `ownershipVerifiedExternally`: `false`
- **TLS Connection Lifecycle:**
  - `attempted`: `true` (`1` connection, `0` retries)
  - `connected`: `true`
  - `tlsEncrypted`: `true`, `tlsAuthorized`: `true`, `tlsProtocol`: **`TLSv1.3`**
  - `closed`: `true` (`connection.end()` + `destroy()`)
- **SQL Executed:** Exactly **`1`** statement (`SHOW GRANTS FOR CURRENT_USER()`).
- **Fixture Recovery Manifests (`%TEMP%`):** `manifestsBefore = 0` (`clean: true`), `manifestsAfter = 0` (`clean: true`).

---

## 2. Sanitized `SHOW GRANTS FOR CURRENT_USER()` Output

```sql
GRANT USAGE ON *.* TO '<redacted>'@'%'
GRANT SELECT,SHOW VIEW ON `chatzy`.* TO '<redacted>'@'%'
GRANT INSERT,UPDATE,DELETE ON `chatzy`.`auth_sessions` TO '<redacted>'@'%'
GRANT INSERT,UPDATE,DELETE ON `chatzy`.`matches` TO '<redacted>'@'%'
GRANT INSERT,UPDATE,DELETE ON `chatzy`.`user_blocks` TO '<redacted>'@'%'
GRANT INSERT,UPDATE,DELETE ON `chatzy`.`user_reports` TO '<redacted>'@'%'
GRANT INSERT,UPDATE,DELETE ON `chatzy`.`users` TO '<redacted>'@'%'
GRANT INSERT,UPDATE,DELETE ON `chatzy`.`verification_otps` TO '<redacted>'@'%'
```

---

## 3. Privilege Compliance Verification

| Check | Expected | Observed | Verdict |
|---|---|---|---|
| Global `*.*` scope | `USAGE` only | `GRANT USAGE ON *.*` only | **PASS** |
| Schema `chatzy.*` read scope | `SELECT`, `SHOW VIEW` (no wildcard DML/DDL) | ``GRANT SELECT,SHOW VIEW ON `chatzy`.*`` (`chatzyWildcardHasNoDml: true`) | **PASS** |
| Table DML scope: `users` | `INSERT`, `UPDATE`, `DELETE` | `INSERT`, `UPDATE`, `DELETE` (`SELECT` inherited from `chatzy.*`) | **PASS** |
| Table DML scope: `verification_otps` | `INSERT`, `UPDATE`, `DELETE` | `INSERT`, `UPDATE`, `DELETE` (`SELECT` inherited from `chatzy.*`) | **PASS** |
| Table DML scope: `auth_sessions` | `INSERT`, `UPDATE`, `DELETE` | `INSERT`, `UPDATE`, `DELETE` (`SELECT` inherited from `chatzy.*`) | **PASS** |
| Table DML scope: `matches` | `INSERT`, `UPDATE`, `DELETE` | `INSERT`, `UPDATE`, `DELETE` (`SELECT` inherited from `chatzy.*`) | **PASS** |
| Table DML scope: `user_blocks` | `INSERT`, `UPDATE`, `DELETE` | `INSERT`, `UPDATE`, `DELETE` (`SELECT` inherited from `chatzy.*`) | **PASS** |
| Table DML scope: `user_reports` | `INSERT`, `UPDATE`, `DELETE` | `INSERT`, `UPDATE`, `DELETE` (`SELECT` inherited from `chatzy.*`) | **PASS** |
| Forbidden DDL / admin (`CREATE`, `ALTER`, `DROP`, `GRANT OPTION`, `SUPER`, `FILE`, etc.) | None (`[]`) | `hasGrantOption: false`, `forbiddenFound: []`, `unexpectedEntries: []` | **PASS** |
