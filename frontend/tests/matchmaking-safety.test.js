import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CLIENT_ACK_WAIT_MS,
  REPORT_CATEGORIES,
  REPORT_WINDOW_MS
} from '../src/matchmaking/protocol.js';
import {
  canRetryPendingMutation,
  canSubmitCommand,
  createInitialMatchmakingState,
  reduceMatchmakingState,
  selectRecentSafetyContext,
  selectRequiresStatusSync,
  selectSafetyWindowRemainingMs,
  selectSearchRemainingMs,
  selectViewMode
} from '../src/matchmaking/state.js';
import { createMatchmakingController } from '../src/matchmaking/controller.js';

const requireFromPkg = createRequire(new URL('../package.json', import.meta.url));
const backendRequire = createRequire(new URL('../../backend/package.json', import.meta.url));
const esbuild = requireFromPkg('esbuild');
const { Server: SocketIOServer } = backendRequire('socket.io');
const ReactCjs = requireFromPkg('react');
const { createRoot } = requireFromPkg('react-dom/client');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, '..');

function loadCompiledModule(relativePath) {
  const absPath = path.resolve(FRONTEND_DIR, relativePath);
  const built = esbuild.buildSync({
    entryPoints: [absPath],
    bundle: true,
    write: false,
    format: 'cjs',
    jsx: 'automatic',
    platform: 'node',
    packages: 'external',
    logLevel: 'silent',
    define: {
      'import.meta.env': JSON.stringify({ VITE_API_URL: 'http://localhost:4000' })
    }
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', built.outputFiles[0].text);
  fn(mod.exports, requireFromPkg, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

const safetyMod = loadCompiledModule('src/matchmaking/SafetyActions.jsx');
const SafetyActions = safetyMod.default;
const {
  SAFETY_REPORT_CATEGORIES,
  deriveSafetyDescriptor,
  formatSafetyWindowRemaining,
  isValidReportCategory,
  renderSafetyActionsView
} = safetyMod;

const panelMod = loadCompiledModule('src/matchmaking/MatchmakingPanel.jsx');
const MatchmakingPanel = panelMod.default;
const { renderMatchmakingPanelView } = panelMod;

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER_A = uuid(101);
const USER_B = uuid(102);
const EPOCH_1 = uuid(201);
const EPOCH_2 = uuid(202);
const SEARCH_1 = uuid(301);
const SEARCH_2 = uuid(302);
const MATCH_1 = uuid(401);
const MATCH_2 = uuid(402);
const REPORT_1 = uuid(501);

const PARTNER = Object.freeze({
  label: 'Verified partner',
  collegeEmailVerified: true,
  adultAttested: true
});

function snap({
  epoch = EPOCH_1,
  revision = 1,
  state = 'IDLE',
  ownership = 'none',
  availability = 'READY',
  search = null,
  match = null
} = {}) {
  return { epoch, revision, state, ownership, availability, search, match };
}

function matchedSnap(matchId = MATCH_1, revision = 3, { epoch = EPOCH_1, availability = 'READY', ownership = 'self' } = {}) {
  return snap({
    epoch,
    revision,
    state: 'MATCHED',
    ownership,
    availability,
    match: ownership === 'self' ? { matchId, mode: 'text', partner: PARTNER } : null
  });
}

function makeReadyMatched({ matchId = MATCH_1, revision = 3, withMatchFound = true, userId = USER_A, now = 10_000 } = {}) {
  let s = createInitialMatchmakingState();
  s = reduceMatchmakingState(s, { type: 'AUTH_AUTHENTICATED', userId, now });
  s = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now });
  s = reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: 'authenticated', payload: { userId }, connectionGen: s.connectionGen, now });
  const initial = matchedSnap(matchId, revision);
  s = reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: 'match:state', payload: { snapshot: initial }, connectionGen: s.connectionGen, now });
  if (withMatchFound) {
    s = reduceMatchmakingState(s, {
      type: 'SERVER_EVENT',
      event: 'match:found',
      payload: { matchId, mode: 'text', partner: PARTNER, snapshot: initial },
      connectionGen: s.connectionGen,
      now
    });
  }
  return s;
}

function buildViewFromState(state, {
  health = { status: 'enabled', availability: state.snapshot?.availability ?? 'READY', checkedAt: 1000 },
  connected = state.transport === 'ready' || state.transport === 'authenticated',
  now = 10_000,
  actions = {}
} = {}) {
  const noop = () => ({ accepted: false });
  return {
    state,
    health,
    viewMode: selectViewMode(state, now),
    recentSafety: selectRecentSafetyContext(state, now),
    safetyWindowRemainingMs: selectSafetyWindowRemainingMs(state, now),
    searchRemainingMs: selectSearchRemainingMs(state, now),
    canRetry: canRetryPendingMutation(state, now),
    requiresStatusSync: selectRequiresStatusSync(state),
    connected,
    socketCount: connected ? 1 : 0,
    capabilities: {
      join: canSubmitCommand(state, 'match:join', now),
      cancel: canSubmitCommand(state, 'match:cancel', now),
      skip: canSubmitCommand(state, 'match:skip', now),
      leave: canSubmitCommand(state, 'match:leave', now),
      status: canSubmitCommand(state, 'match:status', now) && state.statusCheck === null && connected,
      block: canSubmitCommand(state, 'safety:block', now),
      report: canSubmitCommand(state, 'safety:report', now)
    },
    join: actions.join ?? noop,
    cancel: actions.cancel ?? noop,
    skip: actions.skip ?? noop,
    leave: actions.leave ?? noop,
    requestStatus: actions.requestStatus ?? noop,
    retry: actions.retry ?? noop,
    block: actions.block ?? noop,
    report: actions.report ?? noop,
    reconnect: actions.reconnect ?? (async () => ({ connected: false })),
    logout: actions.logout ?? (async () => ({ ok: true })),
    recheckDeadlines: actions.recheckDeadlines ?? (() => {})
  };
}

function makeFakeClock(initialNow = 100_000) {
  let currentNow = initialNow;
  let nextId = 1;
  const scheduled = new Map();
  return {
    now: () => currentNow,
    setNow(t) { currentNow = t; },
    timers: {
      setTimeout(fn, delayMs = 0) {
        const id = nextId++;
        scheduled.set(id, { fn, runAt: currentNow + Math.max(0, delayMs), id });
        return id;
      },
      clearTimeout(id) { scheduled.delete(id); }
    },
    async advance(ms) {
      const target = currentNow + ms;
      while (true) {
        const due = [...scheduled.values()]
          .filter(item => item.runAt <= target)
          .sort((a, b) => (a.runAt - b.runAt) || (a.id - b.id));
        if (due.length === 0) break;
        const next = due[0];
        scheduled.delete(next.id);
        currentNow = next.runAt;
        await next.fn();
      }
      currentNow = target;
    }
  };
}

function flushMicrotasks() {
  return new Promise(resolve => setTimeout(resolve, 20));
}

async function waitForCondition(predicate, { timeoutMs = 3000, stepMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, stepMs));
  }
  assert.fail('Condition not satisfied within timeout.');
}

function extractText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object' && node.props) return extractText(node.props.children);
  return '';
}

function walkElements(node, visitor) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visitor);
    return;
  }
  visitor(node);
  if (node.props?.children) walkElements(node.props.children, visitor);
}

function findButtons(tree) {
  const buttons = [];
  walkElements(tree, node => {
    if (node.type === 'button') {
      buttons.push({
        label: extractText(node.props.children).trim(),
        type: node.props.type,
        disabled: Boolean(node.props.disabled),
        onClick: node.props.onClick,
        ref: node.ref ?? node.props.ref
      });
    }
  });
  return buttons;
}

async function createLoopbackServer(t) {
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/api/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }));
      return;
    }
    if (req.url === '/api/auth/logout' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Signed out.' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const io = new SocketIOServer(httpServer, {
    cors: { origin: 'http://localhost:5173', credentials: true }
  });

  const received = [];
  let customOnConnection = null;
  let customOnEvent = null;

  io.on('connection', socket => {
    socket.onAny((event, payload, ack) => {
      received.push({ socketId: socket.id, event, payload });
      customOnEvent?.(socket, event, payload, ack);
    });
    if (customOnConnection) {
      customOnConnection(socket);
    } else {
      socket.emit('authenticated', { userId: USER_A });
      socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }) });
    }
  });

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  httpServer.keepAliveTimeout = 20;
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  t.after(async () => {
    io.disconnectSockets?.(true);
    const closed = new Promise(resolve => io.close(() => resolve()));
    httpServer.closeAllConnections?.();
    await closed;
    if (httpServer.listening) await new Promise(resolve => httpServer.close(() => resolve()));
  });

  return {
    baseUrl,
    io,
    received,
    setCustomOnConnection(fn) { customOnConnection = fn; },
    setCustomOnEvent(fn) { customOnEvent = fn; }
  };
}

test('S1 & S2. Active MATCHED safety controls, secondary-tab hiding, Block confirmation, cancellation, and focus/Escape wiring', () => {
  // 1a. Active MATCHED with ownership: 'self' displays Block & Report controls even when match:found was missed.
  const activeNoFound = makeReadyMatched({ matchId: MATCH_1, revision: 3, withMatchFound: false, now: 5000 });
  const view = buildViewFromState(activeNoFound, { now: 5000 });
  const html = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: view }));
  assert.match(html, /data-safety-target="active_match"/);
  assert.match(html, /Block partner/);
  assert.match(html, /Report partner/);
  assert.equal(html.includes(MATCH_1), false);
  assert.equal(html.includes(USER_A), false);

  // 1b. Secondary tab (ownership: 'other') must render ZERO safety controls.
  let secondary = createInitialMatchmakingState();
  secondary = reduceMatchmakingState(secondary, { type: 'AUTH_AUTHENTICATED', userId: USER_A, now: 1000 });
  secondary = reduceMatchmakingState(secondary, { type: 'SOCKET_CONNECTING', now: 1000 });
  secondary = reduceMatchmakingState(secondary, { type: 'SERVER_EVENT', event: 'authenticated', payload: { userId: USER_A }, connectionGen: secondary.connectionGen, now: 1000 });
  secondary = reduceMatchmakingState(secondary, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: matchedSnap(MATCH_1, 3, { ownership: 'other' }) },
    connectionGen: secondary.connectionGen,
    now: 1000
  });
  const secHtml = renderToStaticMarkup(React.createElement(SafetyActions, { matchmaking: buildViewFromState(secondary, { now: 1500 }), now: 1500 }));
  assert.equal(secHtml, '');

  // 3. Block confirmation dialog requires explicit confirm, explains future exclusion & match termination, supports Cancel & Escape without invoking block().
  let blockCalls = 0;
  const cancelledKinds = [];
  const blockView = buildViewFromState(activeNoFound, {
    now: 5000,
    actions: { block: () => { blockCalls += 1; return { accepted: true }; } }
  });
  const closedTree = renderSafetyActionsView({ matchmaking: blockView, now: 5000 });
  assert.equal(findButtons(closedTree).some(b => b.label === 'Confirm block'), false);

  const confirmTree = renderSafetyActionsView({
    matchmaking: blockView,
    now: 5000,
    activeDialog: 'block',
    onCancelDialog: kind => cancelledKinds.push(kind),
    onConfirmBlock: () => blockView.block()
  });
  const confirmHtml = renderToStaticMarkup(confirmTree);
  assert.match(confirmHtml, /role="dialog"/);
  assert.match(confirmHtml, /Confirm block partner/);
  assert.match(confirmHtml, /prevents future pairing with this partner and ends your current match cleanly/);
  assert.equal(confirmHtml.includes(MATCH_1), false);

  // Test Escape key invokes cancellation without triggering block()
  let escapeDialog = null;
  walkElements(confirmTree, el => {
    if (el.props?.role === 'dialog') escapeDialog = el;
  });
  let escapedPrevented = false;
  escapeDialog.props.onKeyDown({ key: 'Escape', preventDefault() { escapedPrevented = true; } });
  assert.equal(escapedPrevented, true);
  assert.deepEqual(cancelledKinds, ['block']);
  assert.equal(blockCalls, 0);

  // Cancel button also cancels cleanly without blocking
  findButtons(confirmTree).find(b => b.label === 'Cancel').onClick();
  assert.deepEqual(cancelledKinds, ['block', 'block']);
  assert.equal(blockCalls, 0);

  // Confirm button triggers block()
  findButtons(confirmTree).find(b => b.label === 'Confirm block').onClick();
  assert.equal(blockCalls, 1);
});

test('S3 & S4. Exact seven report categories, validation, prohibited free-text fields, and confirmed/duplicate Block outcomes', async t => {
  // Verify exact 7 approved protocol categories & zero extra values or free-text fields.
  assert.deepEqual(SAFETY_REPORT_CATEGORIES.map(c => c.value), REPORT_CATEGORIES);
  assert.deepEqual(SAFETY_REPORT_CATEGORIES.map(c => c.label), [
    'Spam',
    'Harassment',
    'Hate or discrimination',
    'Sexual content',
    'Threat or safety concern',
    'Concern about possible underage use',
    'Other'
  ]);
  assert.equal(isValidReportCategory('not_approved'), false);
  assert.equal(isValidReportCategory(''), false);
  assert.equal(isValidReportCategory('suspected_underage'), true);

  const reportTree = renderSafetyActionsView({
    matchmaking: buildViewFromState(makeReadyMatched()),
    activeDialog: 'report',
    selectedCategory: ''
  });
  const reportHtml = renderToStaticMarkup(reportTree);
  assert.equal(/<textarea|type="text"|type="file"|type="email"/i.test(reportHtml), false);
  assert.match(reportHtml, /Records a concern for restricted human review\. It is not proof of age or automatic grounds for account suspension\./);
  assert.equal(findButtons(reportTree).find(b => b.label === 'Submit report')?.disabled, true);

  // Verify exact wire payload for report and confirmed/duplicate Block outcomes over live loopback socket.
  const server = await createLoopbackServer(t);
  let blockResponses = 0;
  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: USER_A });
    const mSnap = matchedSnap(MATCH_1, 2);
    socket.emit('match:state', { snapshot: mSnap });
    socket.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: mSnap });
  });
  server.setCustomOnEvent((socket, event, payload, ack) => {
    if (event === 'safety:block') {
      blockResponses += 1;
      const ended = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'IDLE', ownership: 'none' });
      if (blockResponses === 1) {
        const nowMs = Date.now();
        socket.emit('match:ended', { matchId: MATCH_1, reason: 'left', endedAt: nowMs, reportWindowEndsAt: nowMs + REPORT_WINDOW_MS, snapshot: ended });
      }
      const code = blockResponses === 1 ? 'BLOCKED' : 'BLOCK_ALREADY_EXISTS';
      socket.emit('safety:confirmed', {
        requestId: payload.requestId,
        action: 'block',
        matchId: MATCH_1,
        result: blockResponses === 1 ? 'created' : 'already_exists',
        reportId: null,
        snapshot: ended
      });
      ack({ requestId: payload.requestId, ok: true, code, message: 'Block saved.', snapshot: ended, reportId: null, retryAfterMs: null });
    } else if (event === 'safety:report') {
      assert.deepEqual(Object.keys(payload).sort(), ['category', 'epoch', 'knownRevision', 'matchId', 'requestId']);
      assert.equal(payload.category, 'suspected_underage');
      assert.equal(payload.matchId, MATCH_1);
      const s = matchedSnap(MATCH_1, payload.knownRevision + 1);
      socket.emit('safety:confirmed', {
        requestId: payload.requestId,
        action: 'report',
        matchId: MATCH_1,
        result: 'created',
        reportId: REPORT_1,
        snapshot: s
      });
      ack({ requestId: payload.requestId, ok: true, code: 'REPORTED', message: 'Report received.', snapshot: s, reportId: REPORT_1, retryAfterMs: null });
    }
  });

  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    socketOptions: { reconnection: false, extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' } }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');

  // Submit confirmed report while MATCHED via category selection -> match stays active & partner NOT blocked!
  const reportForm = renderSafetyActionsView({
    matchmaking: ctrl.getSnapshot(),
    activeDialog: 'report',
    selectedCategory: 'suspected_underage',
    onSubmitReport: e => { e?.preventDefault?.(); ctrl.report('suspected_underage'); }
  });
  assert.equal(findButtons(reportForm).find(b => b.label === 'Submit report')?.type, 'submit');
  let formEl = null;
  walkElements(reportForm, el => { if (el.type === 'form') formEl = el; });
  formEl.props.onSubmit({ preventDefault() {} });
  await waitForCondition(() => ctrl.getState().pendingIntent === null && ctrl.getState().recentMatch?.reportId === REPORT_1);
  assert.equal(ctrl.getState().snapshot.state, 'MATCHED');
  assert.equal(ctrl.getState().recentMatch.blocked, false);
  const afterReportHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: ctrl.getSnapshot() }));
  assert.match(afterReportHtml, /Report submitted for restricted human review/);
  assert.match(afterReportHtml, /Block partner/);
  assert.equal(afterReportHtml.includes(REPORT_1), false);
  assert.equal(afterReportHtml.includes(MATCH_1), false);

  // Confirm block -> BLOCKED outcome
  assert.equal(ctrl.block().accepted, true);
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'IDLE' && ctrl.getState().pendingIntent === null && ctrl.getState().notice?.code === 'BLOCKED');
  const blockedDesc = deriveSafetyDescriptor(ctrl.getSnapshot(), Date.now());
  assert.equal(blockedDesc.outcomeNotice?.tone, 'success');
  assert.match(blockedDesc.outcomeNotice?.text, /Partner blocked/);
  assert.equal(blockedDesc.alreadyBlocked, true);

  // Authorized duplicate block on the ended previous match -> BLOCK_ALREADY_EXISTS idempotent informational notice
  assert.equal(ctrl.block().accepted, true);
  await waitForCondition(() => ctrl.getState().pendingIntent === null && ctrl.getState().notice?.code === 'BLOCK_ALREADY_EXISTS');
  assert.equal(blockResponses, 2);
  assert.equal(ctrl.getState().snapshot?.state, 'IDLE');
  assert.equal(ctrl.getState().snapshot?.match, null);
  assert.equal(ctrl.getState().recentMatch?.matchId, MATCH_1);
  assert.equal(ctrl.getState().recentMatch?.reportId, REPORT_1);
  assert.equal(ctrl.getState().recentMatch?.blocked, true);

  const dupBlockHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: ctrl.getSnapshot() }));
  assert.match(dupBlockHtml, /class="matchmaking-notice matchmaking-notice-info"[^>]*>This partner was already blocked\. You will not be paired with them again\./);
  assert.equal(/Partner blocked\./.test(dupBlockHtml), false);
  assert.equal(dupBlockHtml.includes(MATCH_1), false);
  assert.equal(dupBlockHtml.includes(REPORT_1), false);
  assert.equal(dupBlockHtml.includes(USER_A), false);
});

test('S5 & S6 & S7. Confirmed/duplicate/error Report outcomes, lost safety ack uncertainty + same-ID single retry + RECOVERING/DRAINING', async t => {
  const server = await createLoopbackServer(t);
  const clock = makeFakeClock(200_000);
  let mode = 'drop_first_report_ack';
  const joinOrSafetyPayloads = [];

  server.setCustomOnConnection(socket => {
    socket.emit('authenticated', { userId: USER_A });
    const mSnap = matchedSnap(MATCH_1, 2);
    socket.emit('match:state', { snapshot: mSnap });
    socket.emit('match:found', { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: mSnap });
  });
  server.setCustomOnEvent((socket, event, payload, ack) => {
    if (event === 'match:status') {
      ack({ requestId: payload.requestId, ok: true, code: 'STATE', message: 'Current state.', snapshot: matchedSnap(MATCH_1, 2), reportId: null, retryAfterMs: null });
      return;
    }
    if (event === 'safety:report') {
      joinOrSafetyPayloads.push(payload);
      if (mode === 'drop_first_report_ack' && joinOrSafetyPayloads.length === 1) {
        return; // Drop initial ack deliberately!
      }
      if (mode === 'duplicate') {
        ack({ requestId: payload.requestId, ok: true, code: 'DUPLICATE_REPORT', message: 'Report received.', snapshot: matchedSnap(MATCH_1, payload.knownRevision), reportId: REPORT_1, retryAfterMs: null });
        return;
      }
      if (mode === 'not_permitted') {
        ack({ requestId: payload.requestId, ok: false, code: 'REPORT_NOT_PERMITTED', message: 'Action unavailable.', snapshot: matchedSnap(MATCH_1, payload.knownRevision), reportId: null, retryAfterMs: null });
        return;
      }
      ack({ requestId: payload.requestId, ok: true, code: 'REPORTED', message: 'Report received.', snapshot: matchedSnap(MATCH_1, payload.knownRevision), reportId: REPORT_1, retryAfterMs: null });
    }
  });

  const ctrl = createMatchmakingController({
    apiUrl: server.baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    now: clock.now,
    timers: clock.timers,
    ackTimeoutMs: CLIENT_ACK_WAIT_MS,
    socketOptions: { reconnection: false, extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' } }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');

  // 8. Lost safety ack -> 10s timeout -> match:status STATE -> UI must show UNCERTAIN (never saved!) and allow same-ID retry!
  assert.equal(ctrl.report('spam').accepted, true);
  const firstReqId = ctrl.getState().pendingIntent.requestId;
  await clock.advance(CLIENT_ACK_WAIT_MS);
  await waitForCondition(() => ctrl.getState().statusCheck === null && ctrl.getState().pendingIntent?.phase === 'uncertain');
  const uncertainHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: ctrl.getSnapshot() }));
  assert.match(uncertainHtml, /A status response alone does not prove it was saved/);
  assert.equal(/Report submitted|Current state\./i.test(uncertainHtml), false);

  // 10. RECOVERING & DRAINING block safety buttons and safety retry
  const sock = [...server.io.sockets.sockets.values()][0];
  sock.emit('match:state', { snapshot: matchedSnap(MATCH_1, 3, { availability: 'RECOVERING' }) });
  await waitForCondition(() => ctrl.getState().snapshot?.availability === 'RECOVERING');
  const recDesc = deriveSafetyDescriptor(ctrl.getSnapshot(), clock.now());
  assert.equal(recDesc.canRetrySafety, false);
  assert.equal(recDesc.blockEnabled, false);
  assert.equal(recDesc.reportEnabled, false);
  assert.match(recDesc.availabilityNote, /recovering/i);

  sock.emit('match:state', { snapshot: matchedSnap(MATCH_1, 4, { availability: 'DRAINING' }) });
  await waitForCondition(() => ctrl.getState().snapshot?.availability === 'DRAINING');
  assert.equal(deriveSafetyDescriptor(ctrl.getSnapshot(), clock.now()).canRetrySafety, false);
  assert.match(deriveSafetyDescriptor(ctrl.getSnapshot(), clock.now()).availabilityNote, /draining/i);

  sock.emit('match:state', { snapshot: matchedSnap(MATCH_1, 5, { availability: 'READY' }) });
  await waitForCondition(() => ctrl.getState().snapshot?.availability === 'READY');

  // 9. Safe same-requestId single retry succeeds
  const uncertainTree = renderSafetyActionsView({
    matchmaking: ctrl.getSnapshot(),
    now: clock.now(),
    onRetrySafety: () => ctrl.retryPending()
  });
  findButtons(uncertainTree).find(b => b.label === 'Retry safety request').onClick();
  await waitForCondition(() => ctrl.getState().pendingIntent === null && ctrl.getState().recentMatch?.reportId === REPORT_1);
  assert.equal(joinOrSafetyPayloads.length, 2);
  assert.equal(joinOrSafetyPayloads[1].requestId, firstReqId);
  assert.deepEqual(joinOrSafetyPayloads[1], joinOrSafetyPayloads[0]);

  // Duplicate report & REPORT_NOT_PERMITTED outcomes
  mode = 'duplicate';
  assert.equal(ctrl.report('spam').accepted, true);
  await waitForCondition(() => ctrl.getState().pendingIntent === null);
  assert.match(deriveSafetyDescriptor(ctrl.getSnapshot(), clock.now()).outcomeNotice?.text, /already recorded earlier/);

  mode = 'not_permitted';
  assert.equal(ctrl.report('spam').accepted, true);
  await waitForCondition(() => ctrl.getState().pendingIntent === null);
  assert.match(deriveSafetyDescriptor(ctrl.getSnapshot(), clock.now()).outcomeNotice?.text, /not available/);

  // 9b. Lost safety:block ack does NOT auto-replay on reconnect!
  mode = 'drop_block';
  let blockReceivedAfterReconnect = 0;
  server.setCustomOnEvent((_sock, ev) => {
    if (ev === 'safety:block') blockReceivedAfterReconnect += 1;
  });
  assert.equal(ctrl.block().accepted, true);
  await waitForCondition(() => blockReceivedAfterReconnect === 1);
  blockReceivedAfterReconnect = 0;
  await ctrl.reconnect();
  await waitForCondition(() => ctrl.getState().transport === 'ready');
  await flushMicrotasks();
  assert.equal(blockReceivedAfterReconnect, 0);
});

test('S8, S9 & S10. Post-match 24h boundary, missed match:ended, new search target labeling, newer MATCHED switch, cleanup, rapid clicks, and copy fixes', async () => {
  // 11. Exact 24h boundary using server endedAt / reportWindowEndsAt (even when client receives match:ended hours later).
  const endedAt = 1_700_000_000_000;
  const deadline = endedAt + REPORT_WINDOW_MS;
  const receiptNow = endedAt + (6 * 3_600_000); // Received 6 hours late -> only 18h left!
  let s = makeReadyMatched({ matchId: MATCH_1, revision: 2, now: endedAt - 1000 });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:ended',
    payload: {
      matchId: MATCH_1,
      reason: 'partner_left',
      endedAt,
      reportWindowEndsAt: deadline,
      snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' })
    },
    connectionGen: s.connectionGen,
    now: receiptNow
  });
  const lateDesc = deriveSafetyDescriptor(buildViewFromState(s, { now: receiptNow }), receiptNow);
  assert.equal(lateDesc.visible, true);
  assert.equal(lateDesc.targetKind, 'previous_match');
  assert.equal(formatSafetyWindowRemaining(lateDesc.windowRemainingMs), '18h 00m');

  // At deadline - 1ms: eligible and rendered
  const beforeDeadlineView = buildViewFromState(s, { now: deadline - 1 });
  assert.equal(deriveSafetyDescriptor(beforeDeadlineView, deadline - 1).visible, true);
  assert.equal(deriveSafetyDescriptor(beforeDeadlineView, deadline - 1).blockEnabled, true);
  // At exact deadline === reportWindowEndsAt: hidden, expired, ZERO stale reconstruction allowed!
  const atDeadlineView = buildViewFromState(s, { now: deadline });
  assert.equal(deriveSafetyDescriptor(atDeadlineView, deadline).visible, false);
  assert.equal(canSubmitCommand(s, 'safety:block', deadline), false);
  assert.equal(renderToStaticMarkup(React.createElement(SafetyActions, { matchmaking: atDeadlineView, now: deadline })), '');

  // 12. Missed match:ended notification does NOT invent a post-match window
  const active = makeReadyMatched({ matchId: MATCH_1, revision: 2, now: 1000 });
  const missedEnd = reduceMatchmakingState(active, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' }) },
    connectionGen: active.connectionGen,
    now: 2000
  });
  assert.equal(selectRecentSafetyContext(missedEnd, 2000), null);
  assert.equal(deriveSafetyDescriptor(buildViewFromState(missedEnd, { now: 2000 }), 2000).visible, false);

  // 13. New search while previous-match safety remains eligible clearly labels target as Previous match, never the new search!
  const qWhilePrevious = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:queued',
    payload: {
      searchId: SEARCH_2,
      deadlineAt: receiptNow + 120_000,
      snapshot: snap({ epoch: EPOCH_1, revision: 4, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_2, deadlineAt: receiptNow + 120_000 } })
    },
    connectionGen: s.connectionGen,
    now: receiptNow + 100
  });
  const qView = buildViewFromState(qWhilePrevious, { now: receiptNow + 100 });
  const qDesc = deriveSafetyDescriptor(qView, receiptNow + 100);
  assert.equal(qDesc.visible, true);
  assert.equal(qDesc.targetKind, 'previous_match');
  assert.equal(qDesc.isDuringNewSearch, true);
  const qHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: qView, now: receiptNow + 100 }));
  assert.match(qHtml, /data-safety-target="previous_match"/);
  assert.match(qHtml, /Previous match/);
  assert.match(qHtml, /apply only to your previous ended match, never to your active search/);
  assert.equal(qHtml.includes(SEARCH_2), false);

  // 14. Newer MATCHED resource switches target cleanly to active MATCH_2
  const matched2 = reduceMatchmakingState(qWhilePrevious, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_2, mode: 'text', partner: PARTNER, snapshot: matchedSnap(MATCH_2, 5) },
    connectionGen: qWhilePrevious.connectionGen,
    now: receiptNow + 5000
  });
  const m2Desc = deriveSafetyDescriptor(buildViewFromState(matched2, { now: receiptNow + 5000 }), receiptNow + 5000);
  assert.equal(m2Desc.targetKind, 'active_match');
  assert.notEqual(m2Desc.contextKey, qDesc.contextKey);
  // Submitting report on MATCH_2 puts MATCH_2 (not MATCH_1) in payload:
  const startedM2Report = reduceMatchmakingState(matched2, {
    type: 'CMD_START',
    event: 'safety:report',
    params: { category: 'harassment' },
    requestId: uuid(951),
    connectionGen: matched2.connectionGen,
    now: receiptNow + 5100
  });
  assert.equal(startedM2Report.pendingIntent.payload.matchId, MATCH_2);

  // 15. Logout, reconnect, session switch, and epoch reset clear safety visibility and contextKey
  const afterLogoutReq = reduceMatchmakingState(matched2, { type: 'LOGOUT_REQUESTED', now: receiptNow + 6000 });
  assert.equal(deriveSafetyDescriptor(buildViewFromState(afterLogoutReq, { now: receiptNow + 6000 }), receiptNow + 6000).visible, false);

  const afterReconnect = reduceMatchmakingState(matched2, { type: 'SOCKET_CONNECTING', now: receiptNow + 6000 });
  assert.equal(deriveSafetyDescriptor(buildViewFromState(afterReconnect, { now: receiptNow + 6000, connected: false }), receiptNow + 6000).visible, false);

  const afterUserSwitch = reduceMatchmakingState(matched2, { type: 'AUTH_AUTHENTICATED', userId: USER_B, now: receiptNow + 6000 });
  assert.equal(deriveSafetyDescriptor(buildViewFromState(afterUserSwitch, { now: receiptNow + 6000 }), receiptNow + 6000).visible, false);

  let syncedNewEpoch = reduceMatchmakingState(matched2, { type: 'STATUS_SYNC_START', requestId: uuid(952), connectionGen: matched2.connectionGen, now: receiptNow + 6000 });
  syncedNewEpoch = reduceMatchmakingState(syncedNewEpoch, {
    type: 'ACK_RECEIVED',
    event: 'match:status',
    ack: { requestId: uuid(952), ok: true, code: 'STATE', message: 'Current state.', snapshot: snap({ epoch: EPOCH_2, revision: 0, state: 'IDLE', ownership: 'none' }), reportId: null, retryAfterMs: null },
    connectionGen: matched2.connectionGen,
    now: receiptNow + 6010
  });
  assert.equal(deriveSafetyDescriptor(buildViewFromState(syncedNewEpoch, { now: receiptNow + 6010 }), receiptNow + 6010).visible, false);

  // 16. Rapid repeated clicks against controller block/report gate cleanly (only 1 submitted)
  const fakeCtrl = createMatchmakingController({
    apiUrl: 'http://127.0.0.1:1',
    authStatus: 'authenticated',
    userId: USER_A,
    autoConnect: false
  });
  // Verify SafetyActions source uses memory-only guards (no browser storage/URL state/analytics) and Requirement 8 copy fixes:
  const [safetySrc, panelSrc, appSrc] = await Promise.all([
    fs.readFile(new URL('../src/matchmaking/SafetyActions.jsx', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/matchmaking/MatchmakingPanel.jsx', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8')
  ]);
  fakeCtrl.destroy();
  assert.equal(/\b(localStorage|sessionStorage|history\.|URLSearchParams)\b/.test(safetySrc + panelSrc), false);

  // Requirement 8 copy regressions:
  const leftEndState = reduceMatchmakingState(makeReadyMatched(), {
    type: 'SERVER_EVENT',
    event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'left', endedAt: 10_000, reportWindowEndsAt: 10_000 + REPORT_WINDOW_MS, snapshot: snap({ revision: 4, state: 'IDLE', ownership: 'self' }) },
    connectionGen: makeReadyMatched().connectionGen,
    now: 10_500
  });
  const leftHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: buildViewFromState(leftEndState, { now: 10_500 }), now: 10_500 }));
  assert.match(leftHtml, /You left the previous match\./);
  assert.equal(/You left the previous conversation\./i.test(leftHtml), false);
  assert.equal(/verified student|verified 18\+/i.test(panelSrc + appSrc), false);

  const matchedCopyHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: buildViewFromState(makeReadyMatched(), { now: 10_500 }), now: 10_500 }));
  assert.match(matchedCopyHtml, /Verified partner/);
  assert.match(matchedCopyHtml, /without separate enrollment verification/);
  assert.equal(matchedCopyHtml.includes(MATCH_1), false);
  assert.equal(matchedCopyHtml.includes(USER_A), false);

  // Rapid-click double invoke guard check against real controller reducer behavior
  let sends = 0;
  let simState = makeReadyMatched({ matchId: MATCH_1, revision: 2 });
  const rapidController = {
    block() {
      if (!canSubmitCommand(simState, 'safety:block', 1000)) return { accepted: false };
      sends += 1;
      simState = reduceMatchmakingState(simState, { type: 'CMD_START', event: 'safety:block', requestId: uuid(990 + sends), connectionGen: simState.connectionGen, now: 1000 });
      return { accepted: true };
    }
  };
  assert.equal(rapidController.block().accepted, true);
  assert.equal(rapidController.block().accepted, false);
  assert.equal(sends, 1);

  // Keyboard & focus ref wiring check on renderSafetyActionsView
  let focusedCancel = 0;
  let focusedRadio = 0;
  const blockTree = renderSafetyActionsView({
    matchmaking: buildViewFromState(makeReadyMatched()),
    activeDialog: 'block',
    refs: {
      confirmBlockCancelRef: { current: { focus: () => { focusedCancel += 1; } } }
    }
  });
  const cancelBtn = findButtons(blockTree).find(b => b.label === 'Cancel');
  cancelBtn.ref.current.focus();
  assert.equal(focusedCancel, 1);

  const repTree = renderSafetyActionsView({
    matchmaking: buildViewFromState(makeReadyMatched()),
    activeDialog: 'report',
    refs: {
      firstCategoryRadioRef: { current: { focus: () => { focusedRadio += 1; } } }
    }
  });
  let firstRadio = null;
  walkElements(repTree, el => { if (el.type === 'input' && !firstRadio) firstRadio = el; });
  firstRadio.ref.current.focus();
  assert.equal(focusedRadio, 1);
});

async function withMountedSafetyDom(fn) {
  const prev = {
    actFlag: globalThis.IS_REACT_ACT_ENVIRONMENT,
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement
  };

  class MiniEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles ?? true);
      this.cancelable = Boolean(init.cancelable ?? true);
      this.key = init.key ?? '';
      this.defaultPrevented = false;
      this.propagationStopped = false;
      this.target = null;
      this.currentTarget = null;
      this.eventPhase = 0;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this.propagationStopped = true; }
    stopImmediatePropagation() { this.propagationStopped = true; }
  }

  class MiniNode {
    constructor(nodeType, doc) {
      this.nodeType = nodeType;
      this.ownerDocument = doc;
      this.childNodes = [];
      this.parentNode = null;
      this._cap = new Map();
      this._bub = new Map();
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    contains(other) {
      let c = other;
      while (c) { if (c === this) return true; c = c.parentNode; }
      return false;
    }
    appendChild(child) { return this.insertBefore(child, null); }
    insertBefore(child, refNode) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      if (!refNode) { this.childNodes.push(child); return child; }
      const idx = this.childNodes.indexOf(refNode);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) { this.childNodes.splice(idx, 1); child.parentNode = null; }
      return child;
    }
    addEventListener(type, fn, opts) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const map = cap ? this._cap : this._bub;
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    }
    removeEventListener(type, fn, opts) {
      const cap = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      (cap ? this._cap : this._bub).get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      if (!event.target) event.target = this;
      const path = [];
      let c = this;
      while (c) { path.push(c); c = c.parentNode; }
      for (let i = path.length - 1; i >= 0; i--) {
        event.currentTarget = path[i];
        event.eventPhase = 1;
        const set = path[i]._cap.get(event.type);
        if (set) for (const handler of [...set]) handler.call(path[i], event);
        if (event.propagationStopped) return !event.defaultPrevented;
      }
      for (let i = 0; i < path.length; i++) {
        event.currentTarget = path[i];
        event.eventPhase = i === 0 ? 2 : 3;
        const set = path[i]._bub.get(event.type);
        if (set) for (const handler of [...set]) handler.call(path[i], event);
        if (event.propagationStopped || !event.bubbles) break;
      }
      return !event.defaultPrevented;
    }
    querySelectorAll(selector) {
      const matches = [];
      const visit = node => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (matchesMiniSelector(child, selector)) matches.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return matches;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  function matchesMiniSelector(el, selector) {
    const tagMatch = /^([a-zA-Z0-9*]+)?(.*)$/.exec(String(selector).trim());
    if (!tagMatch) return false;
    const [, tag, rest] = tagMatch;
    if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    const attrMatches = [...rest.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
    for (const [, attr, expected] of attrMatches) {
      const actual = attr === 'type'
        ? el.type
        : attr === 'value'
          ? (el.value ?? el.getAttribute(attr))
          : el.getAttribute(attr);
      if (actual === null || actual === undefined) return false;
      if (expected !== undefined && actual !== expected) return false;
    }
    return true;
  }

  class MiniText extends MiniNode {
    constructor(text, doc) { super(3, doc); this._data = String(text ?? ''); }
    get nodeValue() { return this._data; }
    set nodeValue(v) { this._data = String(v ?? ''); }
    get textContent() { return this._data; }
    set textContent(v) { this._data = String(v ?? ''); }
  }

  class MiniElement extends MiniNode {
    constructor(tag, doc) {
      super(1, doc);
      this.tagName = String(tag).toUpperCase();
      this.nodeName = this.tagName;
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this._attrs = new Map();
      this._disabled = false;
      this.style = { setProperty() {}, removeProperty() {} };
      this.onchange = null;
      this.oninput = null;
      this.onclick = null;
    }
    get textContent() { return this.childNodes.map(c => c.textContent ?? '').join(''); }
    set textContent(v) {
      while (this.childNodes.length) this.removeChild(this.childNodes[0]);
      if (v !== '' && v != null) this.appendChild(new MiniText(String(v), this.ownerDocument));
    }
    get innerHTML() {
      return this.childNodes.map(c => (c.nodeType === 3 ? c.textContent : `<${c.tagName.toLowerCase()}>${c.innerHTML}</${c.tagName.toLowerCase()}>`)).join('');
    }
    get className() { return this._attrs.get('class') ?? ''; }
    set className(v) { this.setAttribute('class', v); }
    setAttribute(k, v) {
      const key = String(k);
      this._attrs.set(key, String(v));
      if (key === 'disabled') this._disabled = true;
    }
    getAttribute(k) { return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null; }
    removeAttribute(k) {
      const key = String(k);
      this._attrs.delete(key);
      if (key === 'disabled') this._disabled = false;
    }
    hasAttribute(k) { return this._attrs.has(String(k)); }
    get disabled() { return Boolean(this._disabled); }
    set disabled(v) {
      this._disabled = Boolean(v);
      if (this._disabled) this._attrs.set('disabled', '');
      else this._attrs.delete('disabled');
    }
    get type() { return this._attrs.get('type') ?? ''; }
    set type(v) { this._attrs.set('type', String(v)); }
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  }

  class MiniHTMLElement extends MiniElement {}
  class MiniHTMLIFrameElement extends MiniHTMLElement {}
  class MiniInputElement extends MiniHTMLElement {
    constructor(doc) { super('input', doc); this._checked = false; this._value = ''; this.type = 'text'; }
    get checked() { return this._checked; }
    set checked(v) { this._checked = Boolean(v); }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ''); }
    click() {
      if (this.disabled) return;
      if (this.type === 'radio') this._checked = true;
      this.dispatchEvent(new MiniEvent('click', { bubbles: true }));
    }
  }
  class MiniButtonElement extends MiniHTMLElement {
    get type() { return this._attrs.get('type') ?? 'submit'; }
    set type(v) { this._attrs.set('type', String(v)); }
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new MiniEvent('click', { bubbles: true }));
      if (this.type === 'submit') {
        let p = this.parentNode;
        while (p && p.tagName !== 'FORM') p = p.parentNode;
        p?.dispatchEvent(new MiniEvent('submit', { bubbles: true, cancelable: true }));
      }
    }
  }
  class MiniDoc extends MiniNode {
    constructor() {
      super(9, null);
      this.ownerDocument = this;
      this.activeElement = null;
      this.body = new MiniElement('body', this);
      this.onchange = null;
      this.oninput = null;
    }
    createElement(tag) {
      const lower = String(tag).toLowerCase();
      if (lower === 'input') return new MiniInputElement(this);
      if (lower === 'button') return new MiniButtonElement(tag, this);
      if (lower === 'iframe') return new MiniHTMLIFrameElement(tag, this);
      return new MiniHTMLElement(tag, this);
    }
    createElementNS(_ns, tag) { return this.createElement(tag); }
    createTextNode(text) { return new MiniText(text, this); }
    getElementById() { return null; }
    hasFocus() { return true; }
  }

  const doc = new MiniDoc();
  doc.defaultView = {
    Event: MiniEvent,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniHTMLElement,
    HTMLInputElement: MiniInputElement,
    HTMLIFrameElement: MiniHTMLIFrameElement,
    document: doc,
    navigator: globalThis.navigator
  };

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = doc.defaultView;
  globalThis.document = doc;
  globalThis.Node = MiniNode;
  globalThis.Element = MiniElement;
  globalThis.HTMLElement = MiniHTMLElement;
  globalThis.HTMLInputElement = MiniInputElement;
  globalThis.HTMLIFrameElement = MiniHTMLIFrameElement;

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container);

  const findButton = label => container.querySelectorAll('button').find(b => b.textContent.trim() === label);

  try {
    await fn({ doc, container, root, MiniEvent, act: ReactCjs.act, findButton });
  } finally {
    await ReactCjs.act(async () => {
      root.unmount();
    });
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.actFlag;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.Node = prev.Node;
    globalThis.Element = prev.Element;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.HTMLInputElement = prev.HTMLInputElement;
    globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
  }
}

function createMountedReducerHarness(initialState, { onDispatch } = {}) {
  let state = initialState;
  let nowMs = 10_000;
  let seq = 900;
  let setTick = null;
  let forceFailNextSubmit = false;
  const emits = [];

  const getView = () => buildViewFromState(state, {
    now: nowMs,
    actions: {
      block: () => {
        if (forceFailNextSubmit) return { accepted: false };
        if (!canSubmitCommand(state, 'safety:block', nowMs)) return { accepted: false };
        seq += 1;
        state = reduceMatchmakingState(state, {
          type: 'CMD_START',
          event: 'safety:block',
          requestId: uuid(seq),
          connectionGen: state.connectionGen,
          now: nowMs
        });
        emits.push({ event: 'safety:block', payload: state.pendingIntent.payload });
        onDispatch?.({ event: 'safety:block', payload: state.pendingIntent.payload, applyAck, applyState });
        setTick?.(t => t + 1);
        return { accepted: true };
      },
      report: category => {
        if (forceFailNextSubmit) return { accepted: false };
        if (!canSubmitCommand(state, 'safety:report', nowMs)) return { accepted: false };
        seq += 1;
        state = reduceMatchmakingState(state, {
          type: 'CMD_START',
          event: 'safety:report',
          params: { category },
          requestId: uuid(seq),
          connectionGen: state.connectionGen,
          now: nowMs
        });
        emits.push({ event: 'safety:report', payload: state.pendingIntent.payload });
        onDispatch?.({ event: 'safety:report', payload: state.pendingIntent.payload, applyAck, applyState });
        setTick?.(t => t + 1);
        return { accepted: true };
      },
      retry: () => {
        if (!canRetryPendingMutation(state, nowMs)) return { accepted: false };
        state = reduceMatchmakingState(state, {
          type: 'CMD_RETRY',
          connectionGen: state.connectionGen,
          now: nowMs
        });
        emits.push({ event: state.pendingIntent.event, payload: state.pendingIntent.payload, retry: true });
        onDispatch?.({ event: state.pendingIntent.event, payload: state.pendingIntent.payload, retry: true, applyAck, applyState });
        setTick?.(t => t + 1);
        return { accepted: true };
      },
      requestStatus: () => {
        if (!canSubmitCommand(state, 'match:status', nowMs) || state.statusCheck !== null) return { accepted: false };
        seq += 1;
        const reqId = uuid(seq);
        state = reduceMatchmakingState(state, {
          type: 'STATUS_SYNC_START',
          requestId: reqId,
          connectionGen: state.connectionGen,
          now: nowMs
        });
        onDispatch?.({ event: 'match:status', payload: { requestId: reqId }, applyAck, applyState });
        setTick?.(t => t + 1);
        return { accepted: true };
      }
    }
  });

  function applyAck(event, ack) {
    state = reduceMatchmakingState(state, {
      type: 'ACK_RECEIVED',
      event,
      ack,
      connectionGen: state.connectionGen,
      now: nowMs
    });
    setTick?.(t => t + 1);
  }

  function applyState(action) {
    state = reduceMatchmakingState(state, { ...action, now: action.now ?? nowMs });
    setTick?.(t => t + 1);
  }

  function Wrapper() {
    const [, updateTick] = ReactCjs.useState(0);
    setTick = updateTick;
    return ReactCjs.createElement(SafetyActions, { matchmaking: getView(), now: nowMs });
  }

  return {
    Wrapper,
    emits,
    getState: () => state,
    setNow(t) { nowMs = t; setTick?.(x => x + 1); },
    setForceFailNextSubmit(v) { forceFailNextSubmit = Boolean(v); },
    applyAck,
    applyState
  };
}

test('S11. Mounted React 18 lifecycle: batched fast Report/Block completion, rejection, and double-click guard', async () => {
  // 1 & 3. Fast batched Report completion (null -> 'sending' -> null before commit) + server rejection (REPORT_NOT_PERMITTED)
  await withMountedSafetyDom(async ({ doc, container, root, MiniEvent, act, findButton }) => {
    let serverMode = 'fast_reported';
    const harness = createMountedReducerHarness(makeReadyMatched({ matchId: MATCH_1, revision: 2 }), {
      onDispatch: ({ event, payload, applyAck }) => {
        if (event === 'safety:report' && serverMode === 'fast_reported') {
          applyAck('safety:report', {
            requestId: payload.requestId,
            ok: true,
            code: 'REPORTED',
            message: 'Report received.',
            snapshot: matchedSnap(MATCH_1, payload.knownRevision + 1),
            reportId: REPORT_1,
            retryAfterMs: null
          });
        } else if (event === 'safety:report' && serverMode === 'fast_rejected') {
          applyAck('safety:report', {
            requestId: payload.requestId,
            ok: false,
            code: 'REPORT_NOT_PERMITTED',
            message: 'Action unavailable.',
            snapshot: matchedSnap(MATCH_1, payload.knownRevision),
            reportId: null,
            retryAfterMs: null
          });
        }
      }
    });

    await act(async () => {
      root.render(ReactCjs.createElement(harness.Wrapper));
    });

    // Open Report form and verify focus lands on first radio input
    await act(async () => { findButton('Report partner').click(); });
    const radios = container.querySelectorAll('input[type="radio"]');
    assert.equal(radios.length, 7);
    assert.equal(doc.activeElement, radios[0]);

    // Rapid double click during the same tick BEFORE commit must submit strictly ONCE!
    await act(async () => {
      const harassment = radios.find(r => r.value === 'harassment');
      harassment.click();
    });
    await act(async () => {
      const submitBtn = findButton('Submit report');
      assert.equal(submitBtn.disabled, false);
      submitBtn.click();
      submitBtn.click();
    });

    assert.equal(harness.emits.length, 1);
    assert.equal(harness.getState().pendingIntent, null);
    assert.match(container.textContent, /Report submitted for restricted human review/);
    assert.equal(container.textContent.includes('Report recorded for restricted review.'), false);
    // Task 7: successful report transitions and disables Report control to prevent duplicate submissions without locking Block.
    assert.equal(findButton('Report partner'), undefined);
    assert.equal(findButton('Partner reported').disabled, true);
    assert.equal(findButton('Block partner').disabled, false);

    // 3. Server rejection on an unreported match settles immediately -> leaves Report partner unlocked for retry.
    const rejectHarness = createMountedReducerHarness(makeReadyMatched({ matchId: MATCH_2, revision: 4 }), {
      onDispatch: ({ event, payload, applyAck }) => {
        if (event === 'safety:report') {
          applyAck('safety:report', {
            requestId: payload.requestId,
            ok: false,
            code: 'REPORT_NOT_PERMITTED',
            message: 'Action unavailable.',
            snapshot: matchedSnap(MATCH_2, payload.knownRevision),
            reportId: null,
            retryAfterMs: null
          });
        }
      }
    });
    await act(async () => { root.render(ReactCjs.createElement(rejectHarness.Wrapper)); });
    await act(async () => { findButton('Report partner').click(); });
    await act(async () => { container.querySelector('input[value="spam"]').click(); });
    await act(async () => { findButton('Submit report').click(); });

    assert.equal(rejectHarness.emits.length, 1);
    assert.match(container.textContent, /Reporting is not available for this match\./);
    assert.equal(findButton('Report partner').disabled, false);
    assert.equal(findButton('Block partner').disabled, false);

    // Client refusal ({ accepted: false }) also clears local guard immediately
    rejectHarness.setForceFailNextSubmit(true);
    await act(async () => { findButton('Report partner').click(); });
    await act(async () => { container.querySelector('input[value="other"]').click(); });
    await act(async () => { findButton('Submit report').click(); });
    assert.match(container.textContent, /Report could not be submitted right now/);
    rejectHarness.setForceFailNextSubmit(false);
    await act(async () => { findButton('Cancel').click(); });
    assert.equal(findButton('Block partner').disabled, false);
  });

  // 2. Fast batched Block completion on BOTH previous_match (unchanged contextKey) and active_match
  await withMountedSafetyDom(async ({ container, root, act, findButton }) => {
    const endedAt = 50_000;
    let initState = makeReadyMatched({ matchId: MATCH_1, revision: 2, now: endedAt - 1000 });
    initState = reduceMatchmakingState(initState, {
      type: 'SERVER_EVENT',
      event: 'match:ended',
      payload: {
        matchId: MATCH_1,
        reason: 'partner_left',
        endedAt,
        reportWindowEndsAt: endedAt + REPORT_WINDOW_MS,
        snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' })
      },
      connectionGen: initState.connectionGen,
      now: endedAt + 1000
    });

    const harness = createMountedReducerHarness(initState, {
      onDispatch: ({ event, payload, applyAck }) => {
        if (event === 'safety:block') {
          applyAck('safety:block', {
            requestId: payload.requestId,
            ok: true,
            code: 'BLOCK_ALREADY_EXISTS',
            message: 'Already blocked.',
            snapshot: snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'IDLE', ownership: 'self' }),
            reportId: null,
            retryAfterMs: null
          });
        }
      }
    });
    harness.setNow(endedAt + 1000);

    await act(async () => {
      root.render(ReactCjs.createElement(harness.Wrapper));
    });

    await act(async () => { findButton('Block previous partner').click(); });
    await act(async () => {
      const confirm = findButton('Confirm block');
      confirm.click();
      confirm.click(); // Same-tick rapid double-click blocked!
    });

    assert.equal(harness.emits.length, 1);
    assert.match(container.textContent, /This partner was already blocked/);
    // Even though contextKey stayed ended:MATCH_1 and settled in one React batch, controls unlock cleanly!
    assert.equal(findButton('Block previous partner').disabled, false);
    assert.equal(findButton('Report previous partner').disabled, false);

    // 2b. Fast batched active BLOCKED transitioning active -> ended also unlocks Previous match controls cleanly
    const activeHarness = createMountedReducerHarness(makeReadyMatched({ matchId: MATCH_1, revision: 2 }), {
      onDispatch: ({ event, payload, applyAck, applyState }) => {
        if (event === 'safety:block') {
          const endedSnap = snap({ epoch: EPOCH_1, revision: payload.knownRevision + 1, state: 'IDLE', ownership: 'none' });
          applyState({
            type: 'SERVER_EVENT',
            event: 'match:ended',
            payload: { matchId: MATCH_1, reason: 'left', endedAt: 10_000, reportWindowEndsAt: 10_000 + REPORT_WINDOW_MS, snapshot: endedSnap },
            connectionGen: activeHarness.getState().connectionGen
          });
          applyAck('safety:block', {
            requestId: payload.requestId,
            ok: true,
            code: 'BLOCKED',
            message: 'Blocked.',
            snapshot: endedSnap,
            reportId: null,
            retryAfterMs: null
          });
        }
      }
    });
    await act(async () => { root.render(ReactCjs.createElement(activeHarness.Wrapper)); });
    await act(async () => { findButton('Block partner').click(); });
    await act(async () => { findButton('Confirm block').click(); });
    assert.match(container.textContent, /Partner blocked\./);
    assert.equal(findButton('Block previous partner').disabled, false);
    assert.equal(findButton('Report previous partner').disabled, false);
  });
});

test('S12. Mounted React 18 lifecycle: lost safety ack uncertainty, STATE refusal, and retry completion', async () => {
  await withMountedSafetyDom(async ({ container, root, act, findButton }) => {
    const harness = createMountedReducerHarness(makeReadyMatched({ matchId: MATCH_1, revision: 2 }), {
      onDispatch: ({ event, payload, retry, applyAck }) => {
        if (event === 'match:status') {
          applyAck('match:status', {
            requestId: payload.requestId,
            ok: true,
            code: 'STATE',
            message: 'Current state.',
            snapshot: matchedSnap(MATCH_1, 2),
            reportId: null,
            retryAfterMs: null
          });
        } else if (event === 'safety:report' && retry) {
          // Completion after uncertain retry happens synchronously/batched
          applyAck('safety:report', {
            requestId: payload.requestId,
            ok: true,
            code: 'REPORTED',
            message: 'Report received.',
            snapshot: matchedSnap(MATCH_1, payload.knownRevision + 1),
            reportId: REPORT_1,
            retryAfterMs: null
          });
        }
      }
    });

    await act(async () => { root.render(ReactCjs.createElement(harness.Wrapper)); });
    await act(async () => { findButton('Report partner').click(); });
    await act(async () => { container.querySelector('input[value="spam"]').click(); });
    await act(async () => { findButton('Submit report').click(); });

    const originalRequestId = harness.emits[0].payload.requestId;
    assert.equal(harness.getState().pendingIntent.phase, 'sending');
    assert.equal(findButton('Block partner').disabled, true);
    assert.equal(findButton('Report partner').disabled, true);

    // Timeout -> pendingIntent.phase = 'uncertain'; match:status STATE must NOT mark report saved or unlock duplicate sends!
    await act(async () => {
      harness.setNow(10_000 + CLIENT_ACK_WAIT_MS);
      harness.applyState({
        type: 'CMD_ACK_TIMEOUT_10S',
        requestId: originalRequestId,
        attempt: 0,
        connectionGen: harness.getState().connectionGen,
        now: 10_000 + CLIENT_ACK_WAIT_MS
      });
    });
    assert.equal(harness.getState().pendingIntent.phase, 'uncertain');
    assert.match(container.textContent, /A status response alone does not prove it was saved/);
    assert.equal(findButton('Block partner').disabled, true);
    assert.equal(findButton('Report partner').disabled, true);

    await act(async () => { findButton('Check status').click(); });
    assert.equal(harness.getState().pendingIntent.phase, 'uncertain');
    assert.equal(/Report submitted/.test(container.textContent), false);
    assert.equal(findButton('Block partner').disabled, true);
    assert.equal(findButton('Report partner').disabled, true);

    // Retry reuses exact same requestId, completes, removes retry prompt, and transitions Report -> disabled Partner reported!
    await act(async () => { findButton('Retry safety request').click(); });
    assert.equal(harness.emits.length, 2);
    assert.equal(harness.emits[1].retry, true);
    assert.equal(harness.emits[1].payload.requestId, originalRequestId);
    assert.equal(harness.getState().pendingIntent, null);
    assert.match(container.textContent, /Report submitted for restricted human review/);
    assert.equal(container.textContent.includes('Report recorded for restricted review.'), false);
    assert.equal(findButton('Retry safety request'), undefined);
    assert.equal(findButton('Block partner').disabled, false);
    assert.equal(findButton('Report partner'), undefined);
    assert.equal(findButton('Partner reported').disabled, true);
  });
});

test('S13. Mounted React 18 lifecycle: target switch and window expiration reset open forms, plus Escape focus return', async () => {
  // 7. Target change while report form is open closes old form and wipes category/error
  await withMountedSafetyDom(async ({ doc, container, root, MiniEvent, act, findButton }) => {
    const harness = createMountedReducerHarness(makeReadyMatched({ matchId: MATCH_1, revision: 2 }));
    await act(async () => { root.render(ReactCjs.createElement(harness.Wrapper)); });

    // Open block dialog and press Escape -> restores focus to trigger button without emitting block
    await act(async () => { findButton('Block partner').click(); });
    const cancelBtn = findButton('Cancel');
    assert.equal(doc.activeElement, cancelBtn);
    await act(async () => {
      container.querySelector('[role="dialog"]').dispatchEvent(new MiniEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(findButton('Confirm block'), undefined);
    assert.equal(doc.activeElement, findButton('Block partner'));
    assert.equal(harness.emits.length, 0);

    // Open Report form, trigger empty-category form submit validation, select harassment, then switch active target to MATCH_2
    await act(async () => { findButton('Report partner').click(); });
    assert.equal(findButton('Submit report').disabled, true);
    await act(async () => {
      container.querySelector('form').dispatchEvent(new MiniEvent('submit', { bubbles: true, cancelable: true }));
    });
    assert.match(container.textContent, /Select one approved report category/);
    await act(async () => { container.querySelector('input[value="harassment"]').click(); });
    assert.equal(container.querySelector('input[value="harassment"]').checked, true);

    await act(async () => {
      harness.applyState({
        type: 'SERVER_EVENT',
        event: 'match:found',
        payload: { matchId: MATCH_2, mode: 'text', partner: PARTNER, snapshot: matchedSnap(MATCH_2, 5) },
        connectionGen: harness.getState().connectionGen
      });
    });

    assert.equal(findButton('Submit report'), undefined);
    assert.equal(/Select one approved report category/.test(container.textContent), false);

    // Re-open on MATCH_2 -> fresh form (nothing preselected) and binds MATCH_2 cleanly
    await act(async () => { findButton('Report partner').click(); });
    assert.equal(container.querySelectorAll('input[type="radio"]').every(r => !r.checked), true);
    await act(async () => { container.querySelector('input[value="other"]').click(); });
    await act(async () => { findButton('Submit report').click(); });
    assert.equal(harness.emits[0].payload.matchId, MATCH_2);
  });

  // 8. Safety-window expiration while report form is open clears UI and guards without leaking to later matches
  await withMountedSafetyDom(async ({ container, root, act, findButton }) => {
    const endedAt = 20_000;
    const deadline = endedAt + REPORT_WINDOW_MS;
    let init = makeReadyMatched({ matchId: MATCH_1, revision: 2, now: endedAt - 1000 });
    init = reduceMatchmakingState(init, {
      type: 'SERVER_EVENT',
      event: 'match:ended',
      payload: {
        matchId: MATCH_1,
        reason: 'partner_left',
        endedAt,
        reportWindowEndsAt: deadline,
        snapshot: snap({ epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'self' })
      },
      connectionGen: init.connectionGen,
      now: endedAt
    });

    const harness = createMountedReducerHarness(init);
    await act(async () => {
      harness.setNow(deadline - 500);
      root.render(ReactCjs.createElement(harness.Wrapper));
    });

    await act(async () => { findButton('Report previous partner').click(); });
    await act(async () => { container.querySelector('input[value="spam"]').click(); });
    assert.equal(findButton('Submit report').disabled, false);

    // Window expires at exact deadline while form is open
    await act(async () => { harness.setNow(deadline); });
    assert.equal(container.textContent, '');
    assert.equal(findButton('Submit report'), undefined);

    // Later new match appears -> mounted component opens cleanly without stale form/error/guard
    await act(async () => {
      harness.applyState({
        type: 'SERVER_EVENT',
        event: 'match:found',
        payload: { matchId: MATCH_2, mode: 'text', partner: PARTNER, snapshot: matchedSnap(MATCH_2, 4) },
        connectionGen: harness.getState().connectionGen,
        now: deadline + 1000
      });
    });
    assert.equal(findButton('Submit report'), undefined);
    assert.equal(findButton('Block partner').disabled, false);
    assert.equal(findButton('Report partner').disabled, false);
  });
});
