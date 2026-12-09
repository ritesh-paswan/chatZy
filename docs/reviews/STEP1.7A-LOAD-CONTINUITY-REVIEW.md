# chatZy — Step 1.7A: Sampling Continuity & Socket Attrition Review

**Date:** 2026-12-09  
**Branch:** `feature/phase1-step1.6`  
**HEAD:** `c69f8ccf119581c90e7ca34f6a9c793d7e590dca`  
**Default configuration preserved:** `MATCHMAKING_ENABLED=false`  
**Load tiers executed in this task:** **None** (prohibited pending independent review)

---

## 1. Executive Summary

Following independent review of the frozen single 250-client v3 diagnostic (`docs/reviews/evidence/step1.7a-offline-v3-diag/tier-250.json`), investigation confirmed why an anomalous `40,147.76 ms` sample gap occurred in `steady` and why `170` sockets dropped prior to `churn` (`250 -> 80`), while fail-closed continuity and connection-attrition enforcement was added exclusively to the offline test harness:

- **Retrospective verdict for frozen v3 trace:** Re-evaluating frozen `tier-250.json` without altering the file upgrades its verdict from `PASS` to **`INCOMPLETE`** (`errorCode: 'SAMPLING_CONTINUITY_LOST'`, with `diagnosticFailureCodes: ['SAMPLING_GAP_EXCEEDED', 'SAMPLING_MISSED_INTERVALS_EXCEEDED', 'SAMPLING_PHASE_COVERAGE_LOST', 'UNEXPECTED_SOCKET_DISCONNECT', 'CHURN_COHORT_ATTRITION']`).
- **Harness fail-closed guards added (zero production `src/` or threshold changes):**
  1. `SamplingContinuityTracker` / `evaluateSamplingContinuity` records largest gap, missed intervals per phase, phase coverage ratio, and fails closed as `INCOMPLETE` when continuity is lost while completing exact-ownership cleanup.
  2. `ConnectionLifecycleObserver` / `evaluateConnectionAttrition` tracks sanitized disconnect classifications (`planned` vs `unplanned`), normalized Socket.IO client & server disconnect reason codes, monotonic timestamps/phases, reconnect success/failure counts, and phase cohort minima/transitions—with zero PII (`socketId`, `userId`, `sessionId`, tokens, cookies, or IPs)—and invalidates sustained-load results on unplanned disconnection or mass attrition.
- **Verification:** `15/15` telemetry & continuity tests, `10/10` observer, `2/2` abort, `15/15` deterministic stress, `777/777` backend offline tests, `89/89` frontend tests, `50/50` Playwright Chromium E2E tests, Vite production build, syntax checks, and `git diff --check` all passed after final edits.

---

## 2. Task A — Forensic Investigation of the Frozen v3 40s Gap & Socket Attrition

### Direct Evidence & What CAN Be Established
1. **Sampling gap reproduction ([v3-retrospective-audit.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-load-continuity/v3-retrospective-audit.json)):**
   - Across `v1/tier-100` (max gap `1,229.34 ms`), `v2/tier-100` (`2,000.03 ms`), `v2/tier-250` (`2,004.12 ms`), and `v3/tier-250` excluding `s=148->149` (`2,008.52 ms` in `controlled-scenarios`), consecutive intervals remained `<= 2,009 ms`.
   - In frozen `v3/tier-250.json`, sample `148` completed at `153,117.16 ms` (`steady`, `250` sockets, `clientDisconnects = 3`, `matches = 110`) and sample `149` did not fire until `193,264.92 ms` (`+40,147.76 ms`), leaving `steady` with only `80` observed samples across `120,704.64 ms` (`66.67%` interval coverage, `39` missed samples in `steady`, `40` missed total).
2. **Host suspension correlation (local Windows `System` event log):**
   - Run start UTC `2026-12-09T08:15:13.602Z` corresponds to **`13:45:13.602` IST**; `s=148` (`+153.12 s`) occurred at **`~13:47:46.7` IST** and `s=149` (`+193.26 s`) at **`~13:48:26.9` IST**.
   - Local `Microsoft-Windows-Kernel-Power` logs recorded:
     - `13:47:25` IST (Event ID `506`/`566`): `The system is entering Modern Standby`
     - `13:47:48` IST (ID `566`): System session transition `74 -> 75`
     - `13:47:53` IST (ID `172`): `Connectivity state in standby: Disconnected, Reason: Adaptive Connected Standby`
     - `13:48:27–13:48:28` IST (ID `172`, `507`, `566`): `Connectivity state in standby: Connected` / `The system is exiting Modern Standby`
3. **Node CPU & Event Loop telemetry at `s=149`:**
   - The 10-second summary window closing at `s=149` (`193,264.92 ms`) reported **`cpuOneCorePercent = 4.2875%`**, **`eventLoopP95Ms = 25.2805 ms`**, `modelSQLP95 = 5.2462 ms`, and `slowModelWindows = 0`. Sustained JS/V8 CPU starvation did not occur; `perf_hooks.monitorEventLoopDelay` does not accumulate paused OS-standby time between scheduled ticks in the way an active synchronous block does, so CPU utilization dropped to `4.29%` while wall/monotonic elapsed jumped `40.15 s`.
4. **GC timing relative to connection loss (`memoryTelemetry.gc.events`):**
   - Between `145,000 ms` and `193,320 ms`, only routine minor GCs (`2.19–4.98 ms`) and one `3.99 ms` incremental GC (`193,319.38 ms`) ran—zero stop-the-world major GCs paused the process during the 40s gap.
   - The `43.90 ms` major GC occurred **after** wake-up at `193,374.64 ms` (`churn`), **after** `s=149` (`193,264.92 ms`) and `phase('churn')` entry (`193,328.95 ms`), right as disconnected client sessions/matches drained (`matches: 110 -> 28`, `sockets: 250 -> 80` by `s=150` at `194,285.34 ms`).
5. **Socket.IO / Engine.IO heartbeat configuration ([socket.js:7-11](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/src/socket.js#L7-L11), [offline-stress.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/offline-stress.js)):**
   - Production server `attachSocketServer` creates `new Server(server, { cors, maxHttpBufferSize: 10000, transports: ['websocket', 'polling'] })`, inheriting live Engine.IO defaults `pingInterval = 25,000 ms` and `pingTimeout = 20,000 ms`.
   - Test clients configure `reconnection: false`, so once a socket disconnects during load it does not auto-reconnect unless explicitly driven by `workload(churn=true)`.

### What CANNOT Be Proven from Frozen v3 Alone (Explicit Uncertainty Boundaries)
- **Exact per-socket disconnect reason strings in v3:** Frozen v3's `socket.on('disconnect', () => ...)` handler discarded Socket.IO's `reason` argument (`'ping timeout'`, `'transport close'`, `'io server disconnect'`, etc.) and lacked server-side disconnect-reason counters. While a `40.15 s` standby pause overlaps staggered `pingInterval (25 s) + pingTimeout (20 s) = 45 s` windows cleanly (`170/250 = 68%` closed, `80/250 = 32%` survived), exact attribution between Engine.IO ping timeout vs loopback standby socket teardown cannot be verified retrospectively for those `170` v3 disconnects and remains **`UNKNOWN`**.
- Note: **In-process** Node telemetry alone cannot distinguish Windows Modern Standby from external host scheduling starvation without querying host Kernel-Power logs; hence the harness treats any `>5 s` observation gap or phase coverage drop strictly as fail-closed **`INCOMPLETE`**.

---

## 3. Exact Source Changes & SHA-256 Hashes

| File | Change Summary | Before SHA-256 (Pre-Task) | After SHA-256 |
|---|---|---|---|
| [stress-observer.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/stress-observer.js) | Added `SAMPLING_CONTINUITY_LIMITS`, `CONNECTION_ATTRITION_LIMITS`, new `TELEMETRY_BOUNDS`, `evaluateSamplingContinuity`, `SamplingContinuityTracker`, `normalizeDisconnectReason`, `evaluateConnectionAttrition`, `ConnectionLifecycleObserver` | `7ae3cf3931beeb85b17b9178f149bc8f58961b99cfb75be7f98b1a6822947058` | `f30c8bbcfc66f6690bf0bc25b09483dc128b32fcbf928fe36d0372a43a43f019` |
| [offline-stress.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/offline-stress.js) | Wired `SamplingContinuityTracker` & `ConnectionLifecycleObserver`, explicit `disconnectClient` / `{ reconnect: true }` planned tagging, server disconnect reason capture, phase/steadyToChurn transition snapshots, and fail-closed `INCOMPLETE` / `FAIL` verdicts (`monotonicNow` test injection) | `b650b0630ea62aae80bfb93566e00dcd20f2a30a12cd74003f893f7651da11d1` | `3483cdf9356728a8380d331dd1ea33da8a758a0bbb47f24b5720224db9f1e392` |
| [offline-stress-telemetry.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/offline-stress-telemetry.test.js) | Added Task D1–D7 deterministic & small-runtime regression tests (`12 -> 15` tests) covering 1s continuity, 40s gap `INCOMPLETE`, v3 gap reproduction, 250->80 attrition, planned churn/reconnects, unresolved cleanup manifest retention, zero-PII enforcement, and unchanged RSS abort bounds | `a3d002ce05f99b15f023f85e45ce3122bc5491835fe9013ddd1baac759f7336f` | `41cd6ec2047e7be51160bdb54b32121481d5e96939ee5c2dfe42bb2b6009cbee` |
| [stress-metrics.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/stress-metrics.js) | Preserved byte-identical | `904cbdb10bcd1e099d21490bc44a7e2b0f66b5350f757822d8285d189945468a` | `904cbdb10bcd1e099d21490bc44a7e2b0f66b5350f757822d8285d189945468a` |
| [offline-load.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/stress/offline-load.js) | Preserved byte-identical (`process.exitCode` already fails non-zero for both `'FAIL'` and `'INCOMPLETE'`) | `7e4ae71ea47e3aa77b7e8f23d18f17a33ec8c1ef20595ef0746354979a684b1e` | `7e4ae71ea47e3aa77b7e8f23d18f17a33ec8c1ef20595ef0746354979a684b1e` |
| [offline-stress.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/offline-stress.test.js) | Preserved byte-identical | `b6df87b2024f8373f12bdfdb4f84a0a5cd2e216372fb5a3c0da565b4dcba1a36` | `b6df87b2024f8373f12bdfdb4f84a0a5cd2e216372fb5a3c0da565b4dcba1a36` |
| [offline-stress-abort.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/offline-stress-abort.test.js) | Preserved byte-identical | `8f5e9a2d72ca6968528b068d24120b7094a081bd7ab63d7414ee92e044bd26e1` | `8f5e9a2d72ca6968528b068d24120b7094a081bd7ab63d7414ee92e044bd26e1` |
| [offline-stress-observer.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/offline-stress-observer.test.js) | Preserved byte-identical | `4c6656e776132d6026e243295f75b53903e537e4395c1d9c4c2314d63a5a9d7b` | `4c6656e776132d6026e243295f75b53903e537e4395c1d9c4c2314d63a5a9d7b` |

### Continuity & Attrition Acceptance Constants Added to Harness
- **Sampling Continuity (`SAMPLING_CONTINUITY_LIMITS`):** `expectedIntervalMs = 1000`, `missedIntervalThresholdMs = 1500`, `maxSingleGapMs = 5000`, `maxMissedSamplesTotal = 10`, `minPhaseCoverageRatio = 0.75` (applied when `actualMs >= 5000`).
- **Connection Attrition (`CONNECTION_ATTRITION_LIMITS`):** `maxUnplannedDisconnects = 0`, `maxFailedReconnects = 0`, `maxChurnConcurrentPlannedDisconnects = 2`; `warmup` and `steady` samples plus `steadyToChurn` transition require full `expectedCohort` (`250`); `churn` requires `>= expectedCohort - 2`.
- **Bounds (`TELEMETRY_BOUNDS`):** `continuityGapsMax = 64`, `disconnectEventsMax = 256`, `reconnectEventsMax = 256`.

---

## 4. Regression & Full Verification Results

Source: [regression-results.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-load-continuity/regression-results.json)

| Suite | Command | Result | Exit Code |
|---|---|---|---|
| Telemetry + continuity/attrition tests | `node --test --test-reporter=spec tests/offline-stress-telemetry.test.js` | **15 / 15 PASS** | `0` |
| Observer tests | `node --test --test-reporter=spec tests/offline-stress-observer.test.js` | **10 / 10 PASS** | `0` |
| Abort boundary tests | `node --test --test-reporter=spec tests/offline-stress-abort.test.js` | **2 / 2 PASS** | `0` |
| Deterministic stress tests | `node --test --test-reporter=spec tests/offline-stress.test.js` | **15 / 15 PASS** | `0` |
| Complete backend offline suite | `npm.cmd --prefix backend test` | **777 / 777 PASS** | `0` |
| Frontend unit tests | `npm.cmd --prefix frontend test` | **89 / 89 PASS** | `0` |
| Playwright Chromium E2E tests | `npm.cmd --prefix frontend run test:e2e` | **50 / 50 PASS** | `0` |
| Vite production build | `npm.cmd --prefix frontend run build` | **PASS** (`1.31 s`) | `0` |
| Syntax & Git checks | `node --check` (backend `src/`+`tests/`), `esbuild` JSX/JS check (frontend), `git diff --check` | **PASS** | `0` |

---

## 5. Preserved Historical Evidence & Remaining Uncertainties

- **Preserved untouched directories:**
  - `docs/reviews/evidence/step1.7a-offline` (`18` files, mtime `12/08/2026 22:47:55`)
  - `docs/reviews/evidence/step1.7a-offline-v2` (`19` files, mtime `12/09/2026 04:57:34`)
  - `docs/reviews/evidence/step1.7a-rss-investigation` (`13` files, mtime `12/09/2026 05:30:03`)
  - `docs/reviews/evidence/step1.7a-memory-telemetry` (`8` files, mtime `12/09/2026 08:51:27`)
  - `docs/reviews/evidence/step1.7a-offline-v3-diag` (`6` files, mtime `12/09/2026 13:50:03`; `tier-250.json` SHA-256 `f28e27593ec519d168577691f1db43e02cbee217a5e63b990596471502e176f2`)
  - `chatzy-unit6.1-corrections.patch`, `backend/.env*`, and `MATCHMAKING_ENABLED=false` preserved untouched.
- **New sanitized continuity audit artifacts:** [step1.7a-load-continuity](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-load-continuity) (`privacyClean: true`).
- **Remaining uncertainties prior to a separately authorized clean 250-client run:**
  - Because no new 250-client tier was executed here (per task restriction), a clean uninterrupted `250`-client churn phase remains unverified in a single live offline run, though our new `SamplingContinuityTracker` and `ConnectionLifecycleObserver` will now automatically collect normalized client & server disconnect reasons and enforce full cohort & 1s continuity guarantees on any future authorized run (provided host power/sleep prevention keeps the laptop awake).
