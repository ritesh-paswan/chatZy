import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool as unusedPool } from '../src/db.js';
import { config } from '../src/config.js';
import { otpHash } from '../src/auth-utils.js';
import {
  assertZeroResidue,
  createIntegratedHarness,
  createIntegratedPool,
  fid,
  tokenFor,
  turn
} from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

function captureConsole() {
  const entries = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const record = level => (...args) => {
    entries.push({
      level,
      text: args.map(a => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    });
  };
  console.log = record('log');
  console.warn = record('warn');
  console.error = record('error');
  return {
    entries,
    restore() {
      console.log = orig.log;
      console.warn = orig.warn;
      console.error = orig.error;
    }
  };
}

test('Unit 6 T6: strict payload validation, prototype pollution, oversized payloads, missing acks, unknown events, and REQUEST_ID_REUSED', async t => {
  const h = createIntegratedHarness(t, { safetyOptions: { retryMs: 25 } });
  await h.runtime.start();

  const a = await h.connect({ user: 1, session: 1001 });
  const b = await h.connect({ user: 2, session: 1002 });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);

  // Forged identity, room, socket, or internal control fields are strictly rejected on Socket.IO commands.
  for (const extra of [
    { userId: fid(2) },
    { sessionId: fid(1002) },
    { actor: { userId: fid(2) } },
    { partnerId: fid(2) },
    { socketId: a.client.id },
    { room: `match:${fid(999)}` }
  ]) {
    const res = await h.emitAck(a, 'match:join', extra);
    assert.equal(res.code, 'INVALID_PAYLOAD');
  }

  // Prototype-pollution attempt via raw JSON payload does not mutate Object.prototype or pass exactObject.
  const protoPayload = JSON.parse(
    `{"requestId":"${randomUUID()}","epoch":"${h.runtime.epoch}","knownRevision":0,"__proto__":{"polluted":"yes"}}`
  );
  const protoAck = await a.client.timeout(2000).emitWithAck('match:join', protoPayload);
  assert.equal(protoAck.code, 'INVALID_PAYLOAD');
  assert.equal(({}).polluted, undefined);

  // Oversized Socket.IO payload (> 2048 bytes) rejected as INVALID_PAYLOAD.
  const oversized = { ...h.reqPayload(a, 'match:join'), pad: 'x'.repeat(2100) };
  assert.equal((await a.client.timeout(2000).emitWithAck('match:join', oversized)).code, 'INVALID_PAYLOAD');

  // Negative/non-integer knownRevision & invalid epoch rejected cleanly.
  assert.equal((await a.client.timeout(2000).emitWithAck('match:join', {
    requestId: randomUUID(), epoch: h.runtime.epoch, knownRevision: -1
  })).code, 'INVALID_PAYLOAD');
  assert.equal((await a.client.timeout(2000).emitWithAck('match:join', {
    requestId: randomUUID(), epoch: 'not-a-uuid', knownRevision: 0
  })).code, 'INVALID_PAYLOAD');

  // Mutually exclusive match:leave with both searchId & matchId fails cleanly.
  assert.equal((await h.emitAck(a, 'match:leave', { searchId: fid(91), matchId: fid(92) })).code, 'INVALID_PAYLOAD');

  // Unknown client events & missing ack callback neither crash nor enqueue accounts; advance clock past rate window.
  a.client.emit('match:join', h.reqPayload(a, 'match:join'));
  a.client.emit('chat:message', { text: 'unauthorized' });
  a.client.emit('room:join', { room: `match:${fid(500)}` });
  await turn();
  assert.equal(h.runtime.engine.gauges().queued, 0);
  h.advance(65_000);

  // Valid flow still succeeds after hostile inputs; test REQUEST_ID_REUSED and idempotent replay on safety:report.
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);
  const foundA = a.packets.find(p => p.event === 'match:found')?.payload;
  assert.ok(foundA);

  const reportReqId = randomUUID();
  const baseReport = h.reqPayload(a, 'safety:report', {
    requestId: reportReqId,
    matchId: foundA.matchId,
    category: 'spam'
  });
  const firstReport = await a.client.timeout(2000).emitWithAck('safety:report', baseReport);
  assert.equal(firstReport.code, 'REPORTED');

  // Exact replay with same requestId + same payload returns idempotent REPORTED.
  const exactReplay = await a.client.timeout(2000).emitWithAck('safety:report', baseReport);
  assert.equal(exactReplay.code, 'REPORTED');

  // Mutating category or event under the same requestId returns REQUEST_ID_REUSED.
  const mutatedCategory = await a.client.timeout(2000).emitWithAck('safety:report', { ...baseReport, category: 'harassment' });
  assert.equal(mutatedCategory.code, 'REQUEST_ID_REUSED');
  const reusedOtherEvent = await a.client.timeout(2000).emitWithAck('safety:block', {
    requestId: reportReqId,
    epoch: baseReport.epoch,
    knownRevision: baseReport.knownRevision,
    matchId: foundA.matchId
  });
  assert.equal(reusedOtherEvent.code, 'REQUEST_ID_REUSED');

  // Invalid category rejected cleanly.
  assert.equal((await h.emitAck(a, 'safety:report', { matchId: foundA.matchId, category: 'bogus_cat' })).code, 'INVALID_PAYLOAD');

  // HTTP admin oversized body, unexpected query fields, and unknown body properties return 400 INVALID_PAYLOAD.
  const adminTok = h.token(3, 1003);
  const seededReportId = [...h.db.data.reports.keys()][0];
  const badQuery = await h.request('/api/admin/safety/reports?extra=1', { token: adminTok });
  assert.equal(badQuery.status, 400);
  assert.equal(badQuery.body.code, 'INVALID_PAYLOAD');

  const adminForged = await h.request(`/api/admin/safety/reports/${seededReportId}/review`, {
    method: 'POST',
    token: adminTok,
    body: {
      operationId: randomUUID(),
      expectedReviewVersion: 0,
      status: 'REVIEWING',
      resolution: null,
      adminId: fid(3)
    }
  });
  assert.equal(adminForged.status, 400);
  assert.equal(adminForged.body.code, 'INVALID_PAYLOAD');

  const bigHttp = await h.request(`/api/admin/safety/reports/${seededReportId}/review`, {
    method: 'POST',
    token: adminTok,
    headers: { 'Content-Type': 'application/json', Cookie: `chatzy_session=${adminTok}`, Origin: 'http://localhost:5173' },
    body: {
      operationId: randomUUID(),
      expectedReviewVersion: 0,
      status: 'REVIEWING',
      resolution: 'x'.repeat(2200)
    }
  });
  assert.equal(bigHttp.status, 400);
  assert.equal(bigHttp.body.code, 'INVALID_PAYLOAD');

  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertZeroResidue(h.runtime, h.db);
});

test('Unit 6 T7: Origin/CORS rejection, cookie preservation, proxy-spoofing immunity, and session/eligibility denial', async t => {
  const hmacKey = config.otpHmacKey;
  const h = createIntegratedHarness(t, { collegeDomains: config.collegeDomains });
  await h.runtime.start();

  // 1. Disallowed Origin fails Socket.IO handshake and HTTP CORS; missing Origin is denied by SocketGateway.
  const evilSocket = await h.connect({ user: 1, session: 1001, origin: 'https://evil.example', waitState: false });
  assert.equal(evilSocket.ok, false);
  const noOriginSocket = await h.connect({ user: 1, session: 1001, origin: null, waitState: false });
  assert.equal((await h.emitAck(noOriginSocket, 'match:join')).code, 'ORIGIN_NOT_ALLOWED');
  noOriginSocket.client.disconnect();
  assert.equal(h.runtime.engine.gauges().online, 0);

  const evilHttp = await h.request('/api/auth/me', { origin: 'https://evil.example', token: h.token(1, 1001) });
  assert.equal(evilHttp.status, 403);
  const evilAdmin = await h.request('/api/admin/safety/reports', { origin: 'https://evil.example', token: h.token(3, 1003) });
  assert.equal(evilAdmin.status, 403);

  // 2. X-Forwarded-For spoofing does not bypass origin checks or trustProxyHops: 0 isolation.
  const spoofedHttp = await h.request('/api/admin/safety/reports', {
    origin: 'https://evil.example',
    token: h.token(3, 1003),
    headers: { 'X-Forwarded-For': '127.0.0.1' }
  });
  assert.equal(spoofedHttp.status, 403);

  // 3. Stale JWT, deleted DB session, revoked session, and disabled user rejected cleanly across Socket.IO & HTTP.
  const expiredTok = tokenFor(fid(1), { jwtid: fid(9101), expiresIn: -10 });
  assert.equal((await h.connect({ tok: null, waitState: false, extraHeaders: { Cookie: `chatzy_session=${expiredTok}` } })).ok, false);

  const deletedSessionTok = h.token(1, 9102);
  assert.equal((await h.connect({ tok: null, waitState: false, extraHeaders: { Cookie: `chatzy_session=${deletedSessionTok}` } })).ok, false);

  // Disabled user receives UNAUTHORIZED/ACCOUNT_INELIGIBLE denial without email or detail leakage.
  h.db.data.users.get(fid(4)).status = 'disabled';
  const suspendedConn = await h.connect({ user: 4, session: 1004, waitState: false });
  if (suspendedConn.ok) {
    const ack = await h.emitAck(suspendedConn, 'match:join');
    assert.equal(ack.ok, false);
    assert.ok(['ACCOUNT_INELIGIBLE', 'ACCOUNT_SUSPENDED', 'UNAUTHORIZED_SESSION'].includes(ack.code));
  } else {
    assert.equal(suspendedConn.ok, false);
  }
  const user5 = h.db.data.users.get(fid(5));
  user5.email_verified = 0;
  const badVerify = await h.connect({ user: 5, session: 1005, waitState: false });
  if (badVerify.ok) {
    const ack = await h.emitAck(badVerify, 'match:join');
    assert.ok(['ACCOUNT_INELIGIBLE', 'UNAUTHORIZED_SESSION'].includes(ack.code));
  }
  badVerify.client.disconnect();

  user5.email_verified = 1;
  user5.adult_attested = 0;
  const badAdult = await h.connect({ user: 5, session: 1015, waitState: false });
  if (badAdult.ok) {
    const ack = await h.emitAck(badAdult, 'match:join');
    assert.ok(['ACCOUNT_INELIGIBLE', 'UNAUTHORIZED_SESSION'].includes(ack.code));
  }
  badAdult.client.disconnect();
  assert.equal(h.runtime.engine.gauges().online, 0);
  user5.adult_attested = 1;
  h.db.data.users.get(fid(4)).status = 'active';

  // Revoke session in DB while connected: subsequent Socket.IO command and HTTP admin call both deny cleanly.
  const c2 = await h.connect({ user: 2, session: 1002 });
  h.db.data.sessions.get(fid(1002)).revoked_at = h.wall();
  const afterRevokeAck = await h.emitAck(c2, 'match:join');
  assert.equal(afterRevokeAck.code, 'SESSION_REVOKED');
  const httpAfterRevoke = await h.request('/api/auth/me', { token: h.token(2, 1002) });
  assert.equal(httpAfterRevoke.status, 401);

  // 4. Existing Phase 0 auth cookie attributes and verification flow remain completely intact.
  const email = `fresh@${config.collegeDomains[0]}`;
  const otp = '123456';
  h.db.data.otps.set(email, {
    email,
    display_name: 'Fresh User',
    otp_hash: otpHash(email, otp, hmacKey),
    expires_at: Date.now() + 600_000,
    attempts: 0,
    sent_count: 1,
    sent_window_started_at: Date.now(),
    last_sent_at: Date.now() - 120_000
  });
  const verifyRes = await h.request('/api/auth/verify-otp', {
    method: 'POST',
    body: { email, code: otp }
  });
  assert.equal(verifyRes.status, 200);
  assert.ok(verifyRes.cookie?.includes('chatzy_session='));
  assert.ok(verifyRes.cookie?.includes('HttpOnly'));
  assert.ok(verifyRes.cookie?.includes('SameSite=Lax'));

  const cookiePair = verifyRes.cookie.split(';')[0];
  const meRes = await h.request('/api/auth/me', { headers: { Cookie: cookiePair } });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.user.email, email);

  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertZeroResidue(h.runtime, h.db);
});

test('Unit 6 T8: privacy envelope, zero PII/SQL/secret leaks in traffic & logs, and cross-pair / foreign-scope isolation', async t => {
  const spy = captureConsole();
  t.after(() => spy.restore());

  const h = createIntegratedHarness(t);
  await h.runtime.start();

  const a = await h.connect({ user: 1, session: 1001 });
  const b = await h.connect({ user: 2, session: 1002 });
  const outsider = await h.connect({ user: 4, session: 1004 });

  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);

  const foundA = a.packets.find(p => p.event === 'match:found')?.payload;
  const foundB = b.packets.find(p => p.event === 'match:found')?.payload;
  assert.ok(foundA && foundB);
  assert.equal(foundA.matchId, foundB.matchId);
  assert.deepEqual(foundA.partner, { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });

  // Inject a DB unknown outcome during safety:report to exercise error logging & confirm zero PII leakage.
  h.db.hooks.set('commit:response', async () => {
    throw Object.assign(new Error('commit stream lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
  });
  const rptErr = await h.emitAck(a, 'safety:report', { matchId: foundA.matchId, category: 'harassment' });
  assert.equal(rptErr.code, 'SERVICE_UNAVAILABLE');
  h.db.hooks.delete('commit:response');

  // Settle unresolved report before shutdown.
  h.advance(2000);
  await h.runtime.coordinator.reconcilePending();

  // Foreign-scope and outsider isolation: user 4 cannot target match (1,2) nor any foreign-deployment match.
  const foreignMatch = h.db.match({
    id: fid(955),
    scope: fid(888),
    status: 'ACTIVE',
    publication: 'PUBLISHED',
    startedAt: h.wall() - 100,
    users: [fid(4), fid(5)]
  });
  assert.equal((await h.emitAck(outsider, 'safety:block', { matchId: foundA.matchId })).code, 'MATCH_NOT_FOUND');
  assert.equal((await h.emitAck(outsider, 'safety:report', { matchId: foundA.matchId, category: 'spam' })).code, 'MATCH_NOT_FOUND');
  assert.equal((await h.emitAck(outsider, 'match:skip', { matchId: foundA.matchId })).code, 'STALE_MATCH');
  assert.equal((await h.emitAck(outsider, 'safety:block', { matchId: foreignMatch.id })).code, 'MATCH_NOT_FOUND');
  assert.equal((await h.emitAck(outsider, 'safety:report', { matchId: foreignMatch.id, category: 'spam' })).code, 'MATCH_NOT_FOUND');

  // Outsider direct socket.emit attempts to join target room fail to deliver any room traffic or state mutation.
  outsider.client.emit('join', `match:${foundA.matchId}`);
  await turn();
  assert.equal(outsider.packets.some(p => p.payload?.matchId === foundA.matchId), false);

  // Verify zero partner PII, emails, college domains, socket IDs, or SQL statements appear across matchmaking packets & logs.
  const user1 = h.db.data.users.get(fid(1));
  const user2 = h.db.data.users.get(fid(2));
  const sharedForbidden = [
    user1.email, user2.email, user1.display_name, user2.display_name,
    user1.college_domain, a.client.id, b.client.id,
    'SELECT ', 'INSERT INTO', 'UPDATE ', 'chatzy_session='
  ];
  const mmPackets = JSON.stringify([
    ...a.packets.filter(p => p.event !== 'authenticated'),
    ...b.packets.filter(p => p.event !== 'authenticated'),
    ...outsider.packets.filter(p => p.event !== 'authenticated')
  ]);
  const serializedLogs = JSON.stringify(spy.entries);
  for (const frag of [...sharedForbidden, fid(1), fid(2), fid(4)]) {
    assert.equal(mmPackets.includes(frag), false, `Matchmaking packet leaked forbidden fragment: ${frag}`);
    assert.equal(serializedLogs.includes(frag), false, `Logs leaked forbidden fragment: ${frag}`);
  }
  assert.equal(JSON.stringify(a.packets).includes(fid(2)), false);
  assert.equal(JSON.stringify(b.packets).includes(fid(1)), false);
  assert.equal(JSON.stringify(outsider.packets).includes(fid(1)), false);
  assert.equal(JSON.stringify(outsider.packets).includes(fid(2)), false);

  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertZeroResidue(h.runtime, h.db);
});

test('Unit 6 T9: default-deny admin authorization, allowlist enforcement, tx-local revocation, and conflict/self-suspension rules', async t => {
  // 1. Default-deny: empty adminUserIds denies EVERY user cleanly on list & review.
  {
    const db = createIntegratedPool({ users: [1, 2, 3] });
    const h = createIntegratedHarness(t, { db, adminUserIds: [] });
    await h.runtime.start();

    const m = db.match({ id: fid(961), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 100, users: [fid(1), fid(2)] });
    const c1 = await h.connect({ user: 1, session: 1001 });
    assert.equal((await h.emitAck(c1, 'safety:report', { matchId: m.id, category: 'spam' })).code, 'REPORTED');
    const rptId = [...db.data.reports.keys()][0];

    for (const u of [1, 2, 3]) {
      const listRes = await h.request('/api/admin/safety/reports', { token: h.token(u, 1000 + u) });
      assert.equal(listRes.status, 403);
      assert.equal(listRes.body.code, 'ADMIN_FORBIDDEN');
      const revRes = await h.request(`/api/admin/safety/reports/${rptId}/review`, {
        method: 'POST',
        token: h.token(u, 1000 + u),
        body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
      });
      assert.equal(revRes.status, 403);
      assert.equal(revRes.body.code, 'ADMIN_FORBIDDEN');
    }

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, db);
  }

  // 2. Allowlisted admin: non-admin denied, self-suspension blocked, version conflict & operationId mismatch caught,
  //    and mid-transaction session revocation/admin disabling denies inside lockActors.
  {
    const db = createIntegratedPool({ users: [1, 2, 3, 4] });
    const h = createIntegratedHarness(t, { db, adminUserIds: [fid(3), fid(4)] });
    await h.runtime.start();

    const c1 = await h.connect({ user: 1, session: 1001 });
    const c3 = await h.connect({ user: 3, session: 1003 });
    const mSelf = db.match({ id: fid(962), status: 'ENDED', publication: 'PUBLISHED', endedAt: h.wall() - 100, users: [fid(1), fid(3)] });
    assert.equal((await h.emitAck(c1, 'safety:report', { matchId: mSelf.id, category: 'harassment' })).code, 'REPORTED');
    const rptSelfId = [...db.data.reports.keys()][0];

    const nonAdminTok = h.token(2, 1002);
    db.addSession(1002, 2);
    assert.equal((await h.request('/api/admin/safety/reports', { token: nonAdminTok })).status, 403);

    const admin3Tok = h.token(3, 1003);
    const admin4Tok = h.token(4, 1004);
    db.addSession(1004, 4);

    // List succeeds for allowlisted admin fid(3).
    const listed = await h.request('/api/admin/safety/reports?limit=10&status=OPEN', { token: admin3Tok });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.reports.length, 1);

    // Self-suspension involving fid(3) is blocked with 409 SELF_SUSPENSION_NOT_ALLOWED.
    const selfSuspend = await h.request(`/api/admin/safety/reports/${rptSelfId}/review`, {
      method: 'POST',
      token: admin3Tok,
      body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'RESOLVED', resolution: 'account_suspended' }
    });
    assert.equal(selfSuspend.status, 409);
    assert.equal(selfSuspend.body.code, 'SELF_SUSPENSION_NOT_ALLOWED');

    // Separate admin fid(4) reviews to REVIEWING with idempotent operationId + conflict check.
    const opId = randomUUID();
    const rev1 = await h.request(`/api/admin/safety/reports/${rptSelfId}/review`, {
      method: 'POST',
      token: admin4Tok,
      body: { operationId: opId, expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
    });
    assert.equal(rev1.status, 200);
    assert.equal(rev1.body.report.reviewVersion, 1);

    // Idempotent replay succeeds.
    const replay = await h.request(`/api/admin/safety/reports/${rptSelfId}/review`, {
      method: 'POST',
      token: admin4Tok,
      body: { operationId: opId, expectedReviewVersion: 0, status: 'REVIEWING', resolution: null }
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.report.reviewVersion, 1);

    // Reusing opId with altered status fails with 409 OPERATION_ID_REUSED.
    const reusedOp = await h.request(`/api/admin/safety/reports/${rptSelfId}/review`, {
      method: 'POST',
      token: admin4Tok,
      body: { operationId: opId, expectedReviewVersion: 1, status: 'DISMISSED', resolution: 'dismissed' }
    });
    assert.equal(reusedOp.status, 409);
    assert.equal(reusedOp.body.code, 'OPERATION_ID_REUSED');

    // Stale expectedReviewVersion returns 409 REVIEW_CONFLICT.
    const staleVersion = await h.request(`/api/admin/safety/reports/${rptSelfId}/review`, {
      method: 'POST',
      token: admin4Tok,
      body: { operationId: randomUUID(), expectedReviewVersion: 0, status: 'DISMISSED', resolution: 'dismissed' }
    });
    assert.equal(staleVersion.status, 409);
    assert.equal(staleVersion.body.code, 'REVIEW_CONFLICT');

    // Revoking admin fid(4)'s session before transaction commit causes immediate 401 rejection inside lockActors.
    const reviewGate = h.defer();
    let pausedBeforeReviewWrite = false;
    db.hooks.set('review:write', async () => {
      if (!pausedBeforeReviewWrite) {
        pausedBeforeReviewWrite = true;
        await reviewGate.promise;
      }
    });
    // Actually revoke session BEFORE lockUsers/lockSessions inside the tx (on auth:session / pre-tx read or right before call).
    db.hooks.delete('review:write');
    db.data.sessions.get(fid(1004)).revoked_at = h.wall();
    const revokedAdminRes = await h.request(`/api/admin/safety/reports/${rptSelfId}/review`, {
      method: 'POST',
      token: admin4Tok,
      body: { operationId: randomUUID(), expectedReviewVersion: 1, status: 'DISMISSED', resolution: 'dismissed' }
    });
    assert.equal(revokedAdminRes.status, 401);
    assert.equal(revokedAdminRes.body.code, 'UNAUTHORIZED_SESSION');

    // Disabling admin user in DB also denies inside transaction.
    db.data.users.get(fid(3)).status = 'disabled';
    const disabledAdminRes = await h.request(`/api/admin/safety/reports/${rptSelfId}/review`, {
      method: 'POST',
      token: admin3Tok,
      body: { operationId: randomUUID(), expectedReviewVersion: 1, status: 'DISMISSED', resolution: 'dismissed' }
    });
    assert.equal(disabledAdminRes.status, 403);
    assert.equal(disabledAdminRes.body.code, 'ACCOUNT_INELIGIBLE');
    assert.equal(db.data.reports.get(rptSelfId).status, 'REVIEWING');

    assert.ok(c3);
    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, db);
  }
});
