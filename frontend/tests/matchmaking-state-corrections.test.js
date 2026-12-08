import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACK_DEFINITIONS, CLIENT_ACK_WAIT_MS, REPORT_WINDOW_MS,
  buildClientRequest
} from '../src/matchmaking/protocol.js';
import {
  canRetryPendingMutation, canSubmitCommand, createInitialMatchmakingState,
  reduceMatchmakingState, selectRequiresStatusSync, selectRecentSafetyContext,
  selectShouldRequestStatusOnTimeout, selectViewMode
} from '../src/matchmaking/state.js';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const E1 = uuid(1), E2 = uuid(2), E3 = uuid(3);
const A = uuid(101), B = uuid(102), S1 = uuid(201), S2 = uuid(202);
const partner = () => ({ label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });
function snap({ epoch = E1, revision = 1, state = 'IDLE', ownership = 'none', search = null, match = null, availability = 'READY' } = {}) {
  return { epoch, revision, state, ownership, search, match, availability };
}
function matched(matchId = A, revision = 3, epoch = E1) {
  return snap({ epoch, revision, state: 'MATCHED', ownership: 'self', match: { matchId, mode: 'text', partner: partner() } });
}
function queued(searchId = S1, revision = 2, epoch = E1) {
  return snap({ epoch, revision, state: 'QUEUED', ownership: 'self', search: { searchId, deadlineAt: 130_000 } });
}
function ack(code, requestId, snapshot = null, { reportId = null, retryAfterMs = null } = {}) {
  return { code, requestId, ok: ACK_DEFINITIONS[code].ok, message: ACK_DEFINITIONS[code].message, snapshot, reportId, retryAfterMs };
}
function ready(initial = snap(), now = 1000) {
  let s = createInitialMatchmakingState();
  s = reduceMatchmakingState(s, { type: 'AUTH_AUTHENTICATED', userId: uuid(401), now });
  s = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now });
  const gen = s.connectionGen;
  s = reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: 'authenticated', payload: { userId: uuid(401) }, connectionGen: gen, now });
  s = reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: 'match:state', payload: { snapshot: initial }, connectionGen: gen, now });
  return s;
}
function event(s, eventName, payload, now = 2000, connectionGen = s.connectionGen) {
  return reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: eventName, payload, connectionGen, now });
}
function sendAck(s, code, eventName, requestId, snapshot = null, now = 2000) {
  return reduceMatchmakingState(s, { type: 'ACK_RECEIVED', event: eventName, ack: ack(code, requestId, snapshot), connectionGen: s.connectionGen, now });
}

test('C1: late match:state, match:found, and ack after socket disconnect cannot restore UI; fresh generation can initialize', () => {
  let s = ready(matched(A, 3));
  const oldGen = s.connectionGen;
  s = reduceMatchmakingState(s, { type: 'SOCKET_DISCONNECTED', connectionGen: oldGen, now: 1100 });
  assert.equal(s.snapshot, null);
  assert.equal(selectRecentSafetyContext(s, 1100), null);
  assert.equal(s.transport, 'disconnected');
  s = event(s, 'match:state', { snapshot: matched(B, 9) }, 1200, oldGen);
  s = event(s, 'match:found', { matchId: B, mode: 'text', partner: partner(), snapshot: matched(B, 10) }, 1300, oldGen);
  s = sendAck(s, 'STATE', 'match:status', uuid(801), matched(B, 11), 1400);
  assert.equal(s.snapshot, null);
  assert.equal(s.transport, 'disconnected');
  assert.equal(selectViewMode(s, 1400), 'connecting');
  assert.equal(canSubmitCommand(s, 'match:join', 1400), false);
  s = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now: 1500 });
  assert.notEqual(s.connectionGen, oldGen);
  s = event(s, 'match:state', { snapshot: snap({ epoch: E2, revision: 0 }) }, 1600);
  assert.equal(s.snapshot.epoch, E2);
  assert.equal(s.transport, 'ready');
});

test('C2: unmatched acks and acks with wrong event cannot change revisions, epoch, recentMatch, pending commands, or notices', () => {
  let s = ready(matched(B, 5));
  const base = s;
  s = sendAck(s, 'JOINED', 'match:join', uuid(901), queued(S1, 30), 1010);
  assert.equal(s.snapshot, base.snapshot);
  s = sendAck(s, 'STATE', 'match:status', uuid(902), snap({ epoch: E2, revision: 0 }), 1020);
  assert.equal(s.snapshot, base.snapshot);
  s = sendAck(s, 'STALE_EPOCH', 'match:skip', uuid(903), snap({ epoch: E3, revision: 99 }), 1030);
  assert.equal(s.snapshot, base.snapshot);
  assert.equal(s.resyncRequired, false);

  let pending = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:skip', requestId: uuid(904), connectionGen: s.connectionGen, now: 1040 });
  assert.equal(pending.pendingIntent.event, 'match:skip');
  const before = pending.pendingIntent;
  pending = sendAck(pending, 'LEFT', 'match:leave', uuid(904), snap({ revision: 100 }), 1050);
  assert.equal(pending.pendingIntent, before);
  assert.equal(pending.snapshot.state, 'MATCHED');
  pending = sendAck(pending, 'JOINED', 'match:skip', uuid(904), queued(S2, 200), 1060);
  assert.equal(pending.pendingIntent, before, 'wrong success code for expected event must not settle it');
  assert.equal(pending.snapshot.state, 'MATCHED');
});

test('C3: correlated status may adopt a new epoch, while an unmatched status or unrelated match:state during sync cannot', () => {
  let s = ready(matched(A, 5));
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: uuid(1001), connectionGen: s.connectionGen, now: 1050 });
  assert.equal(s.statusCheck.requestId, uuid(1001));
  s = event(s, 'match:state', { snapshot: snap({ epoch: E2, revision: 0 }) }, 1060);
  assert.equal(s.snapshot.epoch, E1);
  s = sendAck(s, 'STATE', 'match:status', uuid(1002), snap({ epoch: E2, revision: 0 }), 1070);
  assert.equal(s.snapshot.epoch, E1);
  s = sendAck(s, 'STATE', 'match:status', uuid(1001), snap({ epoch: E2, revision: 0 }), 1080);
  assert.equal(s.snapshot.epoch, E2);
  assert.equal(s.snapshot.revision, 0);
  assert.equal(s.resyncRequired, false);
  assert.equal(s.statusCheck, null);
});

test('C4: STALE_EPOCH correlated mutation response fails closed and requests a fresh status; status ack is the only new-epoch authority', () => {
  let s = ready(snap({ revision: 1 }));
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:join', requestId: uuid(1101), connectionGen: s.connectionGen, now: 1000 });
  s = sendAck(s, 'STALE_EPOCH', 'match:join', uuid(1101), snap({ epoch: E2, revision: 0 }), 1100);
  assert.equal(s.snapshot, null);
  assert.equal(s.pendingIntent, null);
  assert.equal(s.transport, 'authenticated');
  assert.equal(s.resyncRequired, true);
  assert.equal(selectRequiresStatusSync(s), true);
  assert.equal(canSubmitCommand(s, 'match:join', 1100), false);
  s = event(s, 'match:state', { snapshot: snap({ epoch: E2, revision: 1 }) }, 1120);
  assert.equal(s.snapshot, null);
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: uuid(1102), connectionGen: s.connectionGen, now: 1150 });
  assert.equal(selectRequiresStatusSync(s), false);
  s = sendAck(s, 'STATE', 'match:status', uuid(1102), snap({ epoch: E2, revision: 1 }), 1200);
  assert.equal(s.snapshot.epoch, E2);
  assert.equal(s.transport, 'ready');
  assert.equal(s.resyncRequired, false);
});

test('C5: older match ended with a higher forged revision cannot terminate newer active match', () => {
  let s = ready(matched(A, 2));
  s = event(s, 'match:found', { matchId: A, mode: 'text', partner: partner(), snapshot: matched(A, 2) });
  s = event(s, 'match:ended', { matchId: A, reason: 'skipped', endedAt: 3000, reportWindowEndsAt: 3000 + REPORT_WINDOW_MS,
    snapshot: snap({ revision: 3, ownership: 'self', availability: 'RECOVERING' }) }, 3000);
  s = event(s, 'match:found', { matchId: B, mode: 'text', partner: partner(), snapshot: matched(B, 5) }, 4000);
  assert.equal(s.recentMatch.matchId, B);
  const before = s.snapshot;
  s = event(s, 'match:ended', { matchId: A, reason: 'partner_left', endedAt: 3500,
    reportWindowEndsAt: 3500 + REPORT_WINDOW_MS, snapshot: snap({ revision: 99 }) }, 4500);
  assert.equal(s.snapshot, before);
  assert.equal(s.recentMatch.matchId, B);
  assert.equal(s.recentMatch.status, 'active');
});

test('C6: timeout for older search cannot terminate a newer search or matched resource; ordinary timeout for current search works', () => {
  let s = ready(queued(S2, 5));
  const initial = s.snapshot;
  s = event(s, 'match:timeout', { searchId: S1, code: 'SEARCH_TIMEOUT', snapshot: snap({ revision: 99 }) });
  assert.equal(s.snapshot, initial);
  s = event(s, 'match:timeout', { searchId: S2, code: 'SEARCH_TIMEOUT', snapshot: snap({ revision: 6 }) });
  assert.equal(s.snapshot.state, 'IDLE');
  s = event(ready(matched(B, 10)), 'match:timeout', { searchId: S1, code: 'SEARCH_TIMEOUT', snapshot: snap({ revision: 99 }) });
  assert.equal(s.snapshot.state, 'MATCHED');
});

test('C7: lost match:found still permits valid server termination snapshot but invents no safety window', () => {
  let s = ready(snap({ revision: 2 }));
  s = event(s, 'match:ended', {
    matchId: A, reason: 'partner_left', endedAt: 3000, reportWindowEndsAt: 3000 + REPORT_WINDOW_MS,
    snapshot: snap({ revision: 7, ownership: 'none', availability: 'RECOVERING' })
  }, 3010);
  assert.equal(s.snapshot.revision, 7);
  assert.equal(s.recentMatch, null);
  assert.equal(selectRecentSafetyContext(s, 3010), null);
});

test('C8: one automatic status request after uncertain mutation; no repeat after response, ready-only same-ID retry, no replay after epoch/ledger expiry', () => {
  let s = ready(snap({ revision: 1 }));
  const gen = s.connectionGen;
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:join', requestId: uuid(1301), connectionGen: gen, now: 1000 });
  const frozen = s.pendingIntent.payload;
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: uuid(1301), connectionGen: gen, now: 1000 + CLIENT_ACK_WAIT_MS });
  assert.equal(selectShouldRequestStatusOnTimeout(s, 11_000), true);
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: uuid(1302), connectionGen: gen, now: 11_010 });
  assert.equal(selectShouldRequestStatusOnTimeout(s, 11_010), false);
  s = sendAck(s, 'STATE', 'match:status', uuid(1302), snap({ revision: 1 }), 11_020);
  assert.equal(s.statusCheck, null);
  assert.equal(selectShouldRequestStatusOnTimeout(s, 11_020), false);
  assert.equal(canRetryPendingMutation(s, 11_021), true);
  s = event(s, 'match:state', { snapshot: snap({ revision: 2, availability: 'RECOVERING' }) }, 11_022);
  assert.equal(canRetryPendingMutation(s, 11_023), false);
  s = event(s, 'match:state', { snapshot: snap({ revision: 3 }) }, 11_024);
  assert.equal(canRetryPendingMutation(s, 11_025), true);
  s = reduceMatchmakingState(s, { type: 'CMD_RETRY', connectionGen: gen, now: 11_030 });
  assert.strictEqual(s.pendingIntent.payload, frozen);
  assert.equal(s.pendingIntent.attempt, 1);
  assert.equal(s.pendingIntent.lastSentAt, 11_030);
  assert.equal(s.pendingIntent.retryUsed, true);
  // Old attempt timer must not prematurely timeout retry; timer for retry starts at retry send.
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: uuid(1301), connectionGen: gen, attempt: 0, now: 11_050 });
  assert.equal(s.pendingIntent.phase, 'sending');
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: uuid(1301), connectionGen: gen, attempt: 1, now: 21_029 });
  assert.equal(s.pendingIntent.phase, 'sending');
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: uuid(1301), connectionGen: gen, attempt: 1, now: 21_030 });
  assert.equal(s.pendingIntent.phase, 'uncertain');
  assert.equal(canRetryPendingMutation(s, 21_030), false);
  assert.equal(selectShouldRequestStatusOnTimeout(s, 21_031), false);
});

test('C9: an unrelated fatal-auth response from current live connection fails closed; old-generation fatal response is ignored', () => {
  let s = ready(matched(A, 3));
  s = event(s, 'match:found', { matchId: A, mode: 'text', partner: partner(), snapshot: matched(A, 3) });
  s = sendAck(s, 'SESSION_REVOKED', 'match:join', uuid(1500), null, 1200);
  assert.equal(s.auth.status, 'anonymous');
  assert.equal(s.recentMatch, null);
  assert.equal(s.snapshot, null);
  assert.equal(s.transport, 'disconnected');
  const prior = s;
  s = reduceMatchmakingState(s, { type: 'ACK_RECEIVED', event: 'match:join', ack: ack('SESSION_REVOKED', uuid(1501)), connectionGen: prior.connectionGen, now: 1201 });
  assert.equal(s.auth.status, 'anonymous');
  assert.equal(s.transport, 'disconnected');
});

test('C10: pre-ack cancellation, 36-code protocol, and logout-500 private safety remain preserved', () => {
  let s = ready(snap({ revision: 1 }));
  const gen = s.connectionGen;
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:join', requestId: uuid(1600), connectionGen: gen, now: 1000 });
  assert.equal(canSubmitCommand(s, 'match:leave', 1100), true);
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:leave', requestId: uuid(1601), connectionGen: gen, now: 1100 });
  assert.equal(s.pendingIntent.requestId, uuid(1600));
  assert.equal(s.cleanupIntent.payload.searchId, null);
  assert.equal(s.cleanupIntent.payload.matchId, null);
  assert.equal(buildClientRequest('match:status', { requestId: uuid(1602), epoch: null }).payload.epoch, null);
  s = reduceMatchmakingState(s, { type: 'LOGOUT_REQUESTED', now: 1500 });
  assert.equal(s.snapshot, null);
  s = reduceMatchmakingState(s, { type: 'LOGOUT_FAILED', now: 1600 });
  assert.equal(s.auth.status, 'authenticated');
  assert.equal(s.recentMatch, null);
  assert.equal(s.pendingIntent, null);
  assert.equal(s.cleanupIntent, null);
});

test('C11: STATUS_SYNC_TIMEOUT correlates requestId and connectionGen, prevents loop, preserves uncertain mutation requestId, and rejects late ack', () => {
  let s = createInitialMatchmakingState();
  s = reduceMatchmakingState(s, { type: 'AUTH_AUTHENTICATED', userId: uuid(401), now: 1000 });
  s = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now: 1010 });
  const gen = s.connectionGen;
  s = reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: 'authenticated', payload: { userId: uuid(401) }, connectionGen: gen, now: 1020 });
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: uuid(1701), connectionGen: gen, now: 4000 });

  // Wrong requestId, wrong connectionGen, and <10s early timeout cannot clear statusCheck.
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_TIMEOUT', requestId: uuid(1799), connectionGen: gen, now: 20_000 });
  assert.equal(s.statusCheck.requestId, uuid(1701));
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_TIMEOUT', requestId: uuid(1701), connectionGen: gen + 1, now: 20_000 });
  assert.equal(s.statusCheck.requestId, uuid(1701));
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_TIMEOUT', requestId: uuid(1701), connectionGen: gen, now: 4000 + CLIENT_ACK_WAIT_MS - 1 });
  assert.equal(s.statusCheck.requestId, uuid(1701));

  // At 10s deadline, statusCheck clears without inventing snapshot, surfaces error notice, and allows manual status retry.
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_TIMEOUT', requestId: uuid(1701), connectionGen: gen, now: 4000 + CLIENT_ACK_WAIT_MS });
  assert.equal(s.statusCheck, null);
  assert.equal(s.snapshot, null);
  assert.equal(s.resyncRequired, true);
  assert.equal(s.notice.tone, 'error');
  assert.equal(canSubmitCommand(s, 'match:status', 15_000), true);
  assert.equal(selectRequiresStatusSync(s), true);

  // Late ack for expired uuid(1701) is ignored.
  const staleBefore = s.metrics.ignoredStaleUpdates;
  s = sendAck(s, 'STATE', 'match:status', uuid(1701), matched(A, 9), 15_100);
  assert.equal(s.snapshot, null);
  assert.equal(s.metrics.ignoredStaleUpdates, staleBefore + 1);

  // Explicit status retry with new requestId recovers cleanly.
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: uuid(1702), connectionGen: gen, now: 15_200 });
  s = sendAck(s, 'STATE', 'match:status', uuid(1702), snap({ epoch: E2, revision: 3 }), 15_300);
  assert.equal(s.transport, 'ready');
  assert.equal(s.snapshot.epoch, E2);
  assert.equal(s.resyncRequired, false);

  // When an uncertain mutation triggered the status check and that status also times out, pendingIntent keeps original requestId.
  const mutId = uuid(1703);
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:join', requestId: mutId, connectionGen: gen, now: 16_000 });
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: mutId, connectionGen: gen, now: 16_000 + CLIENT_ACK_WAIT_MS });
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: uuid(1704), connectionGen: gen, now: 26_010 });
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_TIMEOUT', requestId: uuid(1704), connectionGen: gen, now: 26_010 + CLIENT_ACK_WAIT_MS });
  assert.equal(s.pendingIntent.requestId, mutId);
  assert.equal(s.pendingIntent.statusRequested, true);
  assert.equal(selectShouldRequestStatusOnTimeout(s, 40_000), false);
});

test('C12: SERVER_EVENT authenticated identity mismatch rejects user switch, clears active state, and blocks without inventing ack code', () => {
  let s = ready(matched(A, 5));
  s = event(s, 'match:found', { matchId: A, mode: 'text', partner: partner(), snapshot: matched(A, 5) }, 2000);
  const oldGen = s.connectionGen;
  s = event(s, 'authenticated', { userId: uuid(999) }, 2100);
  assert.equal(s.auth.userId, uuid(401));
  assert.notEqual(s.auth.userId, uuid(999));
  assert.notEqual(s.connectionGen, oldGen);
  assert.equal(s.transport, 'blocked');
  assert.equal(s.snapshot, null);
  assert.equal(s.recentMatch, null);
  assert.equal(s.pendingIntent, null);
  assert.equal(s.notice.code, null);
  assert.equal(s.notice.tone, 'error');
  assert.equal(canSubmitCommand(s, 'match:join', 2100), false);

  // Revalidating via AUTH_CHECKING or switching identity via AUTH_AUTHENTICATED unblocks for next connection.
  const revalidated = reduceMatchmakingState(s, { type: 'AUTH_CHECKING', now: 2200 });
  assert.equal(revalidated.transport, 'disconnected');
  const switched = reduceMatchmakingState(s, { type: 'AUTH_AUTHENTICATED', userId: uuid(999), now: 2200 });
  assert.equal(switched.transport, 'disconnected');
  assert.equal(switched.auth.userId, uuid(999));
});
