# chatZy — Phase 1 Step 1.7B: Stage 4 Safety & Admin Moderation Harness Report

- **Date:** 2026-12-11 (Asia/Calcutta)
- **Branch / HEAD:** `feature/phase1-step1.6` (`8b0010d16340994ba92b8c1d52c958a2f4faf2ef`)
- **Authoritative Spec Followed:** [STEP1.7B-LIVE-TIDB-TEST-PLAN.md §4–§5](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L114-L149) (**Stage 4 Safety & Admin Moderation — 4 synthetic users: 2 participants + 2 administrators**)
- **Normal App Configuration Preserved:** `MATCHMAKING_ENABLED=false` (verified `config.matchmaking.enabled === false`), `backend/.env` unmodified, `3,000 / 5,000 / 8,000 ms` matchmaking deadlines & `DatabaseAdmission` defaults (`2` slots / `250 ms` ordinary lanes, `1` slot / `1,000 ms` critical lanes) untouched
- **Execution Mode During This Task:** **Offline implementation & mocked-pool verification ONLY (`0` live TiDB connections, `0` privilege changes, `0` DDL/migrations, `0` Stage 5/6 or concurrent probe runs, `0` commits/pushes)**

---

## 1. Implementation Inventory

Extended the isolated live matchmaking harness and test suite strictly for Stage 4 Safety & Admin Moderation without touching production runtime files or inventing unsupported admin endpoints:

| File | Role & Changes |
|---|---|
| [matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js#L57-L2055) | Adds `STAGE4_LIMITS`, `isAllowedStage4WorkloadSql()`, pre-dispatch `manifest.reports` and `manifest.blocks` persistence in `authorizeAndCountSql()`, default 4-user / 2-session seeding (`users[0..1]` participants, `users[2..3]` authorized `adminUserIds`), `stage4Cleanup` receipt reporting, and `runStage4Validation(h)`. |
| [stage4.test.js](../../backend/tests/matchmaking-live/stage4.test.js#L1-L12) | Opt-in live Stage 4 test entrypoint gated by `CHATZY_MATCHMAKING_LIVE === '1'` and `CHATZY_MATCHMAKING_STAGE` selector (`'4'`), calling `executeLiveStage('stage4', runStage4Validation)`. |
| [backend/package.json](../../backend/package.json#L17-L22) | Preserves `test:matchmaking:live` and adds `"test:matchmaking:live:stage4": "node --test --test-concurrency=1 tests/matchmaking-live/stage4.test.js"`. |
| [matchmaking-stage4-harness.test.js](../../backend/tests/matchmaking-stage4-harness.test.js#L1-L674) | Deterministic offline regression suite (4 tests) covering Stage 4 SQL allowlists & Stage 2/3 isolation, full `runStage4Validation(h)` end-to-end execution, default-deny admins & active-match suspension & self-suspension rejection, and manifest-before-write uncertain `COMMIT` recovery & cleanup budget exhaustion. |
| [foundation-store.js](../../backend/tests/helpers/foundation-store.js#L64-L68) | Test-double fix in `SELECT r.* FROM user_reports` moving `values[index++]` evaluation outside `.filter(...)` callbacks so multi-report `status='OPEN'` pagination returns all matching rows deterministically. |

### Supported Moderation Endpoints Verified (Zero Invented Endpoints)

Inspected [backend/src/safety/routes.js](../../backend/src/safety/routes.js#L47-L64), [backend/src/safety/service.js](../../backend/src/safety/service.js#L49-L120), [backend/src/safety/coordinator.js](../../backend/src/safety/coordinator.js#L642-L870), [backend/src/matchmaking/runtime.js](../../backend/src/matchmaking/runtime.js#L906-L945), [backend/src/matchmaking/events.js](../../backend/src/matchmaking/events.js#L322-L429), and [backend/src/matchmaking/repository.js](../../backend/src/matchmaking/repository.js#L231-L370):

- **Participant Socket.IO safety actions:** `safety:block` (`{ requestId, epoch, knownRevision, matchId }`) and `safety:report` (`{ requestId, epoch, knownRevision, matchId, category }`). No HTTP block/report routes exist.
- **Administrator HTTP safety routes (mounted only when enabled at `/api/admin/safety`):**
  - `GET /api/admin/safety/reports` (query: `limit` `1..25`, `status` `OPEN|REVIEWING|RESOLVED|DISMISSED`, opaque AES-256-GCM actor-bound `cursor`).
  - `POST /api/admin/safety/reports/:reportId/review` (exact body `{ operationId, expectedReviewVersion, status, resolution }`). No user-unban, direct user-lookup, or extra admin endpoints exist or were fabricated.

---

## 2. Test Scenarios Covered

### A. Shared Stage 4 Suite (`runStage4Validation(h)` — `4` Users: `2` Participants + `2` Admins)

Reused identically between live TiDB (`stage4.test.js`) and deterministic offline tests (`matchmaking-stage4-harness.test.js`):

1. **Pre-Report Authorization Boundaries:**
   - Unauthenticated `GET /api/admin/safety/reports` -> `401 UNAUTHORIZED_SESSION`.
   - Unauthorized Participant A (`users[0]`) `GET /api/admin/safety/reports` -> `403 ADMIN_FORBIDDEN`.
   - Unauthorized Participant B (`users[1]`) `POST /api/admin/safety/reports/:id/review` -> `403 ADMIN_FORBIDDEN`.
   - Cross-origin `POST` (`Origin: https://untrusted.example`) -> `403` (`ORIGIN_NOT_ALLOWED` / `'Forbidden origin'`).
   - Authorized Admin 1 (`users[2]`) empty listing -> `200 REPORTS_LISTED` (`reports: []`, `nextCursor: null`); Admin 2 (`users[3]`) unknown report ID -> `404 REPORT_NOT_FOUND`.
2. **Match 1 — Concurrent Duplicate Reporting (`settledConcurrent`), Idempotency & Persistent Participant Denial:**
   - Connects `a1` (`users[0]`), `b1` & `b2` (`users[1]` two tabs) sequentially (to avoid burst handshake collisions), forms published **Match 1 (`m1Id`)**.
   - Runs concurrent duplicate reporting via `settledConcurrent([() => h.runtime.service.report(h.actor(0, 0), m1Id, 'harassment'), () => h.runtime.service.report(h.actor(0, 0), m1Id, 'spam')])` (preserving DB-level concurrency without hitting `GatewayRates` `3 / 10 min` bursts and avoiding single-socket `MatchingEngine.#command` coalescing): verifies `1` `'created'` and `1` `'already_exists'` sharing one UUID v4 `reportAId` and one `OPEN` DB row (`review_version: 0`).
   - Emits Socket.IO `safety:report` retry from `a1` -> `DUPLICATE_REPORT` + `safety:confirmed` (`result: 'already_exists'`, same `reportAId`), followed by Participant B `b1` filing reciprocal `safety:report` (`REPORTED`, distinct `reportBId`) while Match 1 stays `ACTIVE`.
   - Confirms Participants A & B remain denied (`403`) on real `reportBId` / report listing, then ends Match 1 via `a1` `match:leave` (verifying `b1` receives `match:ended` `partner_left` + 24h `reportWindowEndsAt`).
3. **Admin Cursor Pagination, Strict Schema Validation & Two-Admin CAS Review Race:**
   - Admin 1 paginates `?limit=1&status=OPEN` (`page1` + `nextCursor`, `page2` -> `nextCursor: null` covering `[reportAId, reportBId]`).
   - Verifies Admin 2 cannot reuse Admin 1's actor-bound `nextCursor` (`400 INVALID_CURSOR`), and extra properties (`subjectId`) return `400 INVALID_PAYLOAD`.
   - Admin 1 claims `reportAId` (`OPEN -> REVIEWING`, `expectedReviewVersion: 0`) -> `200 REVIEW_APPLIED` (`reviewVersion: 1`); verifies idempotent replay (`200 REVIEW_ALREADY_APPLIED`) and conflicting payload reuse (`409 OPERATION_ID_REUSED`).
   - Runs concurrent two-admin CAS race via `settledConcurrent` on `reportAId` (`expectedReviewVersion: 1`: Admin 1 `RESOLVED/no_action` vs Admin 2 `DISMISSED/dismissed`) -> exactly `1` `200 REVIEW_APPLIED` (`reviewVersion: 2`) and `1` `409 REVIEW_CONFLICT`; post-terminal mutation returns `409 INVALID_STATE`.
   - Admin 2 independently dismisses `reportBId` (`DISMISSED/dismissed`); both participants remain `active`.
4. **Match 2 — Active `safety:block`, Duplicate & Reciprocal `safety:block`, and Pair Exclusion:**
   - Forms Match 2 (`m2Id`); `a1` submits `safety:report` (`reportCId`, `'threat_or_safety'`).
   - `a1` submits active-match `safety:block({ matchId: m2Id })` -> `BLOCKED`, terminating `m2Id` (`ENDED / PUBLISHED / blocked` in DB, `a1` `match:ended` `left`, `b1` `partner_left`, `RoomManager` `rooms === 0`).
   - Repeats `a1` post-match `safety:block` -> `BLOCK_ALREADY_EXISTS`; executes reciprocal `b1` `safety:block({ matchId: m2Id })` -> `BLOCKED`, asserting both `(A->B)` and `(B->A)` rows exist in `user_blocks` and `repository.reciprocalBlock === true`.
   - Confirms blocked pair re-joining stays `QUEUED` across `engine.step()` (`0` matches formed); cancels `a1`, leaving `b1` queued and `b2` connected.
5. **Admin 2 `account_suspended`, Multi-Session DB Revocation & Forced Socket Disconnect:**
   - Admin 2 suspends `users[1]` via `POST /api/admin/safety/reports/${reportCId}/review` (`RESOLVED / account_suspended`).
   - Verifies both `b1` and `b2` disconnect immediately, `engine.gauges().queued` drops to `0`, `users[1].status === 'disabled'`, `2/2` rows in `auth_sessions` for `users[1]` have `revoked_at !== null`, `/api/auth/me` returns `401` and Socket.IO reconnect fails (`ok: false`), while `a1` remains connected (`STATE`, `200`) with zero `'account_suspended'` or partner `userId` leakage.
6. **Invariants & Exact-ID Cleanup:**
   - Asserts `engine.assertInvariants()`, `rooms === 0`, `coordinator.pendingOps === 0`, and executes `h.cleanup()` verifying exact removal of all `3` reports, `2` blocks, `2` matches, `8` sessions, and `4` users plus identical `beforeFingerprint === afterFingerprint` and manifest deletion.

### B. Additional Offline Deterministic Regression Coverage (`matchmaking-stage4-harness.test.js`)

1. **Allowlist & Stage Isolation Test:** Confirms Stage 2 & Stage 3 SQL allowlists stay closed to `user_blocks`, `user_reports`, `UPDATE user_reports`, and `UPDATE users SET status='disabled'`; confirms `isAllowedStage4WorkloadSql` and `isAllowedCleanupSql` reject unowned IDs, self-blocks, invalid categories, mismatched `(status, reviewed_at, reviewed_by, resolution)` tuples, oversized `LIMIT` values, and `LIMIT 10001`.
2. **Default-Deny Admins, Active-Match Suspension & Self-Suspension Rejection:** Verifies `adminUserIds: []` rejects `/api/admin/safety/reports` (`403 ADMIN_FORBIDDEN`); verifies `account_suspended` during an *active* match sends generic `partner_left` without leaking `'account_suspended'` (`end_reason='account_suspended'` in DB); and verifies `409 SELF_SUSPENSION_NOT_ALLOWED` when an authorized admin reviews a report where they are `subject_id`.
3. **Manifest-Before-Write & Uncertain `COMMIT` Reconciliation + Cleanup Retention:** Confirms `INSERT INTO user_reports` and `INSERT INTO user_blocks` persist resource keys synchronously to disk (`manifestPath`) before wire dispatch; confirms `commit-after` (`WRITE_OUTCOME_UNKNOWN`) faults on `safety:report`, `safety:block`, and `account_suspended` review reconcile cleanly via `cleanup()`; confirms cleanup budget exhaustion preserves the manifest containing `reports`, `blocks`, and `matches` and blocks new runs (`FIXTURE_RECOVERY_REQUIRED`); and confirms workload budget exhaustion preserves cleanup reserve.

---

## 3. Required Privileges on `user_blocks` & `user_reports` *(Static Inspection Only — No Grants Modified)*

Previously documented Stage 2–3 grants on `chatzy-step17b-test` give `.stage1_dml` `SELECT, SHOW VIEW ON chatzy.*` plus `INSERT, UPDATE, DELETE` only on `chatzy.users`, `chatzy.auth_sessions`, and `chatzy.matches`.

| Table | Exact SQL Verbs Used in Stage 4 | Required Grant Change Before Live Stage 4 | Modified Now? |
|---|---|---|---|
| `chatzy.users` | `SELECT`, `INSERT`, `UPDATE` (`status='disabled'`), `DELETE` | Already granted to `.stage1_dml` | No |
| `chatzy.auth_sessions` | `SELECT`, `INSERT`, `UPDATE` (`revoked_at`), `DELETE` | Already granted to `.stage1_dml` | No |
| `chatzy.matches` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` | Already granted for Stage 3 | No |
| `chatzy.user_blocks` | `SELECT`, `INSERT`, `DELETE` | **`GRANT INSERT, UPDATE, DELETE ON \`chatzy\`.\`user_blocks\` TO '<prefix>.stage1_dml'@'%';`** *(min `INSERT, DELETE`)* | **No (Blocked for live)** |
| `chatzy.user_reports` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` | **`GRANT INSERT, UPDATE, DELETE ON \`chatzy\`.\`user_reports\` TO '<prefix>.stage1_dml'@'%';`** | **No (Blocked for live)** |

*(Zero DDL, `DROP`, `ALTER`, `TRUNCATE`, `SUPER`, or `*.*` grants permitted.)*

---

## 4. Measured Offline SQL Budgets (`STAGE4_LIMITS`) & RU Caveat

Like Stage 3, the pre-implementation planning table in [STEP1.7B-LIVE-TIDB-TEST-PLAN.md §5](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L137) (`150` workload / `80` cleanup / `230` total) predated measurement of `verifyEnabledSchema()` (`24` SQL), per-event Socket/Engine authorization, dual-transaction `SafetyService.review` (`adminContext` + `reportContext` + `review` = `~18–21` SQL per HTTP review call), and digest fingerprinting (`24` precheck, `24` cleanup verify).

Empirical offline measurement (`STAGE4_MOCK_RECEIPT`):

| Phase | Measured Offline Count | Configured Hard Cap (`STAGE4_LIMITS`) | Timeouts & Deadlines Preserved |
|---|---:|---:|---|
| **Precheck** (`verifiedConnection`, `PRECHECK_SQL`, `inspectDatabase`, `beforeFingerprint`) | **`44`** | **`50`** | `30,000 ms` connect / `15,000 ms` helper SQL |
| **Workload** (`seed`, `verifyEnabledSchema`, Match 1 & Match 2, duplicate report, reciprocal block, 2-admin CAS race, pagination, `account_suspended`) | **`493`** | **`600`** | **`150,000 ms`** workload deadline; **`3,000 / 5,000 / 8,000 ms`** preserved |
| **Cleanup & Verify** (reconcile + exact-ID deletes for `3` reports / `2` blocks / `2` matches / `8` sessions / `4` users + `COUNT(*)` + `PRECHECK_SQL` + `afterFingerprint`) | **`61`** | **`140`** | **`45,000 ms`** cleanup reserve / `15,000 ms` helper SQL |
| **Grand Total (100% Metered)** | **`598`** | **`790`** | Strictly `<= 800` campaign safety ceiling; zero unmetered SQL |

- **SQL Statement Counts vs. TiDB Cloud RUs:** Statement ceilings (`50 / 600 / 140 = 790`) act strictly as local circuit breakers. They do **not** establish or cap TiDB Cloud RU consumption or billing, which depend on row locks, index scans, CAS retries, TLS handshakes, and metadata queries. External TiDB Cloud Starter `$0` spending limits and RU quota checks remain mandatory before live execution.

---

## 5. Offline Verification Results

| Check | Command | Observed Result |
|---|---|---|
| Syntax checks (`node --check`) | `matchmaking-live.js`, `foundation-store.js`, `stage4.test.js`, `matchmaking-stage4-harness.test.js` | **Exit `0`** |
| Stage selector & opt-in isolation | `CHATZY_MATCHMAKING_LIVE=1 CHATZY_MATCHMAKING_STAGE=3 node --test backend/tests/matchmaking-live/stage4.test.js` & un-opted `executeLiveStage('stage4', ...)` check | **0 fail, 1 skipped**; rejects cleanly with `MATCHMAKING_LIVE_OPT_IN_REQUIRED` |
| Targeted Stage 4 offline + live-skip suite | `node --test --test-timeout=15000 backend/tests/matchmaking-stage4-harness.test.js backend/tests/matchmaking-live/stage4.test.js` | **4/4 PASS, 1 skipped**, `0` fail (`1,780.79 ms`) |
| Complete backend unit suite | `npm --prefix backend test` | **826/826 PASS** (`0` fail, `0` cancelled, `0` skipped, `65,244.51 ms`) |
| Diff hygiene, manifests & production config | `git diff --check`, `$env:TEMP\chatzy-*fixtures*.json`, `git diff -- backend/src/db* backend/src/safety backend/.env` | **`DIFFCHECK_EXIT=0`**, **`TEMP_MANIFESTS=0`**, zero production / `.env` edits |

---

## 6. Prerequisites Before Live Stage 4 Execution *(Separate Authorization Required)*

1. Confirm disposable target `chatzy-step17b-test` has **`0` rows** across all `6` tables, **`0`** `%TEMP%\chatzy-*fixtures*.json` manifests, and active TiDB Cloud Starter **`$0` spending limit + free RU headroom**; verify separation from protected `chatzy-db`.
2. Obtain explicit authorization for the Stage 4 privilege grant on `.stage1_dml` ONLY (do not add DDL grants):
   ```sql
   GRANT INSERT, UPDATE, DELETE ON `chatzy`.`user_blocks` TO '<prefix>.stage1_dml'@'%';
   GRANT INSERT, UPDATE, DELETE ON `chatzy`.`user_reports` TO '<prefix>.stage1_dml'@'%';
   ```
3. Obtain separate explicit operator authorization to run **Stage 4 once** (`0` automatic retries, `0` Stage 5/6 runs):
   ```powershell
   npm --prefix backend run test:matchmaking:live:stage4
   ```
   *(Using isolated `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg`, `CHATZY_MATCHMAKING_LIVE=1`, `CHATZY_DISPOSABLE_TEST_DB=1`, `CHATZY_TEST_DB_TARGET`, `CHATZY_TEST_DB_TENANT_PREFIX`, `CHATZY_TEST_ENV_FILE`, with normal `MATCHMAKING_ENABLED=false` preserved.)*
