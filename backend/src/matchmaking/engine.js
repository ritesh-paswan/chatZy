import { AsyncResource } from 'node:async_hooks';
import { randomInt, randomUUID } from 'node:crypto';
import { currentDeadline } from './deadline.js';
import { actorContext, END_REASONS, FoundationError, pair, uuid } from './validation.js';
import { MatchState } from './state.js';
import { CandidatePool, TokenBudget, POLICY } from './policy.js';
import { CandidateReader } from './candidate-reader.js';

const error = (code = 'SERVICE_UNAVAILABLE', status = 503) => new FoundationError(code, status);
const publicCodes = new Set(['BUSY', 'OWNERSHIP_CONFLICT', 'ALREADY_MATCHED', 'INVALID_STATE', 'INVALID_PAYLOAD', 'STALE_MATCH', 'STALE_SEARCH',
  'QUEUE_FULL', 'SKIP_COOLDOWN', 'UNAUTHORIZED_SESSION', 'ACCOUNT_INELIGIBLE', 'SERVICE_UNAVAILABLE']);
const publicError = cause => publicCodes.has(cause?.code) ? error(cause.code, cause.status) : error();
const sameActor = (a, b) => a.userId === b.userId && a.sessionId === b.sessionId && a.tokenExpiresAt === b.tokenExpiresAt;

// Standalone core. No configuration import, pool construction, socket handlers,
// real rooms or startup mounting. Adapters are explicit trusted server inputs.
export class MatchingEngine {
  #root; #tasks = new Set(); #commands = new Map(); #cleanup = new Map(); #initializing = new Map();
  #jobs = new Map(); #backgroundWorkers = 0; #maintenance = null; #selection = null;
  #sweep = null; #anchor = null; #jobCursor = 0;
  #booted = false; #startup = []; #startupDue = 0; #startupFailures = 0;
  #outage = false; #healthDue = 0; #healthFailures = 0;
  #muted = new Set();
  #timer = null; #timerAt = Infinity; #automatic = false; #closed = false; #fatal = false; #adapterBroken = false;
  #expiryDue = 0; #expiryMore = false;
  #housekeepingDue = 0; #housekeepingBroken = false;
  #expiryEvents = []; #expiryBatchDone = true;
  #metrics = { passes: 0, candidateStatements: 0, slices: 0, selectionAccounts: 0, reservations: 0, publications: 0, recoveries: 0, notificationFailures: 0, publishedCompletionFailures: 0 };
  constructor({ repository, rooms, notify, actorGuard, reader, maintenance = () => {}, pairGuard = () => true, pairPending = () => false, now = () => performance.now(), wall = Date.now,
    timers = { setTimeout, clearTimeout }, id = randomUUID, randomIndex = randomInt, limits = {}, audit = false }) {
    if (currentDeadline() || !repository || ['withDeadline', 'currentEligibility', 'createPending', 'activate', 'markPublished', 'terminate', 'reconcileCreation', 'staleCandidates', 'classifyInterrupted'].some(key => typeof repository[key] !== 'function')
      || !rooms || ['prepare', 'verify', 'ready', 'dispose'].some(key => typeof rooms[key] !== 'function')
      || typeof notify !== 'function' || notify.constructor.name === 'AsyncFunction' || typeof actorGuard !== 'function' || actorGuard.constructor.name === 'AsyncFunction'
      || typeof maintenance !== 'function' || maintenance.constructor.name === 'AsyncFunction'
      || typeof pairGuard !== 'function' || pairGuard.constructor.name === 'AsyncFunction'
      || typeof pairPending !== 'function' || pairPending.constructor.name === 'AsyncFunction'
      || [now, wall, id, randomIndex].some(value => typeof value !== 'function') || !Number.isFinite(now()) || now() < 0
      || !Number.isSafeInteger(wall()) || wall() < 0 || typeof timers?.setTimeout !== 'function' || typeof timers?.clearTimeout !== 'function') throw error('ENGINE_CONFIGURATION_INVALID');
    this.repository = repository; this.rooms = rooms; this.notify = notify; this.actorGuard = actorGuard;
    this.maintenance = maintenance; this.pairGuard = pairGuard; this.pairPending = pairPending;
    this.now = now; this.wall = wall; this.timers = timers; this.randomIndex = randomIndex;
    this.state = new MatchState({ epoch: repository.epoch, scope: repository.scope, now, wall, id, limits, audit });
    this.reader = reader ?? new CandidateReader(repository, wall);
    if (['eligibility', 'blocks', 'health'].some(key => typeof this.reader[key] !== 'function')) throw error('ENGINE_CONFIGURATION_INVALID');
    // Constructor is required to run outside an operation. This resource captures
    // that empty deadline context, so a queued reservation cannot inherit a join
    // handler's elapsed/replied deadline. Recovery uses this coordinator as well.
    this.#root = new AsyncResource('chatzy-matching-coordinator');
    this.passBudget = new TokenBudget(4, 1, now); this.readBudget = new TokenBudget(20, 4, now);
  }
  #within(options, work) { return this.repository.withDeadline({ now: this.now, timers: this.timers, ...options }, work); }
  #allowed(actor) {
    try { return actor.tokenExpiresAt > this.wall() && this.actorGuard(actor) === true; }
    catch { return false; }
  }
  #pairAllowed(userA, userB) {
    try { const [left, right] = pair(userA, userB); return this.pairGuard(left, right) === true; }
    catch { return false; }
  }
  #pairWaitPending(userA, userB) {
    try { const [left, right] = pair(userA, userB); return this.pairPending(left, right) !== false; }
    catch { return true; }
  }
  #pairReady(userA, userB) {
    return this.#pairAllowed(userA, userB) && !this.#pairWaitPending(userA, userB);
  }
  #roomCleanupPending() {
    if (typeof this.rooms.gauges !== 'function') return false;
    try { return Number(this.rooms.gauges()?.cleanupPending ?? 0) > 0; }
    catch { return true; }
  }
  #revokeRoom(job) {
    if (!job || job.roomDisposed || !job.roomRequested || typeof this.rooms.revoke !== 'function') return;
    try { this.rooms.revoke({ matchId: job.id, roomKey: job.reservation.roomKey, handle: job.room }); }
    catch { /* Disposal recovery retains the job until confirmed clean. */ }
  }
  #assertBudget(budget) {
    if (!budget || typeof budget.check !== 'function' || typeof budget.subscribe !== 'function'
      || typeof budget.now !== 'function' || !Number.isFinite(budget.deadline)) throw error('INVALID_DEADLINE', 500);
  }
  #connection(id) {
    const c = this.state.connection(id);
    if (!c) throw error('UNAUTHORIZED_SESSION', 401);
    if (!this.#allowed(c.actor)) { this.disconnect(id, c.actor.tokenExpiresAt <= this.wall() ? 'session_expired' : 'session_revoked'); throw error('UNAUTHORIZED_SESSION', 401); }
    return c;
  }
  #countCommands() { return this.#commands.size + this.#cleanup.size + this.#initializing.size; }
  #owned(work) {
    const pending = this.#root.runInAsyncScope(() => Promise.resolve().then(work));
    this.#tasks.add(pending);
    pending.then(() => this.#tasks.delete(pending), () => { this.#tasks.delete(pending); this.#fatal = true; this.state.setAvailability('DRAINING'); });
    return pending;
  }
  #emit(batch) {
    if (!batch.length) return true;
    if (this.#adapterBroken) return false;
    try {
      const returned = this.notify(batch);
      if (returned && typeof returned.then === 'function') {
        this.#adapterBroken = true; this.state.setAvailability('DRAINING');
        const pending = Promise.resolve(returned); this.#tasks.add(pending);
        pending.then(() => this.#tasks.delete(pending), () => this.#tasks.delete(pending));
        throw error('ENGINE_ADAPTER_INVALID');
      }
      return true;
    } catch { this.#metrics.notificationFailures++; return false; }
  }
  #states(users, extra = null) {
    const batch = [];
    for (const userId of new Set(users)) for (const connectionId of this.state.connectionsFor(userId)) {
      const c = this.state.connection(connectionId); if (!c || this.#muted.has(connectionId) || !this.#allowed(c.actor)) continue;
      const snapshot = this.state.snapshot(connectionId);
      if (extra) {
        const event = extra(connectionId, snapshot); if (event) batch.push({ connectionId, ...event });
      }
      batch.push({ connectionId, event: 'match:state', payload: { snapshot } });
    }
    return this.#emit(batch);
  }
  #availability() {
    const recovering = !this.#booted || this.#outage || this.#roomCleanupPending() || [...this.#jobs.values()].some(job => ['abort', 'marker-recovery', 'end'].includes(job.phase));
    if (this.state.setAvailability(recovering ? 'RECOVERING' : 'READY')) this.#states(this.state.allConnections().map(id => this.state.connection(id).userId));
  }
  #result(id, code) { return { code, snapshot: this.state.snapshot(id) }; }
  #schedule(delay = POLICY.retryMs) {
    if (!this.#automatic || this.#closed) return;
    delay = Math.min(delay, this.#expiryMore ? 0 : Math.max(0, this.state.nextSearchDeadline() - this.now()));
    const at = this.now() + delay;
    if (this.#timer !== null && this.#timerAt <= at) return;
    if (this.#timer !== null) this.timers.clearTimeout(this.#timer);
    this.#timerAt = at;
    this.#timer = this.timers.setTimeout(() => {
      this.#timer = null; this.#timerAt = Infinity;
      this.step(); this.#schedule();
    }, delay);
    this.#timer?.unref?.();
  }
  start() { if (this.#closed || this.state.availability === 'DRAINING') throw error(); this.#automatic = true; this.#schedule(0); }
  stop() { this.#automatic = false; if (this.#timer !== null) this.timers.clearTimeout(this.#timer); this.#timer = null; this.#timerAt = Infinity; }
  async boot() {
    if (this.#booted) return true;
    if (this.#maintenance) { await this.#maintenance; return this.#booted; }
    this.#launchMaintenance(async () => this.#startupWork()); await this.#maintenance; return this.#booted;
  }
  async #startupWork() {
    try {
      await this.#within({}, async budget => {
        if (this.#startup.length) { await this.repository.classifyInterrupted(this.#startup[0]); budget.check(); this.#startup.shift(); }
        else {
          const ids = await this.repository.staleCandidates(100); budget.check();
          if (!Array.isArray(ids) || ids.length > 100 || new Set(ids).size !== ids.length) throw error('ENGINE_HISTORY_INVALID');
          ids.forEach(uuid); this.#startup = ids;
          if (!ids.length) this.#booted = true;
        }
      });
      this.#startupFailures = 0; this.#startupDue = this.now();
    } catch { this.#startupDue = this.now() + Math.min(30000, 1000 * 2 ** Math.min(5, this.#startupFailures++)); }
    this.#availability();
  }
  connect(connectionId, actor) {
    actorContext(actor);
    if (this.#closed || this.state.availability === 'DRAINING' || !this.#allowed(actor)) return Promise.reject(error('UNAUTHORIZED_SESSION', 401));
    const pending = this.#initializing.get(connectionId);
    if (pending) return sameActor(pending.actor, actor) ? pending.promise : Promise.reject(error('UNAUTHORIZED_SESSION', 401));
    const existing = this.state.connection(connectionId);
    if (existing && !sameActor(existing.actor, actor)) return Promise.reject(error('UNAUTHORIZED_SESSION', 401));
    if (this.#countCommands() >= this.state.limits.commands) return Promise.reject(error('BUSY'));
    const entry = { actor: { ...actor }, valid: true, promise: null };
    this.#initializing.set(connectionId, entry);
    entry.promise = this.#within({ valid: () => entry.valid && this.#allowed(entry.actor) }, async budget => {
      await this.repository.currentEligibility([entry.actor]); budget.check();
      this.state.register(connectionId, entry.actor); this.#states([actor.userId]); budget.check();
      return this.#result(connectionId, 'STATE');
    }).catch(cause => { if (!existing && this.state.connection(connectionId)) this.disconnect(connectionId); throw publicError(cause); })
      .finally(() => this.#initializing.delete(connectionId));
    return entry.promise;
  }
  #command(connectionId, kind, work, captured = null, key = kind, safetyOutcome = null) {
    let c; try { c = this.#connection(connectionId); } catch (cause) { return Promise.reject(publicError(cause)); }
    const entries = kind === 'cleanup' ? this.#cleanup : this.#commands, old = entries.get(c.userId);
    if (old) {
      if (old.connectionId === connectionId && old.kind === kind && old.key === key && kind !== 'status') return old.promise;
      const code = kind === 'cleanup' ? 'SERVICE_UNAVAILABLE' : old.connectionId === connectionId ? 'BUSY' : 'OWNERSHIP_CONFLICT';
      return Promise.reject(error(code, code === 'OWNERSHIP_CONFLICT' ? 409 : 503));
    }
    if (this.#countCommands() >= this.state.limits.commands) return Promise.reject(error(kind === 'cleanup' ? 'SERVICE_UNAVAILABLE' : 'BUSY'));
    const entry = { connectionId, kind, key, promise: null }; entries.set(c.userId, entry);
    entry.promise = this.#within({ valid: () => this.state.connection(connectionId)?.generation === c.generation && this.#allowed(c.actor)
      && (!captured || this.state.intentCurrent(connectionId, captured)) }, async budget => {
      await this.repository.currentEligibility([c.actor]); budget.check();
      return work(c, budget);
    }).catch(cause => {
      if (this.state.connection(connectionId)?.generation === c.generation && ['UNAUTHORIZED_SESSION', 'ACCOUNT_INELIGIBLE'].includes(cause?.code)) {
        const ids = this.state.connectionsFor(c.userId).filter(id => cause.code === 'ACCOUNT_INELIGIBLE' || this.state.connection(id).actor.sessionId === c.actor.sessionId);
        for (const id of ids) this.#muted.add(id);
        try { for (const id of ids) this.disconnect(id, cause.code === 'ACCOUNT_INELIGIBLE' ? 'account_suspended' : 'session_revoked'); }
        finally { for (const id of ids) this.#muted.delete(id); }
      }
      if (safetyOutcome && cause instanceof FoundationError) {
        if (['WRITE_OUTCOME_UNKNOWN', 'NOTIFICATION_PENDING'].includes(cause.code)) safetyOutcome(cause);
        throw cause;
      }
      throw publicError(cause);
    }).finally(() => entries.delete(c.userId));
    return entry.promise;
  }
  join(connectionId) {
    let c, captured;
    try {
      c = this.#connection(connectionId);
      const old = this.#commands.get(c.userId);
      if (old) return old.connectionId === connectionId && old.kind === 'join' ? old.promise : Promise.reject(error('OWNERSHIP_CONFLICT', 409));
      if (this.state.account(c.userId).availability !== 'READY') throw error();
      if (this.#countCommands() >= this.state.limits.commands) throw error('BUSY');
      captured = this.state.beginIntent(connectionId);
    } catch (cause) { return Promise.reject(publicError(cause)); }
    let admitted = null;
    const pending = this.#command(connectionId, 'join', (_actor, budget) => {
      budget.check(); admitted = this.state.enqueue(connectionId);
      // Completion follows this admitted search; later cancellation still fences it.
      captured.intent = admitted.search.generation;
      const okay = this.#states([c.userId], (id, snapshot) => id === connectionId && admitted.code === 'JOINED'
        ? { event: 'match:queued', payload: { ...snapshot.search, snapshot } } : null);
      if (!okay) throw error();
      budget.check(); this.#schedule(0); return this.#result(connectionId, admitted.code);
    }, captured);
    const completed = pending.catch(cause => {
      if (admitted?.code === 'JOINED') {
        const a = this.state.account(c.userId);
        if (a?.search?.searchId === admitted.search.searchId) this.#cancelLocal(connectionId, admitted.search.searchId);
      }
      throw cause;
    });
    const entry = this.#commands.get(c.userId); if (entry?.promise === pending) entry.promise = completed;
    return completed;
  }
  status(connectionId) { return this.#command(connectionId, 'status', () => this.#result(connectionId, 'STATE')); }
  fenceCleanup(connectionId, { searchId = null, matchId = null } = {}) {
    // Negative-only local invalidation. A gateway still needs fresh authority
    // before executing/acknowledging cleanup; no SQL, ownership transfer or new
    // resource is authorized here while a DB lease is unavailable.
    const c = this.#connection(connectionId), a = this.state.account(c.userId);
    if (a.owner?.connectionId !== connectionId) return false;
    if (searchId !== null && a.search?.searchId === searchId || matchId !== null && a.matchId === matchId) {
      this.state.invalidateIntent(connectionId); return true;
    }
    return false;
  }
  // Gateway-owned collaborator only; real pair/publication safety coordination
  // remains a later adapter. State/ownership never moves into the gateway.
  safety(connectionId, work, onUncertain) {
    if (typeof work !== 'function' || typeof onUncertain !== 'function' || onUncertain.constructor.name === 'AsyncFunction') return Promise.reject(error());
    return this.#command(connectionId, 'safety', async (c, budget) => {
      const ownership = this.state.claimSafety(connectionId); this.#states([c.userId]);
      let uncertain = false;
      try { return await work(c.actor, budget); }
      catch (cause) { uncertain = ['WRITE_OUTCOME_UNKNOWN', 'NOTIFICATION_PENDING'].includes(cause?.code); throw cause; }
      finally {
        const a = this.state.account(c.userId);
        if (!uncertain && ownership.acquired && a?.owner?.generation === ownership.generation && a.state === 'IDLE') {
          this.state.releaseIdle(connectionId); this.#states([c.userId]);
        }
      }
    }, null, 'safety', onUncertain);
  }
  #cancelLocal(connectionId, searchId, reason = 'search_cancelled') {
    const result = this.state.cancel(connectionId, searchId, reason);
    this.#states(result.affected);
    if (result.reservationId) {
      const job = this.#jobs.get(result.reservationId);
      if (job && !job.published) { job.phase = 'abort'; job.reason ??= reason; job.due = this.now(); this.#revokeRoom(job); }
    }
    this.#availability(); this.#schedule(0); return result;
  }
  #wait(job, budget) {
    if (job.settled) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer, unsubscribe;
      const done = failure => {
        job.waiters.delete(done); this.timers.clearTimeout(timer); unsubscribe?.(); failure ? reject(failure) : resolve();
      };
      timer = this.timers.setTimeout(() => done(error()), Math.max(0, budget.deadline - budget.now()));
      job.waiters.add(done); unsubscribe = budget.subscribe(done);
    });
  }
  #resolve(job) { job.settled = true; for (const done of [...job.waiters]) done(); }
  cancel(connectionId, searchId) {
    let changed;
    try { this.#connection(connectionId); changed = this.#cancelLocal(connectionId, searchId); }
    catch (cause) { return Promise.reject(publicError(cause)); }
    return this.#command(connectionId, 'cleanup', async (_c, budget) => {
      const job = changed.reservationId && this.#jobs.get(changed.reservationId);
      if (job) { this.step(); await this.#wait(job, budget); budget.check(); }
      return this.#result(connectionId, changed.code);
    }, null, 'cancel:' + searchId);
  }
  leave(connectionId, { searchId = null, matchId = null } = {}) {
    let c, a;
    try {
      c = this.#connection(connectionId); a = this.state.account(c.userId);
      if (a.owner && a.owner.connectionId !== connectionId) throw error('OWNERSHIP_CONFLICT', 409);
      if (searchId && matchId) throw error('INVALID_PAYLOAD', 400);
      if (searchId) return this.cancel(connectionId, searchId).then(result => ({ ...result, code: result.code === 'ALREADY_CANCELLED' ? 'ALREADY_ENDED' : 'LEFT' }));
      if (matchId) {
        uuid(matchId);
        if (a.matchId !== matchId) {
          if (!a.matchId && !a.search && a.lastTerminal?.matchId === matchId && a.lastTerminal.connectionId === connectionId && a.lastTerminal.intent === a.intent) return this.#command(connectionId, 'cleanup', () => this.#result(connectionId, 'ALREADY_ENDED'), null, 'ended:' + matchId);
          throw error('STALE_MATCH', 409);
        }
        const ending = this.state.end(matchId, { initiator: c.userId, reason: 'left', release: true }); this.#ending(ending);
        return this.#finishLeaving(connectionId, this.#jobs.get(matchId), 'LEFT');
      }
      if (a.state !== 'IDLE') throw error('INVALID_PAYLOAD', 400);
      const admission = this.#commands.get(c.userId);
      if (admission?.kind === 'join' && admission.connectionId !== connectionId) throw error('OWNERSHIP_CONFLICT', 409);
      this.state.releaseIdle(connectionId); this.#states([c.userId]);
      return this.#command(connectionId, 'cleanup', () => this.#result(connectionId, 'LEFT'), null, 'leave:idle');
    } catch (cause) { return Promise.reject(publicError(cause)); }
  }
  #finishLeaving(connectionId, job, code, continuation = null) {
    let admitted = null;
    const pending = this.#command(connectionId, 'cleanup', async (c, budget) => {
      this.step(); if (job) await this.#wait(job, budget); budget.check();
      if (continuation) {
        await this.repository.currentEligibility([c.actor]); budget.check();
        if (!this.state.intentCurrent(connectionId, continuation)) throw error('STALE_MATCH', 409);
        const joined = this.state.enqueue(connectionId); admitted = joined.search;
        this.#states([c.userId], (id, snapshot) => id === connectionId ? { event: 'match:queued', payload: { ...snapshot.search, snapshot } } : null);
        if (joined.code !== 'JOINED') throw error('STALE_MATCH', 409);
        budget.check(); this.#schedule(0);
      }
      return this.#result(connectionId, code);
    }, null, code + ':' + job?.id);
    const completed = pending.catch(cause => {
      const connection = this.state.connection(connectionId), a = connection && this.state.account(connection.userId);
      if (admitted && a?.search?.searchId === admitted.searchId) this.#cancelLocal(connectionId, admitted.searchId);
      throw cause;
    });
    const connection = this.state.connection(connectionId), entry = connection && this.#cleanup.get(connection.userId);
    if (entry?.promise === pending) entry.promise = completed;
    return completed;
  }
  skip(connectionId, matchId) {
    try {
      const c = this.#connection(connectionId); uuid(matchId); this.state.acceptSkip(connectionId, matchId);
      const ending = this.state.end(matchId, { initiator: c.userId, reason: 'skip' }); this.#ending(ending);
      const a = this.state.account(c.userId), continuation = { connectionGeneration: c.generation, intent: a.intent };
      return this.#finishLeaving(connectionId, this.#jobs.get(matchId), 'SKIPPED', continuation);
    } catch (cause) { return Promise.reject(publicError(cause)); }
  }
  disconnect(connectionId, reason = 'disconnect') {
    const initializing = this.#initializing.get(connectionId); if (initializing) initializing.valid = false;
    const changed = this.state.disconnect(connectionId, reason); if (!changed) return false;
    if (changed.ending) this.#ending(changed.ending);
    else {
      if (changed.reservationId) { const job = this.#jobs.get(changed.reservationId); if (job) { job.phase = 'abort'; job.reason ??= reason; job.due = this.now(); this.#revokeRoom(job); } }
      this.#states(changed.affected); this.#availability(); this.#schedule(0);
    }
    return true;
  }
  #ending(ending) {
    if (!ending) return;
    const job = this.#jobs.get(ending.id); if (!job) throw error('ENGINE_INVARIANT');
    this.#revokeRoom(job);
    job.ending = ending; job.phase = 'end'; job.due = this.now(); job.settled = false;
    this.#states(ending.users, (id, snapshot) => {
      const index = ending.owners.indexOf(id); if (index < 0) return null;
      const own = ending.users[index] === ending.initiator;
      const reason = ['service_error', 'server_shutdown'].includes(ending.reason) ? ending.reason : own && ending.reason === 'skip' ? 'skipped' : own && ['left', 'blocked'].includes(ending.reason) ? 'left' : 'partner_left';
      return { event: 'match:ended', payload: { matchId: ending.id, reason, endedAt: ending.endedAt, reportWindowEndsAt: ending.endedAt + 86400000, snapshot } };
    });
    this.#availability(); this.#schedule(0);
  }
  publicationProof(row) { return this.state.publicationProof(row); }
  fencePair(userA, userB, options = {}) {
    const [left, right] = pair(userA, userB);
    if (options === null || typeof options !== 'object' || Array.isArray(options)) throw error('INVALID_PAYLOAD', 400);
    const reason = options.reason ?? 'blocked';
    if (!END_REASONS.includes(reason)) throw error('INVALID_PAYLOAD', 400);
    const initiator = options.initiator ?? null;
    if (initiator !== null) {
      uuid(initiator);
      if (initiator !== left && initiator !== right) throw error('INVALID_PARTICIPANTS', 400);
    }
    const release = Boolean(options.release);
    let target = null;
    for (const job of this.#jobs.values()) {
      const users = job.reservation.captures;
      const [j0, j1] = pair(users[0].userId, users[1].userId);
      if (j0 !== left || j1 !== right) continue;
      if (this.state.active(job.id) || this.state.reservationCurrent(job.id)) { target = job; break; }
      target ??= job;
    }
    if (!target) {
      for (const id of [left, right]) {
        const a = this.state.account(id);
        const r = a?.reservationId ? this.state.reservation(a.reservationId) : null;
        if (r && pair(r.captures[0].userId, r.captures[1].userId).join(':') === `${left}:${right}`) throw error('ENGINE_INVARIANT');
        const m = a?.matchId ? this.state.active(a.matchId) : null;
        if (m && pair(m.users[0], m.users[1]).join(':') === `${left}:${right}`) throw error('ENGINE_INVARIANT');
      }
      return { interrupted: false, alreadyEnding: false, kind: null, matchId: null, phase: null };
    }
    if (this.state.active(target.id)) {
      const ending = this.state.end(target.id, { initiator, reason, release });
      this.#ending(ending);
      return { interrupted: true, alreadyEnding: false, kind: 'active', matchId: target.id, phase: target.phase };
    }
    if (target.phase === 'end') {
      this.#revokeRoom(target);
      return { interrupted: false, alreadyEnding: true, kind: 'active', matchId: target.id, phase: target.phase };
    }
    if (initiator && reason === 'blocked') target.noRequeue.add(initiator);
    if (!target.published && this.state.reservationCurrent(target.id)) {
      this.#abort(target, reason);
      return { interrupted: true, alreadyEnding: false, kind: 'pending', matchId: target.id, phase: target.phase };
    }
    target.reason ??= reason;
    this.#revokeRoom(target);
    return { interrupted: false, alreadyEnding: true, kind: 'pending', matchId: target.id, phase: target.phase };
  }
  waitJob(jobId, budget) {
    uuid(jobId); this.#assertBudget(budget); budget.check();
    const job = this.#jobs.get(jobId);
    if (!job || job.settled) return Promise.resolve();
    this.step();
    return this.#wait(job, budget).then(() => budget.check());
  }
  waitAccountJobs(userId, budget) {
    uuid(userId); this.#assertBudget(budget); budget.check();
    const jobs = [...this.#jobs.values()].filter(job => !job.settled && job.reservation.captures.some(c => c.userId === userId));
    if (!jobs.length) return Promise.resolve();
    this.step();
    return Promise.all(jobs.map(job => this.#wait(job, budget))).then(() => budget.check());
  }
  wakeJob(jobId) {
    uuid(jobId);
    const job = this.#jobs.get(jobId);
    if (!job || job.settled) return false;
    job.wakeRequested = true;
    job.due = this.now();
    this.#schedule(0);
    return true;
  }
  #valid(job) {
    const users = job.reservation.captures;
    return this.state.reservationCurrent(job.id) && users.every(c => this.#allowed(c.actor)) && this.#pairReady(users[0].userId, users[1].userId);
  }
  #abort(job, reason = 'activation_failed') {
    this.state.invalidateReservation(job.id, reason); this.#revokeRoom(job);
    job.phase = 'abort'; job.reason ??= reason; job.due = this.now();
    this.#states(job.reservation.captures.map(c => c.userId)); this.#availability(); this.#schedule(0);
  }
  async #reservationWork(job) {
    try {
      const r = job.reservation;
      await this.#within({ reservationDeadline: r.deadline, searchDeadline: Math.min(...r.captures.map(c => c.deadline)), valid: () => job.published || this.#valid(job) }, async budget => {
        budget.check(); job.dispatched = true;
        job.row = await this.repository.createPending({ id: r.id, creationKey: r.creationKey, actors: r.captures.map(c => c.actor), createdAt: this.wall() }); budget.check();
        job.roomRequested = true;
        job.room = await this.rooms.prepare({ matchId: r.id, roomKey: r.roomKey, owners: r.captures.map(c => c.owner.connectionId), deadline: r.deadline }); budget.check();
        const prepared = await this.rooms.verify(job.room, r.captures.map(c => c.owner.connectionId)); budget.check(); if (prepared !== true) throw error();
        job.row = await this.repository.activate(r.id, r.captures.map(c => c.actor)); budget.check();
        const ready = await this.rooms.verify(job.room, r.captures.map(c => c.owner.connectionId)); budget.check();
        if (ready !== true || this.rooms.ready(job.room, r.captures.map(c => c.owner.connectionId)) !== true) throw error();
        budget.check(); const published = this.state.publish(r.id, job.row); job.published = true; job.phase = 'marker';
        this.#metrics.publications++; this.#resolve(job);
        if (!this.#states(published.users, (id, snapshot) => published.owners.includes(id) ? { event: 'match:found', payload: { ...snapshot.match, snapshot } } : null)) { job.notificationFailed = true; throw error(); }
      });
      job.due = this.now();
    } catch (cause) {
      if (job.published) {
        this.#metrics.publishedCompletionFailures++;
        // Publication has already won. Never relabel this legitimate match ABORTED.
        if (this.state.active(job.id) && (this.state.availability === 'DRAINING' || this.#adapterBroken || job.notificationFailed)) this.#ending(this.state.end(job.id, { reason: 'service_error' }));
        if (!job.ending) { job.phase = 'marker'; job.due = this.now(); }
      } else {
        const users = job.reservation.captures;
        const r = this.state.reservation(job.id);
        const reason = r?.reason ?? (this.now() >= job.reservation.deadline ? 'reservation_expired' : 'activation_failed');
        this.#abort(job, reason);
        const localExpiry = r?.invalid || this.now() >= job.reservation.deadline || !users.every(c => this.#allowed(c.actor)) || !this.#pairReady(users[0].userId, users[1].userId);
        if (!localExpiry && ['SERVICE_UNAVAILABLE', 'WRITE_OUTCOME_UNKNOWN', 'NOTIFICATION_PENDING', 'DB_OPERATION_TIMEOUT'].includes(cause?.code)) this.#outage = true;
      }
    }
  }
  async #disposeRoom(job, budget) {
    if (job.roomDisposed) return;
    if (job.roomRequested) { const disposed = await this.rooms.dispose({ matchId: job.id, roomKey: job.reservation.roomKey, handle: job.room }); budget.check(); if (disposed !== true) throw error(); }
    job.roomDisposed = true;
  }
  async #abortWork(job) {
    await this.#within({}, async budget => {
      // This is a separate coordinator-owned maintenance intent, never a fresh
      // business budget granted to a late reservation callback.
      await this.#disposeRoom(job, budget); budget.check();
      if (!job.dbAborted) {
        const outcome = job.dispatched ? await this.repository.reconcileCreation({ creationKey: job.reservation.creationKey, userIds: job.reservation.captures.map(c => c.userId) }) : { outcome: 'ABSENT', match: null };
        budget.check();
        if (!['PRESENT', 'ABSENT'].includes(outcome?.outcome)) throw error('ENGINE_HISTORY_INVALID');
        if (outcome.outcome === 'PRESENT') {
          const row = outcome.match;
          if (!row || row.id !== job.id || row.creation_key !== job.reservation.creationKey || row.server_epoch !== this.state.epoch || row.deployment_id !== this.state.scope || row.publication_state === 'PUBLISHED') throw error('ENGINE_HISTORY_INVALID');
          const ended = await this.repository.terminate(job.id, job.reason ?? 'activation_failed', { disposition: 'ABORTED' }); budget.check();
          if (ended.status !== 'ENDED' || ended.publication_state !== 'ABORTED') throw error('ENGINE_HISTORY_INVALID');
        }
        job.dbAborted = true;
      }
      const users = job.reservation.captures.map(c => c.userId);
      if (this.#pairWaitPending(users[0], users[1])) {
        job.due = job.wakeRequested ? this.now() : this.now() + POLICY.retryMs;
        job.wakeRequested = false;
        return;
      }
      job.wakeRequested = false;
      const eligible = new Set();
      for (const capture of job.reservation.captures) {
        if (job.noRequeue.has(capture.userId)) continue;
        const a = this.state.account(capture.userId);
        if (!a?.owner || a.search?.searchId !== capture.searchId || this.now() >= capture.deadline || !this.#allowed(capture.actor)) continue;
        try { await this.repository.currentEligibility([capture.actor]); budget.check(); eligible.add(capture.userId); }
        catch (cause) { budget.check(); if (!['UNAUTHORIZED_SESSION', 'ACCOUNT_INELIGIBLE'].includes(cause?.code)) throw cause; }
      }
      budget.check();
      if (this.#pairWaitPending(users[0], users[1])) {
        job.due = job.wakeRequested ? this.now() : this.now() + POLICY.retryMs;
        job.wakeRequested = false;
        return;
      }
      for (const id of job.noRequeue) eligible.delete(id);
      const restored = this.state.rollback(job.id, eligible); this.#jobs.delete(job.id); this.#resolve(job);
      if (restored) this.#states(restored.affected, (id, snapshot) => restored.requeued.includes(this.state.connection(id)?.userId) && snapshot.ownership === 'self'
        ? { event: 'match:queued', payload: { ...snapshot.search, snapshot } } : null);
      this.#metrics.recoveries++;
    });
  }
  async #markerWork(job, recovering = false) {
    await this.#within({}, async budget => {
      if (recovering) {
        const outcome = await this.repository.reconcileCreation({ creationKey: job.reservation.creationKey, userIds: job.reservation.captures.map(c => c.userId) }); budget.check();
        if (outcome.outcome !== 'PRESENT' || !this.state.publicationProof(outcome.match)) throw error('ENGINE_HISTORY_INVALID');
      }
      const row = await this.repository.markPublished(job.id); budget.check();
      if (row.publication_state !== 'PUBLISHED' || row.id !== job.id) throw error('ENGINE_HISTORY_INVALID');
      this.state.markPersisted(job.id); if (!job.ending) job.phase = 'active';
    });
  }
  async #endWork(job) {
    await this.#within({}, async budget => {
      await this.#disposeRoom(job, budget); budget.check();
      const outcome = await this.repository.reconcileCreation({ creationKey: job.reservation.creationKey, userIds: job.reservation.captures.map(c => c.userId) }); budget.check();
      if (outcome.outcome !== 'PRESENT' || !this.state.publicationProof(outcome.match)) throw error('ENGINE_HISTORY_INVALID');
      const ended = await this.repository.terminate(job.id, job.ending.reason, { endedAt: job.ending.endedAt }); budget.check();
      if (ended.status !== 'ENDED') throw error('ENGINE_HISTORY_INVALID');
      const published = ended.publication_state === 'PUBLISHED' ? ended : await this.repository.markPublished(job.id); budget.check();
      if (published.status !== 'ENDED' || published.publication_state !== 'PUBLISHED') throw error('ENGINE_HISTORY_INVALID');
      this.state.confirmEnd(job.id); this.#jobs.delete(job.id); this.#resolve(job); this.#states(job.ending.users); this.#metrics.recoveries++;
    });
  }
  #retry(job) { job.failures++; job.due = this.now() + Math.min(30000, 1000 * 2 ** Math.min(5, job.failures - 1)); }
  #launchJob(job, maintenance = false) {
    job.busy = true; if (!maintenance) this.#backgroundWorkers++;
    const phase = !maintenance && !job.published ? 'new' : job.phase;
    const work = this.#owned(async () => {
      try {
        if (phase === 'new') await this.#reservationWork(job);
        else if ((phase === 'marker' || phase === 'marker-recovery') && !job.ending) await this.#markerWork(job, phase === 'marker-recovery');
        else if (phase === 'abort') await this.#abortWork(job);
        else if (phase === 'end') await this.#endWork(job);
      } catch (cause) {
        if (cause?.code === 'ENGINE_INVARIANT') throw cause;
        if (job.phase === 'marker') job.phase = 'marker-recovery';
        this.#outage = true; this.#retry(job);
      } finally {
        job.busy = false; if (!maintenance) this.#backgroundWorkers--;
        this.#availability(); this.#schedule(0);
      }
    });
    return work;
  }
  #launchMaintenance(work) {
    const pending = this.#owned(work); this.#maintenance = pending;
    pending.then(() => { if (this.#maintenance === pending) this.#maintenance = null; }, () => { if (this.#maintenance === pending) this.#maintenance = null; });
  }
  #reserve(left, right) {
    if (this.#jobs.size >= this.state.limits.recovery || this.#backgroundWorkers >= this.state.limits.reservationWorkers) return false;
    if (!this.#pairReady(left.userId, right.userId)) return false;
    const r = this.state.reserve(left, right); if (!r) return false;
    const job = { id: r.id, reservation: r, phase: 'new', due: this.now(), failures: 0, busy: false,
      dispatched: false, published: false, roomRequested: false, roomDisposed: false, dbAborted: false, wakeRequested: false,
      noRequeue: new Set(), room: null, ending: null, settled: false, waiters: new Set() };
    this.#jobs.set(job.id, job); this.#metrics.reservations++; this.#states(r.captures.map(c => c.userId)); this.#launchJob(job); return true;
  }
  #dropCandidate(capture) {
    if (!this.state.searchCurrent(capture, false)) return;
    try { this.#cancelLocal(capture.owner.connectionId, capture.searchId, 'activation_failed'); } catch { /* A competing synchronous cleanup already won. */ }
  }
  async #select() {
    const started = this.now(); let visited = 0; this.#metrics.slices++;
    while (visited < POLICY.batch && this.now() - started < POLICY.sliceMs && this.state.availability === 'READY'
      && this.#backgroundWorkers < this.state.limits.reservationWorkers && this.#jobs.size < this.state.limits.recovery) {
      if (!this.#sweep) {
        if (this.state.gauges().queued < 2 || !this.passBudget.take()) return;
        const cursor = this.state.queueCursor(); this.#sweep = { cursor, high: cursor.highTicket }; this.#metrics.passes++;
      }
      if (!this.#anchor) {
        const next = this.#sweep.cursor.next();
        if (next.done) { this.#sweep = null; return; }
        visited++; this.#metrics.selectionAccounts++;
        const capture = next.value; if (!capture) continue;
        if (!this.state.searchCurrent(capture) || !this.#allowed(capture.actor)) { this.#dropCandidate(capture); continue; }
        this.#anchor = { capture, cursor: this.state.queueCursor(this.#sweep.high), cursorDone: false, batchReady: false,
          deadline: Math.min(this.now() + POLICY.operationMs, capture.deadline), pool: new CandidatePool(capture.userId, this.state.account(capture.userId).recent, this.now), batch: [], eligible: null, blocked: null, processed: 0 };
      }
      const scan = this.#anchor;
      if (!this.state.searchCurrent(scan.capture) || !this.#allowed(scan.capture.actor) || this.now() >= scan.deadline) { this.#anchor = null; visited++; continue; }
      if (scan.pool.full || scan.cursorDone && !scan.batch.length) {
        const pairAllowed = candidate => this.#pairReady(scan.capture.userId, candidate.userId);
        scan.pool.preferred = scan.pool.preferred.filter(pairAllowed);
        scan.pool.recent = scan.pool.recent.filter(pairAllowed);
        if (!scan.pool.full && (!scan.cursorDone || scan.batch.length > 0)) { visited++; continue; }
        const selected = scan.pool.choose(this.randomIndex); if (selected && this.#pairReady(scan.capture.userId, selected.userId)) this.#reserve(scan.capture, selected);
        this.#anchor = null; visited++; continue;
      }
      if (!scan.batchReady) {
        while (scan.batch.length < POLICY.batch && visited < POLICY.batch && this.now() - started < POLICY.sliceMs) {
          const next = scan.cursor.next();
          if (next.done) { scan.cursorDone = true; scan.batchReady = true; break; }
          visited++; this.#metrics.selectionAccounts++;
          if (next.value && next.value.userId !== scan.capture.userId) scan.batch.push(next.value);
        }
        if (scan.batch.length === POLICY.batch) scan.batchReady = true;
        if (!scan.batchReady || visited >= POLICY.batch || this.now() - started >= POLICY.sliceMs) return;
        if (!scan.batch.length) continue;
      }
      if (scan.blocked) {
        while (scan.processed < scan.batch.length && visited < POLICY.batch && this.now() - started < POLICY.sliceMs && !scan.pool.full) {
          const candidate = scan.batch[scan.processed++]; visited++; this.#metrics.selectionAccounts++;
          if (scan.eligible.get(candidate.userId) !== true) this.#dropCandidate(candidate);
          else if (this.state.searchCurrent(candidate) && this.#allowed(candidate.actor)) scan.pool.add(candidate, true, scan.blocked.has(candidate.userId) || !this.#pairReady(scan.capture.userId, candidate.userId));
        }
        if (scan.processed === scan.batch.length) { scan.batch = []; scan.batchReady = false; scan.eligible = null; scan.blocked = null; scan.processed = 0; }
        if (visited >= POLICY.batch || this.now() - started >= POLICY.sliceMs) return;
        continue;
      }
      if (!this.readBudget.take()) return;
      try {
        this.#metrics.candidateStatements++;
        await this.#within({ deadline: scan.deadline, searchDeadline: scan.capture.deadline, valid: () => this.state.searchCurrent(scan.capture) && this.#allowed(scan.capture.actor) }, async budget => {
          if (!scan.eligible) {
            const actors = [scan.capture.actor, ...scan.batch.map(c => c.actor)];
            scan.eligible = await this.reader.eligibility(actors); budget.check();
            if (!(scan.eligible instanceof Map) || scan.eligible.size !== actors.length || actors.some(a => typeof scan.eligible.get(a.userId) !== 'boolean')) throw error('CANDIDATE_READ_INVALID');
            if (!scan.eligible.get(scan.capture.userId)) { this.#dropCandidate(scan.capture); this.#anchor = null; }
          } else {
            const blocked = await this.reader.blocks(scan.capture.userId, scan.batch.map(c => c.userId)); budget.check();
            if (!(blocked instanceof Set) || [...blocked].some(id => !scan.batch.some(c => c.userId === id))) throw error('CANDIDATE_READ_INVALID');
            scan.blocked = blocked; scan.processed = 0;
          }
        });
      } catch {
        this.#anchor = null;
        if (this.state.searchCurrent(scan.capture, false) && this.now() < scan.deadline) { this.#outage = true; this.#healthDue = this.now() + 1000; this.#availability(); }
        return;
      }
    }
  }
  #expire() {
    if (!this.#expiryMore && this.now() < this.#expiryDue && this.now() < this.state.nextSearchDeadline()) return;
    if (!this.#expiryEvents.length) {
      const batch = this.state.sweepBatch(); this.#expiryEvents = batch.events; this.#expiryBatchDone = batch.done;
    }
    const started = this.now(); let processed = 0;
    while (this.#expiryEvents.length && processed++ < POLICY.batch && this.now() - started < POLICY.sliceMs) {
      const event = this.#expiryEvents.shift();
      if (event.type === 'connection') this.disconnect(event.connectionId, 'session_expired');
      else if (event.type === 'reservation') {
        const job = this.#jobs.get(event.id); if (job && !job.published) this.#abort(job, 'reservation_expired');
      } else {
        const c = this.state.connection(event.connectionId); if (!c) continue;
        try {
          this.#cancelLocal(event.connectionId, event.searchId, 'search_timeout');
          this.#emit([{ connectionId: event.connectionId, event: 'match:timeout', payload: { searchId: event.searchId, code: 'SEARCH_TIMEOUT', snapshot: this.state.snapshot(event.connectionId) } }]);
        } catch { /* Already disconnected/cancelled by an earlier event in this slice. */ }
      }
    }
    this.#expiryMore = this.#expiryEvents.length > 0 || !this.#expiryBatchDone;
    if (!this.#expiryMore) this.#expiryDue = this.now() + POLICY.sweepMs;
  }
  step() {
    this.#expire();
    if (this.#closed) return Promise.resolve();
    if (!this.#housekeepingBroken && this.now() >= this.#housekeepingDue) {
      this.#housekeepingDue = this.now() + 1000;
      try {
        const returned = this.maintenance();
        if (returned?.then) {
          const pending = Promise.resolve(returned); this.#tasks.add(pending);
          pending.then(() => this.#tasks.delete(pending), () => this.#tasks.delete(pending));
          throw error('ENGINE_ADAPTER_INVALID');
        }
      } catch { this.#housekeepingBroken = true; this.#fatal = true; this.state.setAvailability('DRAINING'); }
    }
    if (!this.#maintenance) {
      const due = [...this.#jobs.values()].find(job => !job.busy && ['abort', 'end'].includes(job.phase) && this.now() >= job.due);
      if (due) this.#launchMaintenance(() => this.#launchJob(due, true));
      else if (!this.#booted && this.now() >= this.#startupDue && this.state.availability !== 'DRAINING') this.#launchMaintenance(() => this.#startupWork());
      else if (this.#outage && this.now() >= this.#healthDue && ![...this.#jobs.values()].some(job => ['abort', 'end', 'marker-recovery'].includes(job.phase))) {
        this.#launchMaintenance(async () => {
          try { await this.#within({}, budget => this.reader.health().then(() => budget.check())); this.#outage = false; this.#healthFailures = 0; }
          catch { this.#healthDue = this.now() + Math.min(30000, 1000 * 2 ** Math.min(5, this.#healthFailures++)); }
          this.#availability();
        });
      }
    }
    const jobs = [...this.#jobs.values()];
    for (let n = 0; n < Math.min(POLICY.batch, jobs.length) && this.#backgroundWorkers < this.state.limits.reservationWorkers; n++) {
      const job = jobs[(this.#jobCursor++) % jobs.length];
      if (!job.busy && ['marker', 'marker-recovery'].includes(job.phase) && this.now() >= job.due) this.#launchJob(job);
    }
    if (!this.#selection && this.#booted && this.state.availability === 'READY' && this.#jobs.size < this.state.limits.recovery) {
      const selection = this.#owned(() => this.#select()); this.#selection = selection;
      selection.then(() => { if (this.#selection === selection) this.#selection = null; }, () => { if (this.#selection === selection) this.#selection = null; });
    }
    return this.#selection ?? Promise.resolve();
  }
  async settle() {
    for (;;) {
      const pending = [...this.#tasks, ...[...this.#commands.values(), ...this.#cleanup.values(), ...this.#initializing.values()].map(entry => entry.promise).filter(Boolean)];
      if (!pending.length) break;
      const outcomes = await Promise.allSettled(pending); if (outcomes.some(result => result.status === 'rejected') && this.#fatal) throw error('ENGINE_INVARIANT');
    }
    return this.gauges();
  }
  shutdown() {
    this.stop(); this.state.setAvailability('DRAINING');
    for (const entry of this.#initializing.values()) entry.valid = false;
    for (const id of this.state.allConnections()) this.disconnect(id, 'server_shutdown');
    for (const job of this.#jobs.values()) {
      if (!job.published && job.phase === 'new') this.#abort(job, 'server_shutdown');
      else this.#revokeRoom(job);
    }
    // Initiate bounded owned cleanup, but never confuse an expired/hung adapter
    // with settlement. Callers can pump step()/await settle() within their own
    // shutdown budget and inspect this receipt again; no work is discarded.
    this.step();
    const drained = this.#jobs.size === 0 && this.#tasks.size === 0 && this.#countCommands() === 0 && !this.#roomCleanupPending();
    if (drained && !this.#closed) { this.#closed = true; this.#root.emitDestroy(); }
    return { drained, ...this.gauges() };
  }
  gauges() {
    return { ...this.state.gauges(), jobs: this.#jobs.size, reservationWorkers: this.#backgroundWorkers, maintenanceWorkers: Number(this.#maintenance !== null),
      commands: this.#countCommands(), tasks: this.#tasks.size, schedulerTimers: Number(this.#timer !== null), selectionPending: Number(this.#selection !== null), fatal: this.#fatal,
      pendingExpiryEvents: this.#expiryEvents.length, metrics: { ...this.#metrics } };
  }
  assertInvariants() {
    this.state.assertInvariants();
    if (this.#fatal || this.#jobs.size > this.state.limits.recovery || this.#backgroundWorkers > this.state.limits.reservationWorkers || this.#countCommands() > this.state.limits.commands) throw error('ENGINE_INVARIANT');
    return true;
  }
}
