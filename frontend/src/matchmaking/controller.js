import { io } from 'socket.io-client';
import {
  CLIENT_ACK_WAIT_MS,
  CLIENT_EVENTS,
  SERVER_EVENTS,
  classifyAckCode,
  classifyHealthResponse
} from './protocol.js';
import {
  canRetryPendingMutation,
  canSubmitCommand,
  createInitialMatchmakingState,
  reduceMatchmakingState,
  selectRecentSafetyContext,
  selectRequiresStatusSync,
  selectSafetyWindowRemainingMs,
  selectSearchRemainingMs,
  selectShouldRequestStatusOnTimeout,
  selectViewMode
} from './state.js';

const DEFAULT_API_URL = 'http://localhost:4000';
const DEFAULT_HEALTH_TIMEOUT_MS = 4000;
const DEFAULT_INITIAL_STATE_TIMEOUT_MS = 3000;
const INITIAL_HEALTH = Object.freeze({
  status: 'idle',
  availability: null,
  checkedAt: null
});

function defaultTimers() {
  return {
    setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
    clearTimeout: id => globalThis.clearTimeout(id)
  };
}

function defaultFetch(...args) {
  return globalThis.fetch(...args);
}

function normalizeApiUrl(apiUrl) {
  const raw = typeof apiUrl === 'string' && apiUrl.trim() ? apiUrl.trim() : DEFAULT_API_URL;
  return raw.replace(/\/+$/, '');
}

function isOriginErrorMessage(message) {
  return typeof message === 'string' && /forbidden origin|origin/i.test(message);
}

function isAuthErrorMessage(message) {
  return typeof message === 'string' && /authentication required|unauthorized|session/i.test(message);
}

function normalizeAuthInput({ authStatus, user, userId, checking } = {}) {
  if (authStatus === 'checking' || authStatus === 'authenticated' || authStatus === 'anonymous') {
    const resolvedId = authStatus === 'authenticated'
      ? (typeof userId === 'string' ? userId : typeof user?.id === 'string' ? user.id : null)
      : null;
    return { status: authStatus, userId: resolvedId };
  }
  if (checking) return { status: 'checking', userId: null };
  if (user && typeof user === 'object' && typeof user.id === 'string') {
    return { status: 'authenticated', userId: user.id };
  }
  return { status: 'anonymous', userId: null };
}

/**
 * Attach bounded focus and visibility listeners to recalculate 24-hour safety expiry
 * and search/cooldown deadlines immediately when a browser tab resumes.
 */
export function attachActivityDeadlineListeners({
  onActivity,
  targetWindow = typeof window !== 'undefined' ? window : null,
  targetDocument = typeof document !== 'undefined' ? document : null
} = {}) {
  if (typeof onActivity !== 'function') return () => {};

  const handleFocus = () => onActivity();
  const handleVisibility = () => {
    if (!targetDocument || targetDocument.visibilityState !== 'hidden') {
      onActivity();
    }
  };

  targetWindow?.addEventListener?.('focus', handleFocus);
  targetDocument?.addEventListener?.('visibilitychange', handleVisibility);

  return () => {
    targetWindow?.removeEventListener?.('focus', handleFocus);
    targetDocument?.removeEventListener?.('visibilitychange', handleVisibility);
  };
}

/**
 * Side-effecting controller bridging GET /api/health, cookie-authenticated Socket.IO
 * lifecycle, Unit 6.1 reducer transitions, timeouts, retries, and Phase 0 auth/logout.
 * Guarantees at most one active socket and zero leaked listeners, timers, or replay buffers.
 */
export function createMatchmakingController({
  apiUrl = DEFAULT_API_URL,
  authStatus,
  user,
  userId = null,
  checking = false,
  autoConnect = true,
  healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
  ackTimeoutMs = CLIENT_ACK_WAIT_MS,
  statusTimeoutMs = ackTimeoutMs,
  initialStateTimeoutMs = DEFAULT_INITIAL_STATE_TIMEOUT_MS,
  createSocket = (url, options) => io(url, options),
  fetchImpl = defaultFetch,
  now = () => Date.now(),
  timers = defaultTimers(),
  crypto = globalThis.crypto,
  socketOptions = {},
  onAuthInvalidated = null,
  logoutRequest = null
} = {}) {
  const baseUrl = normalizeApiUrl(apiUrl);
  const initialAuth = normalizeAuthInput({ authStatus, user, userId, checking });

  let state = createInitialMatchmakingState({
    authStatus: initialAuth.status,
    userId: initialAuth.userId
  });
  let health = INITIAL_HEALTH;
  let started = false;
  let destroyed = false;

  let activeSocket = null;
  let boundSocketGen = -1;
  let socketCleanupFns = [];

  const ackTimers = new Map();
  let statusTimer = null;
  let statusTimerGeneration = 0;
  let initialStateTimer = null;
  let expiryTimer = null;
  let healthSeq = 0;
  let activeHealthAbort = null;
  let healthTimeoutCancel = null;
  let activeHealthPromise = null;
  let activeConnectPromise = null;
  let connectSeq = 0;
  let authInvalidationNotifiedFor = null;

  let currentOnAuthInvalidated = onAuthInvalidated;
  let currentLogoutRequest = logoutRequest;
  let currentSocketOptions = socketOptions;

  const listeners = new Set();

  function safeNow() {
    const value = now();
    return Number.isFinite(value) ? value : 0;
  }

  function buildViewSnapshot(currentTime = safeNow()) {
    const t = Number.isFinite(currentTime) ? currentTime : 0;
    return Object.freeze({
      state,
      health,
      viewMode: selectViewMode(state, t),
      recentSafety: selectRecentSafetyContext(state, t),
      safetyWindowRemainingMs: selectSafetyWindowRemainingMs(state, t),
      searchRemainingMs: selectSearchRemainingMs(state, t),
      canRetry: canRetryPendingMutation(state, t),
      canRetryCleanup: canRetryPendingMutation(state, t, 'cleanupIntent'),
      requiresStatusSync: selectRequiresStatusSync(state),
      connected: Boolean(activeSocket?.connected),
      socketCount: activeSocket ? 1 : 0,
      capabilities: Object.freeze({
        join: canSubmitCommand(state, 'match:join', t),
        cancel: canSubmitCommand(state, 'match:cancel', t),
        skip: canSubmitCommand(state, 'match:skip', t),
        leave: canSubmitCommand(state, 'match:leave', t),
        status: canSubmitCommand(state, 'match:status', t) && state.statusCheck === null && Boolean(activeSocket?.connected),
        block: canSubmitCommand(state, 'safety:block', t),
        report: canSubmitCommand(state, 'safety:report', t)
      })
    });
  }

  function notifySubscribers() {
    if (listeners.size === 0) return;
    const view = buildViewSnapshot();
    for (const listener of [...listeners]) {
      listener(view);
    }
  }

  function clearAckTimer(requestId = null) {
    for (const [key, entry] of ackTimers) {
      if (requestId !== null && requestId !== key) continue;
      timers.clearTimeout(entry.timer);
      ackTimers.delete(key);
    }
  }

  function syncAckTimers() {
    const pending = [state.pendingIntent, state.cleanupIntent].filter(p => p?.phase === 'sending');
    for (const [key, entry] of ackTimers) {
      if (!pending.some(p => p.requestId === key && p.attempt === entry.attempt && p.connectionGen === entry.connectionGen)) clearAckTimer(key);
    }
    for (const p of pending) armAckTimer(p);
  }

  function clearStatusTimer() {
    statusTimerGeneration += 1;
    if (statusTimer !== null) {
      timers.clearTimeout(statusTimer);
      statusTimer = null;
    }
  }

  function clearInitialStateTimer() {
    if (initialStateTimer !== null) {
      timers.clearTimeout(initialStateTimer);
      initialStateTimer = null;
    }
  }

  function clearExpiryTimer() {
    if (expiryTimer !== null) {
      timers.clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  }

  function invalidatePendingHealth() {
    healthSeq += 1;
    if (activeHealthAbort) {
      try { activeHealthAbort.abort(); } catch { /* noop */ }
      activeHealthAbort = null;
    }
    if (healthTimeoutCancel) {
      const cancel = healthTimeoutCancel;
      healthTimeoutCancel = null;
      cancel();
    }
  }

  function syncExpiryTimer() {
    clearExpiryTimer();
    if (destroyed) return;
    const currentTime = safeNow();
    const candidates = [];
    if (state.recentMatch?.status === 'ended' && Number.isFinite(state.recentMatch.reportWindowEndsAt)) {
      candidates.push(state.recentMatch.reportWindowEndsAt);
    }
    for (const until of [state.cooldowns.skipUntil, state.cooldowns.rateLimitedUntil, state.cooldowns.busyUntil]) {
      if (Number.isFinite(until)) candidates.push(until);
    }
    if (candidates.length === 0) return;

    const earliest = Math.min(...candidates);
    const delayMs = Math.max(0, Math.min(earliest - currentTime, 2_147_483_647));
    expiryTimer = timers.setTimeout(() => {
      expiryTimer = null;
      if (!destroyed) tick();
    }, delayMs);
  }

  function dispatch(action, { beforeNotify = null } = {}) {
    const prevState = state;
    const nextState = reduceMatchmakingState(state, action);
    if (nextState === prevState) return false;
    state = nextState;
    syncExpiryTimer();
    syncAckTimers();
    beforeNotify?.(state, prevState);
    notifySubscribers();
    return true;
  }

  function clearSendBuffer(socket) {
    if (socket && Array.isArray(socket.sendBuffer)) {
      socket.sendBuffer.length = 0;
    }
  }

  function clearAckCallbacks(socket) {
    if (socket && socket.acks && typeof socket.acks === 'object') {
      for (const key of Object.keys(socket.acks)) {
        delete socket.acks[key];
      }
    }
  }

  function teardownSocket({ reason, preserveState = false } = {}) {
    const socket = activeSocket;
    activeSocket = null;
    boundSocketGen = -1;
    clearAckTimer();
    clearStatusTimer();
    clearInitialStateTimer();

    if (socket) {
      for (const off of socketCleanupFns) {
        try { off(); } catch { /* noop */ }
      }
      socketCleanupFns = [];
      clearSendBuffer(socket);
      clearAckCallbacks(socket);
      try { socket.io?.reconnection?.(false); } catch { /* noop */ }
      try { socket.disconnect?.(); } catch { /* noop */ }
    }

    if (!preserveState) {
      return dispatch({
        type: 'SOCKET_DISCONNECTED',
        now: safeNow(),
        ...(reason ? { reason } : {})
      });
    }
    return false;
  }

  function notifyAuthInvalidatedOnce(detail) {
    if (typeof currentOnAuthInvalidated !== 'function') return;
    const tokenKey = `${state.connectionGen}:${detail.code ?? detail.reason ?? 'auth'}`;
    if (authInvalidationNotifiedFor === tokenKey) return;
    authInvalidationNotifiedFor = tokenKey;
    currentOnAuthInvalidated(detail);
  }

  function canMaintainSocket() {
    return started
      && !destroyed
      && state.auth.status === 'authenticated'
      && !state.loggingOut
      && health.status === 'enabled'
      && state.transport !== 'disabled'
      && state.transport !== 'blocked';
  }

  function armInitialStateFallback(socket, gen) {
    clearInitialStateTimer();
    if (destroyed || socket !== activeSocket || initialStateTimeoutMs <= 0) return;
    initialStateTimer = timers.setTimeout(() => {
      initialStateTimer = null;
      if (destroyed || socket !== activeSocket || !socket.connected || gen !== state.connectionGen) return;
      if (state.transport === 'authenticated' && state.snapshot === null && state.statusCheck === null && !state.loggingOut) {
        requestStatus();
      }
    }, initialStateTimeoutMs);
  }

  function armStatusTimer(statusCheck) {
    clearStatusTimer();
    if (!statusCheck || destroyed || statusTimeoutMs < 0) return;
    const timerToken = ++statusTimerGeneration;
    const { requestId, connectionGen } = statusCheck;

    statusTimer = timers.setTimeout(() => {
      statusTimer = null;
      if (destroyed || timerToken !== statusTimerGeneration) return;
      if (!activeSocket?.connected || connectionGen !== state.connectionGen || state.loggingOut) return;

      dispatch({
        type: 'STATUS_SYNC_TIMEOUT',
        requestId,
        connectionGen,
        timeoutMs: statusTimeoutMs,
        now: safeNow()
      });
    }, statusTimeoutMs);
  }

  function armAckTimer(pending) {
    if (!pending || destroyed || ackTimeoutMs < 0) return;
    if (state.loggingOut || !activeSocket?.connected || pending.connectionGen !== state.connectionGen) return;
    const { requestId, connectionGen, attempt } = pending;
    const old = ackTimers.get(requestId);
    if (old?.attempt === attempt && old.connectionGen === connectionGen) return;
    clearAckTimer(requestId);
    const entry = { connectionGen, attempt, timer: null };
    ackTimers.set(requestId, entry);
    entry.timer = timers.setTimeout(() => {
      if (destroyed || ackTimers.get(requestId) !== entry) return;
      ackTimers.delete(requestId);
      if (!activeSocket?.connected || connectionGen !== state.connectionGen || state.loggingOut) return;

      const currentTime = safeNow();
      dispatch({
        type: 'CMD_ACK_TIMEOUT_10S',
        requestId,
        connectionGen,
        attempt,
        now: currentTime
      });

      if (selectShouldRequestStatusOnTimeout(state, currentTime)) {
        requestStatus();
      }
    }, Math.max(0, pending.lastSentAt + ackTimeoutMs - safeNow()));
  }

  function emitWithAckGuard(socket, event, payload, reqId, gen) {
    if (destroyed || !socket || socket !== activeSocket || !socket.connected || gen !== state.connectionGen || state.loggingOut) {
      return false;
    }
    clearSendBuffer(socket);
    let settled = false;
    socket.emit(event, payload, rawAck => {
      if (settled) return;
      settled = true;
      if (destroyed || socket !== activeSocket || gen !== state.connectionGen) return;
      handleAck({ reqId, gen, event, rawAck });
    });
    return true;
  }

  function handleAck({ reqId, gen, event, rawAck }) {
    const meta = classifyAckCode(rawAck?.code);
    // Ordinary outcomes must also match this exact emitted callback. Preserve
    // the existing fail-closed treatment of a current-connection auth rejection.
    if (rawAck?.requestId !== reqId && !meta?.fatalAuth && !meta?.originDenied) return;
    const prevStatusId = state.statusCheck?.requestId ?? null;
    const wasAuthenticated = state.auth.status === 'authenticated';

    dispatch(
      {
        type: 'ACK_RECEIVED',
        event,
        ack: rawAck,
        connectionGen: gen,
        now: safeNow()
      },
      {
        beforeNotify: nextState => {
          if (nextState.transport === 'blocked' || (wasAuthenticated && nextState.auth.status === 'anonymous')) {
            teardownSocket({ preserveState: true });
          }
        }
      }
    );

    if (prevStatusId && state.statusCheck === null) {
      clearStatusTimer();
    }

    if (state.transport === 'blocked' || (wasAuthenticated && state.auth.status === 'anonymous')) {
      const ackCode = typeof rawAck?.code === 'string' ? rawAck.code : 'UNAUTHORIZED_SESSION';
      const meta = classifyAckCode(ackCode);
      if (meta?.fatalAuth || meta?.originDenied) {
        notifyAuthInvalidatedOnce({
          code: ackCode,
          message: state.notice?.message ?? meta.message
        });
      }
      return;
    }

    if (state.transport === 'ready' && state.snapshot !== null) {
      clearInitialStateTimer();
    } else if (event !== 'match:status' && selectRequiresStatusSync(state) && !destroyed && activeSocket?.connected && !state.loggingOut) {
      requestStatus();
    }
  }

  function openSocket() {
    if (!canMaintainSocket()) return false;
    teardownSocket({ preserveState: true });
    invalidatePendingHealth();

    dispatch({ type: 'SOCKET_CONNECTING', now: safeNow() });
    boundSocketGen = state.connectionGen;

    const safeOptions = currentSocketOptions && typeof currentSocketOptions === 'object'
      ? { ...currentSocketOptions }
      : {};
    delete safeOptions.multiplex;
    delete safeOptions.ackTimeout;

    const savedExtraHeaders = safeOptions.extraHeaders && typeof safeOptions.extraHeaders === 'object'
      ? { ...safeOptions.extraHeaders }
      : null;
    const socket = createSocket(baseUrl, {
      reconnection: true,
      transports: ['polling', 'websocket'],
      ...safeOptions,
      ...(savedExtraHeaders ? { extraHeaders: { ...savedExtraHeaders } } : {}),
      // Enforce security and single-socket invariants so caller options cannot disable them.
      withCredentials: true,
      autoConnect: false,
      forceNew: true,
      retries: 0
    });

    activeSocket = socket;
    const addListener = (target, event, handler) => {
      if (typeof target?.on !== 'function') return;
      target.on(event, handler);
      socketCleanupFns.push(() => {
        if (typeof target.off === 'function') target.off(event, handler);
        else if (typeof target.removeListener === 'function') target.removeListener(event, handler);
      });
    };

    const rebindForReconnect = () => {
      if (destroyed || socket !== activeSocket) return false;
      if (!canMaintainSocket()) {
        teardownSocket();
        return false;
      }
      if (savedExtraHeaders && socket.io?.opts) {
        socket.io.opts.extraHeaders = { ...savedExtraHeaders };
      }
      clearAckTimer();
      clearStatusTimer();
      clearInitialStateTimer();
      clearSendBuffer(socket);
      clearAckCallbacks(socket);
      if (state.transport !== 'connecting') {
        dispatch({ type: 'SOCKET_CONNECTING', now: safeNow() });
      }
      boundSocketGen = state.connectionGen;
      return true;
    };

    addListener(socket.io, 'reconnect_attempt', () => {
      rebindForReconnect();
    });

    addListener(socket, 'connect', () => {
      if (destroyed || socket !== activeSocket) return;
      if (state.transport === 'disconnected' || boundSocketGen !== state.connectionGen) {
        if (!rebindForReconnect()) return;
      }
      if (state.snapshot === null && state.transport !== 'ready') {
        armInitialStateFallback(socket, boundSocketGen);
      }
      notifySubscribers();
    });

    addListener(socket, 'disconnect', reason => {
      if (destroyed || socket !== activeSocket) return;
      const deadGen = boundSocketGen;
      clearAckTimer();
      clearStatusTimer();
      clearInitialStateTimer();
      clearSendBuffer(socket);
      clearAckCallbacks(socket);

      const safeReason = typeof reason === 'string' && reason !== 'io client disconnect'
        ? 'Connection lost.'
        : undefined;
      dispatch(
        {
          type: 'SOCKET_DISCONNECTED',
          connectionGen: deadGen,
          now: safeNow(),
          ...(safeReason ? { reason: safeReason } : {})
        },
        {
          beforeNotify: () => {
            if (reason === 'io server disconnect') {
              teardownSocket({ preserveState: true });
            }
          }
        }
      );
      // Socket.IO does not reconnect after an explicit server disconnect. The
      // HTTP auth bridge must revalidate the cookie; a disconnect alone neither
      // proves revocation nor permits restoration of the cleared private state.
      if (reason === 'io server disconnect' && state.auth.status === 'authenticated' && !state.loggingOut) {
        notifyAuthInvalidatedOnce({
          code: null,
          reason: 'server_disconnect',
          requiresRevalidation: true,
          message: 'The real-time connection ended. Revalidating your session.'
        });
      }
    });

    addListener(socket, 'connect_error', err => {
      if (destroyed || socket !== activeSocket) return;
      const errGen = boundSocketGen;
      const message = typeof err?.message === 'string' ? err.message : '';
      clearAckTimer();
      clearStatusTimer();
      clearInitialStateTimer();
      clearSendBuffer(socket);
      clearAckCallbacks(socket);

      const fatalConnectErr = isOriginErrorMessage(message) || isAuthErrorMessage(message);
      dispatch(
        {
          type: 'SOCKET_CONNECT_ERROR',
          connectionGen: errGen,
          message,
          now: safeNow()
        },
        {
          beforeNotify: () => {
            if (fatalConnectErr) {
              teardownSocket({ preserveState: true });
            }
          }
        }
      );

      if (isOriginErrorMessage(message)) {
        notifyAuthInvalidatedOnce({ code: 'ORIGIN_NOT_ALLOWED', message: 'Connection unavailable.' });
      } else if (isAuthErrorMessage(message)) {
        notifyAuthInvalidatedOnce({ code: 'UNAUTHORIZED_SESSION', message: 'Sign in again.' });
      }
    });

    for (const serverEvent of SERVER_EVENTS) {
      addListener(socket, serverEvent, payload => {
        if (destroyed || socket !== activeSocket) return;
        if (state.loggingOut) return;
        const eventGen = boundSocketGen;
        if (eventGen !== state.connectionGen) return;

        const prevStatusId = state.statusCheck?.requestId ?? null;
        const expectedUserId = state.auth.userId;

        dispatch(
          {
            type: 'SERVER_EVENT',
            event: serverEvent,
            payload,
            connectionGen: eventGen,
            now: safeNow()
          },
          {
            beforeNotify: nextState => {
              if (serverEvent === 'authenticated' && nextState.transport === 'blocked') {
                teardownSocket({ preserveState: true });
              }
            }
          }
        );

        if (serverEvent === 'authenticated' && state.transport === 'blocked') {
          notifyAuthInvalidatedOnce({
            code: null,
            reason: 'identity_mismatch',
            requiresRevalidation: true,
            expectedUserId,
            receivedUserId: typeof payload?.userId === 'string' ? payload.userId : null,
            message: state.notice?.message ?? 'Signed-in session changed. Revalidate your session.'
          });
          return;
        }

        if (prevStatusId && state.statusCheck === null) {
          clearStatusTimer();
        }

        if (state.transport === 'ready' && state.snapshot !== null) {
          clearInitialStateTimer();
        } else if (serverEvent === 'authenticated' && state.snapshot === null && !initialStateTimer) {
          armInitialStateFallback(socket, boundSocketGen);
        }

      });
    }

    socket.connect();
    notifySubscribers();
    return true;
  }

  /** Perform a bounded GET /api/health classification across fetch and body parsing without letting stale/hanging calls leak. */
  async function checkHealth() {
    if (destroyed) return Object.freeze({ reachable: false, enabled: null, availability: null, stale: true });
    invalidatePendingHealth();
    const mySeq = healthSeq;
    const startedAuthGen = state.connectionGen;
    const controllerAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
    activeHealthAbort = controllerAbort;

    health = Object.freeze({ status: 'checking', availability: health.availability, checkedAt: safeNow() });
    notifySubscribers();

    let timedOut = false;
    let timeoutId = null;
    let myCancel = null;
    const timeoutPromise = new Promise((_, reject) => {
      myCancel = () => {
        if (timeoutId !== null) {
          timers.clearTimeout(timeoutId);
          timeoutId = null;
        }
        reject(Object.assign(new Error('Health check superseded.'), { code: 'HEALTH_SUPERSEDED' }));
      };
      healthTimeoutCancel = myCancel;
      timeoutId = timers.setTimeout(() => {
        timeoutId = null;
        if (healthTimeoutCancel === myCancel) {
          healthTimeoutCancel = null;
        }
        timedOut = true;
        try { controllerAbort?.abort(); } catch { /* noop */ }
        reject(Object.assign(new Error('Health check timed out.'), { code: 'HEALTH_TIMEOUT' }));
      }, Math.max(0, healthTimeoutMs));
    });
    timeoutPromise.catch(() => {});

    const fetchAndParsePromise = (async () => {
      const response = await fetchImpl(`${baseUrl}/api/health`, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
        ...(controllerAbort ? { signal: controllerAbort.signal } : {})
      });
      if (destroyed || mySeq !== healthSeq || timedOut) {
        return { stale: true, classified: null, body: null };
      }
      if (!response?.ok) {
        return { stale: false, classified: Object.freeze({ reachable: false, enabled: null, availability: null }), body: null };
      }
      const body = typeof response.json === 'function' ? await response.json() : null;
      if (destroyed || mySeq !== healthSeq || timedOut) {
        return { stale: true, classified: null, body: null };
      }
      return { stale: false, classified: classifyHealthResponse(body), body };
    })();
    fetchAndParsePromise.catch(() => {});

    const run = (async () => {
      try {
        const result = await Promise.race([fetchAndParsePromise, timeoutPromise]);
        if (destroyed || mySeq !== healthSeq || timedOut || result.stale || state.connectionGen !== startedAuthGen) {
          return Object.freeze({ reachable: false, enabled: null, availability: null, stale: true });
        }
        const { classified, body } = result;
        if (!classified.reachable) {
          health = Object.freeze({ status: 'unreachable', availability: null, checkedAt: safeNow() });
          const notified = teardownSocket({ reason: 'Matchmaking service is temporarily unreachable.' });
          if (!notified) notifySubscribers();
          return classified;
        }
        if (classified.enabled === false) {
          health = Object.freeze({ status: 'disabled', availability: null, checkedAt: safeNow() });
          teardownSocket({ preserveState: true });
          const changed = dispatch({ type: 'HEALTH_CLASSIFIED', health: body, now: safeNow() });
          if (!changed) notifySubscribers();
          return classified;
        }
        health = Object.freeze({ status: 'enabled', availability: classified.availability, checkedAt: safeNow() });
        notifySubscribers();
        return classified;
      } catch {
        if (destroyed || mySeq !== healthSeq || state.connectionGen !== startedAuthGen) {
          return Object.freeze({ reachable: false, enabled: null, availability: null, stale: true });
        }
        health = Object.freeze({ status: 'unreachable', availability: null, checkedAt: safeNow() });
        const notified = teardownSocket({ reason: 'Matchmaking service is temporarily unreachable.' });
        if (!notified) notifySubscribers();
        return Object.freeze({ reachable: false, enabled: null, availability: null });
      } finally {
        if (timeoutId !== null) {
          timers.clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (healthTimeoutCancel === myCancel) {
          healthTimeoutCancel = null;
        }
        if (activeHealthAbort === controllerAbort) {
          activeHealthAbort = null;
        }
        if (activeHealthPromise === run) {
          activeHealthPromise = null;
        }
      }
    })();

    activeHealthPromise = run;
    return run;
  }

  async function ensureConnected({ forceHealth = false, forceReconnect = false } = {}) {
    if (destroyed || !started) return { connected: false, reason: 'inactive' };
    if (state.auth.status !== 'authenticated' || state.loggingOut) {
      teardownSocket({ preserveState: state.auth.status !== 'authenticated' });
      return { connected: false, reason: 'unauthenticated' };
    }
    if (state.transport === 'blocked') {
      return { connected: false, reason: 'blocked' };
    }
    if (forceReconnect) {
      teardownSocket({ reason: 'Reconnecting to matchmaking…' });
    } else if (!forceHealth && activeConnectPromise) {
      return activeConnectPromise;
    }

    const myConnectSeq = ++connectSeq;
    const run = (async () => {
      if (forceHealth || health.status === 'idle' || health.status === 'unreachable') {
        const result = await checkHealth();
        if (destroyed || myConnectSeq !== connectSeq || result.stale) {
          return { connected: false, reason: 'superseded' };
        }
        if (!result.reachable || result.enabled === false) {
          return { connected: false, reason: result.reachable ? 'disabled' : 'unreachable' };
        }
      } else if (health.status === 'checking' && activeHealthPromise) {
        const result = await activeHealthPromise;
        if (destroyed || myConnectSeq !== connectSeq || result.stale) {
          return { connected: false, reason: 'superseded' };
        }
      }
      if (health.status !== 'enabled') {
        return { connected: false, reason: health.status };
      }
      if (activeSocket && (state.transport === 'ready' || state.transport === 'authenticated' || state.transport === 'connecting')) {
        return { connected: Boolean(activeSocket.connected), reason: 'already_managed' };
      }
      const opened = openSocket();
      return { connected: opened, reason: opened ? 'connecting' : 'blocked' };
    })();

    activeConnectPromise = run;
    try {
      return await run;
    } finally {
      if (activeConnectPromise === run) {
        activeConnectPromise = null;
      }
    }
  }

  function tick(timestamp = safeNow()) {
    if (destroyed) return state;
    dispatch({ type: 'TICK_NOW', now: Number.isFinite(timestamp) ? timestamp : safeNow() });
    return state;
  }

  function requestStatus() {
    if (destroyed || !activeSocket || !activeSocket.connected || state.loggingOut) {
      return { accepted: false, reason: 'disconnected' };
    }
    const currentTime = safeNow();
    tick(currentTime);
    if (!canSubmitCommand(state, 'match:status', currentTime) || state.statusCheck !== null) {
      return { accepted: false, reason: 'not_allowed' };
    }
    const gen = state.connectionGen;
    const prevCheck = state.statusCheck;
    dispatch({
      type: 'STATUS_SYNC_START',
      connectionGen: gen,
      now: currentTime,
      crypto
    });
    if (!state.statusCheck || state.statusCheck === prevCheck) {
      return { accepted: false, reason: 'rejected' };
    }
    const { requestId, payload, connectionGen } = state.statusCheck;
    const emitted = emitWithAckGuard(activeSocket, 'match:status', payload, requestId, connectionGen);
    if (!emitted) {
      clearStatusTimer();
      return { accepted: false, reason: 'disconnected' };
    }
    armStatusTimer(state.statusCheck);
    return { accepted: true, requestId };
  }

  function submitCommand(event, params = {}) {
    if (destroyed) return { accepted: false, reason: 'destroyed' };
    if (!CLIENT_EVENTS.includes(event)) return { accepted: false, reason: 'invalid_event' };
    if (event === 'match:status') return requestStatus();

    const currentTime = safeNow();
    tick(currentTime);
    if (!activeSocket || !activeSocket.connected || state.loggingOut) {
      return { accepted: false, reason: 'disconnected' };
    }
    if (!canSubmitCommand(state, event, currentTime)) {
      return { accepted: false, reason: 'not_allowed' };
    }

    const gen = state.connectionGen;
    const prevPending = state.pendingIntent;
    const prevCleanup = state.cleanupIntent;
    try {
      dispatch({
        type: 'CMD_START',
        event,
        params,
        connectionGen: gen,
        now: currentTime,
        crypto
      });
    } catch (error) {
      return { accepted: false, reason: 'invalid_payload', error: error.message };
    }

    const pending = [state.pendingIntent, state.cleanupIntent].find(p => p && p.event === event && p !== prevPending && p !== prevCleanup);
    if (!pending) {
      return { accepted: false, reason: 'rejected' };
    }
    const emitted = emitWithAckGuard(activeSocket, pending.event, pending.payload, pending.requestId, pending.connectionGen);
    if (!emitted) {
      clearAckTimer(pending.requestId);
      return { accepted: false, reason: 'disconnected' };
    }
    return { accepted: true, requestId: pending.requestId };
  }

  function retryPending(slot = 'pendingIntent') {
    if (destroyed) return { accepted: false, reason: 'destroyed' };
    const currentTime = safeNow();
    tick(currentTime);
    if (!activeSocket || !activeSocket.connected || state.loggingOut) {
      return { accepted: false, reason: 'disconnected' };
    }
    if (!canRetryPendingMutation(state, currentTime, slot)) {
      return { accepted: false, reason: 'not_retryable' };
    }
    const gen = state.connectionGen;
    const prevAttempt = state[slot]?.attempt ?? -1;
    dispatch({
      type: 'CMD_RETRY',
      slot,
      connectionGen: gen,
      now: currentTime
    });
    if (!state[slot] || state[slot].attempt === prevAttempt) {
      return { accepted: false, reason: 'rejected' };
    }
    const pending = state[slot];
    const emitted = emitWithAckGuard(activeSocket, pending.event, pending.payload, pending.requestId, pending.connectionGen);
    if (!emitted) {
      clearAckTimer(pending.requestId);
      return { accepted: false, reason: 'disconnected' };
    }
    return { accepted: true, requestId: pending.requestId, attempt: pending.attempt };
  }

  /** Clear private context immediately on logout attempt; preserve auth on HTTP 500 without match restoration. */
  async function logout(customLogoutFn = currentLogoutRequest) {
    if (destroyed) return { ok: false, error: 'Controller destroyed.' };
    clearAckTimer();
    clearStatusTimer();
    clearInitialStateTimer();
    invalidatePendingHealth();
    connectSeq += 1;

    dispatch({ type: 'LOGOUT_REQUESTED', now: safeNow() });

    try {
      if (typeof customLogoutFn === 'function') {
        await customLogoutFn();
      } else {
        const res = await fetchImpl(`${baseUrl}/api/auth/logout`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' }
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          const error = new Error(body?.error || `Request failed (${res.status})`);
          error.status = res.status;
          throw error;
        }
      }
      if (destroyed) return { ok: true };
      teardownSocket({ preserveState: true });
      dispatch({ type: 'LOGOUT_SUCCEEDED', now: safeNow() });
      return { ok: true };
    } catch (error) {
      if (destroyed) return { ok: false, error: error?.message ?? 'Could not sign out. Try again.' };
      const message = typeof error?.message === 'string' && error.message ? error.message : 'Could not sign out. Try again.';
      dispatch({ type: 'LOGOUT_FAILED', message, now: safeNow() });
      if (selectRequiresStatusSync(state) && activeSocket?.connected && !destroyed) {
        requestStatus();
      }
      return { ok: false, error: message };
    }
  }

  async function setAuth(nextAuthInput) {
    if (destroyed) return { connected: false, reason: 'destroyed' };
    const nextAuth = normalizeAuthInput(nextAuthInput);
    if (nextAuth.status === 'checking') {
      teardownSocket({ preserveState: true });
      invalidatePendingHealth();
      connectSeq += 1;
      authInvalidationNotifiedFor = null;
      dispatch({ type: 'AUTH_CHECKING', now: safeNow() });
      return { connected: false, reason: 'checking' };
    }
    if (nextAuth.status === 'anonymous') {
      teardownSocket({ preserveState: true });
      invalidatePendingHealth();
      connectSeq += 1;
      authInvalidationNotifiedFor = null;
      dispatch({ type: 'AUTH_ANONYMOUS', now: safeNow() });
      return { connected: false, reason: 'anonymous' };
    }

    const identityChanged = state.auth.userId !== null && state.auth.userId !== nextAuth.userId;
    const wasAuthenticated = state.auth.status === 'authenticated';
    if (identityChanged) {
      teardownSocket({ preserveState: true });
      invalidatePendingHealth();
      authInvalidationNotifiedFor = null;
    }
    dispatch({
      type: 'AUTH_AUTHENTICATED',
      userId: nextAuth.userId,
      now: safeNow()
    });
    if (wasAuthenticated && !identityChanged && state.auth.userId === nextAuth.userId) {
      if (activeConnectPromise) return activeConnectPromise;
      if (activeSocket || health.status === 'disabled' || state.transport === 'blocked') {
        return { connected: Boolean(activeSocket?.connected), reason: 'unchanged' };
      }
    }
    if (!started || !autoConnect) {
      return { connected: false, reason: 'manual' };
    }
    if (!wasAuthenticated || identityChanged || !activeSocket) {
      return ensureConnected({ forceHealth: health.status === 'idle' || health.status === 'unreachable' });
    }
    return { connected: Boolean(activeSocket?.connected), reason: 'unchanged' };
  }

  function start() {
    if (destroyed) return Promise.resolve({ connected: false, reason: 'destroyed' });
    if (started) return Promise.resolve({ connected: Boolean(activeSocket?.connected), reason: 'already_started' });
    started = true;
    syncExpiryTimer();
    if (autoConnect && state.auth.status === 'authenticated') {
      return ensureConnected({ forceHealth: true });
    }
    return Promise.resolve({ connected: false, reason: state.auth.status });
  }

  function destroy() {
    if (destroyed) return;
    listeners.clear();
    started = false;
    connectSeq += 1;
    invalidatePendingHealth();
    teardownSocket();
    destroyed = true;
    clearExpiryTimer();
  }

  return Object.freeze({
    subscribe(listener) {
      if (destroyed || typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setCallbacks({ onAuthInvalidated: nextOnInvalid, logoutRequest: nextLogoutReq, socketOptions: nextSockOpts } = {}) {
      if (nextOnInvalid !== undefined) currentOnAuthInvalidated = nextOnInvalid;
      if (nextLogoutReq !== undefined) currentLogoutRequest = nextLogoutReq;
      if (nextSockOpts !== undefined) currentSocketOptions = nextSockOpts;
    },
    start,
    destroy,
    checkHealth,
    ensureConnected,
    reconnect() {
      return ensureConnected({ forceHealth: true, forceReconnect: true });
    },
    setAuth,
    logout,
    tick,
    recheckDeadlines() {
      return tick();
    },
    getState() {
      return state;
    },
    getHealth() {
      return health;
    },
    getSnapshot(timestamp = safeNow()) {
      return buildViewSnapshot(timestamp);
    },
    getSocketCount() {
      return activeSocket ? 1 : 0;
    },
    requestStatus,
    retryPending,
    retryCleanup() { return retryPending('cleanupIntent'); },
    submitCommand,
    join() {
      return submitCommand('match:join');
    },
    cancel() {
      return submitCommand('match:cancel');
    },
    skip() {
      return submitCommand('match:skip');
    },
    leave() {
      return submitCommand('match:leave');
    },
    block() {
      return submitCommand('safety:block');
    },
    report(category) {
      return submitCommand('safety:report', { category });
    }
  });
}
