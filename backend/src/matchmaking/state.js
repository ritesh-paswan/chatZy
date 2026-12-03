import { randomUUID } from 'node:crypto';
import { actorContext, FoundationError, uuid } from './validation.js';
import { policyLimits } from './policy.js';

export const ACCOUNT_STATES = Object.freeze(['OFFLINE', 'IDLE', 'QUEUED', 'MATCHING', 'MATCHED']);
const partner = Object.freeze({ label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });
const copy = value => value == null ? null : structuredClone(value);
const deny = (code, status = 409) => { throw new FoundationError(code, status); };

// All mutations are synchronous. Private identity-bearing views are for the
// engine only; snapshot() is the sole recipient-facing projection.
export class MatchState {
  #accounts = new Map(); #connections = new Map();
  #allocations = new Map(); #queue = new Map(); #held = new Map();
  #reservations = new Map(); #matches = new Map(); #matchByAccount = new Map(); #proofs = new Map();
  #online = 0; #searchIds = new Set();
  #head = null; #tail = null; #sequence = 0; #ticket = 0;
  #global = 'RECOVERING'; #maintenance = null; #remaining = 0;
  constructor({ epoch, scope, now = () => performance.now(), wall = Date.now, id = randomUUID, limits = {}, audit = false }) {
    Object.defineProperties(this, { epoch: { value: uuid(epoch), enumerable: true }, scope: { value: uuid(scope), enumerable: true }, limits: { value: policyLimits(limits), enumerable: true } });
    this.now = now; this.wall = wall; this.id = id; this.audit = audit;
  }
  #next() { if (this.#sequence >= Number.MAX_SAFE_INTEGER) deny('SERVICE_UNAVAILABLE', 503); return ++this.#sequence; }
  #availability(a) { return this.#global === 'DRAINING' ? 'DRAINING' : this.#global === 'RECOVERING' || a.recovery.size ? 'RECOVERING' : 'READY'; }
  #visible(a) { return JSON.stringify([a.state, a.owner?.connectionId ?? null, this.#availability(a), ['QUEUED', 'MATCHING'].includes(a.state) ? a.search?.searchId : null, a.matchId]); }
  #before(ids) {
    const result = new Map();
    for (const userId of new Set(ids)) {
      const a = this.#accounts.get(userId); if (!a) continue;
      if (a.revision >= Number.MAX_SAFE_INTEGER) deny('SERVICE_UNAVAILABLE', 503);
      result.set(userId, this.#visible(a));
    }
    return result;
  }
  #finish(before) {
    for (const [id, visible] of before) { const a = this.#accounts.get(id); if (a && this.#visible(a) !== visible) a.revision++; }
    if (this.#queue.size + this.#held.size !== this.#allocations.size || this.#allocations.size > this.limits.capacity || this.#matchByAccount.size !== 2 * this.#matches.size) deny('ENGINE_INVARIANT', 500);
    if (this.audit) this.assertInvariants();
  }
  #connection(id) { const c = this.#connections.get(id); if (!c) deny('UNAUTHORIZED_SESSION', 401); return c; }
  #owner(a, id) { if (a.owner && a.owner.connectionId !== id) deny('OWNERSHIP_CONFLICT'); }
  #base(a) { return a.connections.size ? 'IDLE' : 'OFFLINE'; }
  #removeAllocation(node) {
    if (this.#allocations.get(node.userId) !== node) return false;
    if (node.prev) node.prev.next = node.next; else this.#head = node.next;
    if (node.next) node.next.prev = node.prev; else this.#tail = node.prev;
    this.#allocations.delete(node.userId); this.#queue.delete(node.userId); this.#held.delete(node.userId);
    this.#searchIds.delete(node.searchId);
    return true;
  }
  #stopSearch(a, connectionId) {
    const search = a.search;
    a.intent = this.#next(); a.owner = null; a.search = null; a.state = this.#base(a);
    if (search) a.lastSearch = { searchId: search.searchId, connectionId, intent: a.intent };
  }
  connection(id) { return copy(this.#connections.get(id)); }
  connectionsFor(userId) { return [...(this.#accounts.get(userId)?.connections ?? [])]; }
  allConnections() { return [...this.#connections.keys()]; }
  account(userId) {
    const a = this.#accounts.get(userId); if (!a) return null;
    return { userId, state: a.state, revision: a.revision, intent: a.intent, owner: copy(a.owner), search: copy(a.search),
      reservationId: a.reservationId, matchId: a.matchId, availability: this.#availability(a), recent: copy(a.recent),
      lastSearch: copy(a.lastSearch), lastTerminal: copy(a.lastTerminal), lastSkip: a.lastSkip };
  }
  register(connectionId, actor) {
    actorContext(actor);
    if (typeof connectionId !== 'string' || !connectionId.length || connectionId.length > 128 || actor.tokenExpiresAt <= this.wall()) deny('UNAUTHORIZED_SESSION', 401);
    const existing = this.#connections.get(connectionId);
    if (existing) {
      if (existing.userId !== actor.userId || existing.actor.sessionId !== actor.sessionId) deny('INVALID_STATE');
      return copy(existing);
    }
    let a = this.#accounts.get(actor.userId);
    if (this.#connections.size >= this.limits.connections || (!a?.connections.size && this.#online >= this.limits.onlineAccounts)
      || (a?.connections.size ?? 0) >= this.limits.connectionsPerAccount || !a && this.#accounts.size >= this.limits.retainedAccounts) deny('BUSY', 503);
    if (!a) {
      a = { userId: actor.userId, connections: new Set(), state: 'OFFLINE', revision: 0, intent: this.#next(), owner: null,
        search: null, reservationId: null, matchId: null, recovery: new Set(), recent: [], lastSearch: null, lastTerminal: null, lastSkip: null, offlineAt: null };
      this.#accounts.set(actor.userId, a);
    }
    const before = this.#before([a.userId]);
    const c = { connectionId, userId: actor.userId, generation: this.#next(), actor: copy(actor) };
    if (!a.connections.size) this.#online++;
    this.#connections.set(connectionId, c); a.connections.add(connectionId); a.offlineAt = null;
    if (a.state === 'OFFLINE') a.state = 'IDLE';
    this.#finish(before); return copy(c);
  }
  beginIntent(connectionId) {
    const c = this.#connection(connectionId), a = this.#accounts.get(c.userId); this.#owner(a, connectionId);
    if (a.state === 'IDLE') a.intent = this.#next();
    return { connectionGeneration: c.generation, intent: a.intent, userId: a.userId };
  }
  invalidateIntent(connectionId) {
    const c = this.#connection(connectionId), a = this.#accounts.get(c.userId); this.#owner(a, connectionId);
    a.intent = this.#next(); return a.intent;
  }
  intentCurrent(connectionId, captured) {
    const c = this.#connections.get(connectionId), a = c && this.#accounts.get(c.userId);
    return Boolean(c && c.generation === captured.connectionGeneration && a.intent === captured.intent && c.actor.tokenExpiresAt > this.wall());
  }
  enqueue(connectionId) {
    const c = this.#connection(connectionId), a = this.#accounts.get(c.userId); this.#owner(a, connectionId);
    if (a.state === 'MATCHED') deny('ALREADY_MATCHED');
    if (['QUEUED', 'MATCHING'].includes(a.state)) return { code: 'ALREADY_QUEUED', search: copy(a.search), userId: a.userId };
    if (this.#availability(a) !== 'READY' || a.reservationId || this.#allocations.has(a.userId)) deny('SERVICE_UNAVAILABLE', 503);
    if (this.#allocations.size >= this.limits.capacity) deny('QUEUE_FULL', 429);
    if (c.actor.tokenExpiresAt <= this.wall()) deny('UNAUTHORIZED_SESSION', 401);
    if (this.#ticket >= Number.MAX_SAFE_INTEGER) deny('SERVICE_UNAVAILABLE', 503);
    const searchId = uuid(this.id());
    if (this.#searchIds.has(searchId)) deny('ENGINE_ID_COLLISION', 500);
    const before = this.#before([a.userId]), at = this.now();
    if (!a.owner) a.owner = { connectionId, sessionId: c.actor.sessionId, generation: this.#next() };
    a.intent = this.#next();
    const search = { searchId, ticket: ++this.#ticket, enqueuedAt: at, deadline: at + this.limits.searchMs,
      deadlineAt: this.wall() + this.limits.searchMs, generation: a.intent };
    const node = { ...search, userId: a.userId, location: 'Q', prev: this.#tail, next: null };
    if (this.#tail) this.#tail.next = node; else this.#head = node;
    this.#tail = node; this.#allocations.set(a.userId, node); this.#queue.set(a.userId, node);
    this.#searchIds.add(searchId);
    a.search = search; a.state = 'QUEUED';
    this.#finish(before); return { code: 'JOINED', search: copy(search), userId: a.userId };
  }
  queued() {
    const result = [];
    for (let node = this.#head; node; node = node.next) {
      if (node.location !== 'Q') continue;
      const a = this.#accounts.get(node.userId), c = this.#connections.get(a.owner?.connectionId);
      result.push({ userId: a.userId, ...copy(a.search), owner: copy(a.owner), connectionGeneration: c?.generation, actor: copy(c?.actor) });
    }
    return result;
  }
  queueCursor(highTicket = this.#ticket) {
    if (!Number.isSafeInteger(highTicket) || highTicket < 0 || highTicket > this.#ticket) deny('INVALID_PAYLOAD');
    let next = this.#head;
    return Object.freeze({ highTicket, next: () => {
      const node = next;
      if (!node || node.ticket > highTicket) return { done: true, value: null };
      next = node.next;
      // Exactly one allocation node per call, including H/stale nodes. The
      // coordinator accounts for each visit instead of hiding a full scan here.
      if (this.#queue.get(node.userId) !== node) return { done: false, value: null };
      const a = this.#accounts.get(node.userId), c = this.#connections.get(a.owner?.connectionId);
      return { done: false, value: { userId: a.userId, ...copy(a.search), owner: copy(a.owner), connectionGeneration: c?.generation, actor: copy(c?.actor) } };
    } });
  }
  searchCurrent(capture, ready = true) {
    const a = this.#accounts.get(capture.userId), c = a?.owner && this.#connections.get(a.owner.connectionId);
    return Boolean(a && c && a.state === 'QUEUED' && this.#queue.has(a.userId) && a.search?.searchId === capture.searchId
      && a.intent === capture.generation && a.owner.generation === capture.owner.generation && c.generation === capture.connectionGeneration
      && c.actor.tokenExpiresAt > this.wall() && this.now() < a.search.deadline && (!ready || this.#availability(a) === 'READY'));
  }
  reserve(left, right) {
    if (left.userId === right.userId || !this.searchCurrent(left) || !this.searchCurrent(right)) return null;
    if (this.#reservations.size >= this.limits.reservationWorkers) return null;
    if (this.#proofs.size + this.#reservations.size >= this.limits.recovery) return null;
    const id = uuid(this.id()), creationKey = uuid(this.id()), roomKey = uuid(this.id());
    if (this.#reservations.has(id) || this.#proofs.has(id) || id === creationKey || id === roomKey || creationKey === roomKey) deny('ENGINE_ID_COLLISION', 500);
    const users = [left, right].sort((a, b) => a.userId.localeCompare(b.userId));
    const r = { id, creationKey, roomKey, captures: copy(users), deadline: Math.min(this.now() + this.limits.reservationMs, ...users.map(user => user.deadline)), invalid: false, reason: null };
    const before = this.#before(users.map(user => user.userId));
    for (const capture of users) {
      const a = this.#accounts.get(capture.userId), node = this.#queue.get(capture.userId);
      this.#queue.delete(a.userId); this.#held.set(a.userId, node); node.location = 'H'; a.reservationId = id; a.state = 'MATCHING';
    }
    this.#reservations.set(id, r); this.#finish(before); return copy(r);
  }
  reservation(id) { return copy(this.#reservations.get(id)); }
  reservationCurrent(id) {
    const r = this.#reservations.get(id);
    return Boolean(r && !r.invalid && this.now() < r.deadline && r.captures.every(capture => {
      const a = this.#accounts.get(capture.userId), c = a?.owner && this.#connections.get(a.owner.connectionId);
      return a && c && a.state === 'MATCHING' && a.reservationId === id && a.intent === capture.generation
        && a.search?.searchId === capture.searchId && a.owner.generation === capture.owner.generation
        && c.generation === capture.connectionGeneration && c.actor.tokenExpiresAt > this.wall()
        && this.now() < capture.deadline && this.#availability(a) === 'READY';
    }));
  }
  #invalidate(r, reason) {
    r.invalid = true; r.reason ??= reason;
    for (const capture of r.captures) this.#accounts.get(capture.userId)?.recovery.add(r.id);
  }
  invalidateReservation(id, reason = 'activation_failed') {
    const r = this.#reservations.get(id); if (!r) return null;
    const before = this.#before(r.captures.map(capture => capture.userId)); this.#invalidate(r, reason); this.#finish(before); return copy(r);
  }
  cancel(connectionId, searchId, reason = 'search_cancelled') {
    uuid(searchId);
    const c = this.#connection(connectionId), a = this.#accounts.get(c.userId); this.#owner(a, connectionId);
    if (a.state === 'MATCHED') deny('ALREADY_MATCHED');
    if (a.search?.searchId !== searchId) {
      if (!a.search && !a.matchId && a.lastSearch?.searchId === searchId && a.lastSearch.connectionId === connectionId && a.lastSearch.intent === a.intent) return { code: 'ALREADY_CANCELLED', settled: !a.reservationId, reservationId: a.reservationId, affected: [a.userId] };
      deny('STALE_SEARCH');
    }
    const r = this.#reservations.get(a.reservationId), before = this.#before(r ? r.captures.map(item => item.userId) : [a.userId]);
    if (r) this.#invalidate(r, reason); else this.#removeAllocation(this.#queue.get(a.userId));
    this.#stopSearch(a, connectionId); this.#finish(before);
    return { code: 'CANCELLED', settled: !r, reservationId: r?.id ?? null, affected: r ? r.captures.map(item => item.userId) : [a.userId] };
  }
  rollback(id, eligible) {
    const r = this.#reservations.get(id); if (!r || !r.invalid) return null;
    const before = this.#before(r.captures.map(capture => capture.userId)), requeued = [];
    for (const capture of r.captures) {
      const a = this.#accounts.get(capture.userId), node = this.#held.get(capture.userId), c = a.owner && this.#connections.get(a.owner.connectionId);
      if (!node || node.generation !== capture.generation || a.reservationId !== id) deny('ENGINE_INVARIANT', 500);
      const continuing = eligible.has(a.userId) && c && a.owner.generation === capture.owner.generation && c.generation === capture.connectionGeneration
        && a.search?.searchId === capture.searchId && a.intent === capture.generation && this.now() < capture.deadline
        && c.actor.tokenExpiresAt > this.wall() && this.#global !== 'DRAINING';
      if (continuing) {
        this.#held.delete(a.userId); this.#queue.set(a.userId, node); node.location = 'Q'; a.state = 'QUEUED'; requeued.push(a.userId);
      } else { this.#removeAllocation(node); if (a.search?.searchId === capture.searchId) this.#stopSearch(a, capture.owner.connectionId); }
      a.reservationId = null; a.recovery.delete(id);
    }
    this.#reservations.delete(id); this.#finish(before); return { affected: r.captures.map(capture => capture.userId), requeued };
  }
  publish(id, row) {
    const r = this.#reservations.get(id); if (!r || !this.reservationCurrent(id)) deny('STALE_SEARCH');
    if (row.id !== id || row.creation_key !== r.creationKey || row.server_epoch !== this.epoch || row.deployment_id !== this.scope
      || row.status !== 'ACTIVE' || row.publication_state !== 'UNPUBLISHED' || !Number.isSafeInteger(row.started_at)
      || row.user_a_id !== r.captures[0].userId || row.user_b_id !== r.captures[1].userId) deny('ENGINE_HISTORY_INVALID', 503);
    const before = this.#before(r.captures.map(capture => capture.userId));
    const match = { id, creationKey: r.creationKey, roomKey: r.roomKey, users: r.captures.map(capture => capture.userId),
      owners: r.captures.map(capture => capture.owner.connectionId), captures: copy(r.captures), startedAt: row.started_at };
    for (const capture of r.captures) {
      const a = this.#accounts.get(capture.userId); this.#removeAllocation(this.#held.get(a.userId));
      a.search = null; a.reservationId = null; a.matchId = id; a.state = 'MATCHED'; this.#matchByAccount.set(a.userId, id);
    }
    this.#matches.set(id, match); this.#proofs.set(id, { ...copy(match), endedAt: null, persisted: false }); this.#reservations.delete(id);
    this.#finish(before); return copy(match);
  }
  active(id) { return copy(this.#matches.get(id)); }
  proof(id) { return copy(this.#proofs.get(id)); }
  publicationProof(row) {
    const p = this.#proofs.get(row.id);
    return Boolean(p && row.creation_key === p.creationKey && row.server_epoch === this.epoch && row.deployment_id === this.scope
      && row.user_a_id === p.users[0] && row.user_b_id === p.users[1] && row.started_at === p.startedAt
      && ['ACTIVE', 'ENDED'].includes(row.status) && ['UNPUBLISHED', 'PUBLISHED'].includes(row.publication_state));
  }
  markPersisted(id) { const proof = this.#proofs.get(id); if (proof) proof.persisted = true; }
  #end(id, { initiator = null, reason = 'service_error', release = false, endedAt = this.wall() } = {}) {
    const match = this.#matches.get(id); if (!match) return null;
    const ending = { ...copy(match), initiator, reason, endedAt };
    for (let index = 0; index < match.users.length; index++) {
      const a = this.#accounts.get(match.users[index]), other = match.users[1 - index];
      a.matchId = null; a.state = this.#base(a); a.intent = this.#next(); a.recovery.add(id);
      if (release && a.userId === initiator || !a.connections.has(a.owner?.connectionId)) a.owner = null;
      a.lastTerminal = { matchId: id, connectionId: match.owners[index], intent: a.intent, endedAt };
      a.recent = a.recent.filter(item => item.userId !== other && this.now() < item.at + this.limits.recentMs);
      a.recent.push({ userId: other, at: this.now() }); if (a.recent.length > this.limits.recentCount) a.recent.shift();
      this.#matchByAccount.delete(a.userId);
    }
    this.#proofs.get(id).endedAt = endedAt; this.#matches.delete(id); return ending;
  }
  end(id, options) {
    const match = this.#matches.get(id); if (!match) return null;
    const before = this.#before(match.users), ending = this.#end(id, options); this.#finish(before); return ending;
  }
  confirmEnd(id) {
    const proof = this.#proofs.get(id); if (!proof || this.#matches.has(id)) return false;
    const before = this.#before(proof.users);
    for (const userId of proof.users) this.#accounts.get(userId)?.recovery.delete(id);
    this.#proofs.delete(id); this.#finish(before); return true;
  }
  claimSafety(connectionId) {
    const c = this.#connection(connectionId), a = this.#accounts.get(c.userId); this.#owner(a, connectionId);
    if (this.#availability(a) !== 'READY') deny('SERVICE_UNAVAILABLE', 503);
    if (a.owner) return { acquired: false, generation: a.owner.generation };
    if (a.state !== 'IDLE') deny('INVALID_STATE');
    const before = this.#before([a.userId]);
    a.owner = { connectionId, sessionId: c.actor.sessionId, generation: this.#next() }; a.intent = this.#next();
    this.#finish(before); return { acquired: true, generation: a.owner.generation };
  }
  releaseIdle(connectionId) {
    const c = this.#connection(connectionId), a = this.#accounts.get(c.userId); this.#owner(a, connectionId);
    if (a.state !== 'IDLE') deny('INVALID_STATE');
    const before = this.#before([a.userId]); a.owner = null; a.intent = this.#next(); this.#finish(before); return a.userId;
  }
  acceptSkip(connectionId, matchId) {
    const c = this.#connection(connectionId), a = this.#accounts.get(c.userId); this.#owner(a, connectionId);
    if (a.matchId !== matchId || a.state !== 'MATCHED') deny('STALE_MATCH');
    if (this.#availability(a) !== 'READY') deny('SERVICE_UNAVAILABLE', 503);
    if (a.lastSkip !== null && this.now() < a.lastSkip + this.limits.skipMs) deny('SKIP_COOLDOWN', 429);
    a.lastSkip = this.now();
  }
  disconnect(connectionId, reason = 'disconnect') {
    const c = this.#connections.get(connectionId); if (!c) return null;
    const a = this.#accounts.get(c.userId), r = this.#reservations.get(a.reservationId), match = this.#matches.get(a.matchId);
    const affected = match?.users ?? r?.captures.map(item => item.userId) ?? [a.userId], before = this.#before(affected), owner = a.owner?.connectionId === connectionId;
    a.connections.delete(connectionId); this.#connections.delete(connectionId); let ending = null;
    if (owner) {
      if (match) ending = this.#end(match.id, { initiator: a.userId, reason, release: true });
      else if (r) { this.#invalidate(r, reason); this.#stopSearch(a, connectionId); }
      else { const node = this.#queue.get(a.userId); if (node) this.#removeAllocation(node); this.#stopSearch(a, connectionId); }
    }
    if (!a.connections.size) { this.#online--; a.state = 'OFFLINE'; a.owner = null; a.offlineAt = this.now(); }
    this.#finish(before); return { affected, ending, reservationId: owner ? r?.id ?? null : null };
  }
  setAvailability(value) {
    if (!['READY', 'RECOVERING', 'DRAINING'].includes(value)) deny('ENGINE_CONFIGURATION_INVALID', 500);
    if (this.#global === 'DRAINING' || this.#global === value) return false;
    const before = this.#before([...this.#accounts.keys()]); this.#global = value; this.#finish(before); return true;
  }
  get availability() { return this.#global; }
  nextSearchDeadline() {
    let next = Infinity;
    // Fixed-duration searches follow original allocation/ticket order, even
    // after rollback. Cancelled H holders do not create an expired-timer spin.
    for (let node = this.#head; node; node = node.next) {
      const a = this.#accounts.get(node.userId);
      if (a.search && a.owner) { next = a.search.deadline; break; }
    }
    for (const r of this.#reservations.values()) if (!r.invalid) next = Math.min(next, r.deadline);
    return next;
  }
  sweepBatch() {
    if (!this.#maintenance) { this.#maintenance = this.#accounts.values(); this.#remaining = this.#accounts.size; }
    const events = [], started = this.now(); let visited = 0;
    while (this.#remaining && visited < this.limits.batch && this.now() - started < this.limits.sliceMs) {
      const next = this.#maintenance.next(); if (next.done) { this.#remaining = 0; break; }
      const a = next.value; this.#remaining--; visited++;
      for (const connectionId of a.connections) if (this.#connections.get(connectionId).actor.tokenExpiresAt <= this.wall()) events.push({ type: 'connection', connectionId });
      if (a.search && this.now() >= a.search.deadline && a.owner) events.push({ type: 'search', connectionId: a.owner.connectionId, searchId: a.search.searchId });
      const r = this.#reservations.get(a.reservationId); if (r && !r.invalid && this.now() >= r.deadline) events.push({ type: 'reservation', id: r.id });
      a.recent = a.recent.filter(item => this.now() < item.at + this.limits.recentMs);
      if (!a.connections.size && !a.recovery.size && !a.reservationId && !this.#allocations.has(a.userId) && this.now() >= a.offlineAt + this.limits.offlineMs) this.#accounts.delete(a.userId);
    }
    const done = this.#remaining === 0; if (done) this.#maintenance = null;
    if (this.audit) this.assertInvariants(); return { events, visited, done };
  }
  snapshot(connectionId) {
    const c = this.#connection(connectionId), a = this.#accounts.get(c.userId), self = a.owner?.connectionId === connectionId;
    return { epoch: this.epoch, revision: a.revision, state: a.state, ownership: !a.owner ? 'none' : self ? 'self' : 'other',
      availability: this.#availability(a), search: self && ['QUEUED', 'MATCHING'].includes(a.state) ? { searchId: a.search.searchId, deadlineAt: a.search.deadlineAt } : null,
      match: self && a.state === 'MATCHED' ? { matchId: a.matchId, mode: 'text', partner: { ...partner } } : null };
  }
  gauges() {
    return { accounts: this.#accounts.size, online: this.#online, connections: this.#connections.size, queued: this.#queue.size, held: this.#held.size,
      allocated: this.#allocations.size, reservations: this.#reservations.size, matches: this.#matches.size, matchMappings: this.#matchByAccount.size, proofs: this.#proofs.size };
  }
  assertInvariants() {
    const check = value => { if (!value) deny('ENGINE_INVARIANT', 500); };
    const g = this.gauges(); check(g.accounts <= this.limits.retainedAccounts && g.connections <= this.limits.connections);
    check(g.allocated <= this.limits.capacity && g.queued + g.held === g.allocated && this.#searchIds.size === g.allocated
      && g.proofs + g.reservations <= this.limits.recovery && g.reservations <= this.limits.reservationWorkers && g.matchMappings === 2 * g.matches);
    let nodes = 0, previous = null;
    for (let node = this.#head; node; node = node.next) {
      check(++nodes <= this.limits.capacity && node.prev === previous && (!previous || previous.ticket < node.ticket));
      check(this.#allocations.get(node.userId) === node && (node.location === 'Q' ? this.#queue.get(node.userId) === node && !this.#held.has(node.userId) : this.#held.get(node.userId) === node && !this.#queue.has(node.userId)));
      previous = node;
    }
    check(nodes === g.allocated && previous === this.#tail);
    let online = 0, connections = 0;
    for (const a of this.#accounts.values()) {
      check(ACCOUNT_STATES.includes(a.state) && Number.isSafeInteger(a.revision) && a.revision >= 0 && a.recent.length <= this.limits.recentCount);
      check(a.connections.size <= this.limits.connectionsPerAccount); if (a.connections.size) online++; connections += a.connections.size;
      check((a.state === 'OFFLINE') === (a.connections.size === 0));
      if (a.owner) { const c = this.#connections.get(a.owner.connectionId); check(c && c.userId === a.userId && c.actor.sessionId === a.owner.sessionId && a.connections.has(c.connectionId)); }
      for (const id of a.connections) check(this.#connections.get(id)?.userId === a.userId);
      if (a.state === 'QUEUED') check(a.owner && a.search && this.#queue.get(a.userId)?.generation === a.intent && !a.reservationId && !a.matchId);
      else check(!this.#queue.has(a.userId));
      if (a.state === 'MATCHING') check(a.owner && a.search && this.#reservations.get(a.reservationId)?.captures.some(c => c.userId === a.userId) && this.#held.has(a.userId));
      if (a.reservationId) check(this.#held.has(a.userId) && this.#reservations.has(a.reservationId));
      if (a.state === 'MATCHED') check(a.owner && a.matchId && !a.search && !this.#allocations.has(a.userId) && this.#matches.get(a.matchId)?.users.includes(a.userId) && this.#matchByAccount.get(a.userId) === a.matchId);
      else check(!a.matchId && !this.#matchByAccount.has(a.userId));
    }
    check(connections === g.connections && online === this.#online && online <= this.limits.onlineAccounts);
    for (const r of this.#reservations.values()) for (const c of r.captures) check(this.#accounts.get(c.userId)?.reservationId === r.id && this.#held.get(c.userId)?.generation === c.generation);
    for (const m of this.#matches.values()) check(m.users.length === 2 && m.users[0] < m.users[1] && this.#proofs.has(m.id) && m.users.every(id => this.#accounts.get(id)?.matchId === m.id));
    return true;
  }
}
