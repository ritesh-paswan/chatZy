import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CLIENT_ACK_WAIT_MS } from './protocol.js';
import {
  attachActivityDeadlineListeners,
  createMatchmakingController
} from './controller.js';

const DEFAULT_API_URL = typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL
  ? import.meta.env.VITE_API_URL
  : 'http://localhost:4000';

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
  ackTimeoutMs = CLIENT_ACK_WAIT_MS,
  statusTimeoutMs = ackTimeoutMs,
  initialStateTimeoutMs = 3000,
  createSocket,
  fetchImpl,
  now,
  timers,
  crypto,
  socketOptions,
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
  const [snapshot, setSnapshot] = useState(() => createMatchmakingController({
    apiUrl,
    authStatus: normalizedAuthStatus,
    userId: normalizedUserId,
    autoConnect: false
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
    const detachActivity = attachActivityDeadlineListeners({
      onActivity: () => instance.recheckDeadlines()
    });

    instance.start();

    return () => {
      detachActivity();
      unsubscribe();
      instance.destroy();
      if (controllerRef.current === instance) {
        controllerRef.current = null;
      }
    };
  }, [apiUrl, autoConnect, healthTimeoutMs, ackTimeoutMs, statusTimeoutMs, initialStateTimeoutMs]);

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
  const reconnect = useCallback(() => controllerRef.current?.reconnect() ?? Promise.resolve({ connected: false, reason: 'unmounted' }), []);
  const logout = useCallback(fn => controllerRef.current?.logout(fn) ?? Promise.resolve({ ok: false, error: 'unmounted' }), []);
  const recheckDeadlines = useCallback(() => controllerRef.current?.recheckDeadlines(), []);

  return useMemo(() => ({
    ...snapshot,
    join,
    cancel,
    skip,
    leave,
    requestStatus,
    retry,
    retryCleanup,
    block,
    report,
    reconnect,
    logout,
    recheckDeadlines
  }), [snapshot, join, cancel, skip, leave, requestStatus, retry, retryCleanup, block, report, reconnect, logout, recheckDeadlines]);
}
