import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CandidateReader } from '../src/matchmaking/candidate-reader.js';
import { CandidatePool, TokenBudget, POLICY } from '../src/matchmaking/policy.js';
import { fid } from './helpers/foundation-store.js';

function fixture() {
  const actors = [1, 2].map(n => ({ userId: fid(n), sessionId: fid(n + 10), tokenExpiresAt: 2000 }));
  const rows = actors.map(a => ({ user_id: a.userId, session_id: a.sessionId, status: 'active', college_domain: 'college.test', email_verified: 1, adult_attested: 1, expires_at: 2000, revoked_at: null }));
  const calls = []; let response = rows;
  const repository = { domains: new Set(['college.test']), async read(sql, values, lane) { calls.push({ sql, values, lane }); return response; } };
  return { actors, rows, calls, reader: new CandidateReader(repository, () => 1000), reply: rows => { response = rows; } };
}

test('Candidate batch adapter: one parameterized background eligibility read, no private SQL values interpolated', async () => {
  const f = fixture(), result = await f.reader.eligibility(f.actors);
  assert.deepEqual([...result.values()], [true, true]); assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].lane, 'background'); assert.equal(f.calls[0].sql.includes('WHERE s.id IN (?,?)'), true);
  assert.deepEqual(f.calls[0].values, f.actors.map(a => a.sessionId));
  assert.equal(f.calls[0].sql.includes(f.actors[0].sessionId), false);
  assert.equal(/FOR UPDATE|\b(?:INSERT|UPDATE|DELETE)\b/.test(f.calls[0].sql), false);
});

for (const [name, change] of [
  ['revoked', row => { row.revoked_at = 500; }], ['expiry boundary', row => { row.expires_at = 1000; }],
  ['disabled', row => { row.status = 'disabled'; }], ['unverified', row => { row.email_verified = 0; }],
  ['unattested', row => { row.adult_attested = 0; }], ['domain removed', row => { row.college_domain = 'other.test'; }],
  ['wrong session owner', row => { row.user_id = fid(3); }], ['unsafe expiry', row => { row.expires_at = Number.MAX_SAFE_INTEGER + 1; }]
]) test('Candidate eligibility fails closed: ' + name, async () => {
  const f = fixture(); change(f.rows[0]); const result = await f.reader.eligibility(f.actors);
  assert.equal(result.get(fid(1)), false); assert.equal(result.get(fid(2)), true);
});

test('Candidate eligibility does not assume a missing row is eligible or cache previous positives', async () => {
  const f = fixture(); assert.equal((await f.reader.eligibility(f.actors)).get(fid(1)), true);
  f.reply([]); assert.equal((await f.reader.eligibility(f.actors)).get(fid(1)), false); assert.equal(f.calls.length, 2);
  f.reply([f.rows[0], f.rows[0]]); await assert.rejects(f.reader.eligibility(f.actors), { code: 'CANDIDATE_READ_INVALID' });
});

test('Reciprocal block batch uses both indexed directions and rejects foreign rows', async () => {
  const f = fixture(); f.reply([{ blocker_id: fid(2), blocked_id: fid(1) }, { blocker_id: fid(1), blocked_id: fid(3) }]);
  assert.deepEqual([...await f.reader.blocks(fid(1), [fid(2), fid(3)])], [fid(2), fid(3)]);
  assert.equal(f.calls[0].lane, 'background'); assert.deepEqual(f.calls[0].values, [fid(1), fid(2), fid(3), fid(1), fid(2), fid(3)]);
  f.reply([{ blocker_id: fid(4), blocked_id: fid(3) }]); await assert.rejects(f.reader.blocks(fid(1), [fid(2)]), { code: 'CANDIDATE_READ_INVALID' });
});

test('Candidate adapter validates batch bounds and exact actor shape before issuing SQL', async () => {
  const f = fixture();
  await assert.rejects(f.reader.eligibility(Array.from({ length: 102 }, (_, n) => ({ userId: fid(n + 1), sessionId: fid(n + 200), tokenExpiresAt: 2000 }))), { code: 'INVALID_PAYLOAD' });
  await assert.rejects(f.reader.eligibility([{ ...f.actors[0], token: 'private' }]), { code: 'INVALID_PAYLOAD' });
  await assert.rejects(f.reader.blocks(fid(1), Array.from({ length: 101 }, (_, n) => fid(n + 2))), { code: 'INVALID_PAYLOAD' });
  await assert.rejects(f.reader.blocks(fid(1), [fid(1)]), { code: 'INVALID_PARTICIPANTS' }); assert.equal(f.calls.length, 0);
});

test('Health observation uses one read on the critical maintenance lane', async () => {
  const f = fixture(); f.reply([{ ok: 1 }]); assert.equal(await f.reader.health(), true);
  assert.equal(f.calls[0].sql, 'SELECT 1 AS ok'); assert.equal(f.calls[0].lane, 'critical-maintenance');
  f.reply([]); await assert.rejects(f.reader.health(), { code: 'SERVICE_UNAVAILABLE' });
});

test('Recent expiry during a delayed scan restores the oldest candidate to the preferred pool', () => {
  let now = 59999; const pool = new CandidatePool(fid(1), [{ userId: fid(2), at: 0 }], () => now);
  pool.add({ userId: fid(2), ticket: 1 }, true, false); pool.add({ userId: fid(3), ticket: 2 }, true, false);
  assert.equal(pool.choose(() => 0).userId, fid(3)); now = 60000; assert.equal(pool.choose(() => 0).userId, fid(2));
});

test('MM-PERF-009: rolling one-second limits also constrain the token-bucket burst', () => {
  let now = 0; const reads = new TokenBudget(20, 4, () => now), launches = [];
  for (now = 0; now < 5000; now++) for (let n = 0; n < 4; n++) if (reads.take()) launches.push(now);
  for (const at of launches) assert.ok(launches.filter(time => time > at - 1000 && time <= at).length <= 20);
  assert.equal(reads.window.length <= 20, true); assert.equal(POLICY.reservationMs, 5000); assert.equal(POLICY.operationMs, 8000);
});
