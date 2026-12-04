import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { currentDeadline } from '../matchmaking/deadline.js';
import { actorContext, fail, FoundationError, integer, pair, UUID, uuid } from '../matchmaking/validation.js';

const unavailable = (code = 'SERVICE_UNAVAILABLE', details) => new FoundationError(code, 503, details);
const isUncertain = error => error instanceof FoundationError && ['WRITE_OUTCOME_UNKNOWN', 'NOTIFICATION_PENDING'].includes(error.code);
const isUuid = value => typeof value === 'string' && UUID.test(value);
const canonicalPair = (a, b) => {
  const [left, right] = pair(a, b);
  return { left, right, pairKey: `${left}:${right}` };
};
const noop = () => {};
const activeDispatch = new AsyncLocalStorage();

// Bounded process-local coordination between SafetyService, MatchingEngine,
// SessionFences, and SocketGateway. Uses canonical lock order, exact-operation
// gates, and critical-maintenance reconciliation with no background infrastructure.
export class SafetyCoordinator {
  #nowOverride = null;
  #timersOverride = null;
  #defaultTimers = { setTimeout, clearTimeout };
  #root;
  #rootClosed = false;
  #closed = false;
  #worker = null;
  #sequence = 0;

  #pairLocks = new Map();       // pairKey -> { owner, waiters: [{ resolve, reject, cleanup }] }
  #activePairs = new Map();     // pairKey -> record
  #unresolvedPairs = new Map(); // pairKey -> opRecord
  #blockedPairs = new Map();    // pairKey -> boolean (whether a participant had tracked engine account on add)
  #blockedCacheSaturated = false;
  #untrackedOverflow = false;
  #pairStateRevision = 0;
  #failClosed = false;

  #reportLocks = new Map();       // reportGateKey -> { owner, waiters }
  #activeReports = new Map();     // reportGateKey -> record
  #unresolvedReports = new Map(); // reportGateKey -> opRecord

  #activeAccounts = new Map();    // opId -> accountRecord
  #accountGenerations = new Map();// subjectId -> latest fence generation
  #unresolvedReviews = new Map(); // opKey -> opRecord

  #activeReservations = new Set();// capacity tokens held across dispatch/effects/uncertainty transfer
  #pendingOps = new Map();        // opKey -> opRecord (strictly #pendingOps.size + #activeReservations.size <= maxPending)
  #inFlight = new Set();
  #diagnostics = { attempts: 0, successes: 0, failures: 0, exhausted: 0, pairInterruptions: 0, suspensions: 0, blockedCacheSaturations: 0, cacheRecoveryInvalidations: 0, retentionFailures: 0 };

  constructor({
    service,
    sessions,
    engine = null,
    gateway = null,
    maxPending = 1000,
    maxPairWaiters = 8,
    maxBlockedPairs = 20000,
    maxAttempts = 64,
    maxRecoveries = 16,
    settleTimeoutMs = 5000,
    id = randomUUID,
    now = null,
    timers = null
  } = {}) {
    if (currentDeadline()) throw unavailable();
    if (!service?.repository || typeof service.block !== 'function' || typeof service.report !== 'function' || typeof service.review !== 'function') {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    if (!sessions?.fences || typeof sessions.fences.fenceAccount !== 'function') {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    if (![maxPending, maxPairWaiters, maxBlockedPairs, maxAttempts, maxRecoveries, settleTimeoutMs].every(Number.isSafeInteger)
      || maxPending < 1 || maxPending > 5000
      || maxPairWaiters < 1 || maxPairWaiters > 64
      || maxBlockedPairs < 1 || maxBlockedPairs > 50000
      || maxAttempts < 1 || maxAttempts > 1000
      || maxRecoveries < 1 || maxRecoveries > 32
      || settleTimeoutMs < 1 || settleTimeoutMs > 60000
      || typeof id !== 'function') {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    if (engine !== null) SafetyCoordinator.#validateEngineInput(engine);
    if (gateway !== null) SafetyCoordinator.#validateGatewayInput(gateway);
    if (now !== null && typeof now !== 'function') {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    if (now === null && typeof service.repository.monotonicNow !== 'function') {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    if (timers !== null && !SafetyCoordinator.#validTimers(timers)) {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    const resolveTimers = timers ?? gateway?.timers ?? engine?.timers ?? service.repository?.timers ?? this.#defaultTimers;
    if (!SafetyCoordinator.#validTimers(resolveTimers)) {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    const resolveNow = now ?? (() => (this.engine?.now?.() ?? this.repository.monotonicNow()));
    SafetyCoordinator.#sampleClock(now ?? (() => (engine?.now?.() ?? service.repository.monotonicNow())));

    this.service = service;
    this.repository = service.repository;
    this.sessions = sessions;
    this.engine = engine;
    this.gateway = gateway;
    this.#nowOverride = now;
    this.#timersOverride = timers;
    this.maxPending = maxPending;
    this.maxPairWaiters = maxPairWaiters;
    this.maxBlockedPairs = maxBlockedPairs;
    this.maxAttempts = maxAttempts;
    this.maxRecoveries = maxRecoveries;
    this.settleTimeoutMs = settleTimeoutMs;
    this.id = id;
    this.now = resolveNow;
    this.timers = resolveTimers;
    this.#root = new AsyncResource('chatzy-safety-coordinator');

    const self = this;
    this.effects = Object.freeze({
      mode: 'coordinator',
      beginPair: input => self.#beginPair(input),
      afterBlock: input => self.#afterBlock(input),
      beginAccount: input => self.#beginAccount(input),
      afterSuspension: input => self.#afterSuspension(input)
    });
  }

  get handlesUncertainty() { return true; }

  static #sampleClock(fn) {
    let sample;
    try {
      sample = fn();
    } catch {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0) {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    return sample;
  }

  static #validTimers(value) {
    return typeof value?.setTimeout === 'function' && typeof value?.clearTimeout === 'function';
  }

  static #validateEngineInput(engine) {
    if (engine === null) return;
    if (typeof engine !== 'object' || (engine.now !== undefined && typeof engine.now !== 'function')) {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    if (engine.now !== undefined) SafetyCoordinator.#sampleClock(() => engine.now());
    if (engine.timers !== undefined && !SafetyCoordinator.#validTimers(engine.timers)) {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
  }

  static #validateGatewayInput(gateway) {
    if (gateway === null) return;
    if (typeof gateway !== 'object') {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    if (gateway.timers !== undefined && !SafetyCoordinator.#validTimers(gateway.timers)) {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
  }

  #resolveTimers(engine, gateway) {
    return this.#timersOverride ?? gateway?.timers ?? engine?.timers ?? this.repository?.timers ?? this.#defaultTimers;
  }

  bind({ engine = undefined, gateway = undefined } = {}) {
    if (engine !== undefined) SafetyCoordinator.#validateEngineInput(engine);
    if (gateway !== undefined) SafetyCoordinator.#validateGatewayInput(gateway);
    const nextEngine = engine === undefined ? this.engine : engine;
    const nextGateway = gateway === undefined ? this.gateway : gateway;
    const nextTimers = this.#resolveTimers(nextEngine, nextGateway);
    if (!SafetyCoordinator.#validTimers(nextTimers)) {
      throw unavailable('FOUNDATION_CONFIGURATION_INVALID');
    }
    if (this.#nowOverride === null && engine !== undefined) {
      SafetyCoordinator.#sampleClock(() => (nextEngine?.now?.() ?? this.repository.monotonicNow()));
    }
    this.engine = nextEngine;
    this.gateway = nextGateway;
    this.timers = nextTimers;
  }

  pairGuard(userA, userB) {
    try {
      if (this.#blockedCacheSaturated || this.#failClosed) return false;
      const { pairKey } = canonicalPair(userA, userB);
      return !this.#blockedPairs.has(pairKey) && !this.#activePairs.has(pairKey) && !this.#unresolvedPairs.has(pairKey);
    } catch { return false; }
  }

  pairPending(userA, userB) {
    try {
      const { pairKey } = canonicalPair(userA, userB);
      const active = this.#activePairs.get(pairKey);
      return Boolean((active && !active.afterCommitted) || this.#unresolvedPairs.has(pairKey));
    } catch { return true; }
  }

  #totalCapacityUsed() {
    return this.#pendingOps.size + this.#activeReservations.size;
  }

  #reserveCapacity(kind, key) {
    if (this.#totalCapacityUsed() >= this.maxPending) fail('BUSY', 503);
    const token = { kind, key, converted: false, released: false };
    this.#activeReservations.add(token);
    return token;
  }

  #releaseCapacity(token) {
    if (!token || token.converted || token.released) return;
    token.released = true;
    this.#activeReservations.delete(token);
  }

  #bumpPairState() {
    this.#pairStateRevision++;
  }

  #commitPendingOp(opKey, record, targetMap, targetKey, reservation = null) {
    if (this.#pendingOps.has(opKey)) {
      if (reservation && !reservation.converted && !reservation.released) {
        reservation.released = true;
        this.#activeReservations.delete(reservation);
      }
      if (targetMap === this.#unresolvedPairs) this.#bumpPairState();
      return { accepted: true, record: this.#pendingOps.get(opKey) };
    }
    if (reservation && !reservation.converted && !reservation.released) {
      reservation.converted = true;
      this.#activeReservations.delete(reservation);
    } else if (this.#totalCapacityUsed() >= this.maxPending) {
      return { accepted: false, record: null };
    }
    targetMap.set(targetKey, record);
    this.#pendingOps.set(opKey, record);
    if (targetMap === this.#unresolvedPairs) this.#bumpPairState();
    return { accepted: true, record };
  }

  #triggerSystemFailClosed() {
    this.#failClosed = true;
    this.#blockedCacheSaturated = true;
    this.#diagnostics.retentionFailures++;
    this.#bumpPairState();
    try { this.engine?.shutdown?.(); } catch {}
  }

  #addBlockedPair(pairKey) {
    this.#bumpPairState();
    const [a, b] = pairKey.split(':');
    const tracked = Boolean(this.engine?.state?.account?.(a) || this.engine?.state?.account?.(b));
    if (this.#blockedPairs.has(pairKey)) {
      if (tracked && !this.#blockedPairs.get(pairKey)) this.#blockedPairs.set(pairKey, true);
      return;
    }
    if (this.#blockedPairs.size >= this.maxBlockedPairs) {
      this.#blockedCacheSaturated = true;
      this.#diagnostics.blockedCacheSaturations++;
      if (!tracked) {
        // Overflow discarded a disconnected block that cannot be re-queried synchronously from online accounts.
        this.#untrackedOverflow = true;
      }
      return;
    }
    this.#blockedPairs.set(pairKey, tracked);
  }

  async #acquireSlot(locks, key, budget) {
    let queue = locks.get(key);
    if (!queue) {
      queue = { busy: false, waiters: [] };
      locks.set(key, queue);
    }
    if (!queue.busy) {
      queue.busy = true;
      return () => this.#releaseSlot(locks, key, queue);
    }
    if (queue.waiters.length >= this.maxPairWaiters) fail('BUSY', 503);
    if (!budget) fail('BUSY', 503);
    budget.check();
    await new Promise((resolve, reject) => {
      let settled = false;
      const entry = {
        resolve: () => { if (!settled) { settled = true; unsub?.(); resolve(); } },
        reject: err => { if (!settled) { settled = true; unsub?.(); reject(err); } }
      };
      const unsub = budget.subscribe(err => {
        if (settled) return;
        const idx = queue.waiters.indexOf(entry);
        if (idx >= 0) queue.waiters.splice(idx, 1);
        if (!queue.busy && !queue.waiters.length && locks.get(key) === queue) locks.delete(key);
        entry.reject(err);
      });
      queue.waiters.push(entry);
    });
    try { budget.check(); }
    catch (err) { this.#releaseSlot(locks, key, queue); throw err; }
    return () => this.#releaseSlot(locks, key, queue);
  }

  #releaseSlot(locks, key, queue) {
    const next = queue.waiters.shift();
    if (next) {
      next.resolve();
      return;
    }
    queue.busy = false;
    if (locks.get(key) === queue) locks.delete(key);
  }

  async #beginPair({ actor, matchId, counterpartId }) {
    if (this.#closed || this.#failClosed) fail('SERVICE_UNAVAILABLE', 503);
    actorContext(actor); uuid(matchId); uuid(counterpartId);
    const budget = currentDeadline();
    budget?.check();
    const { left, right, pairKey } = canonicalPair(actor.userId, counterpartId);
    if (this.#unresolvedPairs.has(pairKey)) throw unavailable('WRITE_OUTCOME_UNKNOWN', { gateKey: `block:${pairKey}`, gateKind: 'block', outcome: 'UNKNOWN' });

    const inherited = activeDispatch.getStore()?.reservation ?? null;
    const ownsRes = !(inherited && !inherited.released && !inherited.converted && inherited.kind === 'block');
    if (ownsRes && this.#totalCapacityUsed() >= this.maxPending) fail('BUSY', 503);

    const releaseLock = await this.#acquireSlot(this.#pairLocks, pairKey, budget);
    let handedOff = false;
    let res = ownsRes ? null : inherited;
    try {
      budget?.check();
      if (this.#closed || this.#failClosed) fail('SERVICE_UNAVAILABLE', 503);
      if (this.#unresolvedPairs.has(pairKey)) throw unavailable('WRITE_OUTCOME_UNKNOWN', { gateKey: `block:${pairKey}`, gateKind: 'block', outcome: 'UNKNOWN' });
      if (ownsRes) res = this.#reserveCapacity('block', `block:${pairKey}`);

      const tokenId = ++this.#sequence;
      const interrupted = this.engine ? this.engine.fencePair(left, right, { initiator: actor.userId, reason: 'blocked', release: false }) : { interrupted: false, alreadyEnding: false, matchId: null };
      if (interrupted?.interrupted) this.#diagnostics.pairInterruptions++;

      const state = {
        tokenId,
        pairKey,
        left,
        right,
        matchId,
        blockerId: actor.userId,
        blockedId: counterpartId,
        actorSessionId: actor.sessionId,
        affectedJobId: interrupted?.matchId ?? null,
        afterCommitted: false,
        settled: false,
        reservation: res,
        ownsReservation: ownsRes,
        releaseLock
      };
      this.#activePairs.set(pairKey, state);
      this.#bumpPairState();
      handedOff = true;

      const isCurrent = () => this.#activePairs.get(pairKey) === state;
      const cleanupSlot = () => {
        if (state.settled) return;
        state.settled = true;
        if (isCurrent()) {
          this.#activePairs.delete(pairKey);
          this.#bumpPairState();
        }
        if (state.ownsReservation) this.#releaseCapacity(state.reservation);
        state.releaseLock();
      };

      return {
        state,
        complete: async () => {
          if (state.afterCommitted) { cleanupSlot(); return; }
          this.#addBlockedPair(pairKey);
          if (isCurrent()) {
            this.#activePairs.delete(pairKey);
            this.#bumpPairState();
          }
          if (state.affectedJobId) this.engine?.wakeJob?.(state.affectedJobId);
          cleanupSlot();
        },
        rollback: async () => {
          // Only definitive rollback clears the pair gate without adding to #blockedPairs.
          if (isCurrent()) {
            this.#activePairs.delete(pairKey);
            this.#bumpPairState();
          }
          if (state.affectedJobId) this.engine?.wakeJob?.(state.affectedJobId);
          cleanupSlot();
        },
        unknown: async operation => {
          const op = operation && typeof operation === 'object' ? operation : {};
          const opKey = `block:${pairKey}`;
          const opMatchId = isUuid(op.matchId) ? op.matchId : matchId;
          const opBlockerId = isUuid(op.blockerId) ? op.blockerId : actor.userId;
          const opBlockedId = isUuid(op.blockedId) ? op.blockedId : counterpartId;
          const opActorId = isUuid(op.actorId) ? op.actorId : actor.userId;
          const opActorSessionId = op.actorSessionId == null ? actor.sessionId : (isUuid(op.actorSessionId) ? op.actorSessionId : null);
          const validMeta = opBlockerId !== opBlockedId
            && canonicalPair(opBlockerId, opBlockedId).pairKey === pairKey
            && opActorSessionId !== null;

          if (state.afterCommitted) this.#addBlockedPair(pairKey);
          if (isCurrent()) this.#activePairs.delete(pairKey);
          this.#bumpPairState();
          state.settled = true;
          state.releaseLock();

          if (!validMeta) {
            if (state.ownsReservation) this.#releaseCapacity(state.reservation);
            this.#triggerSystemFailClosed();
            throw unavailable('SERVICE_UNAVAILABLE', { gateKind: 'block', systemFailClosed: true });
          }

          const record = {
            opKey,
            gateKey: opKey,
            kind: 'block',
            pairKey,
            left,
            right,
            matchId: opMatchId,
            blockerId: opBlockerId,
            blockedId: opBlockedId,
            actorId: opActorId,
            actorSessionId: opActorSessionId,
            affectedJobId: state.affectedJobId,
            attempts: 0,
            failures: 0,
            due: 0,
            exhausted: false
          };
          const committed = this.#commitPendingOp(opKey, record, this.#unresolvedPairs, pairKey, state.reservation);
          if (!committed.accepted) {
            this.#addBlockedPair(pairKey);
            this.#triggerSystemFailClosed();
            throw unavailable('SERVICE_UNAVAILABLE', { gateKind: 'block', systemFailClosed: true });
          }
        }
      };
    } catch (error) {
      if (!handedOff) {
        if (ownsRes && res) this.#releaseCapacity(res);
        releaseLock();
      }
      throw error;
    }
  }

  async #afterBlock({ actor, matchId, counterpartId }) {
    const budget = currentDeadline();
    budget?.check();
    const { pairKey } = canonicalPair(actor.userId, counterpartId);
    const state = this.#activePairs.get(pairKey);
    // 1. Preserve durable block in memory BEFORE lifting pairPending so pairGuard never permits re-selection.
    this.#addBlockedPair(pairKey);
    // 2. Lift pairPending (state.afterCommitted) BEFORE waiting on engine abort/end recovery so #abortWork never deadlocks,
    //    while keeping capacity reservation held until complete()/unknown()/execute() finishes.
    if (state) {
      state.afterCommitted = true;
    }
    const jobId = state?.affectedJobId ?? null;
    if (this.engine && jobId) {
      this.engine.wakeJob(jobId);
      if (budget) await this.engine.waitJob(jobId, budget);
    }
    this.gateway?.clearSafetyRecovery?.({ kind: 'block', userId: actor.userId, matchId });
  }

  async #beginAccount({ actor, subjectId, operationId }) {
    if (this.#closed || this.#failClosed) fail('SERVICE_UNAVAILABLE', 503);
    actorContext(actor); uuid(subjectId); uuid(operationId);
    const budget = currentDeadline();
    budget?.check();
    const inherited = activeDispatch.getStore()?.reservation ?? null;
    const ownsRes = !(inherited && !inherited.released && !inherited.converted && inherited.kind === 'review');
    const res = ownsRes ? this.#reserveCapacity('account', `review:${operationId}`) : inherited;

    let fence;
    try { fence = this.sessions.fences.fenceAccount(subjectId); }
    catch (err) {
      if (ownsRes) this.#releaseCapacity(res);
      throw err;
    }
    const generation = fence.generation;
    const tokenId = ++this.#sequence;
    const record = {
      tokenId,
      opId: operationId,
      subjectId,
      generation,
      fence,
      reservation: res,
      ownsReservation: ownsRes,
      reportId: null,
      expectedReviewVersion: null,
      settled: false,
      afterCommitted: false
    };
    this.#accountGenerations.set(subjectId, generation);
    this.#activeAccounts.set(operationId, record);

    const releaseMatchingFence = () => {
      if (this.#accountGenerations.get(subjectId) !== generation) return false;
      this.#accountGenerations.delete(subjectId);
      return fence.release();
    };

    const cleanup = () => {
      if (record.settled) return;
      record.settled = true;
      if (this.#activeAccounts.get(operationId) === record) this.#activeAccounts.delete(operationId);
      if (record.ownsReservation) this.#releaseCapacity(record.reservation);
    };

    return {
      record,
      complete: async () => {
        if (this.#activeAccounts.get(operationId) === record) this.#activeAccounts.delete(operationId);
        // Disconnect must already be done by afterSuspension; fallback defense in depth before releasing fence capacity.
        this.#disconnectSubject(subjectId);
        releaseMatchingFence();
        cleanup();
      },
      rollback: async () => {
        if (this.#activeAccounts.get(operationId) === record) this.#activeAccounts.delete(operationId);
        record.settled = true;
        // Stale completion after a newer fence generation must never release the newer fence.
        if (this.#accountGenerations.get(subjectId) !== generation) {
          if (record.ownsReservation) this.#releaseCapacity(record.reservation);
          return;
        }
        let status = null;
        try {
          status = await this.#verifyDurableSubjectStatus(subjectId);
        } catch {
          // Could not durably confirm safe status (e.g. deadline expired or DB unreachable): keep fence fail-closed for reconciliation.
          const opKey = `account-rollback:${subjectId}:${operationId}`;
          const opRecord = {
            opKey,
            gateKey: opKey,
            kind: 'account-status',
            subjectId,
            operationId,
            generation,
            fence,
            attempts: 0,
            failures: 0,
            due: 0,
            exhausted: false
          };
          const committed = this.#commitPendingOp(opKey, opRecord, this.#unresolvedReviews, opKey, record.reservation);
          if (!committed.accepted) this.#triggerSystemFailClosed();
          return;
        }
        if (record.ownsReservation) this.#releaseCapacity(record.reservation);
        if (this.#accountGenerations.get(subjectId) !== generation) return;
        if (status === 'DISABLED') {
          this.#disconnectSubject(subjectId);
          releaseMatchingFence();
        } else {
          releaseMatchingFence();
        }
      },
      unknown: async operation => {
        if (this.#activeAccounts.get(operationId) === record) this.#activeAccounts.delete(operationId);
        record.settled = true;
        const op = operation && typeof operation === 'object' ? operation : {};
        const opKey = `review:${op.reportId ?? 'unknown'}:${op.operationId ?? operationId}`;
        const opRecord = {
          opKey,
          gateKey: opKey,
          kind: 'review',
          suspension: true,
          subjectId,
          reportId: op.reportId ?? null,
          operationId: op.operationId ?? operationId,
          expectedReviewVersion: op.expectedReviewVersion ?? null,
          actorId: op.actorId ?? actor.userId,
          actorSessionId: op.actorSessionId ?? actor.sessionId,
          committed: record.afterCommitted,
          generation,
          fence,
          attempts: 0,
          failures: 0,
          due: 0,
          exhausted: false
        };
        if (record.afterCommitted) {
          try { this.#disconnectSubject(subjectId); } catch {}
        }
        const committed = this.#commitPendingOp(opKey, opRecord, this.#unresolvedReviews, opKey, record.reservation);
        if (!committed.accepted) {
          this.#triggerSystemFailClosed();
          throw unavailable('SERVICE_UNAVAILABLE', { gateKind: 'review', systemFailClosed: true });
        }
      }
    };
  }

  #disconnectSubject(subjectId) {
    this.gateway?.disconnectAccount?.(subjectId, 'account_suspended');
    if (this.engine?.state?.connectionsFor) {
      for (const cid of [...this.engine.state.connectionsFor(subjectId)]) {
        this.engine.disconnect(cid, 'account_suspended');
      }
    }
  }

  async #afterSuspension({ subjectId, result }) {
    const budget = currentDeadline();
    budget?.check();
    this.#diagnostics.suspensions++;
    if (result?.operationId) {
      const rec = this.#activeAccounts.get(result.operationId);
      if (rec) rec.afterCommitted = true;
    }
    this.#disconnectSubject(subjectId);
    if (this.engine && budget) {
      await this.engine.waitAccountJobs(subjectId, budget);
    }
    budget?.check();
    if (this.engine?.state?.connectionsFor?.(subjectId).length) {
      this.#disconnectSubject(subjectId);
    }
  }

  async #verifyDurableSubjectStatus(subjectId) {
    const row = await this.repository.transaction('critical-maintenance', { kind: 'read-account-status', userId: subjectId }, async tx => {
      const users = await this.repository.lockUsers(tx, [subjectId]);
      return users.get(subjectId) || null;
    });
    return row?.status === 'active' ? 'ACTIVE' : 'DISABLED';
  }

  async execute({ event, requestId, matchId, category, actor, parent, valid } = {}) {
    if (this.#closed || this.#failClosed) fail('SERVICE_UNAVAILABLE', 503);
    actorContext(actor); uuid(requestId); uuid(matchId);
    const parentBudget = parent ?? currentDeadline();
    parentBudget?.check();

    if (event === 'safety:block') {
      const res = this.#reserveCapacity('block', null);
      const retainFromBlockError = error => {
        const op = error?.details?.operation;
        if (op?.blockerId && op?.blockedId && isUuid(op.blockerId) && isUuid(op.blockedId) && op.blockerId !== op.blockedId) {
          const { left, right, pairKey } = canonicalPair(op.blockerId, op.blockedId);
          const gateKey = `block:${pairKey}`;
          const existing = this.#pendingOps.get(gateKey);
          if (!existing) {
            const record = {
              opKey: gateKey,
              gateKey,
              kind: 'block',
              pairKey,
              left,
              right,
              matchId: isUuid(op.matchId) ? op.matchId : matchId,
              blockerId: op.blockerId,
              blockedId: op.blockedId,
              actorId: isUuid(op.actorId) ? op.actorId : actor.userId,
              actorSessionId: op.actorSessionId == null ? actor.sessionId : (isUuid(op.actorSessionId) ? op.actorSessionId : actor.sessionId),
              affectedJobId: null,
              attempts: 0,
              failures: 0,
              due: 0,
              exhausted: false
            };
            const committed = this.#commitPendingOp(gateKey, record, this.#unresolvedPairs, pairKey, res);
            if (!committed.accepted) {
              this.#addBlockedPair(pairKey);
              this.#triggerSystemFailClosed();
            }
          } else {
            this.#releaseCapacity(res);
          }
          error.details = { ...error.details, gateKind: 'block', gateKey };
          return true;
        }
        return false;
      };
      const run = activeDispatch.run({ reservation: res }, () => this.repository.withDeadline({
        ...(valid ? { valid } : {}),
        onCompletionError: completionError => { retainFromBlockError(completionError); }
      }, async budget => {
        budget.check();
        return this.service.block(actor, matchId);
      }));
      run.catch(noop);
      this.#inFlight.add(run);
      try {
        return await run;
      } catch (error) {
        if (isUncertain(error)) {
          const retained = retainFromBlockError(error);
          if (!retained && res && !res.converted && !res.released) {
            // No valid blockerId/blockedId operation metadata: cannot fabricate pair gate -> fail closed system-wide.
            this.#releaseCapacity(res);
            this.#triggerSystemFailClosed();
          }
        }
        throw error;
      } finally {
        this.#inFlight.delete(run);
        this.#releaseCapacity(res);
        this.#finishRoot();
      }
    }

    if (event !== 'safety:report') fail('INVALID_PAYLOAD');
    const reportGateKey = `report:${actor.userId}:${matchId}`;
    if (this.#unresolvedReports.has(reportGateKey)) {
      const existing = this.#unresolvedReports.get(reportGateKey);
      throw unavailable('WRITE_OUTCOME_UNKNOWN', { gateKey: reportGateKey, gateKind: 'report', operation: { kind: 'report', reportId: existing.reportId, matchId, reporterId: actor.userId, subjectId: existing.subjectId, actorId: actor.userId, actorSessionId: actor.sessionId }, outcome: 'UNKNOWN' });
    }
    if (this.#totalCapacityUsed() >= this.maxPending) fail('BUSY', 503);

    const releaseLock = await this.#acquireSlot(this.#reportLocks, reportGateKey, parentBudget);
    let active = null;
    let res = null;
    try {
      // Recheck deadline, actor/socket validity, shutdown, unresolved gate, and capacity AFTER mutex acquisition.
      parentBudget?.check();
      if (valid && valid() !== true) throw unavailable('SERVICE_UNAVAILABLE');
      if (this.#closed || this.#failClosed) fail('SERVICE_UNAVAILABLE', 503);
      if (this.#unresolvedReports.has(reportGateKey)) {
        const existing = this.#unresolvedReports.get(reportGateKey);
        throw unavailable('WRITE_OUTCOME_UNKNOWN', {
          gateKey: reportGateKey,
          gateKind: 'report',
          operation: {
            kind: 'report',
            reportId: existing.reportId,
            matchId,
            reporterId: actor.userId,
            subjectId: existing.subjectId,
            actorId: actor.userId,
            actorSessionId: actor.sessionId
          },
          outcome: 'UNKNOWN'
        });
      }
      res = this.#reserveCapacity('report', reportGateKey);

      const reportId = this.id();
      active = { reportId, matchId, reporterId: actor.userId, actorSessionId: actor.sessionId, category, requestId, reservation: res };
      this.#activeReports.set(reportGateKey, active);

      const retainReport = error => {
        const op = error?.details?.operation ?? {
          kind: 'report',
          reportId,
          matchId,
          reporterId: actor.userId,
          subjectId: null,
          actorId: actor.userId,
          actorSessionId: actor.sessionId
        };
        const record = {
          opKey: reportGateKey,
          gateKey: reportGateKey,
          kind: 'report',
          reportId,
          matchId: isUuid(op.matchId) ? op.matchId : matchId,
          reporterId: isUuid(op.reporterId) ? op.reporterId : actor.userId,
          subjectId: isUuid(op.subjectId) ? op.subjectId : null,
          actorId: isUuid(op.actorId) ? op.actorId : actor.userId,
          actorSessionId: isUuid(op.actorSessionId) ? op.actorSessionId : actor.sessionId,
          category,
          requestId,
          attempts: 0,
          failures: 0,
          due: 0,
          exhausted: false
        };
        const committed = this.#commitPendingOp(reportGateKey, record, this.#unresolvedReports, reportGateKey, res);
        if (!committed.accepted) {
          this.#triggerSystemFailClosed();
          return null;
        }
        return committed.record;
      };

      const p = this.repository.withDeadline({
        ...(valid ? { valid } : {}),
        onCompletionError: completionError => {
          const record = retainReport(completionError);
          if (record) {
            completionError.details = { ...completionError.details, gateKind: 'report', gateKey: reportGateKey, operation: { ...completionError.details?.operation, reportId: record.reportId } };
          }
        }
      }, async budget => {
        budget.check();
        return this.service.report(actor, matchId, category, { reportId });
      });

      p.catch(noop);
      this.#inFlight.add(p);
      try {
        return await p;
      } catch (error) {
        if (isUncertain(error)) {
          const record = retainReport(error);
          if (record) {
            error.details = { ...error.details, gateKind: 'report', gateKey: reportGateKey, operation: { ...error.details?.operation, reportId: record.reportId } };
          }
        }
        throw error;
      } finally {
        this.#inFlight.delete(p);
      }
    } finally {
      if (active && this.#activeReports.get(reportGateKey) === active) this.#activeReports.delete(reportGateKey);
      this.#releaseCapacity(res);
      releaseLock();
      this.#finishRoot();
    }
  }

  async review(actor, reportId, request) {
    if (this.#closed || this.#failClosed) fail('SERVICE_UNAVAILABLE', 503);
    const res = this.#reserveCapacity('review', reportId);
    const p = activeDispatch.run({ reservation: res }, () => this.service.review(actor, reportId, request));
    p.catch(noop);
    this.#inFlight.add(p);
    try {
      return await p;
    } catch (error) {
      if (isUncertain(error) && request?.resolution !== 'account_suspended') {
        const op = error.details?.operation ?? {
          kind: 'review',
          reportId,
          operationId: request?.operationId,
          expectedReviewVersion: request?.expectedReviewVersion,
          actorId: actor?.userId,
          actorSessionId: actor?.sessionId
        };
        const opKey = `review:${op.reportId}:${op.operationId}`;
        const record = {
          opKey,
          gateKey: opKey,
          kind: 'review',
          suspension: false,
          subjectId: null,
          reportId: op.reportId,
          operationId: op.operationId,
          expectedReviewVersion: op.expectedReviewVersion,
          actorId: op.actorId,
          actorSessionId: op.actorSessionId,
          attempts: 0,
          failures: 0,
          due: 0,
          exhausted: false
        };
        const committed = this.#commitPendingOp(opKey, record, this.#unresolvedReviews, opKey, res);
        if (!committed.accepted) this.#triggerSystemFailClosed();
      }
      throw error;
    } finally {
      this.#inFlight.delete(p);
      this.#releaseCapacity(res);
      this.#finishRoot();
    }
  }

  retainUncertain({ event, actor, identity, payload, error } = {}) {
    const userId = identity?.userId ?? actor?.userId;
    const matchId = payload?.matchId;
    const actorSessionId = identity?.sessionId ?? actor?.sessionId ?? null;
    if (!isUuid(userId) || !isUuid(matchId) || (actorSessionId !== null && !isUuid(actorSessionId))) {
      this.#triggerSystemFailClosed();
      return { accepted: false, systemFailClosed: true, fenceAccount: false };
    }

    if (event === 'safety:report') {
      const gateKey = `report:${userId}:${matchId}`;
      const existing = this.#pendingOps.get(gateKey);
      if (existing) {
        return { accepted: true, gateKey, reportId: existing.reportId, fenceAccount: false };
      }
      const active = this.#activeReports.get(gateKey);
      const op = error?.details?.operation;
      if (op !== undefined) {
        if (!op || typeof op !== 'object' || (op.kind !== undefined && op.kind !== 'report')) {
          this.#triggerSystemFailClosed();
          return { accepted: false, systemFailClosed: true, fenceAccount: false };
        }
        if ((op.matchId !== undefined && op.matchId !== matchId) || (op.reporterId !== undefined && op.reporterId !== userId)) {
          this.#triggerSystemFailClosed();
          return { accepted: false, systemFailClosed: true, fenceAccount: false };
        }
        if (op.subjectId != null && (!isUuid(op.subjectId) || op.subjectId === userId)) {
          this.#triggerSystemFailClosed();
          return { accepted: false, systemFailClosed: true, fenceAccount: false };
        }
        if (op.reportId !== undefined && !isUuid(op.reportId)) {
          this.#triggerSystemFailClosed();
          return { accepted: false, systemFailClosed: true, fenceAccount: false };
        }
        if (active?.reportId && op.reportId && active.reportId !== op.reportId) {
          this.#triggerSystemFailClosed();
          return { accepted: false, systemFailClosed: true, fenceAccount: false };
        }
      }
      // Never invent a substitute reportId for an unknown database operation.
      const reportId = (active && isUuid(active.reportId)) ? active.reportId : (op?.kind === 'report' && isUuid(op.reportId) ? op.reportId : null);
      if (!reportId) {
        this.#triggerSystemFailClosed();
        return { accepted: false, systemFailClosed: true, fenceAccount: false };
      }
      const record = {
        opKey: gateKey,
        gateKey,
        kind: 'report',
        reportId,
        matchId,
        reporterId: userId,
        subjectId: op?.subjectId ?? null,
        actorId: userId,
        actorSessionId,
        category: payload.category ?? null,
        requestId: payload.requestId ?? null,
        attempts: 0,
        failures: 0,
        due: 0,
        exhausted: false
      };
      const committed = this.#commitPendingOp(gateKey, record, this.#unresolvedReports, gateKey, active?.reservation ?? null);
      if (!committed.accepted) {
        this.#triggerSystemFailClosed();
        return { accepted: false, systemFailClosed: true, fenceAccount: false };
      }
      return { accepted: true, gateKey, reportId: committed.record.reportId, fenceAccount: false };
    }

    if (event === 'safety:block') {
      const op = error?.details?.operation;
      if (!op || typeof op !== 'object' || (op.kind !== undefined && op.kind !== 'block')
        || !isUuid(op.blockerId) || !isUuid(op.blockedId) || op.blockerId === op.blockedId
        || op.blockerId !== userId || (op.matchId !== undefined && op.matchId !== matchId)) {
        this.#triggerSystemFailClosed();
        return { accepted: false, systemFailClosed: true, fenceAccount: false };
      }
      const { left, right, pairKey } = canonicalPair(op.blockerId, op.blockedId);
      const gateKey = `block:${pairKey}`;
      const existing = this.#pendingOps.get(gateKey);
      if (existing) {
        return { accepted: true, gateKey, reportId: null, fenceAccount: false };
      }
      const activePair = this.#activePairs.get(pairKey);
      const record = {
        opKey: gateKey,
        gateKey,
        kind: 'block',
        pairKey,
        left,
        right,
        matchId,
        blockerId: op.blockerId,
        blockedId: op.blockedId,
        actorId: userId,
        actorSessionId,
        affectedJobId: activePair?.affectedJobId ?? null,
        attempts: 0,
        failures: 0,
        due: 0,
        exhausted: false
      };
      const committed = this.#commitPendingOp(gateKey, record, this.#unresolvedPairs, pairKey, activePair?.reservation ?? null);
      if (!committed.accepted) {
        this.#addBlockedPair(pairKey);
        this.#triggerSystemFailClosed();
        return { accepted: false, systemFailClosed: true, fenceAccount: false };
      }
      return { accepted: true, gateKey, reportId: null, fenceAccount: false };
    }

    this.#triggerSystemFailClosed();
    return { accepted: false, systemFailClosed: true, fenceAccount: false };
  }

  #recordFailure(record) {
    record.failures++;
    record.due = this.now() + Math.min(30000, 1000 * 2 ** Math.min(5, record.failures - 1));
    this.#diagnostics.failures++;
    if (record.attempts >= this.maxAttempts && !record.exhausted) {
      record.exhausted = true;
      this.#diagnostics.exhausted++;
    }
  }

  async #reconcileBlock(record) {
    uuid(record.matchId);
    uuid(record.blockerId);
    uuid(record.blockedId);
    if (record.blockerId === record.blockedId) fail('INVALID_PAYLOAD');
    const canonical = canonicalPair(record.blockerId, record.blockedId).pairKey;
    if (record.pairKey !== canonical) fail('INVALID_PAYLOAD');
    uuid(record.actorId);
    if (record.actorSessionId != null) uuid(record.actorSessionId);

    const res = await this.repository.reconcileSafety({
      kind: 'block',
      matchId: record.matchId,
      blockerId: record.blockerId,
      blockedId: record.blockedId,
      actorId: record.actorId,
      actorSessionId: record.actorSessionId
    });
    if (!res || !['PRESENT', 'ABSENT'].includes(res.outcome)) fail('SERVICE_UNAVAILABLE', 503);
    if (res.outcome === 'PRESENT') {
      this.#addBlockedPair(record.pairKey);
    }
    this.#unresolvedPairs.delete(record.pairKey);
    this.#pendingOps.delete(record.opKey);
    this.#bumpPairState();
    if (record.affectedJobId) this.engine?.wakeJob?.(record.affectedJobId);
    this.gateway?.clearSafetyRecovery?.({ kind: 'block', userId: record.blockerId, matchId: record.matchId });
    return true;
  }

  async #reconcileReport(record) {
    uuid(record.reportId);
    uuid(record.matchId);
    uuid(record.reporterId);
    uuid(record.actorId);
    if (record.actorSessionId != null) uuid(record.actorSessionId);
    if (record.subjectId != null) {
      uuid(record.subjectId);
      if (record.subjectId === record.reporterId) fail('INVALID_PAYLOAD');
    }

    let subjectId = record.subjectId;
    if (!subjectId) {
      const m = await this.repository.getMatch(record.matchId);
      if (!m) fail('MATCH_NOT_FOUND', 404);
      if (![m.user_a_id, m.user_b_id].includes(record.reporterId)) fail('INVALID_PAYLOAD');
      subjectId = [m.user_a_id, m.user_b_id].find(id => id !== record.reporterId) ?? null;
      if (!isUuid(subjectId) || subjectId === record.reporterId) fail('INVALID_PAYLOAD');
      record.subjectId = subjectId;
    }
    const res = await this.repository.reconcileSafety({
      kind: 'report',
      reportId: record.reportId,
      matchId: record.matchId,
      reporterId: record.reporterId,
      subjectId,
      actorId: record.actorId,
      actorSessionId: record.actorSessionId
    });
    if (!res || !['PRESENT', 'ABSENT'].includes(res.outcome)) fail('SERVICE_UNAVAILABLE', 503);
    if (res.outcome === 'PRESENT' && res.report && (!isUuid(res.report.reportId) || res.report.matchId !== record.matchId)) {
      fail('ENGINE_HISTORY_INVALID', 503);
    }
    this.#unresolvedReports.delete(record.opKey);
    this.#pendingOps.delete(record.opKey);
    this.gateway?.clearSafetyRecovery?.({ kind: 'report', userId: record.reporterId, matchId: record.matchId });
    return true;
  }

  async #reconcileReview(record) {
    if (record.kind === 'account-status') {
      uuid(record.subjectId);
      const status = await this.#verifyDurableSubjectStatus(record.subjectId);
      if (status === 'DISABLED') this.#disconnectSubject(record.subjectId);
      if (this.#accountGenerations.get(record.subjectId) === record.generation) {
        this.#accountGenerations.delete(record.subjectId);
        record.fence?.release();
      }
      this.#unresolvedReviews.delete(record.opKey);
      this.#pendingOps.delete(record.opKey);
      return true;
    }
    uuid(record.reportId);
    uuid(record.operationId);
    integer(record.expectedReviewVersion, 0, Number.MAX_SAFE_INTEGER - 1);
    if (record.actorId != null) uuid(record.actorId);
    if (record.actorSessionId != null) uuid(record.actorSessionId);

    const res = await this.repository.reconcileSafety({
      kind: 'review',
      reportId: record.reportId,
      operationId: record.operationId,
      expectedReviewVersion: record.expectedReviewVersion,
      actorId: record.actorId,
      actorSessionId: record.actorSessionId
    });
    if (!res || !['PRESENT', 'ABSENT', 'SUPERSEDED'].includes(res.outcome)) fail('SERVICE_UNAVAILABLE', 503);
    if (record.suspension && record.subjectId) {
      let status = res.outcome === 'PRESENT' ? 'DISABLED' : null;
      if (res.outcome === 'SUPERSEDED' || res.outcome === 'ABSENT') {
        status = await this.#verifyDurableSubjectStatus(record.subjectId);
      }
      if (status === 'DISABLED') {
        this.#disconnectSubject(record.subjectId);
        if (this.engine && !this.#closed) {
          await this.repository.withDeadline({}, budget => this.engine.waitAccountJobs(record.subjectId, budget));
        }
      }
      if (this.#accountGenerations.get(record.subjectId) === record.generation) {
        this.#accountGenerations.delete(record.subjectId);
        record.fence?.release();
      }
    }
    this.#unresolvedReviews.delete(record.opKey);
    this.#pendingOps.delete(record.opKey);
    return true;
  }

  #quiescentEngineForCache() {
    if (!this.engine?.state || !this.engine?.reader) return null;
    if (this.#activePairs.size > 0 || this.#unresolvedPairs.size > 0) return null;
    const eg = this.engine.gauges();
    if (eg.queued > 0 || eg.held > 0 || eg.jobs > 0 || eg.matches > 0 || eg.selectionPending > 0 || eg.commands > 0) return null;
    const onlineIds = new Set();
    for (const cid of this.engine.state.allConnections()) {
      const conn = this.engine.state.connection(cid);
      if (conn?.userId) onlineIds.add(conn.userId);
    }
    // Wait until all offline retained accounts (beyond currently online connections) are swept so no stale in-memory partner remains.
    if (eg.accounts !== onlineIds.size) return null;
    return { onlineIds: [...onlineIds].sort(), onlineSet: onlineIds, expectedAccounts: eg.accounts };
  }

  async recoverBlockedCache() {
    if (!this.#blockedCacheSaturated) return { recovered: true, saturated: false, stale: false, activeBlocked: this.#blockedPairs.size };
    if (this.#closed || this.#failClosed || this.#untrackedOverflow) {
      return { recovered: false, saturated: true, stale: false, activeBlocked: this.#blockedPairs.size };
    }
    const snapshot = this.#quiescentEngineForCache();
    if (!snapshot) return { recovered: false, saturated: true, stale: false, activeBlocked: this.#blockedPairs.size };
    if (snapshot.onlineIds.length > 100) return { recovered: false, saturated: true, stale: false, activeBlocked: this.#blockedPairs.size };

    const startRevision = this.#pairStateRevision;
    const freshBlocked = new Map();

    // Preserve historical disconnected entries stored before saturation and any already-learned entry touching active accounts.
    for (const [key, tracked] of this.#blockedPairs) {
      const [a, b] = key.split(':');
      if (snapshot.onlineSet.has(a) || snapshot.onlineSet.has(b)) {
        freshBlocked.set(key, true);
      } else if (!tracked) {
        freshBlocked.set(key, false);
      }
      if (freshBlocked.size > this.maxBlockedPairs) {
        return { recovered: false, saturated: true, stale: false, activeBlocked: freshBlocked.size };
      }
    }

    try {
      for (let i = 0; i + 1 < snapshot.onlineIds.length; i++) {
        const anchor = snapshot.onlineIds[i];
        const candidates = snapshot.onlineIds.slice(i + 1);
        const blocked = await this.engine.reader.blocks(anchor, candidates);
        if (this.#pairStateRevision !== startRevision) {
          this.#diagnostics.cacheRecoveryInvalidations++;
          return { recovered: false, saturated: true, stale: true, activeBlocked: this.#blockedPairs.size };
        }
        for (const other of blocked) {
          freshBlocked.set(canonicalPair(anchor, other).pairKey, true);
          if (freshBlocked.size > this.maxBlockedPairs) {
            return { recovered: false, saturated: true, stale: false, activeBlocked: freshBlocked.size };
          }
        }
      }
    } catch {
      return { recovered: false, saturated: true, stale: this.#pairStateRevision !== startRevision, activeBlocked: this.#blockedPairs.size };
    }

    const post = this.#quiescentEngineForCache();
    if (this.#pairStateRevision !== startRevision) {
      this.#diagnostics.cacheRecoveryInvalidations++;
      return { recovered: false, saturated: true, stale: true, activeBlocked: this.#blockedPairs.size };
    }
    if (!post || this.#closed || this.#failClosed || this.#untrackedOverflow
      || post.expectedAccounts !== snapshot.expectedAccounts
      || post.onlineIds.length !== snapshot.onlineIds.length
      || post.onlineIds.some((id, idx) => id !== snapshot.onlineIds[idx])) {
      this.#diagnostics.cacheRecoveryInvalidations++;
      return { recovered: false, saturated: true, stale: true, activeBlocked: this.#blockedPairs.size };
    }

    this.#blockedPairs.clear();
    for (const [key, tracked] of freshBlocked) this.#blockedPairs.set(key, tracked);
    this.#blockedCacheSaturated = false;
    return { recovered: true, saturated: false, stale: false, activeBlocked: this.#blockedPairs.size };
  }

  #dueOps(limit, now = this.now()) {
    const due = [];
    for (const record of this.#pendingOps.values()) {
      if (record.exhausted || record.attempts >= this.maxAttempts) continue;
      if (now < record.due) continue;
      due.push(record);
      if (due.length >= limit) break;
    }
    return due;
  }

  async reconcilePending({ limit = this.maxRecoveries } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw unavailable();
    if (this.#worker) return this.#worker;

    const run = this.#root.runInAsyncScope(async () => {
      const cap = Math.min(limit, this.maxRecoveries);
      const ops = this.#dueOps(cap, this.now());
      let resolved = 0, failed = 0;

      for (const record of ops) {
        record.attempts++;
        this.#diagnostics.attempts++;
        try {
          if (record.kind === 'block') await this.#reconcileBlock(record);
          else if (record.kind === 'report') await this.#reconcileReport(record);
          else await this.#reconcileReview(record);
          this.#diagnostics.successes++;
          resolved++;
        } catch {
          this.#recordFailure(record);
          failed++;
        }
      }

      let sessionSummary = { attempted: 0, resolved: 0, failed: 0, remaining: 0, exhausted: 0 };
      if (typeof this.sessions.reconcilePending === 'function') {
        try {
          sessionSummary = await this.sessions.reconcilePending({ limit: cap });
        } catch {
          sessionSummary = { attempted: 0, resolved: 0, failed: 1, remaining: this.sessions.fences.gauges().unknown, exhausted: this.sessions.fences.recoveryGauges?.().exhausted ?? 0 };
        }
      }

      if (this.#blockedCacheSaturated && !this.#closed && !this.#failClosed) {
        await this.recoverBlockedCache();
      }

      return {
        attempted: ops.length,
        resolved,
        failed,
        remaining: this.#pendingOps.size,
        exhausted: this.#countExhausted(),
        blockedCacheSaturated: Number(this.#blockedCacheSaturated),
        sessions: sessionSummary
      };
    });

    run.catch(noop);
    this.#worker = run;
    try {
      return await run;
    } finally {
      if (this.#worker === run) this.#worker = null;
      this.#finishRoot();
    }
  }

  reconcile(options) {
    return this.reconcilePending(options);
  }

  kick() {
    if (this.#closed || this.#worker) return;
    const hasOps = this.#dueOps(1, this.now()).length > 0;
    const hasSessions = (this.sessions.unresolvedSessions?.({ limit: 1, dueOnly: true })?.length ?? 0) > 0;
    const canRecoverCache = this.#blockedCacheSaturated && !this.#failClosed && !this.#untrackedOverflow && this.#quiescentEngineForCache() !== null;
    if (!hasOps && !hasSessions && !canRecoverCache) return;
    this.reconcilePending().catch(noop);
  }

  #countExhausted() {
    let n = 0;
    for (const r of this.#pendingOps.values()) if (r.exhausted || r.attempts >= this.maxAttempts) n++;
    return n;
  }

  unresolved({ dueOnly = false, limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw unavailable();
    const now = this.now();
    const list = [];
    for (const r of this.#pendingOps.values()) {
      if (dueOnly && (r.exhausted || r.attempts >= this.maxAttempts || now < r.due)) continue;
      list.push(Object.freeze({
        gateKey: r.gateKey,
        kind: r.kind,
        matchId: r.matchId ?? null,
        reportId: r.reportId ?? null,
        operationId: r.operationId ?? null,
        attempts: r.attempts,
        failures: r.failures,
        due: r.due,
        exhausted: Boolean(r.exhausted || r.attempts >= this.maxAttempts)
      }));
      if (list.length >= limit) break;
    }
    return Object.freeze(list);
  }

  gauges() {
    return {
      pendingOps: this.#pendingOps.size,
      activePairs: this.#activePairs.size,
      activeReports: this.#activeReports.size,
      activeAccounts: this.#activeAccounts.size,
      reservedSlots: this.#activeReservations.size,
      unresolvedPairs: this.#unresolvedPairs.size,
      unresolvedReports: this.#unresolvedReports.size,
      unresolvedReviews: this.#unresolvedReviews.size,
      blockedPairs: this.#blockedPairs.size,
      blockedCacheSaturated: Number(this.#blockedCacheSaturated),
      untrackedOverflow: Number(this.#untrackedOverflow),
      pairStateRevision: this.#pairStateRevision,
      failClosed: Number(this.#failClosed),
      exhausted: this.#countExhausted(),
      workerActive: Number(this.#worker !== null),
      coordinatorOpen: !this.#rootClosed,
      closed: this.#closed,
      ...this.#diagnostics
    };
  }

  #finishRoot() {
    if (this.#closed && !this.#worker && !this.#inFlight.size && !this.#rootClosed) {
      this.#rootClosed = true;
      this.#root.emitDestroy();
    }
  }

  shutdown() {
    this.#closed = true;
    const g = this.gauges();
    const drained = !this.#worker && !this.#inFlight.size && this.#pendingOps.size === 0
      && this.#activePairs.size === 0 && this.#activeReports.size === 0
      && this.#activeAccounts.size === 0 && this.#activeReservations.size === 0;
    this.#finishRoot();
    return { drained, ...g };
  }

  async settle(options = {}) {
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
      throw unavailable('INVALID_DEADLINE');
    }
    const inherited = currentDeadline();
    const { timeoutMs, deadline } = options;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw unavailable('INVALID_DEADLINE');
    }
    if (deadline !== undefined && !Number.isFinite(deadline)) {
      throw unavailable('INVALID_DEADLINE');
    }
    const nowFn = inherited?.now ?? this.now;
    const timers = inherited?.timers ?? this.timers;
    const end = Math.min(
      inherited?.deadline ?? Infinity,
      deadline ?? Infinity,
      timeoutMs !== undefined ? nowFn() + timeoutMs : (!inherited && deadline === undefined ? nowFn() + this.settleTimeoutMs : Infinity)
    );

    let timedOut = false;
    while (this.#worker || this.#inFlight.size) {
      const remaining = end - nowFn();
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      const pending = [...(this.#worker ? [this.#worker] : []), ...this.#inFlight];
      const batchSettled = Promise.allSettled(pending);
      let timer = null, unsub = null, fired = false;
      const timeoutPromise = new Promise(resolve => {
        const stop = () => {
          if (fired) return;
          fired = true;
          resolve('timeout');
        };
        timer = timers.setTimeout(stop, Math.max(0, remaining));
        unsub = inherited?.subscribe?.(stop);
      });
      const outcome = await Promise.race([batchSettled.then(() => 'settled'), timeoutPromise]).finally(() => {
        if (timer !== null) timers.clearTimeout(timer);
        unsub?.();
      });
      if (outcome === 'timeout' || fired) {
        timedOut = Boolean(this.#worker || this.#inFlight.size);
        if (timedOut) break;
      }
    }

    this.#finishRoot();
    const g = this.gauges();
    const drained = !timedOut && !this.#worker && this.#inFlight.size === 0
      && this.#pendingOps.size === 0 && this.#activePairs.size === 0
      && this.#activeReports.size === 0 && this.#activeAccounts.size === 0
      && this.#activeReservations.size === 0;
    return { drained, timedOut, ...g };
  }
}
