import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CLIENT_ACK_WAIT_MS,
  MAX_CHAT_TEXT_LENGTH,
  SERVER_LEDGER_TTL_MS,
  buildClientRequest,
  normalizeChatText,
  parseServerEvent
} from '../src/matchmaking/protocol.js';
import {
  canRetryChatSend,
  canSendChat,
  canSubmitCommand,
  createInitialMatchmakingState,
  reduceMatchmakingState
} from '../src/matchmaking/state.js';
import { createMatchmakingController } from '../src/matchmaking/controller.js';

const requireFromPkg = createRequire(new URL('../package.json', import.meta.url));
const backendRequire = createRequire(new URL('../../backend/package.json', import.meta.url));
const esbuild = requireFromPkg('esbuild');
const { Server: SocketIOServer } = backendRequire('socket.io');

const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadPanel() {
  const built = esbuild.buildSync({
    entryPoints: [path.resolve(FRONTEND_DIR, 'src/matchmaking/MatchmakingPanel.jsx')],
    bundle: true,
    write: false,
    format: 'cjs',
    jsx: 'automatic',
    platform: 'node',
    packages: 'external',
    logLevel: 'silent',
    define: { 'import.meta.env': JSON.stringify({ VITE_API_URL: 'http://localhost:4000' }) }
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', built.outputFiles[0].text);
  fn(mod.exports, requireFromPkg, mod, 'MatchmakingPanel.jsx', FRONTEND_DIR);
  return mod.exports;
}

const { default: MatchmakingPanel, renderMatchmakingPanelView } = loadPanel();

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER_A = uuid(101);
const EPOCH_1 = uuid(201);
const MATCH_1 = uuid(401);
const MATCH_2 = uuid(402);
const MSG_1 = uuid(701);
const MSG_2 = uuid(702);
const PARTNER = Object.freeze({ label: 'Verified partner', collegeEmailVerified: true, adultAttested: true });

const snap = (overrides = {}) => ({
  epoch: EPOCH_1,
  revision: 1,
  state: 'IDLE',
  ownership: 'none',
  availability: 'READY',
  search: null,
  match: null,
  ...overrides
});

function matchedState(now = 1000, matchId = MATCH_1, revision = 3) {
  let s = createInitialMatchmakingState({ authStatus: 'authenticated', userId: USER_A });
  s = reduceMatchmakingState(s, { type: 'SOCKET_CONNECTING', now });
  s = reduceMatchmakingState(s, { type: 'SERVER_EVENT', event: 'authenticated', payload: { userId: USER_A }, connectionGen: s.connectionGen, now });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:state',
    payload: { snapshot: snap({ revision: Math.max(1, revision - 1), state: 'IDLE', ownership: 'none' }) },
    connectionGen: s.connectionGen,
    now
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: {
      matchId,
      mode: 'text',
      partner: PARTNER,
      snapshot: snap({ revision, state: 'MATCHED', ownership: 'self', match: { matchId, mode: 'text', partner: PARTNER } })
    },
    connectionGen: s.connectionGen,
    now
  });
  return s;
}

test('Chat protocol validation enforces text bounds, LF normalization, and server event schema', () => {
  assert.equal(normalizeChatText('  Hi\r\nthere  '), 'Hi\nthere');
  assert.throws(() => normalizeChatText('   \n  '));
  assert.throws(() => normalizeChatText('a'.repeat(MAX_CHAT_TEXT_LENGTH + 1)));
  assert.throws(() => normalizeChatText('bad\u0000byte'));
  assert.throws(() => normalizeChatText('bad\u0009tab'));

  const req = buildClientRequest('chat:send', {
    requestId: uuid(1),
    epoch: EPOCH_1,
    knownRevision: 2,
    matchId: MATCH_1,
    text: '  Hello 🔥 '
  });
  assert.deepEqual(req.payload, {
    requestId: uuid(1),
    epoch: EPOCH_1,
    knownRevision: 2,
    matchId: MATCH_1,
    text: 'Hello 🔥'
  });

  // Worst-case 200 x 4-byte emoji (400 UTF-16 code units = 800 UTF-8 bytes) stays well inside MAX_PAYLOAD_BYTES (2048).
  const maxEmojiReq = buildClientRequest('chat:send', {
    requestId: uuid(2),
    epoch: EPOCH_1,
    knownRevision: 2,
    matchId: MATCH_1,
    text: '🔥'.repeat(MAX_CHAT_TEXT_LENGTH / 2)
  });
  assert.equal(maxEmojiReq.payload.text.length, MAX_CHAT_TEXT_LENGTH);

  const inbound = parseServerEvent('chat:message', {
    messageId: MSG_1,
    matchId: MATCH_1,
    sender: 'partner',
    text: 'Hi!',
    sentAt: 1700000000000
  });
  assert.equal(inbound.payload.sender, 'partner');
  assert.throws(() => parseServerEvent('chat:message', {
    messageId: MSG_1,
    matchId: MATCH_1,
    sender: 'partner',
    text: 'Hi!',
    sentAt: 1700000000000,
    userId: USER_A
  }));
});

test('Chat state never blocks skip/leave/safety, deduplicates, handles uncertain timeout/retry, and wipes cleanly on exit', () => {
  let s = matchedState(1000);
  assert.equal(canSendChat(s, 1000), true);

  s = reduceMatchmakingState(s, {
    type: 'CHAT_SEND_START',
    connectionGen: s.connectionGen,
    requestId: uuid(10),
    text: 'Hey!',
    now: 1100
  });
  assert.equal(s.chat.pendingSend?.phase, 'sending');
  // Safety and exit actions MUST remain unblocked even while a chat message is in-flight!
  assert.equal(canSubmitCommand(s, 'match:skip', 1100), true);
  assert.equal(canSubmitCommand(s, 'match:leave', 1100), true);
  assert.equal(canSubmitCommand(s, 'safety:block', 1100), true);
  assert.equal(canSubmitCommand(s, 'safety:report', 1100), true);
  assert.equal(canSendChat(s, 1100), false);

  // Timeout after CLIENT_ACK_WAIT_MS transitions only chat pendingSend -> uncertain + retry once.
  s = reduceMatchmakingState(s, {
    type: 'CHAT_ACK_TIMEOUT_10S',
    requestId: uuid(10),
    connectionGen: s.connectionGen,
    attempt: 0,
    now: 1100 + CLIENT_ACK_WAIT_MS
  });
  assert.equal(s.chat.pendingSend?.phase, 'uncertain');
  assert.equal(canRetryChatSend(s, 1100 + CLIENT_ACK_WAIT_MS), true);
  assert.equal(canRetryChatSend(s, 1100 + SERVER_LEDGER_TTL_MS), false);

  s = reduceMatchmakingState(s, {
    type: 'CHAT_SEND_RETRY',
    connectionGen: s.connectionGen,
    now: 1100 + CLIENT_ACK_WAIT_MS + 10
  });
  assert.equal(s.chat.pendingSend?.attempt, 1);
  assert.equal(s.chat.pendingSend?.retryUsed, true);

  // Receiving own + partner messages deduplicates by messageId and ignores foreign matches.
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'chat:message',
    payload: { messageId: MSG_1, matchId: MATCH_1, sender: 'self', text: 'Hey!', sentAt: 1700000001000 },
    connectionGen: s.connectionGen,
    now: 11500
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'chat:message',
    payload: { messageId: MSG_1, matchId: MATCH_1, sender: 'self', text: 'Hey!', sentAt: 1700000001000 },
    connectionGen: s.connectionGen,
    now: 11510
  });
  s = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'chat:message',
    payload: { messageId: MSG_2, matchId: MATCH_2, sender: 'partner', text: 'Wrong match', sentAt: 1700000002000 },
    connectionGen: s.connectionGen,
    now: 11520
  });
  assert.equal(s.chat.messages.length, 1);

  s = reduceMatchmakingState(s, {
    type: 'ACK_RECEIVED',
    event: 'chat:send',
    ack: { requestId: uuid(10), ok: true, code: 'MESSAGE_SENT', message: 'Message sent.', snapshot: s.snapshot, reportId: null, retryAfterMs: null },
    connectionGen: s.connectionGen,
    now: 11550
  });
  assert.equal(s.chat.pendingSend, null);
  assert.equal(s.chat.error, null);

  // Match end wipes ephemeral chat transcript immediately.
  const ended = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:ended',
    payload: { matchId: MATCH_1, reason: 'partner_left', endedAt: 20000, reportWindowEndsAt: 20000 + 86_400_000, snapshot: snap({ revision: 4, state: 'IDLE', ownership: 'self' }) },
    connectionGen: s.connectionGen,
    now: 20000
  });
  assert.equal(ended.chat.messages.length, 0);
  assert.equal(ended.chat.matchId, null);

  // New match ID on subsequent match:found also starts with clean chat transcript.
  const nextMatch = reduceMatchmakingState(s, {
    type: 'SERVER_EVENT',
    event: 'match:found',
    payload: { matchId: MATCH_2, mode: 'text', partner: PARTNER, snapshot: snap({ revision: 5, state: 'MATCHED', ownership: 'self', match: { matchId: MATCH_2, mode: 'text', partner: PARTNER } }) },
    connectionGen: s.connectionGen,
    now: 25000
  });
  assert.equal(nextMatch.chat.matchId, MATCH_2);
  assert.equal(nextMatch.chat.messages.length, 0);

  // Logout wipes transcript cleanly.
  const loggingOut = reduceMatchmakingState(s, { type: 'LOGOUT_REQUESTED', now: 26000 });
  assert.equal(loggingOut.chat.messages.length, 0);

  // Rolling chat history caps cleanly at MAX_CHAT_MESSAGES (200) in-memory entries.
  let capped = matchedState(1000);
  for (let i = 1; i <= 210; i++) {
    capped = reduceMatchmakingState(capped, {
      type: 'SERVER_EVENT',
      event: 'chat:message',
      payload: { messageId: uuid(1000 + i), matchId: MATCH_1, sender: i % 2 ? 'self' : 'partner', text: `line-${i}`, sentAt: 1700000000000 + i },
      connectionGen: capped.connectionGen,
      now: 2000 + i
    });
  }
  assert.equal(capped.chat.messages.length, 200);
  assert.equal(capped.chat.messages[0].text, 'line-11');
  assert.equal(capped.chat.messages.at(-1).text, 'line-210');

  // Uncertain retry & dismiss UI rendering + button wiring check.
  let retried = 0;
  let dismissed = 0;
  let uncertain = matchedState(1000);
  uncertain = reduceMatchmakingState(uncertain, { type: 'CHAT_SEND_START', connectionGen: uncertain.connectionGen, requestId: uuid(88), text: 'ping', now: 1100 });
  uncertain = reduceMatchmakingState(uncertain, { type: 'CHAT_ACK_TIMEOUT_10S', requestId: uuid(88), connectionGen: uncertain.connectionGen, attempt: 0, now: 1100 + CLIENT_ACK_WAIT_MS });
  const collectButtons = node => {
    const out = [];
    const walk = item => {
      if (!item || typeof item !== 'object') return;
      if (Array.isArray(item)) { item.forEach(walk); return; }
      if (item.type === 'button') out.push(item.props);
      walk(item.props?.children);
    };
    walk(node);
    return out;
  };
  const tree = renderMatchmakingPanelView({
    matchmaking: {
      state: uncertain,
      health: { status: 'enabled', availability: 'READY', checkedAt: 1000 },
      viewMode: 'matched',
      connected: true,
      canRetryChat: true,
      capabilities: { skip: true, leave: true, status: true, block: true, report: true, chat: false },
      retryChatMessage: () => { retried += 1; },
      dismissChatError: () => { dismissed += 1; }
    },
    chatDraft: 'draft text'
  });
  const btns = collectButtons(tree);
  btns.find(b => b.children === 'Retry send').onClick();
  btns.find(b => b.children === 'Dismiss').onClick();
  assert.equal(retried, 1);
  assert.equal(dismissed, 1);
});

test('Socket.IO controller loopback + MatchmakingPanel render live ephemeral chat cleanly with zero ID leaks', async t => {
  const received = [];
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const io = new SocketIOServer(httpServer, { cors: { origin: 'http://localhost:5173', credentials: true } });
  let msgSeq = 900;
  io.on('connection', socket => {
    socket.emit('authenticated', { userId: USER_A });
    socket.emit('match:state', {
      snapshot: snap({
        revision: 2,
        state: 'MATCHED',
        ownership: 'self',
        match: { matchId: MATCH_1, mode: 'text', partner: PARTNER }
      })
    });
    socket.on('chat:send', (payload, ack) => {
      received.push(payload);
      socket.emit('chat:message', {
        messageId: uuid(++msgSeq),
        matchId: payload.matchId,
        sender: 'self',
        text: payload.text,
        sentAt: 1700000010000
      });
      socket.emit('chat:message', {
        messageId: uuid(++msgSeq),
        matchId: payload.matchId,
        sender: 'partner',
        text: 'Echo: ' + payload.text,
        sentAt: 1700000011000
      });
      ack({
        requestId: payload.requestId,
        ok: true,
        code: 'MESSAGE_SENT',
        message: 'Message sent.',
        snapshot: snap({
          revision: 2,
          state: 'MATCHED',
          ownership: 'self',
          match: { matchId: MATCH_1, mode: 'text', partner: PARTNER }
        }),
        reportId: null,
        retryAfterMs: null
      });
    });
  });

  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  t.after(async () => {
    await new Promise(resolve => io.close(resolve));
    if (httpServer.listening) await new Promise(resolve => httpServer.close(resolve));
  });

  const ctrl = createMatchmakingController({
    apiUrl: baseUrl,
    authStatus: 'authenticated',
    userId: USER_A,
    socketOptions: { reconnection: false, extraHeaders: { Origin: 'http://localhost:5173', Cookie: 'chatzy_session=tok' } }
  });
  t.after(() => ctrl.destroy());
  await ctrl.start();

  const waitUntil = async (fn, ms = 2500) => {
    const start = Date.now();
    while (!fn()) {
      if (Date.now() - start > ms) throw new Error('Timed out waiting');
      await new Promise(r => setTimeout(r, 10));
    }
  };
  await waitUntil(() => ctrl.getState().snapshot?.state === 'MATCHED');

  assert.equal(ctrl.sendMessage('   ').accepted, false);
  const res = ctrl.sendMessage('  Hello campus partner!  ');
  assert.equal(res.accepted, true);
  await waitUntil(() => ctrl.getState().chat.messages.length === 2);

  assert.equal(received.length, 1);
  assert.equal(received[0].text, 'Hello campus partner!');
  assert.equal(ctrl.getState().chat.pendingSend, null);

  const html = renderToStaticMarkup(React.createElement(MatchmakingPanel, {
    matchmaking: {
      ...ctrl.getSnapshot(),
      sendMessage: text => ctrl.sendMessage(text),
      retryChatMessage: () => ctrl.retryChatMessage(),
      dismissChatError: () => ctrl.dismissChatError()
    }
  }));
  assert.match(html, /Hello campus partner!/);
  assert.match(html, /Echo: Hello campus partner!/);
  assert.match(html, /Ephemeral/);
  assert.equal(html.includes(MATCH_1), false);
  assert.equal(html.includes(USER_A), false);

  assert.match(html, /class="matchmaking-matched-stack"/);
  assert.equal(html.includes('is-call-elevated'), false);

  const callElevatedHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, {
    matchmaking: {
      ...ctrl.getSnapshot(),
      call: { status: 'INCOMING', mediaType: 'video', supported: true }
    }
  }));
  assert.match(callElevatedHtml, /class="matchmaking-matched-stack is-call-elevated"/);

  const jumpHtml = renderToStaticMarkup(renderMatchmakingPanelView({
    matchmaking: ctrl.getSnapshot(),
    unseenChatCount: 2,
    onJumpToLatestChat: () => {}
  }));
  assert.match(jumpHtml, /Jump to latest \(2 new\)/);

  // When server ends match, UI & state immediately lose all chat bubbles.
  io.emit('match:ended', {
    matchId: MATCH_1,
    reason: 'left',
    endedAt: 1700000020000,
    reportWindowEndsAt: 1700000020000 + 86_400_000,
    snapshot: snap({ revision: 3, state: 'IDLE', ownership: 'self' })
  });
  await waitUntil(() => ctrl.getState().snapshot?.state === 'IDLE');
  const endedHtml = renderToStaticMarkup(React.createElement(MatchmakingPanel, {
    matchmaking: ctrl.getSnapshot()
  }));
  assert.equal(endedHtml.includes('Hello campus partner!'), false);
  assert.equal(/<textarea/i.test(endedHtml), false);
});
