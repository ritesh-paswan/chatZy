import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { fid } from './helpers/foundation-store.js';
const frontendRequire = createRequire(new URL('../../frontend/package.json', import.meta.url));

test('actual disabled server starts on loopback with synthetic read-only DB and preserves Phase 0 HTTP/socket behavior', { timeout: 10000 }, async t => {
  const root = fileURLToPath(new URL('..', import.meta.url)), preload = new URL('./helpers/disabled-startup.js', import.meta.url).href;
  const child = fork(fileURLToPath(new URL('../src/server.js', import.meta.url)), [], { cwd: root, execArgv: ['--import', preload], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let client;
  t.after(async () => { client?.disconnect(); if (child.exitCode === null) { const exited = once(child, 'exit'); child.send('shutdown'); await exited; } });
  const url = await new Promise((resolve, reject) => {
    let output = ''; child.stdout.on('data', bytes => { output += bytes.toString(); if (output.length > 4096) return reject(new Error('Startup output bound')); const match = /chatZy API listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output); if (match) resolve(match[1]); });
    child.once('exit', () => reject(new Error('Isolated startup exited before listening.'))); child.stderr.on('data', () => reject(new Error('Isolated startup reported an error.')));
  });
  const request = async (route, options = {}) => { const response = await fetch(url + route, { ...options, signal: AbortSignal.timeout(2000) }); return { status: response.status, body: await response.json() }; };
  assert.deepEqual(await request('/api/health'), { status: 200, body: { ok: true, service: 'chatzy-api' } });
  assert.equal((await request('/api/auth/me')).status, 401); assert.equal((await request('/api/admin/safety/reports')).status, 404);
  assert.equal((await request('/api/auth/request-otp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 400);
  const evidence = new Promise(resolve => child.once('message', resolve)); child.send('evidence'); const state = await evidence;
  assert.deepEqual(state.queries, ['health', 'session-schema']);
  assert.equal((await request('/api/auth/me', { headers: { Cookie: 'chatzy_session=' + state.token } })).status, 200);
  client = frontendRequire('socket.io-client').io(url, { transports: ['websocket'], reconnection: false, forceNew: true, autoConnect: false, extraHeaders: { Cookie: 'chatzy_session=' + state.token } });
  const packets = []; client.onAny((event, payload) => packets.push({ event, payload }));
  const authenticated = once(client, 'authenticated'); client.connect(); assert.deepEqual((await authenticated)[0], { userId: fid(1) });
  assert.equal(packets.some(x => x.event.startsWith('match:') || x.event.startsWith('safety:')), false);
});
