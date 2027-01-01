import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import {
  CLIENT_ACK_WAIT_MS,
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

const panelMod = loadCompiledModule('src/matchmaking/MatchmakingPanel.jsx');
const MatchmakingPanel = panelMod.default;
const {
  derivePanelDescriptor,
  formatCountdown,
  renderMatchmakingPanelView
} = panelMod;
const AppMod = loadCompiledModule('src/App.jsx');
const App = AppMod.default;

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER_A = uuid(101);
const EPOCH_1 = uuid(201);
const SEARCH_1 = uuid(301);
const MATCH_1 = uuid(401);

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

function buildSnapshotFromState(state, {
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

function makeReadyState(snapshot = snap(), { userId = USER_A, now = 1000 } = {}) {
  let s = createInitialMatchmakingState();
  s = reduceMatchmakingState(s, { type: 'AUTH_AUTHENTICATED', userId, now });
  s = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now });
  s = reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: 'authenticated', payload: { userId }, connectionGen: s.connectionGen, now });
  s = reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: 'match:state', payload: { snapshot }, connectionGen: s.connectionGen, now });
  return s;
}

function extractText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object' && node.props) return extractText(node.props.children);
  return '';
}

function collectButtons(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectButtons(child, out);
    return out;
  }
  if (node.type === 'button') {
    out.push({
      label: extractText(node.props.children).trim(),
      ariaLabel: node.props['aria-label'] ?? null,
      disabled: Boolean(node.props.disabled),
      onClick: node.props.onClick
    });
  }
  if (node.props?.children) {
    collectButtons(node.props.children, out);
  }
  return out;
}

async function waitForCondition(predicate, { timeoutMs = 3000, stepMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, stepMs));
  }
  assert.fail('Condition not satisfied within timeout.');
}

test('U1. App.jsx preserves Phase 0 authentication & homepage WIP with single useMatchmaking controller', async () => {
  const [appSrc, cssSrc] = await Promise.all([
    fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/styles.css', import.meta.url), 'utf8')
  ]);

  // One matchmaking hook mount only; raw duplicate io() effect removed from App.jsx.
  const hookMounts = appSrc.match(/\buseMatchmaking\s*\(/g) ?? [];
  assert.equal(hookMounts.length, 1);
  assert.equal(/\bio\s*\(/.test(appSrc), false);

  // Preserved Phase 0 auth endpoints & harmonized interactive vector/DOM hero brand preview.
  assert.match(appSrc, /\/auth\/me/);
  assert.match(appSrc, /\/auth\/request-otp/);
  assert.match(appSrc, /\/auth\/verify-otp/);
  assert.match(appSrc, /\/auth\/logout/);
  assert.match(appSrc, /HeroBrandPreview/);
  assert.match(appSrc, /Start chatting/);
  assert.match(appSrc, /matchmaking\.logout\(/);
  assert.match(appSrc, /onAuthInvalidated:\s*handleAuthInvalidated/);

  // Isolated .matchmaking-* classes added without wiping existing landing styles.
  assert.match(cssSrc, /\.landing-page/);
  assert.match(cssSrc, /\.hero-join/);
  assert.match(cssSrc, /\.matchmaking-shell/);
  assert.match(cssSrc, /\.matchmaking-card/);
  assert.match(cssSrc, /:focus-visible/);

  // SSR render of App preserves unauthenticated homepage intact without browser globals.
  const html = renderToString(React.createElement(React.StrictMode, null, React.createElement(App)));
  assert.match(html, /class="landing-page"/);
  assert.match(html, /class="hero-art hero-brand-stage"/);
  assert.match(html, /Start chatting/);
});

test('U2 & U3. Checking, anonymous, Phase 0 disabled, connecting, backend unreachable, origin blocked, and identity conflict states', () => {
  // Checking authentication
  const checkingState = createInitialMatchmakingState({ authStatus: 'checking' });
  const checkingHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, {
    matchmaking: buildSnapshotFromState(checkingState, { health: { status: 'idle', availability: null }, connected: false })
  }));
  assert.match(checkingHtml, /data-screen="checking"/);
  assert.match(checkingHtml, /Checking your campus session/);

  // Anonymous state with sign-in CTA
  let openedAuth = 0;
  const anonState = createInitialMatchmakingState({ authStatus: 'anonymous' });
  const anonTree = renderMatchmakingPanelView({
    matchmaking: buildSnapshotFromState(anonState, { health: { status: 'idle', availability: null }, connected: false }),
    onOpenAuth: () => { openedAuth += 1; }
  });
  const anonButtons = collectButtons(anonTree);
  assert.equal(anonButtons.length, 1);
  assert.equal(anonButtons[0].label, 'Verify college email');
  anonButtons[0].onClick();
  assert.equal(openedAuth, 1);

  // Disabled backend chats state
  let disabledState = reduceMatchmakingState(createInitialMatchmakingState({ authStatus: 'authenticated', userId: USER_A }), {
    type: 'HEALTH_CLASSIFIED',
    health: { ok: true, service: 'chatzy-api' },
    now: 1000
  });
  const disabledHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, {
    matchmaking: buildSnapshotFromState(disabledState, { health: { status: 'disabled', availability: null }, connected: false })
  }));
  assert.match(disabledHtml, /data-screen="disabled"/);
  assert.match(disabledHtml, /Live matching and 1:1 chats are currently unavailable on this server/);
  assert.equal(/Start searching|Skip partner/.test(disabledHtml), false);

  // Connecting state
  let connectingState = reduceMatchmakingState(createInitialMatchmakingState({ authStatus: 'authenticated', userId: USER_A }), {
    type: 'SOCKET_CONNECTING',
    now: 1000
  });
  const connectingHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, {
    matchmaking: buildSnapshotFromState(connectingState, { health: { status: 'enabled', availability: 'READY' }, connected: false })
  }));
  assert.match(connectingHtml, /data-screen="connecting"/);
  assert.match(connectingHtml, /Connecting to live matchmaking/);

  // Backend unreachable -> retry reconnecting button wired
  let reconnectClicks = 0;
  const unreachableState = createInitialMatchmakingState({ authStatus: 'authenticated', userId: USER_A });
  const unreachableTree = renderMatchmakingPanelView({
    matchmaking: buildSnapshotFromState(unreachableState, {
      health: { status: 'unreachable', availability: null },
      connected: false,
      actions: { reconnect: () => { reconnectClicks += 1; } }
    })
  });
  const unreachableHtml = renderToStaticMarkup(unreachableTree);
  assert.match(unreachableHtml, /data-screen="unavailable"/);
  assert.match(unreachableHtml, /Matchmaking service is temporarily unreachable/);
  const retryConnBtn = collectButtons(unreachableTree).find(b => b.label === 'Try reconnecting');
  assert.ok(retryConnBtn);
  assert.equal(retryConnBtn.disabled, false);
  retryConnBtn.onClick();
  assert.equal(reconnectClicks, 1);

  // Origin blocked -> no fake reconnect button
  const originBlockedState = reduceMatchmakingState(connectingState, {
    type: 'SOCKET_CONNECT_ERROR',
    connectionGen: connectingState.connectionGen,
    message: 'Forbidden origin',
    now: 1100
  });
  const originTree = renderMatchmakingPanelView({
    matchmaking: buildSnapshotFromState(originBlockedState, {
      health: { status: 'enabled', availability: 'READY' },
      connected: false
    })
  });
  assert.match(renderToStaticMarkup(originTree), /Connection blocked for this browser origin/);
  assert.equal(collectButtons(originTree).length, 0);

  // Identity mismatch blocked -> session revalidation prompt
  const ready = makeReadyState(snap());
  const mismatchState = reduceMatchmakingState(ready, {
    type: 'SERVER_EVENT',
    event: 'authenticated',
    payload: { userId: uuid(999) },
    connectionGen: ready.connectionGen,
    now: 1200
  });
  const mismatchTree = renderMatchmakingPanelView({
    matchmaking: buildSnapshotFromState(mismatchState, { connected: false })
  });
  assert.match(renderToStaticMarkup(mismatchTree), /Session revalidation required/);
  assert.equal(collectButtons(mismatchTree).length, 0);
});

test('U4 & U5. Start/Cancel/Skip/Leave/Release controls and server-deadline countdown without aria-live spam', () => {
  const calls = [];
  const actions = {
    join: () => calls.push('join'),
    cancel: () => calls.push('cancel'),
    skip: () => calls.push('skip'),
    leave: () => calls.push('leave'),
    requestStatus: () => calls.push('status')
  };

  // IDLE with ownership 'none' -> Start searching enabled, no Release ownership button.
  const idleNone = makeReadyState(snap({ revision: 1, state: 'IDLE', ownership: 'none' }));
  const idleNoneTree = renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(idleNone, { actions }) });
  const idleNoneButtons = collectButtons(idleNoneTree);
  assert.equal(idleNoneButtons.some(b => b.label === 'Release ownership'), false);
  const startBtn = idleNoneButtons.find(b => b.label === 'Start searching');
  assert.ok(startBtn && !startBtn.disabled);
  startBtn.onClick();
  assert.deepEqual(calls.slice(-1), ['join']);

  // Pre-ack pending join in IDLE disables duplicate Start and allows Cancel pending search -> leave()
  const preAck = reduceMatchmakingState(idleNone, {
    type: 'CMD_START',
    event: 'match:join',
    requestId: uuid(800),
    connectionGen: idleNone.connectionGen,
    now: 2000
  });
  const preAckTree = renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(preAck, { now: 2000, actions }) });
  const preAckButtons = collectButtons(preAckTree);
  assert.equal(preAckButtons.find(b => b.label === 'Starting search…')?.disabled, true);
  const cancelPendingBtn = preAckButtons.find(b => b.label === 'Cancel pending search');
  assert.ok(cancelPendingBtn && !cancelPendingBtn.disabled);
  cancelPendingBtn.onClick();
  assert.deepEqual(calls.slice(-1), ['leave']);

  // IDLE with ownership 'self' shows distinct ownership state and Release tab control -> leave()
  const idleSelf = makeReadyState(snap({ revision: 2, state: 'IDLE', ownership: 'self' }));
  const idleSelfTree = renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(idleSelf, { actions }) });
  assert.match(renderToStaticMarkup(idleSelfTree), /data-screen="idle_self"/);
  assert.match(renderToStaticMarkup(idleSelfTree), /holds active ownership/);
  const releaseBtn = collectButtons(idleSelfTree).find(b => b.label === 'Release tab control');
  assert.ok(releaseBtn && !releaseBtn.disabled);
  releaseBtn.onClick();
  assert.deepEqual(calls.slice(-1), ['leave']);

  // QUEUED countdown reads strictly from search.deadlineAt without resetting on rerenders & outside aria-live.
  const queued = makeReadyState(snap({
    revision: 3,
    state: 'QUEUED',
    ownership: 'self',
    search: { searchId: SEARCH_1, deadlineAt: 100_000 }
  }));
  const treeT0 = renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(queued, { now: 5_000, actions }), now: 5_000 });
  const treeT1 = renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(queued, { now: 55_000, actions }), now: 55_000 });
  const htmlT0 = renderToStaticMarkup(treeT0);
  const htmlT1 = renderToStaticMarkup(treeT1);
  assert.match(htmlT0, /data-screen="queued"/);
  assert.match(htmlT0, /1:35/);
  assert.match(htmlT1, /0:45/);
  // aria-live="polite" region contains discrete announcement only, never dynamic countdown ticks:
  const liveMatch = htmlT0.match(/aria-live="polite"[^>]*>([^<]+)</);
  assert.ok(liveMatch && !/1:35/.test(liveMatch[1]));
  assert.match(htmlT0, /aria-live="off"/);

  const qBtns = collectButtons(treeT0);
  qBtns.find(b => b.label === 'Cancel search').onClick();
  qBtns.find(b => b.label === 'Leave session').onClick();
  qBtns.find(b => b.label === 'Refresh status').onClick();
  assert.deepEqual(calls.slice(-3), ['cancel', 'leave', 'status']);

  // MATCHING state renders pairing screen cleanly
  const matching = makeReadyState(snap({
    revision: 4,
    state: 'MATCHING',
    ownership: 'self',
    search: { searchId: SEARCH_1, deadlineAt: 100_000 }
  }));
  assert.match(renderToStaticMarkup(renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(matching, { now: 90_000 }), now: 90_000 })), /data-screen="matching"/);

  // SEARCH_TIMEOUT surface notice
  const timedOut = reduceMatchmakingState(queued, {
    type: 'SERVER_EVENT',
    event: 'match:timeout',
    payload: { searchId: SEARCH_1, code: 'SEARCH_TIMEOUT', snapshot: snap({ revision: 5, state: 'IDLE', ownership: 'none' }) },
    connectionGen: queued.connectionGen,
    now: 100_000
  });
  assert.match(renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: buildSnapshotFromState(timedOut, { now: 100_000 }) })), /Search deadline expired/);

  // MATCHED Skip & Leave buttons
  const matched = makeReadyState(snap({
    revision: 6,
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_1, mode: 'text', partner: PARTNER }
  }));
  const matchedTree = renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(matched, { actions }) });
  const mBtns = collectButtons(matchedTree);
  mBtns.find(b => b.label === 'Skip partner').onClick();
  mBtns.find(b => b.label === 'Leave match').onClick();
  assert.deepEqual(calls.slice(-2), ['skip', 'leave']);
});

test('U6, U7 & U8. MATCHED privacy, secondary-tab read-only, pending/uncertain/status-timeout, RECOVERING/DRAINING, and cooldowns', () => {
  // MATCHED uses approved partner projection only & hides matchId/chat/safety placeholders.
  let matched = makeReadyState(snap({
    revision: 2,
    state: 'MATCHED',
    ownership: 'self',
    match: { matchId: MATCH_1, mode: 'text', partner: PARTNER }
  }), { now: 1000 });
  matched = reduceMatchmakingState(matched, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_1, mode: 'text', partner: PARTNER, snapshot: matched.snapshot },
    connectionGen: matched.connectionGen,
    now: 1000
  });
  const matchedHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: buildSnapshotFromState(matched, { now: 1500 }) }));
  assert.match(matchedHtml, /Verified partner/);
  assert.match(matchedHtml, /Verified college email/);
  assert.match(matchedHtml, /18\+ attested/);
  assert.match(matchedHtml, /Ephemeral text chat is active/);
  assert.match(matchedHtml, /role="log"/);
  assert.match(matchedHtml, /<textarea/i);
  assert.match(matchedHtml, /Send message/);
  assert.equal(matchedHtml.includes(MATCH_1), false);
  assert.equal(matchedHtml.includes(USER_A), false);

  // ENDED IDLE preserves recentSafety on hook context while exposing integrated SafetyActions controls without matchId/reportId leakage.
  const endedAt = 2000;
  const endedIdle = reduceMatchmakingState(matched, {
    type: 'SERVER_EVENT',
    event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'partner_left', endedAt, reportWindowEndsAt: endedAt + REPORT_WINDOW_MS, snapshot: snap({ revision: 3, state: 'IDLE', ownership: 'self' }) },
    connectionGen: matched.connectionGen,
    now: 2100
  });
  const endedSnap = buildSnapshotFromState(endedIdle, { now: 2100 });
  assert.equal(endedSnap.recentSafety?.matchId, MATCH_1);
  const endedHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: endedSnap }));
  assert.match(endedHtml, /data-screen="ended_idle"/);
  assert.match(endedHtml, /previous match has ended/i);
  assert.equal(endedHtml.includes(MATCH_1), false);
  assert.equal(/<input[^>]+type="text"|<textarea/i.test(endedHtml), false);

  // Secondary tab read-only
  let statusCalls = 0;
  let retryCalls = 0;
  let reconnectCalls = 0;
  const other = makeReadyState(snap({ revision: 4, state: 'MATCHED', ownership: 'other' }));
  const otherTree = renderMatchmakingPanelView({
    matchmaking: buildSnapshotFromState(other, { actions: { requestStatus: () => { statusCalls += 1; } } })
  });
  const otherHtml = renderToStaticMarkup(otherTree);
  assert.match(otherHtml, /data-screen="other_owner"/);
  assert.match(otherHtml, /Matchmaking is active in another tab/);
  const otherBtns = collectButtons(otherTree);
  assert.equal(otherBtns.length, 1);
  assert.equal(otherBtns[0].label, 'Refresh status');
  otherBtns[0].onClick();
  assert.equal(statusCalls, 1);

  // Uncertain pending operation + Retry
  let uncertain = makeReadyState(snap({ revision: 1, state: 'IDLE', ownership: 'none' }), { now: 1000 });
  uncertain = reduceMatchmakingState(uncertain, { type: 'CMD_START', event: 'match:join', requestId: uuid(901), connectionGen: uncertain.connectionGen, now: 1000 });
  uncertain = reduceMatchmakingState(uncertain, { type: 'CMD_ACK_TIMEOUT_10S', requestId: uuid(901), connectionGen: uncertain.connectionGen, now: 1000 + CLIENT_ACK_WAIT_MS });
  const uncertainTree = renderMatchmakingPanelView({
    matchmaking: buildSnapshotFromState(uncertain, {
      now: 11_000,
      actions: { retry: () => { retryCalls += 1; }, requestStatus: () => { statusCalls += 1; } }
    }),
    now: 11_000
  });
  const uncertainHtml = renderToStaticMarkup(uncertainTree);
  assert.match(uncertainHtml, /Action not yet confirmed/);
  const retryBtn = collectButtons(uncertainTree).find(b => b.label === 'Retry request');
  assert.ok(retryBtn && !retryBtn.disabled);
  retryBtn.onClick();
  assert.equal(retryCalls, 1);

  // RECOVERING & DRAINING pause retry and join/skip cleanly
  const recovering = reduceMatchmakingState(uncertain, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ revision: 2, state: 'IDLE', ownership: 'none', availability: 'RECOVERING' }) },
    connectionGen: uncertain.connectionGen,
    now: 11_100
  });
  const recoveringTree = renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(recovering, { now: 11_100 }), now: 11_100 });
  assert.match(renderToStaticMarkup(recoveringTree), /Service recovering/);
  assert.equal(collectButtons(recoveringTree).find(b => b.label === 'Retry request')?.disabled, true);
  assert.equal(collectButtons(recoveringTree).find(b => b.label === 'Start searching')?.disabled, true);

  const draining = reduceMatchmakingState(uncertain, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ revision: 2, state: 'IDLE', ownership: 'none', availability: 'DRAINING' }) },
    connectionGen: uncertain.connectionGen,
    now: 11_100
  });
  assert.match(renderToStaticMarkup(renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(draining, { now: 11_100 }), now: 11_100 })), /Server draining/);

  // Status timeout recovery view
  let statusSync = reduceMatchmakingState(createInitialMatchmakingState({ authStatus: 'authenticated', userId: USER_A }), {
    type: 'SOCKET_CONNECTING',
    now: 1000
  });
  statusSync = reduceMatchmakingState(statusSync, {
    type: 'SERVER_EVENT',
    event: 'authenticated',
    payload: { userId: USER_A },
    connectionGen: statusSync.connectionGen,
    now: 1010
  });
  statusSync = reduceMatchmakingState(statusSync, {
    type: 'STATUS_SYNC_START',
    requestId: uuid(902),
    connectionGen: statusSync.connectionGen,
    now: 4000
  });
  statusSync = reduceMatchmakingState(statusSync, {
    type: 'STATUS_SYNC_TIMEOUT',
    requestId: uuid(902),
    connectionGen: statusSync.connectionGen,
    now: 4000 + CLIENT_ACK_WAIT_MS
  });
  const timeoutTree = renderMatchmakingPanelView({
    matchmaking: buildSnapshotFromState(statusSync, {
      connected: true,
      now: 14_000,
      actions: { requestStatus: () => { statusCalls += 1; }, reconnect: () => { reconnectCalls += 1; } }
    }),
    now: 14_000
  });
  assert.match(renderToStaticMarkup(timeoutTree), /data-screen="status_timeout"/);
  const tBtns = collectButtons(timeoutTree);
  tBtns.find(b => b.label === 'Refresh status').onClick();
  tBtns.find(b => b.label === 'Reconnect').onClick();
  assert.equal(statusCalls, 2);
  assert.equal(reconnectCalls, 1);

  // Skip cooldown disables Skip and displays countdown
  let skipCd = reduceMatchmakingState(matched, { type: 'CMD_START', event: 'match:skip', requestId: uuid(903), connectionGen: matched.connectionGen, now: 5000 });
  skipCd = reduceMatchmakingState(skipCd, {
    type: 'ACK_RECEIVED',
    event: 'match:skip',
    ack: { requestId: uuid(903), ok: false, code: 'SKIP_COOLDOWN', message: 'Wait before skipping again.', snapshot: matched.snapshot, reportId: null, retryAfterMs: 4000 },
    connectionGen: skipCd.connectionGen,
    now: 5000
  });
  const cdTree = renderMatchmakingPanelView({ matchmaking: buildSnapshotFromState(skipCd, { now: 5500 }), now: 5500 });
  const cdHtml = renderToStaticMarkup(cdTree);
  assert.match(cdHtml, /Skip cooldown active — 0:04 remaining/);
  assert.equal(collectButtons(cdTree).find(b => /Wait 0:04/.test(b.label))?.disabled, true);

  // Raw UUID strings inside notices are sanitized out
  const unsafeDesc = derivePanelDescriptor({
    viewMode: 'idle',
    state: {
      ...makeReadyState(snap()),
      notice: { code: 'RAW', message: `Internal debug match ${MATCH_1}`, tone: 'info' }
    }
  }, 1000);
  assert.equal(unsafeDesc.safeNotice.text.includes(MATCH_1), false);
  assert.equal(formatCountdown(0), '0:00');
});

test('U9. Loopback controller + MatchmakingPanel actions and logout 200 / HTTP 500 preservation', async t => {
  let logoutStatus = 500;
  let respondToStatus = true;

  const httpServer = http.createServer((req, res) => {
    const origin = req.headers.origin;
    if (origin === 'http://localhost:5173') {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    if (req.url === '/api/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }));
      return;
    }
    if (req.url === '/api/auth/logout' && req.method === 'POST') {
      res.writeHead(logoutStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(logoutStatus === 200 ? { message: 'Signed out.' } : { error: 'Database unavailable.' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const io = new SocketIOServer(httpServer, {
    cors: { origin: 'http://localhost:5173', credentials: true }
  });

  const receivedEvents = [];
  io.on('connection', socket => {
    socket.onAny((event, payload, ack) => {
      receivedEvents.push({ event, payload });
      if (event === 'match:join') {
        const queued = snap({ epoch: EPOCH_1, revision: 2, state: 'QUEUED', ownership: 'self', search: { searchId: SEARCH_1, deadlineAt: Date.now() + 90_000 } });
        socket.emit('match:queued', { searchId: SEARCH_1, deadlineAt: queued.search.deadlineAt, snapshot: queued });
        ack({ requestId: payload.requestId, ok: true, code: 'JOINED', message: 'Search started.', snapshot: queued, reportId: null, retryAfterMs: null });
      } else if (event === 'match:status' && respondToStatus) {
        const idle = snap({ epoch: EPOCH_1, revision: 10, state: 'IDLE', ownership: 'none' });
        ack({ requestId: payload.requestId, ok: true, code: 'STATE', message: 'Current state.', snapshot: idle, reportId: null, retryAfterMs: null });
      }
    });
    socket.emit('authenticated', { userId: USER_A });
    socket.emit('match:state', { snapshot: snap({ epoch: EPOCH_1, revision: 1, state: 'IDLE', ownership: 'none' }) });
  });

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  httpServer.keepAliveTimeout = 20;
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    io.disconnectSockets?.(true);
    const closed = new Promise(resolve => io.close(() => resolve()));
    httpServer.closeAllConnections?.();
    await closed;
    if (httpServer.listening) await new Promise(resolve => httpServer.close(() => resolve()));
  });

  const ctrl = createMatchmakingController({
    apiUrl: baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    socketOptions: {
      reconnection: false,
      extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=token-a' }
    }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();
  await waitForCondition(() => ctrl.getState().transport === 'ready');

  const hookView = () => ({
    ...ctrl.getSnapshot(),
    join: () => ctrl.join(),
    cancel: () => ctrl.cancel(),
    skip: () => ctrl.skip(),
    leave: () => ctrl.leave(),
    requestStatus: () => ctrl.requestStatus(),
    retry: () => ctrl.retryPending(),
    block: () => ctrl.block(),
    report: cat => ctrl.report(cat),
    reconnect: () => ctrl.reconnect(),
    logout: fn => ctrl.logout(fn),
    recheckDeadlines: () => ctrl.recheckDeadlines()
  });

  // Real UI Start button invokes ctrl.join() -> loopback emits match:queued -> UI switches to queued without match IDs.
  const startTree = renderMatchmakingPanelView({ matchmaking: hookView() });
  collectButtons(startTree).find(b => b.label === 'Start searching').onClick();
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'QUEUED');
  assert.equal(receivedEvents.some(e => e.event === 'match:join'), true);
  assert.match(renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: hookView() })), /data-screen="queued"/);

  // Move to MATCHED -> simulate HTTP 500 logout failure -> preserves authenticated session while clearing interrupted MATCHED.
  const sock = [...io.sockets.sockets.values()][0];
  sock.emit('match:found', {
    matchId: MATCH_1,
    mode: 'text',
    partner: PARTNER,
    snapshot: snap({ epoch: EPOCH_1, revision: 5, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_1, mode: 'text', partner: PARTNER } })
  });
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'MATCHED');
  const liveMatchedHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, { matchmaking: hookView() }));
  assert.match(liveMatchedHtml, /Verified partner/);
  assert.equal(liveMatchedHtml.includes(MATCH_1), false);

  logoutStatus = 500;
  const failLogout = await ctrl.logout();
  assert.equal(failLogout.ok, false);
  assert.equal(ctrl.getState().auth.status, 'authenticated');
  assert.equal(ctrl.getState().recentMatch, null);
  await waitForCondition(() => ctrl.getState().snapshot?.state === 'IDLE');

  // HTTP 200 logout closes socket cleanly & resets to anonymous UI state.
  logoutStatus = 200;
  const okLogout = await ctrl.logout();
  assert.equal(okLogout.ok, true);
  assert.equal(ctrl.getState().auth.status, 'anonymous');
  assert.equal(ctrl.getSocketCount(), 0);
});

test('U9. Gate 4 regression: App.jsx navigation and disabled UI selectors align with integration auth-flow & browser helper', async () => {
  const [appSrc, panelSrc, authFlowSrc, browserSrc] = await Promise.all([
    fs.readFile(new URL('../src/App.jsx', import.meta.url), 'utf8'),
    fs.readFile(new URL('../src/matchmaking/MatchmakingPanel.jsx', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../backend/tests/integration/auth-flow.test.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../backend/tests/helpers/browser.js', import.meta.url), 'utf8')
  ]);

  // Verify App.jsx exposes updated signed-in navigation, student-friendly disabled status, and Chats fallback DOM structure.
  assert.match(appSrc, /matchmaking-account-card/);
  assert.match(appSrc, /You&apos;re connected\.|You're connected\./);
  assert.match(appSrc, /className="socket-row"/);
  assert.match(appSrc, /paused on server/);
  assert.match(appSrc, /matchmaking-signout-btn/);
  assert.match(appSrc, /className="hero-join"/);
  assert.match(appSrc, /id="displayName"/);
  assert.match(appSrc, /id="verificationCode"/);
  assert.match(panelSrc, /data-screen=\{descriptor\.screen\}/);

  // Confirm integration auth-flow.test.js matches Discover-first disabled landing & Chats fallback cleanly.
  assert.equal(authFlowSrc.includes('.login-card h2'), false);
  assert.equal(authFlowSrc.includes('.login-card .primary-button'), false);
  assert.equal(authFlowSrc.includes(': connected'), false);
  assert.match(authFlowSrc, /\.matchmaking-account-card h2/);
  assert.match(authFlowSrc, /paused on server/);
  assert.match(authFlowSrc, /data-profile-section=\\*'discover/);
  assert.match(authFlowSrc, /\.matchmaking-account-card \.matchmaking-signout-btn/);

  // Confirm browser helper handles already-authenticated reload (.matchmaking-account-card) cleanly.
  assert.match(browserSrc, /\.matchmaking-account-card/);
});
