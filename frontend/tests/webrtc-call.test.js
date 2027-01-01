import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CALL_CLIENT_EVENTS,
  CALL_SERVER_EVENTS,
  CALL_STATES,
  DEFAULT_ICE_SERVERS,
  MAX_HOST_ICE_CANDIDATES_PER_CALL,
  MAX_ICE_CANDIDATES_PER_CALL,
  buildCallSignalPayload,
  classifyCallMediaError,
  createCallId,
  parseCallServerEvent,
  parseIceCandidateMeta
} from '../src/matchmaking/call-protocol.js';
import { createCallManager } from '../src/matchmaking/webrtc-call.js';
import { createMatchmakingController } from '../src/matchmaking/controller.js';

const requireFromPkg = createRequire(new URL('../package.json', import.meta.url));
const esbuild = requireFromPkg('esbuild');
const ReactCjs = requireFromPkg('react');
const { createRoot } = requireFromPkg('react-dom/client');

const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadJsxModule(relPath) {
  const absPath = path.resolve(FRONTEND_DIR, relPath);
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
      __CHATZY_PROD_API_URL__: JSON.stringify('https://api-staging.example.invalid'),
      'import.meta.env': JSON.stringify({ VITE_API_URL: 'http://127.0.0.1:4000' })
    }
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', built.outputFiles[0].text);
  fn(mod.exports, requireFromPkg, mod, absPath, path.dirname(absPath));
  return mod.exports;
}

const { default: CallPanel, renderCallPanelView } = loadJsxModule('src/matchmaking/CallPanel.jsx');
const { default: MatchmakingPanel } = loadJsxModule('src/matchmaking/MatchmakingPanel.jsx');
const { useMatchmaking } = loadJsxModule('src/matchmaking/useMatchmaking.js');

const USER_1 = '11111111-1111-4111-8111-111111111111';
const EPOCH_1 = '22222222-2222-4222-8222-222222222222';
const MATCH_1 = '33333333-3333-4333-8333-333333333333';
const MATCH_2 = '44444444-4444-4444-8444-444444444444';
const CALL_1 = '55555555-5555-4555-8555-555555555555';
const CALL_2 = '66666666-6666-4666-8666-666666666666';

const SAMPLE_OFFER_SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const SAMPLE_ANSWER_SDP = 'v=0\r\no=- 3 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const SAMPLE_ICE = { candidate: 'candidate:1 1 UDP 2122252543 192.0.2.10 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 };

function makeFakeTrack(kind, id) {
  const listeners = new Map();
  return {
    id,
    kind,
    enabled: true,
    readyState: 'live',
    stopped: false,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    triggerEnded() {
      this.readyState = 'ended';
      for (const fn of [...(listeners.get('ended') ?? [])]) fn();
    },
    stop() {
      this.stopped = true;
      this.readyState = 'ended';
    }
  };
}

function makeFakeStream({ audio = true, video = false, idPrefix = 'local' } = {}) {
  const tracks = [];
  if (audio) tracks.push(makeFakeTrack('audio', `${idPrefix}-audio`));
  if (video) tracks.push(makeFakeTrack('video', `${idPrefix}-video`));
  return {
    id: `${idPrefix}-stream`,
    getTracks: () => [...tracks],
    getAudioTracks: () => tracks.filter(t => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter(t => t.kind === 'video')
  };
}

function makeMockPeerConnectionEnv() {
  const instances = [];
  class MockRTCPeerConnection {
    constructor(config) {
      this.config = config;
      this.addedTracks = [];
      this.addedIce = [];
      this.localDescription = null;
      this.remoteDescription = null;
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.closed = false;
      this.onicecandidate = null;
      this.ontrack = null;
      this.onconnectionstatechange = null;
      this.oniceconnectionstatechange = null;
      this.senders = [];
      instances.push(this);
    }
    addTrack(track, stream) {
      this.addedTracks.push({ track, stream });
      const sender = {
        track,
        replacedWith: [],
        async replaceTrack(nextTrack) {
          sender.track = nextTrack;
          sender.replacedWith.push(nextTrack);
        }
      };
      this.senders.push(sender);
      return sender;
    }
    getSenders() {
      return [...this.senders];
    }
    async createOffer() {
      return { type: 'offer', sdp: SAMPLE_OFFER_SDP };
    }
    async createAnswer() {
      return { type: 'answer', sdp: SAMPLE_ANSWER_SDP };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
    }
    async addIceCandidate(cand) {
      this.addedIce.push(cand);
    }
    close() {
      this.closed = true;
      this.connectionState = 'closed';
      this.iceConnectionState = 'closed';
    }
    triggerIce(candidate) {
      this.onicecandidate?.({ candidate });
    }
    triggerRemoteStream(stream) {
      this.ontrack?.({ streams: [stream], track: stream.getTracks()[0] ?? null });
    }
    triggerConnectionState(state) {
      this.connectionState = state;
      this.iceConnectionState = state;
      this.onconnectionstatechange?.();
    }
  }
  return { instances, MockRTCPeerConnection };
}

function makeFakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    tasks,
    setTimeout(fn, ms) {
      const id = nextId++;
      tasks.set(id, { id, fn, ms });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    runAll() {
      for (const item of [...tasks.values()]) {
        tasks.delete(item.id);
        item.fn();
      }
    }
  };
}

function makeMockSocket(id = 'sock-1') {
  const emitter = new EventEmitter();
  emitter.id = id;
  emitter.connected = false;
  emitter.sendBuffer = [];
  emitter.acks = {};
  emitter.emitted = [];
  emitter.io = { reconnection() {}, opts: {} };
  const origEmit = emitter.emit.bind(emitter);
  emitter.connect = () => {
    emitter.connected = true;
    origEmit('connect');
  };
  emitter.disconnect = () => {
    if (!emitter.connected) return;
    emitter.connected = false;
    origEmit('disconnect', 'io client disconnect');
  };
  emitter.fireServer = (event, payload) => origEmit(event, payload);
  emitter.emit = (event, payload, ack) => {
    emitter.emitted.push({ event, payload, ack });
    return true;
  };
  return emitter;
}

function makeDomEnv() {
  const prev = {
    actFlag: globalThis.IS_REACT_ACT_ENVIRONMENT,
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLVideoElement: globalThis.HTMLVideoElement,
    HTMLAudioElement: globalThis.HTMLAudioElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement
  };

  class MiniEvent {
    constructor(type, { bubbles = true, cancelable = true } = {}) {
      this.type = type;
      this.bubbles = Boolean(bubbles);
      this.cancelable = Boolean(cancelable);
      this.defaultPrevented = false;
      this.propagationStopped = false;
      this.target = null;
      this.currentTarget = null;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this.propagationStopped = true; }
  }
  class MiniNode {
    constructor(nodeType, ownerDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
      this._cap = new Map();
      this._bub = new Map();
    }
    get firstChild() { return this.childNodes[0] ?? null; }
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; }
    insertBefore(c, r) {
      c.parentNode = this;
      const i = r ? this.childNodes.indexOf(r) : -1;
      if (i === -1) this.childNodes.push(c); else this.childNodes.splice(i, 0, c);
      return c;
    }
    removeChild(c) {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) { this.childNodes.splice(i, 1); c.parentNode = null; }
      return c;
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
    dispatchEvent(evt) {
      if (!evt.target) evt.target = this;
      const path = [];
      let c = this;
      while (c) { path.push(c); c = c.parentNode; }
      for (let i = path.length - 1; i >= 0; i -= 1) {
        evt.currentTarget = path[i];
        for (const fn of [...(path[i]._cap.get(evt.type) ?? [])]) fn.call(path[i], evt);
        if (evt.propagationStopped) return !evt.defaultPrevented;
      }
      for (let i = 0; i < path.length; i += 1) {
        evt.currentTarget = path[i];
        for (const fn of [...(path[i]._bub.get(evt.type) ?? [])]) fn.call(path[i], evt);
        if (evt.propagationStopped || !evt.bubbles) break;
      }
      return !evt.defaultPrevented;
    }
    querySelectorAll(sel) {
      const out = [];
      const visit = n => {
        for (const ch of n.childNodes) {
          if (ch.nodeType === 1) {
            if ((sel.startsWith('.') && String(ch.className || '').split(/\s+/).includes(sel.slice(1)))
              || ch.tagName === sel.toUpperCase()) {
              out.push(ch);
            }
            visit(ch);
          }
        }
      };
      visit(this);
      return out;
    }
  }
  class MiniText extends MiniNode {
    constructor(t, d) { super(3, d); this._data = String(t ?? ''); }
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
    }
    get textContent() { return this.childNodes.map(c => c.textContent ?? '').join(''); }
    set textContent(v) { while (this.childNodes.length) this.removeChild(this.childNodes[0]); if (v) this.appendChild(new MiniText(v, this.ownerDocument)); }
    get className() { return this._attrs.get('class') ?? ''; }
    set className(v) { this.setAttribute('class', v); }
    setAttribute(k, v) { this._attrs.set(String(k), String(v)); if (k === 'disabled') this._disabled = true; }
    getAttribute(k) { return this._attrs.get(String(k)) ?? null; }
    removeAttribute(k) { this._attrs.delete(String(k)); if (k === 'disabled') this._disabled = false; }
    hasAttribute(k) { return this._attrs.has(String(k)); }
    get disabled() { return this._disabled; }
    set disabled(v) { this._disabled = Boolean(v); }
  }
  class MiniMediaElement extends MiniElement {
    constructor(tag, doc) {
      super(tag, doc);
      this.srcObject = null;
      this.muted = false;
    }
  }
  class MiniButtonElement extends MiniElement {
    click() { if (!this.disabled) this.dispatchEvent(new MiniEvent('click')); }
  }
  class MiniDoc extends MiniNode {
    constructor() { super(9, null); this.ownerDocument = this; this.activeElement = null; this.body = new MiniElement('body', this); }
    createElement(tag) {
      const l = String(tag).toLowerCase();
      if (l === 'video' || l === 'audio') return new MiniMediaElement(tag, this);
      if (l === 'button') return new MiniButtonElement(tag, this);
      return new MiniElement(tag, this);
    }
    createElementNS(_ns, tag) { return this.createElement(tag); }
    createTextNode(t) { return new MiniText(t, this); }
    hasFocus() { return true; }
  }

  const doc = new MiniDoc();
  doc.defaultView = {
    Event: MiniEvent,
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLVideoElement: MiniMediaElement,
    HTMLAudioElement: MiniMediaElement,
    HTMLIFrameElement: MiniElement,
    document: doc
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = doc.defaultView;
  globalThis.document = doc;
  globalThis.Node = MiniNode;
  globalThis.Element = MiniElement;
  globalThis.HTMLElement = MiniElement;
  globalThis.HTMLVideoElement = MiniMediaElement;
  globalThis.HTMLAudioElement = MiniMediaElement;
  globalThis.HTMLIFrameElement = MiniElement;

  return {
    doc,
    act: ReactCjs.act,
    cleanup() {
      globalThis.IS_REACT_ACT_ENVIRONMENT = prev.actFlag;
      globalThis.window = prev.window;
      globalThis.document = prev.document;
      globalThis.Node = prev.Node;
      globalThis.Element = prev.Element;
      globalThis.HTMLElement = prev.HTMLElement;
      globalThis.HTMLVideoElement = prev.HTMLVideoElement;
      globalThis.HTMLAudioElement = prev.HTMLAudioElement;
      globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
    }
  };
}

function matchedSnapshot(matchId = MATCH_1, epoch = EPOCH_1, revision = 3) {
  return {
    epoch,
    revision,
    state: 'MATCHED',
    ownership: 'self',
    availability: 'READY',
    search: null,
    match: {
      matchId,
      mode: 'text',
      partner: { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true }
    }
  };
}

test('call-protocol enforces exact state machine, STUN-only defaults, SDP/ICE schemas, and error classification', () => {
  assert.deepEqual(CALL_STATES, ['IDLE', 'OUTGOING', 'INCOMING', 'CONNECTING', 'CONNECTED', 'ENDING', 'ENDED', 'FAILED']);
  assert.equal(CALL_CLIENT_EVENTS.length, 7);
  assert.equal(CALL_SERVER_EVENTS.length, 7);
  assert.equal(DEFAULT_ICE_SERVERS.length, 1);
  assert.equal(DEFAULT_ICE_SERVERS[0].urls.startsWith('stun:'), true);
  assert.equal(DEFAULT_ICE_SERVERS[0].credential, undefined);

  const id = createCallId();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const built = buildCallSignalPayload('call:offer', {
    callId: CALL_1,
    matchId: MATCH_1,
    epoch: EPOCH_1,
    sdp: { type: 'offer', sdp: SAMPLE_OFFER_SDP }
  });
  assert.equal(built.sdp.type, 'offer');

  assert.throws(() => buildCallSignalPayload('call:offer', {
    callId: CALL_1,
    matchId: MATCH_1,
    epoch: EPOCH_1,
    sdp: { type: 'answer', sdp: SAMPLE_OFFER_SDP }
  }), { code: 'INVALID_CALL_PROTOCOL' });

  assert.throws(() => parseCallServerEvent('call:incoming', { callId: CALL_1, matchId: MATCH_1, mediaType: 'video', userId: USER_1 }), { code: 'INVALID_CALL_PROTOCOL' });

  assert.equal(classifyCallMediaError({ name: 'NotAllowedError' }).code, 'PERMISSION_DENIED');
  assert.equal(classifyCallMediaError({ name: 'NotFoundError' }).code, 'DEVICE_NOT_FOUND');
  assert.equal(classifyCallMediaError({ name: 'NotReadableError' }).code, 'DEVICE_BUSY');
});

test('createCallManager executes full outgoing & incoming lifecycles, buffered ICE, media toggles, and caps ICE', async () => {
  const signalSubs = new Set();
  const stateSubs = new Set();
  const emitted = [];
  let gUMCalls = 0;
  let seq = 1;
  const mockPcEnv = makeMockPeerConnectionEnv();
  const timers = makeFakeTimers();

  let currentState = {
    state: {
      auth: { status: 'authenticated', userId: USER_1 },
      loggingOut: false,
      transport: 'ready',
      connectionGen: 1,
      snapshot: matchedSnapshot()
    }
  };

  const callerStreams = [];
  const caller = createCallManager({
    emitSignal: async (event, payload) => {
      emitted.push({ who: 'caller', event, payload });
      return { ok: true, code: event === 'call:invite' ? 'CALL_INVITED' : 'CALL_SIGNAL_RELAYED' };
    },
    subscribeSignals: fn => { signalSubs.add(fn); return () => signalSubs.delete(fn); },
    subscribeState: fn => { stateSubs.add(fn); return () => stateSubs.delete(fn); },
    getState: () => currentState,
    getMediaDevices: () => ({
      getUserMedia: async constraints => {
        gUMCalls += 1;
        const s = makeFakeStream({ audio: Boolean(constraints.audio), video: Boolean(constraints.video), idPrefix: `c-${seq++}` });
        callerStreams.push(s);
        return s;
      }
    }),
    getPeerConnectionClass: () => mockPcEnv.MockRTCPeerConnection,
    createId: () => CALL_1,
    timers
  });

  // Zero upfront media permission calls before user action
  assert.equal(gUMCalls, 0);
  assert.equal(caller.getState().status, 'IDLE');

  // Outgoing video call requests getUserMedia once and emits call:invite -> OUTGOING
  const res = await caller.startCall('video');
  assert.equal(res.ok, true);
  assert.equal(gUMCalls, 1);
  assert.equal(caller.getState().status, 'OUTGOING');
  assert.equal(caller.getState().cameraEnabled, true);
  assert.equal(emitted.at(-1).event, 'call:invite');

  // Duplicate incoming invite while active is auto-rejected as busy without disrupting OUTGOING
  await caller.handleServerSignal({ event: 'call:incoming', payload: { callId: CALL_2, matchId: MATCH_1, mediaType: 'audio' } });
  assert.equal(emitted.at(-1).event, 'call:reject');
  assert.equal(emitted.at(-1).payload.reason, 'busy');
  assert.equal(caller.getState().status, 'OUTGOING');

  // Callee accepts -> caller creates PC, creates offer, enters CONNECTING
  await caller.handleServerSignal({ event: 'call:accepted', payload: { callId: CALL_1, matchId: MATCH_1, mediaType: 'video' } });
  assert.equal(caller.getState().status, 'CONNECTING');
  assert.equal(mockPcEnv.instances.length, 1);
  const pcCaller = mockPcEnv.instances[0];
  assert.equal(emitted.some(e => e.event === 'call:offer' && e.payload.callId === CALL_1), true);

  // Remote ICE candidate arriving BEFORE call:answer is buffered until remoteDescription is set
  await caller.handleServerSignal({ event: 'call:ice', payload: { callId: CALL_1, matchId: MATCH_1, candidate: SAMPLE_ICE } });
  assert.equal(pcCaller.addedIce.length, 0);

  await caller.handleServerSignal({ event: 'call:answer', payload: { callId: CALL_1, matchId: MATCH_1, sdp: { type: 'answer', sdp: SAMPLE_ANSWER_SDP } } });
  assert.equal(pcCaller.addedIce.length, 1);

  // Remote stream + ICE connection state moves call to CONNECTED
  const remoteStream = makeFakeStream({ audio: true, video: true, idPrefix: 'remote' });
  pcCaller.triggerRemoteStream(remoteStream);
  pcCaller.triggerConnectionState('connected');
  assert.equal(caller.getState().status, 'CONNECTED');
  assert.equal(caller.getState().remoteStream, remoteStream);

  // Local host ICE candidates reserve room for srflx/relay while staying capped at MAX_ICE_CANDIDATES_PER_CALL
  for (let i = 0; i < MAX_ICE_CANDIDATES_PER_CALL + 5; i += 1) {
    pcCaller.triggerIce({ candidate: `candidate:${i} 1 UDP 1 192.0.2.1 5000 typ host`, sdpMid: '0', sdpMLineIndex: 0 });
  }
  assert.equal(emitted.filter(e => e.event === 'call:ice').length, MAX_HOST_ICE_CANDIDATES_PER_CALL);
  for (let i = 0; i < 6; i += 1) {
    pcCaller.triggerIce({ candidate: `candidate:s${i} 1 UDP 1 198.51.100.2 600${i} typ srflx`, sdpMid: '0', sdpMLineIndex: 0 });
  }
  assert.equal(emitted.filter(e => e.event === 'call:ice').length, MAX_ICE_CANDIDATES_PER_CALL);

  // Mic mute/unmute & camera on/off toggle track.enabled without dropping call
  caller.toggleMic();
  assert.equal(caller.getState().micMuted, true);
  assert.equal(callerStreams[0].getAudioTracks()[0].enabled, false);
  caller.toggleMic();
  assert.equal(caller.getState().micMuted, false);
  caller.toggleCamera();
  assert.equal(caller.getState().cameraEnabled, false);
  assert.equal(callerStreams[0].getVideoTracks()[0].enabled, false);

  // End call stops local & remote tracks and closes PC
  await caller.endCall();
  assert.equal(caller.getState().status, 'ENDED');
  assert.equal(callerStreams[0].getAudioTracks()[0].stopped, true);
  assert.equal(callerStreams[0].getVideoTracks()[0].stopped, true);
  assert.equal(remoteStream.getTracks().every(t => t.stopped), true);
  assert.equal(pcCaller.closed, true);
  caller.destroy();
});

test('createCallManager handles incoming decline, permission denied, unsupported browser, connection failure, and ring timeout', async () => {
  const mockPcEnv = makeMockPeerConnectionEnv();
  const timers = makeFakeTimers();
  const emitted = [];
  let gUMImpl = async () => makeFakeStream({ audio: true, video: false });
  const ctxState = {
    state: {
      auth: { status: 'authenticated', userId: USER_1 },
      loggingOut: false,
      transport: 'ready',
      connectionGen: 1,
      snapshot: matchedSnapshot()
    }
  };

  // 1. Incoming call does NOT call getUserMedia until Accept; Decline rejects cleanly
  let gUMCount = 0;
  const callee = createCallManager({
    emitSignal: async (ev, p) => { emitted.push({ ev, p }); return { ok: true, code: 'CALL_SIGNAL_RELAYED' }; },
    subscribeSignals: () => () => {},
    subscribeState: () => () => {},
    getState: () => ctxState,
    getMediaDevices: () => ({ getUserMedia: async c => { gUMCount += 1; return gUMImpl(c); } }),
    getPeerConnectionClass: () => mockPcEnv.MockRTCPeerConnection,
    timers,
    ringTimeoutMs: 1000
  });

  await callee.handleServerSignal({ event: 'call:incoming', payload: { callId: CALL_1, matchId: MATCH_1, mediaType: 'audio' } });
  assert.equal(callee.getState().status, 'INCOMING');
  assert.equal(gUMCount, 0);

  await callee.rejectCall('declined');
  assert.equal(callee.getState().status, 'ENDED');
  assert.equal(emitted.at(-1).ev, 'call:reject');

  // 2. Permission denied on accept emits permission_denied and sets clear FAILED message
  gUMImpl = async () => { throw Object.assign(new Error('Denied'), { name: 'NotAllowedError' }); };
  await callee.handleServerSignal({ event: 'call:incoming', payload: { callId: CALL_2, matchId: MATCH_1, mediaType: 'video' } });
  const failRes = await callee.acceptCall();
  assert.equal(failRes.ok, false);
  assert.equal(callee.getState().status, 'FAILED');
  assert.equal(callee.getState().errorCode, 'PERMISSION_DENIED');
  assert.match(callee.getState().error, /permission was denied/i);
  assert.equal(emitted.at(-1).p.reason, 'permission_denied');

  // 3. PeerConnection failure sets clear TURN/STUN limitation failure message
  const activeStream = makeFakeStream({ audio: true, video: false });
  gUMImpl = async () => activeStream;
  await callee.handleServerSignal({ event: 'call:incoming', payload: { callId: CALL_1, matchId: MATCH_1, mediaType: 'audio' } });
  await callee.acceptCall();
  assert.equal(callee.getState().status, 'CONNECTING');
  mockPcEnv.instances[0].triggerConnectionState('failed');
  assert.equal(callee.getState().status, 'FAILED');
  assert.equal(callee.getState().errorCode, 'WEBRTC_CONNECTION_FAILED');
  assert.match(callee.getState().error, /TURN/);
  assert.equal(activeStream.getTracks()[0].stopped, true);
  assert.equal(mockPcEnv.instances[0].closed, true);

  // 4. Ring timeout settles abandoned incoming invite cleanly
  await callee.handleServerSignal({ event: 'call:incoming', payload: { callId: CALL_2, matchId: MATCH_1, mediaType: 'audio' } });
  assert.equal(callee.getState().status, 'INCOMING');
  timers.runAll();
  assert.equal(callee.getState().status, 'ENDED');
  assert.equal(emitted.at(-1).ev, 'call:end');
  assert.equal(emitted.at(-1).p.reason, 'timeout');

  // 5. Unsupported browser handled gracefully without permission crash
  const unsupported = createCallManager({
    emitSignal: async () => ({ ok: true }),
    subscribeSignals: () => () => {},
    subscribeState: () => () => {},
    getState: () => ctxState,
    getMediaDevices: () => null,
    getPeerConnectionClass: () => null
  });
  assert.equal(unsupported.getState().supported, false);
  const unsupAttempt = await unsupported.startCall('audio');
  assert.equal(unsupAttempt.reason, 'unsupported');
  assert.equal(unsupported.getState().status, 'FAILED');

  callee.destroy();
  unsupported.destroy();
});

test('controller + createCallManager clean up media on match end, logout, and socket disconnect + allow fresh call on reconnect', async () => {
  const sockets = [];
  const timers = makeFakeTimers();
  const mockPcEnv = makeMockPeerConnectionEnv();
  const liveStreams = [];

  const controller = createMatchmakingController({
    apiUrl: 'http://127.0.0.1:4000',
    authStatus: 'authenticated',
    userId: USER_1,
    createSocket: () => {
      const s = makeMockSocket(`sock-${sockets.length + 1}`);
      sockets.push(s);
      return s;
    },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }),
    timers
  });

  const callManager = createCallManager({
    emitSignal: (ev, p, t) => controller.emitCallSignal(ev, p, t),
    subscribeSignals: fn => controller.subscribeCallSignals(fn),
    subscribeState: fn => controller.subscribe(fn),
    getState: () => controller.getSnapshot(),
    getMediaDevices: () => ({
      getUserMedia: async ({ video }) => {
        const st = makeFakeStream({ audio: true, video, idPrefix: `s-${liveStreams.length + 1}` });
        liveStreams.push(st);
        return st;
      }
    }),
    getPeerConnectionClass: () => mockPcEnv.MockRTCPeerConnection,
    createId: () => `55555555-5555-4555-8555-${String(liveStreams.length + 1).padStart(12, '0')}`,
    timers
  });

  await controller.start();
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  const s1 = sockets[0];
  assert.ok(s1);
  s1.fireServer('authenticated', { userId: USER_1 });
  s1.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_1, EPOCH_1, 2) });

  // Helper to resolve latest emitted socket ACK cleanly
  const flushLastAck = code => {
    const packet = s1.emitted.at(-1);
    packet.ack({ callId: packet.payload.callId, ok: true, code, message: 'ok', retryAfterMs: null });
  };

  // Start call -> connect -> match:ended clears tracks & resets to IDLE immediately
  const p1 = callManager.startCall('video');
  await Promise.resolve();
  flushLastAck('CALL_INVITED');
  await p1;
  assert.equal(callManager.getState().status, 'OUTGOING');
  const stream1 = liveStreams[0];

  s1.fireServer('match:ended', {
    matchId: MATCH_1,
    reason: 'partner_left',
    endedAt: 5000,
    reportWindowEndsAt: 5000 + 86400000,
    snapshot: { epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'none', availability: 'READY', search: null, match: null }
  });
  assert.equal(callManager.getState().status, 'IDLE');
  assert.equal(stream1.getTracks().every(t => t.stopped), true);

  // Match again -> start call -> socket disconnects -> stops tracks immediately; reconnect allows fresh call cleanly
  s1.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_2, EPOCH_1, 4) });
  const p2 = callManager.startCall('audio');
  await Promise.resolve();
  flushLastAck('CALL_INVITED');
  await p2;
  const stream2 = liveStreams[1];
  assert.equal(callManager.getState().status, 'OUTGOING');

  s1.disconnect();
  assert.equal(callManager.getState().status, 'IDLE');
  assert.equal(stream2.getTracks().every(t => t.stopped), true);

  // Reconnect cleanly on fresh match -> starting a new call succeeds and ignores stale signals
  s1.connect();
  s1.fireServer('authenticated', { userId: USER_1 });
  s1.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_2, EPOCH_1, 5) });
  assert.equal(callManager.getState().status, 'IDLE');

  const p3 = callManager.startCall('audio');
  await Promise.resolve();
  flushLastAck('CALL_INVITED');
  await p3;
  assert.equal(callManager.getState().status, 'OUTGOING');

  // Logout immediately cleans up live tracks & resets to IDLE even before HTTP resolves
  const stream3 = liveStreams[2];
  await controller.logout(async () => {});
  assert.equal(callManager.getState().status, 'IDLE');
  assert.equal(stream3.getTracks().every(t => t.stopped), true);

  callManager.destroy();
  controller.destroy();
});

test('CallPanel & MatchmakingPanel render accessible calling controls, bind srcObject cleanly, and contain no banned phrases', async () => {
  const dom = makeDomEnv();
  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  const localStream = makeFakeStream({ audio: true, video: true, idPrefix: 'ui-loc' });
  const remoteStream = makeFakeStream({ audio: true, video: true, idPrefix: 'ui-rem' });
  const actions = [];

  try {
    // 1. SSR check on IDLE, INCOMING live announcement, audio muted, camera-off, & FAILED student-friendly copy
    const idleHtml = renderToStaticMarkup(React.createElement(renderCallPanelView, {
      connected: true,
      call: { status: 'IDLE', mediaType: null, supported: true, startCall: () => {} }
    }));
    assert.match(idleHtml, /<p class="matchmaking-sr-only" role="status" aria-live="polite" aria-atomic="true"><\/p>/);

    const incomingHtml = renderToStaticMarkup(React.createElement(renderCallPanelView, {
      connected: true,
      call: { status: 'INCOMING', mediaType: 'video', supported: true, acceptCall: () => {}, rejectCall: () => {} }
    }));
    assert.match(incomingHtml, /Accept call/);
    assert.match(incomingHtml, /Decline/);
    assert.match(incomingHtml, /Incoming call/);
    assert.match(incomingHtml, /<p class="matchmaking-sr-only" role="status" aria-live="polite" aria-atomic="true">Incoming video call from partner\.<\/p>/);
    assert.equal(/verified student|verified 18\+|TURN relay/i.test(incomingHtml), false);

    const mutedAudioHtml = renderToStaticMarkup(React.createElement(renderCallPanelView, {
      connected: true,
      call: { status: 'CONNECTED', mediaType: 'audio', supported: true, micMuted: true }
    }));
    assert.match(mutedAudioHtml, /Mic muted/);
    assert.match(mutedAudioHtml, />Live</);

    const camOffVideoHtml = renderToStaticMarkup(React.createElement(renderCallPanelView, {
      connected: true,
      call: { status: 'CONNECTED', mediaType: 'video', supported: true, cameraEnabled: false }
    }));
    assert.match(camOffVideoHtml, /Camera off/);

    // 2. Mounted CallPanel binds local muted video & remote video srcObject and clears on unmount
    await dom.act(async () => {
      root.render(ReactCjs.createElement(CallPanel, {
        connected: true,
        call: {
          status: 'CONNECTED',
          mediaType: 'video',
          supported: true,
          cameraEnabled: true,
          micMuted: false,
          localStream,
          remoteStream,
          toggleMic: () => actions.push('mic'),
          toggleCamera: () => actions.push('cam'),
          endCall: () => actions.push('end')
        }
      }));
    });

    const videos = container.querySelectorAll('video');
    assert.equal(videos.length, 2);
    assert.equal(videos[0].srcObject, remoteStream);
    assert.equal(videos[1].srcObject, localStream);
    assert.equal(videos[1].muted, true);

    const buttons = container.querySelectorAll('button');
    buttons.find(b => b.textContent === 'Mute mic').click();
    buttons.find(b => b.textContent === 'Camera off').click();
    buttons.find(b => b.textContent === 'End call').click();
    assert.deepEqual(actions, ['mic', 'cam', 'end']);

    // MatchmakingPanel integrates CallPanel inside matched workspace cleanly
    const mockMatchmaking = {
      connected: true,
      health: { status: 'enabled', availability: 'READY' },
      viewMode: 'matched',
      recentSafety: null,
      capabilities: { join: false, cancel: false, skip: true, leave: true, status: true, block: true, report: true, chat: true },
      state: {
        auth: { status: 'authenticated', userId: USER_1 },
        transport: 'ready',
        loggingOut: false,
        snapshot: matchedSnapshot(),
        cooldowns: {},
        pendingIntent: null,
        cleanupIntent: null,
        notice: null,
        chat: { matchId: MATCH_1, messages: [], pendingSend: null, error: null }
      },
      call: {
        status: 'IDLE',
        supported: true,
        startCall: mediaType => actions.push(`start:${mediaType}`)
      }
    };
    await dom.act(async () => {
      root.render(ReactCjs.createElement(MatchmakingPanel, { matchmaking: mockMatchmaking, now: 1000 }));
    });
    assert.match(container.textContent, /Voice & video call/);
    container.querySelectorAll('button').find(b => b.textContent === 'Video call').click();
    assert.equal(actions.at(-1), 'start:video');
  } finally {
    await dom.act(async () => { root.unmount(); });
    dom.cleanup();
  }
});


test('audit: async media permission races, simultaneous invite glare, late ICE, repeated actions, stream replacement, and unmount cleanup', async () => {
  const mockPcEnv = makeMockPeerConnectionEnv();
  const timers = makeFakeTimers();
  const sockets = [];
  const streams = [];
  let gUMResolver = null;
  let useDeferredGUM = false;

  const controller = createMatchmakingController({
    apiUrl: 'http://127.0.0.1:4000',
    authStatus: 'authenticated',
    userId: USER_1,
    createSocket: () => {
      const s = makeMockSocket(`sock-${sockets.length + 1}`);
      sockets.push(s);
      return s;
    },
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    }),
    timers
  });

  const manager = createCallManager({
    emitSignal: (ev, p, t) => controller.emitCallSignal(ev, p, t),
    subscribeSignals: fn => controller.subscribeCallSignals(fn),
    subscribeState: fn => controller.subscribe(fn),
    getState: () => controller.getSnapshot(),
    getMediaDevices: () => ({
      getUserMedia: async ({ video }) => {
        if (useDeferredGUM) {
          return await new Promise(resolve => { gUMResolver = resolve; });
        }
        const st = makeFakeStream({ audio: true, video, idPrefix: `race-${streams.length + 1}` });
        streams.push(st);
        return st;
      }
    }),
    getPeerConnectionClass: () => mockPcEnv.MockRTCPeerConnection,
    createId: () => `55555555-5555-4555-8555-${String(streams.length + 1).padStart(12, '0')}`,
    timers
  });

  await controller.start();
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  const s1 = sockets[0];
  const ackLast = code => {
    const packet = s1.emitted.at(-1);
    packet.ack({ callId: packet.payload.callId, ok: true, code, message: 'ok', retryAfterMs: null });
  };

  s1.fireServer('authenticated', { userId: USER_1 });
  s1.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_1, EPOCH_1, 2) });

  // 1. Late media permission resolved AFTER match:ended stops tracks immediately and sends zero invite
  useDeferredGUM = true;
  const pendingStart = manager.startCall('video');
  assert.equal((await manager.startCall('audio')).reason, 'busy');
  s1.fireServer('match:ended', {
    matchId: MATCH_1,
    reason: 'partner_left',
    endedAt: 6000,
    reportWindowEndsAt: 6000 + 86400000,
    snapshot: { epoch: EPOCH_1, revision: 3, state: 'IDLE', ownership: 'none', availability: 'READY', search: null, match: null }
  });
  const lateStream1 = makeFakeStream({ audio: true, video: true, idPrefix: 'late-1' });
  gUMResolver(lateStream1);
  const lateStartOutcome = await pendingStart;
  assert.equal(lateStartOutcome.ok, false);
  assert.equal(lateStream1.getTracks().every(t => t.stopped), true);
  assert.equal(s1.emitted.some(e => e.event === 'call:invite'), false);
  assert.equal(manager.getState().status, 'IDLE');

  // 2. Simultaneous incoming invite wins while startCall awaits permission; late start stream stops cleanly
  const MATCH_3 = '77777777-7777-4777-8777-777777777777';
  s1.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_2, EPOCH_1, 4) });
  const pendingGlareStart = manager.startCall('audio');
  s1.fireServer('call:incoming', { callId: CALL_1, matchId: MATCH_2, mediaType: 'video' });
  assert.equal(manager.getState().status, 'INCOMING');
  const lateGlareStream = makeFakeStream({ audio: true, video: false, idPrefix: 'late-glare' });
  gUMResolver(lateGlareStream);
  await pendingGlareStart;
  assert.equal(lateGlareStream.getTracks().every(t => t.stopped), true);
  assert.equal(manager.getState().status, 'INCOMING');

  // 3. Callee accept -> late permission after rejectCall stops tracks; repeated rejectCall safely no-ops
  const pendingAccept = manager.acceptCall();
  const rejectPromise = manager.rejectCall('declined');
  assert.equal((await manager.rejectCall('declined')).reason, 'invalid_state');
  const lateAcceptStream = makeFakeStream({ audio: true, video: true, idPrefix: 'late-accept' });
  gUMResolver(lateAcceptStream);
  await pendingAccept;
  ackLast('CALL_REJECTED');
  await rejectPromise;
  assert.equal(lateAcceptStream.getTracks().every(t => t.stopped), true);
  assert.equal(manager.getState().status, 'ENDED');
  useDeferredGUM = false;

  // 4. Socket disconnect during offer/answer CONNECTING phase + pending emitCallSignal resolves safely without orphaned timer
  s1.fireServer('call:incoming', { callId: CALL_2, matchId: MATCH_2, mediaType: 'video' });
  const acceptP = manager.acceptCall();
  await Promise.resolve();
  const emitBeforeDisc = s1.emitted.length;
  // Trigger socket disconnect BEFORE call:accept ack settles
  s1.disconnect();
  const acceptRes = await acceptP;
  assert.equal(acceptRes.ok, false);
  assert.equal(s1.emitted.length, emitBeforeDisc);
  assert.equal(timers.tasks.size, 0, 'all signaling & ring timers cleared cleanly on disconnect');
  assert.equal(streams.at(-1).getTracks().every(t => t.stopped), true);
  assert.equal(mockPcEnv.instances.at(-1).closed, true);

  // 5. Reconnect -> start Call 1 -> repeated endCall + late ICE + remote stream replacement & CallPanel unmount cleanup
  s1.connect();
  s1.fireServer('authenticated', { userId: USER_1 });
  s1.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_3, EPOCH_1, 6) });

  const startCall2P = manager.startCall('video');
  await Promise.resolve();
  ackLast('CALL_INVITED');
  await startCall2P;
  const call2Id = manager.getState().callId;

  s1.fireServer('call:accepted', { callId: call2Id, matchId: MATCH_3, mediaType: 'video' });
  await Promise.resolve();
  ackLast('CALL_SIGNAL_RELAYED');
  const pc2 = mockPcEnv.instances.at(-1);

  // Verify remote stream replacement stops superseded old tracks and updates DOM srcObject via remoteStreamVersion
  const remA = makeFakeStream({ audio: true, video: true, idPrefix: 'rem-a' });
  const remB = makeFakeStream({ audio: true, video: true, idPrefix: 'rem-b' });
  pc2.triggerRemoteStream(remA);
  pc2.triggerRemoteStream(remB);
  assert.equal(remA.getTracks().every(t => t.stopped), true);
  assert.equal(manager.getState().remoteStream, remB);
  assert.equal(manager.getState().remoteStreamVersion, 2);

  // Mount CallPanel briefly with remB and verify unmount clears video srcObject references cleanly
  const dom = makeDomEnv();
  const container = dom.doc.createElement('div');
  dom.doc.body.appendChild(container);
  const root = createRoot(container);
  let mountedVids = [];
  await dom.act(async () => {
    root.render(ReactCjs.createElement(CallPanel, { connected: true, call: manager.getState() }));
  });
  mountedVids = container.querySelectorAll('video');
  assert.equal(mountedVids[0].srcObject, remB);
  await dom.act(async () => { root.unmount(); });
  assert.equal(mountedVids[0].srcObject, null);
  assert.equal(mountedVids[1].srcObject, null);

  // Repeated endCall emits only one call:end frame; late ICE from ended call cannot affect a new call
  const endsBefore = s1.emitted.filter(e => e.event === 'call:end').length;
  const end1 = manager.endCall();
  const end2 = await manager.endCall();
  assert.equal(end2.reason, 'invalid_state');
  ackLast('CALL_ENDED');
  await end1;
  assert.equal(s1.emitted.filter(e => e.event === 'call:end').length, endsBefore + 1);

  // Start Call 3 and inject late ICE claiming retired call2Id
  const start3P = manager.startCall('audio');
  await Promise.resolve();
  ackLast('CALL_INVITED');
  await start3P;
  const call3Id = manager.getState().callId;
  s1.fireServer('call:accepted', { callId: call3Id, matchId: MATCH_3, mediaType: 'audio' });
  await Promise.resolve();
  ackLast('CALL_SIGNAL_RELAYED');
  const pc3 = mockPcEnv.instances.at(-1);
  s1.fireServer('call:ice', { callId: call2Id, matchId: MATCH_3, candidate: SAMPLE_ICE });
  assert.equal(pc3.addedIce.length, 0);

  // Logout cleans up live call & streams immediately even while logout HTTP is pending
  let resolveLogout;
  const logoutP = controller.logout(() => new Promise(r => { resolveLogout = r; }));
  assert.equal(manager.getState().status, 'IDLE');
  assert.equal(pc3.closed, true);
  assert.equal(streams.at(-1).getTracks().every(t => t.stopped), true);
  resolveLogout();
  await logoutP;

  // Mounted hook unmount test: verify useMatchmaking tears down call manager + media tracks cleanly on unmount
  function HookHarness({ onReady }) {
    const mm = useMatchmaking({
      apiUrl: 'http://127.0.0.1:4000',
      authStatus: 'authenticated',
      userId: USER_1,
      createSocket: () => {
        const s = makeMockSocket(`hook-sock-${sockets.length + 1}`);
        sockets.push(s);
        return s;
      },
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      }),
      timers,
      callConfig: {
        getMediaDevices: () => ({
          getUserMedia: async ({ video }) => {
            const st = makeFakeStream({ audio: true, video, idPrefix: `hook-${streams.length + 1}` });
            streams.push(st);
            return st;
          }
        }),
        getPeerConnectionClass: () => mockPcEnv.MockRTCPeerConnection
      }
    });
    onReady(mm);
    return ReactCjs.createElement('div', null, mm.call?.status ?? 'none');
  }

  let latestMm = null;
  const hookContainer = dom.doc.createElement('div');
  dom.doc.body.appendChild(hookContainer);
  const hookRoot = createRoot(hookContainer);
  try {
    await dom.act(async () => {
      hookRoot.render(ReactCjs.createElement(HookHarness, { onReady: mm => { latestMm = mm; } }));
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    });
    const hookSock = sockets.at(-1);
    await dom.act(async () => {
      hookSock.fireServer('authenticated', { userId: USER_1 });
      hookSock.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_1, EPOCH_1, 1) });
    });
    await dom.act(async () => {
      const p = latestMm.call.startCall('video');
      await Promise.resolve();
      const pkt = hookSock.emitted.at(-1);
      pkt.ack({ callId: pkt.payload.callId, ok: true, code: 'CALL_INVITED', message: 'ok', retryAfterMs: null });
      await p;
    });
    const hookStream = streams.at(-1);
    assert.equal(latestMm.call.status, 'OUTGOING');
    await dom.act(async () => {
      hookRoot.unmount();
    });
    assert.equal(hookStream.getTracks().every(t => t.stopped), true);
    assert.equal(hookSock.connected, false);
  } finally {
    dom.cleanup();
    manager.destroy();
    controller.destroy();
  }
});

test('Step 1.30 reliability: ICE srflx/relay reservation, unexpected track end, iceConnectionState divergence, and replaceTrack', async () => {
  const metaTcp = parseIceCandidateMeta({ candidate: 'candidate:1 1 tcp 1518280447 192.0.2.1 9 typ host tcptype active' });
  assert.deepEqual(metaTcp, { candidateType: 'host', protocol: 'tcp' });
  const metaSrflx = parseIceCandidateMeta({ candidate: 'candidate:2 1 udp 1686052607 198.51.100.2 40000 typ srflx raddr 192.0.2.1 rport 40000' });
  assert.deepEqual(metaSrflx, { candidateType: 'srflx', protocol: 'udp' });

  const mockPcEnv = makeMockPeerConnectionEnv();
  const timers = makeFakeTimers();
  const emitted = [];
  let signalHandler = null;
  const createdStreams = [];
  let currentState = {
    auth: { status: 'authenticated', userId: USER_1 },
    loggingOut: false,
    transport: 'ready',
    connectionGen: 1,
    snapshot: { ownership: 'self', state: 'MATCHED', epoch: EPOCH_1, availability: 'READY', match: { matchId: MATCH_1 } }
  };

  const manager = createCallManager({
    emitSignal: async (event, payload) => {
      emitted.push({ event, payload });
      return { ok: true, code: event === 'call:invite' ? 'CALL_INVITED' : event === 'call:end' ? 'CALL_ENDED' : 'CALL_SIGNAL_RELAYED' };
    },
    subscribeSignals: fn => { signalHandler = fn; return () => {}; },
    subscribeState: () => () => {},
    getState: () => currentState,
    getMediaDevices: () => ({
      getUserMedia: async ({ video, audio }) => {
        const st = makeFakeStream({ audio: Boolean(audio), video: Boolean(video), idPrefix: `rel-${createdStreams.length + 1}` });
        createdStreams.push(st);
        return st;
      }
    }),
    getPeerConnectionClass: () => mockPcEnv.MockRTCPeerConnection,
    createId: () => CALL_1,
    timers
  });

  await manager.startCall('video');
  const callId = manager.getState().callId;
  await signalHandler({ event: 'call:accepted', payload: { callId, matchId: MATCH_1, mediaType: 'video' } });
  const pc1 = mockPcEnv.instances.at(-1);

  // Simulate Chrome real-device candidate stream: 8 host udp + 8 host tcp + 2 srflx + 2 relay
  for (let i = 1; i <= 8; i++) pc1.triggerIce({ candidate: `candidate:u${i} 1 udp 1 192.0.2.10 ${5000 + i} typ host`, sdpMid: '0', sdpMLineIndex: 0 });
  for (let i = 1; i <= 8; i++) pc1.triggerIce({ candidate: `candidate:t${i} 1 tcp 1 192.0.2.10 9 typ host tcptype active`, sdpMid: '0', sdpMLineIndex: 0 });
  pc1.triggerIce({ candidate: 'candidate:s1 1 udp 1 198.51.100.2 51000 typ srflx', sdpMid: '0', sdpMLineIndex: 0 });
  pc1.triggerIce({ candidate: 'candidate:s2 1 udp 1 198.51.100.2 51001 typ srflx', sdpMid: '1', sdpMLineIndex: 1 });
  pc1.triggerIce({ candidate: 'candidate:r1 1 udp 1 203.0.113.5 61000 typ relay', sdpMid: '0', sdpMLineIndex: 0 });

  const relayedIce = emitted.filter(e => e.event === 'call:ice').map(e => parseIceCandidateMeta(e.payload.candidate));
  assert.equal(relayedIce.filter(m => m.candidateType === 'host' && m.protocol === 'tcp').length, 0);
  assert.equal(relayedIce.filter(m => m.candidateType === 'srflx').length, 2);
  assert.equal(relayedIce.filter(m => m.candidateType === 'relay').length, 1);

  // Joint connectionState + iceConnectionState interruption & recovery
  pc1.connectionState = 'connected';
  pc1.iceConnectionState = 'connected';
  pc1.onconnectionstatechange();
  assert.equal(manager.getState().status, 'CONNECTED');
  pc1.iceConnectionState = 'disconnected';
  pc1.oniceconnectionstatechange();
  assert.match(manager.getState().statusText, /interrupted/i);
  pc1.iceConnectionState = 'connected';
  pc1.oniceconnectionstatechange();
  assert.equal(manager.getState().statusText, 'Video call connected');

  // Track replacement swaps sender track cleanly while preserving mute/camera state & stopping only old track
  manager.toggleCamera();
  assert.equal(manager.getState().cameraEnabled, false);
  const oldVideoTrack = createdStreams[0].getVideoTracks()[0];
  const repRes = await manager.replaceTrack('video');
  assert.equal(repRes.ok, true);
  const newVideoTrack = manager.getState().localStream.getVideoTracks()[0];
  assert.notEqual(newVideoTrack, oldVideoTrack);
  assert.equal(oldVideoTrack.stopped, true);
  assert.equal(newVideoTrack.enabled, false);
  assert.equal(pc1.getSenders().find(s => s.track === newVideoTrack)?.replacedWith.at(-1), newVideoTrack);

  // Unexpected hardware disconnect / permission revocation triggers clean FAILED + call:end('failed')
  const endsBeforeRevoke = emitted.filter(e => e.event === 'call:end').length;
  newVideoTrack.triggerEnded();
  assert.equal(manager.getState().status, 'FAILED');
  assert.equal(manager.getState().errorCode, 'MEDIA_DEVICE_LOST');
  assert.equal(emitted.filter(e => e.event === 'call:end').length, endsBeforeRevoke + 1);
  assert.equal(createdStreams[0].getAudioTracks()[0].stopped, true);
  assert.equal(pc1.closed, true);

  manager.destroy();
});

test('Step 1.33 concurrency audit: F-1.33-1/2/3 fixes, glare, logout race, rapid end/reject, match switch, stale signals, and zero leaks across 5 calls', async () => {
  const CALL_A = '10101010-1010-4010-8010-101010101001';
  const CALL_B = '10101010-1010-4010-8010-101010101002';
  const CALL_C = '10101010-1010-4010-8010-101010101003';
  const MATCH_A = '20202020-2020-4020-8020-202020202001';
  const MATCH_B = '20202020-2020-4020-8020-202020202002';
  const MATCH_C = '20202020-2020-4020-8020-202020202003';

  const mockPcEnv = makeMockPeerConnectionEnv();
  const timers = makeFakeTimers();
  const sockets = [];
  const allStreams = [];
  const pendingPrompts = [];
  let deferNextPromptCount = 0;

  const flushMicrotasks = async (rounds = 14) => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };

  const controller = createMatchmakingController({
    apiUrl: 'http://127.0.0.1:4000',
    authStatus: 'authenticated',
    userId: USER_1,
    createSocket: () => {
      const s = makeMockSocket(`conc-sock-${sockets.length + 1}`);
      sockets.push(s);
      return s;
    },
    fetchImpl: async url => {
      if (String(url).includes('/api/auth/logout')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, service: 'chatzy-api', availability: 'READY' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    },
    timers
  });

  let nextCallIdx = 0;
  const manager = createCallManager({
    emitSignal: (ev, p, t) => controller.emitCallSignal(ev, p, t),
    subscribeSignals: fn => controller.subscribeCallSignals(fn),
    subscribeState: fn => controller.subscribe(fn),
    getState: () => controller.getSnapshot(),
    getMediaDevices: () => ({
      getUserMedia: async ({ video }) => {
        if (deferNextPromptCount > 0) {
          deferNextPromptCount -= 1;
          return await new Promise(resolve => pendingPrompts.push(resolve));
        }
        const st = makeFakeStream({ audio: true, video, idPrefix: `c-${allStreams.length + 1}` });
        allStreams.push(st);
        return st;
      }
    }),
    getPeerConnectionClass: () => mockPcEnv.MockRTCPeerConnection,
    createId: () => `30303030-3030-4030-8030-${String(++nextCallIdx).padStart(12, '0')}`,
    timers
  });

  await controller.start();
  await flushMicrotasks();
  let sock = sockets[0];
  let ackedCount = 0;
  const ackLast = (ok = true, code = 'CALL_SIGNAL_RELAYED') => {
    const pkt = sock.emitted.at(-1);
    assert.ok(pkt && typeof pkt.ack === 'function', `Expected ack callback on ${pkt?.event}`);
    assert.ok(sock.emitted.length > ackedCount, `No new emitted packet since last ack (${pkt?.event})`);
    ackedCount = sock.emitted.length;
    pkt.ack({ callId: pkt.payload.callId, ok, code, message: code, retryAfterMs: null });
  };

  sock.fireServer('authenticated', { userId: USER_1 });
  sock.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_A, EPOCH_1, 2) });

  // F-1.33-1: Incoming call arrives while startCall() awaits getUserMedia; acceptCall() succeeds IMMEDIATELY
  // BEFORE startCall's permission prompt resolves, and stale prompt tracks stop upon late resolution.
  deferNextPromptCount = 1;
  const glareStartPromise = manager.startCall('video');
  assert.equal(manager.getState().status, 'IDLE');
  sock.fireServer('call:incoming', { callId: CALL_A, matchId: MATCH_A, mediaType: 'video' });
  await flushMicrotasks();
  assert.equal(manager.getState().status, 'INCOMING');

  const acceptGlarePromise = manager.acceptCall();
  await flushMicrotasks();
  ackLast(true, 'CALL_SIGNAL_RELAYED');
  const acceptGlareResult = await acceptGlarePromise;
  assert.equal(acceptGlareResult.ok, true, 'F-1.33-1: acceptCall must not be blocked by superseded startCall permission epoch');
  assert.equal(manager.getState().status, 'CONNECTING');
  assert.equal(sock.emitted.filter(e => e.event === 'call:accept').length, 1);

  const staleGlareStream = makeFakeStream({ audio: true, video: true, idPrefix: 'stale-glare' });
  allStreams.push(staleGlareStream);
  pendingPrompts.shift()(staleGlareStream);
  const glareOutcome = await glareStartPromise;
  assert.equal(glareOutcome.ok, false);
  assert.equal(glareOutcome.reason, 'stale_context');
  assert.equal(staleGlareStream.getTracks().every(t => t.stopped), true);
  assert.equal(manager.getState().status, 'CONNECTING');

  // F-1.33-3 (MediaStream path + CallPanel DOM): streamless track replacement stops older same-kind track
  const PrevMediaStream = globalThis.MediaStream;
  const removedTracks = [];
  class FakeMediaStream {
    constructor(tracks = []) {
      this._tracks = [...tracks];
    }
    getTracks() { return [...this._tracks]; }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
    getAudioTracks() { return this._tracks.filter(t => t.kind === 'audio'); }
    addTrack(track) {
      if (!this._tracks.includes(track)) this._tracks.push(track);
    }
    removeTrack(track) {
      removedTracks.push(track);
      this._tracks = this._tracks.filter(t => t !== track);
    }
  }
  globalThis.MediaStream = FakeMediaStream;

  try {
    const pcGlare = mockPcEnv.instances.at(-1);
    const offerPromise = manager.handleServerSignal({
      event: 'call:offer',
      payload: { callId: CALL_A, matchId: MATCH_A, sdp: { type: 'offer', sdp: SAMPLE_OFFER_SDP } }
    });
    await flushMicrotasks();
    ackLast(true, 'CALL_SIGNAL_RELAYED');
    await offerPromise;

    const rAudio = makeFakeStream({ audio: true, video: false, idPrefix: 'rem-a' }).getAudioTracks()[0];
    const rVid1 = makeFakeStream({ audio: false, video: true, idPrefix: 'rem-v1' }).getVideoTracks()[0];
    const rVid2 = makeFakeStream({ audio: false, video: true, idPrefix: 'rem-v2' }).getVideoTracks()[0];
    pcGlare.ontrack?.({ streams: [], track: rAudio });
    pcGlare.ontrack?.({ streams: [], track: rVid1 });
    pcGlare.triggerConnectionState('connected');
    const verBeforeReplace = manager.getState().remoteStreamVersion;

    pcGlare.ontrack?.({ streams: [], track: rVid2 });
    assert.equal(removedTracks.includes(rVid1), true);
    assert.equal(rVid1.stopped, true);
    assert.equal(rAudio.stopped, false);
    assert.equal(rVid2.stopped, false);
    assert.deepEqual(manager.getState().remoteStream.getVideoTracks(), [rVid2]);
    assert.deepEqual(manager.getState().remoteStream.getAudioTracks(), [rAudio]);
    assert.equal(manager.getState().remoteStreamVersion, verBeforeReplace + 1);

    // Mount CallPanel and confirm video srcObject reflects replaced track
    const dom = makeDomEnv();
    const host = dom.doc.createElement('div');
    dom.doc.body.appendChild(host);
    const root = createRoot(host);
    try {
      await dom.act(async () => {
        root.render(ReactCjs.createElement(CallPanel, {
          connected: true,
          call: { ...manager.getState(), endCall: () => {}, toggleMic: () => {}, toggleCamera: () => {} }
        }));
      });
      const videos = host.querySelectorAll('video');
      assert.equal(videos.some(v => v.srcObject === manager.getState().remoteStream), true);
    } finally {
      await dom.act(async () => { root.unmount(); });
      dom.cleanup();
    }

    // Scenario 10: Switching match directly while active CONNECTED call immediately tears down C1 & frees resources
    sock.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_B, EPOCH_1, 3) });
    assert.equal(manager.getState().status, 'IDLE');
    assert.equal(pcGlare.closed, true);
    assert.equal(rAudio.stopped, true);
    assert.equal(rVid2.stopped, true);

    // F-1.33-2: Pending startCall() from IDLE when match ends / switches clears activePermissionEpoch
    deferNextPromptCount = 1;
    const pSwitch = manager.startCall('audio');
    sock.fireServer('match:ended', {
      matchId: MATCH_B,
      reason: 'partner_left',
      endedAt: 9000,
      reportWindowEndsAt: 9000 + 86400000,
      snapshot: { epoch: EPOCH_1, revision: 4, state: 'IDLE', ownership: 'none', availability: 'READY', search: null, match: null }
    });
    sock.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_C, EPOCH_1, 5) });
    const followupP = manager.startCall('audio');
    await flushMicrotasks();
    const immediateFollowup = await Promise.race([
      followupP,
      Promise.resolve('STILL_WAITING_ACK')
    ]);
    if (immediateFollowup !== 'STILL_WAITING_ACK') {
      assert.fail(`F-1.33-2 immediateFollowup rejected early: ${JSON.stringify(immediateFollowup)} status=${manager.getState().status}`);
    }
    ackLast(true, 'CALL_SIGNAL_RELAYED');
    assert.equal((await followupP).ok, true, 'F-1.33-2: activePermissionEpoch must clear on IDLE match termination');
    const abandonedPromptStream = makeFakeStream({ audio: true, video: false, idPrefix: 'abandoned-p' });
    allStreams.push(abandonedPromptStream);
    pendingPrompts.shift()(abandonedPromptStream);
    assert.equal((await pSwitch).ok, false);
    assert.equal(abandonedPromptStream.getTracks().every(t => t.stopped), true);

    // Rapid repeated endCall() emits call:end once; old call:ended cannot disturb next call CALL_B (Scenario 7 & 8)
    const callIdFollowup = manager.getState().callId;
    const endsBefore = sock.emitted.filter(e => e.event === 'call:end').length;
    const endP1 = manager.endCall('hangup');
    const endP2 = manager.endCall('hangup');
    await flushMicrotasks();
    ackLast(true, 'CALL_ENDED');
    await Promise.all([endP1, endP2]);
    assert.equal(sock.emitted.filter(e => e.event === 'call:end').length, endsBefore + 1);
    assert.equal(manager.getState().status, 'ENDED');

    await manager.handleServerSignal({ event: 'call:incoming', payload: { callId: CALL_B, matchId: MATCH_C, mediaType: 'audio' } });
    await manager.handleServerSignal({ event: 'call:ended', payload: { callId: callIdFollowup, matchId: MATCH_C, reason: 'hangup' } });
    await manager.handleServerSignal({ event: 'call:rejected', payload: { callId: CALL_C, matchId: MATCH_C, reason: 'declined' } });
    assert.equal(manager.getState().status, 'INCOMING');
    assert.equal(manager.getState().callId, CALL_B);

    // Rapid repeated rejectCall() sends call:reject only once
    const rejectsBefore = sock.emitted.filter(e => e.event === 'call:reject').length;
    const rej1 = manager.rejectCall('declined');
    const rej2 = manager.rejectCall('declined');
    await flushMicrotasks();
    ackLast(true, 'CALL_ENDED');
    await Promise.all([rej1, rej2]);
    assert.equal(sock.emitted.filter(e => e.event === 'call:reject').length, rejectsBefore + 1);
  } finally {
    globalThis.MediaStream = PrevMediaStream;
  }

  // F-1.33-3 (wrapper fallback without globalThis.MediaStream): streamless replacement stops older same-kind track
  const prevMS = globalThis.MediaStream;
  delete globalThis.MediaStream;
  try {
    const pcCountBeforeWrap = mockPcEnv.instances.length;
    const startWrapP = manager.startCall('video');
    await flushMicrotasks();
    ackLast(true, 'CALL_INVITED');
    assert.equal((await startWrapP).ok, true);
    const wrapCallId = manager.getState().callId;
    const acceptedWrapP = manager.handleServerSignal({ event: 'call:accepted', payload: { callId: wrapCallId, matchId: MATCH_C, mediaType: 'video' } });
    await flushMicrotasks();
    ackLast(true, 'CALL_SIGNAL_RELAYED');
    await acceptedWrapP;
    assert.equal(mockPcEnv.instances.length, pcCountBeforeWrap + 1);
    const pcWrap = mockPcEnv.instances.at(-1);
    const wA = makeFakeStream({ audio: true, video: false, idPrefix: 'w-a' }).getAudioTracks()[0];
    const wV1 = makeFakeStream({ audio: false, video: true, idPrefix: 'w-v1' }).getVideoTracks()[0];
    const wV2 = makeFakeStream({ audio: false, video: true, idPrefix: 'w-v2' }).getVideoTracks()[0];
    pcWrap.ontrack?.({ streams: [], track: wA });
    pcWrap.ontrack?.({ streams: [], track: wV1 });
    pcWrap.ontrack?.({ streams: [], track: wV2 });
    assert.equal(wV1.stopped, true);
    assert.equal(wA.stopped, false);
    assert.deepEqual(manager.getState().remoteStream.getVideoTracks(), [wV2]);
    assert.deepEqual(manager.getState().remoteStream.getAudioTracks(), [wA]);
    const endWrapP = manager.endCall('hangup');
    await flushMicrotasks();
    ackLast(true, 'CALL_ENDED');
    await endWrapP;
    assert.equal(wA.stopped, true);
    assert.equal(wV2.stopped, true);
    assert.equal(manager.getState().status, 'ENDED');
    void wrapCallId;
  } finally {
    globalThis.MediaStream = prevMS;
  }

  // Scenario 5 & 6: Disconnect during negotiation closes PC, and reconnect stale ICE does not leak into next call
  const discStartP = manager.startCall('audio');
  await flushMicrotasks();
  ackLast(true, 'CALL_SIGNAL_RELAYED');
  assert.equal((await discStartP).ok, true);
  const pcDisc = mockPcEnv.instances.at(-1);
  sock.disconnect();
  assert.equal(pcDisc.closed, true);
  assert.equal(manager.getState().status, 'IDLE');
  sock.connect();
  sock.fireServer('authenticated', { userId: USER_1 });
  sock.fireServer('match:state', { snapshot: matchedSnapshot(MATCH_C, EPOCH_1, 6) });
  await manager.handleServerSignal({
    event: 'call:ice',
    payload: { callId: CALL_C, matchId: MATCH_C, candidate: { candidate: 'candidate:stale', sdpMid: '0', sdpMLineIndex: 0 } }
  });
  const postRecStartP = manager.startCall('audio');
  await flushMicrotasks();
  ackLast(true, 'CALL_SIGNAL_RELAYED');
  await postRecStartP;
  const pcPostReconnect = mockPcEnv.instances.at(-1);
  assert.equal(pcPostReconnect.addedIce.length, 0);

  const endBeforeLogoutP = manager.endCall('hangup');
  await flushMicrotasks();
  ackLast(true, 'CALL_ENDED');
  await endBeforeLogoutP;

  // Scenario 4 (F-1.33-2): Logout during pending getUserMedia permission prompt from IDLE
  deferNextPromptCount = 1;
  const logoutRaceStartP = manager.startCall('audio');
  const invitesBeforeLogout = sock.emitted.filter(e => e.event === 'call:invite').length;
  await controller.logout();
  const lateLogoutStream = makeFakeStream({ audio: true, video: false, idPrefix: 'late-logout' });
  allStreams.push(lateLogoutStream);
  pendingPrompts.shift()(lateLogoutStream);
  const logoutRaceRes = await logoutRaceStartP;
  assert.equal(logoutRaceRes.ok, false);
  assert.equal(lateLogoutStream.getTracks().every(t => t.stopped), true);
  assert.equal(sock.emitted.filter(e => e.event === 'call:invite').length, invitesBeforeLogout);
  assert.equal(manager.getState().status, 'IDLE');

  // Scenario 14: destroy controller & manager -> zero leaked tracks, PCs, or timers
  manager.destroy();
  controller.destroy();

  assert.equal(timers.tasks.size, 0, 'Zero WebRTC/controller timers may remain after teardown');
  assert.equal(mockPcEnv.instances.every(pc => pc.closed === true), true, 'Every RTCPeerConnection must be closed');
  assert.equal(allStreams.every(st => st.getTracks().every(t => t.stopped)), true, 'Every local media track must be stopped');
});

test('Step 1.34 privacy & resource retention: zero SDP/ICE/device logs, zero storage writes, lazy permissions, and F-1.34-1 PC track/view disposal', async () => {
  const CALL_P = '40404040-4040-4040-8040-404040404001';
  const MATCH_P = '50505050-5050-4050-8050-505050505001';
  const consoleCalls = [];
  const origConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug
  };
  for (const k of Object.keys(origConsole)) {
    console[k] = (...args) => consoleCalls.push({ level: k, args });
  }

  const prevLocalStorage = globalThis.localStorage;
  const prevSessionStorage = globalThis.sessionStorage;
  const storageWrites = [];
  const makeStorageSpy = name => ({
    setItem(key, val) { storageWrites.push({ storage: name, op: 'setItem', key, val }); },
    getItem() { return null; },
    removeItem(key) { storageWrites.push({ storage: name, op: 'removeItem', key }); }
  });
  globalThis.localStorage = makeStorageSpy('localStorage');
  globalThis.sessionStorage = makeStorageSpy('sessionStorage');

  const extraSenderTracks = [];
  const extraReceiverTracks = [];
  const stoppedTransceivers = [];
  const mockPcEnv = makeMockPeerConnectionEnv();
  const BasePc = mockPcEnv.MockRTCPeerConnection;
  class InspectablePc extends BasePc {
    constructor(cfg) {
      super(cfg);
      this._extraSenderTrack = makeFakeStream({ audio: false, video: true, idPrefix: 'extra-tx' }).getVideoTracks()[0];
      this._extraReceiverTrack = makeFakeStream({ audio: false, video: true, idPrefix: 'extra-rx' }).getVideoTracks()[0];
      extraSenderTracks.push(this._extraSenderTrack);
      extraReceiverTracks.push(this._extraReceiverTrack);
      this._transceiver = { stopped: false, stop: () => { this._transceiver.stopped = true; stoppedTransceivers.push(this._transceiver); } };
    }
    getSenders() {
      return [...this.senders, { track: this._extraSenderTrack }];
    }
    getReceivers() {
      return [{ track: this._extraReceiverTrack }];
    }
    getTransceivers() {
      return [this._transceiver];
    }
  }

  const timers = makeFakeTimers();
  let gUMCount = 0;
  let shouldDeny = false;
  const createdStreams = [];
  let stateSnap = {
    state: {
      auth: { status: 'authenticated', userId: USER_1 },
      loggingOut: false,
      transport: 'ready',
      connectionGen: 1,
      snapshot: matchedSnapshot(MATCH_P, EPOCH_1, 2)
    }
  };
  let signalListener = null;
  let stateListener = null;

  const manager = createCallManager({
    emitSignal: async () => ({ ok: true, code: 'CALL_SIGNAL_RELAYED', callId: CALL_P, message: 'ok', retryAfterMs: null }),
    subscribeSignals: fn => { signalListener = fn; return () => { signalListener = null; }; },
    subscribeState: fn => { stateListener = fn; return () => { stateListener = null; }; },
    getState: () => stateSnap,
    getMediaDevices: () => ({
      getUserMedia: async ({ video }) => {
        gUMCount += 1;
        if (shouldDeny) {
          throw Object.assign(new Error('Permission denied for Built-in Microphone (USB 0x1234)'), { name: 'NotAllowedError' });
        }
        const st = makeFakeStream({ audio: true, video, idPrefix: 'p34' });
        createdStreams.push(st);
        return st;
      }
    }),
    getPeerConnectionClass: () => InspectablePc,
    createId: () => CALL_P,
    timers
  });

  try {
    // 1. Incoming offer/invite triggers ZERO getUserMedia calls until user acts
    await manager.handleServerSignal({ event: 'call:incoming', payload: { callId: CALL_P, matchId: MATCH_P, mediaType: 'video' } });
    assert.equal(gUMCount, 0);
    await manager.rejectCall('declined');

    // 2. Denied device error never leaks OS/hardware error.message into view.error
    shouldDeny = true;
    await manager.startCall('video');
    assert.equal(manager.getState().status, 'FAILED');
    assert.equal(/Built-in Microphone|0x1234/i.test(manager.getState().error || ''), false);
    assert.equal(/Built-in Microphone|0x1234/i.test(manager.getState().statusText || ''), false);
    manager.dismissCall();
    shouldDeny = false;

    // 3. Full call + ICE exchange + F-1.34-1 destroy() releases senders/receivers/transceivers & clears view stream refs
    const startOk = await manager.startCall('video');
    assert.equal(startOk.ok, true);
    await signalListener?.({ event: 'call:accepted', payload: { callId: CALL_P, matchId: MATCH_P, mediaType: 'video' } });
    const pc = mockPcEnv.instances.at(-1);
    pc.triggerIce({ candidate: 'candidate:99 1 UDP 1 198.51.100.77 54321 typ srflx', sdpMid: '0', sdpMLineIndex: 0 });
    pc.triggerRemoteStream(makeFakeStream({ audio: true, video: true, idPrefix: 'rem34' }));
    pc.triggerConnectionState('connected');
    assert.ok(manager.getState().localStream);
    assert.ok(manager.getState().remoteStream);

    manager.destroy();

    assert.equal(extraSenderTracks.every(t => t.stopped), true);
    assert.equal(extraReceiverTracks.every(t => t.stopped), true);
    assert.equal(stoppedTransceivers.length, 1);
    assert.equal(stoppedTransceivers[0].stopped, true);
    assert.equal(pc.closed, true);
    assert.equal(pc.onicecandidate, null);
    assert.equal(pc.ontrack, null);
    assert.equal(pc.onconnectionstatechange, null);
    assert.equal(pc.oniceconnectionstatechange, null);
    assert.equal(manager.getState().localStream, null);
    assert.equal(manager.getState().remoteStream, null);
    assert.equal(manager.getState().status, 'IDLE');
    assert.equal(signalListener, null);
    assert.equal(stateListener, null);
    assert.equal(timers.tasks.size, 0);
    assert.equal(createdStreams.every(st => st.getTracks().every(t => t.stopped)), true);

    assert.equal(consoleCalls.length, 0, `Expected zero console telemetry calls, saw ${JSON.stringify(consoleCalls)}`);
    assert.equal(storageWrites.length, 0, `Expected zero local/sessionStorage writes, saw ${JSON.stringify(storageWrites)}`);
  } finally {
    for (const [k, fn] of Object.entries(origConsole)) console[k] = fn;
    globalThis.localStorage = prevLocalStorage;
    globalThis.sessionStorage = prevSessionStorage;
  }
});
