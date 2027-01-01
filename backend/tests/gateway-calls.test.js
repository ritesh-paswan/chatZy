import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool as unusedPool } from '../src/db.js';
import {
  CALL_CLIENT_EVENTS,
  MAX_ICE_CANDIDATE_LENGTH,
  MAX_SDP_LENGTH,
  callAcknowledgement,
  parseCallEvent
} from '../src/matchmaking/call-signaling.js';
import { gatewayFixture } from './helpers/gateway-fixture.js';
import { turn } from './helpers/engine-fixture.js';
import { fid } from './helpers/foundation-store.js';
import { createIntegratedHarness, assertZeroResidue } from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

const SAMPLE_OFFER = 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:abcd\r\n';
const SAMPLE_ANSWER = 'v=0\r\no=- 67890 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:efgh\r\n';
const SAMPLE_ICE = { candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host', sdpMid: '0', sdpMLineIndex: 0 };

test('call-signaling strictly validates SDP, ICE, UUIDv4, plain objects, sizes, and redacts unknown errors', () => {
  const epoch = fid(1);
  const matchId = fid(2);
  const callId = randomUUID();

  assert.equal(parseCallEvent('call:invite', { callId, matchId, epoch, mediaType: 'video' }, () => {}).mediaType, 'video');
  assert.equal(parseCallEvent('call:offer', { callId, matchId, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } }, () => {}).sdp.type, 'offer');
  assert.equal(parseCallEvent('call:answer', { callId, matchId, epoch, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } }, () => {}).sdp.type, 'answer');
  assert.equal(parseCallEvent('call:ice', { callId, matchId, epoch, candidate: SAMPLE_ICE }, () => {}).candidate.sdpMid, '0');

  // Missing ack rejected
  assert.throws(() => parseCallEvent('call:invite', { callId, matchId, epoch, mediaType: 'audio' }), { code: 'INVALID_PAYLOAD' });

  // Spoofed identity/room fields, prototype pollution, bad UUID case/version rejected
  for (const bad of [
    null,
    [],
    { callId, matchId, epoch, mediaType: 'screen' },
    { callId, matchId, epoch, mediaType: 'audio', userId: fid(9) },
    { callId, matchId, epoch, mediaType: 'audio', room: 'match:other' },
    { callId: callId.toUpperCase(), matchId, epoch, mediaType: 'audio' },
    { callId: '00000000-0000-1000-8000-000000000001', matchId, epoch, mediaType: 'audio' },
    JSON.parse(JSON.stringify({ callId, matchId, epoch, mediaType: 'audio' }).slice(0, -1) + ',"__proto__":{"x":1}}')
  ]) {
    assert.throws(() => parseCallEvent('call:invite', bad, () => {}), { code: 'INVALID_PAYLOAD' });
  }

  // Malformed or oversized SDP rejected cleanly
  for (const badSdp of [
    { type: 'answer', sdp: SAMPLE_OFFER },
    { type: 'offer', sdp: '' },
    { type: 'offer', sdp: 'not-an-sdp-payload' },
    { type: 'offer', sdp: SAMPLE_OFFER + '\u0000bad' },
    { type: 'offer', sdp: `${SAMPLE_OFFER}${'a'.repeat(MAX_SDP_LENGTH)}` },
    { type: 'offer', sdp: SAMPLE_OFFER, extra: true }
  ]) {
    assert.throws(() => parseCallEvent('call:offer', { callId, matchId, epoch, sdp: badSdp }, () => {}), { code: 'INVALID_PAYLOAD' });
  }

  // Malformed or oversized ICE candidates rejected cleanly
  for (const badCand of [
    { candidate: '', sdpMid: '0', sdpMLineIndex: 0 },
    { candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host', sdpMid: null, sdpMLineIndex: null },
    { candidate: 'c'.repeat(MAX_ICE_CANDIDATE_LENGTH + 1), sdpMid: '0', sdpMLineIndex: 0 },
    { candidate: 'bad\u0000cand', sdpMid: '0', sdpMLineIndex: 0 },
    { candidate: SAMPLE_ICE.candidate, sdpMid: '0', sdpMLineIndex: -1 }
  ]) {
    assert.throws(() => parseCallEvent('call:ice', { callId, matchId, epoch, candidate: badCand }, () => {}), { code: 'INVALID_PAYLOAD' });
  }

  const safeAck = callAcknowledgement(callId, 'INTERNAL_SQL_ERROR');
  assert.equal(safeAck.ok, false);
  assert.equal(safeAck.code, 'SERVICE_UNAVAILABLE');
  assert.deepEqual(Object.keys(safeAck), ['callId', 'ok', 'code', 'message', 'retryAfterMs']);
});

test('gateway rejects call signaling before matching, from expired/revoked sessions, duplicate invites, wrong roles, and stale callIds', async t => {
  const h = await gatewayFixture(t);
  const a = await h.connection(1);
  const b = await h.connection(2);

  const sendCall = (conn, event, body) => conn.socket.request(event, { epoch: h.engine.state.epoch, ...body });
  const initialCallId = randomUUID();

  // Unmatched IDLE peer cannot signal
  assert.equal((await sendCall(a, 'call:invite', { callId: initialCallId, matchId: fid(999), mediaType: 'audio' })).code, 'STALE_MATCH');

  // Match A and B
  await h.send(a, 'match:join');
  await h.send(b, 'match:join');
  await h.drive(5);
  const matchId = h.engine.state.snapshot(a.socket.id).match.matchId;

  // Spoofed origin fails closed
  a.socket.handshake.headers.origin = 'https://evil.example';
  assert.equal((await sendCall(a, 'call:invite', { callId: initialCallId, matchId, mediaType: 'video' })).code, 'ORIGIN_NOT_ALLOWED');
  a.socket.handshake.headers.origin = 'http://localhost:5173';

  // Valid invitation by A reaches B without persisting/exposing identities
  const inviteAck = await sendCall(a, 'call:invite', { callId: initialCallId, matchId, mediaType: 'video' });
  assert.equal(inviteAck.ok, true);
  assert.equal(inviteAck.code, 'CALL_INVITED');
  assert.deepEqual(
    b.socket.outbound.filter(p => p.event === 'call:incoming').map(p => p.payload),
    [{ callId: initialCallId, matchId, mediaType: 'video' }]
  );

  // Duplicate / conflicting invitation on active call is rejected cleanly
  assert.equal((await sendCall(a, 'call:invite', { callId: randomUUID(), matchId, mediaType: 'audio' })).code, 'INVALID_STATE');
  assert.equal((await sendCall(b, 'call:invite', { callId: randomUUID(), matchId, mediaType: 'audio' })).code, 'INVALID_STATE');

  // Caller cannot accept own invitation, and ICE cannot be sent before negotiation begins
  assert.equal((await sendCall(a, 'call:accept', { callId: initialCallId, matchId, mediaType: 'video' })).code, 'INVALID_STATE');
  assert.equal((await sendCall(a, 'call:offer', { callId: initialCallId, matchId, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'INVALID_STATE');
  assert.equal((await sendCall(a, 'call:ice', { callId: initialCallId, matchId, candidate: SAMPLE_ICE })).code, 'INVALID_STATE');

  // Callee B accepts -> caller A sends offer -> callee B cannot answer before offer, then sends answer -> ICE exchanges cleanly
  assert.equal((await sendCall(b, 'call:accept', { callId: initialCallId, matchId, mediaType: 'video' })).code, 'CALL_ACCEPTED');
  assert.equal((await sendCall(b, 'call:answer', { callId: initialCallId, matchId, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } })).code, 'INVALID_STATE');
  assert.equal((await sendCall(a, 'call:offer', { callId: initialCallId, matchId, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal((await sendCall(b, 'call:answer', { callId: initialCallId, matchId, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal((await sendCall(a, 'call:ice', { callId: initialCallId, matchId, candidate: SAMPLE_ICE })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal((await sendCall(b, 'call:ice', { callId: initialCallId, matchId, candidate: SAMPLE_ICE })).code, 'CALL_SIGNAL_RELAYED');

  // Verify gateway holds zero SDP or ICE strings in call gauges or ledger
  const serializedCalls = JSON.stringify(h.gateway.calls.gauges());
  assert.equal(serializedCalls.includes('ice-ufrag'), false);
  assert.equal(serializedCalls.includes('192.0.2.1'), false);

  // End call cleanly -> subsequent signals using retired callId fail closed cleanly
  assert.equal((await sendCall(a, 'call:end', { callId: initialCallId, matchId, reason: 'hangup' })).code, 'CALL_ENDED');
  assert.equal(h.gateway.calls.gauges().active, 0);
  assert.equal((await sendCall(a, 'call:ice', { callId: initialCallId, matchId, candidate: SAMPLE_ICE })).code, 'STALE_CALL');
  assert.equal((await sendCall(b, 'call:invite', { callId: initialCallId, matchId, mediaType: 'audio' })).code, 'STALE_CALL');

  // Ring timeout expires abandoned invitation cleanly via maintenance sweep
  const timeoutCallId = randomUUID();
  assert.equal((await sendCall(b, 'call:invite', { callId: timeoutCallId, matchId, mediaType: 'audio' })).code, 'CALL_INVITED');
  assert.equal(h.gateway.calls.gauges().active, 1);
  h.clock.advance(45000);
  h.gateway.calls.sweep();
  assert.equal(h.gateway.calls.gauges().active, 0);
  assert.ok(a.socket.outbound.some(p => p.event === 'call:ended' && p.payload.callId === timeoutCallId && p.payload.reason === 'timeout'));
});

test('gateway enforces call rate limits cleanly and cleans up on revoke/disconnect', async t => {
  const h = await gatewayFixture(t);
  const a = await h.connection(1);
  const b = await h.connection(2);
  await h.send(a, 'match:join');
  await h.send(b, 'match:join');
  await h.drive(5);
  const matchId = h.engine.state.snapshot(a.socket.id).match.matchId;

  const sendCall = (conn, event, body) => conn.socket.request(event, { epoch: h.engine.state.epoch, ...body });

  // First establish a call, then exceed call:invite quota across end/re-invite cycles (limit: 4 / 10s)
  for (let i = 0; i < 4; i++) {
    const cid = randomUUID();
    assert.equal((await sendCall(a, 'call:invite', { callId: cid, matchId, mediaType: 'audio' })).code, 'CALL_INVITED');
    assert.equal((await sendCall(b, 'call:reject', { callId: cid, matchId, reason: 'declined' })).code, 'CALL_REJECTED');
  }
  const limitedInvite = await sendCall(a, 'call:invite', { callId: randomUUID(), matchId, mediaType: 'audio' });
  assert.equal(limitedInvite.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(limitedInvite.retryAfterMs, 10000);

  h.clock.advance(10000);
  const activeCallId = randomUUID();
  assert.equal((await sendCall(a, 'call:invite', { callId: activeCallId, matchId, mediaType: 'audio' })).code, 'CALL_INVITED');
  assert.equal((await sendCall(b, 'call:accept', { callId: activeCallId, matchId, mediaType: 'audio' })).code, 'CALL_ACCEPTED');

  // Revoking caller session mid-call denies further signals and drops active call cleanly
  h.authorization.set(a.actor.sessionId, 'SESSION_REVOKED');
  const revokedOffer = await sendCall(a, 'call:offer', { callId: activeCallId, matchId, sdp: { type: 'offer', sdp: SAMPLE_OFFER } });
  assert.equal(revokedOffer.code, 'SESSION_REVOKED');
  await turn();
  assert.equal(h.gateway.calls.gauges().active, 0);
});

test('loopback: matched pair establishes signaling with full room/tab isolation, large SDP support, zero leakage, and match-end cleanup', async t => {
  const h = createIntegratedHarness(t, { autoStartEngine: false });
  await h.runtime.start();

  h.db.addSession(1021, 1);
  const aOwner = await h.connect({ user: 1, session: 1001 });
  const aSecondary = await h.connect({ user: 1, session: 1021 });
  const bOwner = await h.connect({ user: 2, session: 1002 });
  const stranger = await h.connect({ user: 5, session: 1005 });

  assert.equal((await h.emitAck(aOwner, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(bOwner, 'match:join')).code, 'JOINED');
  await h.drive(10);

  const epoch = h.runtime.epoch;
  const matchId = aOwner.packets.find(p => p.event === 'match:found')?.payload?.matchId;
  assert.ok(matchId);

  const callId = randomUUID();
  // Realistic multi-kilobyte SDP (> 4KB) passes Socket.IO maxHttpBufferSize cleanly without persistence
  const largeSdp = `${SAMPLE_OFFER}${'a=fmtp:111 minptime=10;useinbandfec=1\r\n'.repeat(120)}`;
  assert.ok(largeSdp.length > 4000 && largeSdp.length <= MAX_SDP_LENGTH);

  // Secondary tab & stranger cannot inject call events
  assert.equal((await aSecondary.client.timeout(2000).emitWithAck('call:invite', { callId, matchId, epoch, mediaType: 'video' })).code, 'OWNERSHIP_CONFLICT');
  assert.equal((await stranger.client.timeout(2000).emitWithAck('call:invite', { callId, matchId, epoch, mediaType: 'video' })).code, 'STALE_MATCH');

  // Full signaling round-trip over real Socket.IO loopback
  const invAck = await aOwner.client.timeout(2000).emitWithAck('call:invite', { callId, matchId, epoch, mediaType: 'video' });
  assert.equal(invAck.code, 'CALL_INVITED');
  await turn();
  assert.ok(bOwner.packets.some(p => p.event === 'call:incoming' && p.payload.callId === callId));

  assert.equal((await bOwner.client.timeout(2000).emitWithAck('call:accept', { callId, matchId, epoch, mediaType: 'video' })).code, 'CALL_ACCEPTED');
  assert.equal((await aOwner.client.timeout(2000).emitWithAck('call:offer', { callId, matchId, epoch, sdp: { type: 'offer', sdp: largeSdp } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal((await bOwner.client.timeout(2000).emitWithAck('call:answer', { callId, matchId, epoch, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal((await aOwner.client.timeout(2000).emitWithAck('call:ice', { callId, matchId, epoch, candidate: SAMPLE_ICE })).code, 'CALL_SIGNAL_RELAYED');
  await turn();

  assert.equal(bOwner.packets.find(p => p.event === 'call:offer')?.payload?.sdp?.sdp, largeSdp);
  assert.equal(aOwner.packets.find(p => p.event === 'call:answer')?.payload?.sdp?.sdp, SAMPLE_ANSWER);
  assert.equal(bOwner.packets.find(p => p.event === 'call:ice')?.payload?.candidate?.candidate, SAMPLE_ICE.candidate);

  // Secondary tab & stranger receive ZERO call packets
  assert.equal(aSecondary.packets.some(p => p.event.startsWith('call:')), false);
  assert.equal(stranger.packets.some(p => p.event.startsWith('call:')), false);

  // Zero private IDs, emails, room keys, or socket IDs in any call packet
  const roomName = [...h.runtime.io.of('/').adapter.rooms.keys()].find(k => k.startsWith(`match:${epoch}:`));
  const secrets = [fid(1), fid(2), fid(1001), fid(1002), aOwner.client.id, bOwner.client.id, roomName, 'synthetic-1@college.test', 'synthetic-2@college.test'];
  for (const conn of [aOwner, bOwner]) {
    const callText = JSON.stringify(conn.packets.filter(p => p.event.startsWith('call:')));
    for (const secret of secrets) assert.equal(callText.includes(secret), false);
  }

  // Tampering adapter room fails closed inside RoomManager.verifyActiveMatch without relaying
  h.runtime.io.of('/').adapter.addAll(stranger.client.id, new Set([roomName]));
  assert.equal((await aOwner.client.timeout(2000).emitWithAck('call:ice', { callId, matchId, epoch, candidate: SAMPLE_ICE })).code, 'STALE_MATCH');
  h.runtime.io.of('/').adapter.del(stranger.client.id, roomName);

  // Ending match clears active call record automatically with zero residue
  assert.equal((await h.emitAck(bOwner, 'match:leave', { searchId: null, matchId })).code, 'LEFT');
  await h.drive(6);
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertZeroResidue(h.runtime, h.db);
});

test('loopback: ungraceful socket disconnect mid-call clears active call and notifies/ends match cleanly', async t => {
  const h = createIntegratedHarness(t, { autoStartEngine: false });
  await h.runtime.start();

  const a = await h.connect({ user: 1, session: 1001 });
  const b = await h.connect({ user: 2, session: 1002 });
  assert.ok(a.ok && b.ok);
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);

  const epoch = h.runtime.epoch;
  const matchId = a.packets.find(p => p.event === 'match:found')?.payload?.matchId;
  const callId = randomUUID();
  assert.equal((await a.client.timeout(2000).emitWithAck('call:invite', { callId, matchId, epoch, mediaType: 'audio' })).code, 'CALL_INVITED');
  assert.equal(h.runtime.gateway.calls.gauges().active, 1);

  a.client.disconnect();
  await h.drive(8);
  assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertZeroResidue(h.runtime, h.db);
});


test('audit: simultaneous async call invitations serialize deterministically and cross-call ICE fails closed', async t => {
  const h = await gatewayFixture(t);
  const a = await h.connection(1);
  const b = await h.connection(2);
  await h.send(a, 'match:join');
  await h.send(b, 'match:join');
  await h.drive(5);
  const matchId = h.engine.state.snapshot(a.socket.id).match.matchId;

  const sendCall = (conn, event, body) => conn.socket.request(event, { epoch: h.engine.state.epoch, ...body });

  // Inject an async authorization delay so A and B submit competing call:invite frames concurrently
  let releaseHook;
  const barrier = new Promise(resolve => { releaseHook = resolve; });
  h.hooks.set('gateway:authorization', async () => { await barrier; });

  const callIdA = randomUUID();
  const callIdB = randomUUID();
  const pA = sendCall(a, 'call:invite', { callId: callIdA, matchId, mediaType: 'audio' });
  const pB = sendCall(b, 'call:invite', { callId: callIdB, matchId, mediaType: 'video' });
  await turn();
  releaseHook();
  h.hooks.delete('gateway:authorization');

  const [ackA, ackB] = await Promise.all([pA, pB]);
  assert.equal(ackA.code, 'CALL_INVITED');
  assert.equal(ackB.code, 'INVALID_STATE');
  assert.equal(h.gateway.calls.gauges().active, 1);

  // Move Call A through accept + offer, then end Call A cleanly
  assert.equal((await sendCall(b, 'call:accept', { callId: callIdA, matchId, mediaType: 'audio' })).code, 'CALL_ACCEPTED');
  assert.equal((await sendCall(a, 'call:offer', { callId: callIdA, matchId, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'CALL_SIGNAL_RELAYED');
  assert.equal((await sendCall(a, 'call:end', { callId: callIdA, matchId, reason: 'hangup' })).code, 'CALL_ENDED');

  // Re-inviting with retired callIdA fails closed; start Call 2 with fresh callId
  assert.equal((await sendCall(a, 'call:invite', { callId: callIdA, matchId, mediaType: 'audio' })).code, 'STALE_CALL');
  const callId2 = randomUUID();
  assert.equal((await sendCall(a, 'call:invite', { callId: callId2, matchId, mediaType: 'audio' })).code, 'CALL_INVITED');
  assert.equal((await sendCall(b, 'call:accept', { callId: callId2, matchId, mediaType: 'audio' })).code, 'CALL_ACCEPTED');

  // Attempting to inject Call 1's ICE candidate into active Call 2 is rejected without reaching B
  const iceBefore = b.socket.outbound.filter(p => p.event === 'call:ice').length;
  assert.equal((await sendCall(a, 'call:ice', { callId: callIdA, matchId, candidate: SAMPLE_ICE })).code, 'STALE_CALL');
  assert.equal(b.socket.outbound.filter(p => p.event === 'call:ice').length, iceBefore);

  // Disconnect mid offer/answer exchange clears active call and rejects subsequent call:answer
  assert.equal((await sendCall(a, 'call:offer', { callId: callId2, matchId, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'CALL_SIGNAL_RELAYED');
  a.socket.disconnect();
  assert.equal(h.gateway.calls.gauges().active, 0);
  await h.drive(5);
  assert.equal((await sendCall(b, 'call:answer', { callId: callId2, matchId, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } })).code, 'STALE_MATCH');

  // Pre-stringify guard rejects malformed nested SDP structures synchronously without JSON bloat
  assert.throws(() => parseCallEvent('call:offer', {
    callId: callId2,
    matchId,
    epoch: h.engine.state.epoch,
    sdp: { type: 'offer', sdp: { nested: 'x'.repeat(30000) } }
  }, () => {}), { code: 'INVALID_PAYLOAD' });
});

test('Step 1.31 loopback: rapid consecutive calls + chat burst succeed while malformed/ICE floods disconnect safely', async t => {
  const h = createIntegratedHarness(t, { autoStartEngine: false, dbOptions: { users: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] } });
  await h.runtime.start();

  h.db.addSession(1021, 1);
  const a = await h.connect({ user: 1, session: 1001 });
  const aSecondary = await h.connect({ user: 1, session: 1021 });
  const b = await h.connect({ user: 2, session: 1002 });
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);

  const epoch = h.runtime.epoch;
  const matchId = a.packets.find(p => p.event === 'match:found')?.payload?.matchId;
  assert.ok(matchId);

  // Send 6 chat messages + run 3 consecutive calls each sending 10 ICE candidates inside 10s
  for (let m = 0; m < 6; m++) {
    assert.equal((await h.emitAck(a, 'chat:send', { matchId, text: `msg-${m}` })).code, 'MESSAGE_SENT');
  }

  for (let c = 0; c < 3; c++) {
    const cid = randomUUID();
    assert.equal((await a.client.timeout(2000).emitWithAck('call:invite', { callId: cid, matchId, epoch, mediaType: 'video' })).code, 'CALL_INVITED');
    assert.equal((await b.client.timeout(2000).emitWithAck('call:accept', { callId: cid, matchId, epoch, mediaType: 'video' })).code, 'CALL_ACCEPTED');
    assert.equal((await a.client.timeout(2000).emitWithAck('call:offer', { callId: cid, matchId, epoch, sdp: { type: 'offer', sdp: SAMPLE_OFFER } })).code, 'CALL_SIGNAL_RELAYED');
    assert.equal((await b.client.timeout(2000).emitWithAck('call:answer', { callId: cid, matchId, epoch, sdp: { type: 'answer', sdp: SAMPLE_ANSWER } })).code, 'CALL_SIGNAL_RELAYED');
    for (let k = 0; k < 10; k++) {
      assert.equal((await a.client.timeout(2000).emitWithAck('call:ice', { callId: cid, matchId, epoch, candidate: SAMPLE_ICE })).code, 'CALL_SIGNAL_RELAYED');
      assert.equal((await b.client.timeout(2000).emitWithAck('call:ice', { callId: cid, matchId, epoch, candidate: SAMPLE_ICE })).code, 'CALL_SIGNAL_RELAYED');
    }
    assert.equal((await a.client.timeout(2000).emitWithAck('call:end', { callId: cid, matchId, epoch, reason: 'hangup' })).code, 'CALL_ENDED');
    assert.equal(h.runtime.gateway.calls.gauges().active, 0);
  }
  assert.equal(a.client.connected, true);
  assert.equal(b.client.connected, true);

  // Adversarial malformed call:ice string flood falls into strict 20/10s control bucket and closes at violation 3 (#23)
  const attacker = await h.connect({ user: 5, session: 1005 });
  assert.ok(attacker.ok);
  let rateLimitedCount = 0;
  for (let i = 0; i < 25; i++) {
    if (!attacker.client.connected) break;
    try {
      const ack = await attacker.client.timeout(1000).emitWithAck('call:ice', 'not-an-object');
      if (ack?.code === 'RATE_LIMIT_EXCEEDED') rateLimitedCount++;
    } catch { break; }
  }
  await h.drive(5);
  assert.ok(rateLimitedCount >= 1);
  assert.equal(attacker.client.connected, false);

  // Adversarial unmatched user sending syntactically valid call:ice cannot enter 32/10s ICE bucket; hits 20/10s control cap (#23 disconnect)
  h.db.addSession(1006, 6);
  const idleIceFlooder = await h.connect({ user: 6, session: 1006 });
  assert.ok(idleIceFlooder.ok);
  let idleAcks = 0;
  let idleRateLimited = 0;
  for (let i = 0; i < 25; i++) {
    if (!idleIceFlooder.client.connected) break;
    try {
      const ack = await idleIceFlooder.client.timeout(1000).emitWithAck('call:ice', {
        callId: randomUUID(),
        matchId,
        epoch,
        candidate: SAMPLE_ICE
      });
      idleAcks++;
      if (ack?.code === 'RATE_LIMIT_EXCEEDED') idleRateLimited++;
    } catch { break; }
  }
  await h.drive(5);
  assert.ok(idleAcks <= 23 && idleRateLimited >= 1);
  assert.equal(idleIceFlooder.client.connected, false);

  // Adversarial matched owner sending malformed ICE objects ({}, extra keys, oversized, missing ack) cannot enter privileged ICE bucket (hits 20/10s control limit)
  h.db.addSession(1007, 7);
  h.db.addSession(1008, 8);
  const mA = await h.connect({ user: 7, session: 1007 });
  const mB = await h.connect({ user: 8, session: 1008 });
  assert.equal((await h.emitAck(mA, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(mB, 'match:join')).code, 'JOINED');
  h.advance(1000);
  await h.drive(10);
  const mId2 = mA.packets.find(p => p.event === 'match:found')?.payload?.matchId;
  assert.ok(mId2);

  let malformedAcks = 0;
  let malformedRateLimited = 0;
  for (let i = 0; i < 25; i++) {
    if (!mA.client.connected) break;
    try {
      const badObj = i % 3 === 0
        ? {}
        : i % 3 === 1
          ? { callId: randomUUID(), matchId: mId2, epoch, candidate: SAMPLE_ICE, extra: 1 }
          : { callId: randomUUID(), matchId: mId2, epoch, candidate: { candidate: 'c'.repeat(1500), sdpMid: '0', sdpMLineIndex: 0 } };
      const ack = await mA.client.timeout(1000).emitWithAck('call:ice', badObj);
      malformedAcks++;
      if (ack?.code === 'RATE_LIMIT_EXCEEDED') malformedRateLimited++;
    } catch { break; }
  }
  await h.drive(8);
  assert.ok(malformedAcks <= 23 && malformedRateLimited >= 1);
  assert.equal(mA.client.connected, false);

  // Matched owner flooding valid-shaped call:ice > 32/10s also escalates & disconnects safely at #35 with zero residue
  h.db.addSession(1009, 9);
  h.db.addSession(1010, 10);
  const mC = await h.connect({ user: 9, session: 1009 });
  const mD = await h.connect({ user: 10, session: 1010 });
  assert.equal((await h.emitAck(mC, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(mD, 'match:join')).code, 'JOINED');
  h.advance(1000);
  await h.drive(10);
  const mId3 = mC.packets.find(p => p.event === 'match:found')?.payload?.matchId;
  let validFloodLimited = 0;
  for (let i = 0; i < 36; i++) {
    if (!mC.client.connected) break;
    try {
      const ack = await mC.client.timeout(1000).emitWithAck('call:ice', {
        callId: randomUUID(),
        matchId: mId3,
        epoch,
        candidate: SAMPLE_ICE
      });
      if (ack?.code === 'RATE_LIMIT_EXCEEDED') validFloodLimited++;
    } catch { break; }
  }
  await h.drive(8);
  assert.ok(validFloodLimited >= 1);
  assert.equal(mC.client.connected, false);

  assert.equal((await h.emitAck(a, 'match:leave', { searchId: null, matchId })).code, 'LEFT');
  await h.drive(6);

  // Secondary tab on same account cannot enter privileged ICE bucket and closes on its own 20/10s control cap
  let secAcks = 0;
  let secLimited = 0;
  for (let i = 0; i < 25; i++) {
    if (!aSecondary.client.connected) break;
    try {
      const ack = await aSecondary.client.timeout(1000).emitWithAck('call:ice', {
        callId: randomUUID(),
        matchId,
        epoch,
        candidate: SAMPLE_ICE
      });
      secAcks++;
      if (ack?.code === 'RATE_LIMIT_EXCEEDED') secLimited++;
    } catch { break; }
  }
  await h.drive(5);
  assert.ok(secAcks <= 23 && secLimited >= 1);
  assert.equal(aSecondary.client.connected, false);
  assert.equal(a.client.connected, true);

  await h.runtime.shutdown({ timeoutMs: 2000 });
  assert.equal(h.runtime.gateway.rates.gauges().connections, 0);
  assertZeroResidue(h.runtime, h.db);
});
