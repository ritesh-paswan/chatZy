import './helpers/unit-env.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { constants as perfConstants } from 'node:perf_hooks';
import { AbortGuard, MAX_OPERATIONS, PHASE_MS, TIERS, seededRandom } from './helpers/stress-metrics.js';
import {
  CONNECTION_ATTRITION_LIMITS,
  ConnectionLifecycleObserver,
  GcTelemetry,
  PhaseTimeline,
  SAMPLING_CONTINUITY_LIMITS,
  SamplingContinuityTracker,
  TELEMETRY_BOUNDS,
  UNKNOWN_REASON_CODES,
  captureMemoryBoundary,
  evaluateConnectionAttrition,
  evaluateSamplingContinuity,
  measureSerializationBoundary,
  readHarnessRetention,
  readMemoryComponents,
  readV8HeapTelemetry,
  unknown,
  verifyPrerequisiteEvidence
} from './helpers/stress-observer.js';
import { closeUnusedPool, createStressRuntime, runTier } from './helpers/offline-stress.js';
import { engineFixture, turn } from './helpers/engine-fixture.js';

const execFileAsync = promisify(execFile);

after(closeUnusedPool);

test('Telemetry boundaries: exact RSS growth and absolute limits reject only strictly above boundary', () => {
  const base = 131 * 1024 ** 2;
  const maxSafeGrowth = base + 128 * 1024 ** 2;
  assert.equal(new AbortGuard().check({ rss: maxSafeGrowth, baselineRSS: base, cpuPercent: 0, loopP95: 0 }), null);
  assert.equal(new AbortGuard().check({ rss: maxSafeGrowth + 1, baselineRSS: base, cpuPercent: 0, loopP95: 0 }), 'RSS_GROWTH');

  const maxSafeAbs = 512 * 1024 ** 2;
  assert.equal(new AbortGuard().check({ rss: maxSafeAbs, baselineRSS: 400 * 1024 ** 2, cpuPercent: 0, loopP95: 0 }), null);
  assert.equal(new AbortGuard().check({ rss: maxSafeAbs + 1, baselineRSS: 400 * 1024 ** 2, cpuPercent: 0, loopP95: 0 }), 'RSS_ABSOLUTE');
});

test('Baseline components derive in bytes from one single observation and preserve timing/config constants', async () => {
  assert.deepEqual(PHASE_MS, { warmup: 30_000, steady: 120_000, churn: 60_000, cleanup: 60_000 });
  assert.deepEqual(TIERS, [10, 50, 100, 250]);
  assert.equal(MAX_OPERATIONS, 30_000);

  // Verify stress-metrics.js remains byte-identical to Step 1.7A v2 checkpoint.
  const metricsBytes = await fs.readFile(new URL('./helpers/stress-metrics.js', import.meta.url));
  const metricsSha = crypto.createHash('sha256').update(metricsBytes).digest('hex');
  assert.equal(metricsSha, '904cbdb10bcd1e099d21490bc44a7e2b0f66b5350f757822d8285d189945468a');

  // Capture all five components from ONE synthetic memoryUsage observation in bytes.
  let memoryReadCount = 0;
  const singleObservation = {
    rss: 138_300_416,
    heapUsed: 52_471_168,
    heapTotal: 87_293_952,
    external: 2_365_014,
    arrayBuffers: 112_640
  };
  const boundary = captureMemoryBoundary('postWarmupBaseline', {
    startAtMs: 1000,
    now: () => 31_000,
    includeV8Heap: false,
    memory: (() => { memoryReadCount += 1; return singleObservation; })()
  });
  assert.equal(memoryReadCount, 1);
  assert.deepEqual(boundary.memory, singleObservation);
  assert.equal(boundary.monotonicElapsedMs, 30_000);

  // Missing components must remain explicit UNKNOWN, never 0.
  const partial = readMemoryComponents({ rss: 100, heapUsed: -1, heapTotal: undefined, external: NaN, arrayBuffers: 50 });
  assert.equal(partial.rss, 100);
  assert.equal(partial.heapUsed.value, 'UNKNOWN');
  assert.equal(partial.heapUsed.reasonCode, UNKNOWN_REASON_CODES.MEMORY_COMPONENT_UNAVAILABLE);
  assert.equal(partial.heapTotal.value, 'UNKNOWN');
  assert.equal(partial.external.value, 'UNKNOWN');
  assert.equal(partial.arrayBuffers, 50);
});

test('GC telemetry enforces fixed bounds, tracks kinds/phases accurately, and reports overflow explicitly', () => {
  assert.throws(() => new GcTelemetry({ maxEvents: 0 }), /Invalid GC observation buffer bound/);
  assert.throws(() => new GcTelemetry({ maxEvents: TELEMETRY_BOUNDS.gcEventsMax + 1 }), /Invalid GC observation buffer bound/);
  assert.throws(() => readV8HeapTelemetry({ maxSpaces: 0 }), /Invalid V8 heap-space bound/);
  assert.throws(() => readV8HeapTelemetry({ maxSpaces: TELEMETRY_BOUNDS.v8HeapSpacesMax + 1 }), /Invalid V8 heap-space bound/);

  const timeline = new PhaseTimeline({ initialPhase: 'warmup', startedAtMs: 1000 });
  timeline.enter('steady', 1250);
  timeline.enter('churn', 1550);
  let disconnectedCount = 0;
  let observedTypes = null;
  let capturedCallback = null;

  const gc = new GcTelemetry({
    maxEvents: 4,
    originMs: 1000,
    phaseTimeline: timeline,
    createObserver: cb => {
      capturedCallback = cb;
      return {
        observe(opts) { observedTypes = opts.entryTypes; },
        disconnect() { disconnectedCount += 1; }
      };
    }
  });

  assert.equal(typeof global.gc, 'undefined');
  gc.start();
  assert.deepEqual(observedTypes, ['gc']);
  assert.equal(gc.active, true);

  const syntheticEntries = [
    { startTime: 1100, duration: 1.5, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MINOR } },
    { startTime: 1200, duration: 8.0, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MAJOR } },
    { startTime: 1300, duration: 2.25, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL } },
    { startTime: 1400, duration: 0.75, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_WEAKCB } },
    { startTime: 1500, duration: 3.0, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MINOR } },
    { startTime: 1600, duration: 4.5, detail: { kind: 999 } },
    { startTime: 1700, duration: 2.0, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MINOR } }
  ];

  capturedCallback({ getEntries: () => syntheticEntries.slice(0, 2) });
  capturedCallback({ getEntries: () => syntheticEntries.slice(2, 5) });
  capturedCallback({ getEntries: () => syntheticEntries.slice(5) });

  gc.disconnect();
  assert.equal(disconnectedCount, 1);
  assert.equal(gc.active, false);
  assert.equal(gc.disconnected, true);

  const res = gc.result();
  assert.equal(res.passiveOnly, true);
  assert.equal(res.forcedGC, false);
  assert.equal(res.maxEvents, 4);
  assert.equal(res.observedCount, 7);
  assert.equal(res.retainedCount, 4);
  assert.equal(res.events.length, 4);
  assert.equal(res.droppedEvents, 3);
  assert.equal(res.overflow, true);
  assert.equal(res.overflowReasonCode, 'GC_OBSERVATION_BUFFER_OVERFLOW');
  assert.equal(res.totalDurationMs, 22);
  assert.deepEqual(res.countsByKind, { minor: 3, major: 1, incremental: 1, weakcb: 1, unknown: 1 });
  assert.equal(res.durationMsByKind.minor, 6.5);
  assert.deepEqual(res.countsByPhase, { warmup: 2, steady: 3, churn: 2 });
  assert.equal(res.events[0].startTimeMs, 100);
  assert.equal(res.events[0].kind, 'minor');
  assert.equal(res.events[1].kind, 'major');
  assert.equal(res.events[2].phase, 'steady');

  // Native Node PerformanceObserver smoke start/disconnect without forced GC.
  const nativeGc = new GcTelemetry();
  nativeGc.start();
  nativeGc.disconnect();
  assert.equal(nativeGc.result().disconnected, true);
});

test('V8 heap telemetry respects bounds/truncation and harness retention preserves UNKNOWN metrics cleanly', () => {
  const realHeap = readV8HeapTelemetry();
  assert.ok(Number.isSafeInteger(realHeap.totalHeapSize) && realHeap.totalHeapSize > 0);
  assert.ok(Number.isSafeInteger(realHeap.usedHeapSize) && realHeap.usedHeapSize > 0);
  assert.equal(realHeap.spacesOverflow, false);
  assert.ok(Array.isArray(realHeap.heapSpaces) && realHeap.heapSpaces.length > 0);

  const truncated = readV8HeapTelemetry({
    maxSpaces: 2,
    getHeapStatistics: () => ({ total_heap_size: 1024, used_heap_size: 512 }),
    getHeapSpaceStatistics: () => [
      { space_name: 'a', space_size: 1, space_used_size: 1, space_available_size: 0, physical_space_size: 1 },
      { space_name: 'b', space_size: 2, space_used_size: 2, space_available_size: 0, physical_space_size: 2 },
      { space_name: 'c', space_size: 3, space_used_size: 3, space_available_size: 0, physical_space_size: 3 }
    ]
  });
  assert.equal(truncated.totalHeapSize, 1024);
  assert.equal(truncated.heapSizeLimit.value, 'UNKNOWN');
  assert.equal(truncated.heapSizeLimit.reasonCode, UNKNOWN_REASON_CODES.V8_HEAP_METRIC_UNAVAILABLE);
  assert.equal(truncated.spacesOverflow, true);
  assert.equal(truncated.spacesOverflowReasonCode, UNKNOWN_REASON_CODES.V8_HEAP_SPACES_TRUNCATED);
  assert.equal(truncated.heapSpaces.length, 2);

  // Missing harness objects stay explicit UNKNOWN rather than returning fabricated 0s.
  const emptyRetention = readHarnessRetention({});
  assert.equal(emptyRetention.clientsAndSockets.activeClientWrappers.value, 'UNKNOWN');
  assert.equal(emptyRetention.clientsAndSockets.activeClientWrappers.reasonCode, UNKNOWN_REASON_CODES.HARNESS_COUNTER_UNAVAILABLE);
  assert.equal(emptyRetention.sqlModelAndQueries.modelMatchRows.value, 'UNKNOWN');
  assert.equal(emptyRetention.runtimeTimers.untrackedProcessTimers.value, 'UNKNOWN');
  assert.equal(emptyRetention.runtimeTimers.untrackedProcessTimers.reasonCode, UNKNOWN_REASON_CODES.UNTRACKED_PROCESS_TIMERS_UNOBSERVABLE);
  assert.equal(emptyRetention.unobservableMetrics.nativeAndOsPageAttributionBytes.reasonCode, UNKNOWN_REASON_CODES.NATIVE_OS_PAGE_ATTRIBUTION_UNAVAILABLE);
  assert.equal(emptyRetention.unobservableMetrics.retainedClosureAndPromiseGraphBytes.reasonCode, UNKNOWN_REASON_CODES.HEAP_RETAINER_GRAPH_UNAVAILABLE);
  assert.equal(emptyRetention.unobservableMetrics.socketTransportBuffersBytes.reasonCode, UNKNOWN_REASON_CODES.SOCKET_TRANSPORT_BUFFERS_UNAVAILABLE);

  // Shared UNKNOWN reason cache check.
  assert.strictEqual(unknown('same', 'A'), unknown('same', 'A'));
});

test('GC observer disconnects on both normal exit and thrown failure/cleanup error', async () => {
  for (const shouldThrow of [false, true]) {
    let observerDisconnected = false;
    const gc = new GcTelemetry({
      createObserver: () => ({
        observe() {},
        disconnect() { observerDisconnected = true; }
      })
    });
    gc.start();
    try {
      if (shouldThrow) throw new Error('SYNTHETIC_FAILURE');
    } catch (err) {
      if (!shouldThrow) throw err;
    } finally {
      gc.disconnect();
    }
    assert.equal(observerDisconnected, true);
    assert.equal(gc.disconnected, true);
  }

  // Even if observer.disconnect throws internally, state finishes disconnected cleanly.
  const faultyGc = new GcTelemetry({
    createObserver: () => ({
      observe() {},
      disconnect() { throw new Error('DISCONNECT_FAIL'); }
    })
  });
  faultyGc.start();
  assert.throws(() => faultyGc.disconnect(), /DISCONNECT_FAIL/);
  assert.equal(faultyGc.disconnected, true);
  assert.equal(faultyGc.active, false);
});

test('Real small offline runtime records retention counters, all cleanup boundaries, and serialization without altering matchmaking', { timeout: 15_000 }, async () => {
  const h = await createStressRuntime({ count: 6, seed: 170799 });
  const gc = new GcTelemetry({ originMs: h.startAtMs, phaseTimeline: h.phaseTimeline }).start();
  const boundaryTrace = {};

  try {
    await h.runtime.start({ listen: true });
    h.setPhase('steady');
    const c1 = await h.connect(h.actors[1]);
    const c2 = await h.connect(h.actors[3]);
    assert.equal((await h.command(c1, 'match:join')).ok, true);
    assert.equal((await h.command(c2, 'match:join')).ok, true);

    for (
      let i = 0;
      i < 60 && (
        h.runtime.engine.gauges().matches < 1
        || c1.view.snapshot?.state !== 'MATCHED'
        || Boolean(c1.view.pendingIntent)
      );
      i++
    ) {
      await h.runtime.engine.step();
      await new Promise(r => setTimeout(r, 20));
    }
    h.invariants();
    assert.equal(h.runtime.engine.gauges().matches, 1);

    // Confirm safety report leaves match active and increments retention model rows cleanly.
    const reportAck = await h.command(c1, 'safety:report', { category: 'spam' });
    assert.equal(reportAck.code, 'REPORTED');

    const activeRetention = h.snapshotRetention();
    assert.equal(activeRetention.clientsAndSockets.activeClientWrappers, 2);
    assert.equal(activeRetention.clientsAndSockets.serverSockets, 2);
    assert.equal(activeRetention.sqlModelAndQueries.modelUserRows, 6);
    assert.equal(activeRetention.sqlModelAndQueries.modelMatchRows, 1);
    assert.equal(activeRetention.sqlModelAndQueries.modelReportRows, 1);
    assert.ok(activeRetention.sqlModelAndQueries.admittedQueryHistoryEntries > 0);
    assert.ok(activeRetention.requestHistory.clientRequestHistoryEntries >= 3);

    boundaryTrace.lastActiveWorkloadSample = captureMemoryBoundary('lastActiveWorkloadSample', {
      startAtMs: h.startAtMs,
      retention: activeRetention
    });
    assert.equal(existsSync(h.manifestPath), true);
  } finally {
    h.setPhase('cleanup');
    let cleanupReceipt = null;
    try {
      boundaryTrace.cleanupEntry = captureMemoryBoundary('cleanupEntry', {
        startAtMs: h.startAtMs,
        retention: h.snapshotRetention()
      });
    } finally {
      try {
        cleanupReceipt = await h.cleanup();
      } finally {
        gc.disconnect();
      }
    }
    boundaryTrace.runtimeDrainage = cleanupReceipt.boundaries.runtimeDrainage;
    boundaryTrace.exactFixtureCleanup = cleanupReceipt.boundaries.exactFixtureCleanup;

    assert.equal(cleanupReceipt.drained, true);
    assert.equal(cleanupReceipt.syntheticRowsRemaining, 0);
    assert.equal(cleanupReceipt.recoveryManifestRemoved, true);
    assert.equal(existsSync(h.manifestPath), false);

    assert.equal(boundaryTrace.runtimeDrainage.retention.clientsAndSockets.serverSockets, 0);
    assert.equal(boundaryTrace.exactFixtureCleanup.retention.clientsAndSockets.activeClientWrappers, 0);
    assert.equal(boundaryTrace.exactFixtureCleanup.retention.clientsAndSockets.historicalClientWrappers, 0);
    assert.equal(boundaryTrace.exactFixtureCleanup.retention.sqlModelAndQueries.modelUserRows, 0);
    assert.equal(boundaryTrace.exactFixtureCleanup.retention.sqlModelAndQueries.modelMatchRows, 0);
    assert.equal(boundaryTrace.exactFixtureCleanup.retention.sqlModelAndQueries.modelReportRows, 0);
    assert.equal(boundaryTrace.exactFixtureCleanup.retention.runtimeTimers.harnessOwnedTimers, 0);

    const samplePayload = { boundaries: boundaryTrace, gc: gc.result() };
    boundaryTrace.resultConstruction = captureMemoryBoundary('resultConstruction', { startAtMs: h.startAtMs });
    const { serializedBytes, serializationCompletion } = measureSerializationBoundary(samplePayload, { startAtMs: h.startAtMs });
    assert.ok(serializedBytes > 500);
    assert.equal(serializationCompletion.boundary, 'serializationCompletion');
    assert.equal(serializationCompletion.details.serializedBytes, serializedBytes);
    assert.ok(Number.isSafeInteger(serializationCompletion.memory.rss));
    assert.equal(gc.result().disconnected, true);
  }
});

test('Failed cleanup path retains unresolved ownership manifest while still disconnecting GC observer', async () => {
  const h = await createStressRuntime({ count: 6, seed: 170798 });
  const gc = new GcTelemetry({ originMs: h.startAtMs, phaseTimeline: h.phaseTimeline }).start();
  let disposed = false;

  try {
    await h.runtime.start({ listen: true });
    throw new Error('SIMULATED_CLEANUP_PATH_ABORT');
  } catch (err) {
    assert.equal(err.message, 'SIMULATED_CLEANUP_PATH_ABORT');
  } finally {
    try {
      await h.disposeFailedModel();
      disposed = true;
    } finally {
      gc.disconnect();
    }
  }

  assert.equal(disposed, true);
  assert.equal(gc.result().disconnected, true);
  // Ownership protection: failed disposal without definitive cleanup preserves manifest until manually reconciled/removed.
  assert.equal(existsSync(h.manifestPath), true);
  await fs.unlink(h.manifestPath);
});

test('Passive telemetry adds no changes to deterministic MatchingEngine recovery or pairing choices', async () => {
  const baselineCounts = [];
  for (let pass = 0; pass < 2; pass++) {
    const f = await engineFixture({ randomIndex: seededRandom(170701) });
    const random = seededRandom(170702);
    const gc = pass === 1 ? new GcTelemetry().start() : null;
    try {
      for (let n = 1; n <= 6; n++) await f.connect(n);
      let joins = 0;
      for (let n = 0; n < 40; n++) {
        const id = 'c' + (random(6) + 1);
        const conn = f.engine.state.connection(id);
        const acc = conn && f.engine.state.account(conn.userId);
        if (acc?.state === 'IDLE') {
          await f.engine.join(id).catch(() => {});
          joins += 1;
        }
        await f.engine.step();
        await turn();
        f.clock.advance(250);
        if (pass === 1 && n % 10 === 0) {
          readMemoryComponents();
          readV8HeapTelemetry();
        }
      }
      const g = f.engine.gauges();
      baselineCounts.push({ joins, matches: g.matches, queued: g.queued, passes: g.metrics.passes });
    } finally {
      gc?.disconnect();
      await f.cleanup();
    }
  }
  assert.deepEqual(baselineCounts[1], baselineCounts[0]);
});

test('Task 1 regression: GC observation buffer overflow prevents PASS verdict, records diagnostic failure code, and preserves cleanup', { timeout: 15_000 }, async () => {
  const isolatedManifestDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatzy-step17a-t1-'));
  let injectedCallback = null;

  try {
    const result = await runTier({
      count: 4,
      seed: 170801,
      manifestDirectory: isolatedManifestDir,
      phaseMs: { warmup: 50, steady: 150, churn: 50, cleanup: PHASE_MS.cleanup },
      runScenarios: false,
      createGcTelemetry: opts => new GcTelemetry({
        ...opts,
        maxEvents: 2,
        createObserver: cb => {
          injectedCallback = cb;
          return { observe() {}, disconnect() {} };
        }
      }),
      onBeforeChurn: async () => {
        assert.ok(injectedCallback, 'Expected active GC observer callback.');
        injectedCallback({
          getEntries: () => [
            { startTime: performance.now(), duration: 1.2, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MINOR } },
            { startTime: performance.now(), duration: 2.3, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MAJOR } },
            { startTime: performance.now(), duration: 1.4, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MINOR } },
            { startTime: performance.now(), duration: 0.8, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL } }
          ]
        });
      }
    });

    assert.equal(result.verdict, 'FAIL');
    assert.notEqual(result.verdict, 'PASS');
    assert.equal(result.errorCode, 'GC_OBSERVATION_BUFFER_OVERFLOW');
    assert.ok(result.diagnosticFailureCodes.includes('GC_OBSERVATION_BUFFER_OVERFLOW'));
    assert.equal(result.memoryTelemetry.gc.overflow, true);
    assert.equal(result.memoryTelemetry.gc.overflowReasonCode, 'GC_OBSERVATION_BUFFER_OVERFLOW');
    assert.equal(result.memoryTelemetry.gc.observedCount, 4);
    assert.equal(result.memoryTelemetry.gc.retainedCount, 2);
    assert.equal(result.memoryTelemetry.gc.droppedEvents, 2);
    assert.equal(result.memoryTelemetry.gc.disconnected, true);
    assert.equal(result.cleanup.drained, true);
    assert.equal(result.cleanup.syntheticRowsRemaining, 0);
    assert.equal(result.cleanup.runtimeTimers, 0);
    assert.equal(result.cleanup.sockets, 0);
    assert.equal(result.cleanup.recoveryManifestRemoved, true);

    assert.deepEqual(await fs.readdir(isolatedManifestDir), []);
  } finally {
    await fs.rm(isolatedManifestDir, { recursive: true, force: true });
  }
});

test('Task 2 regression: GC observer startup failure triggers exact-ownership cleanup with zero leaked workers or manifests', { timeout: 15_000 }, async () => {
  const isolatedManifestDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatzy-step17a-t2-'));

  try {
    // Case A: observer.observe() throws after observer creation and runtime startup.
    let observerDisconnects = 0;
    const observeFailResult = await runTier({
      count: 4,
      seed: 170802,
      manifestDirectory: isolatedManifestDir,
      phaseMs: { warmup: 50, steady: 50, churn: 50, cleanup: PHASE_MS.cleanup },
      runScenarios: false,
      createGcTelemetry: opts => new GcTelemetry({
        ...opts,
        createObserver: () => ({
          observe() { throw new Error('INJECTED_OBSERVE_FAILURE'); },
          disconnect() { observerDisconnects += 1; }
        })
      })
    });

    assert.equal(observeFailResult.verdict, 'FAIL');
    assert.equal(observeFailResult.errorCode, 'INJECTED_OBSERVE_FAILURE');
    assert.ok(observeFailResult.diagnosticFailureCodes.includes('GC_OBSERVER_STARTUP_FAILURE'));
    assert.equal(observerDisconnects, 1);
    assert.equal(observeFailResult.memoryTelemetry.gc.disconnected, true);
    assert.equal(observeFailResult.cleanup.drained, true);
    assert.equal(observeFailResult.cleanup.syntheticRowsRemaining, 0);
    assert.equal(observeFailResult.cleanup.runtimeTimers, 0);
    assert.equal(observeFailResult.cleanup.sockets, 0);
    assert.equal(observeFailResult.cleanup.recoveryManifestRemoved, true);

    // Case B: createGcTelemetry() itself throws before returning an instance.
    const factoryFailResult = await runTier({
      count: 4,
      seed: 170803,
      manifestDirectory: isolatedManifestDir,
      phaseMs: { warmup: 50, steady: 50, churn: 50, cleanup: PHASE_MS.cleanup },
      runScenarios: false,
      createGcTelemetry: () => { throw new Error('unexpected non-code startup exception'); }
    });

    assert.equal(factoryFailResult.verdict, 'FAIL');
    assert.equal(factoryFailResult.errorCode, 'GC_OBSERVER_STARTUP_FAILURE');
    assert.equal(factoryFailResult.memoryTelemetry.gc.startupFailed, true);
    assert.equal(factoryFailResult.memoryTelemetry.gc.disconnected, true);
    assert.equal(factoryFailResult.cleanup.drained, true);
    assert.equal(factoryFailResult.cleanup.syntheticRowsRemaining, 0);
    assert.equal(factoryFailResult.cleanup.runtimeTimers, 0);
    assert.equal(factoryFailResult.cleanup.sockets, 0);
    assert.equal(factoryFailResult.cleanup.recoveryManifestRemoved, true);

    assert.deepEqual(await fs.readdir(isolatedManifestDir), []);
  } finally {
    await fs.rm(isolatedManifestDir, { recursive: true, force: true });
  }
});

test('Task 3 regression: GC phase attribution uses event startTime against phase boundaries and falls back to UNKNOWN cleanly', () => {
  const timeline = new PhaseTimeline({ initialPhase: 'setup', startedAtMs: 1000 });
  timeline.enter('ramp', 1100);
  timeline.enter('warmup', 1200);
  timeline.enter('steady', 1500);
  timeline.enter('churn', 1800);
  timeline.enter('cleanup', 2100);

  let callback = null;
  const gc = new GcTelemetry({
    originMs: 1000,
    phaseTimeline: timeline,
    createObserver: cb => {
      callback = cb;
      return { observe() {}, disconnect() {} };
    }
  }).start();

  // Delayed delivery during cleanup for events whose startTime occurred in earlier phases.
  callback({
    getEntries: () => [
      { startTime: 1250, duration: 2.0, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MINOR } }, // warmup
      { startTime: 1650, duration: 3.5, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MAJOR } }, // steady
      { startTime: 950, duration: 1.0, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MINOR } },  // before setup -> UNKNOWN
      { startTime: Number.NaN, duration: 1.5, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MINOR } } // invalid -> UNKNOWN
    ]
  });

  timeline.close(2500);
  callback({
    getEntries: () => [
      { startTime: 2600, duration: 1.0, detail: { kind: perfConstants.NODE_PERFORMANCE_GC_MINOR } } // after closed timeline -> UNKNOWN
    ]
  });
  gc.disconnect();

  const res = gc.result();
  assert.equal(res.events[0].phase, 'warmup');
  assert.equal(res.events[1].phase, 'steady');
  assert.equal(res.events[2].phase, 'UNKNOWN');
  assert.equal(res.events[3].phase, 'UNKNOWN');
  assert.equal(res.events[4].phase, 'UNKNOWN');
  assert.deepEqual(res.countsByPhase, { warmup: 1, steady: 1, UNKNOWN: 3 });

  // Zero-duration phase tie and unconfigured GcTelemetry never guess callback-delivery phase.
  const tieTimeline = new PhaseTimeline({ initialPhase: 'warmup', startedAtMs: 3000 });
  tieTimeline.enter('steady', 3000);
  assert.equal(tieTimeline.resolve(3000), 'UNKNOWN');
  assert.equal(tieTimeline.resolve(3001), 'steady');

  let noTimelineCb = null;
  const noTimelineGc = new GcTelemetry({
    originMs: 1000,
    createObserver: cb => {
      noTimelineCb = cb;
      return { observe() {}, disconnect() {} };
    }
  }).start();
  noTimelineCb({ getEntries: () => [{ startTime: 1500, duration: 1.0, detail: { kind: 1 } }] });
  noTimelineGc.disconnect();
  assert.equal(noTimelineGc.result().events[0].phase, 'UNKNOWN');
});

test('Task 4 regression: Historical 100-client PASS evidence verifies provenance in a clean directory without duplication or bypass', async () => {
  const diagDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatzy-step17a-prereq-'));
  const historicalTier100 = path.resolve('..', 'docs', 'reviews', 'evidence', 'step1.7a-offline-v2', 'tier-100.json');
  const historicalTier50 = path.resolve('..', 'docs', 'reviews', 'evidence', 'step1.7a-offline-v2', 'tier-50.json');
  const historicalTier250 = path.resolve('..', 'docs', 'reviews', 'evidence', 'step1.7a-offline-v2', 'tier-250.json');
  const expectedTier100Sha = crypto.createHash('sha256').update(await fs.readFile(historicalTier100)).digest('hex');

  try {
    // Verified historical PASS tier-100 satisfies tier-250 prerequisite without copying tier-100 into diagDir.
    const verified = await verifyPrerequisiteEvidence({
      count: 250,
      evidenceDir: diagDir,
      previousEvidencePath: historicalTier100,
      expectedSha256: expectedTier100Sha
    });
    assert.equal(verified.required, true);
    assert.equal(verified.previousTier, 100);
    assert.equal(verified.provenance.sha256, expectedTier100Sha);
    assert.equal(verified.provenance.sha256Pinned, true);
    assert.equal(verified.provenance.externalHistoricalReference, true);
    assert.equal(verified.provenance.measurementVersion, 'step1.7a-offline-v2');
    assert.equal(verified.provenance.verdict, 'PASS');
    assert.equal(verified.provenance.cleanupDrained, true);
    assert.equal(verified.provenance.recoveryManifestRemoved, true);
    assert.equal(existsSync(path.join(diagDir, 'tier-100.json')), false);

    // Reject missing local prerequisite, wrong SHA-256, wrong tier, and non-PASS evidence.
    await assert.rejects(
      () => verifyPrerequisiteEvidence({ count: 250, evidenceDir: diagDir }),
      /ENOENT/
    );
    await assert.rejects(
      () => verifyPrerequisiteEvidence({
        count: 250,
        evidenceDir: diagDir,
        previousEvidencePath: historicalTier100,
        expectedSha256: '0'.repeat(64)
      }),
      /PREREQUISITE_SHA256_MISMATCH/
    );
    await assert.rejects(
      () => verifyPrerequisiteEvidence({
        count: 250,
        evidenceDir: diagDir,
        previousEvidencePath: historicalTier50
      }),
      /PREREQUISITE_TIER_MISMATCH/
    );
    await assert.rejects(
      () => verifyPrerequisiteEvidence({
        count: 250,
        evidenceDir: diagDir,
        previousEvidencePath: historicalTier250
      }),
      /PREREQUISITE_TIER_MISMATCH/
    );

    const uncleanedPrior = path.join(diagDir, 'tier-100-bad.json');
    await fs.writeFile(uncleanedPrior, JSON.stringify({
      tier: 100,
      verdict: 'FAIL',
      cleanup: { drained: true, recoveryManifestRemoved: true }
    }));
    await assert.rejects(
      () => verifyPrerequisiteEvidence({ count: 250, evidenceDir: diagDir, previousEvidencePath: uncleanedPrior }),
      /Previous tier has not passed/
    );

    // CLI integration: offline-load.js fails closed before executing any 250-client workload when pinned SHA mismatches.
    const isolatedTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chatzy-step17a-cli-tmp-'));
    try {
      await assert.rejects(
        () => execFileAsync(process.execPath, [
          'tests/stress/offline-load.js',
          '250',
          diagDir,
          `--previous-evidence=${historicalTier100}`,
          `--previous-sha256=${'f'.repeat(64)}`
        ], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            TEMP: isolatedTmp,
            TMP: isolatedTmp,
            TMPDIR: isolatedTmp,
            CHATZY_OFFLINE_STRESS: '1'
          }
        }),
        err => err.code !== 0 && /PREREQUISITE_SHA256_MISMATCH/.test(err.stderr)
      );
    } finally {
      await fs.rm(isolatedTmp, { recursive: true, force: true });
    }
    assert.equal(existsSync(path.join(diagDir, 'tier-250.json')), false);
  } finally {
    await fs.rm(diagDir, { recursive: true, force: true });
  }
});

test('Task D1 & D2 regressions: Normal 1-second sampling passes while simulated 40s gap marks INCOMPLETE with safe cleanup', { timeout: 15_000 }, async () => {
  // 1. Deterministic 1s continuity across warmup (30s), steady (120s), and churn (60s) with 1 normal 2s jitter tick.
  const healthySamples = [];
  let tMs = 1000;
  for (let s = 1; s <= 210; s++) {
    const phase = s <= 30 ? 'warmup' : s <= 150 ? 'steady' : 'churn';
    tMs += s === 65 ? 2005 : 1002;
    healthySamples.push({ second: s, elapsedMs: tMs, phase });
  }
  const healthyEval = evaluateSamplingContinuity({
    samples: healthySamples,
    phaseDurations: [
      { phase: 'warmup', actualMs: 30_000 },
      { phase: 'steady', actualMs: 120_000 },
      { phase: 'churn', actualMs: 60_000 }
    ],
    tailElapsedMs: tMs + 250
  });
  assert.equal(healthyEval.valid, true);
  assert.equal(healthyEval.failureCode, null);
  assert.equal(healthyEval.totalMissedSamples, 1);
  assert.ok(healthyEval.maxGapMs <= SAMPLING_CONTINUITY_LIMITS.maxSingleGapMs);

  // 2. Reproduction of frozen v3 40,147.76ms sample gap using deterministic sample array.
  const v3LikeSamples = [];
  let v3t = 29_200;
  for (let s = 28; s <= 208; s++) {
    const phase = s <= 56 ? 'warmup' : s <= 69 ? 'controlled-scenarios' : s <= 149 ? 'steady' : 'churn';
    if (s === 64) v3t += 2008.52;
    else if (s === 149) v3t += 40_147.76;
    else v3t += 1008;
    v3LikeSamples.push({ second: s, elapsedMs: v3t, phase });
  }
  const v3GapEval = evaluateSamplingContinuity({
    samples: v3LikeSamples,
    phaseDurations: [
      { phase: 'warmup', actualMs: 30_058.8 },
      { phase: 'steady', actualMs: 120_704.6 },
      { phase: 'churn', actualMs: 60_045.0 }
    ],
    tailElapsedMs: v3t + 312
  });
  assert.equal(v3GapEval.valid, false);
  assert.equal(v3GapEval.failureCode, 'SAMPLING_CONTINUITY_LOST');
  assert.ok(v3GapEval.violations.includes('SAMPLING_GAP_EXCEEDED'));
  assert.ok(v3GapEval.violations.includes('SAMPLING_MISSED_INTERVALS_EXCEEDED'));
  assert.ok(v3GapEval.maxGapMs > 40_000);
  assert.equal(v3GapEval.missedSamplesByPhase.steady, 39);

  // 3. Integrated runTier() with simulated 40s gap marks verdict INCOMPLETE (not PASS) and completes cleanup.
  const isolatedManifestDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatzy-step17a-d2-'));
  let simOffsetMs = 0;
  const monotonicNow = () => performance.now() + simOffsetMs;
  let steadyEntered = false;
  let steadySampleCount = 0;

  try {
    const result = await runTier({
      count: 4,
      seed: 170810,
      manifestDirectory: isolatedManifestDir,
      monotonicNow,
      runScenarios: false,
      phaseMs: { warmup: 50, steady: 45_000, churn: 50, cleanup: PHASE_MS.cleanup },
      readMemoryFn: () => {
        // Advance deterministic clock during steady phase cleanly without sleeping 45 real seconds.
        if (steadyEntered) {
          steadySampleCount += 1;
          simOffsetMs += steadySampleCount === 2 ? 40_148 : 1010;
        }
        return process.memoryUsage();
      },
      progress: ({ phase }) => {
        if (phase === 'steady') steadyEntered = true;
      }
    });

    assert.equal(result.verdict, 'INCOMPLETE');
    assert.notEqual(result.verdict, 'PASS');
    assert.equal(result.errorCode, 'SAMPLING_CONTINUITY_LOST');
    assert.ok(result.diagnosticFailureCodes.includes('SAMPLING_GAP_EXCEEDED'));
    assert.ok(result.memoryTelemetry.samplingContinuity.maxGapMs >= 40_000);
    assert.equal(result.memoryTelemetry.samplingContinuity.valid, false);
    assert.equal(result.cleanup.drained, true);
    assert.equal(result.cleanup.syntheticRowsRemaining, 0);
    assert.equal(result.cleanup.recoveryManifestRemoved, true);
    assert.deepEqual(await fs.readdir(isolatedManifestDir), []);
  } finally {
    await fs.rm(isolatedManifestDir, { recursive: true, force: true });
  }
});

test('Task D3 & D4 regressions: 250-to-80 attrition fails closed, while planned bounded churn/reconnects pass cleanly with zero PII', { timeout: 15_000 }, async () => {
  // 1. Deterministic 250 -> 80 socket attrition reproduces UNEXPECTED_SOCKET_ATTRITION with zero PII.
  const attritionObserver = new ConnectionLifecycleObserver({ expectedCohort: 250 });
  attritionObserver.recordTransition('warmupEntry', { atMs: 1000, connectedSockets: 250, gatewayConnections: 250 });
  attritionObserver.recordSample({ phase: 'warmup', connectedSockets: 250, gatewayConnections: 250 });
  attritionObserver.recordTransition('steadyEntry', { atMs: 32000, connectedSockets: 250, gatewayConnections: 250 });
  attritionObserver.recordSample({ phase: 'steady', connectedSockets: 250, gatewayConnections: 250 });
  for (let i = 0; i < 170; i++) {
    attritionObserver.recordDisconnect({
      atMs: 193_500 + i,
      phase: 'churn',
      planned: false,
      reason: 'ping timeout',
      cause: 'unplanned',
      connectedSocketsAfter: 250 - (i + 1)
    });
  }
  attritionObserver.recordTransition('steadyToChurn', { atMs: 193_328, connectedSockets: 250, gatewayConnections: 250 });
  attritionObserver.recordSample({ phase: 'churn', connectedSockets: 80, gatewayConnections: 80 });
  const attrResult = attritionObserver.evaluate();
  assert.equal(attrResult.valid, false);
  assert.equal(attrResult.failureCode, 'UNEXPECTED_SOCKET_ATTRITION');
  assert.ok(attrResult.violations.includes('UNEXPECTED_SOCKET_DISCONNECT'));
  assert.ok(attrResult.violations.includes('CHURN_COHORT_ATTRITION'));
  assert.equal(attrResult.unplannedDisconnects, 170);
  assert.equal(attrResult.disconnectReasons['ping timeout'], 170);

  const { privacy: _privacyBanner, ...attrPayload } = attrResult;
  const serializedAttr = JSON.stringify(attrPayload);
  assert.doesNotMatch(serializedAttr, /(?:socketId|userId|sessionId|cookie|chatzy_session|127\.0\.0\.1|@|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);

  // 2. Planned controlled scenarios + bounded churn/reconnect pass without false rejection.
  const healthyObs = new ConnectionLifecycleObserver({ expectedCohort: 250 });
  healthyObs.recordSample({ phase: 'warmup', connectedSockets: 250, gatewayConnections: 250 });
  healthyObs.recordDisconnect({ atMs: 61_000, phase: 'controlled-scenarios', planned: true, reason: 'io client disconnect', cause: 'controlled-scenario', connectedSocketsAfter: 249 });
  healthyObs.recordReconnect({ atMs: 61_150, phase: 'controlled-scenarios', ok: true, connectedSocketsAfter: 250 });
  healthyObs.recordDisconnect({ atMs: 61_200, phase: 'controlled-scenarios', planned: true, reason: 'io client disconnect', cause: 'controlled-scenario-secondary', connectedSocketsAfter: 250, secondary: true });
  healthyObs.recordSample({ phase: 'steady', connectedSockets: 250, gatewayConnections: 250 });
  healthyObs.recordTransition('steadyToChurn', { atMs: 190_000, connectedSockets: 250, gatewayConnections: 250 });
  healthyObs.recordDisconnect({ atMs: 195_000, phase: 'churn', planned: true, reason: 'io client disconnect', cause: 'churn-reconnect', connectedSocketsAfter: 249 });
  healthyObs.recordSample({ phase: 'churn', connectedSockets: 249, gatewayConnections: 249 });
  healthyObs.recordReconnect({ atMs: 195_110, phase: 'churn', ok: true, connectedSocketsAfter: 250 });
  const healthyAttrResult = healthyObs.evaluate();
  assert.equal(healthyAttrResult.valid, true);
  assert.equal(healthyAttrResult.unplannedDisconnects, 0);
  assert.equal(healthyAttrResult.plannedDisconnects, 3);
  assert.equal(healthyAttrResult.successfulReconnects, 2);
  assert.equal(healthyAttrResult.failedReconnects, 0);

  // Transition shortfall & unsuccessful reconnect fail closed cleanly.
  const shortfallCheck = evaluateConnectionAttrition({
    expectedCohort: 250,
    unplannedDisconnects: 0,
    failedReconnects: 1,
    phaseCohortStats: { steady: { samples: 10, minSockets: 250 } },
    transitions: { steadyToChurn: { connectedSockets: 80, gatewayConnections: 80 } }
  });
  assert.equal(shortfallCheck.valid, false);
  assert.ok(shortfallCheck.violations.includes('STEADY_TO_CHURN_COHORT_LOSS'));
  assert.ok(shortfallCheck.violations.includes('RECONNECT_FAILURE'));

  // 3. Integrated runTier() unplanned socket drop invalidates result while still cleaning up safely.
  const isolatedManifestDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatzy-step17a-d3-'));
  try {
    const res = await runTier({
      count: 4,
      seed: 170811,
      manifestDirectory: isolatedManifestDir,
      runScenarios: false,
      phaseMs: { warmup: 50, steady: 150, churn: 120, cleanup: PHASE_MS.cleanup },
      onBeforeChurn: async ({ h }) => {
        // Disconnect two sockets directly without planned tagging (simulating unexpected drop before churn).
        h.active.get(1).socket.disconnect();
        h.active.get(2).socket.disconnect();
        await new Promise(r => setTimeout(r, 80));
      }
    });
    assert.equal(res.verdict, 'FAIL');
    assert.notEqual(res.verdict, 'PASS');
    assert.equal(res.errorCode, 'UNEXPECTED_SOCKET_ATTRITION');
    assert.ok(res.memoryTelemetry.connectionLifecycle.unplannedDisconnects >= 2);
    assert.equal(res.cleanup.drained, true);
    assert.equal(res.cleanup.recoveryManifestRemoved, true);
    assert.deepEqual(await fs.readdir(isolatedManifestDir), []);

    // 4. Real small runtime verifies planned disconnectClient('churn-reconnect') + reconnect({ reconnect: true }) passes cleanly.
    const h = await createStressRuntime({ count: 4, seed: 170812, manifestDirectory: isolatedManifestDir });
    try {
      await h.runtime.start({ listen: true });
      h.setPhase('churn');
      const c1 = await h.connect(h.actors[1]);
      h.disconnectClient(c1, 'churn-reconnect');
      await new Promise(r => setTimeout(r, 110));
      await h.connect(h.actors[1], { reconnect: true });
      const obs = h.connectionObserver.evaluate();
      assert.equal(obs.plannedDisconnects, 1);
      assert.equal(obs.unplannedDisconnects, 0);
      assert.equal(obs.plannedCauses['churn-reconnect'], 1);
      assert.equal(obs.successfulReconnects, 1);
      assert.equal(obs.failedReconnects, 0);
      assert.equal(obs.disconnectReasons['io client disconnect'], 1);
      assert.equal(obs.valid, true);
    } finally {
      const receipt = await h.cleanup();
      assert.equal(receipt.drained, true);
      assert.equal(receipt.recoveryManifestRemoved, true);
    }
  } finally {
    await fs.rm(isolatedManifestDir, { recursive: true, force: true });
  }
});

test('Task D5, D6 & D7 regressions: Unresolved cleanup preserves manifest while RSS/other abort thresholds remain unchanged', { timeout: 15_000 }, async () => {
  // 1. Unresolved ownership failure inside runTier cleanup retains recovery manifest and sets INCOMPLETE CLEANUP_UNRESOLVED.
  const isolatedManifestDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatzy-step17a-d6-'));
  try {
    const unresolvedRes = await runTier({
      count: 4,
      seed: 170813,
      manifestDirectory: isolatedManifestDir,
      runScenarios: false,
      phaseMs: { warmup: 50, steady: 50, churn: 50, cleanup: PHASE_MS.cleanup },
      onBeforeChurn: ({ h }) => {
        // Inject orphan foreign report record so cleanup ownership verification rejects cleanly.
        h.db.data.reports.set('foreign-orphan-report', {
          id: 'foreign-orphan-report',
          match_id: 'nonexistent-match',
          reporter_id: 'nonexistent-user',
          subject_id: 'nonexistent-user'
        });
      }
    });
    assert.equal(unresolvedRes.verdict, 'INCOMPLETE');
    assert.equal(unresolvedRes.errorCode, 'CLEANUP_UNRESOLVED');
    assert.equal(unresolvedRes.cleanup.drained, false);
    assert.equal(unresolvedRes.cleanup.recoveryManifestRetained, true);
    assert.equal(unresolvedRes.memoryTelemetry.gc.disconnected, true);
    const remainingManifests = (await fs.readdir(isolatedManifestDir)).filter(n => n.startsWith('chatzy-step17a-fixtures-'));
    assert.equal(remainingManifests.length, 1);
  } finally {
    await fs.rm(isolatedManifestDir, { recursive: true, force: true });
  }

  // 2. Integrated RSS_GROWTH abort threshold remains unchanged (strictly > 128 MiB).
  const abortManifestDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chatzy-step17a-d7-'));
  let simOffsetMs = 0;
  const monotonicNow = () => performance.now() + simOffsetMs;
  let steadyActive = false;
  let baselineBytes = null;
  let steadyTicks = 0;

  try {
    const abortRes = await runTier({
      count: 4,
      seed: 170814,
      manifestDirectory: abortManifestDir,
      monotonicNow,
      runScenarios: false,
      phaseMs: { warmup: 50, steady: 5_000, churn: 50, cleanup: PHASE_MS.cleanup },
      progress: ({ phase }) => {
        if (phase === 'steady') steadyActive = true;
      },
      readMemoryFn: () => {
        const real = process.memoryUsage();
        if (!steadyActive) {
          baselineBytes = real.rss;
          return real;
        }
        steadyTicks += 1;
        simOffsetMs += 1050;
        const limitOffset = steadyTicks === 1 ? 128 * 1024 * 1024 : 128 * 1024 * 1024 + 1;
        return { ...real, rss: baselineBytes + limitOffset };
      }
    });

    assert.equal(abortRes.verdict, 'FAIL');
    assert.equal(abortRes.errorCode, 'RSS_GROWTH');
    assert.ok(abortRes.diagnosticFailureCodes.includes('RSS_GROWTH'));
    assert.equal(abortRes.cleanup.drained, true);
    assert.equal(abortRes.cleanup.recoveryManifestRemoved, true);
    assert.deepEqual(await fs.readdir(abortManifestDir), []);
  } finally {
    await fs.rm(abortManifestDir, { recursive: true, force: true });
  }
});
