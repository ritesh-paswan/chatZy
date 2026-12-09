# chatZy — Step 1.7A Memory Telemetry Review (`step1.7a-offline-v3-telemetry`)

**Date:** 2026-12-09  
**Branch:** `feature/phase1-step1.6`  
**HEAD:** `c69f8ccf119581c90e7ca34f6a9c793d7e590dca`  
**Default configuration preserved:** `MATCHMAKING_ENABLED=false`  
**250-client / 500-client tier executed in this task:** **None** (prohibited pending independent review)

---

## 1. Executive Summary

Following the frozen Step 1.7A v2 offline load investigation—where the 250-client tier aborted at `260.828125 MiB` RSS (`128.93359375 MiB` growth over the `131.89453125 MiB` post-warm-up baseline vs `128 MiB` allowed)—passive, strictly bounded memory telemetry was added exclusively to the offline stress harness and diagnostic observers.

In response to independent review of the initial telemetry patch, four additional hardening corrections were applied and verified:
1. **GC overflow verdict enforcement:** `gcTelemetry.overflow === true` prevents `PASS` (`verdict = 'FAIL'`, `errorCode = 'GC_OBSERVATION_BUFFER_OVERFLOW'`, recorded in `diagnosticFailureCodes`) while preserving full safe cleanup.
2. **Observer startup failure cleanup:** Event-loop delay monitor, telemetry interval sampler, `createGcTelemetry`, and `gcTelemetry.start()` were moved inside the protected `try / catch / finally` lifecycle in `runTier()`—and `GcTelemetry.start()` cleans up partial observers on `.observe()` failure—guaranteeing exact-ownership `h.cleanup()` (or `disposeFailedModel()` manifest preservation on cleanup error), timer/worker shutdown, and observer disconnection on any startup failure.
3. **Timestamp-based GC phase attribution (`PhaseTimeline`):** `GcTelemetry` attributes asynchronous GC notifications using `entry.startTime` resolved against recorded monotonic `[startMs, endMs)` `PhaseTimeline` spans instead of callback-delivery timing, recording `'UNKNOWN'` when timestamps or boundaries are unavailable, out-of-range, closed, or tied at zero duration.
4. **Historical prerequisite provenance (`verifyPrerequisiteEvidence`):** `offline-load.js` accepts optional `--previous-evidence=<path>` and `--previous-sha256=<64-hex>` flags so a fresh isolated diagnostic directory can verify and reference approved historical `tier-100.json` PASS/cleanup evidence (`step1.7a-offline-v2/tier-100.json`) by SHA-256 without copying or fabricating `10/50/100` tiers, bypassing predecessor checks, or changing the workload.

Zero production source files (`backend/src/**`, `frontend/src/**`), migrations, homepage/authentication flows, or acceptance/timing constants (`backend/tests/helpers/stress-metrics.js`) were modified.

---

## 2. Exact Changed-File Inventory & SHA-256 Verification

| File | Role | Status | Before SHA-256 | After SHA-256 |
|---|---|---|---|---|
| [stress-observer.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/stress-observer.js) | Passive component memory, `PhaseTimeline`, `GcTelemetry`, V8 heap/spaces, `readHarnessRetention`, cleanup boundary capture, `verifyPrerequisiteEvidence` | Modified | `28bc6837e2fc6a576206942c9e1593544626de961d93cc9ac7b7857324571d9c` | `7ae3cf3931beeb85b17b9178f149bc8f58961b99cfb75be7f98b1a6822947058` |
| [offline-stress.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/offline-stress.js) | Protected startup lifecycle, `PhaseTimeline` tracking, per-second memory/V8/retention sampling, cleanup boundary capture, GC overflow failure verdict | Modified | `ed03e3a84d659dd0163f80f83eac6e7e3f3cf4d5c4222baab544a86e53bbb670` | `b650b0630ea62aae80bfb93566e00dcd20f2a30a12cd74003f893f7651da11d1` |
| [offline-load.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/stress/offline-load.js) | Verify optional `--previous-evidence` / `--previous-sha256` prerequisite provenance and capture `serializationCompletion` / `postWriteCompletion` into `tier-${count}-serialization.json` | Modified | `72299551af60bc5b7db89f29148dfd3caecc0b14ad2f1bed3c09ec9b8dd01608` | `7e4ae71ea47e3aa77b7e8f23d18f17a33ec8c1ef20595ef0746354979a684b1e` |
| [offline-stress-telemetry.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/offline-stress-telemetry.test.js) | Telemetry unit, boundary, overflow verdict, startup failure cleanup, timestamp GC phase, `UNKNOWN`, runtime boundary, failure-manifest, determinism, and prerequisite provenance tests | Added | `null` | `a3d002ce05f99b15f023f85e45ce3122bc5491835fe9013ddd1baac759f7336f` |
| [stress-metrics.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/helpers/stress-metrics.js) | Phase timings, tiers, abort thresholds | **Unchanged** | `904cbdb10bcd1e099d21490bc44a7e2b0f66b5350f757822d8285d189945468a` | `904cbdb10bcd1e099d21490bc44a7e2b0f66b5350f757822d8285d189945468a` |
| [offline-stress.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/offline-stress.test.js) | Pre-existing Step 1.7A tests | **Unchanged** | `b6df87b2024f8373f12bdfdb4f84a0a5cd2e216372fb5a3c0da565b4dcba1a36` | `b6df87b2024f8373f12bdfdb4f84a0a5cd2e216372fb5a3c0da565b4dcba1a36` |
| [offline-stress-abort.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/offline-stress-abort.test.js) | Pre-existing abort guard tests | **Unchanged** | `8f5e9a2d72ca6968528b068d24120b7094a081bd7ab63d7414ee92e044bd26e1` | `8f5e9a2d72ca6968528b068d24120b7094a081bd7ab63d7414ee92e044bd26e1` |
| [offline-stress-observer.test.js](file:///c:/Users/Ritesh%20PASWAN/chatZy/backend/tests/offline-stress-observer.test.js) | Pre-existing observer tests | **Unchanged** | `4c6656e776132d6026e243295f75b53903e537e4395c1d9c4c2314d63a5a9d7b` | `4c6656e776132d6026e243295f75b53903e537e4395c1d9c4c2314d63a5a9d7b` |

### Preserved Historical Artifacts
- `chatzy-unit6.1-corrections.patch`: preserved untouched in repository root.
- `docs/reviews/evidence/step1.7a-offline`: 18 files preserved untouched (newest file mtime `12/08/2026 22:47:55`).
- `docs/reviews/evidence/step1.7a-offline-v2`: 19 files preserved untouched (newest file mtime `12/09/2026 04:57:34`), including historical `tier-100.json` (`sha256: e2cac2e233c039bb1d90964a6e46fe62898596f48da1516afbd2e85446f1c68f`).
- `docs/reviews/evidence/step1.7a-rss-investigation`: 13 files preserved untouched (newest file mtime `12/09/2026 05:30:03`).
- New sanitized telemetry evidence written exclusively to [step1.7a-memory-telemetry](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-memory-telemetry).

---

## 3. Telemetry Schema (`step1.7a-offline-v3-telemetry`)

See [telemetry-schema.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-memory-telemetry/telemetry-schema.json).

1. **Component Memory (`readMemoryComponents`)** — integer bytes derived from one single `process.memoryUsage()` read (`rss`, `heapUsed`, `heapTotal`, `external`, `arrayBuffers`), used both at post-warm-up baseline (`baselineMemory` + `baselineRSS`) and periodic `1000ms` samples.
2. **Passive GC Telemetry (`GcTelemetry` + `PhaseTimeline`)** — uses Node `PerformanceObserver` (`entryTypes: ['gc']`) with `passiveOnly: true`, `forcedGC: false`, bounded `maxEvents: 2048`, explicit `overflow` (`GC_OBSERVATION_BUFFER_OVERFLOW`), counts/durations by GC kind (`minor`, `major`, `incremental`, `weakcb`, `unknown`) and event-time phase (resolved from `entry.startTime` against monotonic `PhaseTimeline` spans, falling back to `'UNKNOWN'` when missing/invalid/ambiguous—never callback-delivery phase). Buffer overflow prevents `PASS` (`verdict = 'FAIL'`, `diagnosticFailureCodes`). Partial/failed startups disconnect observers and run full `runTier` cleanup/disposal cleanly.
3. **Bounded V8 Heap & Spaces (`readV8HeapTelemetry`)** — calls `v8.getHeapStatistics()` and `v8.getHeapSpaceStatistics()` without heap snapshots: `totalHeapSize`, `totalHeapSizeExecutable`, `totalPhysicalSize`, `totalAvailableSize`, `usedHeapSize`, `heapSizeLimit`, `mallocedMemory`, `peakMallocedMemory`, `totalAllocatedBytes`, `externalMemory`, `nativeContexts`, `detachedContexts`, `spacesOverflow`, `spacesOverflowReasonCode`, and `heapSpaces`.
4. **Harness Retention Counters (`readHarnessRetention`)** — structured across 8 groups: `clientsAndSockets`, `requestHistory`, `searchAndReservation`, `diagnosticsAndSamples`, `sqlModelAndQueries`, `pendingWorkAndAllocations`, `runtimeTimers`, and `unobservableMetrics`.
5. **Cleanup Boundaries & Prerequisite Provenance (`captureMemoryBoundary`, `measureSerializationBoundary`, `verifyPrerequisiteEvidence`)** — captures `postWarmupBaseline`, `lastActiveWorkloadSample`, `cleanupEntry`, `runtimeDrainage`, `exactFixtureCleanup`, `resultConstruction`, `serializationCompletion`, and `postWriteCompletion`, alongside verified `prerequisiteProvenance` in `tier-${count}-serialization.json`.

---

## 4. Bounds and Overflow Behavior

Defined in `TELEMETRY_BOUNDS`:

- `gcEventsMax`: `2048` (events beyond cap increment `observedCount` and `droppedEvents`, update kind/phase totals, set `overflow: true` and `overflowReasonCode: 'GC_OBSERVATION_BUFFER_OVERFLOW'`, and force `verdict = 'FAIL'` unless already `'INCOMPLETE'`, preserving safe `cleanup()`)
- `v8HeapSpacesMax`: `24` (if `v8.getHeapSpaceStatistics()` exceeds bound, sets `spacesOverflow: true` and `spacesOverflowReasonCode: 'V8_HEAP_SPACES_TRUNCATED'`)
- `unknownReasonCacheMax`: `64` (shared bounded cache for frozen `{ value: 'UNKNOWN', reasonCode, reason }` objects; `readMemoryComponents`, `readV8HeapTelemetry`, and `readHarnessRetention` use fixed categorical messages so empty/partial harness states do not exhaust the reason cache)
- `pendingCorrelationMax`: `16`
- `responseDiagnosticsMax`: `256`
- `injectedFaultsMax`: `8`

---

## 5. Verification Results (After Final Edits)

Source: [regression-results.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-memory-telemetry/regression-results.json)

| Check | Command | Result | Exit Code |
|---|---|---|---|
| Telemetry & review regression tests | `node --test --test-reporter=spec tests/offline-stress-telemetry.test.js` | **12 / 12 PASS** (`0` fail, `0` skip) | `0` |
| Stress observer regression tests | `node --test --test-reporter=spec tests/offline-stress-observer.test.js` | **10 / 10 PASS** (`0` fail, `0` skip) | `0` |
| Abort boundary tests | `node --test --test-reporter=spec tests/offline-stress-abort.test.js` | **2 / 2 PASS** (`0` fail, `0` skip) | `0` |
| Deterministic stress tests | `node --test --test-reporter=spec tests/offline-stress.test.js` | **15 / 15 PASS** (`0` fail, `0` skip) | `0` |
| Complete backend offline suite | `npm.cmd --prefix backend test` | **774 / 774 PASS** (`0` fail, `0` skip) | `0` |
| Complete frontend unit suite | `npm.cmd --prefix frontend test` | **89 / 89 PASS** (`0` fail, `0` skip) | `0` |
| Chromium browser E2E suite | `npm.cmd --prefix frontend run test:e2e` | **50 / 50 PASS** (`0` fail, `0` skip) | `0` |
| Vite production build | `npm.cmd --prefix frontend run build` | **PASS** (`dist/` built cleanly in `1.39s`) | `0` |
| Syntax & JSX checks | `node --check` on backend `src/` & `tests/`; `esbuild` JSX/JS parse on frontend `src/`, `tests/`, `e2e/` | **PASS** (`0` errors) | `0` |
| Git whitespace check | `git diff --check` | **PASS** | `0` |

---

## 6. Abort-Equivalence Evidence

See [abort-equivalence.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-memory-telemetry/abort-equivalence.json).

- `backend/tests/helpers/stress-metrics.js` SHA-256 is byte-identical (`904cbdb10bcd1e099d21490bc44a7e2b0f66b5350f757822d8285d189945468a`).
- Preserved constants verified at runtime:
  - `PHASE_MS`: `{ warmup: 30000, steady: 120000, churn: 60000, cleanup: 60000 }`
  - `TIERS`: `[10, 50, 100, 250]`
  - `MAX_OPERATIONS`: `30000`
- Exact boundary tests verified:
  - Growth limit passes at `134,217,728` bytes (`128 MiB`) and aborts with `RSS_GROWTH` at `134,217,729` bytes (`+1` byte).
  - Absolute limit passes at `536,870,912` bytes (`512 MiB`) and aborts with `RSS_ABSOLUTE` at `536,870,913` bytes (`+1` byte).
- Baseline timing and single observation: `runTier()` reads `readMemoryFn()` once immediately after warm-up (`baselineRaw`), derives `baselineMemory` via `captureMemoryBoundary('postWarmupBaseline', { memory: baselineRaw })`, and sets `baselineRSS = baselineRaw.rss`.
- Deterministic `MatchingEngine` pass parity test confirmed identical `joins`, `matches`, `queued`, and `passes` counts with and without active telemetry.

---

## 7. Small-Runtime Cleanup Boundaries & Overhead Probe (Count = 6, Non-Acceptance)

Source: [overhead-and-boundaries.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-memory-telemetry/overhead-and-boundaries.json).

### Boundary Trace (`count = 6` synthetic offline actors)

| Boundary | Elapsed (`ms`) | RSS (`MiB`) | Heap Used (`MiB`) | Heap Total (`MiB`) | External (`MiB`) | ArrayBuffers (`MiB`) | Active Wrappers | SQL Users |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `postWarmupBaseline` | `33.90` | `92.035` | `30.038` | `39.961` | `4.591` | `0.885` | `0` | `6` |
| `lastActiveWorkloadSample` | `201.71` | `101.629` | `32.936` | `47.961` | `4.667` | `0.961` | `4` | `6` |
| `cleanupEntry` | `201.84` | `101.629` | `32.949` | `47.961` | `4.667` | `0.961` | `4` | `6` |
| `runtimeDrainage` | `226.61` | `101.719` | `21.673` | `48.715` | `3.871` | `0.227` | `4` | `6` |
| `exactFixtureCleanup` | `227.78` | `101.738` | `21.717` | `48.715` | `3.871` | `0.165` | `0` | `0` |
| `resultConstruction` | `228.05` | `101.738` | `21.728` | `48.715` | `3.871` | `0.165` | — | — |
| `serializationCompletion` | `228.56` | `101.738` | `21.844` | `48.715` | `3.871` | `0.165` | — | — |

Key cleanup invariants observed:
- `cleanupDrained: true`, `syntheticRowsRemaining: 0`, `recoveryManifestRemoved: true`, `manifestExistsAfterCleanup: false`, `gcDisconnected: true`, `serializedBytes: 47023`.
- V8 minor GC (`2` passive minor events totaling `4.3953ms`, accurately attributed via `PhaseTimeline` to `steady` and `cleanup`) reduced `heapUsed` from `32.949 MiB` to `21.673 MiB` and `arrayBuffers` from `0.961 MiB` to `0.165 MiB`, while `heapTotal` (`48.715 MiB`) and `rss` (`101.738 MiB`) remained retained by the allocator.

### Instrumentation Overhead Probe (`300` consecutive samples on active `count = 6` runtime)
- Baseline `process.memoryUsage()` only (`300` calls): `0.4470ms` total
- Full telemetry read (`readMemoryComponents` + `readV8HeapTelemetry` + `snapshotRetention` across `300` calls): `9.9497ms` total (`9.5027ms` added total)
- Per-sample mean: `0.0332ms` total (`0.0317ms` added, `~31.7 us/sample`)
- Per-sample latency: `p50 = 0.0228ms`, `p95 = 0.0926ms`

---

## 8. Remaining `UNKNOWN` Metrics

See [unknown-metrics.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-memory-telemetry/unknown-metrics.json).

1. `UNTRACKED_PROCESS_TIMERS_UNOBSERVABLE` (`runtimeTimers.untrackedProcessTimers`)
2. `NATIVE_OS_PAGE_ATTRIBUTION_UNAVAILABLE` (`unobservableMetrics.nativeAndOsPageAttributionBytes`)
3. `HEAP_RETAINER_GRAPH_UNAVAILABLE` (`unobservableMetrics.retainedClosureAndPromiseGraphBytes`)
4. `SOCKET_TRANSPORT_BUFFERS_UNAVAILABLE` (`unobservableMetrics.socketTransportBuffersBytes`)
5. Conditional boundary/telemetry fallback codes (`METRIC_UNAVAILABLE`, `FIELD_NOT_NONNEGATIVE_INT`, `MEMORY_COMPONENT_UNAVAILABLE`, `V8_HEAP_METRIC_UNAVAILABLE`, `V8_HEAP_SPACES_TRUNCATED`, `HARNESS_COUNTER_UNAVAILABLE`, `NO_ACTIVE_WORKLOAD_SAMPLE`, `CLEANUP_FAILURE_SKIPPED_BOUNDARY`, `RESULT_NOT_SERIALIZED_YET`, plus `'UNKNOWN'` event-time phase when timestamps/phase spans are unavailable or ambiguous).

---

## 9. Limitations and Risks

- **250-client RSS root cause remains UNKNOWN** pending separate approval to run the 250-client diagnostic tier.
- **Periodic 1000ms sampling granularity:** Transient sub-second allocation bursts between `1000ms` ticks are captured in GC event counts/durations and V8 `totalAllocatedBytes` / `peakMallocedMemory`.
- **Single-process shared `os.tmpdir()` recovery check in `offline-load.js`:** `offline-load.js` intentionally refuses to start if any `chatzy-*-fixtures-*.json` file exists in `os.tmpdir()`, so parallel test runs using the default temp dir cannot run concurrently with `offline-load.js` unless isolated via `TEMP`/`TMP`/`TMPDIR`.

---

## 10. Proposed Configuration for Separately Approved 250-Client Diagnostic Run

Once this corrected telemetry patch is independently reviewed and approved:

1. Keep `MATCHMAKING_ENABLED=false` in normal configuration, zero live TiDB access, zero code changes to `backend/src/**` or `stress-metrics.js`, and do **not** pass `--expose-gc`.
2. Verify historical `tier-100.json` provenance directly against [step1.7a-offline-v2/tier-100.json](file:///c:/Users/Ritesh%20PASWAN/chatZy/docs/reviews/evidence/step1.7a-offline-v2/tier-100.json) (`sha256: e2cac2e233c039bb1d90964a6e46fe62898596f48da1516afbd2e85446f1c68f`) into a clean isolated output directory without copying or fabricating `10/50/100` tiers:
   ```powershell
   $env:CHATZY_OFFLINE_STRESS = "1"
   node backend/tests/stress/offline-load.js 250 docs/reviews/evidence/step1.7a-offline-v3-diag --previous-evidence=docs/reviews/evidence/step1.7a-offline-v2/tier-100.json --previous-sha256=e2cac2e233c039bb1d90964a6e46fe62898596f48da1516afbd2e85446f1c68f
   ```
3. Inspect the resulting `tier-250.json` and `tier-250-serialization.json` (`prerequisiteProvenance`, `baseline.memory`, `samples[].memory`, `samples[].v8Heap`, `samples[].retention`, `gc`, `diagnosticFailureCodes`, and `boundaries`).
