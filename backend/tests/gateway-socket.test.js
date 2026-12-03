import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool as unusedPool } from '../src/db.js';
import { gatewayLoopback } from './helpers/gateway-loopback.js';
import { CLIENT_EVENTS } from '../src/matchmaking/gateway-contract.js';
import { fid } from './helpers/foundation-store.js';
import { otpHash } from '../src/auth-utils.js';
import { config } from '../src/config.js';
after(() => unusedPool.end());

for (const transport of ['polling', 'websocket']) {
  test(transport + ': signed cookie initializes gateway with unchanged legacy event', async t => {
    const h = await gatewayLoopback(t), c = await h.connect({ transport }); assert.equal(c.ok, true);
    const legacy = c.packets.find(x => x.event === 'authenticated'); assert.deepEqual(legacy.payload, { userId: fid(1) }); assert.equal(c.payload.snapshot.state, 'IDLE');
    const ack = await c.client.timeout(2000).emitWithAck('match:join', h.payload(c.client)); assert.equal(ack.code, 'JOINED'); assert.equal(ack.snapshot.ownership, 'self');
  });
  test(transport + ': explicit forbidden Origin rejected before session work', async t => {
    const h = await gatewayLoopback(t), before = h.state.log.length, c = await h.connect({ transport, origin: 'http://forbidden.invalid' });
    assert.equal(c.ok, false); assert.equal(c.error, 'Forbidden origin'); assert.equal(h.state.log.length, before); assert.equal(h.engine.gauges().connections, 0);
  });
  test(transport + ': missing Origin retains legacy auth but no matchmaking presence/control', async t => {
    const h = await gatewayLoopback(t), c = await h.connect({ transport, origin: null }); assert.equal(c.ok, true);
    assert.deepEqual(c.payload, { userId: fid(1) }); assert.equal(h.engine.gauges().connections, 0);
    const ack = await c.client.timeout(2000).emitWithAck('match:join', { requestId: fid(90), epoch: fid(51), knownRevision: 0 }); assert.equal(ack.code, 'ORIGIN_NOT_ALLOWED'); assert.equal(ack.snapshot, null);
  });
  test(transport + ': unauthenticated cookie and legacy missing-record tokens fail generic handshake', async t => {
    const h = await gatewayLoopback(t);
    for (const token of ['', 'malformed', h.signed(99)]) { const c = await h.connect({ transport, token }); assert.equal(c.ok, false); assert.equal(c.error, 'Authentication required'); }
    assert.equal(h.engine.gauges().connections, 0);
  });
}
test('real HTTP logout coalesces writes, preserves independent sockets and rejects revoked replay', async t => {
  const h = await gatewayLoopback(t); h.addSession(19);
  const first = await h.connect(), same = await h.connect(), independent = await h.connect({ session: 19 }); assert.ok(first.ok && same.ok && independent.ok);
  const disconnections = [first, same].map(c => new Promise(resolve => c.client.once('disconnect', resolve)));
  const waiting = h.defer(); h.hooks.set('session:write', () => waiting.promise);
  const one = h.request('/api/auth/logout', { method: 'POST', token: first.token }), two = h.request('/api/auth/logout', { method: 'POST', token: first.token });
  for (let n = 0; n < 20 && !h.fences.gauges().fences; n++) await new Promise(resolve => setImmediate(resolve));
  const denied = await same.client.timeout(2000).emitWithAck('match:status', { requestId: fid(91), epoch: null }); assert.equal(denied.code, 'SERVICE_UNAVAILABLE'); assert.equal(denied.snapshot, null);
  waiting.resolve(); const results = await Promise.all([one, two]); for (const r of results) { assert.equal(r.status, 200); assert.match(r.cookie, /chatzy_session=;/); }
  await Promise.all(disconnections); assert.equal(first.client.connected, false); assert.equal(same.client.connected, false); assert.equal(independent.client.connected, true);
  assert.equal(h.state.log.filter(x => x.sql.startsWith('UPDATE auth_sessions')).length, 1);
  assert.equal((await h.request('/api/auth/me', { token: first.token })).status, 401); assert.equal((await h.connect({ token: first.token })).ok, false);
});
test('real HTTP definite logout failure retains cookie and safely reinitializes without restoring search', async t => {
  const h = await gatewayLoopback(t), c = await h.connect(); assert.equal(c.ok, true);
  assert.equal((await c.client.timeout(2000).emitWithAck('match:join', h.payload(c.client))).code, 'JOINED');
  h.hooks.set('session:write', () => { throw new Error('Synthetic definite failure'); });
  const response = await h.request('/api/auth/logout', { method: 'POST', token: c.token }); assert.equal(response.status, 500); assert.equal(response.cookie, null);
  for (let n = 0; n < 20 && h.gateway.gauges().pending; n++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.client.connected, true); const status = await c.client.timeout(2000).emitWithAck('match:status', { requestId: fid(92), epoch: null });
  assert.equal(status.code, 'STATE'); assert.equal(status.snapshot.state, 'IDLE'); assert.equal(status.snapshot.ownership, 'none'); assert.equal(status.snapshot.search, null);
});
test('fresh session revocation returns a safe acknowledgement before closing the real socket', async t => {
  const h = await gatewayLoopback(t), c = await h.connect({ transport: 'websocket' }); assert.equal(c.ok, true);
  h.data.sessions.get(fid(11)).revoked_at = Date.now();
  const result = await c.client.timeout(2000).emitWithAck('match:status', { requestId: fid(93), epoch: null });
  assert.equal(result.code, 'SESSION_REVOKED'); assert.equal(result.snapshot, null);
});
test('isolated legacy OTP login shares admission, persists its new session and restores it after refresh', async t => {
  const h = await gatewayLoopback(t), user = h.data.users.get(fid(1)), count = h.data.sessions.size;
  h.data.otps.set(user.email, { email: user.email, display_name: user.display_name, otp_hash: otpHash(user.email, '111111', config.otpHmacKey), expires_at: Date.now() + 600000, attempts: 0 });
  const response = await h.request('/api/auth/verify-otp', { method: 'POST', body: { email: user.email, code: '111111' } });
  assert.equal(response.status, 200); assert.equal(h.data.sessions.size, count + 1); assert.equal(h.data.otps.size, 0);
  const cookie = response.cookie.split(';')[0].slice('chatzy_session='.length), token = decodeURIComponent(cookie);
  for (let n = 0; n < 2; n++) assert.equal((await h.request('/api/auth/me', { token })).status, 200);
  assert.equal((await h.connect({ token })).ok, true); assert.equal(h.database.gauges().owned, 0);
  const locks = h.state.log.filter(x => x.sql.includes('FOR UPDATE')); assert.ok(locks[0].sql.includes('verification_otps')); assert.ok(locks[1].sql.includes('FROM users WHERE email'));
});
test('real socket rejects extra arguments and missing acknowledgements before mutation', async t => {
  const h = await gatewayLoopback(t), c = await h.connect({ transport: 'websocket' }), before = h.state.log.length;
  const malformed = await c.client.timeout(2000).emitWithAck('match:join', h.payload(c.client), { userId: fid(2) }); assert.equal(malformed.code, 'INVALID_PAYLOAD'); assert.equal(h.state.log.length, before);
  c.client.emit('match:join', h.payload(c.client));
  assert.equal((await c.client.timeout(2000).emitWithAck('match:status', { requestId: fid(94), epoch: null })).code, 'STATE'); assert.equal(h.engine.gauges().allocated, 0);
});
test('real auth database error acknowledges safe failure then closes and cleans the owner', async t => {
  const h = await gatewayLoopback(t), c = await h.connect({ transport: 'websocket' }); await c.client.timeout(2000).emitWithAck('match:join', h.payload(c.client));
  h.hooks.set('session:read', () => { throw Object.assign(new Error('PRIVATE_DATABASE_DETAIL'), { code: 'ER_PRIVATE' }); });
  const result = await c.client.timeout(2000).emitWithAck('match:status', { requestId: fid(95), epoch: null }); assert.equal(result.code, 'SERVICE_UNAVAILABLE'); assert.equal(result.snapshot, null);
  assert.equal(JSON.stringify(result).includes('PRIVATE_DATABASE_DETAIL'), false); assert.equal(h.engine.gauges().allocated, 0);
});
test('persisted session expiry disconnects a real owner and its same-session tab without another session', async t => {
  const h = await gatewayLoopback(t); h.addSession(19); h.data.sessions.get(fid(11)).expires_at = Date.now() + 2000;
  const owner = await h.connect({ transport: 'websocket' }), same = await h.connect({ transport: 'websocket' }), other = await h.connect({ transport: 'websocket', session: 19 }); assert.ok(owner.ok && same.ok && other.ok);
  await owner.client.timeout(2000).emitWithAck('match:join', h.payload(owner.client));
  await Promise.all([owner, same].map(c => new Promise(resolve => c.client.once('disconnect', resolve))));
  assert.equal(other.client.connected, true); assert.equal(h.engine.gauges().allocated, 0); assert.equal(h.engine.gauges().connections, 1);
});
test('disabled gateway composition has no business listeners, presence or engine and preserves HTTP health/auth', async t => {
  const h = await gatewayLoopback(t, { gatewayEnabled: false }), c = await h.connect(); assert.equal(c.ok, true); assert.equal(h.engine, undefined);
  const serverSocket = h.io.of('/').sockets.get(c.client.id); for (const event of CLIENT_EVENTS) assert.equal(serverSocket.listeners(event).length, 0);
  assert.deepEqual((await h.request('/api/health')).body, { ok: true, service: 'chatzy-api' }); assert.equal((await h.request('/api/auth/me')).status, 401);
  assert.equal((await h.request('/api/auth/me', { token: c.token })).status, 200); assert.equal((await h.request('/api/admin/safety/reports')).status, 404);
  assert.equal(h.state.log.some(x => /matches|user_blocks|user_reports/.test(x.sql)), false);
  const disconnected = new Promise(resolve => c.client.once('disconnect', resolve));
  assert.equal((await h.request('/api/auth/logout', { method: 'POST', token: c.token })).status, 200); await disconnected; assert.equal(c.client.connected, false);
});
