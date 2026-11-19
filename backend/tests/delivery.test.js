import './helpers/unit-env.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';

process.env.DEV_PRINT_OTP = 'false';
const { pool } = await import('../src/db.js');
after(() => pool.end());
let instance = 0;

for (const cleanupFails of [false, true]) test('delivery failure is 503 and hash-scoped cleanup ' + (cleanupFails ? 'handles its own failure safely' : 'preserves any newer OTP'), async t => {
  const log = t.mock.method(console, 'error', () => {});
  const emitted = t.mock.method(console, 'info', () => {});
  let insertedHash; let queryCount = 0;
  const conn = {
    beginTransaction: async () => {}, commit: t.mock.fn(async () => {}), rollback: async () => {}, release: t.mock.fn(() => {}),
    execute: async (_sql, values) => { queryCount++; if (queryCount === 2) insertedHash = values[2]; return [[]]; }
  };
  t.mock.method(pool, 'getConnection', async () => conn);
  const execute = t.mock.method(pool, 'execute', async () => { if (cleanupFails) throw new Error('private cleanup fixture details'); return [[]]; });
  const { authRouter } = await import('../src/auth-routes.js?delivery=' + ++instance);
  const app = express(); app.use(express.json()); app.use('/api/auth', authRouter);
  const server = createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/request-otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'synthetic@college.test', displayName: 'Synthetic Delivery', adultAttested: true }) });
    assert.equal(response.status, 503); assert.deepEqual(await response.json(), { error: 'Verification email could not be sent. Please try later.' });
    const [sql, values] = execute.mock.calls[0].arguments;
    assert.ok(sql.includes('WHERE email=? AND otp_hash=?') && values[0] === 'synthetic@college.test' && values[1] === insertedHash);
    assert.equal(conn.commit.mock.callCount(), 1); assert.equal(conn.release.mock.callCount(), 1); assert.equal(emitted.mock.callCount(), 0);
    assert.ok(!JSON.stringify(log.mock.calls).includes('private cleanup fixture details'));
  } finally { await new Promise(resolve => server.close(resolve)); server.closeAllConnections(); }
});
