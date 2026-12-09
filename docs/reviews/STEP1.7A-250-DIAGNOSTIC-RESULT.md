# chatZy — Step 1.7A Single 250-Client Memory Diagnostic Result (`step1.7a-offline-v3-telemetry`)

**Date:** 2026-12-09  
**Branch:** `feature/phase1-step1.6`  
**HEAD:** `c69f8ccf119581c90e7ca34f6a9c793d7e590dca`  
**Normal config preserved:** `MATCHMAKING_ENABLED=false`  
**Execution command (run once):**
```powershell
$env:CHATZY_OFFLINE_STRESS = "1"
node backend/tests/stress/offline-load.js 250 docs/reviews/evidence/step1.7a-offline-v3-diag --previous-evidence=docs/reviews/evidence/step1.7a-offline-v2/tier-100.json --previous-sha256=e2cac2e233c039bb1d90964a6e46fe62898596f48da1516afbd2e85446f1c68f
```

---

## 1. Executive Summary

- **Verdict:** **`PASS`** (process exit code `0`, `errorCode: null`, `diagnosticFailureCodes: []`, duration `253,562.03 ms`, `208` periodic samples captured, `samplesTruncatedAt400: false`).
- **Root-cause clarification vs frozen v2 `RSS_GROWTH` abort:**
  - In frozen v2 ([step1.7a-offline-v2/tier-250.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v2/tier-250.json)), RSS climbed during `ramp`/`warmup` to `301.29–301.34 MiB` (`s=40..44`), then plunged `-201.87 MiB` at `s=45` (`46,530 ms`) down to `99.47 MiB` (`heapUsed = 33.50 MiB`), leaving the single post-warm-up baseline at a transiently contracted trough (`131.8945 MiB`). Normal `steady` re-expansion back toward V8's working footprint (`260.8281 MiB` at `s=109`) tripped `RSS_GROWTH` (`+128.9336 MiB > 128 MiB`) despite remaining ~`40 MiB` below v2's own warm-up RSS.
  - In v3, no warm-up working-set collapse immediately preceded baseline capture, so `postWarmupBaseline` was recorded on the un-contracted plateau at **`304.3711 MiB`** (`319,156,224` bytes). Across the complete 250-client run, peak RSS reached **`308.1211 MiB`** (`323,088,384` bytes, `s=149`, `steady`)—a peak growth of only **`+3.7500 MiB`** (`+3,932,160` bytes) above baseline.
  - At the `steady -> churn` transition (`s=149 -> s=150`), v3's telemetry observed that same V8 heap/RSS contraction directly: following a `43.90 ms` passive major GC (`startTimeMs: 193,374.6 ms`), `heapTotal` dropped from `244.2148 MiB` (`new_space = 127.00 MiB`, `old_space = 107.25 MiB`) to `88.7852 MiB` (`new_space = 39.00 MiB`, `old_space = 41.50 MiB`) and `rss` dropped `-130.79 MiB` (`308.12 -> 177.33 MiB`) in one second before stabilizing around `254.25–256.24 MiB`.
  - **Notable operational observation in v3:** Between `s=148` (`153,117 ms`) and `s=149` (`193,265 ms`) near the end of `steady`, monotonic elapsed time jumped by `40,148 ms` with `cpuOneCorePercent = 4.29%` and `eventLoopP95Ms = 25.28 ms` (consistent with a host pause/scheduling stall rather than CPU saturation), causing `170` of `250` client sockets to disconnect before `churn` began (`serverSockets = 80` throughout `s=150..208`). We report that anomaly transparently alongside the `PASS` verdict.

---

## 2. Historical Prerequisite Provenance

Source: [tier-250-serialization.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v3-diag/tier-250-serialization.json)

- **Previous tier:** `100`
- **Historical evidence file:** `docs/reviews/evidence/step1.7a-offline-v2/tier-100.json`
- **Pinned SHA-256:** `e2cac2e233c039bb1d90964a6e46fe62898596f48da1516afbd2e85446f1c68f` (`sha256Pinned: true`)
- **Historical seed / version / verdict:** `seed = 386531428`, `measurementVersion = "step1.7a-offline-v2"`, `verdict = "PASS"`, `cleanupDrained = true`, `recoveryManifestRemoved = true`, `externalHistoricalReference = true`
- **Verified UTC timestamp:** `2026-12-09T08:15:13.602Z`

---

## 3. Baseline & Periodic Component Memory

Source: [analysis-summary.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v3-diag/analysis-summary.json) and [tier-250.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v3-diag/tier-250.json).

### Single Post-Warm-Up Baseline Observation (`monotonicElapsedMs = 59,017.34 ms`)

| Metric | Bytes | MiB | Share / Notes |
|---|---:|---:|---|
| `rss` | `319,156,224` | `304.3711` | Baseline for unchanged `128 MiB` growth limit (`limit = 432.3711 MiB`) and `512 MiB` ceiling |
| `heapTotal` | `248,475,648` | `236.9648` | Committed V8 heap (`77.85%` of RSS) |
| `heapUsed` | `110,723,856` | `105.5945` | Live V8 JS objects (`44.56%` of `heapTotal`) |
| `external` | `5,053,970` | `4.8198` | V8 external memory (includes `arrayBuffers`) |
| `arrayBuffers` | `1,167,682` | `1.1136` | Node/ArrayBuffer backing stores |
| `rss - heapTotal - external` (residual) | `65,626,606` | `62.5864` | Native C++/libuv/OpenSSL/V8 allocator metadata, code pages, stacks, working-set overhead |

### Periodic Phase Summary & Peak Component Readings

| Phase (Samples) | Start RSS -> End RSS (`MiB`) | Max RSS (`MiB`) | Max Growth vs Baseline (`MiB`) | Max `heapUsed` (`MiB`) | Max `heapTotal` (`MiB`) | Max `external` (`MiB`) | Max `arrayBuffers` (`MiB`) | End Sockets |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `ramp` (`1..27`) | `108.6211` -> `289.0938` | `289.0938` | `-15.2773` | `149.8730` | `230.7148` | `4.6194` | `0.9132` | `244` |
| `warmup` (`28..56`) | `301.5273` -> `304.3438` | `304.3438` | `-0.0273` | `108.6528` | `236.9648` | `5.0639` | `1.3577` | `250` |
| `controlled-scenarios` (`57..69`) | `306.0703` -> `305.8320` | `306.2852` | `+1.9141` | `124.6244` | `238.2383` | `5.7941` | `2.0878` | `250` |
| `steady` (`70..149`) | `305.2695` -> `308.1211` | `308.1211` | **`+3.7500`** | `153.6120` | `244.2148` | `6.6474` | `2.6474` | `250` |
| `churn` (`150..208`) | `177.3281` -> `256.2227` | `256.2422` | `-48.1289` | `110.5486` | `165.0352` | `4.1452` | `0.4455` | `80` |

**Overall observed component maxima across all `208` periodic samples:**
- **Peak `rss`:** `323,088,384` bytes (`308.1211 MiB`) at sample `149` (`steady`)
- **Peak `heapUsed`:** `161,073,904` bytes (`153.6120 MiB`) at sample `149` (`steady`)
- **Peak `heapTotal`:** `256,077,824` bytes (`244.2148 MiB`) at sample `147` (`steady`)
- **Peak `external`:** `6,970,281` bytes (`6.6474 MiB`) at sample `123` (`steady`)
- **Peak `arrayBuffers`:** `2,776,017` bytes (`2.6474 MiB`) at sample `141` (`steady`)

---

## 4. V8 Heap & Heap-Space Telemetry

All periodic and boundary snapshots reported `spacesOverflow: false`, `nativeContexts: 2`, and `detachedContexts: 0`.

| Snapshot Point | `totalPhysicalSize` (`MiB`) | `usedHeapSize` (`MiB`) | `new_space` Size / Used (`MiB`) | `old_space` Size / Used (`MiB`) | `code_space` (`MiB`) | `trusted_space` (`MiB`) | `large_object_space` (`MiB`) | `malloced` / `peak` (`MiB`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| End `ramp` (`s=27`) | `230.7148` | `149.8766` | — | — | — | — | — | `0.5235` / `3.7131` |
| Peak RSS `steady` (`s=149`) | `244.2148` | `153.6156` | `127.0000` / `39.7031` | `107.2500` / `105.8333` | `4.5000` | `5.0000` | `0.4648` | `0.5235` / `4.5639` |
| `exactFixtureCleanup` | `148.5352` | `56.4334` | — | — | — | — | — | `0.7624` / `4.5639` |
| `postWriteCompletion` | `152.9180` | `64.0870` | `107.7500` / `29.5103` | `32.5000` / `23.5451` | `4.2500` | `3.7500` | `0.2852` | `0.5235` / `4.5639` |

*(Cumulative `totalAllocatedBytes` reached `4,942,789,112` bytes at peak RSS `s=149` and `6,048,378,672` bytes at `postWriteCompletion`, confirming healthy high-throughput nursery allocation/reclamation with no `old_space` retention growth into cleanup.)*

---

## 5. Passive GC Telemetry & Attribution

Source: `memoryTelemetry.gc` (`passiveOnly: true`, `forcedGC: false`, `maxEvents: 2048`, `disconnected: true`, `disconnectCount: 1`).

- **Observed / Retained / Overflow:** `observedCount = 141`, `retainedCount = 141`, `droppedEvents = 0`, **`overflow = false`**, `overflowReasonCode = null`.
- **Total GC time:** `803.9504 ms`.
- **By kind:**
  - `minor`: `119` events (`709.9667 ms`)
  - `incremental`: `11` events (`9.5158 ms`)
  - `major`: `11` events (`84.4679 ms`)
- **By event-time phase (`PhaseTimeline`):**
  - `ramp`: `37` events (`351.4916 ms`, including `4` major GCs)
  - `warmup`: `15` events (`57.0548 ms`)
  - `controlled-scenarios`: `6` events (`46.7549 ms`, including `1` major GC)
  - `steady`: `39` events (`174.5906 ms`)
  - `churn`: `43` events (`169.1493 ms`, including `6` major GCs, led by the `43.8985 ms` heap-shrinking major GC at `startTimeMs: 193,374.6 ms`)
  - `cleanup`: `1` event (`4.9092 ms`)

---

## 6. Retention & Pending-Work Counters

Selected trajectory across `postWarmupBaseline`, peak periodic observation, `cleanupEntry`, `runtimeDrainage`, and `exactFixtureCleanup`:

| Counter | Baseline (`59.0s`) | Max Periodic Sample | `cleanupEntry` (`253.4s`) | `runtimeDrainage` (`253.6s`) | `exactFixtureCleanup` (`253.6s`) |
|---|---:|---:|---:|---:|---:|
| `clientsAndSockets.activeClientWrappers` | `250` | `250` | `250` | `250` | **`0`** |
| `clientsAndSockets.serverSockets` | `250` | `250` | `80` | **`0`** | **`0`** |
| `clientsAndSockets.gatewayConnections` | `250` | `250` | `80` | **`0`** | **`0`** |
| `requestHistory.clientRequestHistoryEntries` | `269` | `372` | `373` | `373` | **`0`** |
| `requestHistory.gatewayLedgerEntries` | `269` | `327` | `35` | `35` | `35` |
| `diagnosticsAndSamples.recoveryObservationCaptures` | `10,671` | `17,900` | `17,966` | `18,321` | `18,322` |
| `diagnosticsAndSamples.retainedPeriodicSamples` | `56` | `207` | `208` | `UNKNOWN` | `UNKNOWN` |
| `sqlModelAndQueries.modelUserRows` | `250` | `250` | `250` | `250` | **`0`** |
| `sqlModelAndQueries.modelSessionRows` | `250` | `250` | `250` | `250` | **`0`** |
| `sqlModelAndQueries.modelMatchRows` | `128` | `163` | `164` | `164` | **`0`** |
| `sqlModelAndQueries.modelBlockRows` | `500` | `500` | `500` | `500` | **`0`** |
| `sqlModelAndQueries.modelReportRows` | `0` | `3` | `3` | `3` | **`0`** |
| `sqlModelAndQueries.admittedQueryHistoryEntries` | `5,629` | `8,449` | `8,449` | `8,653` | `8,653` |
| `sqlModelAndQueries.modelSQLTimingEntries` | `7,503` | `11,303` | `11,303` | `11,605` | `11,605` |
| `pendingWorkAndAllocations.engineQueued` | `1` | `24` | `1` | **`0`** | **`0`** |
| `pendingWorkAndAllocations.engineMatches` | `113` | `124` | `20` | **`0`** | **`0`** |
| `pendingWorkAndAllocations.activeRooms` | `113` | `124` | `20` | **`0`** | **`0`** |
| `runtimeTimers.harnessOwnedTimers` | `1` | `1` | `1` | **`0`** | **`0`** |
| `runtimeTimers.engineSchedulerTimers` | `1` | `1` | `0` | **`0`** | **`0`** |

Explicit `UNKNOWN` metrics preserved accurately: `runtimeTimers.untrackedProcessTimers` (`UNTRACKED_PROCESS_TIMERS_UNOBSERVABLE`), `unobservableMetrics.nativeAndOsPageAttributionBytes` (`NATIVE_OS_PAGE_ATTRIBUTION_UNAVAILABLE`), `unobservableMetrics.retainedClosureAndPromiseGraphBytes` (`HEAP_RETAINER_GRAPH_UNAVAILABLE`), and `unobservableMetrics.socketTransportBuffersBytes` (`SOCKET_TRANSPORT_BUFFERS_UNAVAILABLE`).

---

## 7. Matchmaking Outcomes, Scenarios & Latency Percentiles

- **Pairings:** `attemptedPairings = 164`, `successfulMatches = 164`, `failedPairings = 0`.
- **Controlled & phase scenarios:** `12 / 12` passed (`report-leave-delayed-ack`, `secondary-tab-and-restore`, `lost-ack-duplicate-exact-retry`, `reconnect-old-replay-delayed-event`, `previous-report-new-search-cancel`, `concurrent-block-leave`, `candidate-read-failure-recovery`, `real-expiring-blocked-search`, plus `4` `reconnect-no-replay` checks in `churn`).
- **Outcomes map:** `JOINED: 307`, `LEFT: 30`, `SKIPPED: 26`, `CANCELLED: 3`, `REPORTED: 4`, `OWNERSHIP_CONFLICT: 1`, `STATE: 1`, `REQUEST_ID_REUSED: 1`, `SERVICE_UNAVAILABLE: 1`.
- **Errors / faults:** `unexpectedErrors = 0`, `responseDiagnosticsUnexpectedCount = 0`, `lostAcknowledgements = 1` (controlled `networkScenarios` loss test), `responseDiagnosticsInjectedFaults = [{ fault: 'candidate-read-failure', observedAtMs: 71564.5028 }]`, `modelTransactions = { begin: 1477, commit: 1477, rollback: 0 }`, `invariantChecks = 3,160`.
- **Latencies (`ms`):**
  - `activationMs` (`n=164`): `p50 = 7.84`, `p95 = 15.59`, `p99 = 19.08`, `max = 20.51`
  - `queueMs.matched` (`n=328`): `p50 = 246.22`, `p95 = 2587.87`, `p99 = 7324.88`, `max = 13805.65`
  - `ackLatencyMs` (`n=374`): `p50 = 6.88`, `p95 = 67.72`, `p99 = 91.31`, `max = 107.74`
  - `modelSQLLatencyMs` (`n=11,605`): `p50 = 0.03`, `p95 = 2.82`, `p99 = 4.57`, `max = 31.54`

---

## 8. Abort Reasons, Cleanup & Recovery-Manifest Disposition

- **Abort status:** None triggered (`verdict: 'PASS'`, `errorCode: null`, `diagnosticFailureCodes: []`, `slowModelWindows: 0`).
- **Cleanup receipt:** `drained: true`, `syntheticRowsRemaining: 0`, `modelLeases: 0`, `runtimeTimers: 0`, `requests: 0`, `sockets: 0`, `recoveryManifestRemoved: true`, `retainedAccountRecordsAtShutdown: 250`. Unresolved manifests remaining in OS temp directory after run: **`0`**.
- **Cleanup & post-run boundaries:**

| Boundary | Elapsed (`ms`) | RSS (`MiB`) | `heapUsed` (`MiB`) | `heapTotal` (`MiB`) | `external` (`MiB`) | `arrayBuffers` (`MiB`) |
|---|---:|---:|---:|---:|---:|---:|
| `lastActiveWorkloadSample` | `253,064.83` | `256.2227` | `40.5503` | `148.2852` | `3.8822` | `0.1214` |
| `cleanupEntry` | `253,377.29` | `254.1992` | `54.5827` | `148.2852` | `3.9439` | `0.2442` |
| `runtimeDrainage` | `253,560.53` | `255.4453` | `56.1276` | `148.5352` | `3.9630` | `0.1739` |
| `exactFixtureCleanup` | `253,561.91` | `255.4492` | `56.4325` | `148.5352` | `3.8738` | `0.1741` |
| `resultConstruction` | `253,567.61` | `255.4492` | `59.6602` | `148.5352` | `3.8738` | `0.1741` |
| `serializationCompletion` | `253,647.83` | `260.2578` | `64.0461` | `152.9180` | `3.8738` | `0.1741` |
| `postWriteCompletion` | `253,652.65` | `262.4688` | `64.0861` | `152.9180` | `6.0626` | `2.3629` |

Serialized output size: `tier-250.json = 2,293,923` bytes.

---

## 9. Sanitization & Preservation Confirmation

- **Privacy scan ([privacy-scan.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v3-diag/privacy-scan.json)):** `clean: true` across `tier-250.json`, `tier-250-serialization.json`, `analysis-summary.json`, `source-inventory.json`, and `preservation.json`.
- **Source & historical evidence preservation ([source-inventory.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v3-diag/source-inventory.json), [preservation.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v3-diag/preservation.json)):**
  - `backend/tests/helpers/stress-metrics.js`: `904cbdb10bcd1e099d21490bc44a7e2b0f66b5350f757822d8285d189945468a` (unchanged)
  - `backend/tests/helpers/stress-observer.js`: `7ae3cf3931beeb85b17b9178f149bc8f58961b99cfb75be7f98b1a6822947058`
  - `backend/tests/helpers/offline-stress.js`: `b650b0630ea62aae80bfb93566e00dcd20f2a30a12cd74003f893f7651da11d1`
  - `backend/tests/stress/offline-load.js`: `7e4ae71ea47e3aa77b7e8f23d18f17a33ec8c1ef20595ef0746354979a684b1e`
  - `backend/tests/offline-stress-telemetry.test.js`: `a3d002ce05f99b15f023f85e45ce3122bc5491835fe9013ddd1baac759f7336f`
  - `docs/reviews/evidence/step1.7a-offline`, `step1.7a-offline-v2`, `step1.7a-rss-investigation`, `backend/.env*`, and `chatzy-unit6.1-corrections.patch` preserved untouched.
  - Zero production source edits, zero 10/50/100 reruns, zero 500-client run, zero TiDB access, zero staging/commits/pushes/merges/deployments.

---

## 10. Diagnostic Conclusion for Independent Review

1. **No production or harness memory leak was detected at 250 synthetic clients.** Peak RSS (`308.1211 MiB`) grew only `+3.7500 MiB` above the un-contracted post-warm-up baseline (`304.3711 MiB`), `arrayBuffers` capped at `2.6474 MiB`, `external` capped at `6.6474 MiB`, `nativeContexts = 2`, `detachedContexts = 0`, and cleanup returned all synthetic DB/wrapper/room/timer/socket counts to zero cleanly.
2. **The prior v2 `RSS_GROWTH` failure (`260.83 MiB` at abort vs `131.89 MiB` baseline) is explained by warm-up V8 heap/RSS contraction:** V8 major GC / page release can transiently shrink RSS by `130–200+ MiB` (`v2 s=44->45`: `301.34 -> 99.47 MiB`; `v3 s=149->150`: `308.12 -> 177.33 MiB`), making a single-point `baselineRSS` capture immediately after such a GC sensitive to normal working-set re-expansion back toward the ~`260–310 MiB` operating plateau.
3. **Host pause caveat:** Because `s=148 -> s=149` experienced a `40.15 s` elapsed jump that disconnected `170` sockets prior to `churn`, independent reviewers should weigh whether that reduced `churn` socket concurrency (`80` active clients vs `250`) requires any follow-up decision before Step 1.7B, while noting that full-cohort `250`-client activity ran across `ramp`, `warmup`, `controlled-scenarios`, and `steady` (`0..153 s`, `148` continuous seconds at `250` active sockets with peak growth `+3.75 MiB`).
