import assert from 'node:assert/strict';
import { MatchingEngine } from '../../src/matchmaking/engine.js';
import { withDeadline, currentDeadline, recordCommit } from '../../src/matchmaking/deadline.js';
import { FoundationError, DAY } from '../../src/matchmaking/validation.js';
import { fid } from './foundation-store.js';

export const turn = () => new Promise(resolve => setImmediate(resolve));
export class EngineClock {
  time = 0; sequence = 0; jobs = new Map();
  now = () => this.time;
  setTimeout = (fn, delay) => { const id = ++this.sequence; this.jobs.set(id, { at: this.time + delay, fn }); return id; };
  clearTimeout = id => this.jobs.delete(id);
  advance(ms) {
    this.time += ms;
    for (;;) {
      const next = [...this.jobs].filter(([, job]) => job.at <= this.time).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break; this.jobs.delete(next[0]); next[1].fn();
    }
  }
}

// Offline logical-boundary model. It deliberately does not model network/SQL
// latency or replace the existing real-repository/driver deadline regressions.
export async function engineFixture({ limits = {}, randomIndex = () => 0, repositoryFactory = null, actorFactory = null, boot = true } = {}) {
  const clock = new EngineClock(), wall = () => 200 * DAY + clock.now(), hooks = new Map(), rows = new Map(), users = new Map(), blocked = new Set();
  const notifications = [], log = [], roomsByKey = new Map(), controls = [];
  const context = { clock, wall, hooks, rows, users, blocked, engine: null }; let nextId = 100000;
  const record = name => {
    if (log.length >= 20000) throw new Error('Offline model log bound exceeded');
    const budget = currentDeadline(); log.push({ name, at: clock.now(), deadline: budget?.deadline ?? null, reservationDeadline: budget?.reservationDeadline ?? null });
  };
  const at = async (name, value) => { record(name); const hook = hooks.get(name); if (hook) await hook(value); };
  const actor = actorFactory ?? (n => ({ userId: fid(n), sessionId: fid(n + 2000), tokenExpiresAt: wall() + DAY }));
  const validate = actors => {
    for (const a of actors) if (users.get(a.userId)?.eligible !== true || a.tokenExpiresAt <= wall()) throw new FoundationError('ACCOUNT_INELIGIBLE', 403);
  };
  const repository = repositoryFactory ? repositoryFactory(context) : {
    scope: fid(8001), epoch: fid(8000), domains: new Set(['college.test']),
    withDeadline: (options, work) => withDeadline({ now: clock.now, timers: clock, ...options }, work),
    async currentEligibility(actors) {
      return this.withDeadline({}, async budget => { await at('eligibility', actors); budget.check(); validate(actors); return true; });
    },
    async createPending(input) {
      return this.withDeadline({}, async budget => {
        await at('create:before', input); budget.check(); validate(input.actors);
        const ids = input.actors.map(a => a.userId).sort();
        if (blocked.has(ids.join(':'))) throw new FoundationError('PAIR_BLOCKED', 403);
        const prior = [...rows.values()].find(row => row.creation_key === input.creationKey);
        if (prior) return structuredClone(prior);
        if ([...rows.values()].some(row => ['PENDING', 'ACTIVE'].includes(row.status) && [row.user_a_id, row.user_b_id].some(id => ids.includes(id)))) throw new FoundationError('ACCOUNT_ALREADY_PENDING_OR_ACTIVE', 409);
        const row = { id: input.id, creation_key: input.creationKey, deployment_id: this.scope, server_epoch: this.epoch,
          user_a_id: ids[0], user_b_id: ids[1], status: 'PENDING', publication_state: 'UNPUBLISHED', created_at: input.createdAt, started_at: null, ended_at: null, end_reason: null };
        rows.set(row.id, row); recordCommit({ kind: 'create', id: row.id, creationKey: row.creation_key });
        await at('create:response', row); return structuredClone(row);
      });
    },
    async activate(id, actors) {
      return this.withDeadline({}, async budget => {
        await at('activate:before', id); budget.check(); validate(actors); const row = rows.get(id);
        if (blocked.has([row.user_a_id, row.user_b_id].join(':'))) throw new FoundationError('PAIR_BLOCKED', 403);
        if (row.status !== 'PENDING' || row.publication_state !== 'UNPUBLISHED') throw new FoundationError('INVALID_STATE', 409);
        row.status = 'ACTIVE'; row.started_at = wall(); recordCommit({ kind: 'activate', matchId: id });
        await at('activate:response', row); return structuredClone(row);
      });
    },
    async markPublished(id) {
      return this.withDeadline({}, async budget => {
        await at('marker:before', id); budget.check(); const row = rows.get(id);
        if (!context.engine.publicationProof(row)) throw new FoundationError('PUBLICATION_PROOF_REQUIRED', 409);
        row.publication_state = 'PUBLISHED'; recordCommit({ kind: 'publication', matchId: id });
        await at('marker:response', row); return structuredClone(row);
      });
    },
    async terminate(id, reason, { disposition = null, endedAt = wall() } = {}) {
      return this.withDeadline({}, async budget => {
        await at('end:before', { id, reason, disposition }); budget.check(); const row = rows.get(id);
        if (row.publication_state === 'PUBLISHED' && disposition) throw new FoundationError('INVALID_STATE', 409);
        if (row.status !== 'ENDED') Object.assign(row, { status: 'ENDED', ended_at: endedAt, end_reason: reason });
        if (disposition) row.publication_state = disposition;
        recordCommit({ kind: 'terminate', matchId: id }); await at('end:response', row); return structuredClone(row);
      });
    },
    async reconcileCreation({ creationKey, userIds }) {
      return this.withDeadline({}, async budget => {
        await at('reconcile', { creationKey, userIds }); budget.check();
        const row = [...rows.values()].find(r => r.creation_key === creationKey && r.deployment_id === this.scope);
        return { outcome: row ? 'PRESENT' : 'ABSENT', match: row ? structuredClone(row) : null };
      });
    },
    async staleCandidates(limit) {
      await at('startup:read', limit);
      return [...rows.values()].filter(row => row.deployment_id === this.scope && row.server_epoch !== this.epoch
        && (row.status !== 'ENDED' || row.publication_state === 'UNPUBLISHED')).slice(0, limit).map(row => row.id);
    },
    async classifyInterrupted(id) {
      await at('startup:classify', id); const row = rows.get(id);
      Object.assign(row, { publication_state: row.publication_state === 'PUBLISHED' ? 'PUBLISHED' : row.status === 'PENDING' ? 'ABORTED' : 'UNCERTAIN',
        status: 'ENDED', ended_at: row.ended_at ?? wall(), end_reason: row.end_reason ?? 'server_restart' });
      return structuredClone(row);
    }
  };
  const reader = {
    async eligibility(actors) {
      await at('candidate:eligibility', actors);
      return new Map(actors.map(a => [a.userId, users.get(a.userId)?.eligible === true && a.tokenExpiresAt > wall()]));
    },
    async blocks(anchor, candidates) { await at('candidate:blocks', { anchor, candidates }); return new Set(candidates.filter(id => blocked.has([anchor, id].sort().join(':')))); },
    async health() { await at('health'); return true; }
  };
  const ready = (handle, owners) => {
    const room = roomsByKey.get(handle?.roomKey);
    return Boolean(room && room.owners.length === 2 && new Set(room.owners).size === 2 && owners.every(id => room.owners.includes(id) && context.engine.state.connection(id)));
  };
  const rooms = {
    async prepare(input) {
      await at('room:prepare:before', input); const room = { roomKey: input.roomKey, owners: [...input.owners] };
      roomsByKey.set(input.roomKey, room); await at('room:prepare:response', room); return room;
    },
    async verify(handle, owners) { await at('room:verify', handle); return ready(handle, owners); },
    ready,
    async dispose(input) { await at('room:dispose:before', input); roomsByKey.delete(input.roomKey); await at('room:dispose:response', input); return true; }
  };
  const engine = new MatchingEngine({ repository, reader, rooms, actorGuard: a => users.get(a.userId)?.guard !== false,
    now: clock.now, wall, timers: clock, randomIndex, id: () => fid(nextId++), limits, audit: true,
    notify(batch) {
      const hook = hooks.get('notify'); if (hook) hook(batch);
      if (notifications.length + batch.length > 16384) throw new Error('Offline notification log bound exceeded');
      notifications.push(...structuredClone(batch));
    }
  });
  context.engine = engine; if (boot) assert.equal(await engine.boot(), true);
  const connect = async (n, connectionId = 'c' + n) => { const a = actor(n); if (!users.has(a.userId)) users.set(a.userId, { eligible: true, guard: true }); return engine.connect(connectionId, a); };
  const join = async n => { if (!engine.state.connection('c' + n)) await connect(n); return engine.join('c' + n); };
  const drive = async (steps = 20, advance = 250) => {
    for (let n = 0; n < steps; n++) { await engine.step(); await turn(); engine.assertInvariants(); clock.advance(advance); }
  };
  const defer = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); const control = { promise, resolve, reject }; controls.push(control); return control; };
  const cleanup = async () => {
    hooks.clear(); for (const control of controls) control.resolve();
    let result;
    for (let n = 0; n < 30; n++) { result = await engine.shutdown(); if (result.drained) break; clock.advance(1000); await turn(); }
    assert.equal(result.drained, true, 'all owned model jobs must settle');
    clock.advance(POLICY_OFFLINE);
    for (let n = 0; n < 60 && engine.state.gauges().accounts; n++) { await engine.step(); clock.advance(1000); }
    assert.equal(engine.gauges().allocated, 0); assert.equal(engine.gauges().proofs, 0); assert.equal(engine.gauges().connections, 0);
    assert.equal(engine.gauges().accounts, 0); assert.equal(engine.gauges().matches, 0); assert.equal(engine.gauges().reservations, 0);
    assert.equal(engine.gauges().jobs, 0); assert.equal(engine.gauges().pendingExpiryEvents, 0);
    assert.equal(engine.gauges().tasks, 0); assert.equal(engine.gauges().commands, 0); assert.equal(clock.jobs.size, 0); assert.equal(roomsByKey.size, 0); engine.assertInvariants();
  };
  return { ...context, engine, repository, reader, rooms, roomsByKey, notifications, log, actor, connect, join, drive, defer, cleanup, turn };
}
const POLICY_OFFLINE = 300000;
