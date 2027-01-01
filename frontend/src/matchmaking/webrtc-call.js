import {
  DEFAULT_CALL_RING_TIMEOUT_MS,
  DEFAULT_ICE_SERVERS,
  MAX_HOST_ICE_CANDIDATES_PER_CALL,
  MAX_HOST_TCP_ICE_CANDIDATES_PER_CALL,
  MAX_ICE_CANDIDATES_PER_CALL,
  MAX_REMOTE_ICE_BUFFER,
  classifyCallMediaError,
  createCallId,
  parseIceCandidateMeta,
  sanitizeCallErrorMessage
} from './call-protocol.js';

function defaultTimers() {
  return {
    setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
    clearTimeout: id => globalThis.clearTimeout(id)
  };
}

function defaultGetMediaDevices() {
  return typeof globalThis.navigator !== 'undefined' ? (globalThis.navigator?.mediaDevices ?? null) : null;
}

function defaultGetPeerConnectionClass() {
  return typeof globalThis.RTCPeerConnection === 'function' ? globalThis.RTCPeerConnection : null;
}

export function createInitialCallViewState(support = { supported: false, reason: null }) {
  return Object.freeze({
    status: 'IDLE',
    callId: null,
    matchId: null,
    mediaType: null,
    lastMediaType: null,
    role: null,
    micMuted: false,
    cameraEnabled: false,
    localStream: null,
    remoteStream: null,
    remoteStreamVersion: 0,
    statusText: '',
    error: null,
    errorCode: null,
    supported: Boolean(support?.supported),
    unsupportedReason: support?.reason ?? null
  });
}

function stopStreamTracks(stream, intentionallyStopped = null) {
  if (!stream || typeof stream.getTracks !== 'function') return;
  for (const track of stream.getTracks()) {
    try {
      intentionallyStopped?.add(track);
      track.stop?.();
    } catch { /* noop */ }
  }
}

function buildUpdatedStream(baseStream, replaceKind, nextTrack) {
  const existing = baseStream && typeof baseStream.getTracks === 'function' ? baseStream.getTracks() : [];
  const nextTracks = [...existing.filter(t => t.kind !== replaceKind), nextTrack];
  if (typeof globalThis.MediaStream === 'function') {
    try {
      return new globalThis.MediaStream(nextTracks);
    } catch { /* fall back to stream-like wrapper if MediaStream mock rejects */ }
  }
  return {
    id: baseStream?.id || `local-${replaceKind}`,
    getTracks: () => [...nextTracks],
    getAudioTracks: () => nextTracks.filter(t => t.kind === 'audio'),
    getVideoTracks: () => nextTracks.filter(t => t.kind === 'video')
  };
}

function closePeerConnectionSafe(pc, intentionallyStopped = null) {
  if (!pc) return;
  try {
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
  } catch { /* noop */ }
  try {
    for (const sender of pc.getSenders?.() ?? []) {
      if (sender?.track) {
        intentionallyStopped?.add(sender.track);
        try { sender.track.stop?.(); } catch { /* noop */ }
      }
    }
  } catch { /* noop */ }
  try {
    for (const receiver of pc.getReceivers?.() ?? []) {
      if (receiver?.track) {
        intentionallyStopped?.add(receiver.track);
        try { receiver.track.stop?.(); } catch { /* noop */ }
      }
    }
  } catch { /* noop */ }
  try {
    for (const transceiver of pc.getTransceivers?.() ?? []) {
      try { transceiver?.stop?.(); } catch { /* noop */ }
    }
  } catch { /* noop */ }
  try { pc.close?.(); } catch { /* noop */ }
}

/**
 * Manages client WebRTC calling lifecycle (`IDLE` -> `OUTGOING`/`INCOMING` -> `CONNECTING`
 * -> `CONNECTED` -> `ENDING` -> `ENDED`/`FAILED`) strictly scoped to the active matched peer.
 * Never requests device media permissions until an explicit user initiate or accept action.
 */
export function createCallManager({
  emitSignal,
  subscribeSignals,
  subscribeState,
  getState,
  getMediaDevices = defaultGetMediaDevices,
  getPeerConnectionClass = defaultGetPeerConnectionClass,
  createId = () => createCallId(),
  iceServers = DEFAULT_ICE_SERVERS,
  timers = defaultTimers(),
  ringTimeoutMs = DEFAULT_CALL_RING_TIMEOUT_MS
} = {}) {
  const listeners = new Set();
  let destroyed = false;

  let activePc = null;
  let localStream = null;
  let remoteStream = null;
  let pendingRemoteIce = [];
  let sentIceCount = 0;
  let sentHostIceCount = 0;
  let sentHostUdpCount = 0;
  let sentHostTcpCount = 0;
  let localSenders = new Map();
  let localTrackCleanups = [];
  const intentionallyStoppedTracks = new WeakSet();
  let remoteDescSet = false;
  let ringTimer = null;
  let boundMatchId = null;
  let boundConnectionGen = null;
  let activePermissionEpoch = null;
  let callEpochSeq = 0;

  function inspectSupport() {
    const media = typeof getMediaDevices === 'function' ? getMediaDevices() : getMediaDevices;
    const PcCtor = typeof getPeerConnectionClass === 'function' ? getPeerConnectionClass() : getPeerConnectionClass;
    if (!media || typeof media.getUserMedia !== 'function') {
      return { supported: false, reason: 'This browser does not support camera or microphone capture (navigator.mediaDevices.getUserMedia unavailable).' };
    }
    if (typeof PcCtor !== 'function') {
      return { supported: false, reason: 'This browser does not support WebRTC peer connections (RTCPeerConnection unavailable).' };
    }
    return { supported: true, reason: null, media, PcCtor };
  }

  let view = createInitialCallViewState(inspectSupport());

  function notify() {
    const snapshot = view;
    for (const fn of [...listeners]) {
      try { fn(snapshot); } catch { /* subscriber isolate */ }
    }
  }

  function clearRingTimer() {
    if (ringTimer !== null) {
      timers.clearTimeout(ringTimer);
      ringTimer = null;
    }
  }

  function clearLocalTrackCleanups() {
    for (const off of localTrackCleanups) {
      try { off(); } catch { /* noop */ }
    }
    localTrackCleanups = [];
  }

  function handleUnexpectedTrackEnd(track, stream, callId, myEpoch) {
    if (destroyed || myEpoch !== callEpochSeq || intentionallyStoppedTracks.has(track)) return;
    if (!localStream || localStream !== stream || view.callId !== callId) return;
    if (!['OUTGOING', 'CONNECTING', 'CONNECTED'].includes(view.status)) return;
    const activeMatchId = view.matchId;
    const lastMediaType = view.lastMediaType ?? view.mediaType;
    if (activeMatchId && isMatchStillUsable(activeMatchId, boundConnectionGen)) {
      emitSignal?.('call:end', { callId, matchId: activeMatchId, reason: 'failed' });
    }
    finishWithOutcome({
      status: 'FAILED',
      errorCode: 'MEDIA_DEVICE_LOST',
      error: 'Microphone or camera was disconnected or permission was revoked. Check device access and retry.',
      statusText: 'Media device disconnected',
      lastMediaType
    });
  }

  function attachLocalTrackListeners(stream, callId, myEpoch) {
    if (!stream || typeof stream.getTracks !== 'function') return;
    for (const track of stream.getTracks()) {
      if (!track || typeof track.addEventListener !== 'function') continue;
      const onEnded = () => handleUnexpectedTrackEnd(track, stream, callId, myEpoch);
      track.addEventListener('ended', onEnded);
      localTrackCleanups.push(() => track.removeEventListener('ended', onEnded));
    }
  }

  function releaseMediaResources() {
    clearRingTimer();
    clearLocalTrackCleanups();
    closePeerConnectionSafe(activePc, intentionallyStoppedTracks);
    activePc = null;
    localSenders = new Map();
    stopStreamTracks(localStream, intentionallyStoppedTracks);
    localStream = null;
    stopStreamTracks(remoteStream, intentionallyStoppedTracks);
    remoteStream = null;
    pendingRemoteIce = [];
    sentIceCount = 0;
    sentHostIceCount = 0;
    sentHostUdpCount = 0;
    sentHostTcpCount = 0;
    remoteDescSet = false;
    boundConnectionGen = null;
  }

  function setView(patch) {
    const support = inspectSupport();
    view = Object.freeze({
      ...view,
      ...patch,
      supported: support.supported,
      unsupportedReason: support.reason ?? null
    });
    notify();
  }

  function resetToIdle() {
    callEpochSeq += 1;
    activePermissionEpoch = null;
    releaseMediaResources();
    boundMatchId = null;
    setView(createInitialCallViewState(inspectSupport()));
  }

  function finishWithOutcome({ status, statusText = '', error = null, errorCode = null, lastMediaType = view.lastMediaType ?? view.mediaType } = {}) {
    callEpochSeq += 1;
    activePermissionEpoch = null;
    releaseMediaResources();
    setView({
      status,
      callId: null,
      mediaType: null,
      lastMediaType,
      role: null,
      micMuted: false,
      cameraEnabled: false,
      localStream: null,
      remoteStream: null,
      remoteStreamVersion: 0,
      statusText,
      error,
      errorCode
    });
  }

  function activeMatchContext() {
    const snap = getState?.();
    const state = snap?.state ?? snap;
    if (!state || state.auth?.status !== 'authenticated' || state.loggingOut) return null;
    if (state.transport !== 'ready' || state.snapshot?.ownership !== 'self' || state.snapshot?.state !== 'MATCHED') return null;
    const matchId = state.snapshot?.match?.matchId ?? null;
    const availability = state.snapshot?.availability ?? null;
    if (!matchId || availability !== 'READY') return null;
    return {
      matchId,
      connectionGen: state.connectionGen,
      epoch: state.snapshot.epoch
    };
  }

  function isMatchStillUsable(matchId, connectionGen = null) {
    const ctx = activeMatchContext();
    if (!ctx || ctx.matchId !== matchId) return false;
    if (connectionGen !== null && ctx.connectionGen !== connectionGen) return false;
    return true;
  }

  function createPeerConnectionForCall({ callId, matchId, stream, connectionGen }) {
    const support = inspectSupport();
    if (!support.supported) {
      throw Object.assign(new Error(support.reason), { code: 'WEBRTC_UNSUPPORTED' });
    }
    const PcCtor = support.PcCtor;
    const pc = new PcCtor({ iceServers });
    activePc = pc;
    remoteDescSet = false;
    pendingRemoteIce = [];
    sentIceCount = 0;
    sentHostIceCount = 0;
    sentHostUdpCount = 0;
    sentHostTcpCount = 0;
    localSenders = new Map();

    if (stream && typeof stream.getTracks === 'function') {
      for (const track of stream.getTracks()) {
        const sender = pc.addTrack(track, stream);
        if (sender && track?.kind) {
          localSenders.set(track.kind, sender);
        }
      }
    }

    pc.onicecandidate = evt => {
      if (destroyed || activePc !== pc || view.callId !== callId) return;
      const cand = evt?.candidate;
      if (!cand || typeof cand.candidate !== 'string' || !cand.candidate) return;
      if (cand.sdpMid == null && cand.sdpMLineIndex == null) return;
      if (sentIceCount >= MAX_ICE_CANDIDATES_PER_CALL) return;
      if (!isMatchStillUsable(matchId, connectionGen)) return;

      // Reserve slots for cross-network srflx/prflx/relay candidates so host/TCP adapters cannot starve STUN/TURN.
      const meta = parseIceCandidateMeta(cand);
      if (meta.candidateType === 'host') {
        if (sentHostIceCount >= MAX_HOST_ICE_CANDIDATES_PER_CALL) return;
        if (meta.protocol === 'tcp' && (sentHostUdpCount > 0 || sentHostTcpCount >= MAX_HOST_TCP_ICE_CANDIDATES_PER_CALL)) {
          return;
        }
        sentHostIceCount += 1;
        if (meta.protocol === 'tcp') sentHostTcpCount += 1;
        else sentHostUdpCount += 1;
      }

      sentIceCount += 1;
      emitSignal?.('call:ice', {
        callId,
        matchId,
        candidate: {
          candidate: cand.candidate,
          sdpMid: cand.sdpMid ?? null,
          sdpMLineIndex: typeof cand.sdpMLineIndex === 'number' ? cand.sdpMLineIndex : null
        }
      });
    };

    pc.ontrack = evt => {
      if (destroyed || activePc !== pc || view.callId !== callId) return;
      const incomingStream = Array.isArray(evt?.streams) && evt.streams[0] ? evt.streams[0] : null;
      if (incomingStream) {
        if (remoteStream && remoteStream !== incomingStream && typeof remoteStream.getTracks === 'function') {
          const nextTracks = new Set(typeof incomingStream.getTracks === 'function' ? incomingStream.getTracks() : []);
          for (const prevTrack of remoteStream.getTracks()) {
            if (!nextTracks.has(prevTrack)) {
              try { prevTrack.stop?.(); } catch { /* noop */ }
            }
          }
        }
        remoteStream = incomingStream;
        setView({ remoteStream, remoteStreamVersion: view.remoteStreamVersion + 1 });
        return;
      }
      if (evt?.track) {
        if (!remoteStream && typeof globalThis.MediaStream === 'function') {
          remoteStream = new globalThis.MediaStream([evt.track]);
        } else if (remoteStream && typeof remoteStream.addTrack === 'function') {
          const existingTracks = typeof remoteStream.getTracks === 'function' ? remoteStream.getTracks() : [];
          const existingSameKind = existingTracks.filter(t => t !== evt.track && t.kind === evt.track.kind);
          for (const prevTrack of existingSameKind) {
            try { remoteStream.removeTrack?.(prevTrack); } catch { /* noop */ }
            try { prevTrack.stop?.(); } catch { /* noop */ }
          }
          const preserved = existingTracks.filter(t => t !== evt.track && t.kind !== evt.track.kind);
          if (typeof globalThis.MediaStream === 'function' && existingSameKind.length > 0) {
            remoteStream = new globalThis.MediaStream([...preserved, evt.track]);
          } else if (!existingTracks.includes(evt.track)) {
            remoteStream.addTrack(evt.track);
          }
        } else {
          const existing = remoteStream && typeof remoteStream.getTracks === 'function' ? remoteStream.getTracks() : [];
          for (const prevTrack of existing) {
            if (prevTrack !== evt.track && prevTrack.kind === evt.track.kind) {
              try { prevTrack.stop?.(); } catch { /* noop */ }
            }
          }
          const preserved = existing.filter(t => t !== evt.track && t.kind !== evt.track.kind);
          const merged = [...preserved, evt.track];
          remoteStream = {
            id: `remote-${callId}`,
            getTracks: () => [...merged],
            getVideoTracks: () => merged.filter(t => t.kind === 'video'),
            getAudioTracks: () => merged.filter(t => t.kind === 'audio')
          };
        }
        setView({ remoteStream, remoteStreamVersion: view.remoteStreamVersion + 1 });
      }
    };

    const handleConnectionChange = () => {
      if (destroyed || activePc !== pc || view.callId !== callId) return;
      const conn = pc.connectionState || '';
      const ice = pc.iceConnectionState || '';

      if (conn === 'failed' || ice === 'failed' || conn === 'closed' || ice === 'closed') {
        if ((conn === 'closed' || ice === 'closed') && view.status === 'ENDING') return;
        const activeId = view.callId;
        const activeM = view.matchId;
        if (activeId && activeM && isMatchStillUsable(activeM, connectionGen)) {
          emitSignal?.('call:end', { callId: activeId, matchId: activeM, reason: 'failed' });
        }
        finishWithOutcome({
          status: 'FAILED',
          errorCode: 'WEBRTC_CONNECTION_FAILED',
          error: 'Media connection failed. Direct peer-to-peer STUN connections cannot traverse all strict NATs or firewalls without a TURN relay.',
          statusText: 'Connection failed'
        });
      } else if (conn === 'disconnected' || ice === 'disconnected') {
        setView({ statusText: 'Connection interrupted…' });
      } else if (
        ['connected', 'completed'].includes(conn)
        || (!conn && ['connected', 'completed'].includes(ice))
        || (conn === 'connecting' && ['connected', 'completed'].includes(ice))
      ) {
        clearRingTimer();
        setView({
          status: 'CONNECTED',
          statusText: `${view.mediaType === 'video' ? 'Video' : 'Audio'} call connected`
        });
      }
    };

    pc.onconnectionstatechange = handleConnectionChange;
    pc.oniceconnectionstatechange = handleConnectionChange;
    return pc;
  }

  async function flushRemoteIce(pc) {
    const queued = pendingRemoteIce;
    pendingRemoteIce = [];
    for (const cand of queued) {
      if (destroyed || activePc !== pc) return;
      try {
        await pc.addIceCandidate(cand);
      } catch { /* ignore late/unusable candidate cleanly */ }
    }
  }

  function armRingTimeout(callId, matchId, myEpoch) {
    clearRingTimer();
    if (ringTimeoutMs <= 0) return;
    ringTimer = timers.setTimeout(() => {
      ringTimer = null;
      if (destroyed || myEpoch !== callEpochSeq || view.callId !== callId) return;
      if (!['OUTGOING', 'INCOMING', 'CONNECTING'].includes(view.status)) return;
      if (isMatchStillUsable(matchId, boundConnectionGen)) {
        emitSignal?.('call:end', { callId, matchId, reason: 'timeout' });
      }
      finishWithOutcome({
        status: 'ENDED',
        statusText: view.status === 'CONNECTING' ? 'Call setup timed out' : 'No answer'
      });
    }, ringTimeoutMs);
  }

  async function startCall(mediaType = 'audio') {
    if (destroyed || activePermissionEpoch !== null) return { ok: false, reason: 'busy' };
    if (!['IDLE', 'ENDED', 'FAILED'].includes(view.status)) return { ok: false, reason: 'invalid_state' };
    if (mediaType !== 'audio' && mediaType !== 'video') return { ok: false, reason: 'invalid_media' };

    const ctx = activeMatchContext();
    if (!ctx) {
      finishWithOutcome({
        status: 'FAILED',
        errorCode: 'NOT_MATCHED',
        error: 'Connect with a match before starting a call.',
        lastMediaType: mediaType
      });
      return { ok: false, reason: 'not_matched' };
    }

    const support = inspectSupport();
    if (!support.supported) {
      finishWithOutcome({
        status: 'FAILED',
        errorCode: 'WEBRTC_UNSUPPORTED',
        error: support.reason,
        lastMediaType: mediaType
      });
      return { ok: false, reason: 'unsupported' };
    }

    const myEpoch = ++callEpochSeq;
    activePermissionEpoch = myEpoch;
    let stream = null;
    try {
      stream = await support.media.getUserMedia({ audio: true, video: mediaType === 'video' });
      if (activePermissionEpoch === myEpoch) activePermissionEpoch = null;
      if (destroyed || myEpoch !== callEpochSeq || !isMatchStillUsable(ctx.matchId, ctx.connectionGen)) {
        stopStreamTracks(stream, intentionallyStoppedTracks);
        return { ok: false, reason: 'stale_context' };
      }

      const callId = createId();
      localStream = stream;
      attachLocalTrackListeners(stream, callId, myEpoch);
      boundMatchId = ctx.matchId;
      boundConnectionGen = ctx.connectionGen;
      setView({
        status: 'OUTGOING',
        callId,
        matchId: ctx.matchId,
        mediaType,
        lastMediaType: mediaType,
        role: 'caller',
        micMuted: false,
        cameraEnabled: mediaType === 'video',
        localStream: stream,
        remoteStream: null,
        remoteStreamVersion: 0,
        statusText: `Calling partner (${mediaType})…`,
        error: null,
        errorCode: null
      });
      armRingTimeout(callId, ctx.matchId, myEpoch);

      const ack = await emitSignal?.('call:invite', { callId, matchId: ctx.matchId, mediaType });
      if (destroyed || myEpoch !== callEpochSeq || view.callId !== callId) {
        return { ok: false, reason: 'cancelled' };
      }
      if (!ack?.ok) {
        if (ack?.code === 'SIGNAL_TIMEOUT' && (view.status === 'CONNECTING' || view.status === 'CONNECTED')) {
          return { ok: true, callId };
        }
        const msg = sanitizeCallErrorMessage(ack?.code, 'Could not start call.');
        finishWithOutcome({
          status: 'FAILED',
          errorCode: ack?.code ?? 'SIGNAL_FAILED',
          error: msg,
          statusText: 'Call failed',
          lastMediaType: mediaType
        });
        return { ok: false, code: ack?.code, error: msg };
      }
      return { ok: true, callId };
    } catch (error) {
      stopStreamTracks(stream, intentionallyStoppedTracks);
      if (destroyed || myEpoch !== callEpochSeq) return { ok: false, reason: 'cancelled' };
      const mapped = classifyCallMediaError(error);
      finishWithOutcome({
        status: 'FAILED',
        errorCode: mapped.code,
        error: mapped.message,
        statusText: 'Permission or device error',
        lastMediaType: mediaType
      });
      return { ok: false, code: mapped.code, error: mapped.message };
    } finally {
      if (activePermissionEpoch === myEpoch) activePermissionEpoch = null;
    }
  }

  async function acceptCall() {
    if (destroyed || activePermissionEpoch !== null || view.status !== 'INCOMING' || !view.callId || !view.matchId) {
      return { ok: false, reason: 'invalid_state' };
    }
    const { callId, matchId, mediaType } = view;
    const ctx = activeMatchContext();
    if (!ctx || ctx.matchId !== matchId) {
      resetToIdle();
      return { ok: false, reason: 'stale_match' };
    }

    const support = inspectSupport();
    if (!support.supported) {
      await emitSignal?.('call:reject', { callId, matchId, reason: 'unsupported' });
      finishWithOutcome({ status: 'FAILED', errorCode: 'WEBRTC_UNSUPPORTED', error: support.reason, lastMediaType: mediaType });
      return { ok: false, reason: 'unsupported' };
    }

    const myEpoch = callEpochSeq;
    activePermissionEpoch = myEpoch;
    let stream = null;
    try {
      stream = await support.media.getUserMedia({ audio: true, video: mediaType === 'video' });
      if (activePermissionEpoch === myEpoch) activePermissionEpoch = null;
      if (destroyed || myEpoch !== callEpochSeq || view.status !== 'INCOMING' || view.callId !== callId || !isMatchStillUsable(matchId, ctx.connectionGen)) {
        stopStreamTracks(stream, intentionallyStoppedTracks);
        return { ok: false, reason: 'superseded' };
      }

      localStream = stream;
      attachLocalTrackListeners(stream, callId, myEpoch);
      boundMatchId = matchId;
      boundConnectionGen = ctx.connectionGen;
      createPeerConnectionForCall({ callId, matchId, stream, connectionGen: ctx.connectionGen });
      setView({
        status: 'CONNECTING',
        localStream: stream,
        micMuted: false,
        cameraEnabled: mediaType === 'video',
        statusText: 'Connecting media…',
        error: null,
        errorCode: null
      });
      armRingTimeout(callId, matchId, myEpoch);

      const ack = await emitSignal?.('call:accept', { callId, matchId, mediaType });
      if (destroyed || myEpoch !== callEpochSeq || view.callId !== callId) {
        return { ok: false, reason: 'superseded' };
      }
      if (!ack?.ok) {
        if (ack?.code === 'SIGNAL_TIMEOUT' && (remoteDescSet || view.status === 'CONNECTED')) {
          return { ok: true, callId };
        }
        const msg = sanitizeCallErrorMessage(ack?.code, 'Could not accept call.');
        finishWithOutcome({ status: 'FAILED', errorCode: ack?.code ?? 'SIGNAL_FAILED', error: msg, lastMediaType: mediaType });
        return { ok: false, code: ack?.code, error: msg };
      }
      return { ok: true, callId };
    } catch (error) {
      stopStreamTracks(stream, intentionallyStoppedTracks);
      if (destroyed || myEpoch !== callEpochSeq) return { ok: false, reason: 'superseded' };
      const mapped = classifyCallMediaError(error);
      if (isMatchStillUsable(matchId, ctx.connectionGen)) {
        await emitSignal?.('call:reject', { callId, matchId, reason: 'permission_denied' });
      }
      finishWithOutcome({ status: 'FAILED', errorCode: mapped.code, error: mapped.message, lastMediaType: mediaType });
      return { ok: false, code: mapped.code, error: mapped.message };
    } finally {
      if (activePermissionEpoch === myEpoch) activePermissionEpoch = null;
    }
  }

  async function rejectCall(reason = 'declined') {
    if (destroyed || view.status !== 'INCOMING' || !view.callId || !view.matchId) {
      return { ok: false, reason: 'invalid_state' };
    }
    const { callId, matchId, mediaType } = view;
    const connectionGen = boundConnectionGen;
    const myEpoch = ++callEpochSeq;
    activePermissionEpoch = null;
    setView({ status: 'ENDING', statusText: 'Declining call…' });
    if (isMatchStillUsable(matchId, connectionGen)) {
      await emitSignal?.('call:reject', { callId, matchId, reason });
    }
    if (!destroyed && myEpoch === callEpochSeq && view.status === 'ENDING' && view.callId === callId) {
      finishWithOutcome({ status: 'ENDED', statusText: 'Call declined', lastMediaType: mediaType });
    }
    return { ok: true };
  }

  async function endCall(reason = null) {
    if (destroyed || !['OUTGOING', 'INCOMING', 'CONNECTING', 'CONNECTED'].includes(view.status) || !view.callId || !view.matchId) {
      return { ok: false, reason: 'invalid_state' };
    }
    const { callId, matchId, status, mediaType } = view;
    const connectionGen = boundConnectionGen;
    const endReason = reason ?? (status === 'OUTGOING' ? 'cancel' : 'hangup');
    const myEpoch = ++callEpochSeq;
    activePermissionEpoch = null;

    setView({ status: 'ENDING', statusText: 'Ending call…' });
    releaseMediaResources();
    if (isMatchStillUsable(matchId, connectionGen)) {
      await emitSignal?.('call:end', { callId, matchId, reason: endReason });
    }
    if (!destroyed && myEpoch === callEpochSeq && view.status === 'ENDING' && view.callId === callId) {
      finishWithOutcome({ status: 'ENDED', statusText: 'Call ended', lastMediaType: mediaType });
    }
    return { ok: true };
  }

  function toggleMic() {
    if (!localStream || !['OUTGOING', 'CONNECTING', 'CONNECTED'].includes(view.status)) {
      return { ok: false, reason: 'no_stream' };
    }
    const tracks = typeof localStream.getAudioTracks === 'function' ? localStream.getAudioTracks() : [];
    const nextMuted = !view.micMuted;
    for (const track of tracks) {
      track.enabled = !nextMuted;
    }
    setView({ micMuted: nextMuted });
    return { ok: true, micMuted: nextMuted };
  }

  function toggleCamera() {
    if (!localStream || view.mediaType !== 'video' || !['OUTGOING', 'CONNECTING', 'CONNECTED'].includes(view.status)) {
      return { ok: false, reason: 'no_video_stream' };
    }
    const tracks = typeof localStream.getVideoTracks === 'function' ? localStream.getVideoTracks() : [];
    const nextEnabled = !view.cameraEnabled;
    for (const track of tracks) {
      track.enabled = nextEnabled;
    }
    setView({ cameraEnabled: nextEnabled });
    return { ok: true, cameraEnabled: nextEnabled };
  }

  async function replaceTrack(kind = 'video', constraints = undefined) {
    if (destroyed || activePermissionEpoch !== null || !localStream || !['OUTGOING', 'CONNECTING', 'CONNECTED'].includes(view.status)) {
      return { ok: false, reason: 'invalid_state' };
    }
    if (kind !== 'audio' && kind !== 'video') {
      return { ok: false, reason: 'invalid_media' };
    }
    if (kind === 'video' && view.mediaType !== 'video') {
      return { ok: false, reason: 'audio_only_call' };
    }
    const support = inspectSupport();
    if (!support.supported) {
      return { ok: false, reason: 'unsupported' };
    }

    const myEpoch = callEpochSeq;
    const activeCallId = view.callId;
    const prevStream = localStream;
    activePermissionEpoch = myEpoch;
    let freshStream = null;
    try {
      const mediaConstraint = kind === 'video'
        ? { audio: false, video: constraints ?? true }
        : { audio: constraints ?? true, video: false };
      freshStream = await support.media.getUserMedia(mediaConstraint);
      if (activePermissionEpoch === myEpoch) activePermissionEpoch = null;

      if (destroyed || myEpoch !== callEpochSeq || view.callId !== activeCallId || localStream !== prevStream || !['OUTGOING', 'CONNECTING', 'CONNECTED'].includes(view.status)) {
        stopStreamTracks(freshStream, intentionallyStoppedTracks);
        return { ok: false, reason: 'superseded' };
      }

      const nextTracks = kind === 'video' ? freshStream.getVideoTracks?.() : freshStream.getAudioTracks?.();
      const newTrack = Array.isArray(nextTracks) ? nextTracks[0] : null;
      if (!newTrack) {
        stopStreamTracks(freshStream, intentionallyStoppedTracks);
        return { ok: false, reason: 'no_track' };
      }
      newTrack.enabled = kind === 'audio' ? !view.micMuted : view.cameraEnabled;

      if (activePc) {
        const sender = localSenders.get(kind) ?? activePc.getSenders?.()?.find(s => s?.track?.kind === kind);
        if (sender && typeof sender.replaceTrack === 'function') {
          await sender.replaceTrack(newTrack);
          if (destroyed || myEpoch !== callEpochSeq || view.callId !== activeCallId || localStream !== prevStream) {
            intentionallyStoppedTracks.add(newTrack);
            try { newTrack.stop?.(); } catch { /* noop */ }
            return { ok: false, reason: 'superseded' };
          }
        }
      }

      const oldMatching = kind === 'video' ? (prevStream.getVideoTracks?.() ?? []) : (prevStream.getAudioTracks?.() ?? []);
      clearLocalTrackCleanups();
      const updatedStream = buildUpdatedStream(prevStream, kind, newTrack);
      localStream = updatedStream;
      attachLocalTrackListeners(updatedStream, activeCallId, myEpoch);
      for (const oldTrack of oldMatching) {
        if (oldTrack !== newTrack) {
          intentionallyStoppedTracks.add(oldTrack);
          try { oldTrack.stop?.(); } catch { /* noop */ }
        }
      }
      setView({ localStream: updatedStream });
      return { ok: true, kind };
    } catch (error) {
      stopStreamTracks(freshStream, intentionallyStoppedTracks);
      if (destroyed || myEpoch !== callEpochSeq) return { ok: false, reason: 'superseded' };
      const mapped = classifyCallMediaError(error);
      return { ok: false, code: mapped.code, error: mapped.message };
    } finally {
      if (activePermissionEpoch === myEpoch) activePermissionEpoch = null;
    }
  }

  function dismissCall() {
    if (destroyed) return;
    if (['ENDED', 'FAILED'].includes(view.status)) {
      resetToIdle();
    }
  }

  async function retryCall() {
    if (destroyed || !['ENDED', 'FAILED'].includes(view.status)) return { ok: false, reason: 'invalid_state' };
    const mediaType = view.lastMediaType ?? 'audio';
    resetToIdle();
    return await startCall(mediaType);
  }

  async function handleServerSignal({ event, payload }) {
    if (destroyed || !event || !payload) return;
    const ctx = activeMatchContext();
    if (!ctx || payload.matchId !== ctx.matchId) return;

    if (event === 'call:incoming') {
      if (!['IDLE', 'ENDED', 'FAILED'].includes(view.status)) {
        await emitSignal?.('call:reject', { callId: payload.callId, matchId: payload.matchId, reason: 'busy' });
        return;
      }
      callEpochSeq += 1;
      activePermissionEpoch = null;
      releaseMediaResources();
      boundMatchId = payload.matchId;
      boundConnectionGen = ctx.connectionGen;
      setView({
        status: 'INCOMING',
        callId: payload.callId,
        matchId: payload.matchId,
        mediaType: payload.mediaType,
        lastMediaType: payload.mediaType,
        role: 'callee',
        micMuted: false,
        cameraEnabled: false,
        localStream: null,
        remoteStream: null,
        statusText: `Incoming ${payload.mediaType} call`,
        error: null,
        errorCode: null
      });
      armRingTimeout(payload.callId, payload.matchId, callEpochSeq);
      return;
    }

    if (!view.callId || payload.callId !== view.callId || payload.matchId !== view.matchId) {
      return;
    }

    if (event === 'call:accepted') {
      if (view.status !== 'OUTGOING' || view.role !== 'caller') return;
      const myEpoch = callEpochSeq;
      const { callId, matchId } = view;
      const connectionGen = boundConnectionGen;
      try {
        const pc = createPeerConnectionForCall({ callId, matchId, stream: localStream, connectionGen });
        setView({ status: 'CONNECTING', statusText: 'Connecting media…' });
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (destroyed || myEpoch !== callEpochSeq || activePc !== pc || view.callId !== callId || !isMatchStillUsable(matchId, connectionGen)) return;
        const ack = await emitSignal?.('call:offer', {
          callId,
          matchId,
          sdp: { type: 'offer', sdp: pc.localDescription?.sdp ?? offer.sdp }
        });
        if (!ack?.ok && myEpoch === callEpochSeq && view.callId === callId) {
          finishWithOutcome({ status: 'FAILED', errorCode: ack?.code ?? 'OFFER_FAILED', error: sanitizeCallErrorMessage(ack?.code) });
        }
      } catch {
        if (myEpoch === callEpochSeq && view.callId === callId) {
          if (isMatchStillUsable(matchId, connectionGen)) {
            emitSignal?.('call:end', { callId, matchId, reason: 'failed' });
          }
          finishWithOutcome({ status: 'FAILED', errorCode: 'WEBRTC_NEGOTIATION_FAILED', error: 'Could not create WebRTC call offer.' });
        }
      }
      return;
    }

    if (event === 'call:offer') {
      if (view.role !== 'callee' || view.status !== 'CONNECTING' || !activePc) return;
      const pc = activePc;
      const myEpoch = callEpochSeq;
      const { callId, matchId } = view;
      const connectionGen = boundConnectionGen;
      try {
        await pc.setRemoteDescription(payload.sdp);
        if (destroyed || myEpoch !== callEpochSeq || activePc !== pc || view.callId !== callId) return;
        remoteDescSet = true;
        await flushRemoteIce(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (destroyed || myEpoch !== callEpochSeq || activePc !== pc || view.callId !== callId || !isMatchStillUsable(matchId, connectionGen)) return;
        const ack = await emitSignal?.('call:answer', {
          callId,
          matchId,
          sdp: { type: 'answer', sdp: pc.localDescription?.sdp ?? answer.sdp }
        });
        if (!ack?.ok && myEpoch === callEpochSeq && view.callId === callId) {
          finishWithOutcome({ status: 'FAILED', errorCode: ack?.code ?? 'ANSWER_FAILED', error: sanitizeCallErrorMessage(ack?.code) });
        }
      } catch {
        if (myEpoch === callEpochSeq && view.callId === callId) {
          if (isMatchStillUsable(matchId, connectionGen)) {
            emitSignal?.('call:end', { callId, matchId, reason: 'failed' });
          }
          finishWithOutcome({ status: 'FAILED', errorCode: 'WEBRTC_NEGOTIATION_FAILED', error: 'Could not negotiate WebRTC answer.' });
        }
      }
      return;
    }

    if (event === 'call:answer') {
      if (view.role !== 'caller' || view.status !== 'CONNECTING' || !activePc) return;
      const pc = activePc;
      const myEpoch = callEpochSeq;
      const { callId, matchId } = view;
      const connectionGen = boundConnectionGen;
      try {
        await pc.setRemoteDescription(payload.sdp);
        if (destroyed || myEpoch !== callEpochSeq || activePc !== pc || view.callId !== callId) return;
        remoteDescSet = true;
        await flushRemoteIce(pc);
      } catch {
        if (myEpoch === callEpochSeq && view.callId === callId) {
          if (isMatchStillUsable(matchId, connectionGen)) {
            emitSignal?.('call:end', { callId, matchId, reason: 'failed' });
          }
          finishWithOutcome({ status: 'FAILED', errorCode: 'WEBRTC_NEGOTIATION_FAILED', error: 'Could not apply WebRTC answer.' });
        }
      }
      return;
    }

    if (event === 'call:ice') {
      if (!activePc || !['CONNECTING', 'CONNECTED'].includes(view.status)) return;
      if (!remoteDescSet) {
        if (pendingRemoteIce.length < MAX_REMOTE_ICE_BUFFER) {
          pendingRemoteIce.push(payload.candidate);
        }
        return;
      }
      try {
        await activePc.addIceCandidate(payload.candidate);
      } catch { /* ignore stale candidate cleanly */ }
      return;
    }

    if (event === 'call:rejected') {
      const reasonCopy = payload.reason === 'busy'
        ? 'Partner is busy on another call'
        : payload.reason === 'permission_denied'
          ? 'Partner could not access microphone or camera'
          : 'Partner declined the call';
      finishWithOutcome({ status: 'ENDED', statusText: reasonCopy });
      return;
    }

    if (event === 'call:ended') {
      const reasonCopy = payload.reason === 'cancel'
        ? 'Call cancelled'
        : payload.reason === 'timeout'
          ? 'Call timed out'
          : payload.reason === 'failed'
            ? 'Partner connection failed'
            : payload.reason === 'disconnect'
              ? 'Partner disconnected'
              : 'Partner ended the call';
      finishWithOutcome({ status: 'ENDED', statusText: reasonCopy });
    }
  }

  function handleStateUpdate(snap) {
    if (destroyed) return;
    const state = snap?.state ?? snap;
    if (!state) return;

    const currentMatchId = state.snapshot?.ownership === 'self' && state.snapshot?.state === 'MATCHED'
      ? state.snapshot?.match?.matchId ?? null
      : null;

    // Logout, session loss, non-owner tab, or match termination always wipes call state back to IDLE.
    if (
      state.auth?.status !== 'authenticated'
      || state.loggingOut
      || !currentMatchId
      || (boundMatchId !== null && boundMatchId !== currentMatchId)
    ) {
      if (
        view.status !== 'IDLE'
        || localStream
        || activePc
        || boundMatchId !== null
        || activePermissionEpoch !== null
      ) {
        resetToIdle();
      }
      return;
    }

    // Active socket disconnect or connection generation change tears down media immediately.
    const inLiveCall = ['OUTGOING', 'INCOMING', 'CONNECTING', 'CONNECTED', 'ENDING'].includes(view.status);
    if (inLiveCall && (state.transport === 'disconnected' || state.transport === 'blocked' || (boundConnectionGen !== null && state.connectionGen !== boundConnectionGen))) {
      finishWithOutcome({
        status: 'FAILED',
        errorCode: 'SIGNALING_DISCONNECTED',
        error: 'Real-time signaling disconnected during the call. Wait for reconnection to start a new call.',
        statusText: 'Signaling disconnected'
      });
    }
  }

  const unsubSignals = typeof subscribeSignals === 'function'
    ? subscribeSignals(pkt => { handleServerSignal(pkt); })
    : () => {};
  const unsubState = typeof subscribeState === 'function'
    ? subscribeState(nextSnap => { handleStateUpdate(nextSnap); })
    : () => {};

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    unsubSignals();
    unsubState();
    callEpochSeq += 1;
    activePermissionEpoch = null;
    boundMatchId = null;
    releaseMediaResources();
    listeners.clear();
    view = createInitialCallViewState(inspectSupport());
  }

  return Object.freeze({
    subscribe(listener) {
      if (destroyed || typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState() {
      return view;
    },
    getSupport: () => inspectSupport(),
    startCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleMic,
    toggleCamera,
    replaceTrack,
    dismissCall,
    retryCall,
    handleServerSignal,
    handleStateUpdate,
    destroy
  });
}
