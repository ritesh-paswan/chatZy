# chatZy — Step 1.7B Gate 4 Offline Remediation Report (`B1a`, `B1b`, `B1c`)

- **Date:** 2026-12-20
- **Branch:** `feature/phase1-step1.6`
- **Posture:** **Strictly offline remediation and verification only.** Zero TiDB connections, zero live executions (`test:foundation:live`, `test:integration`, Stages 2–6), zero edits to `backend/.env`, protected `chatzy-db`, schemas, grants, production `deadline.js` (`3,000 ms` / `5,000 ms` / `8,000 ms`), `db.js` pool limits (`8`), or `DatabaseAdmission` (`2` ordinary / `1` critical slots).

---

## 1. Executive Summary

Resolved all three offline code and test defects identified in [STEP1.7B-GATE4-EXECUTION-PLAN.md](STEP1.7B-GATE4-EXECUTION-PLAN.md):

1. **B1a — Foundation Prepared-Statement Warmup:** Added target-guarded, allowlisted, concurrent two-connection rolled-back prepared-statement warmup to [foundation-live.js](../../backend/tests/helpers/foundation-live.js) while preserving `connectionLimit: 8`, `ObservedAdmission`, the `800`-query per-file total cap, the full `200`-query cleanup reserve, and `3s / 5s / 8s` production repository deadlines.
2. **B1b — Integration UI Selectors & Reload Sync:** Updated [auth-flow.test.js:95-104](../../backend/tests/integration/auth-flow.test.js#L95-L104) and [browser.js:80-85](../../backend/tests/helpers/browser.js#L80-L85) to align with current Phase 0 / Unit 6.3 UI selectors in [App.jsx](../../frontend/src/App.jsx) and [MatchmakingPanel.jsx](../../frontend/src/matchmaking/MatchmakingPanel.jsx), preserving original login, reload persistence, and logout intent.
3. **B1c — Mandatory Integration SQL Campaign Protection:** Enforced mandatory `CHATZY_INTEGRATION_CAMPAIGN_ID` validation, fail-closed corrupted counter checks, parent `db.query` metering, and guaranteed setup-failure / cleanup-failure campaign ledger recording across [live-auth.js](../../backend/tests/helpers/live-auth.js) and [integration-sql-meter.js](../../backend/tests/helpers/integration-sql-meter.js).

---

## 2. Changes Implemented by Task

### Task 1 (`B1a`) — Foundation Prepared-Statement Warmup ([foundation-live.js](../../backend/tests/helpers/foundation-live.js))
- **Root risk addressed:** Previously, `foundationLive()` executed only empty `pool.getConnection(); conn.release()` calls at `warm_connection`, leaving first-time `conn.execute` binary prepared queries (`users FOR UPDATE`, `auth_sessions FOR UPDATE`, `matches`, `user_blocks`, `user_reports`) un-cached on both concurrent connections (`C1`, `C2`), adding a second WAN round-trip (`COM_STMT_PREPARE` + `COM_STMT_EXECUTE`) inside the strict `3,000 ms` `sqlCall()` deadline (`MM-DB-008`).
- **Allowlist (`isAllowedFoundationWarmupSql`):** Permits strictly non-mutating `BEGIN PESSIMISTIC`, `ROLLBACK`, `SELECT 1 AS ok`, and `13` read/`FOR UPDATE` statements scoped strictly to owned synthetic `users`, `sessions`, probe UUIDs (`probeIds`), and active `deploymentId`. Rejects comments (`--`, `/*`, `#`), stacked statements (`;`), `COMMIT`, DDL (`CREATE`/`DROP`/`ALTER`/`TRUNCATE`), DML (`INSERT`/`UPDATE` other than `FOR UPDATE`/`DELETE`), and unowned identifiers.
- **Concurrent two-connection warmup (`maxWarmup: 36` default):** Holds both pooled connections (`C1`, `C2`) across a synchronized barrier with TLS verification before releasing, executing `15` rolled-back warmup statements (`30` total warmup SQL across `2` connections) inside `15,000 ms` helper SQL timeouts without modifying production `3s / 5s / 8s` repository deadlines.
- **Budget & error isolation:** Warmup increments `state.warmupQueries` and `state.queries`, excluded from `state.workloadQueries` while capped so `state.warmupQueries + state.workloadQueries <= maxTotal - maxCleanup` (`600`), guaranteeing the full `200`-query cleanup reserve. On query failure inside warmup, `ROLLBACK` restores clean `ROLLED_BACK` lease state prior to teardown; legacy low-cap unit overrides (`options.workloadLimit < 60` without `options.warmupLimit`) automatically disable warmup cleanly. `warmupQueries` is recorded in `flush()` receipts and `foundationCleanup` telemetry.

### Task 2 (`B1b`) — Integration Browser UI Alignment ([auth-flow.test.js](../../backend/tests/integration/auth-flow.test.js), [browser.js](../../backend/tests/helpers/browser.js))
- Replaced stale pre-Unit-6.3 selectors in [auth-flow.test.js:95-104](../../backend/tests/integration/auth-flow.test.js#L95-L104):
  - Verified heading: `.matchmaking-account-card h2 === "You're connected."` (replacing `.login-card h2`).
  - Phase 0 socket/status row: `.socket-row` ending in `": phase 0 · disabled"` (replacing `": connected"`) plus `.matchmaking-card` `dataset.screen === "disabled"`, matching `MATCHMAKING_ENABLED=false` behavior in `controller.js:741` and `App.jsx:176-177`.
  - Account presence & sign-out trigger: `.matchmaking-account-card .account` contains synthetic email, sign-out clicks `.matchmaking-account-card .matchmaking-signout-btn`, and reload after logout confirms `#displayName` with neither `.account` nor `.matchmaking-account-card`.
- Updated `openAuthentication()` in [browser.js:80-85](../../backend/tests/helpers/browser.js#L80-L85) to recognize `.matchmaking-account-card` alongside `.hero-join` / `.login-card` and avoid waiting for `.hero-join` on fast authenticated reloads when `/api/auth/me` already restored the session.
- Added React SSR + source alignment regression test `U9` in [frontend/tests/matchmaking-ui.test.js](../../frontend/tests/matchmaking-ui.test.js) and source/helper verification in [backend/tests/gate4-remediation.test.js](../../backend/tests/gate4-remediation.test.js).

### Task 3 (`B1c`) — Mandatory Campaign Ledger Protection ([live-auth.js](../../backend/tests/helpers/live-auth.js), [integration-sql-meter.js](../../backend/tests/helpers/integration-sql-meter.js))
- **Mandatory Campaign ID & Fail-Closed Ledger Path:**
  - `liveAuth()` rejects missing/blank `CHATZY_INTEGRATION_CAMPAIGN_ID` (`INTEGRATION_CAMPAIGN_REQUIRED`) and malformed values outside `/^[a-z0-9][a-z0-9_-]{0,63}$/i` or out-of-directory `ledgerPath` (`INTEGRATION_CONFIGURATION_INVALID`) before opening DB connections or spawning `server.js`.
  - `installIntegrationSqlMeter()` in [integration-sql-meter.js](../../backend/tests/helpers/integration-sql-meter.js) requires non-empty `CHATZY_INTEGRATION_LEDGER_PATH`, `CHATZY_INTEGRATION_METER_PATH`, `CHATZY_INTEGRATION_PARENT_METER_PATH`, and valid integer bounds (`SQL_LIMIT: 1..1000`, `POOL_LIMIT: 1..8`, `CAMPAIGN_LIMIT: 1..3000`) whenever enabled.
- **Anti-Bypass Counter & Failure Hardening:**
  - Corrupted JSON, negative integers, or mismatched `campaignId` inside meter/ledger files throw `INTEGRATION_ACCOUNTING_CORRUPTED` (only missing `ENOENT` initializes at `0`).
  - Metered **both** `db.execute` and `db.query` on `liveAuth().db`.
  - Idempotent `recordCampaignLedger()` runs before `manifestPath` unlink on pass, inside `cleanup()`'s catch block on incomplete cleanup/budget errors (still retaining `manifestPath`), and inside `liveAuth()` setup's catch block if startup child SQL ran before failure.
  - Preserved `1,600` tracked campaign cap across sequential `liveAuth()` runs and the `80`-query exempted cleanup reserve (`cleanup()` completes exact deletes even when `1,600` is reached; subsequent harnesses reject upfront before connecting).
  - Updated existing `F1` positive mock in [step17b-safety-remediation.test.js:458](../../backend/tests/step17b-safety-remediation.test.js#L458) to supply `CHATZY_INTEGRATION_CAMPAIGN_ID`.

---

## 3. Exact Offline Verification Results (Post-Final Code Edit)

| Verification Command | Result | Scope & Measured Time |
|---|---|---|
| `node --check` on all 8 added/modified backend & frontend JS files | **PASS (`exit 0`)** | `foundation-live.js`, `integration-sql-meter.js`, `live-auth.js`, `browser.js`, `auth-flow.test.js`, `step17b-safety-remediation.test.js`, `gate4-remediation.test.js`, `matchmaking-ui.test.js` |
| `node --test backend/tests/gate4-remediation.test.js` | **6/6 PASS** (`0` fail, `0` skip) | `509.48 ms` runner (`589 ms` stopwatch) — B1a warmup/allowlist/TLS/error/reserve, B1b selector checks, B1c fail-closed checks + 13-harness cumulative/failure accounting |
| `node --test --test-timeout=25000` on Gate 4 + Safety Remediation + Stage 2–6 Harness + Frontend UI | **64/64 PASS** (`0` fail, `0` skip) | `13,736.76 ms` runner (`~14 s` stopwatch) |
| `node --test --test-timeout=25000` on Stage 2–6 Harness + Concurrency + Safety Remediation | **56/56 PASS** (`0` fail, `0` skip) | `33,930.06 ms` runner (`34,050.37 ms` stopwatch) |
| `npm --prefix backend test` | **846/846 PASS** (`0` fail, `0` skip) | `45,563.60 ms` runner (`46,371.51 ms` stopwatch) |
| `npm --prefix frontend test` | **90/90 PASS** (`0` fail, `0` skip) | `33,567.64 ms` runner (`34,398.34 ms` stopwatch) |
| `npm --prefix frontend run build` | **PASS** (`62 modules`) | `969 ms` Vite (`2,554.93 ms` stopwatch) |
| Live opt-in skip guards (`test:foundation:live`, `test:integration`, `test:matchmaking:live`, `test:matchmaking:live:stage6`) | **PASS (all skipped, `0` DB connections)** | `2` / `13` / `6` / `1` skipped cleanly (`791.55 ms`, `4,218.54 ms`, `2,644.92 ms`, `963.58 ms` stopwatch) |
| Git & manifest hygiene (`git diff --check`, `$env:TEMP`) | **`DIFF_CHECK=0`, `TEMP_MANIFESTS=0`** | No unresolved fixture manifests; zero live TiDB runs |

---

## 4. Resulting Gate 4 Status

- **Offline remediation (`B1a`, `B1b`, `B1c`) is complete and verified.**
- **Remaining before Stage 6 authorization:** Only the live execution (or explicit operator waiver) of `test:foundation:live` + bounded `test:integration` (`CHATZY_INTEGRATION_CAMPAIGN_ID` now enforced automatically by code), plus **Blocker B3** external preflight checks (`step17b-dml.cfg` Gate 0, `6` empty tables, `0` manifests, and Console `$0` cap / RU quota headroom).
