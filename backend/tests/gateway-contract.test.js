import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEvent, CLIENT_EVENTS, MAX_CHAT_TEXT_LENGTH, acknowledgement, outbound, safeSnapshot } from '../src/matchmaking/gateway-contract.js';
import { RequestLedger, GatewayRates, CONTROL_PACKETS_PER_10S, ICE_PACKETS_PER_10S, GLOBAL_PACKETS_PER_10S } from '../src/matchmaking/gateway-policy.js';
import { fid } from './helpers/foundation-store.js';

const mutation = { requestId: fid(1), epoch: fid(2), knownRevision: 0 };
const body = event => event === 'match:status' ? { requestId: fid(1), epoch: null } : { ...mutation, ...(
  event === 'match:cancel' ? { searchId: fid(3) } : event === 'match:leave' ? { searchId: null, matchId: null } :
  event === 'safety:report' ? { matchId: fid(4), category: 'suspected_underage' } :
  event === 'chat:send' ? { matchId: fid(4), text: 'Hello there' } :
  ['match:skip', 'safety:block'].includes(event) ? { matchId: fid(4) } : {}) };
const snapshot = { epoch: fid(2), revision: 0, state: 'IDLE', ownership: 'none', availability: 'READY', search: null, match: null };

for (const event of CLIENT_EVENTS) {
  test(event + ': exact schema accepts its documented envelope', () => assert.deepEqual(parseEvent(event, body(event), () => {}), body(event)));
  for (const [label, change] of [
    ['null', () => null], ['array', () => []], ['extra identity', v => ({ ...v, userId: fid(8) })],
    ['partner', v => ({ ...v, partnerId: fid(8) })], ['room', v => ({ ...v, room: 'private' })], ['socket', v => ({ ...v, socketId: 'private' })],
    ['reporter', v => ({ ...v, reporterId: fid(8) })], ['prototype key', v => JSON.parse(JSON.stringify(v).slice(0, -1) + ',"__proto__":{}}')],
    ['UUID case', v => ({ ...v, requestId: 'ABCDEFAB-0000-4000-8000-000000000001' })],
    ['UUID version', v => ({ ...v, requestId: '00000000-0000-1000-8000-000000000001' })], ['coercion', v => ({ ...v, requestId: 1 })],
    ['oversize', v => ({ ...v, requestId: '\u00e9'.repeat(1100) })]
  ]) test(event + ': rejects ' + label, () => assert.throws(() => parseEvent(event, change(body(event)), () => {}), { code: 'INVALID_PAYLOAD' }));
  if (event !== 'match:status') test(event + ': missing acknowledgement never validates', () => assert.throws(() => parseEvent(event, body(event)), { code: 'INVALID_PAYLOAD' }));
}
for (const revision of [-1, 0.5, '0', null, Infinity, Number.MAX_SAFE_INTEGER + 1]) test('revision rejects ' + String(revision), () => assert.throws(() => parseEvent('match:join', { ...mutation, knownRevision: revision }, () => {})));
test('leave rejects both resources and report accepts exactly seven categories', () => {
  assert.throws(() => parseEvent('match:leave', { ...mutation, searchId: fid(3), matchId: fid(4) }, () => {}));
  for (const category of ['spam', 'harassment', 'hate_or_discrimination', 'sexual_content', 'threat_or_safety', 'suspected_underage', 'other']) assert.equal(parseEvent('safety:report', { ...body('safety:report'), category }, () => {}).category, category);
  assert.throws(() => parseEvent('safety:report', { ...body('safety:report'), category: 'invented' }, () => {}));
});
test('acknowledgements are fixed, exact and redact arbitrary errors', () => {
  const ack = acknowledgement(fid(1), 'ER_PRIVATE_DRIVER_DETAIL', { snapshot, reportId: fid(9) });
  assert.deepEqual(Object.keys(ack), ['requestId', 'ok', 'code', 'message', 'snapshot', 'reportId', 'retryAfterMs']);
  assert.equal(ack.code, 'SERVICE_UNAVAILABLE'); assert.equal(ack.reportId, null); assert.equal(ack.ok, false);
  assert.equal(acknowledgement('invalid', 'BUSY').requestId, null); assert.equal(acknowledgement(fid(1), 'BUSY').retryAfterMs, 250);
  assert.throws(() => outbound('match:state', { snapshot: { ...snapshot, userId: fid(8) } }));
  assert.throws(() => outbound('match:ended', { matchId: fid(3), reason: 'blocked', endedAt: 1, reportWindowEndsAt: 86400001, snapshot }));
});
test('ledger preserves original result after ownership release and immutable replay', async () => {
  let time = 0; const ledger = new RequestLedger({ now: () => time }), fp = ledger.fingerprint('match:leave', body('match:leave'));
  const e = ledger.begin('account', fid(1), 1, 8, fp), waiting = ledger.wait(e), result = acknowledgement(fid(1), 'LEFT', { snapshot });
  e.complete(result); assert.deepEqual(await waiting, result); (await ledger.wait(e)).code = 'corrupted'; assert.equal((await ledger.wait(e)).code, 'LEFT');
  assert.equal(ledger.lookup('account', fid(1), 1, fp), e);
  assert.throws(() => ledger.lookup('account', fid(1), 2, fp), { code: 'REQUEST_ID_REUSED' });
  assert.throws(() => ledger.lookup('account', fid(1), 1, 'different'), { code: 'REQUEST_ID_REUSED' });
  time = 119999; assert.equal(ledger.lookup('account', fid(1), 1, fp), e); time = 120000; assert.equal(ledger.lookup('account', fid(1), 1, fp), null);
});
test('ledger refuses pending eviction, oversized results and callback overflow', async () => {
  let time = 0; const ledger = new RequestLedger({ now: () => time, perAccount: 1, maximum: 2, callbacks: 1 });
  const first = ledger.begin('a', fid(1), 1, null, 'fp'); time = 1000000;
  assert.throws(() => ledger.begin('a', fid(2), 1, null, 'fp'), { code: 'BUSY' });
  ledger.begin('b', fid(2), 2, null, 'fp'); assert.throws(() => ledger.begin('c', fid(3), 3, null, 'fp'), { code: 'BUSY' });
  assert.throws(() => first.complete({ private: 'x'.repeat(2049) })); const waiting = ledger.wait(first); await assert.rejects(ledger.wait(first), { code: 'BUSY' });
  first.complete(acknowledgement(fid(1), 'LEFT')); await waiting; assert.deepEqual(ledger.gauges(), { entries: 2, accounts: 2 });
});
test('packet flood closes only the offending connection and reconnect retains account quotas', () => {
  let time = 0; const rates = new GatewayRates({ now: () => time });
  for (let n = 0; n < 20; n++) assert.equal(rates.packet('one'), null);
  assert.equal(rates.packet('one').retryAfterMs, 10000); rates.packet('one'); assert.equal(rates.packet('one').close, true); assert.equal(rates.packet('two'), null);
  for (let n = 0; n < 6; n++) assert.equal(rates.charge('a', 'match:join'), null);
  rates.close('one'); assert.equal(rates.charge('a', 'match:join').retryAfterMs, 10000);
  time = 10000; assert.equal(rates.charge('a', 'match:join'), null); assert.equal(rates.charge('b', 'match:join'), null);
});
for (const [event, maximum, interval] of [['match:join', 6, 10000], ['match:skip', 6, 10000], ['match:status', 5, 10000], ['safety:block', 10, 60000], ['safety:report', 3, 600000], ['chat:send', 12, 10000]]) test(event + ': exact event quota window', () => {
  let time = 0; const rates = new GatewayRates({ now: () => time });
  for (let n = 0; n < maximum; n++) assert.equal(rates.charge('a', event), null);
  assert.equal(rates.charge('a', event).retryAfterMs, interval); time = interval; assert.equal(rates.charge('a', event), null);
});
test('account events aggregate across different operations and bounded counters expire safely', () => {
  let time = 0; const rates = new GatewayRates({ now: () => time, capacity: 1 });
  for (let n = 0; n < 60; n++) assert.equal(rates.charge('a', 'match:leave'), null);
  assert.equal(rates.charge('a', 'match:cancel').retryAfterMs, 60000); assert.throws(() => rates.charge('b', 'match:cancel'), { code: 'BUSY' });
  time = 60000; rates.sweep(); assert.equal(rates.charge('b', 'match:cancel'), null);
});
test('direct-adapter getters and nested non-JSON values are rejected without execution', () => {
  let calls = 0; const value = { ...mutation }; Object.defineProperty(value, 'requestId', { enumerable: true, get() { calls++; return fid(1); } });
  assert.throws(() => parseEvent('match:join', value, () => {}));
  assert.throws(() => parseEvent('match:join', { ...mutation, requestId: { toJSON() { calls++; return fid(1); } } }, () => {}));
  assert.equal(calls, 0);
});
test('equivalent state projections are canonical regardless of property insertion order', () => {
  const reordered = Object.fromEntries(Object.entries(snapshot).reverse()); assert.equal(JSON.stringify(safeSnapshot(reordered)), JSON.stringify(snapshot));
  assert.throws(() => safeSnapshot({ ...snapshot, state: 'MATCHED', ownership: 'self' }));
  assert.throws(() => acknowledgement(fid(1), 'REPORTED'));
});
test('report daily event quota survives many completed short windows', () => {
  let time = 0; const rates = new GatewayRates({ now: () => time });
  for (let n = 0; n < 10; n++) { assert.equal(rates.charge('a', 'safety:report'), null); time += 600000; }
  assert.ok(rates.charge('a', 'safety:report').retryAfterMs > 0);
  time = 86400000; assert.equal(rates.charge('a', 'safety:report'), null);
});
test('a completed response never evicts its unsettled or recovery-pinned operation', () => {
  let time = 0, definitive = false; const ledger = new RequestLedger({ now: () => time, maximum: 1 }), e = ledger.begin('a', fid(1), 1, 1, 'same');
  e.complete(acknowledgement(fid(1), 'SERVICE_UNAVAILABLE'), { settled: false }); time = 120001; ledger.sweep();
  assert.equal(ledger.lookup('a', fid(1), 1, 'same'), e); assert.throws(() => ledger.begin('b', fid(2), 2, 1, 'different'), { code: 'BUSY' });
  e.pin(() => definitive); e.settle(); time = 500000; ledger.sweep(); assert.equal(ledger.gauges().entries, 1);
  definitive = true; ledger.sweep(); time += 119999; ledger.sweep(); assert.equal(ledger.gauges().entries, 1); time++; ledger.sweep(); assert.equal(ledger.gauges().entries, 0);
});

test('Step 1.31: call:ice dedicated packet bucket preserves 20/10s control flood ceiling and enforces exact call quotas', () => {
  let time = 0;
  const rates = new GatewayRates({ now: () => time });
  assert.equal(CONTROL_PACKETS_PER_10S, 20);
  assert.equal(ICE_PACKETS_PER_10S, 32);
  assert.equal(GLOBAL_PACKETS_PER_10S, 48);

  // ICE bucket admits up to 32 packets in 10s, rejects #33, and closes on shared violation #3 (#35)
  for (let i = 0; i < ICE_PACKETS_PER_10S; i++) {
    assert.equal(rates.packet('conn-ice', 'call:ice'), null);
  }
  const iceV1 = rates.packet('conn-ice', 'call:ice');
  assert.equal(iceV1.close, false);
  assert.equal(iceV1.retryAfterMs, 10000);
  assert.equal(rates.packet('conn-ice', 'call:ice').close, false);
  assert.equal(rates.packet('conn-ice', 'call:ice').close, true);

  // Mixed control + ICE flood shares strike counter and respects GLOBAL_PACKETS_PER_10S ceiling (48)
  for (let i = 0; i < CONTROL_PACKETS_PER_10S; i++) assert.equal(rates.packet('conn-mix', null), null);
  assert.equal(rates.packet('conn-mix', null).close, false); // strike 1 (20 ctrl stored)
  const remainingGlobal = GLOBAL_PACKETS_PER_10S - CONTROL_PACKETS_PER_10S;
  for (let i = 0; i < remainingGlobal; i++) assert.equal(rates.packet('conn-mix', 'call:ice'), null);
  assert.equal(rates.packet('conn-mix', 'call:ice').close, false); // strike 2 at global 48
  assert.equal(rates.packet('conn-mix', 'call:ice').close, true); // strike 3 disconnects

  // Capacity bound + O(1) sweep cleanup of idle packets without resetting strike counters
  const smallRates = new GatewayRates({ now: () => time, capacity: 2 });
  assert.equal(smallRates.packet('c1', null), null);
  for (let i = 0; i < CONTROL_PACKETS_PER_10S; i++) assert.equal(smallRates.packet('c2', null), null);
  assert.equal(smallRates.packet('c2', null).close, false); // c2 now has violations=1
  const overflowConn = smallRates.packet('c3', null);
  assert.equal(overflowConn.close, true);
  assert.equal(smallRates.gauges().connections, 2);
  time = 10001;
  smallRates.sweep();
  // c1 expired cleanly (violations=0); c2 retained violation escalation until explicit close()
  assert.equal(smallRates.gauges().connections, 1);
  smallRates.close('c2');
  assert.equal(smallRates.gauges().connections, 0);

  // Exact per-event call quotas remain strictly enforced
  for (const [ev, limit, windowMs] of [
    ['call:invite', 4, 10000],
    ['call:accept', 6, 10000],
    ['call:reject', 6, 10000],
    ['call:offer', 4, 10000],
    ['call:answer', 4, 10000],
    ['call:ice', 30, 10000],
    ['call:end', 8, 10000]
  ]) {
    time = 0;
    const r = new GatewayRates({ now: () => time });
    for (let i = 0; i < limit; i++) assert.equal(r.charge('u1', ev), null);
    assert.equal(r.charge('u1', ev).retryAfterMs, windowMs);
    time = windowMs;
    assert.equal(r.charge('u1', ev), null);
  }
});
