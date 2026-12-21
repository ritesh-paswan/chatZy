# chatZy — Step 1.7B Live TiDB Plan Corrections Summary *(Initial Memo — Superseded by Rev 2 & Remediation Report)*

> **Audit Amendment Note (F1–F6 Remediation):** Independent safety auditing in [STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md](STEP1.7B-INDEPENDENT-SAFETY-REVIEW.md) identified six additional findings (**F1–F6**) after this initial corrections memo (notably: `test:foundation:live` running **2 files / `1,600` tracked + `~180` uncounted** queries rather than `800`; `test:integration` instantiating **13 `liveAuth()` harnesses** across **5 files** rather than `8` groups; Stage 1C/1D `49–58` and `84–93` statement counts; cumulative planning estimate **`~3,805+`** rather than `~2,805`; plus code defects in env isolation, empty-DB precheck, and `foundation-live.js` reconciliation reserve ordering). The authoritative updated plan is now Rev 2 of [STEP1.7B-LIVE-TIDB-TEST-PLAN.md](STEP1.7B-LIVE-TIDB-TEST-PLAN.md) alongside [STEP1.7B-SAFETY-REMEDIATION-REPORT.md](STEP1.7B-SAFETY-REMEDIATION-REPORT.md).

- **Status:** Static analysis and documentation ONLY — **NO TiDB connection, SQL query, schema migration, cloud instance creation, app startup, live test, staging, commit, or push executed**
- **Date:** 2026-12-10 (Asia/Calcutta)
- **Branch:** `feature/phase1-step1.6`
- **HEAD:** `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`
- **Normal configuration preserved:** `MATCHMAKING_ENABLED=false`

---

## 1. Changed-File Inventory

| Status | File | Notes |
|---|---|---|
| Modified (untracked) | [STEP1.7B-LIVE-TIDB-TEST-PLAN.md](STEP1.7B-LIVE-TIDB-TEST-PLAN.md) | Updated with Corrections 1–5 from independent review |
| Created (untracked) | [STEP1.7B-PLAN-CORRECTIONS.md](STEP1.7B-PLAN-CORRECTIONS.md) | This summary of corrections, blockers, and static verification |
| Preserved untouched | `backend/src/**`, `backend/migrations/**`, `backend/scripts/**`, `backend/tests/**`, `frontend/**`, `.env*`, [chatzy-unit6.1-corrections.patch](../../chatzy-unit6.1-corrections.patch), all Step 1.7A reports & evidence | Zero code, migration, env, or committed history alterations |

---

## 2. Corrections Applied

### Correction 1 — Separate Read-Only, Lock-Probe, Write-Capable & DDL Sub-Stages
Separated Stage 1 into four independently gated sub-stages (**1A**, **1B**, **1C**, **1D**):
- **Stage 1A (Environment & target identity verification):** Zero DB connections; confirms dedicated empty disposable TiDB Cloud Starter target, schema isolation (`DB_NAME=chatzy` alone insufficient), role separation, spending/RU controls, and `0` prior recovery manifests without touching `backend/.env`.
- **Stage 1B (Non-mutating latency diagnostic — [database-latency.js](../../backend/tests/diagnostics/database-latency.js)):** Documented required `$env:CHATZY_LATENCY_DIAGNOSTIC="1"`, required pre-created `%TEMP%\chatzy-latency-diagnosis-*` positional `argv[2]` (`DIAG_RECOVERY_PATH`), `validateConfiguration(config)` & `assertNoFixtureRecovery()` preconditions, `<dir>\attempt.json` + `os.tmpdir()\chatzy-latency-fixtures-<runId>.json` manifests, `DIAG_SQL_NOT_APPROVED` allowlist, exact **`30` statement budget (`28` workload + `2` reserved cleanup/fingerprint slots)**, `1` physical lease (`connectionLimit: 8`, `connectTimeout: 30,000 ms`), `1` worker, `<= 3,000 ms` SQL / `60,000 ms` workload / `90,000 ms` hard run timeouts, AND explicitly distinguished its two `BEGIN PESSIMISTIC -> SELECT ... FOR UPDATE -> ROLLBACK` lock probes (`noDML: true`) from stateless `SELECT`-only checks.
- **Stage 1C (Synthetic write & locking preflight — `npm --prefix backend run db:preflight:safety`):** Reclassified `db:preflight:safety` (`migrate-matchmaking-safety.js --preflight` -> `verifyLocking`) accurately as a **write-capable test** requiring separate write authorization. Documented its 2 direct TLS `mysql.createConnection` sockets (bypassing `DatabaseAdmission`), `INSERT` -> sorted `FOR UPDATE` exclusion (`200 ms`) -> `UPDATE` -> `DELETE` -> verification -> manifest flow (`chatzy-foundation-fixtures-<runId>.json`), uncertain cleanup retention (`PREFLIGHT_PROBE_OR_CLEANUP_FAILED`), and actual timeouts (**`30,000 ms` connect / `15,000 ms` SQL** rather than the 3s application cap).
- **Stage 1D (Schema migration — `db:migrate:sessions` & `db:migrate:safety`):** Separated DDL under its own explicit authorization gate (never triggered automatically by 1A/1B). Documented ordering (`schemaFingerprint()` completeness check -> `users`/`verification_otps` prerequisite -> `001_auth_sessions.sql` -> `002_matchmaking_safety.sql`), exact `45,000 ms` DDL statement timeout, `ddlIsNotTransactionallyReversible: true`, AND disclosed that `migrate-matchmaking-safety.js:19` internally runs write-capable `verifyLocking()` before executing the 3 additive `CREATE TABLE IF NOT EXISTS` statements.

### Correction 2 — Tightened Database Isolation
- Specified an **empty, disposable TiDB Cloud Starter instance** as the primary approved target (rejecting assumed-empty branches unless zero inherited/parent rows are proven).
- Documented mandatory hard-fail conditions if real student data exists, target ownership is unverified, `DB_NAME=chatzy` is assumed sufficient on its own, or normal `backend/.env` would need modification.
- Highlighted static finding **B3**: [live-auth.js:32-34](../../backend/tests/helpers/live-auth.js#L32-L34) directly parses `backend/.env` via `dotenv.parse(fs.readFileSync(...))` instead of reading external `process.env`, blocking `test:integration` until target safety / credential loading is verified without touching user `.env`.

### Correction 3 — Reconciled Actual Statement, Concurrency, Timeout & Cost Budgets
- Reconciled the earlier `40–160` summary discrepancy vs Stage 5's `180`-statement cap: Stages 2–5 are consistently bounded at **`40–180` workload / `80–280` total** (`Stage 2: 40+40=80`, `Stage 3: 90+60=150`, `Stage 4: 150+80=230`, `Stage 5: 180+100=280`).
- Added complete campaign accounting across **Stages 1A–1D (~`165` est across `1B=30`, `1C~44`, `1D~11+80`)**, **Stages 2–5 (`740` total: `460` workload + `280` reserve)**, **Existing Step 1.2 `test:foundation:live` (`600` workload + `200` reserve = `800` total, `10 min`, `<= 2` writers)**, **Existing Phase 0 `test:integration` (no built-in SQL counter in `live-auth.js`; estimated ~`300` statements; `45s` SQL / `60s` HTTP/socket timeouts)**, and **Stage 6 (`600 + 200 = 800`, `<= 10 min`)**, yielding a reconciled **~`2,805`-statement worst-case cumulative estimate**.
- Stated explicitly that counting SQL statements does **not** guarantee RU or dollar cost bounds, and marked TiDB Cloud Starter spending/RU caps and `SLOW_QUERY` availability as **UNVERIFIED prerequisites** to check in TiDB Cloud before Stage 1B.

### Correction 4 — Statically Audited Executable Command Matrix
- Inspected `backend/package.json`, `backend/scripts/*`, `backend/tests/diagnostics/database-latency.js`, `backend/tests/helpers/*`, `backend/tests/integration/*`, and `backend/tests/foundation-live/*`.
- Classified every command explicitly as: **Implemented & verified**, **Blocked on `.env`/target verification**, or **NOT YET IMPLEMENTED** (`Stages 2–6` `test:matchmaking:live` placeholder removed from runnable command snippets and moved cleanly to design-only status), along with exact argument/directory requirements (`chatzy-latency-diagnosis-*`) and write/DDL effects.

### Correction 5 — Recovery Safety, Budgeted Cleanup & Timeout Transparency
- Kept exact-ID pre-write manifests (`chatzy-*-fixtures-<runId>.json`, `mode: 0o600`, `flag: 'wx'`), `control.destroy()` + locked canonical `critical-maintenance` reconciliation on `WRITE_OUTCOME_UNKNOWN`, and zero wildcard deletions.
- Required cleanup/reconciliation statements to have dedicated reserved budget capacity (`2` in 1B, `40–100` in 2–5, `200` in Step 1.2/Stage 6).
- **Removed unsafe automatic instance/branch teardown wording:** explicitly barred deleting or wiping any disposable Starter instance/branch while an unresolved recovery manifest or unverified `WRITE_OUTCOME_UNKNOWN` evidence exists without operator review.
- Separated preserved `3,000 ms` / `5,000 ms` / `8,000 ms` production deadlines cleanly from longer preflight/migration/helper timeouts (`15,000 ms` / `30,000 ms` / `45,000 ms` / `60,000 ms`).

---

## 3. Unresolved Prerequisites Before Any Live Authorization

1. **B1:** Dedicated disposable TiDB Cloud Starter instance (`chatzy` schema, `0` real student records, separated least-privilege roles).
2. **B2:** Bootstrap verification for legacy `users` & `verification_otps` tables on an empty Starter instance before running `001` or `002` scripts.
3. **B3:** Safe credential isolation so `live-auth.js` (`backend/.env` direct reader) and `config.js` never touch shared/production databases or alter `backend/.env`.
4. **B4:** Running authorized Stage 1B latency diagnostic first to diagnose Step 1.2's unresolved concurrent-report `DB_OPERATION_TIMEOUT` against real TiDB RTT.
5. **B5:** Confirming TiDB Cloud Starter spending/RU quota controls and `SLOW_QUERY` metric availability in TiDB Cloud before Stage 1B.
6. **B6:** Separate authorization & implementation of the missing Step 1.7B integrated runtime test harness (`test:matchmaking:live`) after Stage 1 passes.

---

## 4. Explicit Authorization Boundaries & Static Verification Summary

- **No live TiDB operation is authorized now.** Separate human gates govern **1A -> 1B -> 1C -> 1D -> Harness build + Stages 2..5 -> Stage 6 (`10`-client max)**. Live `250`/`500` tiers remain prohibited.
- **Static checks only (zero servers/DBs/runtime tests launched):** verified clean `feature/phase1-step1.6` @ `8b0010d16340994ba92b8c1d52c958a2f4faf2ef`, `git diff --check` clean, `0` trailing-whitespace lines in both updated/new docs, `MATCHMAKING_ENABLED=false` intact, `0` temp manifests, and review archive `<external-review-archive>\chatzy-step1.7b-plan-corrections-review.zip` verified cleanly.
