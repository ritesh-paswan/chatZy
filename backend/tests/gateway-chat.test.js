import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool as unusedPool } from '../src/db.js';
import { MAX_CHAT_TEXT_LENGTH } from '../src/matchmaking/gateway-contract.js';
import { gatewayFixture } from './helpers/gateway-fixture.js';
import { turn } from './helpers/engine-fixture.js';
import { fid } from './helpers/foundation-store.js';
import { createIntegratedHarness, assertZeroResidue } from './helpers/integrated-runtime.js';

after(() => unusedPool.end());

test('chat:send rejects unmatched IDLE/QUEUED accounts before touching partners', async t => {
  const h = await gatewayFixture(t);
  const a = await h.connection(1);
  assert.equal((await h.send(a, 'chat:send', { matchId: fid(999), text: 'hello' })).code, 'STALE_MATCH');

  await h.send(a, 'match:join');
  assert.equal((await h.send(a, 'chat:send', { matchId: fid(999), text: 'hello' })).code, 'STALE_MATCH');
  assert.equal(a.socket.outbound.some(p => p.event === 'chat:message'), false);
});

test('chat:send rate limit allows 12/10s cleanly without disconnecting socket and resets at 10s', async t => {
  const h = await gatewayFixture(t);
  const a = await h.connection(1);
  const b = await h.connection(2);
  await h.send(a, 'match:join');
  await h.send(b, 'match:join');
  await h.drive(5);

  const matchId = h.engine.state.snapshot(a.socket.id).match.matchId;
  for (let i = 0; i < 12; i++) {
    const ack = await h.send(a, 'chat:send', { matchId, text: `msg-${i}` });
    assert.equal(ack.code, 'MESSAGE_SENT');
  }
  const limited = await h.send(a, 'chat:send', { matchId, text: 'msg-12' });
  assert.equal(limited.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(limited.retryAfterMs, 10000);
  assert.equal(a.socket.connected, true);

  h.clock.advance(10000);
  const recovered = await h.send(a, 'chat:send', { matchId, text: 'after-cooldown' });
  assert.equal(recovered.code, 'MESSAGE_SENT');
  assert.equal(b.socket.outbound.filter(p => p.event === 'chat:message').length, 13);
});

test('chat:send supports idempotent ledger replay without duplicate partner broadcast and rejects reused requestId', async t => {
  const h = await gatewayFixture(t);
  const a = await h.connection(1);
  const b = await h.connection(2);
  await h.send(a, 'match:join');
  await h.send(b, 'match:join');
  await h.drive(5);

  const matchId = h.engine.state.snapshot(a.socket.id).match.matchId;
  const req = h.payload(a, { matchId, text: 'First hello' });
  const first = await a.socket.request('chat:send', req);
  assert.equal(first.code, 'MESSAGE_SENT');
  const replay = await a.socket.request('chat:send', req);
  assert.deepEqual(replay, first);
  assert.equal(b.socket.outbound.filter(p => p.event === 'chat:message').length, 1);

  const mutated = await a.socket.request('chat:send', { ...req, text: 'Altered text' });
  assert.equal(mutated.code, 'REQUEST_ID_REUSED');
  assert.equal(b.socket.outbound.filter(p => p.event === 'chat:message').length, 1);
});

test('loopback: matched pair exchanges ephemeral text messages with full room isolation and zero identity leakage', async t => {
  const h = createIntegratedHarness(t, { autoStartEngine: false });
  await h.runtime.start();

  h.db.addSession(1021, 1);
  const aOwner = await h.connect({ user: 1, session: 1001 });
  const aSecondary = await h.connect({ user: 1, session: 1021 });
  const bOwner = await h.connect({ user: 2, session: 1002 });
  const stranger = await h.connect({ user: 5, session: 1005 });
  assert.ok(aOwner.ok && aSecondary.ok && bOwner.ok && stranger.ok);

  assert.equal((await h.emitAck(aOwner, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(bOwner, 'match:join')).code, 'JOINED');
  await h.drive(10);

  const matchId = aOwner.packets.find(p => p.event === 'match:found')?.payload?.matchId;
  assert.ok(matchId);

  const emojiMax = '🔥'.repeat(MAX_CHAT_TEXT_LENGTH / 2);
  const ackA = await h.emitAck(aOwner, 'chat:send', { matchId, text: '  Hello\r\nworld!  ' });
  assert.equal(ackA.code, 'MESSAGE_SENT');
  assert.equal(ackA.ok, true);

  const ackB = await h.emitAck(bOwner, 'chat:send', { matchId, text: emojiMax });
  assert.equal(ackB.code, 'MESSAGE_SENT');
  await turn();

  const msgsA = aOwner.packets.filter(p => p.event === 'chat:message').map(p => p.payload);
  const msgsB = bOwner.packets.filter(p => p.event === 'chat:message').map(p => p.payload);
  assert.equal(msgsA.length, 2);
  assert.equal(msgsB.length, 2);

  assert.equal(msgsA[0].sender, 'self');
  assert.equal(msgsA[0].text, 'Hello\nworld!');
  assert.equal(msgsA[1].sender, 'partner');
  assert.equal(msgsA[1].text, emojiMax);

  assert.equal(msgsB[0].sender, 'partner');
  assert.equal(msgsB[0].text, 'Hello\nworld!');
  assert.equal(msgsB[1].sender, 'self');
  assert.equal(msgsB[1].text, emojiMax);
  assert.equal(msgsA[0].messageId, msgsB[0].messageId);
  assert.equal(msgsA[1].messageId, msgsB[1].messageId);

  // Secondary tab & stranger get zero messages and cannot send into active room.
  assert.equal(aSecondary.packets.some(p => p.event === 'chat:message'), false);
  assert.equal(stranger.packets.some(p => p.event === 'chat:message'), false);
  assert.equal((await h.emitAck(aSecondary, 'chat:send', { matchId, text: 'tab sneak' })).code, 'OWNERSHIP_CONFLICT');
  assert.equal((await h.emitAck(stranger, 'chat:send', { matchId, text: 'stranger sneak' })).code, 'STALE_MATCH');

  // Validation rejects empty, oversized, control-char, prototype-polluted, missing-ack, or identity-bearing packets.
  assert.equal((await h.emitAck(aOwner, 'chat:send', { matchId, text: '   \n  ' })).code, 'INVALID_PAYLOAD');
  assert.equal((await h.emitAck(aOwner, 'chat:send', { matchId, text: 'a'.repeat(MAX_CHAT_TEXT_LENGTH + 1) })).code, 'INVALID_PAYLOAD');
  assert.equal((await h.emitAck(aOwner, 'chat:send', { matchId, text: 'bad\u0000null' })).code, 'INVALID_PAYLOAD');
  assert.equal((await h.emitAck(aOwner, 'chat:send', { matchId, text: 'bad\u001bescape' })).code, 'INVALID_PAYLOAD');
  assert.equal((await h.emitAck(aOwner, 'chat:send', { matchId, text: 'hi', userId: fid(2) })).code, 'INVALID_PAYLOAD');
  const protoReq = JSON.parse(JSON.stringify(h.reqPayload(aOwner, 'chat:send', { matchId, text: 'hi' })).slice(0, -1) + ',"__proto__":{"x":1}}');
  assert.equal((await aOwner.client.timeout(2000).emitWithAck('chat:send', protoReq)).code, 'INVALID_PAYLOAD');
  aOwner.client.emit('chat:send', h.reqPayload(aOwner, 'chat:send', { matchId, text: 'no-ack' }));
  aOwner.client.emit('chat:message', { text: 'forged-client-event' });
  await turn();
  assert.equal(bOwner.packets.filter(p => p.event === 'chat:message').length, 2);

  // Privacy invariant: no private IDs, roomKeys, emails, socket IDs, or requestIds in relayed chat packets.
  const roomName = [...h.runtime.io.of('/').adapter.rooms.keys()].find(k => k.startsWith(`match:${h.runtime.epoch}:`));
  assert.ok(roomName);
  const secrets = [
    fid(1), fid(2), fid(1001), fid(1002), fid(1021), fid(5), fid(1005),
    aOwner.client.id, bOwner.client.id, aSecondary.client.id, stranger.client.id,
    roomName, roomName.split(':').at(-1), 'synthetic-1@college.test', 'synthetic-2@college.test'
  ];
  for (const conn of [aOwner, bOwner, aSecondary, stranger]) {
    const serialized = JSON.stringify(conn.packets.filter(p => p.event === 'chat:message'));
    for (const secret of secrets) {
      assert.equal(serialized.includes(secret), false, `Leaked secret ${secret} in chat:message`);
    }
  }

  // Tampering adapter room fails closed inside RoomManager.verifyActiveMatch without relaying to foreign socket.
  h.runtime.io.of('/').adapter.addAll(stranger.client.id, new Set([roomName]));
  assert.equal((await h.emitAck(aOwner, 'chat:send', { matchId, text: 'should-block' })).code, 'STALE_MATCH');
  assert.equal(stranger.packets.some(p => p.event === 'chat:message'), false);
  assert.equal(bOwner.packets.filter(p => p.event === 'chat:message').length, 2);
  h.runtime.io.of('/').adapter.del(stranger.client.id, roomName);

  // Ending match disables chat cleanly and yields zero residue after shutdown.
  assert.equal((await h.emitAck(aOwner, 'match:leave', { searchId: null, matchId })).code, 'LEFT');
  await h.drive(6);
  assert.equal((await h.emitAck(bOwner, 'chat:send', { matchId, text: 'too late' })).code, 'STALE_MATCH');

  await h.runtime.shutdown({ timeoutMs: 2000 });
  assertZeroResidue(h.runtime, h.db);
});

test('loopback: session revocation mid-match immediately denies chat:send and disconnects user', async t => {
  const h = createIntegratedHarness(t, { autoStartEngine: false });
  await h.runtime.start();

  const a = await h.connect({ user: 1, session: 1001 });
  const b = await h.connect({ user: 2, session: 1002 });
  assert.ok(a.ok && b.ok);
  assert.equal((await h.emitAck(a, 'match:join')).code, 'JOINED');
  assert.equal((await h.emitAck(b, 'match:join')).code, 'JOINED');
  await h.drive(10);

  const matchId = a.packets.find(p => p.event === 'match:found')?.payload?.matchId;
  assert.ok(matchId);

  await h.runtime.sessions.revokeSession(a.token);
  await h.drive(6);
  assert.equal(a.client.connected, false);
  assert.equal((await h.emitAck(b, 'chat:send', { matchId, text: 'partner gone' })).code, 'STALE_MATCH');
});
