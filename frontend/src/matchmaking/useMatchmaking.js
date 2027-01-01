import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { assertProdClientApiUrl, resolveDevClientApiUrl } from '../prod-origin.js';
import { CLIENT_ACK_WAIT_MS } from './protocol.js';
import {
  attachActivityDeadlineListeners,
  createMatchmakingController
} from './controller.js';
import { createCallId } from './call-protocol.js';
import { createCallManager, createInitialCallViewState } from './webrtc-call.js';

const DEFAULT_API_URL = typeof __CHATZY_PROD_API_URL__ === 'string'
  ? assertProdClientApiUrl(__CHATZY_PROD_API_URL__)
  : resolveDevClientApiUrl(import.meta.env && import.meta.env.VITE_API_URL);

/**
 * React hook managing exactly one cookie-authenticated Socket.IO matchmaking client per mount.
 * Handles StrictMode double-mount cleanup, bounded /api/health probing, focus/visibility expiry,
 * and Phase 0 authentication/logout integration without rewriting login UI.
 */
export function useMatchmaking({
  apiUrl = DEFAULT_API_URL,
  authStatus,
  user,
  userId = null,
  checking = false,
  autoConnect = true,
  healthTimeoutMs = 4000,
  coldStartMaxWaitMs = undefined,
  coldStartAttemptTimeoutMs = undefined,
  coldStartInitialDelayMs = undefined,
  coldStartMaxDelayMs = undefined,
  coldStartMaxAttempts = undefined,
  ackTimeoutMs = CLIENT_ACK_WAIT_MS,
  statusTimeoutMs = ackTimeoutMs,
  initialStateTimeoutMs = 3000,
  createSocket,
  fetchImpl,
  now,
  timers,
  crypto,
  socketOptions,
  callConfig = undefined,
  onAuthInvalidated,
  logoutRequest
} = {}) {
  const normalizedAuthStatus = authStatus
    ?? (checking ? 'checking' : (user && typeof user === 'object' && typeof user.id === 'string' ? 'authenticated' : 'anonymous'));
  const normalizedUserId = normalizedAuthStatus === 'authenticated'
    ? (typeof userId === 'string' ? userId : typeof user?.id === 'string' ? user.id : null)
    : null;

  const [controller, setController] = useState(null);
  const controllerRef = useRef(null);
  const callManagerRef = useRef(null);
  const [callState, setCallState] = useState(() => createInitialCallViewState());
  const [snapshot, setSnapshot] = useState(() => createMatchmakingController({
    apiUrl,
    authStatus: normalizedAuthStatus,
    userId: normalizedUserId,
    autoConnect: false,
    ...(coldStartMaxWaitMs !== undefined ? { coldStartMaxWaitMs } : {}),
    ...(coldStartAttemptTimeoutMs !== undefined ? { coldStartAttemptTimeoutMs } : {}),
    ...(coldStartInitialDelayMs !== undefined ? { coldStartInitialDelayMs } : {}),
    ...(coldStartMaxDelayMs !== undefined ? { coldStartMaxDelayMs } : {}),
    ...(coldStartMaxAttempts !== undefined ? { coldStartMaxAttempts } : {})
  }).getSnapshot());

  const callbacksRef = useRef({ onAuthInvalidated, logoutRequest, socketOptions });
  callbacksRef.current = { onAuthInvalidated, logoutRequest, socketOptions };

  useEffect(() => {
    const instance = createMatchmakingController({
      apiUrl,
      authStatus: normalizedAuthStatus,
      userId: normalizedUserId,
      autoConnect,
      healthTimeoutMs,
      ...(coldStartMaxWaitMs !== undefined ? { coldStartMaxWaitMs } : {}),
      ...(coldStartAttemptTimeoutMs !== undefined ? { coldStartAttemptTimeoutMs } : {}),
      ...(coldStartInitialDelayMs !== undefined ? { coldStartInitialDelayMs } : {}),
      ...(coldStartMaxDelayMs !== undefined ? { coldStartMaxDelayMs } : {}),
      ...(coldStartMaxAttempts !== undefined ? { coldStartMaxAttempts } : {}),
      ackTimeoutMs,
      statusTimeoutMs,
      initialStateTimeoutMs,
      ...(createSocket !== undefined ? { createSocket } : {}),
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      ...(now !== undefined ? { now } : {}),
      ...(timers !== undefined ? { timers } : {}),
      ...(crypto !== undefined ? { crypto } : {}),
      ...(callbacksRef.current.socketOptions !== undefined ? { socketOptions: callbacksRef.current.socketOptions } : {}),
      onAuthInvalidated: detail => callbacksRef.current.onAuthInvalidated?.(detail),
      logoutRequest: callbacksRef.current.logoutRequest
        ? () => callbacksRef.current.logoutRequest()
        : null
    });

    controllerRef.current = instance;
    setController(instance);
    setSnapshot(instance.getSnapshot());

    const unsubscribe = instance.subscribe(nextSnapshot => {
      setSnapshot(nextSnapshot);
    });
    const manager = createCallManager({
      emitSignal: (ev, payload, timeoutMs) => instance.emitCallSignal(ev, payload, timeoutMs),
      subscribeSignals: listener => instance.subscribeCallSignals(listener),
      subscribeState: listener => instance.subscribe(listener),
      getState: () => instance.getSnapshot(),
      ...(timers !== undefined ? { timers } : {}),
      ...(crypto !== undefined ? { createId: () => createCallId(crypto) } : {}),
      ...(callConfig ?? {})
    });
    callManagerRef.current = manager;
    setCallState(manager.getState());
    const unsubCall = manager.subscribe(nextCall => {
      setCallState(nextCall);
    });
    const detachActivity = attachActivityDeadlineListeners({
      onActivity: () => instance.recheckDeadlines()
    });

    instance.start();

    return () => {
      detachActivity();
      unsubCall();
      manager.destroy();
      if (callManagerRef.current === manager) {
        callManagerRef.current = null;
      }
      unsubscribe();
      instance.destroy();
      if (controllerRef.current === instance) {
        controllerRef.current = null;
      }
    };
  }, [
    apiUrl,
    autoConnect,
    healthTimeoutMs,
    coldStartMaxWaitMs,
    coldStartAttemptTimeoutMs,
    coldStartInitialDelayMs,
    coldStartMaxDelayMs,
    coldStartMaxAttempts,
    ackTimeoutMs,
    statusTimeoutMs,
    initialStateTimeoutMs
  ]);

  useEffect(() => {
    controllerRef.current?.setAuth({
      authStatus: normalizedAuthStatus,
      userId: normalizedUserId
    });
  }, [controller, normalizedAuthStatus, normalizedUserId]);

  const join = useCallback(() => controllerRef.current?.join() ?? { accepted: false, reason: 'unmounted' }, []);
  const cancel = useCallback(() => controllerRef.current?.cancel() ?? { accepted: false, reason: 'unmounted' }, []);
  const skip = useCallback(() => controllerRef.current?.skip() ?? { accepted: false, reason: 'unmounted' }, []);
  const leave = useCallback(() => controllerRef.current?.leave() ?? { accepted: false, reason: 'unmounted' }, []);
  const requestStatus = useCallback(() => controllerRef.current?.requestStatus() ?? { accepted: false, reason: 'unmounted' }, []);
  const retry = useCallback(() => controllerRef.current?.retryPending() ?? { accepted: false, reason: 'unmounted' }, []);
  const retryCleanup = useCallback(() => controllerRef.current?.retryCleanup() ?? { accepted: false, reason: 'unmounted' }, []);
  const block = useCallback(() => controllerRef.current?.block() ?? { accepted: false, reason: 'unmounted' }, []);
  const report = useCallback(category => controllerRef.current?.report(category) ?? { accepted: false, reason: 'unmounted' }, []);
  const sendMessage = useCallback(text => controllerRef.current?.sendMessage(text) ?? { accepted: false, reason: 'unmounted' }, []);
  const retryChatMessage = useCallback(() => controllerRef.current?.retryChatMessage() ?? { accepted: false, reason: 'unmounted' }, []);
  const dismissChatError = useCallback(() => controllerRef.current?.dismissChatError() ?? { cleared: false }, []);
  const reconnect = useCallback(() => controllerRef.current?.reconnect() ?? Promise.resolve({ connected: false, reason: 'unmounted' }), []);
  const logout = useCallback(fn => controllerRef.current?.logout(fn) ?? Promise.resolve({ ok: false, error: 'unmounted' }), []);
  const recheckDeadlines = useCallback(() => controllerRef.current?.recheckDeadlines(), []);
  const startCall = useCallback(mediaType => callManagerRef.current?.startCall(mediaType) ?? Promise.resolve({ ok: false, reason: 'unmounted' }), []);
  const acceptCall = useCallback(() => callManagerRef.current?.acceptCall() ?? Promise.resolve({ ok: false, reason: 'unmounted' }), []);
  const rejectCall = useCallback(reason => callManagerRef.current?.rejectCall(reason) ?? Promise.resolve({ ok: false, reason: 'unmounted' }), []);
  const endCall = useCallback(reason => callManagerRef.current?.endCall(reason) ?? Promise.resolve({ ok: false, reason: 'unmounted' }), []);
  const toggleMic = useCallback(() => callManagerRef.current?.toggleMic() ?? { ok: false, reason: 'unmounted' }, []);
  const toggleCamera = useCallback(() => callManagerRef.current?.toggleCamera() ?? { ok: false, reason: 'unmounted' }, []);
  const replaceTrack = useCallback((kind, constraints) => callManagerRef.current?.replaceTrack(kind, constraints) ?? Promise.resolve({ ok: false, reason: 'unmounted' }), []);
  const dismissCall = useCallback(() => callManagerRef.current?.dismissCall(), []);
  const retryCall = useCallback(() => callManagerRef.current?.retryCall() ?? Promise.resolve({ ok: false, reason: 'unmounted' }), []);

  const call = useMemo(() => ({
    ...callState,
    startCall,
    acceptCall,
    rejectCall,
    endCall,
    toggleMic,
    toggleCamera,
    replaceTrack,
    dismissCall,
    retryCall
  }), [callState, startCall, acceptCall, rejectCall, endCall, toggleMic, toggleCamera, replaceTrack, dismissCall, retryCall]);

  return useMemo(() => ({
    ...snapshot,
    call,
    join,
    cancel,
    skip,
    leave,
    requestStatus,
    retry,
    retryCleanup,
    block,
    report,
    sendMessage,
    retryChatMessage,
    dismissChatError,
    reconnect,
    logout,
    recheckDeadlines
  }), [snapshot, call, join, cancel, skip, leave, requestStatus, retry, retryCleanup, block, report, sendMessage, retryChatMessage, dismissChatError, reconnect, logout, recheckDeadlines]);
}
