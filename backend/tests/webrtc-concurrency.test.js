import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool as unusedPool } from '../src/db.js';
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
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:u1',
  'a=ice-pwd:abcdefghijklmnopqrstuvwx',
  'a=fingerprint:sha-256 00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF',
  'a=setup:actpass',
  'a=mid:0',
  ''
].join('\r\n');

const SAMPLE_ANSWER = SAMPLE_OFFER.replace('a=setup:actpass', 'a=setup:active');
const SAMPLE_ICE = {
  candidate: 'candidate:1 1 UDP 2122260223 127.0.0.1 54321 typ host',
  sdpMid: '0',
  sdpMLineIndex: 0
};

async function pairUsers(h, connA, connB, seenMatchIds = new Set()) {
  const joinA = await h.emitAck(connA, 'match:join');
  assert.ok(['JOINED', 'ALREADY_QUEUED'].includes(joinA.code), `Unexpected joinA code: ${joinA.code}`);
  const joinB = await h.emitAck(connB, 'match:join');
  assert.ok(['JOINED', 'ALREADY_QUEUED'].includes(joinB.code), `Unexpected joinB code: ${joinB.code}`);

  for (let wave = 0; wave < 24; wave++) {
    h.advance(250);
    await h.drive(8);
    const fa = connA.packets.findLast(p => p.event === 'match:found' && !seenMatchIds.has(p.payload.matchId));
    const fb = connB.packets.findLast(p => p.event === 'match:found' && !seenMatchIds.has(p.payload.matchId));
    if (fa && fb && fa.payload.matchId === fb.payload.matchId) {
      seenMatchIds.add(fa.payload.matchId);
      return fa.payload.matchId;
    }
  }
  throw new Error('Failed to pair users within 24 simulation waves');
}

function callAck(conn, event, payload) {
  return conn.client.timeout(2000).emitWithAck(event, payload);
}

test('Step 1.33 backend Socket.IO concurrency: glare invite, accept vs cancel/reject races, retired callId non-reuse, and multi-tab/outsider isolation', async t => {
  const db = createIntegratedPool({ users: [1, 2, 3, 4] });
  const h = createIntegratedHarness(t, { db });
  await h.runtime.start();

  const u1 = await h.connect({ user: 1, session: 1001 });
  const u2 = await h.connect({ user: 2, session: 1002 });
  const u3 = await h.connect({ user: 3, session: 1003 });
  assert.equal(u1.ok, true);
  assert.equal(u2.ok, true);
  assert.equal(u3.ok, true);

  const epoch = h.runtime.epoch;
  const match1 = await pairUsers(h, u1, u2);
  assertRuntimeInvariants(h.runtime, db);

  // Scenario 1: Both peers emit call:invite concurrently (glare)
  const glareC1 = randomUUID();
  const glareC2 = randomUUID();
  const [res1, res2] = await Promise.all([
    callAck(u1, 'call:invite', { callId: glareC1, matchId: match1, epoch, mediaType: 'video' }),
    callAck(u2, 'call:invite', { callId: glareC2, matchId: match1, epoch, mediaType: 'audio' })
  ]);
  const winners = [
    { conn: u1, cid: glareC1, res: res1 },
    { conn: u2, cid: glareC2, res: res2 }
  ].filter(x => x.res.ok === true);
  const losers = [
    { conn: u1, cid: glareC1, res: res1 },
    { conn: u2, cid: glareC2, res: res2 }
  ].filter(x => x.res.ok === false);

  assert.equal(winners.length, 1, 'Exactly one simultaneous call:invite may win');
  assert.equal(losers.length, 1);
  assert.equal(winners[0].res.code, 'CALL_INVITED');
  assert.equal(losers[0].res.code, 'INVALID_STATE');
  assert.equal(h.runtime.gateway.calls.gauges().active, 1);

  // Winner cancels cleanly; retired callId cannot be reused or revived
  const cancelGlare = await callAck(winners[0].conn, 'call:end', { callId: winners[0].cid, matchId: match1, epoch, reason: 'cancel' });
  assert.equal(cancelGlare.code, 'CALL_ENDED');
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  const reuseAck = await callAck(u1, 'call:invite', { callId: winners[0].cid, matchId: match1, epoch, mediaType: 'audio' });
  assert.equal(reuseAck.ok, false);
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);

  // Scenario 2a: Concurrent accept vs caller cancel serializes without active call leakage
  const raceCancelId = randomUUID();
  assert.equal((await callAck(u1, 'call:invite', { callId: raceCancelId, matchId: match1, epoch, mediaType: 'audio' })).code, 'CALL_INVITED');
  const [accRace, cancelRace] = await Promise.all([
    callAck(u2, 'call:accept', { callId: raceCancelId, matchId: match1, epoch, mediaType: 'audio' }),
    callAck(u1, 'call:end', { callId: raceCancelId, matchId: match1, epoch, reason: 'cancel' })
  ]);
  assert.equal(cancelRace.code, 'CALL_ENDED');
  if (accRace.ok) {
    assert.equal(accRace.code, 'CALL_ACCEPTED');
  } else {
    assert.equal(accRace.ok, false);
  }
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  const offerAfterCancel = await callAck(u1, 'call:offer', { callId: raceCancelId, matchId: match1, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } });
  assert.equal(offerAfterCancel.ok, false);

  // Scenario 2b & 8: Reject immediately retires call; subsequent accept / repeat reject / repeat end cannot revive call
  h.advance(10_500);
  await h.drive(2);
  const rejId = randomUUID();
  assert.equal((await callAck(u1, 'call:invite', { callId: rejId, matchId: match1, epoch, mediaType: 'audio' })).code, 'CALL_INVITED');
  const [rejA, rejB] = await Promise.all([
    callAck(u2, 'call:reject', { callId: rejId, matchId: match1, epoch, reason: 'declined' }),
    callAck(u2, 'call:reject', { callId: rejId, matchId: match1, epoch, reason: 'declined' })
  ]);
  assert.equal([rejA, rejB].some(r => r.code === 'CALL_REJECTED'), true);
  assert.equal([rejA, rejB].filter(r => r.code === 'CALL_REJECTED').length, 1);
  assert.equal((await callAck(u2, 'call:accept', { callId: rejId, matchId: match1, epoch, mediaType: 'audio' })).ok, false);
  assert.equal((await callAck(u1, 'call:end', { callId: rejId, matchId: match1, epoch, reason: 'hangup' })).ok, false);
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);

  // Scenario 9 & cross-account boundary: Secondary tab of u1 & outsider u3 cannot hijack active call
  h.advance(10_500);
  await h.drive(2);
  db.addSession(1021, 1);
  const u1Tab2 = await h.connect({ user: 1, session: 1021 });
  assert.equal(u1Tab2.ok, true);

  const activeCallId = randomUUID();
  assert.equal((await callAck(u1, 'call:invite', { callId: activeCallId, matchId: match1, epoch, mediaType: 'video' })).code, 'CALL_INVITED');
  assert.equal((await callAck(u2, 'call:accept', { callId: activeCallId, matchId: match1, epoch, mediaType: 'video' })).code, 'CALL_ACCEPTED');

  for (const [ev, extra] of [
    ['call:offer', { callId: activeCallId, matchId: match1, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } }],
    ['call:ice', { callId: activeCallId, matchId: match1, epoch, candidate: SAMPLE_ICE }],
    ['call:end', { callId: activeCallId, matchId: match1, epoch, reason: 'hangup' }]
  ]) {
    const tabRes = await callAck(u1Tab2, ev, extra);
    assert.equal(tabRes.ok, false);
    assert.equal(tabRes.code, 'OWNERSHIP_CONFLICT');

    const outsiderRes = await callAck(u3, ev, extra);
    assert.equal(outsiderRes.ok, false);
  }
  assert.equal(h.runtime.gateway.calls.gauges().active, 1, 'Rejected multi-tab/outsider signals must leave active call undisturbed');

  assert.equal((await callAck(u1, 'call:end', { callId: activeCallId, matchId: match1, epoch, reason: 'hangup' })).code, 'CALL_ENDED');
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);

  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertZeroResidue(h.runtime, db);
});

test('Step 1.33 backend Socket.IO concurrency: match switch during active call, stale cross-match isolation, disconnect teardown, and 5 repeated calls', async t => {
  const db = createIntegratedPool({ users: [1, 2, 3, 4] });
  const h = createIntegratedHarness(t, { db });
  await h.runtime.start();

  const u1 = await h.connect({ user: 1, session: 1001 });
  const u2 = await h.connect({ user: 2, session: 1002 });
  const u3 = await h.connect({ user: 3, session: 1003 });
  assert.equal(u1.ok && u2.ok && u3.ok, true);

  const seenMatches = new Set();
  const epoch = h.runtime.epoch;
  const match1 = await pairUsers(h, u1, u2, seenMatches);

  // Establish active negotiating/connected call C1 on match1
  const c1 = randomUUID();
  assert.equal((await callAck(u1, 'call:invite', { callId: c1, matchId: match1, epoch, mediaType: 'video' })).code, 'CALL_INVITED');
  assert.equal((await callAck(u2, 'call:accept', { callId: c1, matchId: match1, epoch, mediaType: 'video' })).code, 'CALL_ACCEPTED');
  assert.equal((await callAck(u1, 'call:offer', { callId: c1, matchId: match1, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal((await callAck(u2, 'call:answer', { callId: c1, matchId: match1, epoch, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal(h.runtime.gateway.calls.gauges().active, 1);

  // Scenario 10: u1 switches match via match:skip during active call C1 -> old call clears immediately
  h.advance(5000);
  await h.drive(4);
  const skipAck = await h.emitAck(u1, 'match:skip', { matchId: match1 });
  assert.equal(skipAck.code, 'SKIPPED');
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);

  // Pair u1 with u3 into match2
  const joinU3 = await h.emitAck(u3, 'match:join');
  assert.equal(joinU3.code, 'JOINED');
  let match2 = null;
  for (let wave = 0; wave < 24; wave++) {
    h.advance(250);
    await h.drive(8);
    const f1 = u1.packets.findLast(p => p.event === 'match:found' && !seenMatches.has(p.payload.matchId));
    const f3 = u3.packets.findLast(p => p.event === 'match:found' && !seenMatches.has(p.payload.matchId));
    if (f1 && f3 && f1.payload.matchId === f3.payload.matchId) {
      match2 = f1.payload.matchId;
      seenMatches.add(match2);
      break;
    }
  }
  assert.ok(match2 && match2 !== match1, 'u1 must cleanly transition to new match2');
  assertRuntimeInvariants(h.runtime, db);

  // Scenario 6, 7, 14: 5 repeated calls on match2 while stale C1/match1 signals fail closed
  for (let i = 0; i < 5; i++) {
    h.advance(10_500);
    await h.drive(2);
    const cid = randomUUID();
    const caller = i % 2 === 0 ? u1 : u3;
    const callee = i % 2 === 0 ? u3 : u1;

    assert.equal((await callAck(caller, 'call:invite', { callId: cid, matchId: match2, epoch, mediaType: 'video' })).code, 'CALL_INVITED');
    assert.equal((await callAck(callee, 'call:accept', { callId: cid, matchId: match2, epoch, mediaType: 'video' })).code, 'CALL_ACCEPTED');
    assert.equal((await callAck(caller, 'call:offer', { callId: cid, matchId: match2, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'CALL_SIGNAL_RELAYED');
    assert.equal((await callAck(callee, 'call:answer', { callId: cid, matchId: match2, epoch, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } })).code, 'CALL_SIGNAL_RELAYED');
    assert.equal((await callAck(caller, 'call:ice', { callId: cid, matchId: match2, epoch, candidate: SAMPLE_ICE })).code, 'CALL_SIGNAL_RELAYED');

    // Old partner u2 & stale C1 signals fail closed and cannot disturb cid
    const u1PacketCountBefore = u1.packets.length;
    const u3PacketCountBefore = u3.packets.length;
    assert.equal((await callAck(u2, 'call:ice', { callId: c1, matchId: match1, epoch, candidate: SAMPLE_ICE })).ok, false);
    assert.equal((await callAck(u2, 'call:end', { callId: c1, matchId: match1, epoch, reason: 'hangup' })).ok, false);
    assert.equal((await callAck(u2, 'call:ice', { callId: cid, matchId: match2, epoch, candidate: SAMPLE_ICE })).ok, false);
    assert.equal((await callAck(caller, 'call:end', { callId: c1, matchId: match2, epoch, reason: 'hangup' })).ok, false);
    assert.equal(u1.packets.length, u1PacketCountBefore);
    assert.equal(u3.packets.length, u3PacketCountBefore);
    assert.equal(h.runtime.gateway.calls.gauges().active, 1);

    assert.equal((await callAck(callee, 'call:end', { callId: cid, matchId: match2, epoch, reason: 'hangup' })).code, 'CALL_ENDED');
    assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  }

  // Scenario 5 & 12: Abrupt transport drop during active offer negotiation immediately terminates the match/call,
  // clears active call state, notifies the surviving peer, and keeps old callId unrevivable upon reconnect.
  const cTransportDrop = randomUUID();
  assert.equal((await callAck(u1, 'call:invite', { callId: cTransportDrop, matchId: match2, epoch, mediaType: 'audio' })).code, 'CALL_INVITED');
  assert.equal((await callAck(u3, 'call:accept', { callId: cTransportDrop, matchId: match2, epoch, mediaType: 'audio' })).code, 'CALL_ACCEPTED');
  assert.equal((await callAck(u1, 'call:offer', { callId: cTransportDrop, matchId: match2, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal(h.runtime.gateway.calls.gauges().active, 1);

  u3.client.io.engine.close();
  for (let i = 0; i < 15; i++) {
    await h.drive(2);
    await new Promise(r => setTimeout(r, 15));
    if (h.runtime.gateway.calls.gauges().active === 0 && u1.packets.some(p => p.event === 'match:ended' && p.payload.matchId === match2)) {
      break;
    }
  }
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  const matchEndedOnDrop = u1.packets.findLast(p => p.event === 'match:ended' && p.payload.matchId === match2);
  assert.ok(matchEndedOnDrop, 'Surviving peer must receive match:ended on mid-negotiation transport drop');
  assert.equal(matchEndedOnDrop.payload.reason, 'partner_left');

  u3.client.connect();
  await new Promise(r => setTimeout(r, 30));
  await h.drive(4);
  if (u3.client.connected) {
    const postDropIce = await callAck(u3, 'call:ice', { callId: cTransportDrop, matchId: match2, epoch, candidate: SAMPLE_ICE });
    assert.equal(postDropIce.ok, false);
    const postDropAnswer = await callAck(u3, 'call:answer', { callId: cTransportDrop, matchId: match2, epoch, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } });
    assert.equal(postDropAnswer.ok, false);
  }
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);

  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertZeroResidue(h.runtime, db);
});
