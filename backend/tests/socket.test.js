import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { pool } from '../src/db.js';
import { revokeSession } from '../src/session.js';
import { tokenFor, sessionRow } from './helpers/session-fixture.js';
import { attachSocketServer } from '../src/socket.js';

after(() => pool.end());
const active = { id: 'synthetic-socket-id', email: 'synthetic@college.test', display_name: 'Synthetic', college_domain: 'college.test', status: 'active', email_verified: 1, adult_attested: 1 };

async function handshake(t, { cookie, origin = 'http://localhost:5173', row = sessionRow(active), databaseFailure = false, inspect } = {}) {
  let reads = 0;
  t.mock.method(pool, 'execute', async () => { if (databaseFailure) throw new Error('isolated database failure'); const current = typeof row === 'function' ? row(++reads) : row; return [current ? [current] : []]; });
  const server = createServer();
  const io = attachSocketServer(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/socket.io/?EIO=4&transport=polling`;
  const headers = { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) };
  try {
    const initial = await (await fetch(url, { headers })).text();
    const session = JSON.parse(initial.slice(1));
    const endpoint = url + '&sid=' + encodeURIComponent(session.sid);
    await fetch(endpoint, { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain;charset=UTF-8' }, body: '40' });
    let packets = '';
    for (let count = 0; count < 3 && !packets.includes('authenticated') && !packets.includes('Authentication required') && !packets.includes('Forbidden origin'); count++) packets += await (await fetch(endpoint, { headers, signal: AbortSignal.timeout(3000) })).text();
    if (inspect) await inspect(io);
    return packets;
  } finally {
    await new Promise(resolve => io.close(resolve));
    server.closeAllConnections();
  }
}

test('Socket.IO rejects an unauthenticated polling handshake', async t => {
  assert.ok((await handshake(t)).includes('Authentication required'));
});
test('Socket.IO accepts a valid session and emits its server-derived user id', async t => {
  const packets = await handshake(t, { cookie: 'chatzy_session=' + tokenFor(active.id) });
  assert.ok(packets.includes('authenticated') && packets.includes(active.id));
});
test('Socket.IO rejects a disallowed origin even with a signed session', async t => {
  assert.ok((await handshake(t, { cookie: 'chatzy_session=' + tokenFor(active.id), origin: 'http://disallowed.invalid' })).includes('Forbidden origin'));
});
test('Socket.IO rejects malformed encoded cookies', async t => {
  assert.ok((await handshake(t, { cookie: 'chatzy_session=%ZZ' })).includes('Authentication required'));
});
test('Socket.IO rejects an unverified account', async t => {
  assert.ok((await handshake(t, { cookie: 'chatzy_session=' + tokenFor(active.id), row: sessionRow({ ...active, email_verified: 0 }) })).includes('Authentication required'));
});
test('Socket.IO treats a database error as an authentication failure', async t => {
  assert.ok((await handshake(t, { cookie: 'chatzy_session=' + tokenFor(active.id), databaseFailure: true })).includes('Authentication required'));
});
test('Socket.IO rejects revoked sessions', async t => {
  assert.ok((await handshake(t, { cookie: 'chatzy_session=' + tokenFor(active.id), row: sessionRow(active, { revoked_at: Date.now() }) })).includes('Authentication required'));
});
test('revocation immediately disconnects an already authenticated socket', async t => {
  const packets = await handshake(t, { cookie: 'chatzy_session=' + tokenFor(active.id), inspect: async io => {
    assert.equal(io.of('/').sockets.size, 1);
    await revokeSession(tokenFor(active.id));
    assert.equal(io.of('/').sockets.size, 0);
  } });
  assert.ok(packets.includes('authenticated'));
});
test('a revocation between the handshake lookup and room registration cannot authenticate a socket', async t => {
  const packets = await handshake(t, { cookie: 'chatzy_session=' + tokenFor(active.id), row: reads => sessionRow(active, { revoked_at: reads > 1 ? Date.now() : null }) });
  assert.ok(!packets.includes('authenticated'));
});
test('active sockets disconnect at their session expiry', { timeout: 5000 }, async t => {
  await handshake(t, { cookie: 'chatzy_session=' + tokenFor(active.id), row: sessionRow(active, { expires_at: Date.now() + 250 }), inspect: async io => {
    const socket = [...io.of('/').sockets.values()][0]; assert.ok(socket);
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('Session expiry did not disconnect socket')), 2000); socket.once('disconnect', () => { clearTimeout(timer); resolve(); }); });
    assert.equal(io.of('/').sockets.size, 0);
  } });
});
