import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACK_CODES,
  ACK_DEFINITIONS,
  CLIENT_ACK_WAIT_MS,
  CLIENT_EVENTS,
  MAX_PAYLOAD_BYTES,
  REPORT_CATEGORIES,
  REPORT_WINDOW_MS,
  SERVER_EVENTS,
  SERVER_LEDGER_TTL_MS,
  buildClientRequest,
  classifyAckCode,
  classifyHealthResponse,
  createRequestId,
  parseAcknowledgement,
  parseServerEvent,
  parseSnapshot
} from '../src/matchmaking/protocol.js';
import {
  canRetryPendingMutation,
  canSubmitCommand,
  createInitialMatchmakingState,
  reduceMatchmakingState,
  selectRecentSafetyContext,
  selectNeedsStatusSync,
  selectSafetyWindowRemainingMs,
  selectSearchRemainingMs,
  selectShouldRequestStatusOnTimeout,
  selectViewMode
} from '../src/matchmaking/state.js';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const EPOCH_1 = uuid(101);
const EPOCH_2 = uuid(102);
const EPOCH_OLD = uuid(100);
const SEARCH_1 = uuid(201);
const SEARCH_2 = uuid(202);
const MATCH_1 = uuid(301);
const MATCH_2 = uuid(302);
const REPORT_1 = uuid(401);
const USER_1 = uuid(501);
const USER_2 = uuid(502);

function snap({
  epoch = EPOCH_1,
  revision = 0,
  state = 'IDLE',
  ownership = 'none',
  availability = 'READY',
  search = null,
  match = null
} = {}) {
  return { epoch, revision, state, ownership, availability, search, match };
}

function partnerObj() {
  return { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true };
}

function ackEnvelope({
  requestId = uuid(901),
  ok = true,
  code = 'STATE',
  message = ACK_DEFINITIONS[code]?.message ?? 'OK',
  snapshot = null,
  reportId = null,
  retryAfterMs = null
} = {}) {
  return { requestId, ok, code, message, snapshot, reportId, retryAfterMs };
}

function readyState(initialSnapshot = snap(), { userId = USER_1, now = 1000 } = {}) {
  let s = createInitialMatchmakingState();
  s = reduceMatchmakingState(s, { type: 'AUTH_AUTHENTICATED', userId, now });
  s = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now });
  s = reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: 'authenticated', payload: { userId }, connectionGen: s.connectionGen, now });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: initialSnapshot },
    connectionGen: s.connectionGen,
    now
  });
  return s;
}

test('1. All seven client events, seven server events, seven categories, CSPRNG UUIDv4, and strict schema rejection', () => {
  assert.deepEqual(CLIENT_EVENTS, [
    'match:join', 'match:cancel', 'match:skip', 'match:leave', 'match:status', 'safety:block', 'safety:report', 'chat:send'
  ]);
  assert.deepEqual(SERVER_EVENTS, [
    'authenticated', 'match:state', 'match:queued', 'match:found', 'match:ended', 'match:timeout', 'safety:confirmed', 'chat:message'
  ]);
  assert.deepEqual(REPORT_CATEGORIES, [
    'spam', 'harassment', 'hate_or_discrimination', 'sexual_content', 'threat_or_safety', 'suspected_underage', 'other'
  ]);

  const generated = createRequestId();
  assert.match(generated, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.throws(() => createRequestId({}), /unavailable/);

  // Fallback getRandomValues branch also generates compliant RFC 4122 v4 lowercase UUIDs.
  const seededCrypto = { getRandomValues(arr) { arr.fill(0xab); return arr; } };
  const fromGetRandom = createRequestId(seededCrypto);
  assert.match(fromGetRandom, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const join = buildClientRequest('match:join', { requestId: uuid(1), epoch: EPOCH_1, knownRevision: 0 });
  assert.deepEqual(join.payload, { requestId: uuid(1), epoch: EPOCH_1, knownRevision: 0 });
  assert.equal(Object.isFrozen(join.payload), true);

  const cancel = buildClientRequest('match:cancel', { requestId: uuid(2), epoch: EPOCH_1, knownRevision: 1, searchId: SEARCH_1 });
  assert.deepEqual(cancel.payload, { requestId: uuid(2), epoch: EPOCH_1, knownRevision: 1, searchId: SEARCH_1 });

  const skip = buildClientRequest('match:skip', { requestId: uuid(3), epoch: EPOCH_1, knownRevision: 2, matchId: MATCH_1 });
  assert.deepEqual(skip.payload, { requestId: uuid(3), epoch: EPOCH_1, knownRevision: 2, matchId: MATCH_1 });

  const leaveSearch = buildClientRequest('match:leave', { requestId: uuid(4), epoch: EPOCH_1, knownRevision: 3, searchId: SEARCH_1, matchId: null });
  assert.deepEqual(leaveSearch.payload, { requestId: uuid(4), epoch: EPOCH_1, knownRevision: 3, searchId: SEARCH_1, matchId: null });

  const leaveMatch = buildClientRequest('match:leave', { requestId: uuid(5), epoch: EPOCH_1, knownRevision: 4, searchId: null, matchId: MATCH_1 });
  assert.deepEqual(leaveMatch.payload, { requestId: uuid(5), epoch: EPOCH_1, knownRevision: 4, searchId: null, matchId: MATCH_1 });

  const leaveNulls = buildClientRequest('match:leave', { requestId: uuid(6), epoch: EPOCH_1, knownRevision: 0, searchId: null, matchId: null });
  assert.deepEqual(leaveNulls.payload, { requestId: uuid(6), epoch: EPOCH_1, knownRevision: 0, searchId: null, matchId: null });

  const statusNullEpoch = buildClientRequest('match:status', { requestId: uuid(7), epoch: null });
  assert.deepEqual(statusNullEpoch.payload, { requestId: uuid(7), epoch: null });
  assert.equal('knownRevision' in statusNullEpoch.payload, false);

  const block = buildClientRequest('safety:block', { requestId: uuid(8), epoch: EPOCH_1, knownRevision: 5, matchId: MATCH_1 });
  assert.deepEqual(block.payload, { requestId: uuid(8), epoch: EPOCH_1, knownRevision: 5, matchId: MATCH_1 });

  const report = buildClientRequest('safety:report', { requestId: uuid(9), epoch: EPOCH_1, knownRevision: 5, matchId: MATCH_1, category: 'suspected_underage' });
  assert.deepEqual(report.payload, { requestId: uuid(9), epoch: EPOCH_1, knownRevision: 5, matchId: MATCH_1, category: 'suspected_underage' });

  // Reject adversarial fields, both-non-null match:leave, knownRevision on status, prototype pollution, getters, invalid categories.
  assert.throws(() => buildClientRequest('match:status', { requestId: uuid(1), epoch: EPOCH_1, knownRevision: 0 }));
  assert.throws(() => buildClientRequest('match:leave', { requestId: uuid(1), epoch: EPOCH_1, knownRevision: 0, searchId: SEARCH_1, matchId: MATCH_1 }));
  assert.throws(() => buildClientRequest('match:join', { requestId: uuid(1), epoch: EPOCH_1, knownRevision: 0, userId: USER_1 }));
  assert.throws(() => buildClientRequest('match:join', { requestId: uuid(1), epoch: EPOCH_1, knownRevision: 0, partnerId: USER_2 }));
  assert.throws(() => buildClientRequest('match:join', { requestId: uuid(1), epoch: EPOCH_1, knownRevision: 0, socketId: 'abc' }));
  assert.throws(() => buildClientRequest('match:join', { requestId: uuid(1), epoch: EPOCH_1, knownRevision: 0, room: 'match:1' }));
  assert.throws(() => buildClientRequest('match:join', { requestId: uuid(1), epoch: EPOCH_1, knownRevision: -1 }));
  assert.throws(() => buildClientRequest('safety:report', { requestId: uuid(1), epoch: EPOCH_1, knownRevision: 0, matchId: MATCH_1, category: 'bogus' }));
  assert.throws(() => buildClientRequest('unknown:event', {}));

  const withProto = JSON.parse(`{"requestId":"${uuid(1)}","epoch":"${EPOCH_1}","knownRevision":0,"__proto__":{"polluted":true}}`);
  assert.throws(() => buildClientRequest('match:join', withProto));
  const withGetter = Object.defineProperty({ requestId: uuid(1), epoch: EPOCH_1 }, 'knownRevision', { enumerable: true, get: () => 0 });
  assert.throws(() => buildClientRequest('match:join', withGetter));

  // Health classification detects disabled Phase 0 vs enabled Phase 1 cleanly.
  assert.deepEqual(classifyHealthResponse({ ok: true, service: 'chatzy-api' }), { reachable: true, enabled: false, availability: null });
  assert.deepEqual(classifyHealthResponse({ ok: true, service: 'chatzy-api', availability: 'RECOVERING' }), { reachable: true, enabled: true, availability: 'RECOVERING' });
  assert.deepEqual(classifyHealthResponse({ ok: false }), { reachable: false, enabled: null, availability: null });
});

test('2. All 37 acknowledgement codes and invariant envelope enforcement', () => {
  assert.equal(ACK_CODES.length, 37);
  assert.equal(new Set(ACK_CODES).size, 37);

  const expectedSuccess = new Set([
    'JOINED', 'ALREADY_QUEUED', 'CANCELLED', 'ALREADY_CANCELLED',
    'SKIPPED', 'LEFT', 'ALREADY_ENDED', 'STATE',
    'BLOCKED', 'BLOCK_ALREADY_EXISTS', 'REPORTED', 'DUPLICATE_REPORT',
    'MESSAGE_SENT'
  ]);
  assert.equal(expectedSuccess.size, 13);

  for (const code of ACK_CODES) {
    const ok = expectedSuccess.has(code);
    const meta = classifyAckCode(code);
    assert.ok(meta, `Missing metadata for ${code}`);
    assert.equal(meta.ok, ok);

    const parsed = parseAcknowledgement(ackEnvelope({
      requestId: uuid(77),
      ok,
      code,
      reportId: ['REPORTED', 'DUPLICATE_REPORT'].includes(code) ? REPORT_1 : null,
      retryAfterMs: ['BUSY', 'RATE_LIMIT_EXCEEDED', 'SKIP_COOLDOWN'].includes(code) ? 2000 : null
    }));
    assert.equal(parsed.code, code);
    assert.equal(parsed.ok, ok);
    assert.equal(parsed.message, ACK_DEFINITIONS[code].message);

    // Mismatched ok/code rejected.
    assert.throws(() => parseAcknowledgement(ackEnvelope({
      ok: !ok,
      code,
      reportId: ['REPORTED', 'DUPLICATE_REPORT'].includes(code) ? REPORT_1 : null,
      retryAfterMs: ['BUSY', 'RATE_LIMIT_EXCEEDED', 'SKIP_COOLDOWN'].includes(code) ? 2000 : null
    })));
  }

  // Missing required reportId/retryAfterMs or extraneous fields rejected.
  assert.throws(() => parseAcknowledgement(ackEnvelope({ ok: true, code: 'REPORTED', reportId: null })));
  assert.throws(() => parseAcknowledgement(ackEnvelope({ ok: true, code: 'JOINED', reportId: REPORT_1 })));
  assert.throws(() => parseAcknowledgement(ackEnvelope({ ok: false, code: 'SKIP_COOLDOWN', retryAfterMs: null })));
  assert.throws(() => parseAcknowledgement(ackEnvelope({ ok: false, code: 'INVALID_PAYLOAD', retryAfterMs: 500 })));
  assert.throws(() => parseAcknowledgement({ ...ackEnvelope(), userId: USER_1 }));
  assert.equal(classifyAckCode('NON_EXISTENT'), null);
});

test('3. Valid and invalid snapshot projections and server-event consistency', () => {
  const validQueued = parseSnapshot(snap({
    revision: 2,
    state: 'QUEUED',
    ownership: 'self',
    search: { searchId: SEARCH_1, deadlineAt: 130_000 }
  }));
  assert.equal(validQueued.search.searchId, SEARCH_1);

  const validOtherRedacted = parseSnapshot(snap({
    revision: 3,
    state: 'MATCHED',
    ownership: 'other',
    match: null,
    search: null
  }));
  assert.equal(validOtherRedacted.ownership, 'other');

  // Invalid snapshots: non-redacted other, missing search/match for self, leaked PII, OFFLINE with owner, QUEUED with ownership none.
  assert.throws(() => parseSnapshot(snap({ state: 'MATCHED', ownership: 'other', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } })));
  assert.throws(() => parseSnapshot(snap({ state: 'QUEUED', ownership: 'self', search: null })));
  assert.throws(() => parseSnapshot(snap({ state: 'MATCHED', ownership: 'self', match: null })));
  assert.throws(() => parseSnapshot(snap({ state: 'IDLE', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 10 } })));
  assert.throws(() => parseSnapshot(snap({ state: 'QUEUED', ownership: 'none', search: { searchId: SEARCH_1, deadlineAt: 10 } })));
  assert.throws(() => parseSnapshot(snap({ state: 'OFFLINE', ownership: 'self' })));
  assert.throws(() => parseSnapshot(snap({ state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'video', partner: partnerObj() } })));
  assert.throws(() => parseSnapshot(snap({
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_1, mode: 'text', partner: { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true, email: 'leak@college.test' } }
  })));

  // Server event validation rejects mismatched reportWindowEndsAt or oversize payload.
  assert.throws(() => parseServerEvent('match:ended', {
    matchId: MATCH_1,
    reason: 'partner_left',
    endedAt: 5000,
    reportWindowEndsAt: 5000 + REPORT_WINDOW_MS - 1,
    snapshot: snap({ revision: 4, state: 'IDLE', ownership: 'self' })
  }));
  const hugeMsg = 'x'.repeat(MAX_PAYLOAD_BYTES);
  assert.throws(() => parseServerEvent('authenticated', { userId: hugeMsg }));
});

test('4–7. Same-epoch revision advance, equal-revision identical vs conflict, old-revision & old-epoch rejection', () => {
  let s = readyState(snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'none' }), { now: 1000 });
  const gen = s.connectionGen;

  // Test 4: Same-epoch higher revision advances state cleanly.
  const qSnap = snap({
    epoch: EPOCH_1,
    revision: 6,
    state: 'QUEUED',
    ownership: 'self',
    search: { searchId: SEARCH_1, deadlineAt: 121_000 }
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:queued',
    payload: { searchId: SEARCH_1, deadlineAt: 121_000, snapshot: qSnap },
    connectionGen: gen,
    now: 1000
  });
  assert.equal(s.snapshot.revision, 6);
  assert.equal(s.snapshot.state, 'QUEUED');

  // Test 5a: Identical projection at equal revision (e.g., match:found + match:state at rev 7) succeeds without conflict.
  const mSnap = snap({
    epoch: EPOCH_1,
    revision: 7,
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() }
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: mSnap },
    connectionGen: gen,
    now: 2000
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: mSnap },
    connectionGen: gen,
    now: 2000
  });
  assert.equal(s.snapshot.revision, 7);
  assert.equal(s.metrics.epochConflictDetected, false);

  // Test 5b: Conflicting projection at equal revision (rev 7 claiming IDLE) is rejected safely.
  const staleBefore = s.metrics.ignoredStaleUpdates;
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 7, state: 'IDLE', ownership: 'none' }) },
    connectionGen: gen,
    now: 2001
  });
  assert.equal(s.snapshot.state, 'MATCHED');
  assert.equal(s.snapshot.match.matchId, MATCH_1);
  assert.equal(s.metrics.epochConflictDetected, true);
  assert.ok(s.metrics.ignoredStaleUpdates > staleBefore);

  // Test 6: Old-revision notification & old-revision ack cannot roll back revision 7.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:queued',
    payload: { searchId: SEARCH_1, deadlineAt: 121_000, snapshot: qSnap },
    connectionGen: gen,
    now: 2002
  });
  assert.equal(s.snapshot.revision, 7);
  assert.equal(s.snapshot.state, 'MATCHED');

  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:cancel',
    ack: ackEnvelope({ requestId: uuid(902), ok: true, code: 'CANCELLED', snapshot: snap({ epoch: EPOCH_1, revision: 4, state: 'IDLE' }) }),
    connectionGen: gen,
    now: 2003
  });
  assert.equal(s.snapshot.revision, 7);
  assert.equal(s.snapshot.state, 'MATCHED');

  // Test 7: Old/foreign epoch in notification or non-status ack is rejected.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_OLD, revision: 99, state: 'IDLE' }) },
    connectionGen: gen,
    now: 2004
  });
  assert.equal(s.snapshot.epoch, EPOCH_1);
  assert.equal(s.snapshot.revision, 7);

  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:join',
    ack: ackEnvelope({ requestId: uuid(903), ok: true, code: 'JOINED', snapshot: snap({ epoch: EPOCH_2, revision: 1, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_2, deadlineAt: 200_000 } }) }),
    connectionGen: gen,
    now: 2005
  });
  assert.equal(s.snapshot.epoch, EPOCH_1);
  assert.equal(s.snapshot.revision, 7);
});

test('8. New epoch accepted ONLY via fresh initialized connection or authoritative match:status / STALE_EPOCH sync', () => {
  let s = readyState(snap({ epoch: EPOCH_1, revision: 10, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } }), { now: 1000 });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: s.snapshot },
    connectionGen: s.connectionGen,
    now: 1000
  });
  assert.equal(s.recentMatch.matchId, MATCH_1);

  // Via explicit STATUS_SYNC_START -> match:status STATE ack carrying new epoch resets baseline and clears old recentMatch.
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: uuid(800), connectionGen: s.connectionGen, now: 2000 });
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:status',
    ack: ackEnvelope({ requestId: uuid(800), ok: true, code: 'STATE', snapshot: snap({ epoch: EPOCH_2, revision: 0, state: 'IDLE', ownership: 'none' }) }),
    connectionGen: s.connectionGen,
    now: 2050
  });
  assert.equal(s.snapshot.epoch, EPOCH_2);
  assert.equal(s.snapshot.revision, 0);
  assert.equal(s.recentMatch, null);

  // Also works via fresh SOCKET_CONNECTING -> match:state with new epoch.
  s = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now: 3000 });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: uuid(103), revision: 0, state: 'IDLE', ownership: 'none' }) },
    connectionGen: s.connectionGen,
    now: 3010
  });
  assert.equal(s.snapshot.epoch, uuid(103));
  assert.equal(s.transport, 'ready');
});

test('9–10. Delayed match:found after newer termination & delayed match:ended after newer match begins', () => {
  let s = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE' }), { now: 1000 });
  const gen = s.connectionGen;

  // Match 1 found (rev 2) then ended (rev 3) -> moved to IDLE / new Match 2 (rev 5).
  const m1Snap = snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: m1Snap },
    connectionGen: gen, now: 1000
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'left', endedAt: 1500, reportWindowEndsAt: 1500 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' }) },
    connectionGen: gen, now: 1500
  });
  assert.equal(s.snapshot.state, 'IDLE');
  assert.equal(s.recentMatch.matchId, MATCH_1);

  // Test 9: Delayed match:found (rev 2) cannot overwrite newer ended IDLE (rev 3).
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: m1Snap },
    connectionGen: gen, now: 1600
  });
  assert.equal(s.snapshot.revision, 3);
  assert.equal(s.snapshot.state, 'IDLE');

  // Begin Match 2 at rev 5.
  const m2Snap = snap({ epoch: EPOCH_1, revision: 5, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_2, mode: 'text', partner: partnerObj() } });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:found',
    payload: { matchId: MATCH_2, mode: 'text', partner: partnerObj(), snapshot: m2Snap },
    connectionGen: gen, now: 2000
  });
  assert.equal(s.recentMatch.matchId, MATCH_2);
  assert.equal(s.recentMatch.status, 'active');

  // Test 10: Delayed match:ended for Match 1 (at old rev 3 or even forged rev 5) cannot end Match 2 or corrupt its context.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'partner_left', endedAt: 1800, reportWindowEndsAt: 1800 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' }) },
    connectionGen: gen, now: 2100
  });
  assert.equal(s.snapshot.state, 'MATCHED');
  assert.equal(s.snapshot.match.matchId, MATCH_2);
  assert.equal(s.recentMatch.matchId, MATCH_2);
  assert.equal(s.recentMatch.status, 'active');
});

test('11–13 & 15. Lost ack 10s uncertainty, single same-requestId retry, connectionGen isolation, and pre-ack join cancellation', () => {
  let s = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }), { now: 1000 });
  const gen1 = s.connectionGen;
  const joinReqId = uuid(601);

  // Start match:join. Duplicate normal submit is blocked; pre-ack match:leave IS allowed.
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:join', requestId: joinReqId, connectionGen: gen1, now: 1000 });
  assert.equal(s.pendingIntent.requestId, joinReqId);
  assert.equal(s.pendingIntent.phase, 'sending');
  assert.equal(canSubmitCommand(s, 'match:join', 1100), false);
  assert.equal(canSubmitCommand(s, 'match:leave', 1100), true);

  // Test 15: Pre-ack join cancellation sends match:leave with { searchId: null, matchId: null }.
  const preCancelState = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:leave', requestId: uuid(602), connectionGen: gen1, now: 1200 });
  assert.equal(preCancelState.pendingIntent, s.pendingIntent, 'Cleanup cannot overwrite the original Join.');
  assert.equal(preCancelState.cleanupIntent.event, 'match:leave');
  assert.deepEqual(preCancelState.cleanupIntent.payload, {
    requestId: uuid(602), epoch: EPOCH_1, knownRevision: 1, searchId: null, matchId: null
  });
  // Secondary tab must NEVER use pre-ack leave bypass.
  const secondaryTab = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'other' }), { now: 1000 });
  assert.equal(canSubmitCommand(secondaryTab, 'match:leave', 1100), false);

  // Test 11: 10 seconds without ack -> phase: 'uncertain', triggers status check, no retry until 10s, retry ineligible before 10s.
  assert.equal(canRetryPendingMutation(s, 10_999), false);
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: joinReqId, connectionGen: gen1, now: 10_999 });
  assert.equal(s.pendingIntent.phase, 'sending'); // 9999 ms elapsed < 10000 ms

  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: joinReqId, connectionGen: gen1, now: 1000 + CLIENT_ACK_WAIT_MS });
  assert.equal(s.pendingIntent.phase, 'uncertain');
  assert.equal(s.snapshot.state, 'IDLE');
  assert.equal(selectShouldRequestStatusOnTimeout(s, 1000 + CLIENT_ACK_WAIT_MS), true);
  assert.equal(canRetryPendingMutation(s, 1000 + CLIENT_ACK_WAIT_MS), true);

  // Triggering status sync keeps original uncertain pendingIntent untouched.
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: uuid(603), connectionGen: gen1, now: 11_050 });
  assert.equal(s.pendingIntent.requestId, joinReqId);
  assert.equal(selectShouldRequestStatusOnTimeout(s, 11_050), false);

  // Test 12: One retry keeps EXACT original requestId and payload, cannot retry twice, cannot retry after 120s ledger TTL.
  const originalPayload = s.pendingIntent.payload;
  s = reduceMatchmakingState(s, { type: 'CMD_RETRY', connectionGen: gen1, now: 11_100 });
  assert.equal(s.pendingIntent.requestId, joinReqId);
  assert.strictEqual(s.pendingIntent.payload, originalPayload);
  assert.equal(s.pendingIntent.retryUsed, true);
  assert.equal(s.pendingIntent.phase, 'sending');

  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: joinReqId, connectionGen: gen1, now: 21_100 });
  assert.equal(canRetryPendingMutation(s, 21_100), false); // retryUsed is already true

  // Also test 120s ledger expiry boundary on an unretried uncertain command.
  let sTtl = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE' }), { now: 1000 });
  sTtl = reduceMatchmakingState(sTtl, { type: 'CMD_START', event: 'match:join', requestId: uuid(604), connectionGen: sTtl.connectionGen, now: 1000 });
  sTtl = reduceMatchmakingState(sTtl, { type: 'CMD_ACK_TIMEOUT_10S', requestId: uuid(604), connectionGen: sTtl.connectionGen, now: 11_000 });
  assert.equal(canRetryPendingMutation(sTtl, 1000 + SERVER_LEDGER_TTL_MS - 1), true);
  assert.equal(canRetryPendingMutation(sTtl, 1000 + SERVER_LEDGER_TTL_MS), false);

  // Test 13: New connection generation discards callbacks/acks from previous connectionGen.
  const afterReconnect = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now: 22_000 });
  assert.equal(afterReconnect.connectionGen, gen1 + 1);
  assert.equal(afterReconnect.pendingIntent, null);
  assert.equal(canRetryPendingMutation(afterReconnect, 22_000), false);

  const staleGenResult = reduceMatchmakingState(afterReconnect, {
    type: 'ACK_RECEIVED',
    event: 'match:join',
    ack: ackEnvelope({
      requestId: joinReqId,
      ok: true,
      code: 'JOINED',
      snapshot: snap({ epoch: EPOCH_1, revision: 9, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 130_000 } })
    }),
    connectionGen: gen1,
    now: 22_100
  });
  assert.equal(staleGenResult.snapshot, null);
  assert.equal(staleGenResult.metrics.ignoredStaleUpdates, afterReconnect.metrics.ignoredStaleUpdates + 1);
});

test('14, 16, 17. Secondary-tab read-only behavior, server search deadline countdown, and skip cooldown/RECOVERING', () => {
  // Test 14: Secondary tab sees ownership: 'other', null search/match, cannot mutate queue/safety.
  const other = readyState(snap({ epoch: EPOCH_1, revision: 4, state: 'MATCHED', ownership: 'other' }), { now: 1000 });
  assert.equal(selectViewMode(other, 1000), 'other_owner');
  for (const ev of ['match:join', 'match:cancel', 'match:skip', 'match:leave', 'safety:block', 'safety:report']) {
    assert.equal(canSubmitCommand(other, ev, 1000), false);
  }
  assert.equal(canSubmitCommand(other, 'match:status', 1000), true);

  // Test 16: Search countdown derives from original server deadlineAt, clamped >= 0.
  const q = readyState(snap({
    epoch: EPOCH_1,
    revision: 2,
    state: 'QUEUED',
    ownership: 'self',
    search: { searchId: SEARCH_1, deadlineAt: 125_000 }
  }), { now: 5000 });
  assert.equal(selectViewMode(q, 5000), 'queued');
  assert.equal(selectSearchRemainingMs(q, 5000), 120_000);
  assert.equal(selectSearchRemainingMs(q, 124_999), 1);
  assert.equal(selectSearchRemainingMs(q, 125_000), 0);
  assert.equal(selectSearchRemainingMs(q, 150_000), 0);

  // Test 17: Skip cooldown keeps match active & enforces retryAfterMs until deadline elapses; RECOVERING disables skip.
  let matched = readyState(snap({
    epoch: EPOCH_1,
    revision: 5,
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() }
  }), { now: 10_000 });
  matched = reduceMatchmakingState(matched, { type: 'CMD_START', event: 'match:skip', requestId: uuid(701), connectionGen: matched.connectionGen, now: 10_000 });
  matched = reduceMatchmakingState(matched, {
    type: 'ACK_RECEIVED',
    event: 'match:skip',
    ack: ackEnvelope({
      requestId: uuid(701),
      ok: false,
      code: 'SKIP_COOLDOWN',
      snapshot: matched.snapshot,
      retryAfterMs: 2000
    }),
    connectionGen: matched.connectionGen,
    now: 10_050
  });
  assert.equal(matched.snapshot.state, 'MATCHED');
  assert.equal(matched.cooldowns.skipUntil, 12_050);
  assert.equal(canSubmitCommand(matched, 'match:skip', 12_049), false);
  assert.equal(canSubmitCommand(matched, 'match:skip', 12_050), true);

  // While RECOVERING, skip/join disabled until READY.
  const recovering = reduceMatchmakingState(matched, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ ...matched.snapshot, revision: 6, availability: 'RECOVERING' }) },
    connectionGen: matched.connectionGen,
    now: 12_500
  });
  assert.equal(recovering.snapshot.availability, 'RECOVERING');
  assert.equal(canSubmitCommand(recovering, 'match:skip', 12_500), false);
});

test('18–20. Exact 24h recent-match expiry, logout 500 preserving auth without match restoration, and lost match:ended', () => {
  // Test 18: Server endedAt + 86,400,000 expires strictly at boundary now >= reportWindowEndsAt.
  const endedAt = 1_700_000_000_000;
  const deadline = endedAt + REPORT_WINDOW_MS;
  let s = readyState(snap({
    epoch: EPOCH_1,
    revision: 8,
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() }
  }), { now: endedAt - 5000 });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: s.snapshot },
    connectionGen: s.connectionGen,
    now: endedAt - 5000
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:ended',
    payload: {
      matchId: MATCH_1,
      reason: 'partner_left',
      endedAt,
      reportWindowEndsAt: deadline,
      snapshot: snap({ epoch: EPOCH_1, revision: 9, state: 'IDLE', ownership: 'self' })
    },
    connectionGen: s.connectionGen,
    now: endedAt + 500
  });
  assert.equal(selectViewMode(s, deadline - 1), 'ended_idle');
  assert.equal(selectRecentSafetyContext(s, deadline - 1).matchId, MATCH_1);
  assert.equal(selectSafetyWindowRemainingMs(s, deadline - 1), 1);

  // Exact boundary deadline expires private safety reference & ended view immediately.
  assert.equal(selectRecentSafetyContext(s, deadline), null);
  assert.equal(selectSafetyWindowRemainingMs(s, deadline), 0);
  assert.equal(selectViewMode(s, deadline), 'idle');
  assert.equal(canSubmitCommand(s, 'safety:block', deadline), false);
  assert.equal(canSubmitCommand(s, 'safety:report', deadline), false);

  const ticked = reduceMatchmakingState(s, { type: 'TICK_NOW', now: deadline });
  assert.equal(ticked.recentMatch, null);

  // Test 19: Logout attempt clears private reference immediately; HTTP 500 preserves auth without restoring active match.
  let active = readyState(snap({
    epoch: EPOCH_1,
    revision: 12,
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_2, mode: 'text', partner: partnerObj() }
  }), { now: 1000 });
  active = reduceMatchmakingState(active, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_2, mode: 'text', partner: partnerObj(), snapshot: active.snapshot },
    connectionGen: active.connectionGen,
    now: 1000
  });
  active = reduceMatchmakingState(active, { type: 'LOGOUT_REQUESTED', now: 2000 });
  assert.equal(active.recentMatch, null);
  assert.equal(active.loggingOut, true);

  active = reduceMatchmakingState(active, { type: 'LOGOUT_FAILED', message: 'Database unavailable.', now: 2100 });
  assert.equal(active.auth.status, 'authenticated');
  assert.equal(active.auth.userId, USER_1);
  assert.equal(active.loggingOut, false);
  assert.equal(active.recentMatch, null);
  assert.equal(active.snapshot, null); // interrupted active match is never restored
  assert.equal(active.notice.tone, 'error');

  // Test 20: Lost match:ended receipt when state moves to IDLE leaves zero fabricated safety window.
  let lostEnd = readyState(snap({
    epoch: EPOCH_1,
    revision: 20,
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() }
  }), { now: 5000 });
  lostEnd = reduceMatchmakingState(lostEnd, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: lostEnd.snapshot },
    connectionGen: lostEnd.connectionGen,
    now: 5000
  });
  lostEnd = reduceMatchmakingState(lostEnd, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 21, state: 'IDLE', ownership: 'none' }) },
    connectionGen: lostEnd.connectionGen,
    now: 5500
  });
  assert.equal(lostEnd.snapshot.state, 'IDLE');
  assert.equal(lostEnd.recentMatch, null);
  assert.equal(selectRecentSafetyContext(lostEnd, 5500), null);
  assert.equal(canSubmitCommand(lostEnd, 'safety:block', 5500), false);
  assert.equal(canSubmitCommand(lostEnd, 'safety:report', 5500), false);

  // Fatal auth rejection also purges private context & clears active UI.
  let fatal = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE' }), { now: 1000 });
  fatal = reduceMatchmakingState(fatal, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } }) },
    connectionGen: fatal.connectionGen,
    now: 1100
  });
  fatal = reduceMatchmakingState(fatal, {
    type: 'ACK_RECEIVED',
    event: 'safety:report',
    ack: ackEnvelope({ requestId: uuid(888), ok: false, code: 'SESSION_REVOKED' }),
    connectionGen: fatal.connectionGen,
    now: 1200
  });
  assert.equal(fatal.auth.status, 'anonymous');
  assert.equal(fatal.recentMatch, null);
  assert.equal(fatal.snapshot, null);
});

test('21. Review Fix 1: post-disconnect events and acknowledgements from closed generation never restore UI', () => {
  let s = readyState(snap({
    epoch: EPOCH_1,
    revision: 5,
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() }
  }), { now: 1000 });
  const deadGen = s.connectionGen;
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:skip', requestId: uuid(911), connectionGen: deadGen, now: 1050 });

  // Disconnect using current generation invalidates deadGen immediately.
  s = reduceMatchmakingState(s, { type: 'SOCKET_DISCONNECTED', connectionGen: deadGen, now: 1100 });
  assert.equal(s.transport, 'disconnected');
  assert.equal(s.snapshot, null);
  assert.notEqual(s.connectionGen, deadGen);

  // Delayed match:state, match:found, and ACK_RECEIVED carrying deadGen cannot restore READY or MATCHED.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 6, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } }) },
    connectionGen: deadGen,
    now: 1200
  });
  assert.equal(s.transport, 'disconnected');
  assert.equal(s.snapshot, null);

  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: snap({ epoch: EPOCH_1, revision: 7, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } }) },
    connectionGen: deadGen,
    now: 1250
  });
  assert.equal(s.transport, 'disconnected');
  assert.equal(s.recentMatch, null);

  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:skip',
    ack: ackEnvelope({
      requestId: uuid(911),
      ok: true,
      code: 'SKIPPED',
      snapshot: snap({ epoch: EPOCH_1, revision: 8, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 130_000 } })
    }),
    connectionGen: deadGen,
    now: 1300
  });
  assert.equal(s.transport, 'disconnected');
  assert.equal(s.snapshot, null);

  // Even a delayed match:state carrying the bumped connectionGen while still disconnected stays rejected.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 9, state: 'IDLE', ownership: 'none' }) },
    connectionGen: s.connectionGen,
    now: 1350
  });
  assert.equal(s.transport, 'disconnected');
  assert.equal(s.snapshot, null);

  // Phase 0 authentication state stays intact and reconnect initializes fresh baseline cleanly.
  assert.equal(s.auth.status, 'authenticated');
  s = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now: 1400 });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 10, state: 'IDLE', ownership: 'none' }) },
    connectionGen: s.connectionGen,
    now: 1450
  });
  assert.equal(s.transport, 'ready');
  assert.equal(s.snapshot.revision, 10);
});

test('22 & 24. Review Fixes 2 & 4: strict ACK correlation, STALE_EPOCH resync, and restricted epoch sync', () => {
  let s = readyState(snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'none' }), { now: 1000 });
  const gen = s.connectionGen;

  // Unmatched JOINED acknowledgement (no pendingIntent) is ignored.
  const beforeUnmatched = s.metrics.ignoredStaleUpdates;
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:join',
    ack: ackEnvelope({
      requestId: uuid(920),
      ok: true,
      code: 'JOINED',
      snapshot: snap({ epoch: EPOCH_1, revision: 6, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 120_000 } })
    }),
    connectionGen: gen,
    now: 1100
  });
  assert.equal(s.snapshot.revision, 5);
  assert.equal(s.snapshot.state, 'IDLE');
  assert.equal(s.metrics.ignoredStaleUpdates, beforeUnmatched + 1);

  // Unmatched STATE & STALE_EPOCH acknowledgements cannot switch server epoch.
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:status',
    ack: ackEnvelope({ requestId: uuid(921), ok: true, code: 'STATE', snapshot: snap({ epoch: EPOCH_2, revision: 0, state: 'IDLE' }) }),
    connectionGen: gen,
    now: 1150
  });
  assert.equal(s.snapshot.epoch, EPOCH_1);

  // Command type mismatch (pending match:join vs ACK_RECEIVED with event: match:skip and join requestId) is rejected.
  const joinId = uuid(922);
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:join', requestId: joinId, connectionGen: gen, now: 1200 });
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:skip',
    ack: ackEnvelope({
      requestId: joinId,
      ok: true,
      code: 'SKIPPED',
      snapshot: snap({ epoch: EPOCH_1, revision: 7, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 125_000 } })
    }),
    connectionGen: gen,
    now: 1250
  });
  assert.equal(s.pendingIntent.requestId, joinId);
  assert.equal(s.snapshot.revision, 5);

  // Correlated STALE_EPOCH mutation ack triggers safe resync rather than blindly adopting EPOCH_2.
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:join',
    ack: ackEnvelope({
      requestId: joinId,
      ok: false,
      code: 'STALE_EPOCH',
      snapshot: snap({ epoch: EPOCH_2, revision: 3, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_2, deadlineAt: 200_000 } })
    }),
    connectionGen: gen,
    now: 1300
  });
  assert.equal(s.snapshot, null); // untrusted stale-epoch snapshot discarded, EPOCH_2 not adopted
  assert.equal(s.transport, 'authenticated');
  assert.equal(s.pendingIntent, null);
  assert.equal(s.resyncRequired, true);
  assert.equal(selectNeedsStatusSync(s), true);
  assert.equal(canSubmitCommand(s, 'match:join', 1350), false);
  assert.equal(canSubmitCommand(s, 'match:status', 1350), true);

  // Fix 4: While STATUS_SYNC_START is pending, an unrelated match:state notification CANNOT switch epoch.
  const syncId = uuid(923);
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: syncId, connectionGen: gen, now: 1400 });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_2, revision: 1, state: 'IDLE' }) },
    connectionGen: gen,
    now: 1450
  });
  assert.equal(s.snapshot, null);

  // Only the correlated match:status STATE ack adopts EPOCH_2 cleanly and clears resyncRequired.
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:status',
    ack: ackEnvelope({
      requestId: syncId,
      ok: true,
      code: 'STATE',
      snapshot: snap({ epoch: EPOCH_2, revision: 0, state: 'IDLE', ownership: 'none' })
    }),
    connectionGen: gen,
    now: 1500
  });
  assert.equal(s.snapshot.epoch, EPOCH_2);
  assert.equal(s.snapshot.revision, 0);
  assert.equal(s.resyncRequired, false);
  assert.equal(selectNeedsStatusSync(s), false);
  assert.equal(canSubmitCommand(s, 'match:join', 1550), true);

  // Correlated older-revision ack settles pendingIntent without rolling back a newer snapshot.
  const cancelReqId = uuid(924);
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_2, revision: 3, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 130_000 } }) },
    connectionGen: gen,
    now: 1600
  });
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:cancel', requestId: cancelReqId, connectionGen: gen, now: 1650 });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: {
      matchId: MATCH_1,
      mode: 'text',
      partner: partnerObj(),
      snapshot: snap({ epoch: EPOCH_2, revision: 5, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } })
    },
    connectionGen: gen,
    now: 1700
  });
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:cancel',
    ack: ackEnvelope({ requestId: cancelReqId, ok: true, code: 'CANCELLED', snapshot: snap({ epoch: EPOCH_2, revision: 4, state: 'IDLE', ownership: 'none' }) }),
    connectionGen: gen,
    now: 1750
  });
  assert.equal(s.pendingIntent, null);
  assert.equal(s.snapshot.revision, 5);
  assert.equal(s.snapshot.state, 'MATCHED');
});

test('23. Review Fix 3: mismatched resource notifications rejected & missed match:found updates safely without window fabrication', () => {
  // Exact reproduction: active Match B at rev 5 rejects match:ended naming Match A (both lower rev 3 and higher rev 6).
  let s = readyState(snap({
    epoch: EPOCH_1,
    revision: 5,
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_2, mode: 'text', partner: partnerObj() }
  }), { now: 1000 });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_2, mode: 'text', partner: partnerObj(), snapshot: s.snapshot },
    connectionGen: s.connectionGen,
    now: 1000
  });

  // Lower rev 3 historical Match A ending: rejected.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'partner_left', endedAt: 500, reportWindowEndsAt: 500 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' }) },
    connectionGen: s.connectionGen,
    now: 1100
  });
  assert.equal(s.snapshot.state, 'MATCHED');
  assert.equal(s.snapshot.match.matchId, MATCH_2);

  // Higher rev 6 forged/mismatched Match A ending: ALSO rejected!
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'partner_left', endedAt: 1050, reportWindowEndsAt: 1050 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 6, state: 'IDLE', ownership: 'self' }) },
    connectionGen: s.connectionGen,
    now: 1200
  });
  assert.equal(s.snapshot.revision, 5);
  assert.equal(s.snapshot.state, 'MATCHED');
  assert.equal(s.snapshot.match.matchId, MATCH_2);
  assert.equal(s.recentMatch.matchId, MATCH_2);

  // match:timeout for old SEARCH_1 while MATCHED or while active SEARCH_2 is running cannot clear active state.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:timeout',
    payload: { searchId: SEARCH_1, code: 'SEARCH_TIMEOUT', snapshot: snap({ epoch: EPOCH_1, revision: 7, state: 'IDLE', ownership: 'none' }) },
    connectionGen: s.connectionGen,
    now: 1250
  });
  assert.equal(s.snapshot.state, 'MATCHED');

  let searchActive = readyState(snap({
    epoch: EPOCH_1,
    revision: 4,
    state: 'QUEUED',
    ownership: 'self',
    search: { searchId: SEARCH_2, deadlineAt: 120_000 }
  }), { now: 1000 });
  searchActive = reduceMatchmakingState(searchActive, {
    type: 'SERVER_EVENT',
    event: 'match:timeout',
    payload: { searchId: SEARCH_1, code: 'SEARCH_TIMEOUT', snapshot: snap({ epoch: EPOCH_1, revision: 6, state: 'IDLE', ownership: 'none' }) },
    connectionGen: searchActive.connectionGen,
    now: 1300
  });
  assert.equal(searchActive.snapshot.state, 'QUEUED');
  assert.equal(searchActive.snapshot.search.searchId, SEARCH_2);

  // Missed match:found scenario: client in QUEUED (rev 3, no recentMatch) receives legitimate match:ended(Match B, rev 5).
  let missedFound = readyState(snap({
    epoch: EPOCH_1,
    revision: 3,
    state: 'QUEUED',
    ownership: 'self',
    search: { searchId: SEARCH_2, deadlineAt: 120_000 }
  }), { now: 2000 });
  missedFound = reduceMatchmakingState(missedFound, {
    type: 'SERVER_EVENT',
    event: 'match:ended',
    payload: { matchId: MATCH_2, reason: 'partner_left', endedAt: 2400, reportWindowEndsAt: 2400 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'self' }) },
    connectionGen: missedFound.connectionGen,
    now: 2500
  });
  assert.equal(missedFound.snapshot.state, 'IDLE');
  assert.equal(missedFound.snapshot.revision, 5);
  assert.equal(missedFound.recentMatch, null); // no fabricated ended-match safety window!
});

test('25. Review Fix 5: uncertain status loop prevention, RECOVERING/DRAINING retry block, and stale timeout immunity', () => {
  // Exact 5-step reproduction:
  let s = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }), { now: 1000 });
  const gen = s.connectionGen;
  const joinId = uuid(950);

  // 1. Start match:join
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:join', requestId: joinId, connectionGen: gen, now: 1000 });
  // 2. Reach 10-second acknowledgement deadline
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: joinId, connectionGen: gen, attempt: 0, now: 1000 + CLIENT_ACK_WAIT_MS });
  assert.equal(selectShouldRequestStatusOnTimeout(s, 11_000), true);
  // 3. Issue match:status
  const statusId = uuid(951);
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: statusId, connectionGen: gen, now: 11_050 });
  assert.equal(selectShouldRequestStatusOnTimeout(s, 11_050), false);
  // 4. Receive valid status ack
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:status',
    ack: ackEnvelope({ requestId: statusId, ok: true, code: 'STATE', snapshot: snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }) }),
    connectionGen: gen,
    now: 11_100
  });
  // 5. selectShouldRequestStatusOnTimeout MUST stay false for the already-checked unresolved operation.
  assert.equal(s.pendingIntent.requestId, joinId);
  assert.equal(s.pendingIntent.statusRequested, true);
  assert.equal(selectShouldRequestStatusOnTimeout(s, 11_100), false);
  assert.equal(selectShouldRequestStatusOnTimeout(s, 25_000), false);

  // Must refuse retry while RECOVERING or DRAINING.
  const recovering = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'IDLE', availability: 'RECOVERING' }) },
    connectionGen: gen,
    now: 11_200
  });
  assert.equal(canRetryPendingMutation(recovering, 11_200), false);
  const draining = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'IDLE', availability: 'DRAINING' }) },
    connectionGen: gen,
    now: 11_200
  });
  assert.equal(canRetryPendingMutation(draining, 11_200), false);

  // Perform the one allowed retry (READY); attempt becomes 1, original requestId/payload preserved.
  const originalPayload = s.pendingIntent.payload;
  s = reduceMatchmakingState(s, { type: 'CMD_RETRY', connectionGen: gen, now: 11_300 });
  assert.equal(s.pendingIntent.requestId, joinId);
  assert.strictEqual(s.pendingIntent.payload, originalPayload);
  assert.equal(s.pendingIntent.attempt, 1);
  assert.equal(s.pendingIntent.lastSentAt, 11_300);
  assert.equal(s.pendingIntent.retryUsed, true);
  assert.equal(s.pendingIntent.phase, 'sending');

  // Stale attempt-0 timeout callback cannot revert attempt-1 back to uncertain!
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: joinId, connectionGen: gen, attempt: 0, now: 25_000 });
  assert.equal(s.pendingIntent.phase, 'sending');
  // Omitted attempt (defaults to attempt 0) & premature attempt-1 timeout (<10s since lastSentAt) refuse transition.
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: joinId, connectionGen: gen, now: 25_000 });
  assert.equal(s.pendingIntent.phase, 'sending');
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: joinId, connectionGen: gen, attempt: 1, now: 21_299 });
  assert.equal(s.pendingIntent.phase, 'sending');

  // After completed ack settles, late timeout callback cannot recreate or mark pendingIntent uncertain.
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:join',
    ack: ackEnvelope({
      requestId: joinId,
      ok: true,
      code: 'JOINED',
      snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 140_000 } })
    }),
    connectionGen: gen,
    now: 11_500
  });
  assert.equal(s.pendingIntent, null);
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: joinId, connectionGen: gen, attempt: 1, now: 25_000 });
  assert.equal(s.pendingIntent, null);
});

test('26. Explicit match:leave release from IDLE covers self, none, other, coalesced join leave, and pending exclusivity', () => {
  // Ownership self in IDLE can explicitly release ownership via null searchId & matchId.
  let idleSelf = readyState(snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' }), { now: 1000 });
  assert.equal(canSubmitCommand(idleSelf, 'match:leave', 1000), true);
  idleSelf = reduceMatchmakingState(idleSelf, {
    type: 'CMD_START',
    event: 'match:leave',
    requestId: uuid(1701),
    connectionGen: idleSelf.connectionGen,
    now: 1050
  });
  assert.equal(idleSelf.pendingIntent.event, 'match:leave');
  assert.deepEqual(idleSelf.pendingIntent.payload, {
    requestId: uuid(1701),
    epoch: EPOCH_1,
    knownRevision: 3,
    searchId: null,
    matchId: null
  });
  // Duplicate leave while leave is already pending remains blocked.
  assert.equal(canSubmitCommand(idleSelf, 'match:leave', 1060), false);
  idleSelf = reduceMatchmakingState(idleSelf, {
    type: 'ACK_RECEIVED',
    event: 'match:leave',
    ack: ackEnvelope({
      requestId: uuid(1701),
      ok: true,
      code: 'LEFT',
      snapshot: snap({ epoch: EPOCH_1, revision: 4, state: 'IDLE', ownership: 'none' })
    }),
    connectionGen: idleSelf.connectionGen,
    now: 1100
  });
  assert.equal(idleSelf.snapshot.ownership, 'none');
  assert.equal(idleSelf.pendingIntent, null);

  // Ownership none in IDLE is an authorized equivalent no-op via null searchId & matchId.
  let idleNone = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }), { now: 2000 });
  assert.equal(canSubmitCommand(idleNone, 'match:leave', 2000), true);
  idleNone = reduceMatchmakingState(idleNone, {
    type: 'CMD_START',
    event: 'match:leave',
    requestId: uuid(1702),
    connectionGen: idleNone.connectionGen,
    now: 2050
  });
  assert.deepEqual(idleNone.pendingIntent.payload, {
    requestId: uuid(1702),
    epoch: EPOCH_1,
    knownRevision: 1,
    searchId: null,
    matchId: null
  });

  // Ownership other (secondary tab) can NEVER submit match:leave from IDLE.
  const idleOther = readyState(snap({ epoch: EPOCH_1, revision: 4, state: 'IDLE', ownership: 'other' }), { now: 3000 });
  assert.equal(canSubmitCommand(idleOther, 'match:leave', 3000), false);
  const beforeOther = idleOther.metrics.ignoredStaleUpdates;
  const rejectedOther = reduceMatchmakingState(idleOther, {
    type: 'CMD_START',
    event: 'match:leave',
    requestId: uuid(1703),
    connectionGen: idleOther.connectionGen,
    now: 3050
  });
  assert.equal(rejectedOther.pendingIntent, null);
  assert.equal(rejectedOther.metrics.ignoredStaleUpdates, beforeOther + 1);

  // Coalesced pre-ack join leave continues working while normal pending exclusivity stays enforced for safety writes.
  let joining = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }), { now: 4000 });
  joining = reduceMatchmakingState(joining, { type: 'CMD_START', event: 'match:join', requestId: uuid(1704), connectionGen: joining.connectionGen, now: 4000 });
  assert.equal(canSubmitCommand(joining, 'match:leave', 4010), true);
  joining = reduceMatchmakingState(joining, { type: 'CMD_START', event: 'match:leave', requestId: uuid(1705), connectionGen: joining.connectionGen, now: 4010 });
  assert.equal(joining.pendingIntent.requestId, uuid(1704));
  assert.deepEqual(joining.cleanupIntent.payload, {
    requestId: uuid(1705), epoch: EPOCH_1, knownRevision: 1, searchId: null, matchId: null
  });

  let endedWithSafety = readyState(snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } }), { now: 5000 });
  endedWithSafety = reduceMatchmakingState(endedWithSafety, {
    type: 'SERVER_EVENT', event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: endedWithSafety.snapshot },
    connectionGen: endedWithSafety.connectionGen, now: 5000
  });
  endedWithSafety = reduceMatchmakingState(endedWithSafety, {
    type: 'SERVER_EVENT', event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'left', endedAt: 5100, reportWindowEndsAt: 5100 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' }) },
    connectionGen: endedWithSafety.connectionGen, now: 5100
  });
  endedWithSafety = reduceMatchmakingState(endedWithSafety, { type: 'CMD_START', event: 'safety:block', requestId: uuid(1706), connectionGen: endedWithSafety.connectionGen, now: 5200 });
  assert.equal(canSubmitCommand(endedWithSafety, 'match:leave', 5210), false);
});

test('27. Lost match:join ack reconciles authoritatively before QUEUED and MATCHED without discarding safety writes or accepting stale proofs', () => {
  // Case A: Exact reproduction with match:queued + match:found followed by late timeout and match:status confirmation.
  let s = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }), { now: 1000 });
  const gen = s.connectionGen;
  const joinId = uuid(1801);
  s = reduceMatchmakingState(s, { type: 'CMD_START', event: 'match:join', requestId: joinId, connectionGen: gen, now: 1000 });
  // Ack is dropped; match:queued advances cleanly at rev 2 and settles superseded join.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:queued',
    payload: {
      searchId: SEARCH_1,
      deadlineAt: 121_000,
      snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 121_000 } })
    },
    connectionGen: gen,
    now: 1100
  });
  assert.equal(s.pendingIntent, null);
  assert.equal(canSubmitCommand(s, 'match:cancel', 1100), true);
  assert.equal(canSubmitCommand(s, 'match:leave', 1100), true);

  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: {
      matchId: MATCH_1,
      mode: 'text',
      partner: partnerObj(),
      snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } })
    },
    connectionGen: gen,
    now: 1500
  });
  // Late 10s timeout for superseded joinId is ignored cleanly; match:status confirmation keeps controls unlocked.
  s = reduceMatchmakingState(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: joinId, connectionGen: gen, attempt: 0, now: 11_000 });
  assert.equal(s.pendingIntent, null);
  const statusIdA = uuid(1802);
  s = reduceMatchmakingState(s, { type: 'STATUS_SYNC_START', requestId: statusIdA, connectionGen: gen, now: 11_050 });
  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'match:status',
    ack: ackEnvelope({
      requestId: statusIdA,
      ok: true,
      code: 'STATE',
      snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } })
    }),
    connectionGen: gen,
    now: 11_100
  });
  assert.equal(s.snapshot.state, 'MATCHED');
  assert.equal(s.pendingIntent, null);
  assert.equal(canSubmitCommand(s, 'match:skip', 11_100), true);
  assert.equal(canSubmitCommand(s, 'match:leave', 11_100), true);
  assert.equal(canSubmitCommand(s, 'safety:block', 11_100), true);
  assert.equal(canSubmitCommand(s, 'safety:report', 11_100), true);

  // Case B: Join ack AND match:queued/match:found notifications all lost; reconciled authoritatively via match:status QUEUED.
  let qViaStatus = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }), { now: 1000 });
  const qGen = qViaStatus.connectionGen;
  qViaStatus = reduceMatchmakingState(qViaStatus, { type: 'CMD_START', event: 'match:join', requestId: uuid(1803), connectionGen: qGen, now: 1000 });
  qViaStatus = reduceMatchmakingState(qViaStatus, { type: 'CMD_ACK_TIMEOUT_10S', requestId: uuid(1803), connectionGen: qGen, now: 11_000 });
  assert.equal(qViaStatus.pendingIntent.phase, 'uncertain');
  qViaStatus = reduceMatchmakingState(qViaStatus, { type: 'STATUS_SYNC_START', requestId: uuid(1804), connectionGen: qGen, now: 11_010 });
  qViaStatus = reduceMatchmakingState(qViaStatus, {
    type: 'ACK_RECEIVED',
    event: 'match:status',
    ack: ackEnvelope({
      requestId: uuid(1804),
      ok: true,
      code: 'STATE',
      snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 130_000 } })
    }),
    connectionGen: qGen,
    now: 11_020
  });
  assert.equal(qViaStatus.pendingIntent, null);
  assert.equal(qViaStatus.notice.code, 'STATE'); // did NOT announce unverified JOINED ack
  assert.equal(canSubmitCommand(qViaStatus, 'match:cancel', 11_020), true);
  assert.equal(canSubmitCommand(qViaStatus, 'match:leave', 11_020), true);

  // Case C: Join ack AND notifications lost all the way to MATCHED; reconciled via match:status STATE -> controls usable, no fabricated safety window.
  let mViaStatus = readyState(snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }), { now: 1000 });
  const mGen = mViaStatus.connectionGen;
  mViaStatus = reduceMatchmakingState(mViaStatus, { type: 'CMD_START', event: 'match:join', requestId: uuid(1805), connectionGen: mGen, now: 1000 });
  mViaStatus = reduceMatchmakingState(mViaStatus, { type: 'CMD_ACK_TIMEOUT_10S', requestId: uuid(1805), connectionGen: mGen, now: 11_000 });
  mViaStatus = reduceMatchmakingState(mViaStatus, { type: 'STATUS_SYNC_START', requestId: uuid(1806), connectionGen: mGen, now: 11_010 });
  mViaStatus = reduceMatchmakingState(mViaStatus, {
    type: 'ACK_RECEIVED',
    event: 'match:status',
    ack: ackEnvelope({
      requestId: uuid(1806),
      ok: true,
      code: 'STATE',
      snapshot: snap({ epoch: EPOCH_1, revision: 4, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_2, mode: 'text', partner: partnerObj() } })
    }),
    connectionGen: mGen,
    now: 11_020
  });
  assert.equal(mViaStatus.pendingIntent, null);
  assert.equal(mViaStatus.recentMatch, null);
  assert.equal(mViaStatus.notice.code, 'STATE');
  assert.equal(canSubmitCommand(mViaStatus, 'match:skip', 11_020), true);
  assert.equal(canSubmitCommand(mViaStatus, 'match:leave', 11_020), true);
  assert.equal(canSubmitCommand(mViaStatus, 'safety:block', 11_020), true);
  assert.equal(canSubmitCommand(mViaStatus, 'safety:report', 11_020), true);

  // Negative safeguards:
  // 1) Uncertain safety write is NEVER discarded by a generic match:state or match:status STATE snapshot.
  let pendingSafety = readyState(snap({ epoch: EPOCH_1, revision: 4, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } }), { now: 1000 });
  const sGen = pendingSafety.connectionGen;
  pendingSafety = reduceMatchmakingState(pendingSafety, { type: 'CMD_START', event: 'safety:report', params: { category: 'spam' }, requestId: uuid(1807), connectionGen: sGen, now: 1000 });
  pendingSafety = reduceMatchmakingState(pendingSafety, { type: 'CMD_ACK_TIMEOUT_10S', requestId: uuid(1807), connectionGen: sGen, now: 11_000 });
  pendingSafety = reduceMatchmakingState(pendingSafety, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } }) },
    connectionGen: sGen,
    now: 11_050
  });
  assert.equal(pendingSafety.pendingIntent.event, 'safety:report');
  assert.equal(pendingSafety.pendingIntent.phase, 'uncertain');

  // 2) Other-owned or wrong-generation/foreign-epoch/stale-revision snapshots NEVER clear pending match:join.
  let negativeJoin = readyState(snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'none' }), { now: 1000 });
  const nGen = negativeJoin.connectionGen;
  negativeJoin = reduceMatchmakingState(negativeJoin, { type: 'CMD_START', event: 'match:join', requestId: uuid(1808), connectionGen: nGen, now: 1000 });
  // ownership: 'other'
  negativeJoin = reduceMatchmakingState(negativeJoin, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 6, state: 'QUEUED', ownership: 'other' }) },
    connectionGen: nGen,
    now: 1100
  });
  assert.equal(negativeJoin.pendingIntent.event, 'match:join');
  // stale revision (5 <= knownRevision 5) rejected
  negativeJoin = reduceMatchmakingState(negativeJoin, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } }) },
    connectionGen: nGen,
    now: 1200
  });
  assert.equal(negativeJoin.pendingIntent.event, 'match:join');
  // foreign epoch rejected
  negativeJoin = reduceMatchmakingState(negativeJoin, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_2, revision: 7, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: 140_000 } }) },
    connectionGen: nGen,
    now: 1300
  });
  assert.equal(negativeJoin.pendingIntent.event, 'match:join');
});

test('28. Older-match termination and late safety:confirmed events are fenced against newer live searches at both higher and lower revisions', () => {
  // 1. Match A ends at rev 3; ended reference retained in memory.
  let s = readyState(snap({ epoch: EPOCH_1, revision: 2, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: partnerObj() } }), { now: 1000 });
  const gen = s.connectionGen;
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: partnerObj(), snapshot: s.snapshot },
    connectionGen: gen, now: 1000
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'left', endedAt: 1500, reportWindowEndsAt: 1500 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' }) },
    connectionGen: gen, now: 1500
  });
  assert.equal(s.recentMatch.matchId, MATCH_1);
  assert.equal(s.recentMatch.status, 'ended');

  // 2. New Search B becomes QUEUED at rev 4.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:queued',
    payload: {
      searchId: SEARCH_2,
      deadlineAt: 124_000,
      snapshot: snap({ epoch: EPOCH_1, revision: 4, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_2, deadlineAt: 124_000 } })
    },
    connectionGen: gen, now: 2000
  });
  assert.equal(s.snapshot.state, 'QUEUED');
  assert.equal(s.snapshot.search.searchId, SEARCH_2);
  assert.equal(s.recentMatch.matchId, MATCH_1);

  // 3a. Delayed match:ended naming Match A at BOTH lower rev 2 and higher rev 5 CANNOT replace Search B with IDLE.
  const staleBeforeEnded = s.metrics.ignoredStaleUpdates;
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'partner_left', endedAt: 1400, reportWindowEndsAt: 1400 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'IDLE', ownership: 'self' }) },
    connectionGen: gen, now: 2100
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'partner_left', endedAt: 1500, reportWindowEndsAt: 1500 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'self' }) },
    connectionGen: gen, now: 2200
  });
  assert.equal(s.snapshot.state, 'QUEUED');
  assert.equal(s.snapshot.revision, 4);
  assert.equal(s.snapshot.search.searchId, SEARCH_2);
  assert.equal(s.recentMatch.matchId, MATCH_1);
  assert.equal(selectViewMode(s, 2200), 'queued');
  assert.equal(canSubmitCommand(s, 'match:cancel', 2200), true);
  assert.equal(s.metrics.ignoredStaleUpdates, staleBeforeEnded + 2);

  // 3b. Late safety:confirmed for Match A carrying IDLE at lower rev 2 or higher rev 5 CANNOT overwrite Search B.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'safety:confirmed',
    payload: {
      requestId: uuid(1901), action: 'block', matchId: MATCH_1, result: 'created', reportId: null,
      snapshot: snap({ epoch: EPOCH_1, revision: 2, state: 'IDLE', ownership: 'self' })
    },
    connectionGen: gen, now: 2300
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'safety:confirmed',
    payload: {
      requestId: uuid(1902), action: 'report', matchId: MATCH_1, result: 'created', reportId: REPORT_1,
      snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'IDLE', ownership: 'self' })
    },
    connectionGen: gen, now: 2400
  });
  assert.equal(s.snapshot.state, 'QUEUED');
  assert.equal(s.snapshot.revision, 4);
  assert.equal(s.snapshot.search.searchId, SEARCH_2);
  assert.equal(s.recentMatch.blocked, false);
  assert.equal(s.recentMatch.reportId, null);

  // Legitimate safety confirmation issued during active Search B preserving QUEUED(Search B) DOES apply.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'safety:confirmed',
    payload: {
      requestId: uuid(1903), action: 'block', matchId: MATCH_1, result: 'created', reportId: null,
      snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_2, deadlineAt: 124_000 } })
    },
    connectionGen: gen, now: 2500
  });
  assert.equal(s.snapshot.state, 'QUEUED');
  assert.equal(s.snapshot.revision, 5);
  assert.equal(s.recentMatch.blocked, true);

  // Even after 24h expires recentMatch, Match A remains fenced against Search B; whereas an unobserved new Match B (missed match:found) transitions safely without fabricating a 24h window.
  s = reduceMatchmakingState(s, { type: 'TICK_NOW', now: 1500 + REPORT_WINDOW_MS });
  assert.equal(s.recentMatch, null);
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'partner_left', endedAt: 1500, reportWindowEndsAt: 1500 + REPORT_WINDOW_MS, snapshot: snap({ epoch: EPOCH_1, revision: 7, state: 'IDLE', ownership: 'self' }) },
    connectionGen: gen, now: 1600 + REPORT_WINDOW_MS
  });
  assert.equal(s.snapshot.state, 'QUEUED');
  assert.equal(s.snapshot.revision, 5);

  const missedNewMatchEnded = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT', event: 'match:ended',
    payload: { matchId: MATCH_2, reason: 'partner_left', endedAt: 2000 + REPORT_WINDOW_MS, reportWindowEndsAt: 2000 + REPORT_WINDOW_MS * 2, snapshot: snap({ epoch: EPOCH_1, revision: 6, state: 'IDLE', ownership: 'self' }) },
    connectionGen: gen, now: 2100 + REPORT_WINDOW_MS
  });
  assert.equal(missedNewMatchEnded.snapshot.state, 'IDLE');
  assert.equal(missedNewMatchEnded.snapshot.revision, 6);
  assert.equal(missedNewMatchEnded.recentMatch, null);
});
