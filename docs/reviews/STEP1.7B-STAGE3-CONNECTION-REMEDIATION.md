# chatZy — Phase 1 Step 1.7B: Stage 3 Live WebSocket Connection Failure Remediation

- **Date:** 2026-12-11 (Asia/Calcutta)
- **Branch / HEAD:** `feature/phase1-step1.6` (`8b0010d16340994ba92b8c1d52c958a2f4faf2ef`)
- **Production Controls Preserved:** Zero edits to [db-admission.js](../../backend/src/db-admission.js), [socket.js](../../backend/src/socket.js), [events.js](../../backend/src/matchmaking/events.js), [engine.js](../../backend/src/matchmaking/engine.js), [deadline.js](../../backend/src/matchmaking/deadline.js), or [backend/.env](../../backend/.env) (`MATCHMAKING_ENABLED` unset / `false`)
- **Execution Mode During This Task:** **Offline diagnosis, harness instrumentation, and mocked-DB regression verification ONLY (`0` live TiDB runs, `0` migrations, `0` commits)**

---

## 1. Root Cause Evidence

Stage 3's single live execution on `chatzy-step17b-test` passed TLSv1.3 verification, empty-DB precheck, `verifyEnabledSchema()`, scoped prior-epoch recovery (`oldRepo.createPending` → `runtime.start()` → `ENDED / ABORTED / server_restart`), and `/api/health`, then failed at [matchmaking-live.js:1076](../../backend/tests/helpers/matchmaking-live.js#L1076) (`AssertionError: false !== true`) while connecting `4` WebSocket clients simultaneously (`Promise.all`), leaving `0` leftover rows and `0` manifests after cleanup.

Cross-checking the full Socket.IO connection path explains both why the connection failed on Singapore TiDB WAN and why it passed offline mocks earlier:

| Stage of Each Socket Connect | Source Location | DB Lane (`db-admission.js`) | SQL / Cold-TLS Latency Impact |
|---|---|---|---|
| **1. HTTP/WS Auth Middleware** | [socket.js:33](../../backend/src/socket.js#L33) | `authentication` (**`slots: 2, wait: 250 ms`**) | `1` `inspectSession` read; `>= 1` cold TLS connect after `runtime.start()` (`811.90–1,025.96 ms` in Stage 1B) + `~160–273 ms` SQL RTT. |
| **2. Room-Join Race Re-Check** | [socket.js:57](../../backend/src/socket.js#L57) | `authentication` (**`slots: 2, wait: 250 ms`**) | `1` `inspectSession` read (`~160–273 ms` warm). |
| **3. Gateway Initialization** | [events.js:165](../../backend/src/matchmaking/events.js#L165) | `authentication` (**`slots: 2, wait: 250 ms`**) | `1` `inspectSession` + college-domain check (`~160–273 ms` warm). |
| **4. Engine Account Register** | [engine.js:171](../../backend/src/matchmaking/engine.js#L171), [repository.js:141](../../backend/src/matchmaking/repository.js#L141) | `foreground` (**`slots: 2, wait: 250 ms`**) | **`5`-statement transaction** (`BEGIN PESSIMISTIC`, `lockUsers`, `lockSessions`, `COMMIT`) = `~800–1,350 ms` warm per socket. |

### Classification Summary

- **Primary Cause — Production Admission Queue Saturation (`authentication` & `foreground`, `2` slots / `250 ms` wait) Triggered by Unbounded 4-Socket Test Scheduling over WAN + Cold TiDB Connections:**
  - Launching all `4` WebSocket handshakes simultaneously via `Promise.all` queued sockets 3 and 4 behind `2` active slots holding WAN queries or cold TLS handshakes (`~800–1,350 ms` on `foreground`, `~1,000+ ms` on cold `authentication`).
  - Once queued longer than `lane.wait = 250 ms` ([db-admission.js:40](../../backend/src/db-admission.js#L40)), `DatabaseAdmission.acquire()` rejected with `DB_ADMISSION_TIMEOUT`, causing [socket.js:43](../../backend/src/socket.js#L43) / [events.js:177](../../backend/src/matchmaking/events.js#L177) to reject/disconnect the socket (`ok: false`).
  - Offline mocks execute in `< 5 ms`, so all 4 connections previously drained before `250 ms` elapsed.
- **Secondary Related Contention Check (`dupA1/dupA2/dupB1/dupB2`):** Four simultaneous `emitAck` probes during `MATCHED` state likewise contended for the `2`-slot / `250 ms` `foreground` lane at [events.js:354](../../backend/src/matchmaking/events.js#L354).
- **Session Auth / Runtime Defect Ruled Out:** Individual authentication, JWT validation, `match:state` registration, and DB schema were healthy (verified in Stage 2 live and in Stage 3 live startup recovery).
- **Diagnostic Gap Found & Closed:** On failed assertions, the test runner previously swallowed `cleanup()` receipts in `catch` and recorded no per-socket error phase, timeout attribution, or duration.

---

## 2. Changes Implemented

All changes are confined strictly to test harness and suite files while leaving production code untouched:

| File | Summary of Changes |
|---|---|
| [matchmaking-live.js](../../backend/tests/helpers/matchmaking-live.js#L574-L1476) | Wraps the harness `runtime.admission` instance (`acquire` and `run`) to count per-lane `DB_ADMISSION_TIMEOUT`, `DB_OPERATION_TIMEOUT`, `DB_CONNECTION_TIMEOUT`, and peak waiting depth; instruments `connectSocket()` for sanitized per-socket telemetry (`attemptId`, `label`, `ok`, `phase`, sanitized `rejectionReason`, `durationMs`, `waitState`, `hadAuthAdmissionTimeout`, `hadDbAdmissionTimeout`, `hadDbOperationTimeout`, lane arrays) with proper listener cleanup; switches functional Stage 3 socket connections (`a1, a2, b1, b2`) and 4-tab `dup*` checks to sequential execution while retaining 2-client concurrent `match:join` checks (`<= 2` slots); exports dedicated `runConcurrentConnectStressProbe()` and `executeLiveStage()`. |
| [stage2.test.js](../../backend/tests/matchmaking-live/stage2.test.js#L1-L13) | Uses `executeLiveStage('stage2', runStage2Validation)` so failed Stage 2 runs emit sanitized SQL counts, cleanup status, recovery-manifest status, and socket/admission diagnostics. |
| [stage3.test.js](../../backend/tests/matchmaking-live/stage3.test.js#L1-L13) | Uses `executeLiveStage('stage3', runStage3Validation)` with identical sanitized failure telemetry. |
| [stage3-concurrent-probe.test.js](../../backend/tests/matchmaking-live/stage3-concurrent-probe.test.js#L1-L19) | Preserves the dedicated 4-socket simultaneous-connect stress probe behind explicit opt-in (`CHATZY_MATCHMAKING_LIVE=1` + `CHATZY_MATCHMAKING_CONCURRENT_PROBE=1` or `CHATZY_MATCHMAKING_STAGE=3-probe`) to honestly expose production admission saturation on demand. |
| [backend/package.json](../../backend/package.json#L16-L20) | Adds `test:matchmaking:live:stage3:probe` alongside `test:matchmaking:live:stage2` and `test:matchmaking:live:stage3`. |
| [matchmaking-live-harness.test.js](../../backend/tests/matchmaking-live-harness.test.js#L1059-L1264) | Adds WAN-latency offline regression tests proving sequential Stage 3 connects pass with `0` timeouts while `runConcurrentConnectStressProbe()` exposes `DB_ADMISSION_TIMEOUT` saturation under identical `160 ms` simulated SQL RTT, plus failure-telemetry tests covering both PASS cleanup and retained-manifest FAIL cleanup without secret/PII leakage. |

---

## 3. Offline Verification Results

| Check | Command | Observed Result |
|---|---|---|
| Syntax checks | `node --check` on `matchmaking-live.js`, `stage2.test.js`, `stage3.test.js`, `stage3-concurrent-probe.test.js`, `matchmaking-live-harness.test.js` | **Exit `0`** |
| Targeted Stage 2 & Stage 3 offline tests | `node --test --test-timeout=25000 backend/tests/matchmaking-live-harness.test.js backend/tests/matchmaking-live/stage2.test.js backend/tests/matchmaking-live/stage3.test.js backend/tests/matchmaking-live/stage3-concurrent-probe.test.js` | **12/12 PASS**, **3 skipped** (live tests skipped cleanly without opt-in), `0` fail (`13,123.96 ms`) |
| Probe gate skip check | `CHATZY_MATCHMAKING_LIVE=1 node --test ... stage3-concurrent-probe.test.js` | **0 fail, 1 skipped** (requires explicit probe opt-in) |
| Clean import isolation check | Subprocess `node --input-type=module` without `unit-env.js` / `JWT_SECRET` | **Exit `0`** (`CLEAN_IMPORT=MATCHMAKING_LIVE_OPT_IN_REQUIRED`) |
| Complete backend unit suite | `npm --prefix backend test` | **818/818 PASS**, `0` fail, `0` skipped (`26,934.28 ms`) |
| Production file & `.env` immutability + hygiene | `git diff --check`, `git diff -- backend/src/db-admission.js backend/src/socket.js backend/src/matchmaking/deadline.js backend/src/matchmaking/events.js backend/src/matchmaking/engine.js backend/.env`, `%TEMP%` check | **Zero production diffs**; `DIFF_CHECK_OK`; `TEMP_MANIFESTS=0`; `MATCHMAKING_ENABLED` unset (`false`) |

---

## 4. Remaining Risks & Recommendation for Next Live Stage 3 Attempt

### Remaining Risks
1. **Real Capacity Constraint Exposed (Preserved Intentionally):** Under production `DatabaseAdmission` limits (`authentication` & `foreground`: `2` slots / `250 ms` wait), launching `> 2` unthrottled cold socket logins simultaneously over Singapore WAN (~`160–273 ms` SQL RTT + `~800–1,000 ms` cold TLS) saturates the `250 ms` queue wait (`DB_ADMISSION_TIMEOUT`). Production admission sizing across regions remains an architectural consideration for later capacity planning rather than a test-only issue.
2. **Tight `5,000 ms` `POLICY.reservationMs` Lease Across Match Formation:** `createPending` (`10` SQL) + `activate` (`10` SQL) still executes `20` sequential SQL calls inside `5,000 ms`; warm idle pool connections from sequential socket connects help keep `reservationWork` near p50 (`~3.2s`), though WAN latency spikes near p95 (`~5.46s`) can still trigger `reservation_expired` on `chatzy-step17b-test`.
3. **TOCTOU & Query Budget Bounds:** Sequential connects add zero extra SQL calls (`303 / 380` workload cap, `388 / 510` total cap); empty-DB assumptions and TiDB Cloud console RU/spend limits still apply.

### Is Another Live Stage 3 Attempt Justified?

- **Verdict: YES — Justified (Subject to Separate Explicit Operator Authorization).**
- **Rationale:**
  - Step 1 (schema, `chatzy.matches` DML grant verification, epoch recovery, `/api/health`) already succeeded live, proving credentials, TLSv1.3, grants, and cleanup.
  - Because functional client connects and duplicate probes no longer exceed `2` simultaneous slots at once, a single re-authorized run of `npm --prefix backend run test:matchmaking:live:stage3` will now exercise the full two-student pairing, skip, leave, disconnect, and session-revocation scenarios against live TiDB (while `npm --prefix backend run test:matchmaking:live:stage3:probe` preserves an isolated probe for concurrent admission saturation).
  - Do **not** execute without separate explicit live authorization, empty-DB confirmation (`0` rows across all 6 tables, `0` manifests), and active `.stage1_dml` `matches` grants + Starter RU headroom.
