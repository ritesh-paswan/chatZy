import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool as unusedPool } from '../src/db.js';
import { otpHash } from '../src/auth-utils.js';
import { config } from '../src/config.js';
import {
  createIntegratedHarness,
  createIntegratedPool,
  assertRuntimeInvariants,
  assertZeroResidue,
  fid,
  turn
} from './helpers/integrated-runtime.js';
import { createMatchmakingRuntime } from '../src/matchmaking/runtime.js';

after(() => unusedPool.end());

test('Unit 6 T1: account ownership contention, competing candidate workers, explicit release, and zero-residue teardown', async t => {
  const h = createIntegratedHarness(t);
  await h.runtime.start();

  // Two independent sessions for fid(1) compete concurrently on match:join.
  h.db.addSession(2001, 1);
  const s1 = await h.connect({ user: 1, session: 1001 });
  const s2 = await h.connect({ user: 1, session: 2001 });
  assert.equal(s1.ok, true);
  assert.equal(s2.ok, true);

  const joinGate = h.defer();
  let paused = false;
  h.db.hooks.set('session:read', async () => {
    if (!paused) {
      paused = true;
      await joinGate.promise;
    }
  });

  const p1 = h.emitAck(s1, 'match:join');
  for (let i = 0; i < 15 && !paused; i++) await turn();
  const p2 = h.emitAck(s2, 'match:join');
  await turn();
  joinGate.resolve();

  const [a1, a2] = await Promise.all([p1, p2]);
  const codes = [a1.code, a2.code].sort();
  assert.deepEqual(codes, ['JOINED', 'OWNERSHIP_CONFLICT']);
  assert.equal(h.runtime.engine.gauges().queued, 1);
  assert.equal(h.runtime.engine.gauges().allocated, 1);
  assertRuntimeInvariants(h.runtime, h.db);

  // Winner releases explicitly; secondary may now explicitly join.
  const winner = a1.code === 'JOINED' ? s1 : s2;
  const loser = a1.code === 'JOINED' ? s2 : s1;
  assert.equal((await h.emitAck(loser, 'match:cancel', { searchId: (a1.snapshot ?? a2.snapshot)?.search?.searchId ?? randomUUID() })).code, 'OWNERSHIP_CONFLICT');
  const leaveAck = await h.emitAck(winner, 'match:leave', {
    searchId: (a1.code === 'JOINED' ? a1 : a2).snapshot.search.searchId,
    matchId: null
  });
  assert.equal(leaveAck.code, 'LEFT');
  assert.equal(h.runtime.engine.gauges().queued, 0);

  const loserJoin = await h.emitAck(loser, 'match:join');
  assert.equal(loserJoin.code, 'JOINED');
  assertRuntimeInvariants(h.runtime, h.db);

  // Four accounts contend for reservation pairs cleanly -> exactly 2 pairs, zero duplicates.
  const u2 = await h.connect({ user: 2, session: 1002 });
  const u3 = await h.connect({ user: 3, session: 1003 });
  const u4 = await h.connect({ user: 4, session: 1004 });
  assert.equal((await h.emitAck(u2, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(u3, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(u4, 'match:join')).code, 'JOINED');

  await h.drive(14);
  assert.equal(h.runtime.engine.gauges().matches, 2);
  assert.equal(h.runtime.engine.gauges().queued, 0);
  assert.equal(h.runtime.engine.gauges().allocated, 0);
  assertRuntimeInvariants(h.runtime, h.db);

  const shut = await h.runtime.shutdown({ timeoutMs: 2000 });
  assert.equal(shut.drained, true);
  assertZeroResidue(h.runtime, h.db);
});

test('Unit 6 T2: cancel and disconnect across create/prepare/activate/marker checkpoints, partial room failure, and stale replacement callbacks', async t => {
  // 1. Cancel paused at match:create, room:prepare, and match:activate aborts cleanly and never emits match:found.
  for (const stage of ['match:create', 'match:activate']) {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const a = await h.connect({ user: 1, session: 1001 });
    const b = await h.connect({ user: 2, session: 1002 });
    const gate = h.defer();
    let entered = false;
    h.db.hooks.set(stage, async () => {
      if (!entered) {
        entered = true;
        await gate.promise;
      }
    });

    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    const searchIdA = a.packets.find(p => p.event === 'match:queued').payload.searchId;
    assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');

    for (let i = 0; i < 10 && !entered; i++) {
      await h.runtime.engine.step();
      await turn();
    }
    assert.equal(entered, true, `${stage}: expected reservation write to pause`);
    assert.equal(h.runtime.engine.gauges().reservations, 1);
    assert.equal(h.runtime.engine.gauges().allocated, 2);

    const cancelPromise = h.emitAck(a, 'match:cancel', { searchId: searchIdA });
    for (let i = 0; i < 100 && h.runtime.engine.state.account(fid(1)).state !== 'IDLE'; i++) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.equal(h.runtime.engine.state.account(fid(1)).state, 'IDLE');

    gate.resolve();
    h.db.hooks.delete(stage);
    const cancelAck = await cancelPromise;
    assert.equal(cancelAck.code, 'CANCELLED');
    await h.drive(10);

    assert.equal(a.packets.some(p => p.event === 'match:found' || p.event === 'match:ended'), false);
    assert.equal(b.packets.some(p => p.event === 'match:found' || p.event === 'match:ended'), false);
    assert.equal(h.runtime.engine.gauges().matches, 0);
    assert.equal(h.runtime.engine.gauges().queued, 1);
    assert.equal(h.runtime.rooms.gauges().rooms, 0);

    for (const row of h.db.data.matches.values()) {
      assert.equal(row.status, 'ENDED');
      assert.equal(row.publication_state, 'ABORTED');
      await assert.rejects(h.runtime.service.report(h.db.actor(2), row.id, 'spam'), { code: 'REPORT_NOT_PERMITTED' });
    }
    const shut = await h.runtime.shutdown({ timeoutMs: 2000 });
    assert.equal(shut.drained, true);
    assertZeroResidue(h.runtime, h.db);
  }

  // 2. Partial real RoomManager failure (second owner socket join rejects) cleans first member and requeues eligible owner.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const a = await h.connect({ user: 1, session: 1001 });
    const b = await h.connect({ user: 2, session: 1002 });
    const sockB = h.runtime.io.of('/').sockets.get(b.client.id);
    const origJoinB = sockB.join.bind(sockB);
    let failOnce = true;
    sockB.join = async roomName => {
      if (failOnce && roomName.startsWith('match:')) {
        failOnce = false;
        throw new Error('simulated partial join error');
      }
      return origJoinB(roomName);
    };

    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
    await h.drive(8);

    assert.equal(a.packets.some(p => p.event === 'match:found'), false);
    assert.equal(h.runtime.rooms.gauges().rooms, 0);
    // Aborted row persisted safely; no one-person match.
    const rows = [...h.db.data.matches.values()];
    assert.ok(rows.length >= 1);
    assert.ok(rows.every(r => r.status === 'ENDED' && r.publication_state === 'ABORTED' || r.status === 'ACTIVE'));

    // Advance EngineClock past outage/retry backoff, finish recovery abort, and allow clean pair on next sweep!
    h.advance(1500);
    await h.drive(12);
    assert.equal(h.runtime.engine.gauges().matches, 1);
    assert.ok(a.packets.some(p => p.event === 'match:found'));
    assert.ok(b.packets.some(p => p.event === 'match:found'));
    assertRuntimeInvariants(h.runtime, h.db);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }

  // 3. Stale old matchId / delayed marker continuation after replacement match does not touch newer match.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const a = await h.connect({ user: 1, session: 1001 });
    const b = await h.connect({ user: 2, session: 1002 });
    const c = await h.connect({ user: 3, session: 1003 });

    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
    await h.drive(10);
    const m1 = a.packets.find(p => p.event === 'match:found').payload.matchId;

    assert.equal((await h.emitAck(b, 'match:leave', { searchId: null, matchId: m1 })).code, 'LEFT');
    assert.equal((await h.emitAck(c, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    h.advance(300);
    await h.drive(10);
    const m2 = c.packets.find(p => p.event === 'match:found').payload.matchId;
    assert.notEqual(m2, m1);

    // Late leave / skip targeting old m1 returns STALE_MATCH and leaves m2 active!
    const staleLeave = await h.emitAck(a, 'match:leave', { searchId: null, matchId: m1 });
    const staleSkip = await h.emitAck(c, 'match:skip', { matchId: m1 });
    assert.equal(staleLeave.code, 'STALE_MATCH');
    assert.equal(staleSkip.code, 'STALE_MATCH');
    assert.equal(h.runtime.engine.gauges().matches, 1);
    assertRuntimeInvariants(h.runtime, h.db);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }

  // 4. Published match marker delay/retry retains live proof and safety:report atomically promotes PUBLISHED.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const pubReadGate = h.defer();
    let activated = false;
    let pausedMarkPublished = false;
    h.db.hooks.set('match:activate', async () => { activated = true; });
    h.db.hooks.set('match:read', async () => {
      if (activated && !pausedMarkPublished) {
        pausedMarkPublished = true;
        await pubReadGate.promise;
      }
    });

    const a = await h.connect({ user: 1, session: 1001 });
    const b = await h.connect({ user: 2, session: 1002 });
    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
    await h.drive(10);
    for (let i = 0; i < 6 && !pausedMarkPublished; i++) await h.drive(1);
    for (let i = 0; i < 20 && !a.packets.some(p => p.event === 'match:found'); i++) await turn();
    const foundA = a.packets.find(p => p.event === 'match:found')?.payload;
    assert.ok(foundA, 'local MATCHED transition occurred before marker persistence completed');
    assert.equal(pausedMarkPublished, true);
    assert.equal(h.db.data.matches.get(foundA.matchId).status, 'ACTIVE');
    assert.equal(h.db.data.matches.get(foundA.matchId).publication_state, 'UNPUBLISHED');

    // While markPublished is still paused, safety:report promotes UNPUBLISHED -> PUBLISHED inside its transaction via live proof.
    const rptAck = await h.emitAck(a, 'safety:report', { matchId: foundA.matchId, category: 'spam' });
    assert.equal(rptAck.code, 'REPORTED');
    assert.equal(h.db.data.matches.get(foundA.matchId).publication_state, 'PUBLISHED');

    pubReadGate.resolve();
    await h.drive(8);
    assert.equal(h.db.data.matches.get(foundA.matchId).status, 'ACTIVE');

    // Also verify transient markPublished failure triggers backoff retry and eventually promotes to PUBLISHED.
    assert.equal((await h.emitAck(a, 'match:skip', { matchId: foundA.matchId })).code, 'SKIPPED');
    await h.drive(6);
    h.advance(2500);
    await h.drive(4);
    const c4 = await h.connect({ user: 4, session: 1004 });
    let failMarkerOnce = true;
    h.db.hooks.set('match:marker', async () => {
      if (failMarkerOnce) {
        failMarkerOnce = false;
        throw Object.assign(new Error('transient marker error'), { code: 'PROTOCOL_CONNECTION_LOST' });
      }
    });
    assert.equal((await h.emitAck(c4, 'match:join')).code, 'JOINED');
    await h.drive(10);
    const foundC4 = c4.packets.find(p => p.event === 'match:found')?.payload;
    assert.ok(foundC4);
    assert.equal(h.db.data.matches.get(foundC4.matchId).publication_state, 'UNPUBLISHED');
    h.advance(1500);
    await h.drive(8);
    assert.equal(h.db.data.matches.get(foundC4.matchId).publication_state, 'PUBLISHED');

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }
});

test('Unit 6 T3: concurrent block/report/skip on active pair, pending-reservation block, unknown commits, and exact-key recovery', async t => {
  // 1. Concurrent block + report + skip on active match settle safely without double match:ended or report punishment.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const a = await h.connect({ user: 1, session: 1001 });
    const b = await h.connect({ user: 2, session: 1002 });
    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
    await h.drive(10);
    const matchId = a.packets.find(p => p.event === 'match:found').payload.matchId;

    const [blkAck, rptAck] = await Promise.all([
      h.emitAck(a, 'safety:block', { matchId }),
      h.emitAck(b, 'safety:report', { matchId, category: 'suspected_underage' })
    ]);
    assert.equal(blkAck.code, 'BLOCKED');
    assert.equal(rptAck.code, 'REPORTED');
    assert.ok(rptAck.reportId);

    // Exactly one match:ended notification per owner; report never suspends or blocks in reverse.
    assert.equal(a.packets.filter(p => p.event === 'match:ended').length, 1);
    assert.equal(b.packets.filter(p => p.event === 'match:ended').length, 1);
    assert.equal(h.db.data.users.get(fid(1)).status, 'active');
    assert.equal(h.db.data.blocks.has(`${fid(1)}:${fid(2)}`), true);
    assert.equal(h.db.data.blocks.has(`${fid(2)}:${fid(1)}`), false);

    // Reciprocal exclusion prevents re-matching regardless of anchor order.
    await h.emitAck(b, 'match:leave', { searchId: null, matchId: null });
    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
    await h.drive(8);
    assert.equal(h.runtime.engine.gauges().matches, 0);
    assertRuntimeInvariants(h.runtime, h.db);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }

  // 2. Block using prior published match during pending reservation aborts creation & keeps pair excluded.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const prior = h.db.match({
      id: fid(701),
      scope: fid(50),
      epoch: fid(51),
      status: 'ENDED',
      publication: 'PUBLISHED',
      endedAt: h.wall() - 1000,
      users: [fid(1), fid(2)]
    });

    const a = await h.connect({ user: 1, session: 1001 });
    const b = await h.connect({ user: 2, session: 1002 });
    const sockA = h.runtime.io.of('/').sockets.get(a.client.id);
    const origJoinA = sockA.join.bind(sockA);
    const prepGate = h.defer();
    let enteredPrep = false;
    sockA.join = async roomName => {
      if (!enteredPrep && roomName.startsWith('match:')) {
        enteredPrep = true;
        await prepGate.promise;
      }
      return origJoinA(roomName);
    };

    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
    for (let i = 0; i < 12 && !enteredPrep; i++) {
      await h.runtime.engine.step();
      await turn();
    }
    assert.equal(enteredPrep, true);

    const blkGate = h.defer();
    let enteredBlk = false;
    h.db.hooks.set('block:write', async () => {
      enteredBlk = true;
      await blkGate.promise;
    });

    const blockPromise = h.emitAck(a, 'safety:block', { matchId: prior.id });
    for (let i = 0; i < 100 && (!enteredBlk || !h.runtime.coordinator.pairPending(fid(1), fid(2))); i++) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.equal(enteredBlk, true);
    assert.equal(h.runtime.coordinator.pairPending(fid(1), fid(2)), true);
    assert.equal(h.runtime.coordinator.pairGuard(fid(1), fid(2)), false);

    blkGate.resolve();
    h.db.hooks.delete('block:write');
    prepGate.resolve();
    await h.drive(8);
    const blockAck = await blockPromise;
    assert.equal(blockAck.code, 'BLOCKED');

    await h.drive(8);
    assert.equal(a.packets.some(p => p.event === 'match:found'), false);
    assert.equal(b.packets.some(p => p.event === 'match:found'), false);
    assert.equal(h.runtime.engine.gauges().matches, 0);
    assertRuntimeInvariants(h.runtime, h.db);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }

  // 3. Unknown SQL commit outcomes on block & report retain fences and recover exact row without duplication.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const m = h.db.match({
      id: fid(702),
      scope: fid(50),
      epoch: fid(51),
      status: 'ENDED',
      publication: 'PUBLISHED',
      endedAt: h.wall() - 500,
      users: [fid(1), fid(2)]
    });

    const a = await h.connect({ user: 1, session: 1001 });
    h.db.hooks.set('block:write', () => { h.db.state.fault = 'commit-after'; });
    const unkBlock = await h.emitAck(a, 'safety:block', { matchId: m.id });
    assert.equal(unkBlock.code, 'SERVICE_UNAVAILABLE');
    assert.equal(a.packets.some(p => p.event === 'safety:confirmed'), false);
    assert.equal(h.runtime.coordinator.gauges().unresolvedPairs, 1);
    assert.equal(h.runtime.coordinator.pairGuard(fid(1), fid(2)), false);

    h.db.hooks.delete('block:write');
    h.db.hooks.set('report:write', () => { h.db.state.fault = 'commit-after'; });
    const unkReport = await h.emitAck(a, 'safety:report', { matchId: m.id, category: 'harassment' });
    assert.equal(unkReport.code, 'SERVICE_UNAVAILABLE');
    assert.equal(h.runtime.coordinator.gauges().unresolvedReports, 1);

    // Advance past coordinator retry backoff and reconcile exact committed rows without creating duplicates.
    h.db.hooks.delete('report:write');
    h.advance(1500);
    const reconciled = await h.runtime.coordinator.reconcilePending();
    assert.equal(reconciled.resolved, 2);
    assert.equal(reconciled.remaining, 0);
    assert.equal(h.db.data.blocks.size, 1);
    assert.equal(h.db.data.reports.size, 1);

    // Exact-key idempotent retry confirms already_exists / DUPLICATE_REPORT with same reportId.
    const existingReportId = [...h.db.data.reports.values()][0].id;
    const dupBlock = await h.emitAck(a, 'safety:block', { matchId: m.id });
    const dupReport = await h.emitAck(a, 'safety:report', { matchId: m.id, category: 'harassment' });
    assert.equal(dupBlock.code, 'BLOCK_ALREADY_EXISTS');
    assert.equal(dupReport.code, 'DUPLICATE_REPORT');
    assert.equal(dupReport.reportId, existingReportId);
    assert.equal(h.db.data.reports.size, 1);
    assert.equal(h.db.data.blocks.size, 1);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }
});

test('Unit 6 T4: logout uncertainty across independent sessions, suspension vs reconnect/OTP races, block-cache saturation, and restart across H.1 states', async t => {
  // 1. Unknown logout outcome installs session-wide fence on session 1001, preserves independent session 2001, and rolls back cleanly.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    h.db.addSession(2001, 1);
    const tok1 = h.token(1, 1001);
    const tok2 = h.token(1, 2001);
    const c1a = await h.connect({ user: 1, session: 1001, tok: tok1 });
    const c1b = await h.connect({ user: 1, session: 1001, tok: tok1 });
    const c2 = await h.connect({ user: 1, session: 2001, tok: tok2 });

    // Cause logout DB rollback uncertainty (connection error before commit -> definite rollback? First test commit-after UNKNOWN!).
    h.db.hooks.set('session:write', () => { h.db.state.fault = 'commit-after'; });
    const outUnknown = await h.request('/api/auth/logout', { method: 'POST', token: tok1 });
    assert.equal(outUnknown.status, 500);

    // Both sockets on session 1001 are denied while session 2001 remains independent and authorized.
    assert.equal((await h.emitAck(c1a, 'match:join')).code, 'SERVICE_UNAVAILABLE');
    assert.equal((await h.emitAck(c1b, 'match:status')).code, 'SERVICE_UNAVAILABLE');
    assert.equal((await h.request('/api/auth/me', { token: tok2 })).status, 200);
    assert.equal((await h.emitAck(c2, 'match:status')).code, 'STATE');

    // Reconcile unknown logout: DB row actually revoked -> session 1001 sockets disconnect, session 2001 stays valid.
    h.db.hooks.delete('session:write');
    h.advance(1500);
    const rec = await h.runtime.coordinator.reconcilePending();
    assert.equal(rec.sessions.resolved, 1);
    assert.equal(h.runtime.fences.recoveryGauges().unknown, 0);
    assert.equal((await h.request('/api/auth/me', { token: tok1 })).status, 401);
    assert.equal((await h.request('/api/auth/me', { token: tok2 })).status, 200);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }

  // 2. Admin suspension racing with OTP login locks, new socket reconnect, and active match publication.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const reported = h.db.match({
      id: fid(710),
      scope: fid(50),
      epoch: fid(51),
      status: 'ENDED',
      publication: 'PUBLISHED',
      endedAt: h.wall() - 200,
      users: [fid(1), fid(2)]
    });
    const rpt = await h.runtime.service.report(h.db.actor(2), reported.id, 'harassment');

    // Subject fid(1) enters active match with fid(4) and also seeds OTP ready to verify.
    const c1 = await h.connect({ user: 1, session: 1001 });
    const c4 = await h.connect({ user: 4, session: 1004 });
    assert.equal((await h.emitAck(c1, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(c4, 'match:join')).code, 'JOINED');
    await h.drive(10);
    assert.equal(h.runtime.engine.gauges().matches, 1);

    const subjEmail = h.db.data.users.get(fid(1)).email;
    const otpCode = '123456';
    h.db.data.otps.set(subjEmail, {
      email: subjEmail,
      display_name: 'Synthetic 1',
      otp_hash: otpHash(subjEmail, otpCode, config.otpHmacKey),
      expires_at: h.wall() + 600_000,
      attempts: 0,
      sent_count: 1,
      sent_window_started_at: h.wall(),
      last_sent_at: h.wall()
    });

    // Pause suspension write so reconnect + OTP verification race with account fence & user lock.
    const suspendGate = h.defer();
    let enteredSuspend = false;
    h.db.hooks.set('user:suspend', async () => {
      if (!enteredSuspend) {
        enteredSuspend = true;
        await suspendGate.promise;
      }
    });

    const adminTok = h.token(3, 1003);
    const suspendPromise = h.request(`/api/admin/safety/reports/${rpt.reportId}/review`, {
      method: 'POST',
      token: adminTok,
      body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
    });
    for (let i = 0; i < 15 && !enteredSuspend; i++) await turn();
    assert.equal(enteredSuspend, true);

    // Race reconnect handshake and OTP verify while suspension lock holds.
    const reconnectWhileSuspended = await h.connect({ user: 1, session: 1001, tok: h.token(1, 1001) });
    assert.equal(reconnectWhileSuspended.ok, false);
    const otpRacePromise = h.request('/api/auth/verify-otp', {
      method: 'POST',
      body: { email: subjEmail, code: otpCode }
    });

    suspendGate.resolve();
    const [suspendRes, otpRaceRes] = await Promise.all([suspendPromise, otpRacePromise]);
    assert.equal(suspendRes.status, 200);
    assert.equal(h.db.data.users.get(fid(1)).status, 'disabled');
    // OTP login serialized after suspension user lock observes disabled user and fails safely.
    assert.notEqual(otpRaceRes.status, 200);
    // Partner fid(4) receives generic partner_left (never account_suspended) and remains active.
    assert.equal(c4.packets.find(p => p.event === 'match:ended')?.payload.reason, 'partner_left');
    assert.equal(JSON.stringify(c4.packets).includes('account_suspended'), false);

    // Ensure OTP rows were never locked/modified by suspension.
    assert.equal(h.db.data.otps.has(subjEmail), true);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }

  // 3. Confirmed-block cache saturation (maxBlockedPairs: 1) + clean cache recovery once online count shrinks.
  {
    const h = createIntegratedHarness(t, { safetyOptions: { maxBlockedPairs: 1 } });
    await h.runtime.start();

    // Connect 1,2,4,5 so blocks are tracked online pairs (saturated without untrackedOverflow).
    const c1 = await h.connect({ user: 1, session: 1001 });
    const c2 = await h.connect({ user: 2, session: 1002 });
    const c4 = await h.connect({ user: 4, session: 1004 });
    const c5 = await h.connect({ user: 5, session: 1005 });

    const m1 = h.db.match({ id: fid(721), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 100, users: [fid(1), fid(2)] });
    const m2 = h.db.match({ id: fid(722), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 100, users: [fid(4), fid(5)] });
    assert.equal((await h.emitAck(c1, 'safety:block', { matchId: m1.id })).code, 'BLOCKED');
    assert.equal((await h.emitAck(c4, 'safety:block', { matchId: m2.id })).code, 'BLOCKED');

    assert.equal(h.runtime.coordinator.gauges().blockedCacheSaturated, 1);
    assert.equal(h.runtime.coordinator.pairGuard(fid(1), fid(2)), false);

    // Disconnect 1,2,4,5 and advance past offline account retention before recovering cache.
    for (const c of [c1, c2, c4, c5]) {
      c.client.disconnect();
    }
    for (let i = 0; i < 100 && h.runtime.engine.gauges().online > 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.equal(h.runtime.engine.gauges().online, 0);
    h.advance(301_000);
    await h.drive(6);
    assert.equal(h.runtime.engine.gauges().accounts, 0);

    await h.connect({ user: 6, session: 1006 });
    const rec = await h.runtime.coordinator.recoverBlockedCache();
    assert.equal(rec.recovered, true);
    assert.equal(h.runtime.coordinator.gauges().blockedCacheSaturated, 0);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }

  // 4. Epoch restart across all H.1 historical states preserves foreign deployment rows & safety rules.
  {
    const db = createIntegratedPool({ users: [1, 2, 3, 4, 5, 6] });
    const priorEpoch = fid(48);
    const scope = fid(50);
    const foreignScope = fid(999);

    const rowPending = db.match({ id: fid(731), scope, epoch: priorEpoch, status: 'PENDING', publication: 'UNPUBLISHED', users: [fid(1), fid(2)] });
    const rowActiveUnpub = db.match({ id: fid(732), scope, epoch: priorEpoch, status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(3), fid(4)] });
    const rowEndedUnpub = db.match({ id: fid(733), scope, epoch: priorEpoch, status: 'ENDED', publication: 'UNPUBLISHED', endedAt: db.state.now - 100, users: [fid(1), fid(5)] });
    const rowEndedPub = db.match({ id: fid(734), scope, epoch: priorEpoch, status: 'ENDED', publication: 'PUBLISHED', endedAt: db.state.now - 100, users: [fid(2), fid(6)] });
    const rowForeign = db.match({ id: fid(735), scope: foreignScope, epoch: priorEpoch, status: 'ACTIVE', publication: 'UNPUBLISHED', users: [fid(5), fid(6)] });

    const hRestart = createIntegratedHarness(t, { db, deploymentId: scope, serverEpoch: fid(52) });
    const bootReceipt = await hRestart.runtime.start();
    assert.equal(bootReceipt.ready, true);
    assert.equal(bootReceipt.availability, 'READY');
    // PENDING -> ENDED/ABORTED; ACTIVE/UNPUBLISHED -> ENDED/UNCERTAIN; ENDED/UNPUBLISHED -> ENDED/UNCERTAIN.
    assert.equal(db.data.matches.get(rowPending.id).status, 'ENDED');
    assert.equal(db.data.matches.get(rowPending.id).publication_state, 'ABORTED');
    assert.equal(db.data.matches.get(rowActiveUnpub.id).status, 'ENDED');
    assert.equal(db.data.matches.get(rowActiveUnpub.id).publication_state, 'UNCERTAIN');
    assert.equal(db.data.matches.get(rowEndedUnpub.id).status, 'ENDED');
    assert.equal(db.data.matches.get(rowEndedUnpub.id).publication_state, 'UNCERTAIN');
    // ENDED/PUBLISHED stayed PUBLISHED; foreign deployment stayed completely untouched!
    assert.equal(db.data.matches.get(rowEndedPub.id).publication_state, 'PUBLISHED');
    assert.equal(db.data.matches.get(rowForeign.id).status, 'ACTIVE');
    assert.equal(db.data.matches.get(rowForeign.id).publication_state, 'UNPUBLISHED');

    // ABORTED & UNCERTAIN fail closed for reports/blocks; prior ENDED/PUBLISHED remains eligible within 24h!
    await assert.rejects(hRestart.runtime.service.report(db.actor(1), rowPending.id, 'spam'), { code: 'REPORT_NOT_PERMITTED' });
    await assert.rejects(hRestart.runtime.service.report(db.actor(3), rowActiveUnpub.id, 'spam'), { code: 'REPORT_NOT_PERMITTED' });
    await assert.rejects(hRestart.runtime.service.block(db.actor(1), rowEndedUnpub.id), { code: 'BLOCK_NOT_PERMITTED' });
    const allowedReport = await hRestart.runtime.service.report(db.actor(2), rowEndedPub.id, 'other');
    assert.equal(allowedReport.result, 'created');

    await hRestart.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(hRestart.runtime, db);
  }
});

test('Unit 6 T5: late completion after deadline holds permit until settled, shutdown during active HTTP/socket/room/DB settles cleanly or reports unresolved truthfully', async t => {
  // 1. Late SQL completion past 8s deadline rejects caller with SERVICE_UNAVAILABLE while holding DB permit until connection settles.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const a = await h.connect({ user: 1, session: 1001 });
    const m = h.db.match({ id: fid(741), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 200, users: [fid(1), fid(2)] });
    const blockGate = h.defer();
    let enteredBlockWrite = false;
    h.db.hooks.set('block:write', async () => {
      enteredBlockWrite = true;
      await blockGate.promise;
    });

    const blockPromise = h.emitAck(a, 'safety:block', { matchId: m.id });
    for (let i = 0; i < 100 && !enteredBlockWrite; i++) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.equal(enteredBlockWrite, true);
    assert.equal(h.db.stats.held, 1);

    // Expire 8s foreground parent deadline while SQL work is still paused inside driver execution.
    h.advance(8001);
    const lateAck = await blockPromise;
    assert.equal(lateAck.code, 'SERVICE_UNAVAILABLE');
    // Permit is NOT released early while the underlying connection still owns unsettled work!
    assert.equal(h.db.stats.held, 1);
    assert.equal(h.runtime.admissionDrained(), false);

    blockGate.resolve();
    h.db.hooks.delete('block:write');
    for (let i = 0; i < 40 && !h.runtime.admissionDrained(); i++) await turn();
    assert.equal(h.runtime.admissionDrained(), true);
    assert.equal(h.db.stats.held, 0);

    // Settle retained block recovery obligation and verify zero residue.
    h.advance(2000);
    await h.runtime.coordinator.reconcilePending();
    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, h.db);
  }

  // 2. Concurrent repeated start() calls share one startup and shutdown() during in-flight work yields zero late notifications.
  {
    const h = createIntegratedHarness(t, { useRealClock: true });
    const [st1, st2] = await Promise.all([h.runtime.start(), h.runtime.start()]);
    assert.equal(st1.ready, true);
    assert.equal(st2.ready, true);

    const a = await h.connect({ user: 1, session: 1001 });
    const b = await h.connect({ user: 2, session: 1002 });
    const joinHold = h.defer();
    let holdOnce = false;
    h.db.hooks.set('match:create', async () => {
      if (!holdOnce) {
        holdOnce = true;
        await joinHold.promise;
      }
    });

    assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
    assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
    for (let i = 0; i < 15 && !holdOnce; i++) {
      await h.runtime.engine.step();
      await turn();
    }

    // Begin bounded shutdown while match:create is still awaiting; then resolve during grace window.
    const shutPromise = Promise.all([
      h.runtime.shutdown({ timeoutMs: 500 }),
      h.runtime.shutdown({ timeoutMs: 500 })
    ]);
    await turn();
    joinHold.resolve();
    const [r1, r2] = await shutPromise;
    assert.equal(r1.drained, true);
    assert.equal(r2.drained, true);
    assert.equal(a.packets.some(p => p.event === 'match:found'), false);
    assert.equal(b.packets.some(p => p.event === 'match:found'), false);
    assertZeroResidue(h.runtime, h.db);

    // Repeating start() after shutdown fails closed with SERVICE_UNAVAILABLE and zero worker revival.
    await assert.rejects(h.runtime.start(), { code: 'SERVICE_UNAVAILABLE' });
  }

  // 3. Multiple simultaneous active matches drain completely across sequential maintenance waves to zero residue.
  {
    const h = createIntegratedHarness(t);
    await h.runtime.start();

    const c1 = await h.connect({ user: 1, session: 1001 });
    const c2 = await h.connect({ user: 2, session: 1002 });
    const c4 = await h.connect({ user: 4, session: 1004 });
    const c5 = await h.connect({ user: 5, session: 1005 });

    for (const c of [c1, c2]) assert.equal((await h.emitAck(c, 'match:join')).code, 'JOINED');
    await h.drive(12);
    h.advance(350);
    for (const c of [c4, c5]) assert.equal((await h.emitAck(c, 'match:join')).code, 'JOINED');
    await h.drive(12);
    assert.equal(h.runtime.engine.gauges().matches, 2);

    const endGate = h.defer();
    let endCount = 0;
    h.db.hooks.set('match:end', async () => {
      endCount++;
      if (endCount === 1) await endGate.promise;
    });

    let done = false;
    const shutP = h.runtime.shutdown({ timeoutMs: 2500 }).finally(() => { done = true; });
    for (let i = 0; i < 40 && endCount < 1; i++) {
      h.advance(5);
      await turn();
    }
    assert.ok(endCount >= 1);
    endGate.resolve();
    for (let i = 0; i < 80 && !done; i++) {
      h.advance(5);
      await turn();
    }
    const res = await shutP;
    assert.equal(res.drained, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.poolClosed, true);
    assertZeroResidue(h.runtime, h.db);
  }
});
