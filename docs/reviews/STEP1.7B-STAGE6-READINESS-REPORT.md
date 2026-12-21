# chatZy — Step 1.7B Stage 6 Readiness Report

- **Date:** 2026-12-19
- **Branch / Baseline:** `feature/phase1-step1.6` (`STAGE_5_PASS` completed on `chatzy-step17b-test` at `2026-12-19T03:57:44Z`)
**Inspection Scope:** Read-only audit of Step 1.7B plans, Stage 1–5 reports, Stage 5 PASS evidence, harness/test implementations, offline test execution, and post-Stage-5 database cleanliness (**no live Stage 6 execution**, no edits to code, deadlines `3s / 5s / 8s`, admission settings, `backend/.env`, grants, schemas, or `chatzy-db`).

## Final Decision

**`STAGE_6_NOT_READY`**

Stage 6 (`10`-client bounded live load check `MM-PERF-001`) has **no implemented live harness, no `stage6.test.js` / `test:matchmaking:live:stage6` entrypoint, and no offline Stage 6 validation tests**, alongside unimplemented Plan §E live abort monitors and two sibling Stage 5-plan live suites (`test:foundation:live` and bounded `test:integration`) that have not yet run against `chatzy-step17b-test`.

---

## 1. Stage 6 Objective & Scope

Per [STEP1.7B-LIVE-TIDB-TEST-PLAN.md §4–§5](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L120-L149) and [phase1-test-plan.md §B.10 / §E](../phase1-test-plan.md#L271-L380):

- **Objective (`MM-PERF-001`):** Execute a bounded **10-synthetic-student** integrated live matchmaking load check against the disposable TiDB Cloud Starter instance `chatzy-step17b-test` to validate multi-client pairing, churn, telemetry, invariants (`I1..I18`), and exact-ID cleanup under real remote TiDB latency.
- **Explicit tier boundary:** Live `50`, `100`, `250`, and `500` client cloud tiers remain **prohibited** (`250`-client scale remains offline-only via Step 1.7A [offline-load.js](../../backend/tests/stress/offline-load.js)).
- **Prescribed workload phases (`STEP1.7B-LIVE-TIDB-TEST-PLAN.md:120`):**
  - `10` synthetic users (`<= 10/s` gradual ramp; zero real accounts or chat traffic)
  - `30 s` warmup -> `60 s` steady state -> `30 s` bounded churn (compatible cohorts, odd waiters, reciprocal blocks, `match:cancel`, `match:skip`, `match:leave`, disconnect churn)
  - Exact-ID reconciled cleanup and fingerprint verification

---

## 2. Components & Database Operations Stage 6 Will Exercise

| Component / Path | Database & Runtime Operations Tested Under 10-Client Load |
|---|---|
| `createMatchmakingRuntime({ enabled: true, pool })` | `verifyEnabledSchema()`, startup scoped epoch recovery (`deployment_id = h.scope`), health probe |
| `DatabaseAdmission` (`db-admission.js`, `connectionLimit: 8`) | 5 lanes (`authentication: 2`, `foreground: 2`, `background: 2`, `critical-interactive: 1`, `critical-maintenance: 1`), `250 ms` ordinary / `1,000 ms` critical permit wait ceilings |
| `SocketGateway` & session runtime (`events.js`, `session.js`) | Authenticated Socket.IO handshakes (`inspectSession`), single-socket ownership fences, `match:join` / `cancel` / `skip` / `leave` acks |
| `MatchingEngine` & `CandidateReader` | Periodic scheduler (`<= 4` passes/s, `<= 20` candidate reads/s), cohort eligibility SQL, `user_blocks` filtering, reservation backpressure (`<= 4` workers contending on `2` `background` slots) |
| `MatchmakingRepository` (`deadline.js` `3s / 5s / 8s`) | Pessimistic transactions (`BEGIN PESSIMISTIC`, `lockUsers`, `lockSessions`, `createPending`, `activate`, `markPublished`, `end`, `reconcileCreation`, `reconcileSafety`) |
| `SafetyService` & `RoomManager` | `safety:block` / reciprocal block exclusion during cohorts, private room binding, clean disconnect/teardown |

---

## 3. Prescribed Safety Controls, SQL Budgets & Cleanup Architecture

Planned Stage 6 controls ([STEP1.7B-LIVE-TIDB-TEST-PLAN.md §3, §5, §8](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L68-L149)):

- **Isolation & auth:** `CHATZY_DISPOSABLE_TEST_DB=1`, shared-gateway + explicit tenant prefix, `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg` (`.stage1_dml`), strict `TLSv1.3`, `targetProof` WeakMap verification, `0` pre-run recovery manifests, and bounded `PRECHECK_SQL` empty 6-table precheck before `beforeFingerprint`.
- **Plan Budgets (`STEP1.7B-LIVE-TIDB-TEST-PLAN.md:141`):**
  - Workload cap: **`600`** SQL statements (`<= 2` concurrent test writers inside `connectionLimit: 8`)
  - Cleanup reserve: **`200`** SQL statements
  - Total ceiling: **`800`** SQL statements (hard wall-clock cap: **`600 s` / `10 min`**)
  - Preserved production timeouts: `3,000 ms` SQL (`sqlCall`), `5,000 ms` reservation/coordinator settle, `8,000 ms` parent operation (`withDeadline`), `30,000 ms` connect, `15,000 ms` cleanup/helper SQL.
- **Plan §E Abort Thresholds (`phase1-test-plan.md:378`, `STEP1.7B-LIVE-TIDB-TEST-PLAN.md:149`):** Stop workload (preserving cleanup reserve) on invariant failure (`I1..I18`), duplicate match/owner, real-row interaction, cleanup ownership mismatch, **`>= 5` DB timeouts/min**, **`3` consecutive `10 s` windows with DB `p95 > 1,000 ms`**, **unexpected error rate `> 2%` (`>= 50` outcomes)**, **CPU `> 85%` (`10 s`)**, **event-loop `p95 > 100 ms` (`10 s`)**, or **RSS `> 512 MiB` / `> +128 MiB`**.
- **Cleanup & recovery:** Manifest-before-write (`0o600`, zero PII), drain workers (`runtime.shutdown`), `cleanupStage = 'reconcile' -> 'delete' -> 'verify'`, reverse-dependency exact-ID deletes (`user_reports` -> `user_blocks` -> `matches` -> `auth_sessions` -> `verification_otps` -> `users`), `afterFingerprint === beforeFingerprint`, retaining the manifest on any uncertainty (`FIXTURE_RECOVERY_REQUIRED`).

---

## 4. Prior Stage Baseline (Stage 1 – Stage 5 Completed Evidence)

| Stage / Gate | Result | Measured Evidence on `chatzy-step17b-test` / Offline |
|---|---|---|
| **Stage 1A / B0 / B1 / 1D** | `PASS` | `chatzy` database created, 6 tables bootstrapped/migrated (`users`, `verification_otps`, `auth_sessions`, `matches`, `user_blocks`, `user_reports`), strict `TLSv1.3`, `.stage1_ro`/`.stage1_dml` scoped |
| **Stage 1B (`database-latency.js`)** | `PASS` | Verified Dec 11 & re-verified Dec 19 (`23/30` SQL, `p50 = 162.61 ms`, `p95 = 349.83 ms`, warm `users FOR UPDATE = 156.68–159.88 ms`, tail outlier `empty_before = 1,509.93 ms`) |
| **Stage 1C (`db:preflight:safety`)** | `PASS` | Locking preflight & cleanup verified cleanly (`0` remaining rows, `0` manifests) |
| **Stage 2 (`test:matchmaking:live:stage2`)** | `STAGE_2_PASS` | `1` user / `2` tabs, `143/200` SQL, `0` leftover rows/manifests |
| **Stage 3 (`test:matchmaking:live:stage3`)** | `STAGE_3_PASS` | `2` users / `4` tabs, `3` matches, `386/510` SQL, `0` leftover rows/manifests |
| **Stage 4 (`test:matchmaking:live:stage4`)** | `STAGE_4_PASS` | `2` participants + `2` admins moderation suite, `592/790` SQL, `0` leftovers |
| **Stage 5 (`test:matchmaking:live:stage5`)** | `STAGE_5_PASS` | Completed `2026-12-19T03:57:44Z` (`135.80 s`, `44` precheck + `8` warmup + `541` workload + `69` cleanup = `662/840` SQL; `5` dropped-commit recoveries; DB `p50 = 164.12 ms`, `p95 = 335.69 ms`, `max = 2,474.73 ms`; `0` `DB_OPERATION_TIMEOUT`; `6/6` tables empty, `0` manifests) |

---

## 5. Blocking Gaps & Missing Implementation (Evidence for `STAGE_6_NOT_READY`)

1. **Missing Stage 6 Live Harness, Runner & Offline Tests:**
   - [backend/package.json](../../backend/package.json#L16-L23) defines scripts through `test:matchmaking:live:stage5` only; there is no `test:matchmaking:live:stage6` (or live `concurrency`) script.
   - `backend/tests/matchmaking-live/` contains `stage2.test.js`, `stage3.test.js`, `stage3-concurrent-probe.test.js`, `stage4.test.js`, and `stage5.test.js` only (**no `stage6.test.js`**).
   - `matchmakingLive()` in [matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js#L502-L505) only accepts `['stage2', 'stage3', 'stage4', 'stage5', 'concurrency']` (no `STAGE6_LIMITS`, `isAllowedStage6WorkloadSql`, or `runStage6Validation`).
   - Existing [matchmaking-concurrency.js](../../backend/tests/helpers/matchmaking-concurrency.js#L70-L76) and `CONCURRENCY_LIMITS` (`matchmaking-live.js:87-102`) implement an offline rehearsal harness capped at `maxUsers = 8` (`2, 4, 8`) with single-wave connect/join/leave — **not** Stage 6's `10`-user `30s` warmup + `60s` steady + `30s` churn workload (`MM-PERF-001`).
   - Step 1.7A's [offline-load.js](../../backend/tests/stress/offline-load.js#L13) runs an in-memory SQL model only and explicitly forbids non-loopback sockets (`OFFLINE_EXTERNAL_CONNECTION_FORBIDDEN`).

2. **Unimplemented Plan §E Sliding-Window Abort Monitors & Unreconciled SQL Budget:**
   - Stage 6's continuous abort triggers (`>= 5` DB timeouts/min, `3` consecutive `10 s` windows with DB `p95 > 1,000 ms`, unexpected error rate `> 2%` over `>= 50` outcomes, CPU `> 85%` / event-loop `p95 > 100 ms` / RSS `> +128 MiB`) are not wired into `matchmakingLive` / `matchmaking-concurrency.js`.
   - **Budget calibration gap:** `matchmakingLive` already consumes **`44` precheck queries** before workload begins (`44` not currently reserved inside Stage 6's planned `600` workload + `200` cleanup = `800` total table row). Stage 4 used `592` total queries (4 users) and Stage 5 used `662` total queries (4 users, `541` workload). Sustaining `10` clients across `120 s` (`30s` warmup + `60s` steady + `30s` churn) will exceed `600` workload / `800` total SQL unless churn/pairing/session frequency and prepared-statement warmup are bounded and measured offline first.

3. **Unexecuted Stage 5 Plan Sibling Live Suites & WAN Admission Pacing Dependency:**
   - [STEP1.7B-LIVE-TIDB-TEST-PLAN.md §4 (L119), §8 (L215)](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L119) and [STEP1.7B-STAGE5-FAILURE-RECOVERY-REPORT.md §5](STEP1.7B-STAGE5-FAILURE-RECOVERY-REPORT.md#L86-L89) also scoped separately authorized live runs of `test:foundation:live` (`2` files, `1,600` tracked ceiling) and bounded `test:integration` (`5` files / `13` `liveAuth()` harnesses using §5.1 `integration-sql-meter.js`), neither of which has yet been executed live against `chatzy-step17b-test` (live child-process SQL meter behavior in `integration-sql-meter.js` remains offline-only).
   - Stage 5 live connect times (`1,123–1,384 ms`) and offline burst rehearsal (`50%` reject at `4` burst, `62.5%` reject at `8` burst) confirm that `10` users ramping too fast against `DatabaseAdmission`'s `2`-slot / `250 ms` `authentication`/`foreground` permits will trigger expected `DB_ADMISSION_TIMEOUT` load-shedding unless Stage 6 explicitly spaces handshakes (`~1` per `1.5–2.0 s` within `<= 10/s`) and distinguishes expected overload rejections cleanly.

---

## 6. Offline Verification Results (Executed Read-Only Check)

Executed offline regression suites without setting any live opt-in flags:

| Check | Result | Notes |
|---|---|---|
| Targeted offline suite (`matchmaking-concurrency.test.js`, `matchmaking-live-harness.test.js`, `matchmaking-stage4-harness.test.js`, `matchmaking-stage5-harness.test.js`, `step17b-safety-remediation.test.js`, `offline-stress.test.js`) | **63/63 PASS** (`0` fail, `0` skip, `63,903.51 ms`) | Confirms existing Stages 2–5, concurrency rehearsal (`2/4/8`), isolation gates, warmup accounting, and Step 1.7A 250-client harness remain green |
| `npm --prefix backend run test:matchmaking:live` (no opt-in) | **5 skipped, 0 fail** | Covers Stage 2, Stage 3 probe, Stage 3, Stage 4, Stage 5 only (no Stage 6) |
| `npm --prefix backend run test:foundation:live` (no opt-in) | **2 skipped, 0 fail** | Safely gated offline |
| `npm --prefix backend run test:integration` (no opt-in) | **13 skipped, 0 fail** | Safely gated offline |
| Full backend suite (`npm --prefix backend test`, unchanged source since Stage 5 PASS) | **832/832 PASS** | Verified prior to Stage 5 live PASS with zero code changes since |

---

## 7. Stage 5 Post-Cleanup Database & Repository State

Independent read-only check on `chatzy-step17b-test` (`step17b-ro.cfg`, `.stage1_ro`) and Git state after all tests finished cleanly:

- **Database:** `chatzy`, `tlsProtocol = TLSv1.3`, `emptinessOk = true`, `nonEmptyTables = []` (all 6 tables confirmed at `0` rows), `activeTrxCount = 0`.
- **Recovery manifests:** `0` unresolved `chatzy-*fixtures*.json` files in `%TEMP%`.
- **Preservation:** Production `deadline.js` (`3s / 5s / 8s`), `db-admission.js`, `backend/.env`, grants, schemas, and protected `chatzy-db` remain untouched.

---

## 8. Concrete Requirements Before `STAGE_6_READY_FOR_AUTHORIZATION`

1. Implement a dedicated bounded Stage 6 harness in [matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js) + [stage6.test.js](../../backend/tests/matchmaking-live/) + `test:matchmaking:live:stage6` supporting `10` synthetic students across `30 s` warmup -> `60 s` steady -> `30 s` churn, paced connection arrival, and optional `C1` warmup.
2. Implement Plan §E sliding-window abort checks (`>= 5` DB timeouts/min, `3 x 10 s` DB `p95 > 1,000 ms`, `> 2%` unexpected error rate, CPU/event-loop/RSS bounds) halting workload while preserving the reserved cleanup budget.
3. Add deterministic offline Stage 6 regression tests (`10`-user mocked WAN run verifying SQL counts stay inside the reconciled `precheck + warmup + workload + cleanup <= 800` budget, clean §E abort-and-cleanup, target-proof/TLS guards, and `0` leftovers) and pass the full `npm --prefix backend test` suite.
4. Decide explicitly whether Stage 5 sibling suites (`test:foundation:live` and bounded `test:integration` with §5.1 SQL meter) will execute on `chatzy-step17b-test` prior to Stage 6 Gate 4, then confirm Console RU headroom and `$0` spend limits before authorizing live Stage 6.
