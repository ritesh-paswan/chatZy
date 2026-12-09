import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { constants as perfConstants, performance, PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';
import { ACK_DEFINITIONS, CLIENT_EVENTS } from '../../../frontend/src/matchmaking/protocol.js';

const phases = new Set(['setup', 'ramp', 'warmup', 'controlled-scenarios', 'steady', 'churn', 'cleanup']);
const availability = value => ['READY', 'RECOVERING', 'DRAINING'].includes(value) ? value : 'UNKNOWN';
const code = value => Object.hasOwn(ACK_DEFINITIONS, value ?? '') ? value : 'UNKNOWN';

export const TELEMETRY_BOUNDS = Object.freeze({
  gcEventsMax: 2048,
  v8HeapSpacesMax: 24,
  unknownReasonCacheMax: 64,
  pendingCorrelationMax: 16,
  responseDiagnosticsMax: 256,
  injectedFaultsMax: 8,
  continuityGapsMax: 64,
  disconnectEventsMax: 256,
  reconnectEventsMax: 256
});

export const SAMPLING_CONTINUITY_LIMITS = Object.freeze({
  expectedIntervalMs: 1000,
  missedIntervalThresholdMs: 1500,
  maxSingleGapMs: 5000,
  maxMissedSamplesTotal: 10,
  minPhaseCoverageRatio: 0.75,
  minPhaseDurationForCoverageMs: 5000
});

export const CONNECTION_ATTRITION_LIMITS = Object.freeze({
  maxUnplannedDisconnects: 0,
  maxFailedReconnects: 0,
  maxChurnConcurrentPlannedDisconnects: 2
});

export const UNKNOWN_REASON_CODES = Object.freeze({
  METRIC_UNAVAILABLE: 'METRIC_UNAVAILABLE',
  FIELD_NOT_NONNEGATIVE_INT: 'FIELD_NOT_NONNEGATIVE_INT',
  SAFETY_UNKNOWN_DURABLE_UNAVAILABLE: 'SAFETY_UNKNOWN_DURABLE_UNAVAILABLE',
  ENGINE_UNKNOWN_DURABLE_UNAVAILABLE: 'ENGINE_UNKNOWN_DURABLE_UNAVAILABLE',
  TOTAL_UNKNOWN_DURABLE_UNAVAILABLE: 'TOTAL_UNKNOWN_DURABLE_UNAVAILABLE',
  ENGINE_PENDING_RECONCILIATION_UNAVAILABLE: 'ENGINE_PENDING_RECONCILIATION_UNAVAILABLE',
  TOTAL_PENDING_RECONCILIATION_UNAVAILABLE: 'TOTAL_PENDING_RECONCILIATION_UNAVAILABLE',
  ENGINE_RECOVERY_RETRIES_UNAVAILABLE: 'ENGINE_RECOVERY_RETRIES_UNAVAILABLE',
  ACTIVE_RETRY_EXECUTIONS_UNAVAILABLE: 'ACTIVE_RETRY_EXECUTIONS_UNAVAILABLE',
  UNKNOWN_ONLY_OBLIGATIONS_UNAVAILABLE: 'UNKNOWN_ONLY_OBLIGATIONS_UNAVAILABLE',
  INCOMPLETE_RETRY_ENUMERATION: 'INCOMPLETE_RETRY_ENUMERATION',
  MEMORY_COMPONENT_UNAVAILABLE: 'MEMORY_COMPONENT_UNAVAILABLE',
  V8_HEAP_METRIC_UNAVAILABLE: 'V8_HEAP_METRIC_UNAVAILABLE',
  V8_HEAP_SPACES_TRUNCATED: 'V8_HEAP_SPACES_TRUNCATED',
  HARNESS_COUNTER_UNAVAILABLE: 'HARNESS_COUNTER_UNAVAILABLE',
  UNTRACKED_PROCESS_TIMERS_UNOBSERVABLE: 'UNTRACKED_PROCESS_TIMERS_UNOBSERVABLE',
  NATIVE_OS_PAGE_ATTRIBUTION_UNAVAILABLE: 'NATIVE_OS_PAGE_ATTRIBUTION_UNAVAILABLE',
  HEAP_RETAINER_GRAPH_UNAVAILABLE: 'HEAP_RETAINER_GRAPH_UNAVAILABLE',
  SOCKET_TRANSPORT_BUFFERS_UNAVAILABLE: 'SOCKET_TRANSPORT_BUFFERS_UNAVAILABLE',
  NO_ACTIVE_WORKLOAD_SAMPLE: 'NO_ACTIVE_WORKLOAD_SAMPLE',
  CLEANUP_FAILURE_SKIPPED_BOUNDARY: 'CLEANUP_FAILURE_SKIPPED_BOUNDARY',
  RESULT_NOT_SERIALIZED_YET: 'RESULT_NOT_SERIALIZED_YET'
});

const missing = new Map();
export function unknown(reason, reasonCode = UNKNOWN_REASON_CODES.METRIC_UNAVAILABLE) {
  const cacheKey = `${reasonCode}:${reason}`;
  if (!missing.has(cacheKey)) {
    if (missing.size >= TELEMETRY_BOUNDS.unknownReasonCacheMax) throw new Error('OBSERVATION_REASON_BOUND');
    missing.set(cacheKey, Object.freeze({ value: 'UNKNOWN', reasonCode, reason }));
  }
  return missing.get(cacheKey);
}

const nonNegativeInt = (value, reasonCode, reason) =>
  Number.isSafeInteger(value) && value >= 0 ? value : unknown(reason, reasonCode);

const count = (object, key, source) =>
  Number.isSafeInteger(object?.[key]) && object[key] >= 0
    ? object[key]
    : unknown(`${source}.${key} is not exposed as a nonnegative integer.`, UNKNOWN_REASON_CODES.FIELD_NOT_NONNEGATIVE_INT);

/** Direct public observations. Similar-looking counters are never substituted. */
export function readRecoveryGauges(runtime) {
  const engine = runtime.engine.gauges(), coordinator = runtime.coordinator.gauges();
  const session = runtime.fences.gauges(), recovery = runtime.fences.recoveryGauges();
  const retryRecords = (records, total, source) => {
    if (!Number.isSafeInteger(total) || records.length !== total || records.some(r => !Number.isSafeInteger(r.attempts) || r.attempts < 0)) {
      return unknown(`${source} enumeration is incomplete or does not expose attempts.`, UNKNOWN_REASON_CODES.INCOMPLETE_RETRY_ENUMERATION);
    }
    return records.filter(r => r.attempts > 0).length;
  };
  return {
    sessionUnknownDurable: count(session, 'unknown', 'SessionFences.gauges'),
    safetyUnknownDurable: unknown('SafetyCoordinator.gauges/unresolved do not expose per-record COMMITTED versus UNKNOWN outcome; pendingOps is not an unknown-outcome count.', UNKNOWN_REASON_CODES.SAFETY_UNKNOWN_DURABLE_UNAVAILABLE),
    engineUnknownDurable: unknown('MatchingEngine.gauges does not expose job phase or durable outcome; jobs/held/recoveries are not unknown-outcome counts.', UNKNOWN_REASON_CODES.ENGINE_UNKNOWN_DURABLE_UNAVAILABLE),
    totalUnknownDurable: unknown('Safety and engine exact unknown-outcome counts are unavailable; no sum or estimate is substituted.', UNKNOWN_REASON_CODES.TOTAL_UNKNOWN_DURABLE_UNAVAILABLE),
    coordinatorPendingReconciliation: count(coordinator, 'pendingOps', 'SafetyCoordinator.gauges'),
    sessionPendingReconciliation: count(session, 'unknown', 'SessionFences.gauges'),
    enginePendingReconciliation: unknown('MatchingEngine.gauges.jobs also includes normal active/marker work; no reconciliation-only gauge exists.', UNKNOWN_REASON_CODES.ENGINE_PENDING_RECONCILIATION_UNAVAILABLE),
    totalPendingReconciliation: unknown('No exact engine reconciliation-only gauge or cross-component operation deduplication is exposed.', UNKNOWN_REASON_CODES.TOTAL_PENDING_RECONCILIATION_UNAVAILABLE),
    coordinatorPendingRetriedRecords: retryRecords(runtime.coordinator.unresolved({ limit: 1000 }), coordinator.pendingOps, 'SafetyCoordinator.unresolved'),
    sessionPendingRetriedRecords: retryRecords(runtime.fences.unresolved({ limit: 1000 }), session.unknown, 'SessionFences.unresolved'),
    coordinatorReconciliationAttempts: count(coordinator, 'attempts', 'SafetyCoordinator.gauges'),
    sessionReconciliationAttempts: count(recovery, 'attempts', 'SessionFences.recoveryGauges'),
    coordinatorRecoveryWorker: count(coordinator, 'workerActive', 'SafetyCoordinator.gauges'),
    sessionActiveRecoveries: count(recovery, 'activeRecoveries', 'SessionFences.recoveryGauges'),
    engineRecoveryRetries: unknown('MatchingEngine.gauges exposes neither per-job failures/due/phase nor a retry-attempt count; metrics.recoveries counts completions, not retries.', UNKNOWN_REASON_CODES.ENGINE_RECOVERY_RETRIES_UNAVAILABLE),
    activeRetryExecutions: unknown('Public unresolved projections do not identify running retry attempts; activeRecoveries/workerActive include first reconciliation attempts.', UNKNOWN_REASON_CODES.ACTIVE_RETRY_EXECUTIONS_UNAVAILABLE),
    heldAllocationObligations: count(engine, 'held', 'MatchingEngine.gauges'),
    allocatedCapacity: count(engine, 'allocated', 'MatchingEngine.gauges'),
    unknownOnlyAllocationObligations: unknown('Held capacity includes ordinary reservations; the public engine gauge does not distinguish unknown-only holders.', UNKNOWN_REASON_CODES.UNKNOWN_ONLY_OBLIGATIONS_UNAVAILABLE)
  };
}

export class RecoveryObservations {
  current = {}; peak = {}; observations = 0;
  capture(runtime) {
    this.current = readRecoveryGauges(runtime); this.observations++;
    for (const [key, value] of Object.entries(this.current)) {
      if (this.peak[key]?.value === 'UNKNOWN') continue;
      this.peak[key] = typeof value === 'number' ? Math.max(this.peak[key] ?? 0, value) : value;
    }
    return this.current;
  }
  result() { return { current: this.current, peak: this.peak, observations: this.observations,
    peakDefinition: 'Maximum directly observed value at command, SQL, state, reconciliation and periodic boundaries; not a claim about unobserved private transitions.',
    retryDefinition: 'PendingRetriedRecords counts complete public unresolved records with attempts > 0; cumulative Attempts and active recovery workers are separate direct gauges.' }; }
}

export class ResponseObservations {
  #context = new AsyncLocalStorage(); #pending = new Map(); #at;
  #faultActive = false; #faultAt = null;
  responses = []; injectedFaults = []; overflow = false;
  constructor({ now = () => performance.now(), maximum = 256 } = {}) {
    if (typeof now !== 'function' || !Number.isInteger(maximum) || maximum < 1 || maximum > 256) throw new Error('Invalid observation bound.');
    this.now = now; this.#at = now(); this.maximum = maximum;
  }
  begin(requestId, event, phase, clientAvailability) {
    if (!CLIENT_EVENTS.includes(event) || !phases.has(phase)) throw new Error('Invalid observation alias.');
    if (this.#pending.size >= 16) throw new Error('OBSERVATION_PENDING_BOUND');
    const entry = { event, phase, clientAvailability: availability(clientAvailability), join: null, authorizationCode: null, eligibilityFailure: null };
    this.#pending.set(requestId, entry); return entry;
  }
  end(requestId) { this.#pending.delete(requestId); }
  get pending() { return this.#pending.size; }
  run(requestId, callback) { return this.#context.run(this.#pending.get(requestId) ?? null, callback); }
  context() { return this.#context.getStore(); }
  injectedCandidateFailure() {
    this.#faultActive = true; this.#faultAt = this.now() - this.#at;
    if (this.injectedFaults.length >= 8) throw new Error('OBSERVATION_FAULT_BOUND');
    this.injectedFaults.push({ fault: 'candidate-read-failure', observedAtMs: this.#faultAt });
  }
  stateAvailability(value) { if (value === 'READY') this.#faultActive = false; }
  joinStarted() { const entry = this.context(); if (!entry) return;
    entry.join = { inSynchronousCall: true, accountAvailability: null, eligibilityEntered: false, enqueueEntered: false,
      failureCode: null, knownInjectedFaultAtEntry: this.#faultActive, injectedFaultAtMs: this.#faultAt }; }
  accountRead(account) { const frame = this.context()?.join;
    if (frame?.inSynchronousCall && frame.accountAvailability === null) frame.accountAvailability = availability(account?.availability); }
  joinReturned() { const frame = this.context()?.join; if (frame) frame.inSynchronousCall = false; }
  joinFailed(error) { const frame = this.context()?.join; if (frame) frame.failureCode = code(error?.code); }
  eligibilityEntered() { const frame = this.context()?.join; if (frame) frame.eligibilityEntered = true; }
  eligibilityFailed(error) { const entry = this.context(); if (entry) entry.eligibilityFailure = code(error?.code); }
  enqueueEntered() { const frame = this.context()?.join; if (frame) frame.enqueueEntered = true; }
  authorized(result) { const entry = this.context(); if (entry) entry.authorizationCode = result?.session ? 'AUTHORIZED' : code(result?.code); }
  response(entry, acknowledgement, outcome, controlled, observedPhase = entry.phase) {
    if (!CLIENT_EVENTS.includes(entry.event) || !phases.has(entry.phase)) throw new Error('Invalid observation alias.');
    if (!phases.has(observedPhase)) throw new Error('Invalid observation phase.');
    if (!['success', 'policy', 'expected-fault', 'unexpected'].includes(outcome)) throw new Error('Invalid outcome alias.');
    if (acknowledgement.ok && outcome !== 'unexpected') return;
    if (this.responses.length >= this.maximum) { this.overflow = true; throw new Error('OBSERVATION_RESPONSE_BOUND'); }
    const join = entry.join;
    let cause = 'UNKNOWN', knownInjectedFault = false, source = 'No matching public failure observation; not inferred from wall time.';
    if (join?.failureCode === 'SERVICE_UNAVAILABLE' && ['RECOVERING', 'DRAINING'].includes(join.accountAvailability)
      && !join.eligibilityEntered && !join.enqueueEntered) {
      cause = 'ENGINE_JOIN_ACCOUNT_NOT_READY';
      knownInjectedFault = join.knownInjectedFaultAtEntry;
      source = 'MatchingEngine.join rejected its observed account-availability guard before currentEligibility/enqueue.';
    } else if (entry.eligibilityFailure) {
      cause = 'CURRENT_ELIGIBILITY_REJECTED'; source = 'Repository.currentEligibility rejected with the recorded safe code.';
    } else if (entry.authorizationCode && entry.authorizationCode !== 'AUTHORIZED') {
      cause = 'SESSION_AUTHORIZATION_DENIED'; source = 'SessionRuntime.authorize returned a safe denial code.';
    } else if (controlled) {
      cause = 'CONTROLLED_CONCURRENCY_RESPONSE'; source = 'Explicitly permitted error in the original concurrent Block/Leave probe; durability is not inferred.';
    } else if (outcome === 'policy') {
      cause = 'DOCUMENTED_POLICY_REJECTION'; source = 'Original harness policy-code allowlist; not a database fault claim.';
    }
    // Construct the export afresh: internal keys, raw payloads and identities
    // cannot enter this bounded allowlisted observation.
    const observation = { event: entry.event, code: code(acknowledgement.code), phase: entry.phase, observationPhase: observedPhase,
      classification: controlled ? 'controlled' : 'uncontrolled', originalOutcome: outcome,
      observedAtMs: this.now() - this.#at, knownInjectedFault, injectedFault: knownInjectedFault ? 'candidate-read-failure' : null,
      cause, source, clientAvailabilityAtDispatch: entry.clientAvailability,
      engineAccountAvailability: join?.accountAvailability ?? 'UNKNOWN',
      authorizationCode: entry.authorizationCode ?? 'UNKNOWN', eligibilityFailureCode: entry.eligibilityFailure ?? null };
    this.responses.push(observation); return observation;
  }
  result() { return { responses: this.responses, injectedFaults: this.injectedFaults, overflow: this.overflow,
    unexpectedResponseCauses: this.responses.filter(r => r.originalOutcome === 'unexpected'),
    privacy: 'Only fixed events/codes/phases/causes, numeric monotonic times and booleans; private correlation keys are never exported.',
    classification: 'Original outcome/error-rate classification is unchanged even when an injected cause is identified.' }; }
  timeout(entry, phase) {
    const observation = this.response(entry, { ok: false, code: null }, 'unexpected', false, phase);
    observation.cause = 'NO_ACK_OBSERVED'; observation.source = 'No acknowledgement received within the unchanged client wait; no server/database outcome inferred.';
    return observation;
  }
}

const GC_KIND_NAMES = Object.freeze({
  [perfConstants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [perfConstants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [perfConstants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb'
});

/**
 * Capture all required component memory metrics in bytes from ONE process.memoryUsage() read.
 * Missing or invalid values stay UNKNOWN with fixed reason codes rather than substituting 0.
 */
export function readMemoryComponents(memory = process.memoryUsage()) {
  const byte = key => {
    const val = memory?.[key];
    return Number.isSafeInteger(val) && val >= 0
      ? val
      : unknown('process.memoryUsage() component is not exposed as a nonnegative integer byte count.', UNKNOWN_REASON_CODES.MEMORY_COMPONENT_UNAVAILABLE);
  };
  return {
    rss: byte('rss'),
    heapUsed: byte('heapUsed'),
    heapTotal: byte('heapTotal'),
    external: byte('external'),
    arrayBuffers: byte('arrayBuffers')
  };
}

/**
 * Capture bounded V8 heap capacity/allocation metrics and space breakdowns without heap snapshots.
 */
export function readV8HeapTelemetry({
  getHeapStatistics = () => v8.getHeapStatistics(),
  getHeapSpaceStatistics = () => v8.getHeapSpaceStatistics(),
  maxSpaces = TELEMETRY_BOUNDS.v8HeapSpacesMax
} = {}) {
  if (!Number.isInteger(maxSpaces) || maxSpaces < 1 || maxSpaces > TELEMETRY_BOUNDS.v8HeapSpacesMax) {
    throw new Error('Invalid V8 heap-space bound.');
  }
  let stat = null;
  let spacesRaw = null;
  try { stat = getHeapStatistics(); } catch { stat = null; }
  try { spacesRaw = getHeapSpaceStatistics(); } catch { spacesRaw = null; }

  const v8Int = key => nonNegativeInt(
    stat?.[key],
    UNKNOWN_REASON_CODES.V8_HEAP_METRIC_UNAVAILABLE,
    'v8.getHeapStatistics() metric is not exposed as a nonnegative integer.'
  );

  const heap = {
    totalHeapSize: v8Int('total_heap_size'),
    totalHeapSizeExecutable: v8Int('total_heap_size_executable'),
    totalPhysicalSize: v8Int('total_physical_size'),
    totalAvailableSize: v8Int('total_available_size'),
    usedHeapSize: v8Int('used_heap_size'),
    heapSizeLimit: v8Int('heap_size_limit'),
    mallocedMemory: v8Int('malloced_memory'),
    peakMallocedMemory: v8Int('peak_malloced_memory'),
    totalAllocatedBytes: v8Int('total_allocated_bytes'),
    externalMemory: v8Int('external_memory'),
    nativeContexts: v8Int('number_of_native_contexts'),
    detachedContexts: v8Int('number_of_detached_contexts')
  };

  let spacesOverflow = false;
  let spacesOverflowReasonCode = null;
  let heapSpaces;

  if (!Array.isArray(spacesRaw)) {
    heapSpaces = unknown('v8.getHeapSpaceStatistics() did not return an array.', UNKNOWN_REASON_CODES.V8_HEAP_METRIC_UNAVAILABLE);
  } else {
    if (spacesRaw.length > maxSpaces) {
      spacesOverflow = true;
      spacesOverflowReasonCode = UNKNOWN_REASON_CODES.V8_HEAP_SPACES_TRUNCATED;
    }
    heapSpaces = spacesRaw.slice(0, maxSpaces).map(space => ({
      name: typeof space?.space_name === 'string' && space.space_name ? space.space_name : 'UNKNOWN',
      size: nonNegativeInt(space?.space_size, UNKNOWN_REASON_CODES.V8_HEAP_METRIC_UNAVAILABLE, 'Heap space size unavailable.'),
      used: nonNegativeInt(space?.space_used_size, UNKNOWN_REASON_CODES.V8_HEAP_METRIC_UNAVAILABLE, 'Heap space used size unavailable.'),
      available: nonNegativeInt(space?.space_available_size, UNKNOWN_REASON_CODES.V8_HEAP_METRIC_UNAVAILABLE, 'Heap space available size unavailable.'),
      physical: nonNegativeInt(space?.physical_space_size, UNKNOWN_REASON_CODES.V8_HEAP_METRIC_UNAVAILABLE, 'Heap space physical size unavailable.')
    }));
  }

  return {
    ...heap,
    spacesOverflow,
    spacesOverflowReasonCode,
    heapSpaces
  };
}

/**
 * Tracks monotonic workload phase spans so asynchronous GC events are attributed
 * by their event-time startTime rather than callback-delivery timing.
 */
export class PhaseTimeline {
  #spans = [];
  #now;
  #ambiguous = false;

  constructor({ now = () => performance.now(), initialPhase = 'setup', startedAtMs = null } = {}) {
    if (typeof now !== 'function') throw new Error('Invalid timeline clock.');
    this.#now = now;
    if (initialPhase !== null && initialPhase !== undefined) {
      this.enter(initialPhase, startedAtMs ?? now());
    }
  }

  enter(nextPhase, atMs = this.#now()) {
    if (!phases.has(nextPhase)) {
      throw new Error('INVALID_WORKLOAD_PHASE');
    }
    if (!Number.isFinite(atMs)) {
      this.#ambiguous = true;
      return;
    }
    const prev = this.#spans.at(-1);
    if (prev) {
      if (atMs < prev.startMs || (prev.endMs !== null && atMs < prev.endMs)) {
        this.#ambiguous = true;
      }
      if (prev.endMs === null) {
        prev.endMs = atMs;
      }
    }
    this.#spans.push({ phase: nextPhase, startMs: atMs, endMs: null });
  }

  close(atMs = this.#now()) {
    const prev = this.#spans.at(-1);
    if (!prev || prev.endMs !== null) return;
    if (!Number.isFinite(atMs) || atMs < prev.startMs) {
      this.#ambiguous = true;
      return;
    }
    prev.endMs = atMs;
  }

  resolve(startTimeMs) {
    if (this.#ambiguous || !Number.isFinite(startTimeMs) || this.#spans.length === 0) {
      return 'UNKNOWN';
    }
    const matches = [];
    for (const span of this.#spans) {
      if (span.endMs === null) {
        if (startTimeMs >= span.startMs) matches.push(span.phase);
      } else if (span.endMs === span.startMs) {
        if (startTimeMs === span.startMs) return 'UNKNOWN';
      } else if (startTimeMs >= span.startMs && startTimeMs < span.endMs) {
        matches.push(span.phase);
      }
    }
    if (matches.length !== 1) return 'UNKNOWN';
    return phases.has(matches[0]) ? matches[0] : 'UNKNOWN';
  }

  spans() {
    return this.#spans.map(s => ({ ...s }));
  }
}

/**
 * Passive, bounded GC event observer backed by Node PerformanceObserver.
 * Never forces GC, never sets GC flags, and disconnects cleanly on success or failure.
 */
export class GcTelemetry {
  #originMs;
  #resolvePhase;
  #createObserver;
  #observer = null;

  constructor({
    maxEvents = TELEMETRY_BOUNDS.gcEventsMax,
    originMs = performance.now(),
    phaseTimeline = null,
    resolvePhase = null,
    createObserver = callback => new PerformanceObserver(callback)
  } = {}) {
    if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > TELEMETRY_BOUNDS.gcEventsMax) {
      throw new Error('Invalid GC observation buffer bound.');
    }
    if (!Number.isFinite(originMs) || typeof createObserver !== 'function') {
      throw new Error('Invalid GC telemetry configuration.');
    }
    if (resolvePhase !== null && typeof resolvePhase !== 'function') {
      throw new Error('Invalid GC phase resolver.');
    }
    if (phaseTimeline !== null && typeof phaseTimeline?.resolve !== 'function') {
      throw new Error('Invalid GC phase timeline.');
    }
    this.maxEvents = maxEvents;
    this.#originMs = originMs;
    this.#resolvePhase = resolvePhase
      ? startTimeMs => resolvePhase(startTimeMs)
      : phaseTimeline
        ? startTimeMs => phaseTimeline.resolve(startTimeMs)
        : () => 'UNKNOWN';
    this.#createObserver = createObserver;
    this.active = false;
    this.disconnected = false;
    this.disconnectCount = 0;
    this.observedCount = 0;
    this.droppedEvents = 0;
    this.overflow = false;
    this.overflowReasonCode = null;
    this.totalDurationMs = 0;
    this.countsByKind = {};
    this.durationMsByKind = {};
    this.countsByPhase = {};
    this.durationMsByPhase = {};
    this.events = [];
  }

  start() {
    if (this.active || this.disconnected) return this;
    try {
      this.#observer = this.#createObserver(list => {
        for (const entry of list.getEntries()) {
          this.recordEntry(entry);
        }
      });
      this.#observer.observe({ entryTypes: ['gc'] });
      this.active = true;
      return this;
    } catch (error) {
      try {
        this.disconnect();
      } catch {}
      throw error;
    }
  }

  recordEntry(entry) {
    const rawKind = entry?.detail?.kind ?? entry?.kind;
    const kindCode = Number.isSafeInteger(rawKind) ? rawKind : null;
    const kind = kindCode !== null && Object.hasOwn(GC_KIND_NAMES, kindCode) ? GC_KIND_NAMES[kindCode] : 'unknown';
    const hasMonotonicStart = Number.isFinite(entry?.startTime);
    const resolvedPhase = hasMonotonicStart ? this.#resolvePhase(entry.startTime) : 'UNKNOWN';
    const phase = phases.has(resolvedPhase) ? resolvedPhase : 'UNKNOWN';
    const durationMs = Number.isFinite(entry?.duration) && entry.duration >= 0 ? entry.duration : 0;
    const startTimeMs = hasMonotonicStart
      ? Math.max(0, entry.startTime - this.#originMs)
      : unknown('GC entry startTime is unavailable as a monotonic number.', UNKNOWN_REASON_CODES.METRIC_UNAVAILABLE);

    this.observedCount += 1;
    this.totalDurationMs += durationMs;
    this.countsByKind[kind] = (this.countsByKind[kind] ?? 0) + 1;
    this.durationMsByKind[kind] = (this.durationMsByKind[kind] ?? 0) + durationMs;
    this.countsByPhase[phase] = (this.countsByPhase[phase] ?? 0) + 1;
    this.durationMsByPhase[phase] = (this.durationMsByPhase[phase] ?? 0) + durationMs;

    if (this.events.length >= this.maxEvents) {
      this.overflow = true;
      this.overflowReasonCode = 'GC_OBSERVATION_BUFFER_OVERFLOW';
      this.droppedEvents += 1;
      return false;
    }

    this.events.push({
      startTimeMs,
      durationMs,
      kind,
      kindCode,
      phase
    });
    return true;
  }

  disconnect() {
    const obs = this.#observer;
    this.#observer = null;
    const shouldCount = !this.disconnected || obs !== null;
    try {
      if (obs && typeof obs.disconnect === 'function') {
        obs.disconnect();
      }
    } finally {
      this.active = false;
      this.disconnected = true;
      if (shouldCount) {
        this.disconnectCount += 1;
      }
    }
  }

  result() {
    return {
      passiveOnly: true,
      forcedGC: false,
      active: this.active,
      disconnected: this.disconnected,
      disconnectCount: this.disconnectCount,
      maxEvents: this.maxEvents,
      observedCount: this.observedCount,
      retainedCount: this.events.length,
      droppedEvents: this.droppedEvents,
      overflow: this.overflow,
      overflowReasonCode: this.overflowReasonCode,
      totalDurationMs: this.totalDurationMs,
      countsByKind: { ...this.countsByKind },
      durationMsByKind: { ...this.durationMsByKind },
      countsByPhase: { ...this.countsByPhase },
      durationMsByPhase: { ...this.durationMsByPhase },
      events: this.events
    };
  }
}

const safeCall = fn => {
  try { return typeof fn === 'function' ? fn() : null; }
  catch { return null; }
};

function sumConnectionCounter(connections, extract, reason) {
  if (!connections || typeof connections[Symbol.iterator] !== 'function') {
    return unknown(reason, UNKNOWN_REASON_CODES.HARNESS_COUNTER_UNAVAILABLE);
  }
  let total = 0;
  for (const item of connections) {
    const val = extract(item);
    if (!Number.isSafeInteger(val) || val < 0) {
      return unknown(reason, UNKNOWN_REASON_CODES.HARNESS_COUNTER_UNAVAILABLE);
    }
    total += val;
  }
  return total;
}

/**
 * Capture directly observable numeric retention counts for harness/runtime structures,
 * preserving explicit UNKNOWN objects with reason codes when metrics cannot be observed.
 */
export function readHarnessRetention({
  connections = null,
  active = null,
  intents = null,
  searches = null,
  reservations = null,
  stats = null,
  db = null,
  runtime = null,
  ownedTimers = null,
  inFlight = null,
  samples = null,
  activation = null,
  queue = null,
  responseObservations = null,
  recoveryObservations = null,
  reservedIdentityPoolTotal = undefined,
  reservedIdentitiesConsumed = undefined
} = {}) {
  const c = value => nonNegativeInt(
    value,
    UNKNOWN_REASON_CODES.HARNESS_COUNTER_UNAVAILABLE,
    'Harness or runtime counter is unavailable as a nonnegative integer.'
  );

  const engineGauges = safeCall(() => runtime?.engine?.gauges?.());
  const gatewayGauges = safeCall(() => runtime?.gateway?.gauges?.());
  const coordinatorGauges = safeCall(() => runtime?.coordinator?.gauges?.());
  const fenceGauges = safeCall(() => runtime?.fences?.gauges?.());
  const roomGauges = safeCall(() => runtime?.rooms?.gauges?.());

  const queueOutcomeSamples = queue && typeof queue === 'object'
    ? (() => {
        const vals = ['matched', 'cancelled', 'timeout', 'disconnected', 'censored'].map(k => queue[k]?.length);
        return vals.every(v => Number.isSafeInteger(v) && v >= 0)
          ? vals.reduce((acc, v) => acc + v, 0)
          : unknown('queue outcome arrays are incomplete or unobservable.', UNKNOWN_REASON_CODES.HARNESS_COUNTER_UNAVAILABLE);
      })()
    : unknown('queue outcome collection is unavailable.', UNKNOWN_REASON_CODES.HARNESS_COUNTER_UNAVAILABLE);

  return {
    clientsAndSockets: {
      activeClientWrappers: c(active?.size, 'active.size'),
      historicalClientWrappers: c(connections?.size, 'connections.size'),
      serverSockets: c(runtime?.io?.engine?.clientsCount, 'runtime.io.engine.clientsCount'),
      gatewayConnections: c(gatewayGauges?.connections, 'SocketGateway.gauges.connections'),
      totalClientConnects: c(stats?.connections, 'stats.connections'),
      clientDisconnects: c(stats?.disconnects, 'stats.disconnects'),
      clientReconnects: c(stats?.reconnects, 'stats.reconnects')
    },
    requestHistory: {
      clientRequestHistoryEntries: sumConnectionCounter(
        connections,
        entry => entry?.requests?.size,
        'Client wrapper request-history set size is unavailable.'
      ),
      gatewayLedgerEntries: c(gatewayGauges?.ledger?.entries, 'RequestLedger.gauges.entries'),
      gatewayLedgerAccounts: c(gatewayGauges?.ledger?.accounts, 'RequestLedger.gauges.accounts'),
      gatewayRateTrackedAccounts: c(gatewayGauges?.rates?.accounts, 'GatewayRates.gauges.accounts'),
      gatewayRateTrackedConnections: c(gatewayGauges?.rates?.connections, 'GatewayRates.gauges.connections')
    },
    searchAndReservation: {
      searchObservations: c(searches?.size, 'searches.size'),
      reservationObservations: c(reservations?.size, 'reservations.size'),
      activationTimingSamples: c(activation?.length, 'activation.length'),
      queueOutcomeSamples,
      reservedIdentityPoolTotal: c(reservedIdentityPoolTotal, 'reservedIdentityPoolTotal'),
      reservedIdentitiesConsumed: c(reservedIdentitiesConsumed, 'reservedIdentitiesConsumed'),
      manifestReportIntents: c(intents?.size, 'intents.size')
    },
    diagnosticsAndSamples: {
      recoveryObservationCaptures: c(recoveryObservations?.observations, 'recoveryObservations.observations'),
      retainedPeriodicSamples: c(samples?.length, 'samples.length'),
      responseDiagnosticEntries: c(responseObservations?.responses?.length, 'responseObservations.responses.length'),
      responseInjectedFaultEntries: c(responseObservations?.injectedFaults?.length, 'responseObservations.injectedFaults.length'),
      responsePendingCorrelationEntries: c(responseObservations?.pending, 'responseObservations.pending'),
      recentOutcomeEntries: c(stats?.recentOutcomes?.length, 'stats.recentOutcomes.length'),
      ackTimingEntries: c(stats?.acknowledgements?.length, 'stats.acknowledgements.length')
    },
    sqlModelAndQueries: {
      modelUserRows: c(db?.data?.users?.size, 'db.data.users.size'),
      modelSessionRows: c(db?.data?.sessions?.size, 'db.data.sessions.size'),
      modelMatchRows: c(db?.data?.matches?.size, 'db.data.matches.size'),
      modelBlockRows: c(db?.data?.blocks?.size, 'db.data.blocks.size'),
      modelReportRows: c(db?.data?.reports?.size, 'db.data.reports.size'),
      modelOtpRows: c(db?.data?.otps?.size, 'db.data.otps.size'),
      modelPrivateLogRingEntries: c(db?.state?.log?.length, 'db.state.log.length'),
      admittedQueryHistoryEntries: c(db?.stats?.admittedQueries?.length, 'db.stats.admittedQueries.length'),
      directQueryHistoryEntries: c(db?.stats?.directQueries?.length, 'db.stats.directQueries.length'),
      modelSQLTimingEntries: c(stats?.modelSQL?.length, 'stats.modelSQL.length')
    },
    pendingWorkAndAllocations: {
      pendingClientRequests: c(stats?.pendingRequests, 'stats.pendingRequests'),
      inFlightPromises: c(inFlight?.size, 'inFlight.size'),
      inFlightSQL: c(stats?.inFlightSQL, 'stats.inFlightSQL'),
      heldModelLeases: c(db?.stats?.held, 'db.stats.held'),
      clientAckCallbacks: sumConnectionCounter(
        connections,
        entry => (entry?.socket?.acks && typeof entry.socket.acks === 'object' ? Object.keys(entry.socket.acks).length : null),
        'Client socket pending ACK callback count is unavailable.'
      ),
      engineQueued: c(engineGauges?.queued, 'MatchingEngine.gauges.queued'),
      engineHeld: c(engineGauges?.held, 'MatchingEngine.gauges.held'),
      engineAllocated: c(engineGauges?.allocated, 'MatchingEngine.gauges.allocated'),
      engineReservations: c(engineGauges?.reservations, 'MatchingEngine.gauges.reservations'),
      engineReservationWorkers: c(engineGauges?.reservationWorkers, 'MatchingEngine.gauges.reservationWorkers'),
      engineCommands: c(engineGauges?.commands, 'MatchingEngine.gauges.commands'),
      engineTasks: c(engineGauges?.tasks, 'MatchingEngine.gauges.tasks'),
      engineMatches: c(engineGauges?.matches, 'MatchingEngine.gauges.matches'),
      engineRetainedAccounts: c(engineGauges?.accounts, 'MatchingEngine.gauges.accounts'),
      coordinatorPendingOps: c(coordinatorGauges?.pendingOps, 'SafetyCoordinator.gauges.pendingOps'),
      coordinatorUnresolvedPairs: c(coordinatorGauges?.unresolvedPairs, 'SafetyCoordinator.gauges.unresolvedPairs'),
      coordinatorUnresolvedReports: c(coordinatorGauges?.unresolvedReports, 'SafetyCoordinator.gauges.unresolvedReports'),
      sessionFenceContexts: c(fenceGauges?.contexts, 'SessionFences.gauges.contexts'),
      sessionFenceUnknown: c(fenceGauges?.unknown, 'SessionFences.gauges.unknown'),
      activeRooms: c(roomGauges?.rooms, 'RoomManager.gauges.rooms')
    },
    runtimeTimers: {
      harnessOwnedTimers: c(ownedTimers?.size, 'ownedTimers.size'),
      engineSchedulerTimers: c(engineGauges?.schedulerTimers, 'MatchingEngine.gauges.schedulerTimers'),
      untrackedProcessTimers: unknown(
        'Node, HTTP keepAlive, and Socket.IO/Engine.IO internal timers outside injected harness timers are not publicly enumerable.',
        UNKNOWN_REASON_CODES.UNTRACKED_PROCESS_TIMERS_UNOBSERVABLE
      )
    },
    unobservableMetrics: {
      nativeAndOsPageAttributionBytes: unknown(
        'Process RSS mixes V8 heap pages, native allocator fragmentation, code/stacks, and Windows working-set residency without per-subsystem page attribution.',
        UNKNOWN_REASON_CODES.NATIVE_OS_PAGE_ATTRIBUTION_UNAVAILABLE
      ),
      retainedClosureAndPromiseGraphBytes: unknown(
        'Exact retained byte sizes of closures, promise reactions, and JS subgraphs are unavailable without a V8 heap snapshot.',
        UNKNOWN_REASON_CODES.HEAP_RETAINER_GRAPH_UNAVAILABLE
      ),
      socketTransportBuffersBytes: unknown(
        'Engine.IO and ws internal parser and socket write/read buffers do not expose aggregate byte counters.',
        UNKNOWN_REASON_CODES.SOCKET_TRANSPORT_BUFFERS_UNAVAILABLE
      )
    }
  };
}

/**
 * Capture a strictly labelled boundary snapshot from one process.memoryUsage() read.
 * Logical resource drainage is kept distinct from OS/allocator RSS reduction.
 */
export function captureMemoryBoundary(boundary, {
  now = () => performance.now(),
  startAtMs = 0,
  includeV8Heap = true,
  retention = null,
  details = null,
  memory = undefined
} = {}) {
  const rawMemory = memory === undefined ? process.memoryUsage() : memory;
  const components = readMemoryComponents(rawMemory);
  const currentNow = safeCall(now);
  const monotonicElapsedMs = Number.isFinite(currentNow) && Number.isFinite(startAtMs)
    ? Math.max(0, currentNow - startAtMs)
    : unknown('Monotonic boundary clock reading unavailable.', UNKNOWN_REASON_CODES.METRIC_UNAVAILABLE);
  return {
    boundary,
    monotonicElapsedMs,
    memory: components,
    v8Heap: includeV8Heap ? readV8HeapTelemetry() : null,
    retention,
    details
  };
}

/**
 * Measure exact JSON serialization byte length and post-serialization component memory.
 */
export function measureSerializationBoundary(payload, {
  startAtMs = 0,
  now = () => performance.now(),
  includeV8Heap = true,
  serialize = value => JSON.stringify(value, null, 2) + '\n'
} = {}) {
  const serializedText = serialize(payload);
  const serializedBytes = Buffer.byteLength(serializedText, 'utf8');
  const serializationCompletion = captureMemoryBoundary('serializationCompletion', {
    now,
    startAtMs,
    includeV8Heap,
    details: {
      serializedBytes,
      note: 'Captured immediately after JSON serialization completes; logical serialization buffer may remain eligible for later GC.'
    }
  });
  return { serializedText, serializedBytes, serializationCompletion };
}

/**
 * Verify prior-tier PASS + cleanup provenance, either from the local output
 * directory or an explicit historical prerequisite artifact with optional SHA-256 pinning.
 */
export async function verifyPrerequisiteEvidence({
  count,
  evidenceDir,
  previousEvidencePath = null,
  expectedSha256 = null,
  tiers = [10, 50, 100, 250]
} = {}) {
  const index = tiers.indexOf(count);
  if (index < 0) {
    throw new Error('Only the four approved tiers are supported.');
  }
  const previous = tiers[index - 1] ?? null;
  if (!previous) {
    return { required: false, previousTier: null, provenance: null };
  }
  if (!evidenceDir) {
    throw new Error('An explicit evidence directory is required.');
  }
  if (expectedSha256 !== null && expectedSha256 !== undefined) {
    if (typeof expectedSha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(expectedSha256)) {
      throw new Error('PREREQUISITE_SHA256_INVALID');
    }
  }
  const defaultLocalPath = path.resolve(evidenceDir, `tier-${previous}.json`);
  const candidatePath = previousEvidencePath ? path.resolve(previousEvidencePath) : defaultLocalPath;
  const rawBytes = await fs.readFile(candidatePath);
  const actualSha256 = createHash('sha256').update(rawBytes).digest('hex');
  if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
    throw new Error('PREREQUISITE_SHA256_MISMATCH');
  }
  const prior = JSON.parse(rawBytes.toString('utf8'));
  if (prior?.tier !== previous) {
    throw new Error('PREREQUISITE_TIER_MISMATCH');
  }
  if (prior.verdict !== 'PASS' || prior.cleanup?.drained !== true || prior.cleanup?.recoveryManifestRemoved !== true) {
    throw new Error('Previous tier has not passed and definitively cleaned up.');
  }
  return {
    required: true,
    previousTier: previous,
    provenance: {
      previousTier: previous,
      evidenceRelativePath: path.relative(process.cwd(), candidatePath).replace(/\\/g, '/'),
      fileName: path.basename(candidatePath),
      sha256: actualSha256,
      sha256Pinned: Boolean(expectedSha256),
      externalHistoricalReference: path.dirname(candidatePath) !== path.resolve(evidenceDir),
      measurementVersion: typeof prior.measurementVersion === 'string' ? prior.measurementVersion : 'UNKNOWN',
      seed: Number.isSafeInteger(prior.seed) ? prior.seed : null,
      verdict: prior.verdict,
      cleanupDrained: true,
      recoveryManifestRemoved: true,
      verifiedAtUtc: new Date().toISOString()
    }
  };
}

const VALID_DISCONNECT_REASONS = new Set([
  'io client disconnect',
  'io server disconnect',
  'ping timeout',
  'transport close',
  'transport error',
  'forced close',
  'parse error',
  'server_shutdown',
  'disconnect'
]);

const VALID_SCENARIO_CAUSES = new Set([
  'controlled-scenario',
  'controlled-scenario-secondary',
  'churn-reconnect',
  'cleanup',
  'failed-disposal',
  'unplanned'
]);

export function normalizeDisconnectReason(reason) {
  if (typeof reason !== 'string') return 'UNKNOWN';
  const trimmed = reason.trim();
  return VALID_DISCONNECT_REASONS.has(trimmed) ? trimmed : 'UNKNOWN';
}

/**
 * Pure continuity evaluator usable on streaming sample summaries or historical sample arrays.
 */
export function evaluateSamplingContinuity({
  samples = [],
  phaseDurations = [],
  tailElapsedMs = null,
  limits = SAMPLING_CONTINUITY_LIMITS,
  maxGaps = TELEMETRY_BOUNDS.continuityGapsMax
} = {}) {
  const workloadSamples = (Array.isArray(samples) ? samples : [])
    .filter(s => s && Number.isFinite(s.elapsedMs) && s.phase !== 'cleanup');

  const samplesByPhase = {};
  const missedSamplesByPhase = {};
  const gaps = [];
  let gapsOverflow = false;
  let droppedGaps = 0;
  let totalMissedSamples = 0;
  let maxGapMs = 0;
  let maxGapDetail = null;

  for (let i = 0; i < workloadSamples.length; i++) {
    const cur = workloadSamples[i];
    const curPhase = phases.has(cur.phase) ? cur.phase : 'UNKNOWN';
    samplesByPhase[curPhase] = (samplesByPhase[curPhase] ?? 0) + 1;

    if (i === 0) continue;
    const prev = workloadSamples[i - 1];
    const dt = Math.max(0, cur.elapsedMs - prev.elapsedMs);
    if (dt > maxGapMs) {
      maxGapMs = dt;
      maxGapDetail = {
        fromSecond: prev.second ?? i,
        toSecond: cur.second ?? i + 1,
        fromPhase: phases.has(prev.phase) ? prev.phase : 'UNKNOWN',
        toPhase: curPhase,
        fromElapsedMs: prev.elapsedMs,
        toElapsedMs: cur.elapsedMs,
        gapMs: dt
      };
    }
    if (dt > limits.missedIntervalThresholdMs) {
      const missed = Math.max(1, Math.round(dt / limits.expectedIntervalMs) - 1);
      totalMissedSamples += missed;
      missedSamplesByPhase[curPhase] = (missedSamplesByPhase[curPhase] ?? 0) + missed;
      if (gaps.length >= maxGaps) {
        gapsOverflow = true;
        droppedGaps += 1;
      } else {
        gaps.push({
          fromSecond: prev.second ?? i,
          toSecond: cur.second ?? i + 1,
          fromPhase: phases.has(prev.phase) ? prev.phase : 'UNKNOWN',
          toPhase: curPhase,
          gapMs: dt,
          missedIntervals: missed,
          exceedsMaxSingleGap: dt > limits.maxSingleGapMs
        });
      }
    }
  }

  let tailGapMs = 0;
  if (workloadSamples.length > 0 && Number.isFinite(tailElapsedMs)) {
    const last = workloadSamples[workloadSamples.length - 1];
    tailGapMs = Math.max(0, tailElapsedMs - last.elapsedMs);
    if (tailGapMs > maxGapMs) {
      maxGapMs = tailGapMs;
      maxGapDetail = {
        fromSecond: last.second ?? workloadSamples.length,
        toSecond: 'cleanupEntry',
        fromPhase: phases.has(last.phase) ? last.phase : 'UNKNOWN',
        toPhase: 'cleanup',
        fromElapsedMs: last.elapsedMs,
        toElapsedMs: tailElapsedMs,
        gapMs: tailGapMs
      };
    }
    if (tailGapMs > limits.missedIntervalThresholdMs) {
      const lastPhase = phases.has(last.phase) ? last.phase : 'UNKNOWN';
      const missed = Math.max(1, Math.round(tailGapMs / limits.expectedIntervalMs) - 1);
      totalMissedSamples += missed;
      missedSamplesByPhase[lastPhase] = (missedSamplesByPhase[lastPhase] ?? 0) + missed;
      if (gaps.length >= maxGaps) {
        gapsOverflow = true;
        droppedGaps += 1;
      } else {
        gaps.push({
          fromSecond: last.second ?? workloadSamples.length,
          toSecond: 'cleanupEntry',
          fromPhase: lastPhase,
          toPhase: 'cleanup',
          gapMs: tailGapMs,
          missedIntervals: missed,
          exceedsMaxSingleGap: tailGapMs > limits.maxSingleGapMs
        });
      }
    }
  }

  const phaseCoverage = {};
  const phaseCoverageViolations = [];
  for (const p of Array.isArray(phaseDurations) ? phaseDurations : []) {
    if (!p || p.phase === 'cleanup' || !Number.isFinite(p.actualMs) || p.actualMs < 0) continue;
    const observed = samplesByPhase[p.phase] ?? 0;
    const expected = Math.floor(p.actualMs / limits.expectedIntervalMs);
    const ratio = expected > 0 ? Number((observed / expected).toFixed(4)) : 1;
    const meetsCoverage = p.actualMs < limits.minPhaseDurationForCoverageMs || expected === 0 || ratio >= limits.minPhaseCoverageRatio;
    phaseCoverage[p.phase] = {
      actualMs: p.actualMs,
      observedSamples: observed,
      expectedSamples: expected,
      missedSamples: missedSamplesByPhase[p.phase] ?? 0,
      coverageRatio: ratio,
      adequate: meetsCoverage
    };
    if (!meetsCoverage) {
      phaseCoverageViolations.push({ phase: p.phase, observedSamples: observed, expectedSamples: expected, coverageRatio: ratio });
    }
  }

  const violations = [];
  if (maxGapMs > limits.maxSingleGapMs) violations.push('SAMPLING_GAP_EXCEEDED');
  if (totalMissedSamples > limits.maxMissedSamplesTotal) violations.push('SAMPLING_MISSED_INTERVALS_EXCEEDED');
  if (phaseCoverageViolations.length > 0) violations.push('SAMPLING_PHASE_COVERAGE_LOST');

  return {
    valid: violations.length === 0,
    failureCode: violations.length === 0 ? null : 'SAMPLING_CONTINUITY_LOST',
    violations,
    limits,
    workloadSampleCount: workloadSamples.length,
    maxGapMs,
    maxGapDetail,
    tailGapMs,
    totalMissedSamples,
    missedSamplesByPhase,
    samplesByPhase,
    phaseCoverage,
    phaseCoverageViolations,
    gapsOverflow,
    droppedGaps,
    gaps
  };
}

/**
 * Bounded incremental continuity tracker covering all emitted ticks without truncation.
 */
export class SamplingContinuityTracker {
  #limits;
  #maxGaps;
  #records = [];

  constructor({ limits = SAMPLING_CONTINUITY_LIMITS, maxGaps = TELEMETRY_BOUNDS.continuityGapsMax } = {}) {
    this.#limits = limits;
    this.#maxGaps = maxGaps;
  }

  recordSample({ second, elapsedMs, phase }) {
    if (!Number.isFinite(elapsedMs)) return;
    this.#records.push({ second, elapsedMs, phase: phases.has(phase) ? phase : 'UNKNOWN' });
  }

  evaluate({ phaseDurations = [], tailElapsedMs = null } = {}) {
    return evaluateSamplingContinuity({
      samples: this.#records,
      phaseDurations,
      tailElapsedMs,
      limits: this.#limits,
      maxGaps: this.#maxGaps
    });
  }
}

/**
 * Pure connection-attrition & cohort validator usable both on live observers and historical summaries.
 */
export function evaluateConnectionAttrition({
  expectedCohort,
  unplannedDisconnects = 0,
  failedReconnects = 0,
  phaseCohortStats = {},
  transitions = {},
  limits = CONNECTION_ATTRITION_LIMITS
} = {}) {
  const violations = [];
  if (unplannedDisconnects > limits.maxUnplannedDisconnects) {
    violations.push('UNEXPECTED_SOCKET_DISCONNECT');
  }
  if (failedReconnects > limits.maxFailedReconnects) {
    violations.push('RECONNECT_FAILURE');
  }

  const hasCohort = Number.isSafeInteger(expectedCohort) && expectedCohort > 0;
  if (hasCohort) {
    for (const steadyPhase of ['warmup', 'steady']) {
      const stat = phaseCohortStats[steadyPhase];
      if (stat && stat.samples > 0 && stat.minSockets < expectedCohort) {
        violations.push('STEADY_COHORT_LOSS');
        break;
      }
    }
    const steadyToChurn = transitions.steadyToChurn;
    if (steadyToChurn && (steadyToChurn.connectedSockets < expectedCohort || (Number.isSafeInteger(steadyToChurn.gatewayConnections) && steadyToChurn.gatewayConnections < expectedCohort))) {
      violations.push('STEADY_TO_CHURN_COHORT_LOSS');
    }
    const churnStat = phaseCohortStats.churn;
    const minRequiredChurn = Math.max(1, expectedCohort - limits.maxChurnConcurrentPlannedDisconnects);
    if (churnStat && churnStat.samples > 0 && churnStat.minSockets < minRequiredChurn) {
      violations.push('CHURN_COHORT_ATTRITION');
    }
  }

  const deduped = [...new Set(violations)];
  let failureCode = null;
  if (deduped.length > 0) {
    failureCode = deduped.some(v => v.includes('COHORT') || v === 'UNEXPECTED_SOCKET_DISCONNECT')
      ? 'UNEXPECTED_SOCKET_ATTRITION'
      : deduped[0];
  }
  return {
    valid: deduped.length === 0,
    failureCode,
    violations: deduped
  };
}

/**
 * Privacy-preserving, strictly bounded connection lifecycle observer.
 * Never records socket IDs, user IDs, sessions, IPs, tokens, or PII.
 */
export class ConnectionLifecycleObserver {
  #expectedCohort;
  #limits;
  #maxDisconnectEvents;
  #maxReconnectEvents;

  constructor({
    expectedCohort = null,
    limits = CONNECTION_ATTRITION_LIMITS,
    maxDisconnectEvents = TELEMETRY_BOUNDS.disconnectEventsMax,
    maxReconnectEvents = TELEMETRY_BOUNDS.reconnectEventsMax
  } = {}) {
    this.#expectedCohort = expectedCohort;
    this.#limits = limits;
    this.#maxDisconnectEvents = maxDisconnectEvents;
    this.#maxReconnectEvents = maxReconnectEvents;
    this.plannedDisconnects = 0;
    this.unplannedDisconnects = 0;
    this.disconnectReasons = {};
    this.serverDisconnectReasons = {};
    this.plannedCauses = {};
    this.reconnectAttempts = 0;
    this.successfulReconnects = 0;
    this.failedReconnects = 0;
    this.disconnectEventsOverflow = false;
    this.droppedDisconnectEvents = 0;
    this.reconnectEventsOverflow = false;
    this.droppedReconnectEvents = 0;
    this.disconnectEvents = [];
    this.reconnectEvents = [];
    this.phaseCohortStats = {};
    this.transitions = {};
    this.currentConnectedSockets = 0;
  }

  recordDisconnect({ atMs, phase, planned = false, reason = 'UNKNOWN', cause = 'unplanned', connectedSocketsAfter = null, secondary = false } = {}) {
    const safePhase = phases.has(phase) ? phase : 'UNKNOWN';
    const safeReason = normalizeDisconnectReason(reason);
    const safeCause = VALID_SCENARIO_CAUSES.has(cause) ? cause : 'unplanned';
    const isPlanned = Boolean(planned) && (safeCause === 'cleanup' || safeCause === 'failed-disposal' || safeReason === 'io client disconnect');

    if (isPlanned) {
      this.plannedDisconnects += 1;
      this.plannedCauses[safeCause] = (this.plannedCauses[safeCause] ?? 0) + 1;
    } else {
      this.unplannedDisconnects += 1;
    }
    this.disconnectReasons[safeReason] = (this.disconnectReasons[safeReason] ?? 0) + 1;
    if (Number.isSafeInteger(connectedSocketsAfter) && connectedSocketsAfter >= 0) {
      this.currentConnectedSockets = connectedSocketsAfter;
    }

    if (this.disconnectEvents.length >= this.#maxDisconnectEvents) {
      this.disconnectEventsOverflow = true;
      this.droppedDisconnectEvents += 1;
      return;
    }
    this.disconnectEvents.push({
      atMs: Number.isFinite(atMs) && atMs >= 0 ? atMs : null,
      phase: safePhase,
      classification: isPlanned ? 'planned' : 'unplanned',
      cause: isPlanned ? safeCause : 'unplanned',
      reason: safeReason,
      secondary: Boolean(secondary),
      connectedSocketsAfter: Number.isSafeInteger(connectedSocketsAfter) && connectedSocketsAfter >= 0 ? connectedSocketsAfter : null
    });
  }

  recordServerDisconnect({ reason = 'UNKNOWN' } = {}) {
    const safeReason = normalizeDisconnectReason(reason);
    this.serverDisconnectReasons[safeReason] = (this.serverDisconnectReasons[safeReason] ?? 0) + 1;
  }

  recordReconnect({ atMs, phase, ok, connectedSocketsAfter = null, errorCode = null } = {}) {
    const safePhase = phases.has(phase) ? phase : 'UNKNOWN';
    this.reconnectAttempts += 1;
    if (ok) this.successfulReconnects += 1;
    else this.failedReconnects += 1;
    if (Number.isSafeInteger(connectedSocketsAfter) && connectedSocketsAfter >= 0) {
      this.currentConnectedSockets = connectedSocketsAfter;
    }

    if (this.reconnectEvents.length >= this.#maxReconnectEvents) {
      this.reconnectEventsOverflow = true;
      this.droppedReconnectEvents += 1;
      return;
    }
    const safeErrorCode = typeof errorCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(errorCode) ? errorCode : null;
    this.reconnectEvents.push({
      atMs: Number.isFinite(atMs) && atMs >= 0 ? atMs : null,
      phase: safePhase,
      ok: Boolean(ok),
      errorCode: safeErrorCode,
      connectedSocketsAfter: Number.isSafeInteger(connectedSocketsAfter) && connectedSocketsAfter >= 0 ? connectedSocketsAfter : null
    });
  }

  recordSample({ phase, connectedSockets, gatewayConnections = null } = {}) {
    const safePhase = phases.has(phase) ? phase : 'UNKNOWN';
    if (!Number.isSafeInteger(connectedSockets) || connectedSockets < 0) return;
    this.currentConnectedSockets = connectedSockets;
    if (!this.phaseCohortStats[safePhase]) {
      this.phaseCohortStats[safePhase] = {
        samples: 0,
        minSockets: Infinity,
        maxSockets: 0,
        lastSockets: connectedSockets,
        minGatewayConnections: Infinity
      };
    }
    const st = this.phaseCohortStats[safePhase];
    st.samples += 1;
    st.minSockets = Math.min(st.minSockets, connectedSockets);
    st.maxSockets = Math.max(st.maxSockets, connectedSockets);
    st.lastSockets = connectedSockets;
    if (Number.isSafeInteger(gatewayConnections) && gatewayConnections >= 0) {
      st.minGatewayConnections = Math.min(st.minGatewayConnections, gatewayConnections);
    }
  }

  recordTransition(name, { atMs, connectedSockets, gatewayConnections = null } = {}) {
    if (typeof name !== 'string' || !name) return;
    this.transitions[name] = {
      atMs: Number.isFinite(atMs) && atMs >= 0 ? atMs : null,
      expectedCohort: this.#expectedCohort,
      connectedSockets: Number.isSafeInteger(connectedSockets) && connectedSockets >= 0 ? connectedSockets : null,
      gatewayConnections: Number.isSafeInteger(gatewayConnections) && gatewayConnections >= 0 ? gatewayConnections : null
    };
  }

  evaluate({ expectedCohort = this.#expectedCohort } = {}) {
    const cleanStats = {};
    for (const [k, st] of Object.entries(this.phaseCohortStats)) {
      cleanStats[k] = {
        samples: st.samples,
        minSockets: st.samples > 0 ? st.minSockets : null,
        maxSockets: st.samples > 0 ? st.maxSockets : null,
        lastSockets: st.lastSockets,
        minGatewayConnections: Number.isFinite(st.minGatewayConnections) ? st.minGatewayConnections : null
      };
    }
    const verdictCheck = evaluateConnectionAttrition({
      expectedCohort,
      unplannedDisconnects: this.unplannedDisconnects,
      failedReconnects: this.failedReconnects,
      phaseCohortStats: cleanStats,
      transitions: this.transitions,
      limits: this.#limits
    });
    return {
      ...verdictCheck,
      privacy: 'Bounded connection counts, reason codes, classifications, and monotonic timestamps only; no socket IDs, user IDs, session tokens, cookies, IPs, or PII.',
      expectedCohort,
      plannedDisconnects: this.plannedDisconnects,
      unplannedDisconnects: this.unplannedDisconnects,
      disconnectReasons: { ...this.disconnectReasons },
      serverDisconnectReasons: { ...this.serverDisconnectReasons },
      plannedCauses: { ...this.plannedCauses },
      reconnectAttempts: this.reconnectAttempts,
      successfulReconnects: this.successfulReconnects,
      failedReconnects: this.failedReconnects,
      disconnectEventsOverflow: this.disconnectEventsOverflow,
      droppedDisconnectEvents: this.droppedDisconnectEvents,
      reconnectEventsOverflow: this.reconnectEventsOverflow,
      droppedReconnectEvents: this.droppedReconnectEvents,
      phaseCohortStats: cleanStats,
      transitions: { ...this.transitions },
      disconnectEvents: this.disconnectEvents,
      reconnectEvents: this.reconnectEvents
    };
  }
}
