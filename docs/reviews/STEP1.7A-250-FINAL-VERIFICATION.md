# chatZy — Step 1.7A Final Controlled 250-Client Verification (`v4`)

**Date:** 2026-12-09  
**Branch:** `feature/phase1-step1.6`  
**HEAD:** `c69f8ccf119581c90e7ca34f6a9c793d7e590dca`  
**Normal config preserved:** `MATCHMAKING_ENABLED=false`  
**Single authorized execution command (run once):**
```powershell
$env:CHATZY_OFFLINE_STRESS = "1"
node backend/tests/stress/offline-load.js 250 docs/reviews/evidence/step1.7a-offline-v4-final --previous-evidence=docs/reviews/evidence/step1.7a-offline-v2/tier-100.json --previous-sha256=e2cac2e233c039bb1d90964a6e46fe62898596f48da1516afbd2e85446f1c68f
```
**Process exit code:** `0` (`17:36:00Z` -> `17:40:13Z` UTC)

---

## 1. Executive Verdict & Host Readiness

- **Verdict:** **`PASS`** (`verdict: "PASS"`, `errorCode: null`, `diagnosticFailureCodes: []`).
- **Host condition before and during execution:**
  - AC power confirmed connected (`BatteryStatus = 2`, 42% charging); no persistent `powercfg` settings were modified.
  - Transient process-scoped awake assertion held via `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` only for the duration of the PowerShell runner command and cleared on exit.
  - Windows `System` Kernel-Power event log showed zero sleep/Modern Standby transitions during the `17:36:00Z`–`17:40:13Z` run window (all 30s warm-up, 120s steady, and 60s churn executed without host suspension).
- **Historical Prerequisite Provenance:**
  - **Previous tier:** `100`
  - **File:** [docs/reviews/evidence/step1.7a-offline-v2/tier-100.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v2/tier-100.json)
  - **Pinned SHA-256:** `e2cac2e233c039bb1d90964a6e46fe62898596f48da1516afbd2e85446f1c68f` (`sha256Pinned: true`)
  - **Historical metadata:** `measurementVersion: "step1.7a-offline-v2"`, `seed: 386531428`, `verdict: "PASS"`, `cleanupDrained: true`, `recoveryManifestRemoved: true`, `externalHistoricalReference: true`, verified at `2026-12-09T17:36:00.177Z`.

---

## 2. Prompt Acceptance Checklist (`17 / 17` Verified)

| Acceptance Criterion | Required | Observed in `v4` | Result |
|---|---|---|---|
| Warm-up duration | >= `30,000 ms` | `30,023.26 ms` | **PASS** |
| Steady-state duration | >= `120,000 ms` | `120,017.86 ms` | **PASS** |
| Churn duration | >= `60,000 ms` | `60,004.36 ms` | **PASS** |
| Steady-state cohort | Full `250` connected clients | `minSockets: 250`, `maxSockets: 250`, `minGatewayConnections: 250` across all `118` steady samples | **PASS** |
| Steady-to-churn cohort transition | `250` connected at transition | `connectedSockets: 250`, `gatewayConnections: 250` at `192,008.96 ms` (`churnExit: 250 / 250`) | **PASS** |
| Unexpected socket loss | `0` unplanned disconnects | `unplannedDisconnects: 0`, `connectionLifecycle.valid: true`, `violations: []` | **PASS** |
| Max sampling gap | <= `5,000 ms` | `maxGapMs: 2,009.69 ms` (`s=59->60`, `controlled-scenarios`) | **PASS** |
| Total missed intervals | <= `10` | `totalMissedSamples: 2` (`s=58->59` and `s=59->60`; `0` in `warmup`/`steady`/`churn`) | **PASS** |
| Per-phase measurement coverage | >= `75%` per qualifying phase | `warmup: 96.67%` (`29/30`), `steady: 98.33%` (`118/120`), `churn: 96.67%` (`58/60`) | **PASS** |
| Failed reconnections | `0` | `reconnectAttempts: 22`, `successfulReconnects: 22`, `failedReconnects: 0` | **PASS** |
| Bounded planned churn | Bounded `churn` planned disconnect/reconnect | `plannedCauses['churn-reconnect']: 20`, `churn minSockets: 249`, `maxSockets: 250`, `250` cleanup disconnects | **PASS** |
| RSS growth vs post-warmup baseline | <= `128 MiB` (`134,217,728` B) | Peak growth **`+22.1523 MiB`** (`+23,228,416` B at `s=245`, `cleanup` entry) | **PASS** |
| Absolute RSS ceiling | <= `512 MiB` (`536,870,912` B) | Peak RSS **`329.8008 MiB`** (`345,821,184` B at `s=245`) | **PASS** |
| CPU, event-loop, SQL, allocation & safety limits | `cpu <= 85%`, `loopP95 <= 100 ms`, `sqlP95 <= 1000 ms` (<3 slow windows), ops <= `30,000`, unexpected <= `2%` (min 50 outcomes) | Peak CPU `37.14%`, loop p95 `25.46 ms`, model SQL p95 `3.77 ms` (`slowModelWindows: 0`), `13,416` ops (`<= 30,000`), `unexpectedErrors: 1` (`0.217%`, controlled `candidate-read-failure` injection) | **PASS** |
| Diagnostic GC overflow | `overflow: false` | `observedCount: 215`, `retainedCount: 215`, `droppedEvents: 0`, `overflow: false`, `disconnected: true` | **PASS** |
| Scenarios & matching invariants | All scenarios & invariants pass | `28/28` scenarios PASS, `invariantChecks: 3,770`, `failedPairings: 0`, `rollback: 0` | **PASS** |
| Exact-ownership cleanup | Clean drain, zero residue, no recovery manifest | `drained: true`, `syntheticRowsRemaining: 0`, `modelLeases: 0`, `runtimeTimers: 0`, `requests: 0`, `sockets: 0`, `recoveryManifestRemoved: true` | **PASS** |

---

## 3. Full Test Duration & Phase Coverage

Source: [docs/reviews/evidence/step1.7a-offline-v4-final/tier-250.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v4-final/tier-250.json) and [final-verification-summary.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v4-final/final-verification-summary.json).

- **Total run duration:** **`252,344.88 ms`** (`4 min 12.34 s`), capturing **`245`** periodic samples (`244` active workload samples in `s=1..244` plus `1` cleanup sample at `s=245`; `samplesTruncatedAt400: false`).

| Phase | Target (`ms`) | Actual Duration (`ms`) | Samples (`secondsRange`) | Expected Samples | Missed Intervals | Coverage Ratio | Sockets (`min` / `max`) |
|---|---:|---:|---|---:|---:|---:|---|
| `setup` | — | `~26.28` (`443.4 -> 469.7 ms` GC span) | — | — | — | — | — |
| `ramp` | — | `28,288.55` (`469.7 -> 28,758.3 ms` GC span) | `27` (`1..27`) | — | `0` | — | `9` / `247` |
| `warmup` | `30,000` | `30,023.26` (`startedMs: 28,314.71`) | `29` (`28..56`) | `30` | `0` | `0.9667` (`96.67%`) | `250` / `250` |
| `controlled-scenarios` | — | `~13,651.52` (`58,782.3 -> 72,433.8 ms` GC span) | `12` (`57..68`) | — | `2` | — | `250` / `250` |
| `steady` | `120,000` | `120,017.86` (`startedMs: 71,990.22`) | `118` (`69..186`) | `120` | `0` | `0.9833` (`98.33%`) | `250` / `250` |
| `churn` | `60,000` | `60,004.36` (`startedMs: 192,009.04`) | `58` (`187..244`) | `60` | `0` | `0.9667` (`96.67%`) | `249` / `250` |
| `cleanup` | `60,000` budget | `326.45` (`252,016.4 -> 252,342.3 ms` boundary span) | `1` (`245`) | — | `0` | — | `143` (mid-drain) -> `0` drained |

---

## 4. Sampling Continuity Results

Source: `memoryTelemetry.samplingContinuity`.

- **Verdict:** `valid: true`, `failureCode: null`, `violations: []`, `workloadSamplesExpectedRatioOk: true`, `gapsOverflow: false`, `droppedGaps: 0`.
- **Measured continuity:**
  - `workloadSampleCount`: `244` (`245` total including `cleanup` sample `245`)
  - `maxGapMs`: **`2,009.6871 ms`** (well below `maxSingleGapMs = 5,000 ms`)
  - `tailGapMs`: **`905.7696 ms`** (last workload sample to `cleanup` entry)
  - `totalMissedSamples`: **`2`** (well below `maxMissedSamplesTotal = 10`)
- **All recorded intervals exceeding `missedIntervalThresholdMs` (`1,500 ms`):**
  1. `s=58 -> s=59` (`controlled-scenarios`): `gapMs: 2,003.28 ms` (`1` missed interval)
  2. `s=59 -> s=60` (`controlled-scenarios`): `gapMs: 2,009.69 ms` (`1` missed interval)
  - Zero missed intervals occurred in `ramp`, `warmup`, `steady`, or `churn`.

---

## 5. Connection Counts & Disconnect Diagnostics

Source: `memoryTelemetry.connectionLifecycle`.

- **Validation status:** `valid: true`, `failureCode: null`, `violations: []`, `expectedCohort: 250`.
- **Cohort stability at phase transitions & during phases:**
  - `warmupEntry` (`28,314.05 ms`): `250` client sockets / `250` gateway connections (`warmup` range: `250`–`250`)
  - `warmupExit` (`58,338.65 ms`): `250` / `250`
  - `scenariosExit` (`71,990.13 ms`): `250` / `250` (`controlled-scenarios` range: `250`–`250`)
  - `steadyEntry` (`71,990.19 ms`): `250` / `250` (`steady` range: `250`–`250` across all `118` samples)
  - `steadyToChurn` (`192,008.96 ms`): `250` / `250`
  - `churnExit` (`252,013.43 ms`): `250` / `250` (`churn` range: `249`–`250`, only `1` planned churn swap in flight at any sample instant)
- **Disconnect & Reconnect Totals:**
  - `plannedDisconnects`: **`273`**
  - `unplannedDisconnects`: **`0`**
  - `plannedCauses`: `{ "controlled-scenario": 2, "controlled-scenario-secondary": 1, "churn-reconnect": 20, "cleanup": 250 }` (`2 + 1 + 20 + 250 = 273`)
  - `disconnectReasons` (normalized client Socket.IO reasons): `{ "io client disconnect": 273 }`
  - `serverDisconnectReasons`: `{ "UNKNOWN": 273 }` *(clean client-initiated disconnects do not carry a server-initiated disconnect reason string)*
  - `reconnectAttempts`: **`22`**, `successfulReconnects`: **`22`**, `failedReconnects`: **`0`** (`2` controlled-scenario primary reconnects + `20` bounded `churn-reconnect` operations)
  - `disconnectEventsOverflow`: **`true`** (`disconnectEventsStored: 256`, `droppedDisconnectEvents: 17` at the end of `cleanup` teardown once the bounded `256`-entry detail array filled; aggregate counters tracked all `273` planned disconnects without loss).

---

## 6. RSS, V8 Heap & Passive GC Results

### Single Post-Warm-Up Baseline Observation (`monotonicElapsedMs = 58,338.60 ms`)

| Component | Bytes | MiB | Notes |
|---|---:|---:|---|
| `rss` | `322,592,768` | **`307.6484`** | Single baseline for unchanged `+128 MiB` growth ceiling (`435.6484 MiB`) and `512 MiB` ceiling |
| `heapTotal` | `253,718,528` | `241.9648` | Committed V8 heap |
| `heapUsed` | `92,404,464` | `88.1238` | Live V8 JS objects |
| `external` | `4,538,751` | `4.3285` | External allocations (including `arrayBuffers`) |
| `arrayBuffers` | `652,463` | `0.6222` | ArrayBuffer / TypedArray backing stores |

### Per-Phase Peaks & Boundaries

| Phase / Boundary | `rss` (`MiB`) | Growth vs Baseline (`MiB`) | `heapUsed` (`MiB`) | `heapTotal` (`MiB`) | `external` (`MiB`) | `arrayBuffers` (`MiB`) |
|---|---:|---:|---:|---:|---:|---:|
| `ramp` (`s=1..27`, max) | `304.7109` | `-2.9375` | `163.3272` | `232.7148` | `4.6470` | `0.9407` |
| `warmup` (`s=28..56`, max) | `308.0977` | `+0.4492` | `126.9396` | `241.9648` | `4.6469` | `0.9406` |
| `controlled-scenarios` (`s=57..68`, min -> max) | `96.3672` -> `309.5000` | `+1.8516` max | `129.6516` max | `243.7383` max | `5.1670` max | `1.4608` max |
| `steady` (`s=69..186`, min -> max) | `129.1484` -> `312.8633` | `+5.2148` max | `164.4482` max | `249.2852` max | `5.3906` max | `1.6909` max |
| `churn` (`s=187..244`, min -> max) | `313.3984` -> `329.6016` | `+21.9531` max | **`179.2877`** max (`s=233`) | **`261.0352`** max (`s=234`) | **`5.3990`** max (`s=187`) | **`1.6993`** max (`s=187`) |
| Peak periodic `rss` (`s=245`, `cleanup`) | **`329.8008`** (`345,821,184` B) | **`+22.1523`** (`+23,228,416` B) | `69.0194` | `235.5352` | `3.9904` | `0.2907` |
| Boundary: `lastActiveWorkloadSample` (`251,110.25 ms`) | `329.2852` | `+21.6367` | `86.9208` | `235.5352` | `3.9809` | `0.2812` |
| Boundary: `cleanupEntry` (`252,016.38 ms`) | `329.3008` | `+21.6523` | `100.6445` | `235.5352` | `3.9811` | `0.2814` |
| Boundary: `runtimeDrainage` (`252,335.75 ms`) | `328.8008` | `+21.1523` | `137.5808` | `235.5352` | `3.9872` | `0.2875` |
| Boundary: `exactFixtureCleanup` (`252,342.31 ms`) | `329.3242` | `+21.6758` | `122.5722` | `235.5352` | `3.9874` | `0.2877` |
| Boundary: `resultConstruction` (`252,349.49 ms`) | `329.3789` | `+21.7305` | `126.4144` | `235.5352` | `3.9874` | `0.2877` |
| Boundary: `serializationCompletion` (`252,391.75 ms`) | `335.1602` (`351,440,896` B) | `+27.5117` | `131.7333` | `240.8477` | `3.9874` | `0.2877` |
| Boundary: `postWriteCompletion` (`252,396.56 ms`) | `337.8359` (`354,246,656` B) | `+30.1875` | `131.7727` | `240.8477` | `6.6432` | `2.9435` |

### V8 Heap & Contraction Evidence

- `nativeContexts`: max `2`, `detachedContexts`: max `0`, `spacesOverflow`: `false` across all `245` samples and all cleanup/serialization boundaries.
- Peak V8 space sizes (`MiB`): `new_space: 128.0000`, `old_space: 125.5000`, `code_space: 4.7500`, `trusted_space: 5.0000`, `new_large_object_space: 0.7734` (`5.3125 MiB` at `serializationCompletion` for the `2,783,433`-byte JSON payload), `large_object_space: 0.4648`.
- **Direct reproduction of V8 heap/working-set contraction inside `v4`:** During a quiet `controlled-scenarios` interval at `s=61 -> s=63` (`64,484.9 -> 66,505.4 ms`), two passive major GCs (`64,862.0 ms`, `42.52 ms` and `65,541.0 ms`, `36.85 ms`) shrank committed `heapTotal` from `242.9648 MiB` to `36.5352 MiB` and Windows RSS from `307.9609 MiB` down to `96.3672 MiB` while all `250` sockets stayed connected. Steady-state traffic then re-expanded V8 back toward ~`312.86 MiB` without leak. Because `v4`'s post-warm-up baseline (`s=58.3s`, `307.65 MiB`) was captured *before* that contraction instead of during a contracted trough (`v2`'s `131.89 MiB`), `v4` directly explains `v2`'s transient `+128.93 MiB` growth abort.
- Cumulative `totalAllocatedBytes` reached `8,299,867,296` bytes at `endChurn` (`s=244`) and `8,471,368,296` bytes at `postWriteCompletion` while `old_space` used memory settled at `94.49 MiB` (`resultConstruction`) / `99.08 MiB` (`postWriteCompletion`).

### Passive GC Telemetry (`memoryTelemetry.gc`)

- `passiveOnly: true`, `forcedGC: false`, `disconnected: true`, `disconnectCount: 1`.
- `maxEvents: 2,048`, `observedCount: 215`, `retainedCount: 215`, `droppedEvents: 0`, **`overflow: false`**, `overflowReasonCode: null`, `totalDurationMs: 965.8550 ms`.
- **By kind:** `minor`: `186` (`783.1016 ms`), `major`: `15` (`160.7403 ms`), `incremental`: `14` (`22.0131 ms`).
- **By event-time `PhaseTimeline` (`UNKNOWN` count = `0`):**
  - `ramp`: `36` (`317.7667 ms`)
  - `warmup`: `16` (`62.3188 ms`)
  - `controlled-scenarios`: `36` (`141.1389 ms`)
  - `steady`: `82` (`272.9600 ms`)
  - `churn`: `41` (`152.4913 ms`)
  - `cleanup`: `4` (`19.1793 ms`)

---

## 7. Matchmaking Success, Outcomes & Latency Statistics

- **Pairings:** `attemptedPairings: 195`, **`successfulMatches: 195`**, **`failedPairings: 0`**.
- **Command Outcomes (`460` total):**
  - `JOINED`: `343`
  - `SKIPPED`: `53`
  - `LEFT`: `52`
  - `REPORTED`: `4`
  - `CANCELLED`: `3`
  - `SERVICE_UNAVAILABLE`: `2` (`1` controlled `safety:block` concurrency response + `1` controlled `candidate-read-failure` injected `match:join`)
  - `OWNERSHIP_CONFLICT`: `1` (documented policy rejection in `secondary-tab-and-restore`)
  - `STATE`: `1` (correlated `match:status` sync in `lost-ack-duplicate-exact-retry`)
  - `REQUEST_ID_REUSED`: `1` (documented policy rejection on exact same-requestId duplicate check)
- **Lost Acknowledgements:** `1` (intentionally dropped ACK in controlled scenario `lost-ack-duplicate-exact-retry`, resolved cleanly via same-ID cached receipt without duplicate row).
- **Latency Percentiles (`ms`):**

| Metric | `n` | `p50` | `p95` | `p99` | `maximum` |
|---|---:|---:|---:|---:|---:|
| `activationMs` | `195` | `10.886` | `16.429` | `22.086` | `22.258` |
| `queueMs.matched` | `390` | `249.731` | `1,779.212` | `6,676.279` | `11,015.784` |
| `queueMs.cancelled` | `3` | `969.745` | `2,024.629` | `2,024.629` | `2,024.629` |
| `queueMs.timeout` | `1` | `120,011.514` | `120,011.514` | `120,011.514` | `120,011.514` |
| `queueMs.disconnected` | `1` | `59.026` | `59.026` | `59.026` | `59.026` |
| `queueMs.censored` | `1` | `1,118.977` | `1,118.977` | `1,118.977` | `1,118.977` |
| `ackLatencyMs` | `460` | `9.598` | `92.898` | `121.992` | `130.726` |
| `modelSQLLatencyMs` *(in-memory SQL boundary only)* | `13,416` | `0.047` | `2.957` | `3.856` | `15.380` |

- **Model Operations & Budgets:**
  - `modelOperations`: `{ read: 9100, write: 783, begin: 1760, commit: 1760, schema: 13 }` (`13,416` total vs `modelStatementBudget: 30,000` with `4,000` reserved for cleanup).
  - `modelTransactions`: `begin: 1760`, `commit: 1760`, **`rollback: 0`**.
  - **Window peaks:** `cpuOneCorePercent: 37.1424%` (`<= 85%`), `eventLoopP95Ms: 25.4607 ms` (`<= 100 ms`), `modelSQLP95: 3.7747 ms` (`<= 1000 ms`, `slowModelWindows: 0`), `peakModelLeases: 3`, `peakModelSQL: 2`, `peakRequests: 2`, `peakConnections: 250`, `peakQueue: 17`, `peakAllocated: 17`, `peakRuntimeTimers: 1`, `maxCandidateStatements: 1,347`, `maxPasses: 311`.

---

## 8. Correctness Invariants & Scenario Outcomes

- **`invariantChecks`:** **`3,770`**, **`failedPairings: 0`**, **`rollback: 0`**.
- **Controlled & Reconnect Scenarios:** **`28 / 28 PASS`**:
  1. `report-leave-delayed-ack` -> PASS
  2. `secondary-tab-and-restore` -> PASS
  3. `lost-ack-duplicate-exact-retry` -> PASS
  4. `reconnect-old-replay-delayed-event` -> PASS
  5. `previous-report-new-search-cancel` -> PASS
  6. `concurrent-block-leave` -> PASS
  7. `candidate-read-failure-recovery` -> PASS
  8. `real-expiring-blocked-search` -> PASS
  9. `reconnect-no-replay` (`20 / 20` churn reconnect probes) -> PASS
- **Response Diagnostics & `unexpectedErrors: 1` transparency:**
  - `responseDiagnostics.overflow: false` (`4` non-ok diagnostic entries recorded; `1` `injectedFault`: `candidate-read-failure` at `70,903.70 ms`).
  - `unexpectedErrors: 1` (`0.2174%` of `460` total commands; `AbortGuard` aborts only if `> 2%` over at least `50` outcomes in the last `100`-outcome window).
  - Exact trace from `responseDiagnostics.unexpectedResponseCauses`: `match:join -> SERVICE_UNAVAILABLE` at `70,972.67 ms` (`controlled-scenarios`), `knownInjectedFault: true`, `injectedFault: "candidate-read-failure"`, `cause: "ENGINE_JOIN_ACCOUNT_NOT_READY"`, `engineAccountAvailability: "RECOVERING"`, `clientAvailabilityAtDispatch: "READY"`. Zero unexplained unexpected errors occurred anywhere in the run.

---

## 9. Cleanup & Recovery Disposition

Source: `cleanup` section of `tier-250.json` and host `os.tmpdir()` scan (`preservation.json`).

- `drained`: **`true`**
- `syntheticRowsRemaining`: **`0`**
- `modelLeases`: **`0`**
- `runtimeTimers`: **`0`**
- `requests`: **`0`**
- `sockets`: **`0`**
- `recoveryManifestRemoved`: **`true`**
- `retainedAccountRecordsAtShutdown`: `250` (static per-account in-memory runtime entries for the 250 test cohort accounts)
- Post-run temporary recovery manifests matching `chatzy-*-fixtures-*.json`: **`0`**
- `recoveryBacklog.current`: all directly observable gauges (`sessionUnknownDurable`, `coordinatorPendingReconciliation`, `sessionPendingReconciliation`, `coordinatorPendingRetriedRecords`, `sessionPendingRetriedRecords`, `coordinatorReconciliationAttempts`, `sessionReconciliationAttempts`, `coordinatorRecoveryWorker`, `sessionActiveRecoveries`, `heldAllocationObligations`, `allocatedCapacity`) = **`0`** at shutdown (`21,449` total boundary captures; peak `heldAllocationObligations: 4`, peak `allocatedCapacity: 24`).

---

## 10. Comparison Across Step 1.7A Runs (`v1` -> `v4`)

| Dimension | `v1` Original | `v2` Fixed Harness | `v3` Telemetry Diag | `v4` Final Continuity + Telemetry |
|---|---|---|---|---|
| **Measurement Version** | `step1.7a-v1` | `step1.7a-offline-v2` | `step1.7a-offline-v3-telemetry` | `step1.7a-offline-v3-telemetry` (w/ Task B & C guards) |
| **Recorded Verdict / Code** | `PASS` (`null`) | `FAIL` (`RSS_GROWTH`) | `PASS` (`null`) -> **Retrospective `INCOMPLETE`** | **`PASS`** (`null`, `diagnosticFailureCodes: []`) |
| **Duration (`ms`)** | `253,250.03` | `115,237.34` (aborted) | `253,562.03` | **`252,344.88`** |
| **Samples Captured** | `247` | `109` | `208` | **`245`** |
| **Max Sampling Gap (`ms`)** | — | — | `40,147.76` (Modern Standby stall) | **`2,009.69`** (`2` missed intervals total, `0` in steady/churn) |
| **Cohort / Unplanned Attrition** | `271` disconnects / `20` reconnects | `253` disconnects / `2` reconnects | `250 -> 80` sockets at `churn` (`170` unplanned) | **`250 / 250`** steady & transition; **`0` unplanned disconnects**; **`22/22` reconnects** |
| **Post-Warmup Baseline RSS** | `300.2422 MiB` | `131.8945 MiB` *(trough)* | `304.3711 MiB` | **`307.6484 MiB`** |
| **Peak RSS (`MiB`)** | `336.1914 MiB` | `301.3438 MiB` (`warmup`) | `308.1211 MiB` | **`329.8008 MiB`** |
| **Peak Growth vs Baseline** | `+35.9492 MiB` | `+169.4492 MiB` (`s=45` trough artifact; abort `+128.93 MiB`) | `+3.7500 MiB` *(before standby drop)* | **`+22.1523 MiB`** (`<< 128 MiB` limit) |
| **Peak CPU / Loop P95 / SQL P95** | `37.09%` / `27.13 ms` / `4.08 ms` | `25.87%` / `24.77 ms` / `2.52 ms` | `31.56%` / `27.20 ms` / `5.25 ms` | **`37.14%` / `25.46 ms` / `3.77 ms`** |
| **Passive GC Events / Overflow** | N/A | N/A | `141` / `false` | **`215`** / **`false`** |
| **Successful Matches** | `201` | `147` | `164` *(80-socket churn)* | **`195`** (`failedPairings: 0`) |
| **Unexpected Errors** | `1` | `0` | `0` *(aborted pre-fault / standby context)* | `1` *(controlled `candidate-read-failure` injection, `0.217%`)* |
| **Exact Cleanup (`drained`)** | `true` | `true` | `true` | **`true`** (`recoveryManifestRemoved: true`) |

---

## 11. Truncation, Overflow Flags & Remaining `UNKNOWN` Metrics

- **Buffer bounds & overflows in `v4`:**
  - `disconnectEventsOverflow: true` (`disconnectEventsStored: 256`, `droppedDisconnectEvents: 17`): The bounded `256`-entry detailed disconnect array saturated near the end of `cleanup` teardown (`250` cleanup + `23` earlier disconnects = `273` total). Aggregate `plannedDisconnects: 273`, `unplannedDisconnects: 0`, `plannedCauses`, `disconnectReasons`, and cohort gauges remained complete and exact.
  - All other buffers stayed within bounds with zero drops: `samplesTruncatedAt400: false` (`245 / 400`), `gapsOverflow: false` (`2 / 64`), `reconnectEventsOverflow: false` (`22 / 256`), `gc.overflow: false` (`215 / 2,048`), `v8Heap.spacesOverflow: false`, `responseDiagnostics.overflow: false` (`4 / 256`), `injectedFaults` (`1 / 8`).
- **Remaining explicit `UNKNOWN` metrics (preserved with fixed reason codes, never fabricated):**
  1. **Connection server-side disconnect reason map:** `serverDisconnectReasons: { "UNKNOWN": 273 }` on client-initiated clean disconnects (`disconnectReasons: { "io client disconnect": 273 }`).
  2. **`recoveryBacklog` (8 fields):** `safetyUnknownDurable` (`SAFETY_UNKNOWN_DURABLE_UNAVAILABLE`), `engineUnknownDurable` (`ENGINE_UNKNOWN_DURABLE_UNAVAILABLE`), `totalUnknownDurable` (`TOTAL_UNKNOWN_DURABLE_UNAVAILABLE`), `enginePendingReconciliation` (`ENGINE_PENDING_RECONCILIATION_UNAVAILABLE`), `totalPendingReconciliation` (`TOTAL_PENDING_RECONCILIATION_UNAVAILABLE`), `engineRecoveryRetries` (`ENGINE_RECOVERY_RETRIES_UNAVAILABLE`), `activeRetryExecutions` (`ACTIVE_RETRY_EXECUTIONS_UNAVAILABLE`), `unknownOnlyAllocationObligations` (`UNKNOWN_ONLY_OBLIGATIONS_UNAVAILABLE`). *(Explicitly preserved with fixed reason codes rather than substituting estimates or partial gauges.)*
  3. **Low-level runtime / OS memory internals (4 fields):** `untrackedProcessTimers` (`UNTRACKED_PROCESS_TIMERS_UNOBSERVABLE`), `nativeAndOsPageAttributionBytes` (`NATIVE_OS_PAGE_ATTRIBUTION_UNAVAILABLE`), `retainedClosureAndPromiseGraphBytes` (`HEAP_RETAINER_GRAPH_UNAVAILABLE`), `socketTransportBuffersBytes` (`SOCKET_TRANSPORT_BUFFERS_UNAVAILABLE`).
  4. **Scope boundary:** `persistence: "in-memory SQL boundary; real SQL/network/locks NOT VERIFIED"` and `realDatabaseCriteria: "PENDING separate authorization; no live database accessed"`. Live TiDB network latency, connection pooling, row locks, and multi-process deployment remain outside offline Step 1.7A scope.

---

## 12. Preservation, Source Hashes, Privacy & Git Status

- **Branch / HEAD / Index:** `feature/phase1-step1.6` @ `c69f8ccf119581c90e7ca34f6a9c793d7e590dca`, Git index empty (`git diff --cached` exit `0`, zero staged files), `git diff --check` exit `0`.
- **Configuration & Scope:** Normal `MATCHMAKING_ENABLED=false` preserved (`backend/.env.example:35`), zero production files modified, zero live TiDB access, zero other load tiers executed, untouched pre-existing `chatzy-unit6.1-corrections.patch`.
- **Reviewed Harness & Test SHA-256 Hashes (unchanged since Continuity Review):**
  - `backend/tests/helpers/stress-metrics.js`: `904cbdb10bcd1e099d21490bc44a7e2b0f66b5350f757822d8285d189945468a`
  - `backend/tests/helpers/stress-observer.js`: `f30c8bbcfc66f6690bf0bc25b09483dc128b32fcbf928fe36d0372a43a43f019`
  - `backend/tests/helpers/offline-stress.js`: `3483cdf9356728a8380d331dd1ea33da8a758a0bbb47f24b5720224db9f1e392`
  - `backend/tests/stress/offline-load.js`: `7e4ae71ea47e3aa77b7e8f23d18f17a33ec8c1ef20595ef0746354979a684b1e`
  - `backend/tests/offline-stress-telemetry.test.js`: `41cd6ec2047e7be51160bdb54b32121481d5e96939ee5c2dfe42bb2b6009cbee`
- **`v4` Output Artifact SHA-256 Hashes:**
  - `docs/reviews/evidence/step1.7a-offline-v4-final/tier-250.json`: `71dfe9696636c3e4f1eddb6ac555c99b94e5a0111908c10db49173f4707284f1`
  - `docs/reviews/evidence/step1.7a-offline-v4-final/tier-250-serialization.json`: `b7e98c176c9cef71c04687a2e8a6aa234c9eebbdc0c5c3485601b122966f6df4`
- **Frozen Earlier Evidence Directories (byte-identical aggregate SHA-256):**
  - `docs/reviews/evidence/step1.7a-offline` (`18` files): `04940ffd1ccea7eb7d6e8b69b06699f394eb19d91f081815bac4c98ec318b32d`
  - `docs/reviews/evidence/step1.7a-offline-v2` (`19` files): `73870d3611370aa23221605b91c6f9223c2c8178cb8f1d9c97abe6d4a348e837`
  - `docs/reviews/evidence/step1.7a-rss-investigation` (`13` files): `704655acc30fae014971529e60154a345a6bcfae6face53e9d012eeb992b2c12`
  - `docs/reviews/evidence/step1.7a-memory-telemetry` (`8` files): `335793c961d9165302a0194cc0a80be4fabb44b49c42705422d38da5324363a8`
  - `docs/reviews/evidence/step1.7a-offline-v3-diag` (`6` files): `58be0c2033319966c64bad54d91c23e9941ce97231ec16ba2e7abebf1c93c11e`
  - `docs/reviews/evidence/step1.7a-load-continuity` (`5` files): `ac566ce781c495d0788dfd2cdfcf4601891bfe30b9e18fa3ae1399f99b409bc1`
- **Privacy Scan (`privacy-scan.json`):** `clean: true`, `0` secret/credential/identity/path matches across all `5` scanned JSON files in `docs/reviews/evidence/step1.7a-offline-v4-final/`.
- **External Review Package:** `C:\Users\Ritesh PASWAN\chatzy-step1.7a-250-final-verification-review.zip`
