import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool as unusedPool } from '../src/db.js';
import { CALL_SERVER_EVENTS, CallCoordinator } from '../src/matchmaking/call-signaling.js';
import { GatewayRates } from '../src/matchmaking/gateway-policy.js';
import {
  assertRuntimeInvariants,
  assertZeroResidue,
  createIntegratedHarness,
  createIntegratedPool,
  fid
} from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

const SAMPLE_OFFER = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'c=IN IP4 198.51.100.42',
  'a=ice-ufrag:secretufrag',
  'a=ice-pwd:supersecretpasswordvalue99',
  'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
  'a=setup:actpass',
  'a=mid:0',
  ''
].join('\r\n');

const SAMPLE_ANSWER = SAMPLE_OFFER.replace('a=setup:actpass', 'a=setup:active');
const SAMPLE_ICE = {
  candidate: 'candidate:987 1 UDP 2122260223 198.51.100.77 54321 typ srflx',
  sdpMid: '0',
  sdpMLineIndex: 0
};

async function pairUsers(h, connA, connB, seenMatches = new Set()) {
  assert.ok(['JOINED', 'ALREADY_QUEUED'].includes((await h.emitAck(connA, 'match:join')).code));
  assert.ok(['JOINED', 'ALREADY_QUEUED'].includes((await h.emitAck(connB, 'match:join')).code));
  for (let wave = 0; wave < 24; wave++) {
    h.advance(250);
    await h.drive(8);
    const fa = connA.packets.findLast(p => p.event === 'match:found' && !seenMatches.has(p.payload.matchId));
    const fb = connB.packets.findLast(p => p.event === 'match:found' && !seenMatches.has(p.payload.matchId));
    if (fa && fb && fa.payload.matchId === fb.payload.matchId) {
      seenMatches.add(fa.payload.matchId);
      return fa.payload.matchId;
    }
  }
  throw new Error('Failed to pair users cleanly');
}

function callAck(conn, event, payload) {
  return conn.client.timeout(2000).emitWithAck(event, payload);
}

test('Step 1.34 privacy & zero-retention: SDP/ICE/tokens never logged or persisted in DB and errors are strictly redacted', async t => {
  const consoleCalls = [];
  const origConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug
  };
  for (const level of Object.keys(origConsole)) {
    console[level] = (...args) => consoleCalls.push({ level, text: args.map(String).join(' ') });
  }

  try {
    const db = createIntegratedPool({ users: [1, 2, 3] });
    const h = createIntegratedHarness(t, { db });
    await h.runtime.start();

    const u1 = await h.connect({ user: 1, session: 1001 });
    const u2 = await h.connect({ user: 2, session: 1002 });
    const outsider = await h.connect({ user: 3, session: 1003 });
    assert.equal(u1.ok && u2.ok && outsider.ok, true);

    const epoch = h.runtime.epoch;
    const matchId = await pairUsers(h, u1, u2);
    const callId = randomUUID();

    // Execute complete signaling round-trip plus hostile/malformed/unauthorized attempts
    const ackInvite = await callAck(u1, 'call:invite', { callId, matchId, epoch, mediaType: 'video' });
    const ackAccept = await callAck(u2, 'call:accept', { callId, matchId, epoch, mediaType: 'video' });
    const ackOffer = await callAck(u1, 'call:offer', { callId, matchId, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } });
    const ackAnswer = await callAck(u2, 'call:answer', { callId, matchId, epoch, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } });
    const ackIce = await callAck(u1, 'call:ice', { callId, matchId, epoch, candidate: SAMPLE_ICE });

    // Hostile probes
    const badSdpAck = await callAck(u1, 'call:offer', { callId, matchId, epoch, sdp: { type: 'offer', sdp: 'not-sdp\u0000bad-secret' } });
    const outsiderAck = await callAck(outsider, 'call:ice', { callId, matchId, epoch, candidate: SAMPLE_ICE });
    const ackEnd = await callAck(u1, 'call:end', { callId, matchId, epoch, reason: 'hangup' });
    const reuseAck = await callAck(u1, 'call:invite', { callId, matchId, epoch, mediaType: 'audio' });

    assert.equal(ackInvite.code, 'CALL_INVITED');
    assert.equal(ackAccept.code, 'CALL_ACCEPTED');
    assert.equal(ackOffer.code, 'CALL_SIGNAL_RELAYED');
    assert.equal(ackAnswer.code, 'CALL_SIGNAL_RELAYED');
    assert.equal(ackIce.code, 'CALL_SIGNAL_RELAYED');
    assert.equal(badSdpAck.code, 'INVALID_PAYLOAD');
    assert.equal(outsiderAck.code, 'STALE_MATCH');
    assert.equal(ackEnd.code, 'CALL_ENDED');
    assert.equal(reuseAck.code, 'STALE_CALL');

    // Every acknowledgement is strictly sanitized (no raw input/token/stack/SDP/ICE)
    for (const ack of [ackInvite, ackAccept, ackOffer, ackAnswer, ackIce, badSdpAck, outsiderAck, ackEnd, reuseAck]) {
      assert.deepEqual(Object.keys(ack).sort(), ['callId', 'code', 'message', 'ok', 'retryAfterMs']);
      const dumped = JSON.stringify(ack);
      assert.equal(/secretufrag|supersecretpasswordvalue99|198\.51\.100|54321|not-sdp|chatzy_session|Stack|SQL/i.test(dumped), false);
    }

    // Outsider received zero call events; participant call:* packets carry strictly allowlisted keys & zero identities
    assert.equal(outsider.packets.some(p => p.event.startsWith('call:')), false);
    const participantCallPackets = [...u1.packets, ...u2.packets].filter(p => CALL_SERVER_EVENTS.includes(p.event));
    assert.ok(participantCallPackets.length >= 6);
    for (const pkt of participantCallPackets) {
      const payloadDump = JSON.stringify(pkt.payload);
      assert.equal(payloadDump.includes(fid(1)), false);
      assert.equal(payloadDump.includes(fid(2)), false);
      assert.equal(payloadDump.includes(fid(1001)), false);
      assert.equal(payloadDump.includes(fid(1002)), false);
      assert.equal(/@|edu|chatzy_session/i.test(payloadDump), false);
    }

    // Assert zero SDP, ICE candidate, IP, or callId persistence anywhere in DB queries or in-memory DB stores
    const dbSerialized = JSON.stringify({
      admitted: db.stats.admittedQueries,
      direct: db.stats.directQueries,
      log: db.state.log,
      matches: [...db.data.matches.values()],
      blocks: [...db.data.blocks.values()],
      reports: [...db.data.reports.values()]
    });
    for (const needle of [callId, 'secretufrag', 'supersecretpasswordvalue99', '198.51.100.42', '198.51.100.77', '54321', 'candidate:987', 'v=0']) {
      assert.equal(dbSerialized.includes(needle), false, `Database trace unexpectedly contained sensitive WebRTC token: ${needle}`);
    }

    // Assert zero console telemetry emissions across the entire call & hostile-probe flow
    assert.equal(consoleCalls.length, 0, `Unexpected console telemetry logged: ${JSON.stringify(consoleCalls)}`);

    await h.runtime.shutdown({ timeoutMs: 2000 });
    assertZeroResidue(h.runtime, db);
  } finally {
    for (const [k, fn] of Object.entries(origConsole)) console[k] = fn;
  }
});

test('Step 1.34 moderation & F-1.34-2 shutdown: safety:block and admin suspension terminate active calls; gateway.shutdown emits call:ended and drains calls', async t => {
  const db = createIntegratedPool({ users: [1, 2, 3, 4, 5] });
  const h = createIntegratedHarness(t, { db, adminUserIds: [fid(4)] });
  await h.runtime.start();

  const u1 = await h.connect({ user: 1, session: 1001 });
  const u2 = await h.connect({ user: 2, session: 1002 });
  const u3 = await h.connect({ user: 3, session: 1003 });
  assert.equal(u1.ok && u2.ok && u3.ok, true);

  const seenMatches = new Set();
  const epoch = h.runtime.epoch;

  // 1. safety:block mid-CONNECTED call terminates active call and prevents further signaling
  const matchBlock = await pairUsers(h, u1, u2, seenMatches);
  const cBlock = randomUUID();
  assert.equal((await callAck(u1, 'call:invite', { callId: cBlock, matchId: matchBlock, epoch, mediaType: 'audio' })).code, 'CALL_INVITED');
  assert.equal((await callAck(u2, 'call:accept', { callId: cBlock, matchId: matchBlock, epoch, mediaType: 'audio' })).code, 'CALL_ACCEPTED');
  assert.equal((await callAck(u1, 'call:offer', { callId: cBlock, matchId: matchBlock, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal((await callAck(u2, 'call:answer', { callId: cBlock, matchId: matchBlock, epoch, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal(h.runtime.gateway.calls.gauges().active, 1);

  const blockAck = await h.emitAck(u1, 'safety:block', { matchId: matchBlock });
  assert.equal(blockAck.code, 'BLOCKED');
  await h.drive(4);
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  assert.equal(u1.packets.some(p => p.event === 'match:ended' && p.payload.matchId === matchBlock), true);
  assert.equal((await callAck(u2, 'call:ice', { callId: cBlock, matchId: matchBlock, epoch, candidate: SAMPLE_ICE })).ok, false);

  // 2. Admin suspension during active CONNECTED call disconnects subject, ends call with call:ended(disconnect), and clears active calls
  h.advance(11_000);
  await h.drive(2);
  const matchSusp = await pairUsers(h, u1, u3, seenMatches);
  const cSusp = randomUUID();
  assert.equal((await callAck(u1, 'call:invite', { callId: cSusp, matchId: matchSusp, epoch, mediaType: 'video' })).code, 'CALL_INVITED');
  assert.equal((await callAck(u3, 'call:accept', { callId: cSusp, matchId: matchSusp, epoch, mediaType: 'video' })).code, 'CALL_ACCEPTED');
  assert.equal((await callAck(u1, 'call:offer', { callId: cSusp, matchId: matchSusp, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal((await callAck(u3, 'call:answer', { callId: cSusp, matchId: matchSusp, epoch, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal(h.runtime.gateway.calls.gauges().active, 1);

  const repAck = await h.emitAck(u1, 'safety:report', { matchId: matchSusp, category: 'harassment' });
  assert.equal(repAck.code, 'REPORTED');

  db.addSession(1004, 4);
  const adminTok = h.token(4, 1004);
  const reviewRes = await h.request(`/api/admin/safety/reports/${repAck.reportId}/review`, {
    method: 'POST',
    token: adminTok,
    body: {
      operationId: randomUUID(),
      expectedReviewVersion: 0,
      status: 'RESOLVED',
      resolution: 'account_suspended'
    }
  });
  assert.equal(reviewRes.status, 200);
  assert.equal(reviewRes.body.code, 'REVIEW_APPLIED');

  for (let i = 0; i < 12; i++) {
    await h.drive(2);
    await new Promise(r => setTimeout(r, 15));
    if (!u3.client.connected && u1.packets.some(p => p.event === 'match:ended' && p.payload.matchId === matchSusp)) break;
  }
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  assert.equal(u3.client.connected, false);
  const suspEnded = u1.packets.findLast(p => p.event === 'match:ended' && p.payload.matchId === matchSusp);
  assert.ok(suspEnded, 'Partner u1 must receive match:ended when subject is admin-suspended');
  assert.equal(suspEnded.payload.reason, 'partner_left');
  assert.equal((await callAck(u1, 'call:ice', { callId: cSusp, matchId: matchSusp, epoch, candidate: SAMPLE_ICE })).ok, false);

  const reconnectSuspended = await h.connect({ user: 3, session: 1003, waitState: false });
  assert.equal(reconnectSuspended.ok, false);

  // 3. F-1.34-2: Direct gateway.shutdown() during active call emits call:ended(disconnect) & runtime drain checks calls === 0
  h.advance(11_000);
  await h.drive(2);
  const u5 = await h.connect({ user: 5, session: 1005 });
  assert.equal(u5.ok, true);
  const matchShut = await pairUsers(h, u1, u5, seenMatches);
  const cShut = randomUUID();
  assert.equal((await callAck(u1, 'call:invite', { callId: cShut, matchId: matchShut, epoch, mediaType: 'audio' })).code, 'CALL_INVITED');
  assert.equal((await callAck(u5, 'call:accept', { callId: cShut, matchId: matchShut, epoch, mediaType: 'audio' })).code, 'CALL_ACCEPTED');
  assert.equal(h.runtime.gateway.calls.gauges().active, 1);

  h.runtime.gateway.shutdown();
  await new Promise(r => setTimeout(r, 40));

  assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  assert.equal(h.runtime.gateway.calls.gauges().connections, 0);
  assert.equal(h.runtime.gateway.calls.gauges().retired, 0);
  assert.equal(u1.packets.some(p => p.event === 'call:ended' && p.payload.callId === cShut && p.payload.reason === 'disconnect'), true);
  assert.equal(u5.packets.some(p => p.event === 'call:ended' && p.payload.callId === cShut && p.payload.reason === 'disconnect'), true);

  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertRuntimeInvariants(h.runtime, db);
  assertZeroResidue(h.runtime, db);
  const finalGauges = h.runtime.gauges();
  assert.equal(finalGauges.components.gatewayDrained, true);
  assert.equal(finalGauges.gateway.calls.active, 0);
  assert.equal(finalGauges.gateway.calls.connections, 0);
  assert.equal(finalGauges.gateway.calls.retired, 0);
});

test('Step 1.34 bounded resource registries: CallCoordinator capacity/retired eviction, timeout sweeps, and GatewayRates churn pruning', () => {
  let simNow = 1000;
  const emitted = [];
  const coordinator = new CallCoordinator({
    now: () => simNow,
    capacity: 4,
    maxRetired: 6,
    ringTimeoutMs: 45000,
    connectTimeoutMs: 45000,
    retiredTtlMs: 120000,
    emitToConnection: (connectionId, event, payload) => {
      emitted.push({ connectionId, event, payload });
      return true;
    }
  });

  // Fill to capacity = 4 active calls; 5th fails closed with BUSY (503)
  for (let i = 0; i < 4; i++) {
    coordinator.process({
      event: 'call:invite',
      payload: { callId: randomUUID(), matchId: randomUUID(), epoch: fid(1), mediaType: 'audio' },
      senderConnId: `c-a-${i}`,
      senderUserId: fid(10 + i * 2),
      partnerConnId: `c-b-${i}`,
      partnerUserId: fid(11 + i * 2)
    });
  }
  assert.equal(coordinator.gauges().active, 4);
  assert.equal(coordinator.gauges().connections, 8);
  assert.throws(() => coordinator.process({
    event: 'call:invite',
    payload: { callId: randomUUID(), matchId: randomUUID(), epoch: fid(1), mediaType: 'audio' },
    senderConnId: 'c-a-4',
    senderUserId: fid(90),
    partnerConnId: 'c-b-4',
    partnerUserId: fid(91)
  }), { code: 'BUSY' });

  // Advance past 45s ringTimeoutMs -> sweep expires all 4 ringing calls & emits timeout
  simNow += 45001;
  coordinator.sweep();
  assert.equal(coordinator.gauges().active, 0);
  assert.equal(coordinator.gauges().connections, 0);
  assert.equal(coordinator.gauges().metrics.expired, 4);
  assert.equal(emitted.filter(e => e.event === 'call:ended' && e.payload.reason === 'timeout').length, 8);

  // Churn 25 call lifecycles -> retired map strictly stays <= maxRetired (6), then clears on TTL
  for (let i = 0; i < 25; i++) {
    const cid = randomUUID();
    const mid = randomUUID();
    coordinator.process({
      event: 'call:invite',
      payload: { callId: cid, matchId: mid, epoch: fid(1), mediaType: 'video' },
      senderConnId: `churn-a-${i}`,
      senderUserId: fid(200),
      partnerConnId: `churn-b-${i}`,
      partnerUserId: fid(201)
    });
    coordinator.process({
      event: 'call:end',
      payload: { callId: cid, matchId: mid, epoch: fid(1), reason: 'hangup' },
      senderConnId: `churn-a-${i}`,
      senderUserId: fid(200),
      partnerConnId: `churn-b-${i}`,
      partnerUserId: fid(201)
    });
    assert.ok(coordinator.gauges().retired <= 6, `retiredCallIds exceeded maxRetired: ${coordinator.gauges().retired}`);
  }
  simNow += 120001;
  coordinator.sweep();
  assert.equal(coordinator.gauges().retired, 0);

  // GatewayRates bounds connection entries & clears completely on close() even with violations > 0
  const rates = new GatewayRates({ now: () => simNow, capacity: 25 });
  for (let i = 0; i < 25; i++) {
    const connId = `sock-churn-${i}`;
    for (let k = 0; k < 21; k++) rates.packet(connId, null); // triggers 1 rate violation
  }
  assert.equal(rates.gauges().connections, 25);
  assert.equal(rates.packet('sock-overflow-26', 'call:ice').close, true);
  assert.equal(rates.gauges().connections, 25);
  for (let i = 0; i < 25; i++) rates.close(`sock-churn-${i}`);
  assert.equal(rates.gauges().connections, 0);
});
