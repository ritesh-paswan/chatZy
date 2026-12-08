import test from 'node:test';
import assert from 'node:assert/strict';
import { ACK_DEFINITIONS, CLIENT_ACK_WAIT_MS, SERVER_LEDGER_TTL_MS, REPORT_WINDOW_MS } from '../src/matchmaking/protocol.js';
import { canSubmitCommand, canRetryPendingMutation, createInitialMatchmakingState, reduceMatchmakingState } from '../src/matchmaking/state.js';
import { createMatchmakingController } from '../src/matchmaking/controller.js';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const EPOCH = id(1), USER = id(2), MATCH = id(3), SEARCH = id(4), R1 = id(11), R2 = id(12), RECEIPT = id(13);
const partner = { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true };
const idle = (revision = 1, epoch = EPOCH) => ({ epoch, revision, state: 'IDLE', ownership: 'none', availability: 'READY', search: null, match: null });
const matched = () => ({ ...idle(2), state: 'MATCHED', ownership: 'self', match: { matchId: MATCH, mode: 'text', partner } });
const queued = () => ({ ...idle(4), state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH, deadlineAt: 122_000 } });
const reduce = (s, action, now = 3000) => reduceMatchmakingState(s, { connectionGen: s.connectionGen, now, ...action });
function initial(previous = false) {
  let s = createInitialMatchmakingState({ authStatus: 'authenticated', userId: USER });
  s = reduce(s, { type: 'SOCKET_CONNECTING' });
  s = reduce(s, { type: 'SERVER_EVENT', event: 'authenticated', payload: { userId: USER } });
  s = reduce(s, { type: 'SERVER_EVENT', event: 'match:state', payload: { snapshot: idle() } });
  s = reduce(s, { type: 'SERVER_EVENT', event: 'match:found', payload: { matchId: MATCH, mode: 'text', partner, snapshot: matched() } });
  if (previous) {
    s = reduce(s, { type: 'SERVER_EVENT', event: 'match:ended', payload: { matchId: MATCH, reason: 'left', endedAt: 2000, reportWindowEndsAt: 2000 + REPORT_WINDOW_MS, snapshot: { ...idle(3), ownership: 'self' } } });
    s = reduce(s, { type: 'SERVER_EVENT', event: 'match:queued', payload: { ...queued().search, snapshot: queued() } });
  }
  return s;
}
function ack(code, requestId, snapshot, reportId = null) {
  return { requestId, code, ok: ACK_DEFINITIONS[code].ok, message: ACK_DEFINITIONS[code].message, snapshot, reportId, retryAfterMs: code === 'BUSY' ? 100 : null };
}
function overlap(event = 'safety:report', previous = false, cleanup = previous ? 'match:cancel' : 'match:leave') {
  let s = initial(previous);
  s = reduce(s, { type: 'CMD_START', event, requestId: R1, params: { category: 'harassment' } });
  const original = s.pendingIntent;
  assert.equal(canSubmitCommand(s, cleanup, 4000), true);
  s = reduce(s, { type: 'CMD_START', event: cleanup, requestId: R2 }, 4000);
  return { state: s, original, event, cleanup, previous };
}
function reply(s, event, value, now = 5000) { return reduce(s, { type: 'ACK_RECEIVED', event, ack: value }, now); }

for (const event of ['safety:report', 'safety:block']) for (const order of ['safety-first', 'cleanup-first']) {
  test(`${event} R1 + Leave R2 preserves both outcomes (${order})`, () => {
    const h = overlap(event);
    let s = h.state;
    assert.equal(s.pendingIntent, h.original);
    assert.equal(s.cleanupIntent.requestId, R2);
    assert.equal(s.cleanupIntent.payload.matchId, MATCH);
    const safety = ack(event === 'safety:report' ? 'REPORTED' : 'BLOCKED', R1, event === 'safety:report' ? matched() : idle(3), event === 'safety:report' ? RECEIPT : null);
    const cleanup = ack('LEFT', R2, idle(5));
    if (order === 'safety-first') {
      s = reply(s, event, safety);
      assert.equal(s.pendingIntent, null);
      assert.equal(s.cleanupIntent.requestId, R2);
      assert.equal(canSubmitCommand(s, 'match:join', 5000), false);
      s = reply(s, h.cleanup, cleanup);
    } else {
      s = reply(s, h.cleanup, cleanup);
      assert.equal(s.pendingIntent, h.original);
      assert.equal(s.cleanupIntent, null);
      s = reply(s, event, safety);
    }
    assert.equal(s.pendingIntent, null);
    assert.equal(s.cleanupIntent, null);
    assert.equal(s.snapshot.state, 'IDLE');
    assert.equal(s.snapshot.revision, 5, 'An old safety snapshot must not restore the cleaned-up match.');
    assert.equal(s.safetyOutcome.requestId, R1);
    assert.equal(s.safetyOutcome.code, safety.code);
    assert.equal(s.safetyOutcome.reportId, safety.reportId);
  });
}

for (const cleanup of ['match:cancel', 'match:leave']) for (const order of ['safety-first', 'cleanup-first']) {
  test(`Previous-match Report R1 + ${cleanup} Search B tracks exact targets (${order})`, () => {
    const h = overlap('safety:report', true, cleanup);
    let s = h.state;
    assert.equal(s.pendingIntent, h.original);
    assert.equal(s.pendingIntent.payload.matchId, MATCH);
    assert.equal(s.cleanupIntent.payload.searchId, SEARCH);
    const safety = ack('REPORTED', R1, queued(), RECEIPT);
    const done = ack(cleanup === 'match:cancel' ? 'CANCELLED' : 'LEFT', R2, idle(5));
    for (const which of order === 'safety-first' ? ['safety', 'cleanup'] : ['cleanup', 'safety']) s = which === 'safety' ? reply(s, h.event, safety) : reply(s, cleanup, done);
    assert.equal(s.snapshot.state, 'IDLE');
    assert.equal(s.snapshot.revision, 5);
    assert.equal(s.pendingIntent, null);
    assert.equal(s.cleanupIntent, null);
    assert.equal(s.safetyOutcome.reportId, RECEIPT);
    assert.equal(s.recentMatch.reportId, RECEIPT);
  });
}

test('Lost safety ACK survives cleanup success, reaches uncertainty at 10s, and generic status cannot prove reporting', () => {
  const h = overlap();
  let s = reply(h.state, h.cleanup, ack('LEFT', R2, idle(5)));
  s = reduce(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: R1 }, 3000 + CLIENT_ACK_WAIT_MS - 1);
  assert.equal(s.pendingIntent.phase, 'sending');
  s = reduce(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: R1 }, 3000 + CLIENT_ACK_WAIT_MS);
  assert.equal(s.pendingIntent.phase, 'uncertain');
  assert.equal(s.pendingIntent.payload, h.original.payload);
  s = reduce(s, { type: 'STATUS_SYNC_START', requestId: id(14) }, 13_001);
  s = reply(s, 'match:status', ack('STATE', id(14), idle(6)), 13_002);
  assert.equal(s.pendingIntent.requestId, R1);
  assert.equal(s.pendingIntent.phase, 'uncertain');
  assert.equal(s.safetyOutcome, null);
  assert.equal(canRetryPendingMutation(s, 13_003), true);
  s = reduce(s, { type: 'CMD_RETRY' }, 13_003);
  assert.equal(s.pendingIntent.payload, h.original.payload);
  assert.equal(s.pendingIntent.requestId, R1);
  assert.equal(s.pendingIntent.attempt, 1);
  assert.equal(canRetryPendingMutation(s, 13_004), false);
});

test('Both unknown outcomes retain independent 10s timers/retry state and the original 120s ledger boundary', () => {
  let s = overlap().state;
  s = reduce(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: R1 }, 13_000);
  assert.equal(s.pendingIntent.phase, 'uncertain');
  assert.equal(s.cleanupIntent.phase, 'sending');
  s = reduce(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: R2 }, 14_000);
  assert.equal(s.cleanupIntent.phase, 'uncertain');
  assert.equal(canRetryPendingMutation(s, 14_000, 'cleanupIntent'), true);
  s = reduce(s, { type: 'CMD_RETRY', slot: 'cleanupIntent' }, 14_000);
  assert.equal(s.pendingIntent.phase, 'uncertain');
  assert.equal(s.cleanupIntent.requestId, R2);
  assert.equal(s.cleanupIntent.retryUsed, true);
  assert.equal(canRetryPendingMutation(s, 3000 + SERVER_LEDGER_TTL_MS), false);
  assert.equal(canRetryPendingMutation(s, 4000 + SERVER_LEDGER_TTL_MS, 'cleanupIntent'), false);
});

test('No second cleanup or normal mutation is admitted while the cleanup slot is occupied', () => {
  const h = overlap('safety:report', true);
  for (let s of [h.state, reply(h.state, h.event, ack('REPORTED', R1, queued(), RECEIPT))]) {
    for (const event of ['match:cancel', 'match:leave', 'match:join', 'match:skip', 'safety:block', 'safety:report']) assert.equal(canSubmitCommand(s, event, 5000), false, event);
    const before = s.cleanupIntent;
    s = reduce(s, { type: 'CMD_START', event: 'match:leave', requestId: id(15) });
    assert.equal(s.cleanupIntent, before);
  }
});

test('Cleanup failure frees only its slot, preserving the safety request and another necessary cleanup attempt', () => {
  const h = overlap();
  let s = reply(h.state, h.cleanup, ack('BUSY', R2, matched()));
  assert.equal(s.pendingIntent, h.original);
  assert.equal(s.cleanupIntent, null);
  assert.equal(canSubmitCommand(s, 'match:leave', 5000), true);
  s = reduce(s, { type: 'CMD_START', event: 'match:leave', requestId: id(16) }, 5000);
  assert.equal(s.pendingIntent, h.original);
  assert.equal(s.cleanupIntent.requestId, id(16));
});

test('Wrong request, event, success code, foreign epoch and old generation cannot settle either request', () => {
  const h = overlap();
  const invalid = [
    { event: h.event, ack: ack('REPORTED', id(99), matched(), RECEIPT) },
    { event: h.cleanup, ack: ack('LEFT', R1, idle(5)) },
    { event: h.event, ack: ack('LEFT', R1, idle(5)) },
    { event: h.event, ack: ack('REPORTED', R1, { ...matched(), epoch: id(999) }, RECEIPT) },
    { event: h.cleanup, ack: ack('LEFT', R2, idle(5, id(999))) },
    { event: h.cleanup, ack: ack('REPORTED', R2, matched(), RECEIPT) },
    { event: h.event, ack: ack('REPORTED', R1, matched(), RECEIPT), connectionGen: h.state.connectionGen - 1 }
  ];
  for (const action of invalid) {
    const s = reduce(h.state, { type: 'ACK_RECEIVED', ...action });
    assert.equal(s.pendingIntent, h.original);
    assert.equal(s.cleanupIntent, h.state.cleanupIntent);
    assert.equal(s.safetyOutcome, null);
    assert.equal(s.snapshot, h.state.snapshot);
  }
});

for (const reset of ['SOCKET_CONNECTING', 'AUTH_CHECKING']) {
  test(`Completed safety notices cannot survive ${reset} after overlapping cleanup`, () => {
    const h = overlap();
    let s = reply(h.state, h.event, ack('REPORTED', R1, matched(), RECEIPT));
    assert.equal(s.safetyOutcome.reportId, RECEIPT);
    assert.equal(s.cleanupIntent.requestId, R2);
    s = reduce(s, { type: reset });
    assert.equal(s.pendingIntent, null);
    assert.equal(s.cleanupIntent, null);
    assert.equal(s.safetyOutcome, null);
    assert.notEqual(s.notice?.code, 'REPORTED');
  });
}

for (const reset of ['reconnect', 'epoch']) {
  test(`${reset} invalidates both operations and never permits a safety retry from the old generation`, () => {
    const h = overlap(); let s = h.state;
    if (reset === 'reconnect') s = reduce(s, { type: 'SOCKET_CONNECTING' });
    else {
      s = reduce(s, { type: 'STATUS_SYNC_START', requestId: id(80) });
      s = reply(s, 'match:status', ack('STATE', id(80), idle(1, id(500))));
    }
    assert.equal(s.pendingIntent, null);
    assert.equal(s.cleanupIntent, null);
    assert.equal(s.safetyOutcome, null);
    assert.equal(canRetryPendingMutation(s, 15_000), false);
    s = reduce(s, { type: 'ACK_RECEIVED', event: h.event, ack: ack('REPORTED', R1, matched(), RECEIPT), connectionGen: h.state.connectionGen });
    assert.equal(s.safetyOutcome, null);
  });
}

test('Pre-ack Join + Leave retains null resource coalescing and a confirmed Leave fences a late Join ACK', () => {
  let s = initial();
  s = reduce(s, { type: 'SERVER_EVENT', event: 'match:state', payload: { snapshot: idle(3) } });
  s = reduce(s, { type: 'CMD_START', event: 'match:join', requestId: R1 });
  const original = s.pendingIntent;
  s = reduce(s, { type: 'CMD_START', event: 'match:leave', requestId: R2 }, 4000);
  assert.equal(s.pendingIntent, original);
  assert.deepEqual(s.cleanupIntent.payload, { requestId: R2, epoch: EPOCH, knownRevision: 3, searchId: null, matchId: null });
  s = reply(s, 'match:leave', ack('LEFT', R2, idle(5)));
  assert.equal(s.pendingIntent, null);
  assert.equal(s.cleanupIntent, null);
  s = reply(s, 'match:join', ack('JOINED', R1, { ...queued(), revision: 6 }));
  assert.equal(s.snapshot.state, 'IDLE');
  assert.equal(canSubmitCommand(s, 'match:join', 6000), true);
});

for (const order of ['foreground-first', 'cleanup-first']) {
  test(`Skip + Leave also retains both correlations (${order})`, () => {
    const h = overlap('match:skip'); let s = h.state;
    const values = { foreground: ['match:skip', ack('SKIPPED', R1, queued())], cleanup: ['match:leave', ack('LEFT', R2, idle(5))] };
    for (const kind of order === 'foreground-first' ? ['foreground', 'cleanup'] : ['cleanup', 'foreground']) s = reply(s, ...values[kind]);
    assert.equal(s.pendingIntent, null);
    assert.equal(s.cleanupIntent, null);
    assert.equal(s.snapshot.state, 'IDLE');
    assert.equal(s.snapshot.revision, 5);
    assert.equal(s.safetyOutcome, null);
  });
  test(`A declined report remains distinct from successful cleanup (${order})`, () => {
    const h = overlap(); let s = h.state;
    const values = { foreground: ['safety:report', ack('REPORT_NOT_PERMITTED', R1, matched())], cleanup: ['match:leave', ack('LEFT', R2, idle(5))] };
    for (const kind of order === 'foreground-first' ? ['foreground', 'cleanup'] : ['cleanup', 'foreground']) s = reply(s, ...values[kind]);
    assert.equal(s.safetyOutcome.code, 'REPORT_NOT_PERMITTED');
    assert.equal(s.safetyOutcome.reportId, null);
    assert.equal(s.safetyOutcome.tone, 'error');
    assert.equal(s.snapshot.state, 'IDLE');
  });
}

test('Each unretried slot expires at its own exact 120-second boundary', () => {
  let s = overlap().state;
  s = reduce(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: R1 }, 13_000);
  s = reduce(s, { type: 'CMD_ACK_TIMEOUT_10S', requestId: R2 }, 14_000);
  assert.equal(canRetryPendingMutation(s, 122_999), true);
  assert.equal(canRetryPendingMutation(s, 123_000), false);
  assert.equal(canRetryPendingMutation(s, 123_999, 'cleanupIntent'), true);
  assert.equal(canRetryPendingMutation(s, 124_000, 'cleanupIntent'), false);
});

function clock() {
  let now = 3000, sequence = 0; const tasks = new Map();
  return {
    now: () => now,
    timers: { setTimeout(fn, delay) { const key = ++sequence; tasks.set(key, { fn, at: now + delay }); return key; }, clearTimeout(key) { tasks.delete(key); } },
    async advance(ms) { const end = now + ms; for (;;) { const next = [...tasks].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]; if (!next) break; tasks.delete(next[0]); now = next[1].at; next[1].fn(); await Promise.resolve(); } now = end; },
    pending: () => tasks.size
  };
}
function controlledController() {
  const time = clock(), sent = [], handlers = new Map(), manager = new Map(); let current = matched();
  const add = (map, event, fn) => { if (!map.has(event)) map.set(event, new Set()); map.get(event).add(fn); };
  const socket = {
    connected: false, acks: {}, sendBuffer: [],
    io: { opts: {}, on(event, fn) { add(manager, event, fn); }, off(event, fn) { manager.get(event)?.delete(fn); }, reconnection() {} },
    on(event, fn) { add(handlers, event, fn); }, off(event, fn) { handlers.get(event)?.delete(fn); },
    fire(event, value) { for (const fn of [...(handlers.get(event) || [])]) fn(value); },
    connect() { this.connected = true; this.fire('connect'); this.fire('authenticated', { userId: USER }); this.fire('match:state', { snapshot: current }); },
    disconnect() { this.connected = false; this.fire('disconnect', 'io client disconnect'); },
    emit(event, payload, respond) { sent.push({ event, payload, respond }); if (event === 'match:status') respond(ack('STATE', payload.requestId, current)); }
  };
  const ctrl = createMatchmakingController({ apiUrl: 'http://127.0.0.1:1', authStatus: 'authenticated', userId: USER, now: time.now, timers: time.timers, createSocket: () => socket, fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, service: 'chatzy-api', availability: 'READY' }) }) });
  return { ctrl, time, socket, sent, setSnapshot(value) { current = value; } };
}

for (const first of ['safety', 'cleanup']) {
  test(`Controller owns two ACK callbacks and settles only the matching timer (${first} first)`, async () => {
    const h = controlledController();
    try {
      await h.ctrl.start();
      assert.equal(h.ctrl.report('spam').accepted, true);
      const safety = h.sent[0];
      await h.time.advance(4000);
      assert.equal(h.ctrl.leave().accepted, true);
      const cleanup = h.sent[1];
      assert.equal(h.ctrl.leave().accepted, false);
      const completeSafety = () => safety.respond(ack('REPORTED', safety.payload.requestId, matched(), RECEIPT));
      const completeCleanup = () => { h.setSnapshot(idle(5)); cleanup.respond(ack('LEFT', cleanup.payload.requestId, idle(5))); };
      if (first === 'safety') { completeSafety(); assert.equal(h.ctrl.getState().cleanupIntent.requestId, cleanup.payload.requestId); await h.time.advance(10_000); assert.equal(h.ctrl.getState().cleanupIntent.phase, 'uncertain'); completeCleanup(); }
      else { completeCleanup(); await h.time.advance(6000); assert.equal(h.ctrl.getState().pendingIntent.phase, 'uncertain'); assert.equal(h.ctrl.getState().pendingIntent.startedAt, 3000); completeSafety(); }
      assert.equal(h.ctrl.getState().safetyOutcome.reportId, RECEIPT);
      assert.equal(h.ctrl.getState().pendingIntent, null);
      assert.equal(h.ctrl.getState().cleanupIntent, null);
    } finally { h.ctrl.destroy(); }
    assert.equal(h.time.pending(), 0);
  });
}

test('Controller safety timeout remains retryable after cleanup and reconnect never emits an offline replay', async () => {
  const h = controlledController();
  try {
    await h.ctrl.start(); h.ctrl.report('other'); const safety = h.sent[0];
    await h.time.advance(1000); h.ctrl.leave(); const cleanup = h.sent[1];
    h.setSnapshot(idle(5)); cleanup.respond(ack('LEFT', cleanup.payload.requestId, idle(5)));
    await h.time.advance(9000);
    assert.equal(h.ctrl.getState().pendingIntent.phase, 'uncertain');
    assert.equal(h.ctrl.getState().safetyOutcome, null);
    assert.equal(h.ctrl.retryPending().accepted, true);
    assert.deepEqual(h.sent.filter(e => e.event === 'safety:report').map(e => e.payload), [safety.payload, safety.payload]);
    h.socket.connected = false; h.socket.fire('disconnect', 'transport close');
    await h.ctrl.reconnect();
    assert.equal(h.ctrl.getState().pendingIntent, null);
    assert.equal(h.ctrl.getState().cleanupIntent, null);
    assert.equal(h.sent.filter(e => e.event === 'safety:report').length, 2);
    assert.equal(h.ctrl.retryPending().accepted, false);
    safety.respond(ack('REPORTED', safety.payload.requestId, matched(), RECEIPT));
    assert.equal(h.ctrl.getState().safetyOutcome, null);
  } finally { h.ctrl.destroy(); }
  assert.equal(h.time.pending(), 0);
});

test('Controller cleanup retry retains its exact R2 payload without replacing uncertain safety R1', async () => {
  const h = controlledController();
  try {
    await h.ctrl.start(); h.ctrl.report('spam'); h.ctrl.leave();
    const safety = h.sent[0], cleanup = h.sent[1];
    await h.time.advance(10_000);
    assert.equal(h.ctrl.getState().pendingIntent.phase, 'uncertain');
    assert.equal(h.ctrl.getState().cleanupIntent.phase, 'uncertain');
    assert.equal(h.ctrl.retryCleanup().accepted, true);
    const retries = h.sent.filter(e => e.event === 'match:leave');
    assert.equal(retries.length, 2);
    assert.equal(retries[1].payload, cleanup.payload);
    assert.equal(h.ctrl.getState().pendingIntent.requestId, safety.payload.requestId);
    h.setSnapshot(idle(5)); retries[1].respond(ack('LEFT', cleanup.payload.requestId, idle(5)));
    assert.equal(h.ctrl.getState().pendingIntent.phase, 'uncertain');
    safety.respond(ack('REPORTED', safety.payload.requestId, matched(), RECEIPT));
    assert.equal(h.ctrl.getState().safetyOutcome.reportId, RECEIPT);
  } finally { h.ctrl.destroy(); }
  assert.equal(h.time.pending(), 0);
});

test('Controller rejects swapped callback IDs without settling either timer or claiming a receipt', async () => {
  const h = controlledController();
  try {
    await h.ctrl.start(); h.ctrl.report('spam'); h.ctrl.leave();
    const safety = h.sent[0], cleanup = h.sent[1];
    safety.respond(ack('REPORTED', cleanup.payload.requestId, matched(), RECEIPT));
    cleanup.respond(ack('LEFT', safety.payload.requestId, idle(5)));
    assert.equal(h.ctrl.getState().pendingIntent.requestId, safety.payload.requestId);
    assert.equal(h.ctrl.getState().cleanupIntent.requestId, cleanup.payload.requestId);
    await h.time.advance(10_000);
    assert.equal(h.ctrl.getState().pendingIntent.phase, 'uncertain');
    assert.equal(h.ctrl.getState().cleanupIntent.phase, 'uncertain');
    assert.equal(h.ctrl.getState().safetyOutcome, null);
  } finally { h.ctrl.destroy(); }
  assert.equal(h.time.pending(), 0);
});

test('Rendered UI shows independent safety and cleanup progress, preserves hidden-target retry and exposes no identifiers', async () => {
  const req = createRequire(new URL('../package.json', import.meta.url));
  const built = req('esbuild').buildSync({ entryPoints: [fileURLToPath(new URL('../src/matchmaking/MatchmakingPanel.jsx', import.meta.url))], bundle: true, write: false, format: 'cjs', jsx: 'automatic', platform: 'node', packages: 'external', logLevel: 'silent' });
  const mod = { exports: {} }; new Function('exports', 'require', 'module', built.outputFiles[0].text)(mod.exports, req, mod);
  const h = controlledController();
  const html = () => renderToStaticMarkup(mod.exports.renderMatchmakingPanelView({ matchmaking: { ...h.ctrl.getSnapshot(), retryCleanup: () => h.ctrl.retryCleanup() }, now: h.time.now() }));
  try {
    await h.ctrl.start(); h.ctrl.report('spam'); const safety = h.sent[0]; h.ctrl.leave(); const cleanup = h.sent[1];
    assert.match(html(), /Submitting report/);
    assert.match(html(), /Leaving/);
    h.setSnapshot(idle(5)); cleanup.respond(ack('LEFT', cleanup.payload.requestId, idle(5)));
    await h.time.advance(10_000);
    assert.match(html(), /report submission has not been confirmed/i);
    assert.match(html(), /Retry unconfirmed safety request/);
    assert.doesNotMatch(html(), /Report submitted for restricted human review/);
    safety.respond(ack('REPORTED', safety.payload.requestId, matched(), RECEIPT));
    assert.match(html(), /Report submitted for restricted human review/);
    assert.doesNotMatch(html(), /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|chatzy_session|eyJ[A-Za-z0-9_.-]+/i);
  } finally { h.ctrl.destroy(); }
  assert.equal(h.time.pending(), 0);
});

test('Rendered UI also distinguishes an uncertain Skip from its concurrent uncertain Leave', async () => {
  const req = createRequire(new URL('../package.json', import.meta.url));
  const built = req('esbuild').buildSync({ entryPoints: [fileURLToPath(new URL('../src/matchmaking/MatchmakingPanel.jsx', import.meta.url))], bundle: true, write: false, format: 'cjs', jsx: 'automatic', platform: 'node', packages: 'external', logLevel: 'silent' });
  const mod = { exports: {} }; new Function('exports', 'require', 'module', built.outputFiles[0].text)(mod.exports, req, mod);
  const h = controlledController();
  try {
    await h.ctrl.start(); h.ctrl.skip(); h.ctrl.leave();
    await h.time.advance(10_000);
    const html = renderToStaticMarkup(mod.exports.renderMatchmakingPanelView({ matchmaking: { ...h.ctrl.getSnapshot(), retry: () => h.ctrl.retryPending(), retryCleanup: () => h.ctrl.retryCleanup() }, now: h.time.now() }));
    assert.match(html, /Your earlier action is still unconfirmed/);
    assert.match(html, /Action not yet confirmed/);
    assert.match(html, /Retry earlier unconfirmed request/);
    assert.match(html, /Retry unconfirmed request using same request identifier/);
    assert.doesNotMatch(html, /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i);
  } finally { h.ctrl.destroy(); }
  assert.equal(h.time.pending(), 0);
});
