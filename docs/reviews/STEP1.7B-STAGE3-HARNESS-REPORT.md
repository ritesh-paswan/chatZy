# chatZy — Phase 1 Step 1.7B: Stage 3 Two-Student Matchmaking Harness Report

- **Date:** 2026-12-11 (Asia/Calcutta)
- **Branch / HEAD:** `feature/phase1-step1.6` (`8b0010d16340994ba92b8c1d52c958a2f4faf2ef`)
- **Prior Stage:** Stage 2 live run passed on `chatzy-step17b-test` (`143/200` SQL statements, zero leftover rows or manifests)
- **Normal App Configuration:** `MATCHMAKING_ENABLED` unset in [backend/.env](../../backend/.env) (defaults to `false`; `config.matchmaking.enabled === false`; `NODE_ENV=development`; `DB_SSL=true`; `3,000 / 5,000 / 8,000 ms` deadlines preserved)
- **Execution Mode During This Task:** **Offline implementation and mocked DB verification ONLY (`0` live TiDB queries, `0` DDL/migrations, `0` commits or pushes)**

---

## 1. Implementation Inventory

Extended the isolated live matchmaking harness in [matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js#L1-L1251) and test suites without touching production matchmaking deadlines, `backend/.env`, or `chatzy-db`:

| File | Change & Role |
|---|---|
| [matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js#L29-L1251) | Adds `STAGE3_LIMITS`, `isAllowedStage3WorkloadSql`, synchronous pre-dispatch `manifest.matches` persistence before `INSERT INTO matches`, shared Stage 2/3 harness configuration (`stage: 'stage3'`, `2` users, `2` sessions each), `waitUntil` / `waitForPacket` / `waitForDisconnect` helpers, and `runStage3Validation(h)`. |
| [stage3.test.js](../../backend/tests/matchmaking-live/stage3.test.js#L1-L19) | Opt-in live Stage 3 test entrypoint guarded by `CHATZY_MATCHMAKING_LIVE !== '1'` and optional `CHATZY_MATCHMAKING_STAGE` selector (`'3'`), invoking `cleanup()` on failure. |
| [stage2.test.js](../../backend/tests/matchmaking-live/stage2.test.js#L1-L19) | Passes explicit `{ stage: 'stage2' }` and supports optional `CHATZY_MATCHMAKING_STAGE` selection (`'2'`) so Stage 3 live runs can target Stage 3 alone without re-running Stage 2. |
| [backend/package.json](../../backend/package.json#L16-L19) | Preserves `test:matchmaking:live` and adds single-stage scripts `test:matchmaking:live:stage2` and `test:matchmaking:live:stage3`. |
| [matchmaking-live-harness.test.js](../../backend/tests/matchmaking-live-harness.test.js#L642-L1057) | Adds `DELETE FROM matches` support in `createStage2MockDb` and four deterministic offline regression tests covering full Stage 3 two-student flows, 4-tab concurrent joins, `SKIP_COOLDOWN`, `user_blocks` exclusion, SQL allowlist isolation, and `match:create` uncertain/budget fault handling. |

### Safety Controls Preserved & Extended for Stage 3

1. **Zero Premature Config / `.env` Loading:** Importing `matchmaking-live.js` does not invoke `dotenv.config()` or read `config.js`. `matchmakingLive({ stage: 'stage3' })` enforces `CHATZY_MATCHMAKING_LIVE === '1'`, `resolveIsolatedTestDbConfig()`, `assertApprovedDisposableTargetProof()`, `assertNoFixtureRecovery()`, and `applySanitizedProcessEnv()` with ephemeral `JWT_SECRET`, `OTP_HMAC_KEY`, and synthetic domain `stage3-<runId>.test`.
2. **Pre-Run Empty Check, Strict TLS & Fingerprinting:** Preserves `verifiedConnection()`, bounded `PRECHECK_SQL` (`EXISTS(... LIMIT 1)` before `LIMIT 10001` fingerprint scans), `inspectDatabase(..., { requireEmpty: true })`, TLS `stream.encrypted && stream.authorized` checks on every pooled connection (`connectionLimit: 8`), and `beforeFingerprint === afterFingerprint` equality verification after cleanup.
3. **Manifest-Before-Write for Matches:** `authorizeAndCountSql()` validates every `INSERT INTO matches` template and parameter (`owned deploymentId`, owned distinct synthetic `userIds`, UUID v4 `id`/`creationKey`/`serverEpoch`) and atomically appends `{ id, creationKey }` to `manifest.matches` on disk (`mode: 0o600`) **before** dispatching the `INSERT` to `mysql2`.
4. **Stage-Scoped SQL Allowlists:** `isAllowedStage2WorkloadSql()` remains strictly unchanged (blocking `INSERT INTO matches` and Stage 3 match mutations). `isAllowedStage3WorkloadSql()` permits only exact `matches` (`creation_key` lookups, conflict checks, `INSERT`, `ACTIVE`/`PUBLISHED`/`ENDED`/`server_restart` updates, `reconcileCreation`) and `user_blocks ... FOR UPDATE` queries bound to owned synthetic fixtures and `END_REASONS`. Cleanup deletes run strictly inside `cleanupStage = 'delete'` via `isAllowedCleanupSql()`.

---

## 2. Test Scenarios Covered

### A. Shared Stage 3 Validation Flow (`runStage3Validation(h)`)

Reused identically across both live TiDB (`stage3.test.js`) and offline mocked TiDB tests (`matchmaking-live-harness.test.js`):

1. **Synthetic Seed & Scoped Epoch Recovery (`MM-DB-004/005/010`):**
   - Seeds `2` synthetic users and `4` synthetic `auth_sessions` (`2` sessions per student).
   - Creates `1` synthetic `PENDING` match under an `oldRepo` (`serverEpoch !== h.epoch`, same `deploymentId = h.scope`) using `MatchmakingRepository.createPending()`.
   - Starts `h.runtime.start()` (`verifyEnabledSchema`, `staleCandidates`, `classifyInterrupted`, `engine.boot`), asserting `ready === true`, `availability === 'READY'`, `recoveredCount === 1`, and DB row settled to `status === 'ENDED'`, `publication_state === 'ABORTED'`, `end_reason === 'server_restart'`.
   - Verifies `GET /api/health` returns `200` with `availability: 'READY'`.
2. **Two-Student Multi-Tab Connect, Concurrent Join Contention & Cancel:**
   - Connects `4` sockets (`a1`, `a2` for Student A; `b1`, `b2` for Student B), all starting at `IDLE` with `ownership: 'none'`.
   - Races `a1` and `a2` on `match:join` (`Promise.all`), asserting exact mutual exclusion (`['JOINED', 'OWNERSHIP_CONFLICT']`), secondary `match:state` `ownership: 'other'`, rejected secondary `match:cancel` (`OWNERSHIP_CONFLICT`), and clean owner `match:cancel` (`CANCELLED` → `IDLE`, `ownership: 'none'`).
3. **Match 1 (`match:found` Identity, Publication, Multi-Match Prevention & `match:skip`):**
   - Both `a1` and `b1` join concurrently (`JOINED`); wait for mutual `match:found` + `match:state` (`MATCHED`, `ownership: 'self'`, identical UUID v4 `matchId`, `mode: 'text'`, zero PII in sanitized `partner`).
   - Verifies secondary tabs (`a2`, `b2`) show `MATCHED` with `ownership: 'other'` and `match: null`.
   - Confirms `RoomManager` binds `1` private room containing exactly `[a1.client.id, b1.client.id]`, background `#markerWork` completes `markPublished`, and DB row reflects `status === 'ACTIVE'` and `publication_state === 'PUBLISHED'`.
   - Probes multi-match prevention while `MATCHED`: `a1`/`b1` `match:join` rejected with `ALREADY_MATCHED`; `a2`/`b2` `match:join` rejected with `OWNERSHIP_CONFLICT`; `engine.gauges().matches === 1`.
   - Executes `a1` `match:skip`: asserts `SKIPPED` (`QUEUED`, `ownership: 'self'`, new `searchId`), `a1` `match:ended` (`skipped`), `b1` `match:ended` (`partner_left`) returning to `IDLE` (`availability: 'READY'`, connected owner retaining `ownership: 'self'`), and DB row `ENDED / PUBLISHED / skip`.
4. **Match 2 (Re-Match Fallback & Active `match:leave`):**
   - `b1` re-joins against auto-requeued `a1`, forming `Match 2` (`match2Id !== match1Id`, active & `PUBLISHED`).
   - `b1` calls `match:leave({ searchId: null, matchId: match2Id })`, asserting `LEFT` (`IDLE`, `ownership: 'none'`), `a1` `partner_left` (`IDLE`, `ownership: 'self'`), and DB row `ENDED / PUBLISHED / left`.
5. **Match 3 (Abrupt Mid-Match Transport Disconnect & Queued Disconnect):**
   - Concurrent `match:join` forms `Match 3` (`match3Id !== match2Id`, `PUBLISHED`).
   - `b1` disconnects abruptly mid-match: `a1` receives `match:ended` (`partner_left`) and transitions to `IDLE`, `RoomManager` `rooms` drops to `0`, and DB row transitions to `ENDED / PUBLISHED / disconnect`.
   - Reconnects `b1`, calls `match:join` (`JOINED`), then disconnects `b1` while `QUEUED` and verifies `engine.gauges().queued === 0`.
6. **Session Revocation Preventing Further Matchmaking Actions:**
   - **HTTP `/api/auth/logout`:** Revokes `a1`, waits for socket `disconnect`, asserts `/api/auth/me` returns `401` and reconnect fails while `a2` remains unaffected (`match:status` → `STATE`).
   - **Live-Socket Direct DB Revocation:** Reconnects `b1`, sets `revoked_at` directly in `auth_sessions`, emits `match:join` on the live socket, and verifies `ack.ok === false`, `ack.code === 'SESSION_REVOKED'`, forced socket disconnect, reconnect rejection, `queued === 0`, and unaffected `b2` `match:status` → `STATE`.
7. **Invariants & Cleanup:** Asserts `engine.assertInvariants()`, `peakConnections <= 8`, `rooms === 0`, exact-ID cleanup of all `4` matches / `4` sessions / `2` users, `PRECHECK_SQL` empty DB, `afterFingerprint === beforeFingerprint`, and manifest removal.

### B. Additional Offline Deterministic Regression Tests (`matchmaking-live-harness.test.js`)

1. **Four-Tab Concurrent Join, `SKIP_COOLDOWN`, & Blocked-Pair Exclusion:** Races all `4` tabs (`a1, a2, b1, b2`) simultaneously -> `['JOINED', 'OWNERSHIP_CONFLICT']` per student -> forms Match 1 -> immediate `match:skip` -> pairs Match 2 within `skipMs` (`2,000 ms`) -> immediate second `match:skip` rejected with `SKIP_COOLDOWN` (`retryAfterMs > 0`) -> seeds synthetic `user_blocks` entry and verifies blocked students stay `QUEUED` (`0` matches formed) across scheduler passes.
2. **Stage 3 Allowlist & Manifest-Before-Write Isolation:** Verifies Stage 2 allowlist still rejects `INSERT INTO matches`, Stage 3 allowlist rejects self-matches / foreign `deploymentId` / foreign users / invalid `end_reason` / unowned `UPDATE matches`, `INSERT INTO matches` persists to `manifest.matches` before DB dispatch, and `cleanupStage = 'delete'` rejects unowned `DELETE FROM matches`.
3. **Budget & Fault Recovery Tests:**
   - Workload exhaustion mid-Stage 3 (`workloadLimit: 24`) preserves cleanup reserve, deletes created matches/sessions/users, and clears manifest.
   - `commit-after` (`WRITE_OUTCOME_UNKNOWN`) on `match:create` reconciles uncertain row to `ENDED / ABORTED`, heals outage, and cleans up cleanly.
   - Persistent `reconcileCreation` failure on `commit-after` retains manifest (`STAGE3_UNCERTAIN_STATE_RETAINED`).
   - Cleanup budget exhaustion after `INSERT INTO matches` throws `STAGE3_CLEANUP_BUDGET_EXCEEDED`, retains `manifest.matches` entry on disk, and blocks subsequent runs (`FIXTURE_RECOVERY_REQUIRED`).

---

## 3. SQL Statement Budgets (`STAGE3_LIMITS`) & Justification

The earlier pre-implementation table in [STEP1.7B-LIVE-TIDB-TEST-PLAN.md](STEP1.7B-LIVE-TIDB-TEST-PLAN.md#L136) listed an uncalibrated planning estimate of `90` workload / `60` cleanup (`150` total) for Stage 3 before `verifyEnabledSchema()` (`24` SQL), `SocketGateway` command checks (`6` SQL each), per-match pessimistic transactions (`createPending` `10` + `activate` `10` + `markPublished` `7` + `CandidateReader` `2` = `29` SQL), match teardown (`11–22` SQL), and `precheck` / `afterFingerprint` schema+digest verification (`44` precheck, `41` cleanup) were implemented and measured together.

`STAGE3_LIMITS` calibrates Stage 3 budgets directly from empirical mocked measurements (`STAGE3_MOCK_RECEIPT`) with bounded headroom (~`25%` workload, cleanup headroom for `reconcilePending` on uncertain outcomes):

| Phase | Measured Mocked Stage 3 Run | Configured Hard Cap (`STAGE3_LIMITS`) | Deadline / Timeouts Preserved |
|---|---:|---:|---|
| **Precheck** (`verifiedConnection` + `PRECHECK_SQL` + `inspectDatabase` + `beforeFingerprint`) | **`44`** | **`50`** | `30,000 ms` connect / `15,000 ms` helper SQL |
| **Workload** (`seed` + `oldRepo.createPending` + `runtime.start` + 3 matches + cancel/skip/leave/disconnect + revocations) | **`303`** | **`380`** | **`120,000 ms`** execution cap; repository **`3,000 / 5,000 / 8,000 ms`** intact |
| **Cleanup & Verify** (reconcile + exact-ID deletes for 4 matches / 4 sessions / 2 users + `COUNT(*)` + `PRECHECK_SQL` + `afterFingerprint`) | **`41`** | **`80`** | **`45,000 ms`** cleanup cap / `15,000 ms` helper SQL |
| **Grand Total (100% Metered)** | **`388`** | **`510`** | Zero unmetered SQL queries |

- **SQL Statement Counts vs. TiDB Cloud Request Units (RUs):** Statement caps (`50 / 380 / 80`, `510` total) act solely as client-side runaway-loop circuit breakers. They do **not** bound TiDB Cloud RU consumption or billing, which depend on pessimistic locking/contention, metadata queries, index scans, payload size, and connection churn. External TiDB Cloud Starter console spending/RU limits remain mandatory.

---

## 4. Offline Verification Results

| Check | Command | Observed Result |
|---|---|---|
| Syntax checks | `node --check` on `matchmaking-live.js`, `stage2.test.js`, `stage3.test.js`, `matchmaking-live-harness.test.js`, `deadline.js` | **Exit `0`** |
| Targeted Stage 2 & Stage 3 offline + skip tests | `node --test --test-timeout=15000 backend/tests/matchmaking-live-harness.test.js backend/tests/matchmaking-live/stage2.test.js backend/tests/matchmaking-live/stage3.test.js` | **10/10 PASS**, **2 skipped** (`stage2.test.js`, `stage3.test.js` without `CHATZY_MATCHMAKING_LIVE=1`), `0` fail (`2,165.91 ms`) |
| Stage selector filter check | `CHATZY_MATCHMAKING_LIVE=1 CHATZY_MATCHMAKING_STAGE=3 node --test ... stage2.test.js` | **0 fail, 1 skipped** (`stage2.test.js` skipped cleanly when Stage 3 selected) |
| Clean import isolation check | Subprocess `node --input-type=module` without `unit-env.js` / `JWT_SECRET` | **Exit `0`** — fails cleanly with `MATCHMAKING_LIVE_OPT_IN_REQUIRED` without touching `.env` or `config.js` |
| Complete offline backend unit suite | `npm --prefix backend test` | **816/816 PASS** (`0` fail, `0` cancelled, `0` skipped, `44,646.55 ms`) |
| Diff hygiene, manifests & config preservation | `git diff --check`, `%TEMP%\chatzy-*fixtures*.json`, `backend/.env` | `DIFF_CHECK_OK`; `TEMP_MANIFESTS=0`; `MATCHMAKING_ENABLED` unset (`false`); `NODE_ENV=development`; `DB_SSL=true` |

---

## 5. Remaining Limitations & Exact Live Execution Requirements

### Remaining Limitations
1. **Grant Blocker on `chatzy.matches` Before Live Stage 3:** Stage 2 preflight verified that `.stage1_dml` currently holds `SELECT, SHOW VIEW ON chatzy.*` and `INSERT, UPDATE, DELETE` only on `chatzy.users` and `chatzy.auth_sessions`. Because Stage 3 creates, updates, and cleans up fixture rows in `chatzy.matches`, running live Stage 3 without `GRANT INSERT, UPDATE, DELETE ON chatzy.matches` will fail on `INSERT INTO matches`. (`user_blocks` and `user_reports` remain Stage 4+.)
2. **Singapore WAN Latency vs `5,000 ms` `POLICY.reservationMs`:** Each match formation inside `#reservationWork()` executes `20` sequential SQL round trips (`createPending` `10` + `activate` `10`) under the preserved `5,000 ms` reservation lease. Against Stage 1B WAN SQL RTT (`159.42 ms` p50 / `273.18 ms` p95), warm pool connections average `~3.2s`, whereas cold TLS handshakes (`~0.8–1.0s`) or p95 latency spikes can challenge `5,000 ms` — this must be measured live without relaxing production deadlines.
3. **`SKIP_COOLDOWN` & `user_blocks` Offline Boundary:** Match 2 creation over Singapore WAN exceeds `POLICY.skipMs` (`2,000 ms`), so rapid `SKIP_COOLDOWN` (`429`) and blocked-pair `user_blocks` rows are validated deterministically offline rather than via live `user_blocks` DML.
4. **Stages 4–6 Not Yet Implemented:** Concurrent safety reports/blocks/admin reviews (Stage 4), failure/deadlock stress (Stage 5), and bounded 10-client load (Stage 6) remain unimplemented.
5. **TOCTOU Empty-DB Assumption:** Stage 3 assumes no external writers touch `chatzy-step17b-test` during the run so `afterFingerprint === beforeFingerprint` holds.

### Exact Live Stage 3 Execution Requirements *(Requires Separate Explicit Operator Authorization)*

1. Confirm `chatzy-step17b-test` has `0` rows across all `6` tables, `%TEMP%` has `0` `chatzy-*fixtures*.json` recovery manifests, and TiDB Cloud Starter `$0` spending limit / free quota headroom is active.
2. Grant Stage 3 minimal DML privileges on `chatzy.matches` only (without granting DDL, `user_blocks`, or `user_reports`):
   ```sql
   GRANT INSERT, UPDATE, DELETE ON `chatzy`.`matches` TO '<prefix>.stage1_dml'@'%';
   ```
3. Load `%LOCALAPPDATA%\chatzy-stage1-isolated\step17b-dml.cfg` via explicit sanitized environment variables in PowerShell (`CHATZY_MATCHMAKING_LIVE=1`, `CHATZY_DISPOSABLE_TEST_DB=1`, `CHATZY_TEST_DB_TARGET`, `CHATZY_TEST_DB_TENANT_PREFIX`, `CHATZY_TEST_ENV_FILE`), clearing any ambient `DB_*` / `DOTENV_*` / `NODE_OPTIONS`.
4. After obtaining separate written authorization for **Stage 3 live execution**, run once (`0` auto-retries):
   ```powershell
   npm --prefix backend run test:matchmaking:live:stage3
   ```
   *(Or run `npm --prefix backend run test:matchmaking:live` with `CHATZY_MATCHMAKING_STAGE=3` to skip Stage 2.)*
