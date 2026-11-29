import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineFixture, turn } from './helpers/engine-fixture.js';
import { FoundationError } from '../src/matchmaking/validation.js';
import { fid, foundationStore } from './helpers/foundation-store.js';

async function setup(t, options) { const f = await engineFixture(options); t.after(() => f.cleanup()); return f; }

const prePublication = ['candidate:eligibility', 'candidate:blocks', 'create:before', 'create:response',
  'room:prepare:before', 'room:prepare:response', 'room:verify', 'activate:before', 'activate:response'];
for (const phase of [...prePublication, 'marker:before', 'marker:response']) test('MM-RACE-006/007/017: disconnect at ' + phase, async t => {
  const f = await setup(t), gate = f.defer(); let entered = false;
  f.hooks.set(phase, () => { entered = true; return gate.promise; });
  await f.join(1); await f.join(2);
  let selection;
  for (let n = 0; n < 6 && !entered; n++) { selection = f.engine.step(); selection.catch(() => {}); await turn(); if (!entered) f.clock.advance(250); }
  assert.equal(entered, true); const hadPublished = f.engine.gauges().metrics.publications;
  f.engine.disconnect('c1'); assert.equal(f.engine.state.account(fid(1)).state, 'OFFLINE');
  if (!hadPublished && f.engine.gauges().reservations) assert.equal(f.engine.gauges().held, 2);
  gate.resolve(); f.hooks.delete(phase); await selection; await f.drive(10);
  assert.equal(f.engine.gauges().matches, 0); assert.equal(f.engine.gauges().held, 0); assert.equal(f.roomsByKey.size, 0);
  if (!hadPublished) {
    assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 0);
    assert.equal(f.notifications.filter(n => n.event === 'match:ended').length, 0);
    for (const row of f.rows.values()) assert.equal(row.publication_state, 'ABORTED');
  } else for (const row of f.rows.values()) assert.equal(row.publication_state, 'PUBLISHED');
  f.engine.assertInvariants();
});

test('MM-STATE-017/MM-RACE-029 model: second room guard after durable ACTIVE still cannot publish a cancelled generation', async t => {
  const f = await setup(t), gate = f.defer(); let calls = 0;
  f.hooks.set('room:verify', () => { if (++calls === 2) return gate.promise; });
  await f.join(1); await f.join(2); await f.engine.step(); await turn();
  assert.equal([...f.rows.values()][0].status, 'ACTIVE'); assert.equal(f.engine.gauges().matches, 0);
  const cancelled = f.engine.cancel('c1', f.engine.state.account(fid(1)).search.searchId); cancelled.catch(() => {});
  gate.resolve(); f.hooks.delete('room:verify'); await f.drive(6); assert.equal((await cancelled).code, 'CANCELLED');
  const row = [...f.rows.values()][0]; assert.equal(row.status, 'ENDED'); assert.equal(row.publication_state, 'ABORTED');
  assert.equal(f.notifications.filter(n => n.event === 'match:found' || n.event === 'match:ended').length, 0);
});

test('MM-QUEUE-016: a known failed attempt restores the original tickets and deadlines', async t => {
  const f = await setup(t); await f.join(1); await f.join(2);
  const before = f.engine.state.queued().map(c => [c.searchId, c.ticket, c.deadline]);
  f.hooks.set('create:before', () => { throw new FoundationError('PAIR_BLOCKED', 403); });
  await f.engine.step(); await turn(); assert.equal(f.engine.gauges().held, 2);
  f.hooks.delete('create:before'); await f.engine.step(); await turn();
  assert.deepEqual(f.engine.state.queued().map(c => [c.searchId, c.ticket, c.deadline]), before);
  assert.equal(f.engine.gauges().held, 0); assert.equal(f.rows.size, 0);
});

test('MM-QUEUE-015: stale eligibility is removed rather than retried or published', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); f.users.get(fid(2)).eligible = false;
  await f.drive(6); assert.equal(f.engine.state.account(fid(2)).state, 'IDLE');
  assert.equal(f.engine.state.snapshot('c2').ownership, 'none'); assert.equal(f.engine.gauges().matches, 0);
  const queries = f.engine.gauges().metrics.candidateStatements; await f.drive(6);
  assert.equal(f.engine.gauges().metrics.candidateStatements, queries);
});

test('MM-RACE-017: cumulative work inherits one five-second reservation, never a new budget per phase', async t => {
  const f = await setup(t); await f.join(1); await f.join(2);
  for (const [phase, ms] of [['create:response', 2000], ['room:prepare:response', 2000], ['activate:response', 1001]])
    f.hooks.set(phase, () => { f.hooks.delete(phase); f.clock.advance(ms); });
  await f.engine.step(); await turn();
  const calls = f.log.filter(l => ['create:before', 'activate:before', 'room:prepare:before'].includes(l.name));
  assert.ok(calls.every(call => call.deadline === 5000)); assert.equal(f.engine.gauges().matches, 0);
  assert.equal(f.engine.gauges().held, 2); assert.equal([...f.rows.values()][0].status, 'ACTIVE');
  await f.engine.step(); await turn(); assert.equal([...f.rows.values()][0].publication_state, 'ABORTED');
  assert.equal(f.engine.gauges().held, 0); assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 0);
});

test('MM-RACE-017: the original search expiry clips the reservation below five seconds', async t => {
  const f = await setup(t); await f.join(1); f.clock.advance(118000); await f.join(2);
  const gate = f.defer(); f.hooks.set('create:response', () => gate.promise);
  await f.engine.step(); await turn(); assert.equal(f.log.find(l => l.name === 'create:before').deadline, 120000);
  f.clock.advance(2000); f.engine.step(); await turn(); assert.equal(f.engine.state.account(fid(1)).state, 'IDLE');
  assert.equal(f.engine.gauges().held, 2); gate.resolve(); f.hooks.delete('create:response'); await f.drive(8);
  assert.equal(f.engine.state.account(fid(2)).state, 'QUEUED'); assert.equal(f.engine.state.account(fid(2)).search.deadline, 238000);
  assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 0);
});

test('MM-RACE-017: background reservations do not inherit an already acknowledged join handler deadline', async t => {
  const f = await setup(t); await f.connect(1); await f.connect(2);
  let once = true; f.hooks.set('eligibility', () => { if (once) { once = false; f.clock.advance(7900); } });
  await f.engine.join('c1'); f.hooks.delete('eligibility'); await f.engine.join('c2');
  f.hooks.set('create:response', () => { f.hooks.delete('create:response'); f.clock.advance(400); });
  await f.drive(3); const call = f.log.find(l => l.name === 'create:before');
  assert.equal(call.deadline, 12900); assert.equal(call.reservationDeadline, 12900);
  assert.equal(f.engine.gauges().matches, 1); assert.ok(f.clock.now() > 8000);
});

test('MM-RACE-007/020 core: same-origin leave invalidates pending join; a secondary cannot cancel it', async t => {
  const f = await setup(t); await f.connect(1); await f.connect(1, 'second'); const gate = f.defer();
  f.hooks.set('eligibility', () => gate.promise);
  const pending = f.engine.join('c1'), duplicate = f.engine.join('c1'); assert.equal(pending, duplicate);
  const rejected = assert.rejects(pending, { code: 'SERVICE_UNAVAILABLE' });
  await assert.rejects(f.engine.leave('second'), { code: 'OWNERSHIP_CONFLICT' });
  const left = f.engine.leave('c1'); gate.resolve(); f.hooks.delete('eligibility'); await rejected;
  assert.equal((await left).code, 'LEFT'); assert.equal(f.engine.gauges().allocated, 0); assert.equal(f.engine.state.snapshot('c1').ownership, 'none');
});

test('MM-RACE-007: stale connection generations never restore presence or a search', async t => {
  const f = await setup(t), gate = f.defer(); f.hooks.set('eligibility', () => gate.promise);
  const connecting = f.connect(1, 'old'), rejected = assert.rejects(connecting, { code: 'SERVICE_UNAVAILABLE' });
  f.engine.disconnect('old'); gate.resolve(); f.hooks.delete('eligibility'); await rejected;
  assert.equal(f.engine.gauges().connections, 0); await f.connect(1, 'new'); assert.equal(f.engine.state.snapshot('new').state, 'IDLE');
  assert.equal(f.engine.state.snapshot('new').ownership, 'none'); assert.equal(f.engine.gauges().allocated, 0);
});

test('MM-RACE-016: uncertain terminal write retains RECOVERING until the same original ending is definitive', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); await f.drive(3);
  const matchId = f.engine.state.account(fid(1)).matchId;
  f.hooks.set('end:response', () => { f.hooks.delete('end:response'); throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503); });
  const leaving = f.engine.leave('c1', { matchId }); leaving.catch(() => {}); await turn();
  assert.equal(f.engine.gauges().matches, 0); assert.equal(f.engine.state.snapshot('c2').availability, 'RECOVERING');
  const endedAt = f.rows.get(matchId).ended_at; await assert.rejects(f.engine.join('c2'), { code: 'SERVICE_UNAVAILABLE' });
  await f.drive(8); assert.equal((await leaving).code, 'LEFT'); assert.equal(f.rows.get(matchId).ended_at, endedAt);
  assert.equal(f.rows.get(matchId).publication_state, 'PUBLISHED'); assert.equal(f.engine.state.snapshot('c2').availability, 'READY');
  assert.equal((await f.engine.leave('c1', { matchId })).code, 'ALREADY_ENDED');
});

test('MM-STATE-017/MM-ROOM-012 model: marker uncertainty preserves published truth and trusted proof', async t => {
  const f = await setup(t); f.hooks.set('marker:response', () => { f.hooks.delete('marker:response'); throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503); });
  await f.join(1); await f.join(2); await f.drive(3);
  const row = [...f.rows.values()][0]; assert.equal(row.publication_state, 'PUBLISHED'); assert.equal(f.engine.publicationProof(row), true);
  await f.drive(8); assert.equal(f.engine.gauges().matches, 1); assert.equal(f.engine.state.snapshot('c1').availability, 'READY');
  assert.equal(f.rows.size, 1); assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 2);
});

test('MM-RACE-013 model: extra room member cannot create a visible or safety-eligible match', async t => {
  const f = await setup(t); f.hooks.set('room:prepare:response', room => { room.owners.push('foreign'); });
  await f.join(1); await f.join(2); await f.engine.step(); await turn(); f.hooks.delete('room:prepare:response');
  assert.equal(f.engine.gauges().held, 2); await f.engine.step(); await turn();
  assert.equal([...f.rows.values()][0].publication_state, 'ABORTED'); assert.equal(f.roomsByKey.size, 0);
  assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 0);
});

test('MM-RACE-006 model: delayed room disposal keeps capacity and prevents premature durable compensation', async t => {
  const f = await setup(t), ready = f.defer(), disposed = f.defer(); f.hooks.set('room:prepare:response', () => ready.promise);
  await f.join(1); await f.join(2); await f.engine.step(); await turn();
  const cancel = f.engine.cancel('c1', f.engine.state.account(fid(1)).search.searchId); cancel.catch(() => {});
  ready.resolve(); f.hooks.delete('room:prepare:response'); f.hooks.set('room:dispose:before', () => disposed.promise);
  await turn(); f.engine.step(); await turn(); assert.equal(f.engine.gauges().held, 2);
  assert.equal(f.log.filter(l => l.name === 'reconcile').length, 0);
  disposed.resolve(); f.hooks.delete('room:dispose:before'); await f.drive(4);
  assert.equal((await cancel).code, 'CANCELLED'); assert.equal(f.engine.gauges().held, 0); assert.equal(f.roomsByKey.size, 0);
});

test('MM-PERF-007: normal asynchronous commands are bounded at sixteen and duplicate admission is shared', async t => {
  const f = await setup(t), gate = f.defer(); for (let n = 1; n <= 17; n++) await f.connect(n);
  f.hooks.set('eligibility', () => gate.promise); const pending = [];
  for (let n = 1; n <= 16; n++) pending.push(f.engine.join('c' + n));
  assert.equal(f.engine.gauges().commands, 16); await assert.rejects(f.engine.join('c17'), { code: 'BUSY' });
  assert.equal(f.engine.gauges().allocated, 0); assert.equal(f.engine.join('c1'), pending[0]);
  gate.resolve(); f.hooks.delete('eligibility'); await Promise.all(pending); assert.equal(f.engine.gauges().commands, 0);
});

test('MM-PERF-007/MM-RACE-001: four reservation workers bound overlapping concurrent joins', async t => {
  const f = await setup(t), gate = f.defer(); for (let n = 1; n <= 10; n++) await f.connect(n);
  await Promise.all(Array.from({ length: 10 }, (_, i) => f.engine.join('c' + (i + 1))));
  f.hooks.set('create:response', () => gate.promise);
  for (let n = 0; n < 5; n++) { await f.engine.step(); await turn(); f.clock.advance(250); }
  assert.equal(f.engine.gauges().reservationWorkers, 4); assert.equal(f.engine.gauges().held, 8); assert.equal(f.rows.size, 4);
  const calls = f.engine.gauges().metrics.candidateStatements;
  await f.engine.step(); await turn(); assert.equal(f.engine.gauges().metrics.candidateStatements, calls);
  gate.resolve(); f.hooks.delete('create:response'); await f.drive(10);
  assert.equal(f.engine.gauges().matches, 5); assert.equal(new Set([...f.rows.values()].flatMap(row => [row.user_a_id, row.user_b_id])).size, 10);
});

test('MM-PERF-011: outage pauses admission/scans and health probes use bounded backoff', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); await f.connect(3);
  f.hooks.set('candidate:eligibility', () => { throw new FoundationError('SERVICE_UNAVAILABLE', 503); });
  f.hooks.set('health', () => { throw new FoundationError('SERVICE_UNAVAILABLE', 503); });
  await f.engine.step(); await turn(); const queries = f.engine.gauges().metrics.candidateStatements;
  for (let n = 0; n < 10; n++) await assert.rejects(f.engine.join('c3'), { code: 'SERVICE_UNAVAILABLE' });
  await f.drive(10, 0); assert.equal(f.engine.gauges().metrics.candidateStatements, queries);
  assert.equal(f.log.filter(l => l.name === 'health').length, 0);
  f.clock.advance(1000); await f.engine.step(); await turn(); assert.equal(f.log.filter(l => l.name === 'health').length, 1);
  await f.drive(10, 0); assert.equal(f.log.filter(l => l.name === 'health').length, 1);
  f.hooks.clear(); f.clock.advance(1000); await f.drive(6); assert.equal(f.engine.gauges().matches, 1);
});

test('MM-STATE-003 completion: a late notification callback cannot leave a successful late queue admission', async t => {
  const f = await setup(t); await f.connect(1);
  f.hooks.set('notify', batch => { if (batch.some(n => n.event === 'match:queued')) { f.hooks.delete('notify'); f.clock.advance(8001); } });
  await assert.rejects(f.engine.join('c1'), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(f.engine.gauges().allocated, 0); assert.equal(f.engine.state.snapshot('c1').ownership, 'none');
});

test('MM-RACE-018 core: shutdown returns an honest unsettled receipt without discarding an in-flight writer', async t => {
  const f = await setup(t), gate = f.defer(); f.hooks.set('create:response', () => gate.promise);
  await f.join(1); await f.join(2); await f.engine.step(); await turn();
  const stopped = f.engine.shutdown(); assert.equal(stopped.drained, false); assert.equal(stopped.held, 2);
  assert.equal(f.engine.state.availability, 'DRAINING'); gate.resolve(); f.hooks.delete('create:response'); await f.drive(6);
  assert.equal(f.engine.shutdown().drained, true); assert.equal(f.engine.gauges().held, 0);
});

test('Step 1.2 composition: unchanged repository, locking, deadlines and publication proof work with the standalone core', async t => {
  const store = foundationStore();
  const f = await setup(t, { actorFactory: store.actor, repositoryFactory: context => store.makeRepository({
    now: context.wall, monotonicNow: context.clock.now, timers: context.clock,
    publicationProof: row => context.engine?.publicationProof(row) === true
  }) });
  await f.join(1); await f.join(2); await f.drive(4);
  assert.equal(f.engine.gauges().matches, 1); assert.equal([...store.data.matches.values()][0].publication_state, 'PUBLISHED');
  const matchId = f.engine.state.account(fid(1)).matchId, leave = f.engine.leave('c1', { matchId });
  await f.drive(4); assert.equal((await leave).code, 'LEFT'); assert.equal(store.data.matches.get(matchId).status, 'ENDED');
  assert.equal(store.state.active, 0); assert.ok(store.state.log.filter(l => /BEGIN/.test(l.sql)).length > 0);
});

test('MM-OWN-004 core: a secondary cannot cancel, skip or leave an owner match or see its partner', async t => {
  const f = await setup(t); await f.join(1); await f.connect(1, 'secondary'); await f.join(2); await f.drive(3);
  const matchId = f.engine.state.account(fid(1)).matchId;
  for (const action of [() => f.engine.skip('secondary', matchId), () => f.engine.leave('secondary', { matchId }), () => f.engine.cancel('secondary', fid(1234))])
    await assert.rejects(action(), { code: 'OWNERSHIP_CONFLICT' });
  const status = await f.engine.status('secondary'); assert.equal(status.snapshot.ownership, 'other');
  assert.equal(status.snapshot.match, null); assert.equal(f.engine.gauges().matches, 1);
});

test('MM-QUEUE-006/SEC-005 core: duplicate join is freshly authorized and current ineligibility removes its activity', async t => {
  const f = await setup(t); await f.join(1); await f.connect(1, 'secondary'); f.users.get(fid(1)).eligible = false;
  const notificationCount = f.notifications.length;
  await assert.rejects(f.engine.join('c1'), { code: 'ACCOUNT_INELIGIBLE' });
  assert.equal(f.engine.gauges().allocated, 0); assert.equal(f.engine.gauges().connections, 0); assert.equal(f.engine.state.account(fid(1)).state, 'OFFLINE');
  assert.equal(f.notifications.length, notificationCount, 'known ineligible connections receive no protected snapshot during cleanup');
});

test('MM-STATE-009/015 core: token expiry ends the published match and cleans each participant independently', async t => {
  const base = 200 * 86400000;
  const f = await setup(t, { actorFactory: n => ({ userId: fid(n), sessionId: fid(n + 2000), tokenExpiresAt: base + (n === 1 ? 1000 : 100000) }) });
  await f.join(1); await f.join(2); await f.drive(3); const matchId = f.engine.state.account(fid(1)).matchId;
  f.clock.advance(1000 - f.clock.now()); await f.engine.step(); await turn(); await f.drive(3);
  assert.equal(f.engine.state.account(fid(1)).state, 'OFFLINE'); assert.equal(f.engine.state.account(fid(2)).state, 'IDLE');
  assert.equal(f.rows.get(matchId).status, 'ENDED'); assert.equal(f.rows.get(matchId).publication_state, 'PUBLISHED');
  assert.equal(f.engine.gauges().matches, 0); assert.equal(f.engine.state.snapshot('c2').ownership, 'self');
});

test('MM-RACE-007/017 core: a fence changing after room verification prevents final publication', async t => {
  const f = await setup(t); let count = 0;
  f.hooks.set('room:verify', () => { if (++count === 2) f.users.get(fid(1)).guard = false; });
  await f.join(1); await f.join(2); await f.engine.step(); await turn();
  f.hooks.delete('room:verify'); await f.engine.step(); await turn();
  assert.equal([...f.rows.values()][0].publication_state, 'ABORTED'); assert.equal(f.engine.gauges().matches, 0);
  assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 0);
});

test('MM-STATE-017 core: failed found enqueue cannot relabel a locally published match ABORTED', async t => {
  const f = await setup(t); f.hooks.set('notify', batch => { if (batch.some(n => n.event === 'match:found')) { f.hooks.delete('notify'); throw new Error('synthetic notification failure'); } });
  await f.join(1); await f.join(2); await f.engine.step(); await turn();
  assert.equal(f.engine.gauges().matches, 0); assert.equal(f.engine.gauges().metrics.publications, 1);
  await f.drive(5); const row = [...f.rows.values()][0]; assert.equal(row.status, 'ENDED'); assert.equal(row.publication_state, 'PUBLISHED');
  assert.equal(f.engine.gauges().proofs, 0); assert.equal(f.engine.gauges().jobs, 0);
});

test('MM-STATE-011 completion: late skip notification preserves the durable ending but cancels its late new queue', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); await f.drive(3); const id = f.engine.state.account(fid(1)).matchId;
  f.hooks.set('notify', batch => { if (batch.some(n => n.event === 'match:queued')) { f.hooks.delete('notify'); f.clock.advance(8001); } });
  await assert.rejects(f.engine.skip('c1', id), { code: 'SERVICE_UNAVAILABLE' });
  assert.equal(f.rows.get(id).status, 'ENDED'); assert.equal(f.rows.get(id).publication_state, 'PUBLISHED');
  assert.equal(f.engine.gauges().allocated, 0); assert.equal(f.engine.state.snapshot('c1').state, 'IDLE');
});

test('MM-RACE-015 core: only canonical reconciliation is consulted; malformed foreign history stays fenced', async t => {
  const f = await setup(t); f.hooks.set('create:response', () => { f.hooks.delete('create:response'); throw new FoundationError('WRITE_OUTCOME_UNKNOWN', 503); });
  const original = f.repository.reconcileCreation.bind(f.repository); let ordinaryReads = 0;
  f.repository.getMatch = async () => { ordinaryReads++; return null; };
  f.repository.reconcileCreation = async input => { const result = await original(input); return { ...result, match: { ...result.match, deployment_id: fid(9999) } }; };
  await f.join(1); await f.join(2); await f.engine.step(); await turn(); await f.engine.step(); await turn();
  assert.equal(f.engine.gauges().held, 2); assert.equal(ordinaryReads, 0); assert.equal(f.log.filter(entry => entry.name === 'end:before').length, 0);
  f.repository.reconcileCreation = original; f.clock.advance(1000); await f.engine.step(); await turn(); assert.equal(f.engine.gauges().held, 0);
});

test('MM-RACE-018 startup model: scoped old rows become definitive before READY, without restoring owners', async t => {
  const f = await setup(t, { boot: false });
  const old = (n, status, publication, scope = f.repository.scope) => ({ id: fid(300000 + n), creation_key: fid(400000 + n), deployment_id: scope, server_epoch: fid(9998),
    user_a_id: fid(1), user_b_id: fid(2), status, publication_state: publication, created_at: f.wall() - 100, started_at: status === 'PENDING' ? null : f.wall() - 50, ended_at: null, end_reason: null });
  for (const row of [old(1, 'PENDING', 'UNPUBLISHED'), old(2, 'ACTIVE', 'UNPUBLISHED'), old(3, 'ACTIVE', 'PUBLISHED'), old(4, 'PENDING', 'UNPUBLISHED', fid(9999))]) f.rows.set(row.id, row);
  await f.connect(1); await assert.rejects(f.engine.join('c1'), { code: 'SERVICE_UNAVAILABLE' }); assert.equal(await f.engine.boot(), false);
  await f.drive(8);
  assert.deepEqual([1, 2, 3].map(n => f.rows.get(fid(300000 + n)).publication_state), ['ABORTED', 'UNCERTAIN', 'PUBLISHED']);
  assert.equal(f.rows.get(fid(300004)).status, 'PENDING'); assert.equal(f.engine.state.availability, 'READY');
  assert.equal(f.engine.state.snapshot('c1').state, 'IDLE'); assert.equal(f.engine.state.snapshot('c1').ownership, 'none');
});

test('MM-RACE-012: an old match reference cannot end or release a newer match or ownership', async t => {
  const f = await setup(t); await f.join(1); await f.join(2); await f.drive(3);
  const old = f.engine.state.account(fid(1)).matchId; await f.engine.leave('c1', { matchId: old });
  await f.engine.join('c1'); await f.engine.join('c2'); await f.drive(3);
  const current = f.engine.state.account(fid(1)); assert.notEqual(current.matchId, old);
  await assert.rejects(f.engine.leave('c1', { matchId: old }), { code: 'STALE_MATCH' });
  await assert.rejects(f.engine.skip('c1', old), { code: 'STALE_MATCH' });
  assert.deepEqual(f.engine.state.account(fid(1)), current); assert.equal(f.engine.gauges().matches, 1);
});

test('MM-STATE-017 completion: publication before expiry remains legitimate when notification completes after its deadline', async t => {
  const f = await setup(t); f.hooks.set('notify', batch => {
    if (batch.some(n => n.event === 'match:found')) { f.hooks.delete('notify'); f.clock.advance(5001); }
  });
  await f.join(1); await f.join(2); await f.engine.step(); await turn();
  assert.equal(f.engine.gauges().matches, 1); assert.equal(f.engine.gauges().metrics.publishedCompletionFailures, 1);
  assert.equal([...f.rows.values()][0].publication_state, 'UNPUBLISHED'); assert.equal(f.engine.publicationProof([...f.rows.values()][0]), true);
  await f.drive(3); assert.equal([...f.rows.values()][0].publication_state, 'PUBLISHED');
  assert.equal(f.engine.gauges().matches, 1); assert.equal(f.notifications.filter(n => n.event === 'match:found').length, 2);
});
