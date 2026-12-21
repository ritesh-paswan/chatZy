import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseAdmission } from '../../src/db-admission.js';
import { currentDeadline } from '../../src/matchmaking/deadline.js';
import { FoundationError } from '../../src/matchmaking/validation.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { observeDriverCommands } from './driver-observer.js';

const driverCodes = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_DUP_ENTRY', 'ER_WRONG_ARGUMENTS', 'ER_QUERY_INTERRUPTED', 'ER_ACCESS_DENIED_ERROR', 'ER_SERVER_SHUTDOWN', 'PROTOCOL_SEQUENCE_TIMEOUT', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_QUIT', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);
const logicalNames = new Set(['createPending', 'activate', 'markPublished', 'terminate', 'getMatch', 'block', 'report', 'review', 'listReports', 'currentEligibility', 'reciprocalBlock', 'reconcileCreation', 'reconcileSafety', 'staleCandidates', 'classifyInterrupted', 'retentionCandidates', 'escalationCandidates', 'purgeRetention', 'fixture_write', 'fixture_read', 'fixture_cleanup', 'fixture_verify', 'warm_connection']);
const maintenanceNames = new Set(['reconcileCreation', 'reconcileSafety', 'fixture_cleanup', 'fixture_verify']);
const publicCodes = new Set(['SERVICE_UNAVAILABLE', 'DB_OPERATION_TIMEOUT', 'WRITE_OUTCOME_UNKNOWN', 'OPERATION_ID_REUSED', 'UNAUTHORIZED_SESSION', 'ACCOUNT_INELIGIBLE', 'ADMIN_FORBIDDEN', 'MATCH_NOT_FOUND', 'RESOURCE_CHANGED', 'PUBLICATION_PROOF_REQUIRED', 'INVALID_PARTICIPANTS', 'ACCOUNT_ALREADY_PENDING_OR_ACTIVE', 'PAIR_BLOCKED', 'INVALID_STATE', 'INVALID_PAYLOAD', 'BLOCK_LIMIT_REACHED', 'BLOCK_NOT_PERMITTED', 'REPORT_NOT_PERMITTED', 'RATE_LIMIT_EXCEEDED', 'REPORT_NOT_FOUND', 'SELF_SUSPENSION_NOT_ALLOWED', 'REVIEW_CONFLICT', 'CURRENT_EPOCH_NOT_STALE', 'INVALID_MATCH_RECORD', 'INVALID_REPORT_RECORD', 'INVALID_DB_LANE', 'BUSY', 'DB_ADMISSION_TIMEOUT', 'NESTED_DB_LEASE', 'DB_CONNECTION_TIMEOUT', 'HARNESS_ADMISSION_CLOSED', 'FIXTURE_SETTLEMENT_REQUIRED', 'FIXTURE_WARMUP_FAILED']);
const unknown = lease => ['UNKNOWN', 'COMMIT_RESPONSE_LOST'].includes(lease.settlement);
const phases = new Set(['UNKNOWN_PHASE', 'REQUEST_ADMISSION', 'PHYSICAL_CONNECTION_ACQUISITION', 'LOGICAL_LEASE_ADMISSION', 'DATABASE_LEASE_ACQUISITION', 'TRANSACTION_BUDGET_CHECK', 'PRE_COMMIT_VALIDATION', 'ACTOR_AUTHORIZATION', 'PUBLICATION_PARTICIPATION', 'BEGIN', 'COMMIT', 'ROLLBACK', 'READ', 'INSERT', 'UPDATE', 'DELETE', 'LOCK_USER', 'LOCK_USER_FIRST', 'LOCK_USER_SUBSEQUENT', 'LOCK_SESSION', 'LOCK_MATCH', 'READ_REPORT', 'REPORT_QUOTA', 'REPORT_INSERT', 'CONNECTION_RELEASE', 'CONNECTION_DESTROY', 'SQL_CALL', 'WHOLE_CALL_WATCHDOG_FIRE', 'CONTROL_DISPOSAL_REQUEST', 'TRANSPORT_CLOSE_REQUEST', 'TRANSPORT_CLOSE_CONFIRMED', 'LEASE_SETTLEMENT_CONFIRMED', 'ADMISSION_PERMIT_RELEASE', 'COMMAND_PREPARE', 'COMMAND_EXECUTE', 'COMMAND_QUERY', 'COMMAND_QUIT', 'COMMAND_OTHER']);
export function driverDiagnostic(error) {
  const code = driverCodes.has(error?.code) ? error.code : 'DATABASE_ERROR';
  return {
    code, sqlState: /^[0-9A-Z]{5}$/.test(error?.sqlState || '') ? error.sqlState : null,
    errno: Number.isInteger(error?.errno) && error.errno >= 0 && error.errno <= 65535 ? error.errno : null,
    classification: /TIMEOUT/.test(code) ? 'TIMEOUT' : /CONNECTION|PROTOCOL|ECONN|EPIPE|ENOTFOUND|EAI_/.test(code) ? 'CONNECTION' : /DEADLOCK|DUP_ENTRY/.test(code) ? 'CONFLICT' : 'DATABASE'
  };
}
export function phaseOf(sql) {
  if (/^(BEGIN|START TRANSACTION)/.test(sql)) return 'BEGIN';
  if (sql === 'COMMIT' || sql === 'ROLLBACK') return sql;
  const write = /^(INSERT|UPDATE|DELETE)\b/.exec(sql); if (write) return write[1];
  if (/FROM users\b/.test(sql) && /FOR UPDATE/.test(sql)) return 'LOCK_USER';
  if (/FROM auth_sessions\b/.test(sql) && /FOR UPDATE/.test(sql)) return 'LOCK_SESSION';
  if (/FROM matches\b/.test(sql) && /FOR UPDATE/.test(sql)) return 'LOCK_MATCH';
  if (/FROM user_reports\b/.test(sql)) return /SUM\(/.test(sql) ? 'REPORT_QUOTA' : 'READ_REPORT';
  return 'READ';
}
export function safeTestError(error) {
  const result = error instanceof FoundationError && publicCodes.has(error.code) ? new FoundationError(error.code, error.status) : new FoundationError('SERVICE_UNAVAILABLE', 503);
  if (result.code === 'WRITE_OUTCOME_UNKNOWN' && error?.details?.operation) Object.defineProperty(result, 'details', { value: error.details, enumerable: false });
  return result;
}

// Test-only observer. Durable intents are separate from bounded, in-memory diagnostics.
// No SQL parameters, private keys, SQL text or driver messages enter observations.
export class FoundationTracker {
  #context = new AsyncLocalStorage();
  #records = [];
  #sequence = 0;
  #closing = false;
  #flushing = false;
  #eventCount = 0;
  #cores = new WeakMap();
  #connections = new WeakMap();
  #users = new Map();
  #timerCalls = new Map();
  #connectionSequence = 0; #leaseSequence = 0; #sqlSequence = 0; #transactionSequence = 0;
  #loop = null; #loopStart = null; #loopSummary = { status: 'UNKNOWN', reason: 'NOT_ENABLED' };
  constructor({ register = () => {}, now = () => performance.now(), timers = { setTimeout, clearTimeout }, observeEventLoop = false, maxEvents = 16384, maxOperationEvents = 256 } = {}) {
    if (![maxEvents, maxOperationEvents].every(value => Number.isInteger(value) && value > 0)) throw new RangeError('Invalid diagnostic bounds.');
    this.register = register; this.now = now; this.origin = now();
    this.maxEvents = Math.max(1, Math.min(16384, maxEvents));
    this.maxOperationEvents = Math.max(1, Math.min(256, maxOperationEvents));
    this.timers = {
      setTimeout: (callback, delay, ...args) => {
        const record = this.#context.getStore(), call = record?.pendingWatchdog;
        if (record) record.pendingWatchdog = null;
        if (!call) return timers.setTimeout(callback, delay, ...args);
        const reading = record.lastClockRead;
        if (call.event && reading?.context && reading.context === currentDeadline()) {
          call.event.sqlDeadlineMs = reading.at - this.origin + delay;
          call.event.sqlRemainingAtEntryMs = call.event.sqlBudgetEntryMs === null ? null : call.event.sqlDeadlineMs - call.event.sqlBudgetEntryMs;
          call.event.watchdogScheduledMs = this.now() - this.origin;
        }
        let handle;
        handle = timers.setTimeout((...values) => {
          this.#timerCalls.delete(handle);
          if (call.event) call.event.watchdogFiredMs = this.now() - this.origin;
          this.finish(this.start('WHOLE_CALL_WATCHDOG_FIRE', call.lease, call.record));
          return callback(...values);
        }, delay, ...args);
        this.#timerCalls.set(handle, call); return handle;
      },
      clearTimeout: handle => {
        const call = this.#timerCalls.get(handle); this.#timerCalls.delete(handle);
        if (call?.event) call.event.watchdogClearedMs = this.now() - this.origin;
        return timers.clearTimeout(handle);
      }
    };
    if (observeEventLoop) { this.#loop = monitorEventLoopDelay({ resolution: 20 }); this.#loopStart = this.now() - this.origin; this.#loop.enable(); }
  }
  start(phase, lease = this.#context.getStore()?.activeLease, record = this.#context.getStore()) {
    const at = this.now(); phase = phases.has(phase) ? phase : 'UNKNOWN_PHASE';
    if (!record) return null;
    if (this.#eventCount >= this.maxEvents || record.events.length >= this.maxOperationEvents) { record.droppedObservations++; return null; }
    const event = { phase, request: record.label, connection: lease?.connectionAlias || 'UNKNOWN', lease: lease?.alias || 'UNKNOWN', transaction: lease?.transactionAlias || 'UNKNOWN', startOffsetMs: at - this.origin, operationOffsetMs: at - record.startedAt, durationMs: null, state: 'INTERRUPTED', remainingBudgetMs: lease?.deadline === undefined ? null : lease.deadline - at };
    record.events.push(event); this.#eventCount++; return event;
  }
  bindPhase(phase) {
    const record = this.#context.getStore();
    return () => this.start(phase, record?.activeLease, record);
  }
  finish(event, error = null, metadata = null) {
    if (!event) return;
    event.durationMs = Math.max(0, this.now() - this.origin - event.startOffsetMs);
    event.endOffsetMs = event.startOffsetMs + event.durationMs;
    event.state = error ? 'FAILED' : 'COMPLETED';
    if (error) event.error = error instanceof FoundationError && publicCodes.has(error.code) ? { code: error.code, classification: 'APPLICATION' } : driverDiagnostic(error);
    if (metadata?.blockedPhase) event.blockedPhase = phases.has(metadata.blockedPhase) ? metadata.blockedPhase : 'UNKNOWN_PHASE';
    if (metadata?.queryWallClock === true) { event.queryWallClock = true; event.pureLockWaitMs = null; }
    if (Number.isSafeInteger(metadata?.foundCount) && metadata.foundCount >= 0) event.foundCount = metadata.foundCount;
  }
  budgetNow() {
    const at = this.now(), record = this.#context.getStore(), lease = record?.activeLease;
    if (record) record.lastClockRead = { at, context: currentDeadline() };
    if (lease) {
      if (lease.deadline === undefined) {
        const context = currentDeadline();
        lease.budgetStartOffsetMs = (context?.startedAt ?? at) - this.origin;
        lease.deadline = context?.deadline ?? at + 8000; lease.budgetMs = lease.deadline - (context?.startedAt ?? at);
      }
      else if (Math.ceil(lease.deadline - at) <= 0 && !lease.budgetExpiry) {
        lease.budgetExpiry = { phase: lease.expectedPhase || 'UNKNOWN_PHASE', offsetMs: at - this.origin, elapsedMs: at - this.origin - lease.budgetStartOffsetMs, remainingBudgetMs: lease.deadline - at, code: 'DB_OPERATION_TIMEOUT' };
        this.finish(this.start('TRANSACTION_BUDGET_CHECK', lease), new FoundationError('DB_OPERATION_TIMEOUT', 503), { blockedPhase: lease.budgetExpiry.phase });
      }
    }
    return at;
  }
  stopObservation() {
    if (this.#loop) {
      this.#loop.disable(); const count = this.#loop.count;
      this.#loopSummary = { status: count ? 'OBSERVED' : 'UNKNOWN', windowStartMs: this.#loopStart, windowEndMs: this.now() - this.origin, resolutionMs: 20, samples: count, meanMs: count ? this.#loop.mean / 1e6 : null, p95Ms: count ? this.#loop.percentile(95) / 1e6 : null, maxMs: count ? this.#loop.max / 1e6 : null, perSqlAttribution: 'UNKNOWN' };
      this.#loop = null;
    }
    return this.#loopSummary;
  }
  instrumentControl(connection, control) {
    const meta = this.#connections.get(connection); if (!meta) return control;
    return {
      ...control,
      track: promise => {
        // sqlCall's final injected clock read before control.track is its SQL
        // budget start. This seam precedes watchdog registration and driver API.
        const { record, lease } = meta, context = currentDeadline(), reading = record.lastClockRead;
        const entry = this.start('SQL_CALL', lease, record), aligned = Boolean(context && reading && reading.context === context);
        if (entry) Object.assign(entry, { call: 'Q' + (++this.#sqlSequence), request: record.label, connection: meta.core.alias, lease: lease.alias, transaction: lease.transactionAlias || 'UNKNOWN', phaseLabel: 'UNKNOWN_PHASE', canonicalUserOrdinal: null, row: 'UNKNOWN', functionEntryMs: null, sqlBudgetEntryMs: aligned ? reading.at - this.origin : null, entryBoundary: aligned ? 'INJECTED_SQL_BUDGET_CLOCK_BEFORE_TRACK' : 'CONTROL_TRACK_ONLY', parentDeadlineMs: aligned ? context.deadline - this.origin : null, parentRemainingAtEntryMs: aligned ? context.deadline - reading.at : null, sqlDeadlineMs: null, sqlRemainingAtEntryMs: null, watchdogScheduledMs: null, watchdogFiredMs: null, watchdogClearedMs: null, apiEntryMs: null, apiResultMs: null, apiErrorMs: null, apiErrorOrigin: 'UNKNOWN', pendingSettledMs: null, pendingOutcome: 'UNKNOWN', wholeCallCompletion: 'UNKNOWN' });
        const call = { record, lease, event: entry }; meta.call = call; record.pendingWatchdog = call;
        control.track(promise);
        promise.then(() => {
          if (entry) { entry.pendingSettledMs = this.now() - this.origin; entry.pendingOutcome = 'FULFILLED'; }
          if (entry) this.finish(entry, entry.watchdogFiredMs === null ? null : new FoundationError('DB_OPERATION_TIMEOUT', 503));
        }, error => {
          if (entry) { entry.pendingSettledMs = this.now() - this.origin; entry.pendingOutcome = 'REJECTED'; }
          this.finish(entry, error);
        });
      },
      destroy: (...args) => {
        this.finish(this.start('CONTROL_DISPOSAL_REQUEST', meta.lease, meta.record));
        return control.destroy(...args);
      },
      settle: (...args) => {
        const pending = control.settle(...args);
        pending.then(() => {
          meta.lease.explicitSettlementMs = this.now() - this.origin;
          this.finish(this.start('LEASE_SETTLEMENT_CONFIRMED', meta.lease, meta.record));
        }, () => {});
        return pending;
      }
    };
  }
  #observeCore(connection) {
    const core = connection.connection || connection;
    let state = this.#cores.get(core); if (state) return state;
    state = { alias: 'C' + (++this.#connectionSequence), lease: null, closing: null }; this.#cores.set(core, state);
    const restoreCommands = observeDriverCommands(core, { now: () => this.now() - this.origin, formatError: driverDiagnostic, open: kind => {
      const meta = state.lease, call = meta?.call; if (!call) return null;
      const entry = this.start('COMMAND_' + kind.toUpperCase(), meta.lease, meta.record);
      if (entry) Object.assign(entry, { kind, connection: state.alias, request: meta.record.label, lease: meta.lease.alias, transaction: meta.lease.transactionAlias || 'UNKNOWN', call: call.event?.call || 'UNKNOWN' });
      return entry;
    } });
    const stream = core.stream;
    if (typeof stream?.destroy === 'function' && typeof stream.once === 'function') {
      const destroy = stream.destroy, tracker = this;
      function observed(...args) {
        state.closing ||= state.lease;
        const meta = state.closing;
        if (meta) tracker.finish(tracker.start('TRANSPORT_CLOSE_REQUEST', meta.lease, meta.record));
        return destroy.apply(this, args);
      }
      stream.destroy = observed;
      stream.once('close', () => {
        const meta = state.closing || state.lease;
        if (meta) tracker.finish(tracker.start('TRANSPORT_CLOSE_CONFIRMED', meta.lease, meta.record));
        if (stream.destroy === observed) stream.destroy = destroy; restoreCommands();
      });
    }
    return state;
  }
  // Instance wrappers preserve repository SQL, checks and the inherited parent/SQL guards.
  observeRepository(repository) {
    const transaction = repository.transaction;
    repository.transaction = (lane, operation, work) => transaction.call(repository, lane, operation, async tx => {
      const lease = this.#context.getStore()?.activeLease;
      for (const method of ['q', 'page', 'write']) {
        const original = tx[method];
        tx[method] = (sql, ...args) => { if (lease) lease.expectedPhase = this.queryPhase(sql, lease); return original(sql, ...args); };
      }
      const result = await work(tx);
      const validation = this.start('PRE_COMMIT_VALIDATION');
      tx.checks = tx.checks.map(check => () => { try { check(); } catch (error) { this.finish(validation, error); throw error; } });
      tx.checks.push(() => { this.finish(validation); if (lease) lease.expectedPhase = 'COMMIT'; });
      return result;
    });
    for (const [method, phase] of [['authorize', 'ACTOR_AUTHORIZATION'], ['eligibleContext', 'PUBLICATION_PARTICIPATION']]) {
      const original = repository[method];
      repository[method] = (...args) => { const event = this.start(phase); try { const result = original.apply(repository, args); this.finish(event); return result; } catch (error) { this.finish(event, error); throw error; } };
    }
    return repository;
  }
  queryPhase(sql, lease) {
    const phase = phaseOf(sql);
    return phase === 'LOCK_USER' ? lease.userLocks ? 'LOCK_USER_SUBSEQUENT' : 'LOCK_USER_FIRST'
      : phase === 'INSERT' && /^INSERT INTO user_reports\b/.test(sql) ? 'REPORT_INSERT' : phase;
  }
  run(name, key, work, { maintenance = false } = {}) {
    if (!logicalNames.has(name) || this.#records.length >= 512 || this.#flushing || (this.#closing && !maintenance) || (maintenance && !maintenanceNames.has(name))) return Promise.reject(new FoundationError('HARNESS_ADMISSION_CLOSED', 503));
    const record = { label: name + '-' + (++this.#sequence), name, maintenance: Boolean(maintenance), key: structuredClone(key), startedAt: this.now(), settled: false, outcome: 'PENDING', acquisitions: 0, leases: [], events: [], droppedObservations: 0, error: null };
    this.#records.push(record);
    const promise = this.#context.run(record, async () => {
      const request = this.start('REQUEST_ADMISSION', null);
      try {
        // Persist only a conservative recovery intent, before ANY possible dispatch.
        // A crash leaves PENDING_UNKNOWN; only canonical reconciliation/cleanup resolves it.
        this.register({ operation: record.label, logicalOperation: name, key: structuredClone(record.key), settlement: 'PENDING_UNKNOWN' });
        this.finish(request);
        const value = await work(); record.outcome = 'FULFILLED'; return value;
      }
      catch (error) { const safe = safeTestError(error); record.outcome = 'REJECTED'; record.error = safe.code; throw safe; }
      finally { if (request?.state === 'INTERRUPTED') this.finish(request, new FoundationError('SERVICE_UNAVAILABLE', 503)); record.settledOffsetMs = this.now() - this.origin; record.settled = true; }
    });
    record.promise = promise;
    promise.catch(() => {}); // Track rejected workers even when the caller is draining another request.
    return promise;
  }
  wrapPool(pool, { beforeQuery = () => {}, afterQuery = () => {} } = {}) {
    return { getConnection: async () => {
      const record = this.#context.getStore();
      if (!record) throw new FoundationError('UNTRACKED_TEST_CONNECTION', 500);
      if (record.leases.length + record.acquisitions >= 64) throw new FoundationError('HARNESS_ADMISSION_CLOSED', 503);
      record.acquisitions++;
      const acquisition = this.start('PHYSICAL_CONNECTION_ACQUISITION', null);
      let connection;
      try { connection = await pool.getConnection(); }
      catch (error) { record.acquisitionError = driverDiagnostic(error); this.finish(acquisition, error); throw safeTestError(error); }
      finally { record.acquisitions--; }
      this.finish(acquisition);
      const core = this.#observeCore(connection);
      const lease = { alias: 'L' + (++this.#leaseSequence), connectionAlias: core.alias, transactionAlias: null, phase: 'ACQUIRED', expectedPhase: 'BEGIN', userLocks: 0, settlement: 'NOT_DISPATCHED', beginIssued: false, writeIssued: false, commitIssued: false, rollbackAcknowledged: false, leaseSafelyReleased: false, disposition: null, explicitSettlementMs: null, ownershipSettledByMs: null, releasedAtMs: null, errors: [], droppedErrors: 0 };
      const meta = { record, lease, core, call: null }; core.lease = meta;
      record.leases.push(lease); record.activeLease = lease;
      const perform = async (method, input, values = []) => {
        const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
        const phase = phaseOf(sql), timingPhase = this.queryPhase(sql, lease); lease.phase = phase;
        if (phase === 'LOCK_USER') lease.userLocks++;
        if (phase === 'BEGIN') lease.transactionAlias = 'T' + (++this.#transactionSequence);
        let call = meta.call;
        if (!call || call.dispatched) {
          const entry = this.start('SQL_CALL', lease, record);
          if (entry) Object.assign(entry, { call: 'Q' + (++this.#sqlSequence), entryBoundary: 'DRIVER_API_ONLY', functionEntryMs: null, sqlBudgetEntryMs: null, parentDeadlineMs: null, parentRemainingAtEntryMs: null, sqlDeadlineMs: null, sqlRemainingAtEntryMs: null, watchdogScheduledMs: null, watchdogFiredMs: null, watchdogClearedMs: null, apiEntryMs: null, apiResultMs: null, apiErrorMs: null, apiErrorOrigin: 'UNKNOWN', pendingSettledMs: null, pendingOutcome: 'UNKNOWN', wholeCallCompletion: 'NOT_APPLICABLE' });
          call = { record, lease, event: entry, apiOnly: true }; meta.call = call;
        }
        call.dispatched = true;
        if (record.pendingWatchdog === call) record.pendingWatchdog = null;
        let row = 'UNKNOWN';
        if (phase === 'LOCK_USER' && typeof values[0] === 'string') {
          if (!this.#users.has(values[0]) && this.#users.size < 64) this.#users.set(values[0], 'U' + (this.#users.size + 1));
          row = this.#users.get(values[0]) || 'UNKNOWN';
        }
        const timeout = Number.isFinite(input?.timeout) && input.timeout >= 0 ? input.timeout : null;
        if (call.event) Object.assign(call.event, { apiEntryMs: this.now() - this.origin, phaseLabel: timingPhase, canonicalUserOrdinal: phase === 'LOCK_USER' ? lease.userLocks : null, row, transaction: lease.transactionAlias || 'UNKNOWN', driverTimeoutMs: timeout });
        const event = this.start(timingPhase, lease);
        if (event) event.sqlTimeoutMs = timeout;
        if (phase === 'BEGIN') lease.transactionStartOffsetMs = this.now() - this.origin;
        let nativeCompleted = false;
        try {
          beforeQuery(sql, { values, operationName: record.name, maintenance: record.maintenance });
          if (phase === 'BEGIN') { lease.beginIssued = true; lease.settlement = 'UNKNOWN'; }
          if (['INSERT', 'UPDATE', 'DELETE'].includes(phase)) { lease.writeIssued = true; lease.settlement = 'UNKNOWN'; }
          if (phase === 'COMMIT') { lease.commitIssued = true; lease.settlement = 'COMMIT_RESPONSE_LOST'; }
          const result = await connection[method](input, values);
          nativeCompleted = true;
          if (call.event) call.event.apiResultMs = this.now() - this.origin;
          if (event) event.driverWallClockMs = Math.max(0, this.now() - this.origin - event.startOffsetMs);
          await afterQuery(sql);
          if (phase === 'ROLLBACK') { lease.rollbackAcknowledged = true; lease.settlement = 'ROLLED_BACK'; }
          else if (phase === 'COMMIT' || lease.writeIssued && !lease.beginIssued) lease.settlement = 'COMMITTED';
          this.finish(event, null, { queryWallClock: true, pureLockWaitMs: null, ...(phase === 'READ_REPORT' ? { foundCount: Array.isArray(result[0]) ? result[0].length : null } : {}) });
          if (call.apiOnly) { if (call.event) { call.event.pendingOutcome = 'FULFILLED'; call.event.pendingSettledMs = this.now() - this.origin; } this.finish(call.event); }
          return result;
        } catch (error) {
          if (call.event) { call.event.apiErrorMs = this.now() - this.origin; call.event.apiErrorOrigin = nativeCompleted ? 'AFTER_QUERY_HOOK' : 'DRIVER_API'; }
          if (lease.errors.length < 32) lease.errors.push({ phase, elapsedMs: Math.max(0, Math.round(this.now() - record.startedAt)), ...driverDiagnostic(error) });
          else lease.droppedErrors++;
          if (phase === 'COMMIT') lease.settlement = 'COMMIT_RESPONSE_LOST';
          else if (lease.beginIssued || lease.writeIssued) lease.settlement = 'UNKNOWN';
          this.finish(event, error, { queryWallClock: true, pureLockWaitMs: null });
          if (call.apiOnly) { if (call.event) { call.event.pendingOutcome = 'REJECTED'; call.event.pendingSettledMs = this.now() - this.origin; } this.finish(call.event, error); }
          throw error;
        }
      };
      const close = method => {
        const event = this.start('CONNECTION_' + method.toUpperCase(), lease, record);
        try { connection[method](); lease.leaseSafelyReleased = true; lease.disposition = method === 'release' ? 'RELEASED' : 'DESTROYED'; lease.releasedAtMs = this.now() - this.origin; lease.ownershipSettledByMs = method === 'release' || connection.connection?.stream?.closed ? lease.releasedAtMs : null; if (core.lease === meta) core.lease = null; this.finish(event); }
        catch (error) { lease.leaseSafelyReleased = false; lease.disposition = 'DISPOSAL_UNCONFIRMED'; this.finish(event, error); throw error; }
      };
      const wrapped = { connection: connection.connection, execute: (sql, values) => perform('execute', sql, values), query: (sql, values) => perform('query', sql, values), release: () => close('release'), destroy: () => close('destroy') };
      this.#connections.set(wrapped, meta); return wrapped;
    } };
  }
  isCurrentMaintenance() {
    const record = this.#context.getStore();
    return Boolean(record?.maintenance && maintenanceNames.has(record.name));
  }
  uncertain() { return this.#records.filter(r => r.leases.some(unknown)); }
  reconcile(key, outcome) {
    if (!['PRESENT', 'ABSENT', 'SUPERSEDED', 'NO_MUTATION'].includes(outcome)) throw new FoundationError('INVALID_RECONCILIATION', 500);
    const records = this.#records.filter(r => JSON.stringify(r.key) === JSON.stringify(key));
    if (!records.length || records.some(r => !r.settled || r.acquisitions || r.leases.some(l => !l.leaseSafelyReleased))) throw new FoundationError('RECONCILIATION_NOT_FENCED', 503);
    for (const r of records) for (const lease of r.leases) if (unknown(lease)) lease.settlement = 'RECONCILED_' + outcome;
  }
  async drain({ timeoutMs = 45000, closeAdmission = false } = {}) {
    if (closeAdmission) this.#closing = true;
    const deadline = this.now() + timeoutMs;
    // Acquisitions may outlive their caller's driver/admission timeout.
    while (this.#records.some(r => !r.settled || r.acquisitions || r.leases.some(l => !l.leaseSafelyReleased))) {
      if (this.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, Math.min(5, Math.max(1, deadline - this.now()))));
    }
    return true;
  }
  assertCleanupReady() {
    if (this.#records.some(r => !r.settled || r.acquisitions || r.leases.some(l => !l.leaseSafelyReleased || unknown(l)))) throw new FoundationError('FIXTURE_SETTLEMENT_REQUIRED', 503);
  }
  diagnostics() {
    return this.#records.map(r => ({ operation: r.label, logicalOperation: r.name, startOffsetMs: r.startedAt - this.origin, settledOffsetMs: r.settledOffsetMs ?? null, workerSettled: r.settled, requestOutcome: r.outcome, requestError: r.error, settlementState: !r.settled || r.acquisitions ? 'WORKER_PENDING' : r.leases.some(l => unknown(l) || !l.leaseSafelyReleased) ? 'UNKNOWN' : r.leases.at(-1)?.settlement || 'NOT_DISPATCHED', pendingAcquisitions: r.acquisitions, acquisitionError: r.acquisitionError || null, leases: r.leases.map(({ deadline, ...l }) => structuredClone(l)), phases: structuredClone(r.events), droppedObservations: r.droppedObservations }));
  }
  manifestOperations() { const diagnostics = this.diagnostics(); return this.#records.map((r, i) => ({ key: structuredClone(r.key), ...diagnostics[i] })); }
  async flush(write, extra = {}) {
    if (this.#flushing) throw new FoundationError('DIAGNOSTIC_FLUSH_FAILED', 503);
    this.assertCleanupReady(); this.#flushing = true;
    const start = this.now();
    try {
      // Formatting, cloning and file I/O happen here, once, outside all leases.
      await write({ ...extra, diagnostics: this.diagnostics(), eventLoop: this.stopObservation(), diagnosticLimits: { maxEvents: this.maxEvents, maxOperationEvents: this.maxOperationEvents }, flush: { phase: 'DEFERRED_DIAGNOSTIC_FLUSH', startOffsetMs: start - this.origin, state: 'STARTED' } });
      return { phase: 'DEFERRED_DIAGNOSTIC_FLUSH', startOffsetMs: start - this.origin, durationMs: Math.max(0, this.now() - start), state: 'COMPLETED', remainingBudgetMs: null };
    } catch { throw new FoundationError('DIAGNOSTIC_FLUSH_FAILED', 503); }
    finally { this.#flushing = false; }
  }
}

// Instrument the real admission helper without changing its permits, timers or ownership.
export class ObservedAdmission extends DatabaseAdmission {
  constructor(pool, tracker, options) { super(pool, options); this.tracker = tracker; }
  async acquire(lane) {
    const event = this.tracker.start('LOGICAL_LEASE_ADMISSION', null);
    const releasePoint = this.tracker.bindPhase('ADMISSION_PERMIT_RELEASE');
    try { const permit = await super.acquire(lane); this.tracker.finish(event); return () => { const point = releasePoint(); const value = permit(); this.tracker.finish(point); return value; }; }
    catch (error) { this.tracker.finish(event, error); throw error; }
  }
  async run(lane, work) {
    const event = this.tracker.start('DATABASE_LEASE_ACQUISITION', null); let acquired = false;
    try { return await super.run(lane, (connection, control) => { acquired = true; this.tracker.finish(event); return work(connection, this.tracker.instrumentControl(connection, control)); }); }
    catch (error) { if (!acquired) this.tracker.finish(event, error); throw error; }
  }
}

// Retains each individual outcome, and drains peers before returning an assertion failure.
export async function settledConcurrent(jobs) {
  const outcomes = await Promise.allSettled(jobs.map(job => Promise.resolve().then(job)));
  const rejected = outcomes.find(r => r.status === 'rejected');
  if (rejected) throw safeTestError(rejected.reason);
  return outcomes.map(r => r.value);
}
