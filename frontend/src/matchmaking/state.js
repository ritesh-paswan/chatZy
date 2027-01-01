import {
  CLIENT_ACK_WAIT_MS,
  CLIENT_EVENTS,
  SERVER_LEDGER_TTL_MS,
  buildClientRequest,
  classifyAckCode,
  classifyHealthResponse,
  createRequestId,
  parseAcknowledgement,
  parseServerEvent,
  snapshotsEqual
} from './protocol.js';

export const MAX_CHAT_MESSAGES = 200;

const END_REASON_MESSAGES = Object.freeze({
  left: 'You left the match.',
  skipped: 'Previous match ended.',
  partner_left: 'Partner left the match.',
  service_error: 'Match ended due to a temporary service issue.',
  server_shutdown: 'Match ended because the server restarted or shut down.'
});

const SUCCESS_ACK_CODES_BY_EVENT = Object.freeze({
  'match:join': Object.freeze(['JOINED', 'ALREADY_QUEUED']),
  'match:cancel': Object.freeze(['CANCELLED', 'ALREADY_CANCELLED']),
  'match:skip': Object.freeze(['SKIPPED']),
  'match:leave': Object.freeze(['LEFT', 'ALREADY_ENDED']),
  'match:status': Object.freeze(['STATE']),
  'safety:block': Object.freeze(['BLOCKED', 'BLOCK_ALREADY_EXISTS']),
  'safety:report': Object.freeze(['REPORTED', 'DUPLICATE_REPORT']),
  'chat:send': Object.freeze(['MESSAGE_SENT'])
});

const EMPTY_CHAT_MESSAGES = Object.freeze([]);
const EMPTY_CHAT = Object.freeze({
  matchId: null,
  messages: EMPTY_CHAT_MESSAGES,
  pendingSend: null,
  error: null
});

const EMPTY_COOLDOWNS = Object.freeze({
  skipUntil: null,
  rateLimitedUntil: null,
  busyUntil: null
});

const EMPTY_RETIRED_MATCH_IDS = Object.freeze([]);
const MAX_RETIRED_MATCH_IDS = 32;
const INTENT_SLOTS = Object.freeze(['pendingIntent', 'cleanupIntent']);
const isCleanup = event => event === 'match:cancel' || event === 'match:leave';
const isSafety = event => event === 'safety:block' || event === 'safety:report';

function slotForRequest(state, requestId) {
  return INTENT_SLOTS.find(slot => state[slot]?.requestId === requestId) ?? null;
}

function clearSafetyNotice(state) {
  const notice = state.notice;
  return isSafety(notice?.event) || ['BLOCKED', 'BLOCK_ALREADY_EXISTS', 'REPORTED', 'DUPLICATE_REPORT'].includes(notice?.code)
    ? null : notice;
}

function createInitialNotice() {
  return null;
}

export function createInitialMatchmakingState({ authStatus = 'checking', userId = null } = {}) {
  return Object.freeze({
    auth: Object.freeze({ status: authStatus, userId: authStatus === 'authenticated' ? userId : null }),
    connectionGen: 0,
    transport: 'disconnected',
    snapshot: null,
    awaitingInitialState: false,
    resyncRequired: false,
    pendingIntent: null,
    cleanupIntent: null,
    safetyOutcome: null,
    statusCheck: null,
    recentMatch: null,
    retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
    chat: EMPTY_CHAT,
    notice: createInitialNotice(),
    cooldowns: EMPTY_COOLDOWNS,
    loggingOut: false,
    metrics: Object.freeze({
      ignoredStaleUpdates: 0,
      epochConflictDetected: false
    })
  });
}

function bumpStale(state, extra = {}) {
  const { metrics: extraMetrics, ...rest } = extra;
  return Object.freeze({
    ...state,
    ...rest,
    metrics: Object.freeze({
      ...state.metrics,
      ...(extraMetrics || {}),
      ignoredStaleUpdates: state.metrics.ignoredStaleUpdates + 1
    })
  });
}

function purgeExpiredCooldowns(cooldowns, now) {
  const skipUntil = cooldowns.skipUntil !== null && now < cooldowns.skipUntil ? cooldowns.skipUntil : null;
  const rateLimitedUntil = cooldowns.rateLimitedUntil !== null && now < cooldowns.rateLimitedUntil ? cooldowns.rateLimitedUntil : null;
  const busyUntil = cooldowns.busyUntil !== null && now < cooldowns.busyUntil ? cooldowns.busyUntil : null;
  if (skipUntil === cooldowns.skipUntil && rateLimitedUntil === cooldowns.rateLimitedUntil && busyUntil === cooldowns.busyUntil) {
    return cooldowns;
  }
  return Object.freeze({ skipUntil, rateLimitedUntil, busyUntil });
}

function pruneRecentMatch(recentMatch, now) {
  if (!recentMatch) return null;
  if (recentMatch.status === 'ended' && recentMatch.reportWindowEndsAt !== null && now >= recentMatch.reportWindowEndsAt) {
    return null;
  }
  return recentMatch;
}

function evaluateSnapshot(current, incoming, { allowEpochChange = false } = {}) {
  if (current === null) {
    if (!allowEpochChange) return { accept: false, reason: 'uninitialized_epoch' };
    return { accept: true, epochChanged: true };
  }
  if (incoming.epoch !== current.epoch) {
    if (!allowEpochChange) return { accept: false, reason: 'foreign_epoch' };
    return { accept: true, epochChanged: true };
  }
  if (incoming.revision < current.revision) {
    return { accept: false, reason: 'stale_revision' };
  }
  if (incoming.revision === current.revision) {
    if (!snapshotsEqual(current, incoming)) {
      return { accept: false, reason: 'conflicting_equal_revision' };
    }
    return { accept: true, epochChanged: false, sameRevision: true };
  }
  return { accept: true, epochChanged: false, sameRevision: false };
}

function reconcileRecentMatchWithSnapshot(recentMatch, nextSnapshot, now) {
  const fresh = pruneRecentMatch(recentMatch, now);
  if (!fresh) return null;

  // If secondary connection holds ownership, owner-scoped active context cannot stay open.
  if (nextSnapshot.ownership === 'other' && fresh.status === 'active') return null;

  if (fresh.status === 'active') {
    if (nextSnapshot.state !== 'MATCHED' || nextSnapshot.match?.matchId !== fresh.matchId) {
      // Never fabricate an ended report window when transitioning out of an active match without match:ended.
      return null;
    }
  }
  return fresh;
}

function addRetiredMatchId(retiredMatchIds, matchId) {
  if (!matchId || retiredMatchIds.includes(matchId)) return retiredMatchIds;
  const next = retiredMatchIds.length >= MAX_RETIRED_MATCH_IDS
    ? [...retiredMatchIds.slice(1), matchId]
    : [...retiredMatchIds, matchId];
  return Object.freeze(next);
}

function retireSupersededMatchId(retiredMatchIds, currentSnapshot, nextSnapshot, recentMatch = null) {
  let next = retiredMatchIds;
  const activeMatchId = currentSnapshot?.state === 'MATCHED' ? currentSnapshot.match?.matchId ?? null : null;
  if (activeMatchId && (nextSnapshot.state !== 'MATCHED' || nextSnapshot.match?.matchId !== activeMatchId)) {
    next = addRetiredMatchId(next, activeMatchId);
  }
  if (recentMatch?.matchId && (
    recentMatch.status === 'ended'
    || nextSnapshot.state !== 'MATCHED'
    || nextSnapshot.match?.matchId !== recentMatch.matchId
  )) {
    next = addRetiredMatchId(next, recentMatch.matchId);
  }
  return next;
}

function reconcileChatWithSnapshot(chat, nextSnapshot) {
  const current = chat ?? EMPTY_CHAT;
  const activeMatchId = nextSnapshot?.ownership === 'self' && nextSnapshot?.state === 'MATCHED'
    ? nextSnapshot.match?.matchId ?? null
    : null;
  if (!activeMatchId) {
    return current === EMPTY_CHAT ? current : EMPTY_CHAT;
  }
  if (current.matchId === activeMatchId) {
    return current;
  }
  return Object.freeze({
    matchId: activeMatchId,
    messages: EMPTY_CHAT_MESSAGES,
    pendingSend: null,
    error: null
  });
}

/**
 * Only clear a pending match:join once a valid same-generation, same-epoch, newer-revision,
 * self-owned queue/match snapshot proves admission already succeeded. Never clear safety writes
 * or unrelated operations from a generic snapshot.
 */
function reconcilePendingIntentWithSnapshot(state, incoming, evalResult, currentPending = state.pendingIntent) {
  if (!currentPending) return currentPending;
  if (currentPending.event !== 'match:join') return currentPending;
  if (currentPending.connectionGen !== state.connectionGen) return currentPending;
  if (!evalResult?.accept || evalResult.epochChanged) return currentPending;
  if (incoming.epoch !== currentPending.payload.epoch) return currentPending;
  if (incoming.revision <= currentPending.payload.knownRevision) return currentPending;
  if (incoming.ownership !== 'self') return currentPending;
  if (!['QUEUED', 'MATCHING', 'MATCHED'].includes(incoming.state)) return currentPending;
  return null;
}

/** Check whether a pending foreground mutation is eligible for a single same-requestId retry. */
export function canRetryPendingMutation(state, now, slot = 'pendingIntent') {
  if (!INTENT_SLOTS.includes(slot)) return false;
  const p = state[slot];
  if (!p) return false;
  if (p.phase !== 'uncertain' || p.retryUsed) return false;
  if (p.event === 'match:status') return false;
  if (p.connectionGen !== state.connectionGen) return false;
  if (state.transport !== 'ready' || !state.snapshot || state.resyncRequired) return false;
  if (p.payload.epoch !== state.snapshot.epoch) return false;
  if (state.snapshot.availability !== 'READY') return false;
  if (!Number.isFinite(now) || now >= p.startedAt + SERVER_LEDGER_TTL_MS) return false;
  return true;
}

/** Check whether client should emit an explicit pre-ack cleanup, normal mutation, or refuse. */
export function canSubmitCommand(state, event, now = 0) {
  if (!CLIENT_EVENTS.includes(event)) return false;
  if (state.auth.status !== 'authenticated' || state.loggingOut) return false;

  if (event === 'match:status') {
    return state.transport === 'ready' || state.transport === 'authenticated';
  }

  if (state.transport !== 'ready' || !state.snapshot || state.resyncRequired) return false;
  const s = state.snapshot;
  const p = state.pendingIntent;
  if (state.cleanupIntent || isCleanup(p?.event)) return false;

  // Coalesced cleanup allowance per Section B.2 / E.
  const isPreAckJoinLeave = event === 'match:leave'
    && p !== null
    && p.event === 'match:join'
    && p.connectionGen === state.connectionGen
    && s.state === 'IDLE'
    && s.ownership !== 'other';

  const isOwnedCancelCleanup = event === 'match:cancel'
    && s.ownership === 'self'
    && ['QUEUED', 'MATCHING'].includes(s.state)
    && s.search !== null
    && (p === null || p.event !== 'match:cancel');

  const isOwnedLeaveCleanup = event === 'match:leave'
    && s.ownership === 'self'
    && ((s.state === 'MATCHED' && s.match !== null)
      || (['QUEUED', 'MATCHING'].includes(s.state) && s.search !== null));

  if (p !== null && !isPreAckJoinLeave && !isOwnedCancelCleanup && !isOwnedLeaveCleanup) {
    return false;
  }

  if (s.ownership === 'other') return false;
  if (event === 'match:join') {
    return s.state === 'IDLE' && s.availability === 'READY' && !(state.cooldowns.rateLimitedUntil && now < state.cooldowns.rateLimitedUntil);
  }
  if (event === 'match:cancel') {
    return s.ownership === 'self' && ['QUEUED', 'MATCHING'].includes(s.state) && s.search !== null;
  }
  if (event === 'match:skip') {
    return s.ownership === 'self' && s.state === 'MATCHED' && s.match !== null && s.availability === 'READY'
      && !(state.cooldowns.skipUntil && now < state.cooldowns.skipUntil);
  }
  if (event === 'match:leave') {
    if (isPreAckJoinLeave) return true;
    if (s.state === 'IDLE') return s.ownership !== 'other';
    return s.ownership === 'self' && ['QUEUED', 'MATCHING', 'MATCHED'].includes(s.state);
  }
  if (event === 'safety:block' || event === 'safety:report') {
    if (s.availability !== 'READY' && s.state === 'MATCHED') return false;
    if (s.state === 'MATCHED' && s.ownership === 'self' && s.match) return true;
    const recent = selectRecentSafetyContext(state, now);
    return Boolean(recent && s.ownership !== 'other' && s.availability === 'READY');
  }
  return false;
}

/** Check whether the user can send an ephemeral chat message in the current matched session. */
export function canSendChat(state, now = 0) {
  if (state.auth.status !== 'authenticated' || state.loggingOut) return false;
  if (state.transport !== 'ready' || !state.snapshot || state.resyncRequired) return false;
  const s = state.snapshot;
  if (s.ownership !== 'self' || s.state !== 'MATCHED' || !s.match?.matchId) return false;
  if (s.availability !== 'READY') return false;
  if (state.cleanupIntent?.event === 'match:leave') return false;
  if (state.pendingIntent && ['match:skip', 'match:leave'].includes(state.pendingIntent.event)) return false;
  if (state.chat?.pendingSend !== null) return false;
  if (state.cooldowns.rateLimitedUntil && now < state.cooldowns.rateLimitedUntil) return false;
  if (state.cooldowns.busyUntil && now < state.cooldowns.busyUntil) return false;
  return true;
}

/** Check whether a timed-out chat message send can be retried once with its original requestId. */
export function canRetryChatSend(state, now) {
  const p = state.chat?.pendingSend;
  if (!p || p.phase !== 'uncertain' || p.retryUsed) return false;
  if (p.connectionGen !== state.connectionGen) return false;
  if (state.transport !== 'ready' || !state.snapshot || state.resyncRequired) return false;
  if (state.snapshot.ownership !== 'self' || state.snapshot.state !== 'MATCHED' || state.snapshot.match?.matchId !== p.matchId) return false;
  if (p.payload.epoch !== state.snapshot.epoch) return false;
  if (state.snapshot.availability !== 'READY') return false;
  if (!Number.isFinite(now) || now >= p.startedAt + SERVER_LEDGER_TTL_MS) return false;
  return true;
}

export function selectRecentSafetyContext(state, now) {
  const ref = pruneRecentMatch(state.recentMatch, now);
  if (!ref) return null;
  if (state.auth.status !== 'authenticated' || state.loggingOut) return null;
  if (state.transport !== 'ready' || state.resyncRequired) return null;
  return ref;
}

export function selectSafetyWindowRemainingMs(state, now) {
  const ref = selectRecentSafetyContext(state, now);
  if (!ref || ref.status !== 'ended' || ref.reportWindowEndsAt === null) return 0;
  return Math.max(0, ref.reportWindowEndsAt - now);
}

export function selectSearchRemainingMs(state, now) {
  const s = state.snapshot;
  if (!s || s.ownership !== 'self' || !['QUEUED', 'MATCHING'].includes(s.state) || !s.search) return 0;
  return Math.max(0, s.search.deadlineAt - now);
}

/** One-shot resynchronization requested by a stale epoch or uncertain authorization failure. */
export function selectRequiresStatusSync(state) {
  return Boolean(
    state.resyncRequired
    && state.statusCheck === null
    && state.auth.status === 'authenticated'
    && ['ready', 'authenticated'].includes(state.transport)
  );
}

export function selectNeedsStatusSync(state) {
  return selectRequiresStatusSync(state);
}

export function selectShouldRequestStatusOnTimeout(state, now) {
  if (state.statusCheck !== null || state.resyncRequired) return false;
  if (state.transport !== 'ready' || !state.snapshot) return false;
  return INTENT_SLOTS.some(slot => {
    const p = state[slot];
    return p && p.connectionGen === state.connectionGen && p.phase === 'uncertain'
      && !p.statusRequested && now >= p.lastSentAt + CLIENT_ACK_WAIT_MS;
  });
}

export function selectViewMode(state, now = 0) {
  if (state.auth.status === 'checking') return 'checking';
  if (state.auth.status !== 'authenticated') return 'anonymous';
  if (state.transport === 'disabled') return 'disabled';
  if (state.transport === 'blocked') return 'unavailable';
  if (state.resyncRequired || state.transport === 'disconnected' || state.transport === 'connecting' || state.transport === 'authenticated' || !state.snapshot) {
    return 'connecting';
  }
  const s = state.snapshot;
  if (s.ownership === 'other') return 'other_owner';
  if (s.state === 'QUEUED') return 'queued';
  if (s.state === 'MATCHING') return 'matching';
  if (s.state === 'MATCHED') return 'matched';
  if (selectRecentSafetyContext(state, now)?.status === 'ended') return 'ended_idle';
  return 'idle';
}

/** Pure matchmaking reducer enforcing snapshot epoch/revision, connection generation, retries, and privacy boundaries. */
export function reduceMatchmakingState(state, action) {
  const now = Number.isFinite(action?.now) ? action.now : 0;

  switch (action?.type) {
    case 'AUTH_CHECKING': {
      const keepBlocked = state.transport === 'blocked' && state.notice?.code === 'ORIGIN_NOT_ALLOWED';
      return Object.freeze({
        ...state,
        connectionGen: state.connectionGen + 1,
        auth: Object.freeze({ status: 'checking', userId: null }),
        transport: keepBlocked ? 'blocked' : 'disconnected',
        snapshot: null,
        awaitingInitialState: false,
        resyncRequired: false,
        recentMatch: null,
        retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
        chat: EMPTY_CHAT,
        pendingIntent: null,
        cleanupIntent: null,
        safetyOutcome: null,
        statusCheck: null,
        cooldowns: EMPTY_COOLDOWNS,
        notice: clearSafetyNotice(state)
      });
    }

    case 'AUTH_AUTHENTICATED': {
      const nextUserId = typeof action.userId === 'string' ? action.userId : null;
      const identityChanged = state.auth.userId !== null && state.auth.userId !== nextUserId;
      const wasAnonymous = state.auth.status !== 'authenticated';
      const clearMismatchBlock = state.transport === 'blocked'
        && state.notice?.code !== 'ORIGIN_NOT_ALLOWED'
        && (identityChanged || wasAnonymous);
      return Object.freeze({
        ...state,
        auth: Object.freeze({ status: 'authenticated', userId: nextUserId }),
        loggingOut: false,
        ...(identityChanged || wasAnonymous ? {
          ...(identityChanged || clearMismatchBlock ? { connectionGen: state.connectionGen + 1 } : {}),
          ...(clearMismatchBlock ? { transport: 'disconnected', notice: null } : {}),
          recentMatch: null,
          retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
          chat: EMPTY_CHAT,
          pendingIntent: null,
          cleanupIntent: null,
          safetyOutcome: null,
          statusCheck: null,
          snapshot: null,
          awaitingInitialState: false,
          resyncRequired: false,
          cooldowns: EMPTY_COOLDOWNS,
          notice: clearMismatchBlock ? null : clearSafetyNotice(state)
        } : {})
      });
    }

    case 'AUTH_ANONYMOUS': {
      return Object.freeze({
        ...state,
        auth: Object.freeze({ status: 'anonymous', userId: null }),
        connectionGen: state.connectionGen + 1,
        transport: 'disconnected',
        snapshot: null,
        awaitingInitialState: false,
        resyncRequired: false,
        pendingIntent: null,
        cleanupIntent: null,
        safetyOutcome: null,
        statusCheck: null,
        recentMatch: null,
        retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
        chat: EMPTY_CHAT,
        cooldowns: EMPTY_COOLDOWNS,
        loggingOut: false,
        notice: clearSafetyNotice(state)
      });
    }

    case 'HEALTH_CLASSIFIED': {
      const health = classifyHealthResponse(action.health);
      if (health.reachable && health.enabled === false) {
        return Object.freeze({
          ...state,
          connectionGen: state.connectionGen + 1,
          transport: 'disabled',
          snapshot: null,
          awaitingInitialState: false,
          resyncRequired: false,
          pendingIntent: null,
          cleanupIntent: null,
          safetyOutcome: null,
          statusCheck: null,
          recentMatch: null,
          retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
          chat: EMPTY_CHAT,
          cooldowns: EMPTY_COOLDOWNS,
          notice: clearSafetyNotice(state)
        });
      }
      return state;
    }

    case 'SOCKET_CONNECTING': {
      const nextGen = state.connectionGen + 1;
      return Object.freeze({
        ...state,
        connectionGen: nextGen,
        transport: 'connecting',
        snapshot: null,
        awaitingInitialState: true,
        resyncRequired: false,
        pendingIntent: null,
        cleanupIntent: null,
        safetyOutcome: null,
        statusCheck: null,
        recentMatch: null,
        retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
        chat: EMPTY_CHAT,
        cooldowns: EMPTY_COOLDOWNS,
        notice: clearSafetyNotice(state)
      });
    }

    case 'SOCKET_DISCONNECTED': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      if (
        ['disconnected', 'blocked', 'disabled'].includes(state.transport)
        && state.snapshot === null
        && state.recentMatch === null
        && state.pendingIntent === null
        && state.cleanupIntent === null
        && state.safetyOutcome === null
        && state.statusCheck === null
        && state.chat === EMPTY_CHAT
        && !state.awaitingInitialState
        && !state.resyncRequired
      ) {
        return state;
      }
      // Invalidate the closed connection generation immediately so delayed events/acks cannot revive UI.
      return Object.freeze({
        ...state,
        connectionGen: state.connectionGen + 1,
        transport: 'disconnected',
        snapshot: null,
        awaitingInitialState: false,
        resyncRequired: false,
        pendingIntent: null,
        cleanupIntent: null,
        safetyOutcome: null,
        statusCheck: null,
        recentMatch: null,
        retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
        chat: EMPTY_CHAT,
        notice: clearSafetyNotice(state),
        ...(action.reason ? { notice: Object.freeze({ code: null, message: action.reason, tone: 'warning' }) } : {})
      });
    }

    case 'SOCKET_CONNECT_ERROR': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      const forbidden = typeof action.message === 'string' && /forbidden origin|origin/i.test(action.message);
      return Object.freeze({
        ...state,
        connectionGen: state.connectionGen + 1,
        transport: forbidden ? 'blocked' : 'disconnected',
        snapshot: null,
        awaitingInitialState: false,
        resyncRequired: false,
        pendingIntent: null,
        cleanupIntent: null,
        safetyOutcome: null,
        statusCheck: null,
        recentMatch: null,
        retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
        chat: EMPTY_CHAT,
        notice: Object.freeze({
          code: forbidden ? 'ORIGIN_NOT_ALLOWED' : 'SERVICE_UNAVAILABLE',
          message: forbidden ? 'Connection unavailable.' : 'Could not connect to matchmaking.',
          tone: 'error'
        })
      });
    }

    case 'STATUS_SYNC_START': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      if (!canSubmitCommand(state, 'match:status', now) || state.statusCheck !== null) {
        return bumpStale(state);
      }
      const reqId = action.requestId ?? createRequestId(action.crypto);
      const req = buildClientRequest('match:status', {
        requestId: reqId,
        epoch: state.snapshot?.epoch ?? null
      });
      const nextPending = state.pendingIntent?.phase === 'uncertain' && state.pendingIntent.connectionGen === state.connectionGen
        ? Object.freeze({ ...state.pendingIntent, statusRequested: true })
        : state.pendingIntent;
      return Object.freeze({
        ...state,
        pendingIntent: nextPending,
        cleanupIntent: state.cleanupIntent?.phase === 'uncertain'
          ? Object.freeze({ ...state.cleanupIntent, statusRequested: true }) : state.cleanupIntent,
        statusCheck: Object.freeze({
          requestId: req.payload.requestId,
          payload: req.payload,
          connectionGen: state.connectionGen,
          startedAt: now
        })
      });
    }

    case 'STATUS_SYNC_TIMEOUT': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      const sc = state.statusCheck;
      if (!sc || sc.requestId !== action.requestId || sc.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      const minWait = Number.isFinite(action.timeoutMs) && action.timeoutMs >= 0
        ? action.timeoutMs
        : CLIENT_ACK_WAIT_MS;
      if (now - sc.startedAt < minWait) {
        return state;
      }
      return Object.freeze({
        ...state,
        statusCheck: null,
        resyncRequired: true,
        notice: Object.freeze({
          code: 'STATUS_SYNC_TIMEOUT',
          message: 'Could not confirm matchmaking status. Retry status sync or reconnect.',
          tone: 'error'
        })
      });
    }

    case 'CMD_START': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      if (!canSubmitCommand(state, action.event, now)) {
        return bumpStale(state);
      }
      const s = state.snapshot;
      const reqId = action.requestId ?? createRequestId(action.crypto);
      if (INTENT_SLOTS.some(slot => state[slot]?.requestId === reqId) || state.statusCheck?.requestId === reqId) return bumpStale(state);
      const rawParams = action.params && typeof action.params === 'object' ? action.params : {};
      let params;
      if (action.event === 'match:join') {
        params = { requestId: reqId, epoch: s.epoch, knownRevision: s.revision };
      } else if (action.event === 'match:cancel') {
        params = { requestId: reqId, epoch: s.epoch, knownRevision: s.revision, searchId: s.search.searchId };
      } else if (action.event === 'match:skip') {
        params = { requestId: reqId, epoch: s.epoch, knownRevision: s.revision, matchId: s.match.matchId };
      } else if (action.event === 'match:leave') {
        const isPreAckJoin = state.pendingIntent?.event === 'match:join' && s.state === 'IDLE';
        params = {
          requestId: reqId,
          epoch: s.epoch,
          knownRevision: s.revision,
          searchId: isPreAckJoin ? null : (s.search?.searchId ?? null),
          matchId: isPreAckJoin ? null : (s.match?.matchId ?? null)
        };
      } else if (action.event === 'safety:block') {
        const recent = selectRecentSafetyContext(state, now);
        const matchId = s.match?.matchId ?? recent?.matchId;
        params = { requestId: reqId, epoch: s.epoch, knownRevision: s.revision, matchId };
      } else if (action.event === 'safety:report') {
        const recent = selectRecentSafetyContext(state, now);
        const matchId = s.match?.matchId ?? recent?.matchId;
        params = { requestId: reqId, epoch: s.epoch, knownRevision: s.revision, matchId, category: rawParams.category };
      } else {
        return bumpStale(state);
      }

      const built = buildClientRequest(action.event, params);
      // A coalesced cleanup has its own correlation, payload and absolute timer.
      // It cannot replace any foreground write, including an uncertain safety write.
      const slot = state.pendingIntent === null ? 'pendingIntent' : 'cleanupIntent';
      return Object.freeze({
        ...state,
        [slot]: Object.freeze({
          requestId: built.payload.requestId,
          event: built.event,
          payload: built.payload,
          connectionGen: state.connectionGen,
          startedAt: now,
          lastSentAt: now,
          attempt: 0,
          phase: 'sending',
          retryUsed: false,
          statusRequested: false,
          targetMatchId: built.payload.matchId ?? null
        }),
        ...(isSafety(built.event) ? { safetyOutcome: null } : {}),
        notice: null
      });
    }

    case 'CMD_ACK_TIMEOUT_10S': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      const slot = slotForRequest(state, action.requestId);
      const p = slot ? state[slot] : null;
      if (!p || p.requestId !== action.requestId || p.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      // Old timers must not mark a newer retry as uncertain; omitted attempt is supported only for attempt 0.
      if ((action.attempt ?? 0) !== p.attempt || p.phase !== 'sending') {
        return bumpStale(state);
      }
      if (now - p.lastSentAt < CLIENT_ACK_WAIT_MS) {
        return state;
      }
      return Object.freeze({
        ...state,
        [slot]: Object.freeze({ ...p, phase: 'uncertain' }),
        notice: Object.freeze({
          code: 'PENDING_UNCERTAIN',
          message: 'Still waiting for server confirmation. Checking current status…',
          tone: 'warning',
          event: p.event
        })
      });
    }

    case 'CMD_RETRY': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      const slot = action.slot ?? 'pendingIntent';
      if (!canRetryPendingMutation(state, now, slot)) {
        return bumpStale(state);
      }
      const p = state[slot];
      return Object.freeze({
        ...state,
        [slot]: Object.freeze({
          ...p,
          phase: 'sending',
          lastSentAt: now,
          attempt: p.attempt + 1,
          retryUsed: true
        }),
        notice: Object.freeze({
          code: null,
          message: 'Retrying the same request…',
          tone: 'info'
        })
      });
    }

    case 'CHAT_SEND_START': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      if (!canSendChat(state, now)) {
        return bumpStale(state);
      }
      const s = state.snapshot;
      const reqId = action.requestId ?? createRequestId(action.crypto);
      if (INTENT_SLOTS.some(slot => state[slot]?.requestId === reqId)
        || state.statusCheck?.requestId === reqId
        || state.chat?.pendingSend?.requestId === reqId) {
        return bumpStale(state);
      }
      const built = buildClientRequest('chat:send', {
        requestId: reqId,
        epoch: s.epoch,
        knownRevision: s.revision,
        matchId: s.match.matchId,
        text: action.text
      });
      return Object.freeze({
        ...state,
        chat: Object.freeze({
          ...state.chat,
          matchId: s.match.matchId,
          pendingSend: Object.freeze({
            requestId: built.payload.requestId,
            event: 'chat:send',
            matchId: built.payload.matchId,
            payload: built.payload,
            text: built.payload.text,
            connectionGen: state.connectionGen,
            startedAt: now,
            lastSentAt: now,
            attempt: 0,
            phase: 'sending',
            retryUsed: false
          }),
          error: null
        })
      });
    }

    case 'CHAT_ACK_TIMEOUT_10S': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      const p = state.chat?.pendingSend;
      if (!p || p.requestId !== action.requestId || p.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      if ((action.attempt ?? 0) !== p.attempt || p.phase !== 'sending') {
        return bumpStale(state);
      }
      if (now - p.lastSentAt < CLIENT_ACK_WAIT_MS) {
        return state;
      }
      return Object.freeze({
        ...state,
        chat: Object.freeze({
          ...state.chat,
          pendingSend: Object.freeze({ ...p, phase: 'uncertain' }),
          error: Object.freeze({
            code: 'PENDING_UNCERTAIN',
            message: 'Message delivery not yet confirmed. Retry or dismiss.'
          })
        })
      });
    }

    case 'CHAT_SEND_RETRY': {
      if (action.connectionGen !== undefined && action.connectionGen !== state.connectionGen) {
        return bumpStale(state);
      }
      if (!canRetryChatSend(state, now)) {
        return bumpStale(state);
      }
      const p = state.chat.pendingSend;
      return Object.freeze({
        ...state,
        chat: Object.freeze({
          ...state.chat,
          pendingSend: Object.freeze({
            ...p,
            phase: 'sending',
            lastSentAt: now,
            attempt: p.attempt + 1,
            retryUsed: true
          }),
          error: null
        })
      });
    }

    case 'CHAT_ERROR_DISMISS': {
      const p = state.chat?.pendingSend;
      if (p?.phase === 'sending') return state;
      if (!p && !state.chat?.error) return state;
      return Object.freeze({
        ...state,
        chat: Object.freeze({
          ...state.chat,
          pendingSend: null,
          error: null
        })
      });
    }

    case 'SERVER_EVENT': {
      if (action.connectionGen !== state.connectionGen || !['connecting', 'authenticated', 'ready'].includes(state.transport)) {
        return bumpStale(state);
      }
      let parsed;
      try {
        parsed = parseServerEvent(action.event, action.payload);
      } catch {
        return bumpStale(state);
      }

      if (parsed.event === 'authenticated') {
        if (state.auth.status !== 'authenticated') {
          return bumpStale(state);
        }
        const identityMismatch = state.auth.userId !== null && state.auth.userId !== parsed.userId;
        if (identityMismatch) {
          // Reject cookie/socket identity drift without switching the Phase 0 authenticated user or inventing an ack code.
          return Object.freeze({
            ...state,
            connectionGen: state.connectionGen + 1,
            transport: 'blocked',
            snapshot: null,
            awaitingInitialState: false,
            resyncRequired: false,
            pendingIntent: null,
            cleanupIntent: null,
            safetyOutcome: null,
            statusCheck: null,
            recentMatch: null,
            retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
            chat: EMPTY_CHAT,
            cooldowns: EMPTY_COOLDOWNS,
            notice: Object.freeze({
              code: null,
              message: 'Signed-in session changed. Revalidate your session.',
              tone: 'error'
            })
          });
        }
        return Object.freeze({
          ...state,
          auth: state.auth.userId === null
            ? Object.freeze({ status: 'authenticated', userId: parsed.userId })
            : state.auth,
          transport: state.transport === 'ready' ? 'ready' : 'authenticated'
        });
      }

      if (parsed.event === 'chat:message') {
        const msg = parsed.payload;
        if (
          state.transport !== 'ready'
          || state.snapshot?.state !== 'MATCHED'
          || state.snapshot?.ownership !== 'self'
          || state.snapshot?.match?.matchId !== msg.matchId
        ) {
          return bumpStale(state);
        }
        const existingMessages = state.chat?.matchId === msg.matchId ? state.chat.messages : EMPTY_CHAT_MESSAGES;
        if (existingMessages.some(item => item.messageId === msg.messageId)) {
          return state;
        }
        const entry = Object.freeze({
          messageId: msg.messageId,
          sender: msg.sender,
          text: msg.text,
          sentAt: msg.sentAt
        });
        const appended = existingMessages.length >= MAX_CHAT_MESSAGES
          ? [...existingMessages.slice(-(MAX_CHAT_MESSAGES - 1)), entry]
          : [...existingMessages, entry];
        return Object.freeze({
          ...state,
          chat: Object.freeze({
            ...state.chat,
            matchId: msg.matchId,
            messages: Object.freeze(appended)
          })
        });
      }

      const nextCooldowns = purgeExpiredCooldowns(state.cooldowns, now);

      if (parsed.payload.snapshot.state === 'MATCHED'
        && state.retiredMatchIds.includes(parsed.payload.snapshot.match?.matchId)) {
        const evaluated = evaluateSnapshot(state.snapshot, parsed.payload.snapshot, { allowEpochChange: false });
        return bumpStale(state, {
          cooldowns: nextCooldowns,
          ...(evaluated.reason === 'conflicting_equal_revision' ? { metrics: { epochConflictDetected: true } } : {})
        });
      }

      if (parsed.event === 'match:state') {
        // Only initial baseline reception after SOCKET_CONNECTING may establish an initial epoch via match:state.
        const allowEpochChange = state.snapshot === null
          && state.awaitingInitialState
          && ['connecting', 'authenticated'].includes(state.transport);
        const evalResult = evaluateSnapshot(state.snapshot, parsed.payload.snapshot, { allowEpochChange });
        if (!evalResult.accept) {
          return bumpStale(state, {
            cooldowns: nextCooldowns,
            ...(evalResult.reason === 'conflicting_equal_revision' ? { metrics: { epochConflictDetected: true } } : {})
          });
        }
        const incoming = parsed.payload.snapshot;
        const baseRecent = evalResult.epochChanged ? null : reconcileRecentMatchWithSnapshot(state.recentMatch, incoming, now);
        const nextRetired = evalResult.epochChanged
          ? EMPTY_RETIRED_MATCH_IDS
          : retireSupersededMatchId(state.retiredMatchIds, state.snapshot, incoming, state.recentMatch);
        const nextPending = evalResult.epochChanged
          ? null
          : reconcilePendingIntentWithSnapshot(state, incoming, evalResult);
        const clearUncertainNotice = nextPending === null && state.pendingIntent !== null && state.notice?.code === 'PENDING_UNCERTAIN';
        return Object.freeze({
          ...state,
          transport: 'ready',
          snapshot: incoming,
          awaitingInitialState: false,
          pendingIntent: nextPending,
          ...(evalResult.epochChanged ? { cleanupIntent: null, safetyOutcome: null, statusCheck: null, resyncRequired: false, cooldowns: EMPTY_COOLDOWNS, chat: EMPTY_CHAT, notice: clearSafetyNotice(state) } : { cooldowns: nextCooldowns, chat: reconcileChatWithSnapshot(state.chat, incoming) }),
          recentMatch: baseRecent,
          retiredMatchIds: nextRetired,
          ...(incoming.availability === 'RECOVERING' ? {
            notice: Object.freeze({ code: 'RECOVERING', message: 'Recovering matchmaking state…', tone: 'warning' })
          } : incoming.availability === 'DRAINING' ? {
            notice: Object.freeze({ code: 'DRAINING', message: 'Server is restarting or shutting down.', tone: 'warning' })
          } : (state.notice?.code === 'RECOVERING' || state.notice?.code === 'STATUS_SYNC_TIMEOUT' || clearUncertainNotice) ? { notice: null } : {})
        });
      }

      if (parsed.event === 'match:queued') {
        const evalResult = evaluateSnapshot(state.snapshot, parsed.payload.snapshot, { allowEpochChange: false });
        if (!evalResult.accept) {
          return bumpStale(state, {
            cooldowns: nextCooldowns,
            ...(evalResult.reason === 'conflicting_equal_revision' ? { metrics: { epochConflictDetected: true } } : {})
          });
        }
        const incoming = parsed.payload.snapshot;
        const nextRetired = retireSupersededMatchId(state.retiredMatchIds, state.snapshot, incoming, state.recentMatch);
        const nextPending = reconcilePendingIntentWithSnapshot(state, incoming, evalResult);
        return Object.freeze({
          ...state,
          snapshot: incoming,
          pendingIntent: nextPending,
          cooldowns: nextCooldowns,
          recentMatch: reconcileRecentMatchWithSnapshot(state.recentMatch, incoming, now),
          retiredMatchIds: nextRetired,
          chat: reconcileChatWithSnapshot(state.chat, incoming),
          notice: Object.freeze({ code: 'JOINED', message: 'Search started.', tone: 'info' })
        });
      }

      if (parsed.event === 'match:found') {
        const evalResult = evaluateSnapshot(state.snapshot, parsed.payload.snapshot, { allowEpochChange: false });
        if (!evalResult.accept) {
          return bumpStale(state, {
            cooldowns: nextCooldowns,
            ...(evalResult.reason === 'conflicting_equal_revision' ? { metrics: { epochConflictDetected: true } } : {})
          });
        }
        const incoming = parsed.payload.snapshot;
        const nextRetired = retireSupersededMatchId(state.retiredMatchIds, state.snapshot, incoming, state.recentMatch);
        const nextPending = reconcilePendingIntentWithSnapshot(state, incoming, evalResult);
        return Object.freeze({
          ...state,
          snapshot: incoming,
          pendingIntent: nextPending,
          cooldowns: nextCooldowns,
          retiredMatchIds: nextRetired,
          chat: reconcileChatWithSnapshot(state.chat, incoming),
          recentMatch: Object.freeze({
            matchId: parsed.payload.matchId,
            foundSeen: true,
            status: 'active',
            endedAt: null,
            reportWindowEndsAt: null,
            endReason: null,
            blocked: false,
            reportId: null
          }),
          notice: Object.freeze({ code: 'MATCH_FOUND', message: 'Partner found.', tone: 'success' })
        });
      }

      if (parsed.event === 'match:ended') {
        if (state.snapshot?.ownership === 'other') {
          return bumpStale(state, { cooldowns: nextCooldowns });
        }
        const currentActiveMatchId = state.snapshot?.state === 'MATCHED' ? state.snapshot.match?.matchId ?? null : null;
        if (currentActiveMatchId !== null && parsed.payload.matchId !== currentActiveMatchId) {
          // Unrelated historical match ending cannot terminate the active match even with a higher revision.
          return bumpStale(state, { cooldowns: nextCooldowns });
        }
        if (state.recentMatch?.status === 'ended' && (
          parsed.payload.matchId === state.recentMatch.matchId
          || (state.snapshot?.state === 'IDLE' && parsed.payload.matchId !== state.recentMatch.matchId)
        )) {
          // Fence both duplicate endings of an already-ended match and unrelated prior matches while IDLE.
          return bumpStale(state, { cooldowns: nextCooldowns });
        }
        if (state.retiredMatchIds.includes(parsed.payload.matchId)) {
          // Previously observed ended/superseded match cannot terminate a newer active search or state.
          return bumpStale(state, { cooldowns: nextCooldowns });
        }
        const evalResult = evaluateSnapshot(state.snapshot, parsed.payload.snapshot, { allowEpochChange: false });
        if (!evalResult.accept) {
          return bumpStale(state, {
            cooldowns: nextCooldowns,
            ...(evalResult.reason === 'conflicting_equal_revision' ? { metrics: { epochConflictDetected: true } } : {})
          });
        }
        const incoming = parsed.payload.snapshot;
        const p = parsed.payload;

        let nextRecent = pruneRecentMatch(state.recentMatch, now);
        // Only attach ended timestamps if the client actually observed match:found for this exact matchId.
        if (nextRecent && nextRecent.matchId === p.matchId && nextRecent.foundSeen) {
          if (now >= p.reportWindowEndsAt) {
            nextRecent = null;
          } else {
            nextRecent = Object.freeze({
              ...nextRecent,
              status: 'ended',
              endedAt: p.endedAt,
              reportWindowEndsAt: p.reportWindowEndsAt,
              endReason: p.reason
            });
          }
        } else {
          nextRecent = null;
        }

        const nextRetired = addRetiredMatchId(
          retireSupersededMatchId(state.retiredMatchIds, state.snapshot, incoming, state.recentMatch),
          p.matchId
        );

        return Object.freeze({
          ...state,
          snapshot: incoming,
          cooldowns: nextCooldowns,
          recentMatch: nextRecent,
          retiredMatchIds: nextRetired,
          chat: EMPTY_CHAT,
          notice: Object.freeze({ code: p.reason, message: END_REASON_MESSAGES[p.reason] ?? 'Match ended.', tone: 'info' })
        });
      }

      if (parsed.event === 'match:timeout') {
        if (state.snapshot?.state === 'MATCHED') {
          return bumpStale(state, { cooldowns: nextCooldowns });
        }
        const currentSearchId = ['QUEUED', 'MATCHING'].includes(state.snapshot?.state) ? state.snapshot.search?.searchId ?? null : null;
        if (currentSearchId !== null && parsed.payload.searchId !== currentSearchId) {
          return bumpStale(state, { cooldowns: nextCooldowns });
        }
        const evalResult = evaluateSnapshot(state.snapshot, parsed.payload.snapshot, { allowEpochChange: false });
        if (!evalResult.accept) {
          return bumpStale(state, {
            cooldowns: nextCooldowns,
            ...(evalResult.reason === 'conflicting_equal_revision' ? { metrics: { epochConflictDetected: true } } : {})
          });
        }
        const incoming = parsed.payload.snapshot;
        const nextRetired = retireSupersededMatchId(state.retiredMatchIds, state.snapshot, incoming, state.recentMatch);
        return Object.freeze({
          ...state,
          snapshot: incoming,
          cooldowns: nextCooldowns,
          recentMatch: reconcileRecentMatchWithSnapshot(state.recentMatch, incoming, now),
          retiredMatchIds: nextRetired,
          chat: reconcileChatWithSnapshot(state.chat, incoming),
          notice: Object.freeze({ code: 'SEARCH_TIMEOUT', message: 'Search deadline expired.', tone: 'info' })
        });
      }

      // safety:confirmed
      if (state.snapshot?.ownership === 'other') {
        return bumpStale(state, { cooldowns: nextCooldowns });
      }
      if (state.snapshot?.state === 'MATCHED' && state.snapshot.match?.matchId !== parsed.payload.matchId) {
        return bumpStale(state, { cooldowns: nextCooldowns });
      }
      if (['QUEUED', 'MATCHING'].includes(state.snapshot?.state)) {
        if (
          parsed.payload.snapshot.state !== state.snapshot.state
          || parsed.payload.snapshot.search?.searchId !== state.snapshot.search?.searchId
          || (parsed.payload.matchId !== state.recentMatch?.matchId && parsed.payload.matchId !== state.pendingIntent?.targetMatchId)
        ) {
          return bumpStale(state, { cooldowns: nextCooldowns });
        }
      }
      if (state.snapshot?.state === 'IDLE' && (
        (parsed.payload.snapshot.state !== 'IDLE' && parsed.payload.matchId !== state.pendingIntent?.targetMatchId)
        || (state.recentMatch && parsed.payload.matchId !== state.recentMatch.matchId && parsed.payload.matchId !== state.pendingIntent?.targetMatchId)
      )) {
        return bumpStale(state, { cooldowns: nextCooldowns });
      }
      const evalResult = evaluateSnapshot(state.snapshot, parsed.payload.snapshot, { allowEpochChange: false });
      if (!evalResult.accept) {
        return bumpStale(state, {
          cooldowns: nextCooldowns,
          ...(evalResult.reason === 'conflicting_equal_revision' ? { metrics: { epochConflictDetected: true } } : {})
        });
      }
      const incoming = parsed.payload.snapshot;
      const sc = parsed.payload;
      let nextRecent = reconcileRecentMatchWithSnapshot(state.recentMatch, incoming, now);
      if (nextRecent && nextRecent.matchId === sc.matchId) {
        nextRecent = Object.freeze({
          ...nextRecent,
          ...(sc.action === 'block' ? { blocked: true } : {}),
          ...(sc.action === 'report' ? { reportId: sc.reportId } : {})
        });
      }
      const nextRetired = retireSupersededMatchId(state.retiredMatchIds, state.snapshot, incoming, state.recentMatch);
      return Object.freeze({
        ...state,
        snapshot: incoming,
        cooldowns: nextCooldowns,
        recentMatch: nextRecent,
        retiredMatchIds: nextRetired,
        chat: reconcileChatWithSnapshot(state.chat, incoming),
        notice: Object.freeze({
          code: sc.action === 'block' ? 'BLOCKED' : 'REPORTED',
          message: sc.action === 'block' ? 'Block saved.' : 'Report received.',
          tone: 'success'
        })
      });
    }

    case 'ACK_RECEIVED': {
      if (action.connectionGen !== state.connectionGen || !['connecting', 'authenticated', 'ready'].includes(state.transport)) {
        return bumpStale(state);
      }
      let ack;
      try {
        ack = parseAcknowledgement(action.ack);
      } catch {
        return bumpStale(state);
      }

      const meta = classifyAckCode(ack.code);
      const nextCooldowns = purgeExpiredCooldowns(state.cooldowns, now);

      if (meta.fatalAuth || meta.originDenied) {
        return Object.freeze({
          ...state,
          connectionGen: state.connectionGen + 1,
          ...(meta.fatalAuth ? { auth: Object.freeze({ status: 'anonymous', userId: null }) } : {}),
          transport: meta.originDenied ? 'blocked' : 'disconnected',
          snapshot: null,
          awaitingInitialState: false,
          resyncRequired: false,
          pendingIntent: null,
          cleanupIntent: null,
          safetyOutcome: null,
          statusCheck: null,
          recentMatch: null,
          retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
          chat: EMPTY_CHAT,
          cooldowns: EMPTY_COOLDOWNS,
          notice: Object.freeze({ code: ack.code, message: ack.message, tone: 'error' })
        });
      }

      const matchesPending = Boolean(
        state.pendingIntent
        && ack.requestId !== null
        && state.pendingIntent.requestId === ack.requestId
        && state.pendingIntent.connectionGen === state.connectionGen
        && (action.event === undefined || action.event === state.pendingIntent.event)
      );
      const matchesStatus = Boolean(
        state.statusCheck
        && ack.requestId !== null
        && state.statusCheck.requestId === ack.requestId
        && state.statusCheck.connectionGen === state.connectionGen
        && (action.event === undefined || action.event === 'match:status')
      );

      const matchesCleanup = Boolean(
        state.cleanupIntent && ack.requestId === state.cleanupIntent.requestId
        && state.cleanupIntent.connectionGen === state.connectionGen
        && (action.event === undefined || action.event === state.cleanupIntent.event)
      );

      const matchesChat = Boolean(
        state.chat?.pendingSend
        && ack.requestId !== null
        && state.chat.pendingSend.requestId === ack.requestId
        && state.chat.pendingSend.connectionGen === state.connectionGen
        && (action.event === undefined || action.event === 'chat:send')
      );

      // Correlate all nonfatal acknowledgements with an active pendingIntent, chat send, or outstanding statusCheck.
      if (!matchesPending && !matchesCleanup && !matchesStatus && !matchesChat) {
        return bumpStale(state, { cooldowns: nextCooldowns });
      }

      const correlated = matchesCleanup ? state.cleanupIntent
        : matchesPending ? state.pendingIntent
          : matchesChat ? state.chat.pendingSend
            : state.statusCheck;
      const expectedEvent = action.event ?? (matchesStatus ? 'match:status' : correlated.event);
      const isSafetyOutcome = matchesPending && isSafety(expectedEvent);
      const isChatAck = matchesChat && !matchesPending && !matchesCleanup && !matchesStatus;
      if (ack.ok && !SUCCESS_ACK_CODES_BY_EVENT[expectedEvent]?.includes(ack.code)) {
        return bumpStale(state, { cooldowns: nextCooldowns });
      }
      if (!matchesStatus && ack.code !== 'STALE_EPOCH' && ack.snapshot !== null
        && ack.snapshot.epoch !== correlated.payload.epoch) return bumpStale(state);
      if (matchesStatus && ack.code === 'STALE_EPOCH') {
        return bumpStale(state, { cooldowns: nextCooldowns });
      }

      const nextPending = matchesPending ? null : state.pendingIntent;
      const nextCleanup = matchesCleanup ? null : state.cleanupIntent;
      const nextStatusCheck = matchesStatus ? null : state.statusCheck;
      // Confirmation belongs to the exact operation, not to its older snapshot.
      // Keep one bounded own-result record even when cleanup removed the target.
      const safetyOutcome = isSafetyOutcome ? Object.freeze({
        requestId: correlated.requestId, event: expectedEvent, code: ack.code,
        message: ack.message, reportId: ack.reportId, targetMatchId: correlated.targetMatchId,
        tone: ack.ok ? 'success' : 'error'
      }) : state.safetyOutcome;

      const retiredSnapshot = ack.snapshot?.state === 'MATCHED' && state.retiredMatchIds.includes(ack.snapshot.match?.matchId);
      if (retiredSnapshot && !isSafetyOutcome) {
        // A failed logout may receive an authoritative-looking status response
        // for the interrupted resource. Settle the response, retaining the fence.
        return bumpStale(state, {
          pendingIntent: nextPending,
          cleanupIntent: nextCleanup,
          statusCheck: nextStatusCheck,
          chat: isChatAck ? EMPTY_CHAT : reconcileChatWithSnapshot(state.chat, state.snapshot),
          resyncRequired: true
        });
      }

      // SERVICE_UNAVAILABLE with null snapshot reflects auth/socket uncertainty; never retain active match locally.
      if (ack.code === 'SERVICE_UNAVAILABLE' && ack.snapshot === null) {
        return Object.freeze({
          ...state,
          snapshot: state.snapshot?.state === 'MATCHED' ? null : state.snapshot,
          resyncRequired: true,
          pendingIntent: nextPending,
          cleanupIntent: nextCleanup,
          safetyOutcome,
          statusCheck: nextStatusCheck,
          recentMatch: null,
          chat: EMPTY_CHAT,
          notice: Object.freeze({
            code: ack.code,
            message: ack.message,
            tone: 'error',
            ...(isSafetyOutcome ? { event: expectedEvent } : {})
          })
        });
      }

      // STALE_EPOCH on a correlated mutation discards untrusted local state and triggers match:status resync.
      if ((matchesPending || matchesCleanup || matchesChat) && ack.code === 'STALE_EPOCH') {
        return Object.freeze({
          ...state,
          transport: 'authenticated',
          snapshot: null,
          awaitingInitialState: false,
          resyncRequired: true,
          pendingIntent: null,
          cleanupIntent: null,
          safetyOutcome: null,
          statusCheck: nextStatusCheck,
          recentMatch: null,
          retiredMatchIds: EMPTY_RETIRED_MATCH_IDS,
          chat: EMPTY_CHAT,
          cooldowns: EMPTY_COOLDOWNS,
          notice: Object.freeze({ code: 'STALE_EPOCH', message: ack.message, tone: 'warning' })
        });
      }

      let nextSnapshot = state.snapshot;
      let nextRecent = pruneRecentMatch(state.recentMatch, now);
      let nextRetired = state.retiredMatchIds;
      let reconciledPending = nextPending;
      let staleCounted = 0;
      let conflictDetected = state.metrics.epochConflictDetected;
      let nextTransport = state.transport;
      let nextAwaitingInitial = state.awaitingInitialState;
      let nextResyncRequired = matchesStatus && ack.code === 'STATE' ? false : state.resyncRequired;
      let epochChanged = false;

      if (ack.snapshot !== null) {
        const allowEpochChange = matchesStatus && ack.code === 'STATE';
        const evalResult = retiredSnapshot ? { accept: false, reason: 'retired_match' }
          : evaluateSnapshot(state.snapshot, ack.snapshot, { allowEpochChange });
        if (evalResult.accept) {
          nextSnapshot = ack.snapshot;
          nextTransport = 'ready';
          nextAwaitingInitial = false;
          epochChanged = Boolean(evalResult.epochChanged);
          if (epochChanged) {
            nextRecent = null;
            nextRetired = EMPTY_RETIRED_MATCH_IDS;
            reconciledPending = null;
          } else {
            nextRecent = reconcileRecentMatchWithSnapshot(nextRecent, nextSnapshot, now);
            nextRetired = retireSupersededMatchId(nextRetired, state.snapshot, nextSnapshot, state.recentMatch);
            reconciledPending = reconcilePendingIntentWithSnapshot(state, nextSnapshot, evalResult, nextPending);
          }
        } else {
          staleCounted = 1;
          if (evalResult.reason === 'conflicting_equal_revision') conflictDetected = true;
          if (evalResult.reason === 'foreign_epoch') nextResyncRequired = true;
        }
      }

      // A confirmed same-connection pre-ack Leave invalidates its pending Join
      // generation by contract B.2. It settles that superseded admission only;
      // safety writes and other foreground results are never inferred from it.
      const joinCancelled = matchesCleanup && ack.ok && expectedEvent === 'match:leave'
        && state.pendingIntent?.event === 'match:join'
        && state.cleanupIntent.payload.searchId === null && state.cleanupIntent.payload.matchId === null;
      const clearedPendingAfterEpochChange = epochChanged || joinCancelled ? null : reconciledPending;

      if (ack.ok && (ack.code === 'REPORTED' || ack.code === 'DUPLICATE_REPORT') && matchesPending && !epochChanged) {
        if (nextRecent && nextRecent.matchId === state.pendingIntent.targetMatchId) {
          nextRecent = Object.freeze({ ...nextRecent, reportId: ack.reportId });
        }
      }
      if (ack.ok && (ack.code === 'BLOCKED' || ack.code === 'BLOCK_ALREADY_EXISTS') && matchesPending && !epochChanged) {
        if (nextRecent && nextRecent.matchId === state.pendingIntent.targetMatchId) {
          nextRecent = Object.freeze({ ...nextRecent, blocked: true });
        }
      }

      let finalCooldowns = nextCooldowns;
      if (epochChanged) {
        finalCooldowns = EMPTY_COOLDOWNS;
      } else if (ack.code === 'SKIP_COOLDOWN') {
        finalCooldowns = Object.freeze({ ...finalCooldowns, skipUntil: now + ack.retryAfterMs });
      } else if (ack.code === 'RATE_LIMIT_EXCEEDED') {
        finalCooldowns = Object.freeze({ ...finalCooldowns, rateLimitedUntil: now + ack.retryAfterMs });
      } else if (ack.code === 'BUSY') {
        finalCooldowns = Object.freeze({ ...finalCooldowns, busyUntil: now + ack.retryAfterMs });
      }

      const reconciledChatBase = epochChanged ? EMPTY_CHAT : reconcileChatWithSnapshot(state.chat, nextSnapshot);
      const nextChat = isChatAck && !epochChanged
        ? (reconciledChatBase === EMPTY_CHAT
          ? EMPTY_CHAT
          : Object.freeze({
              ...reconciledChatBase,
              pendingSend: null,
              error: ack.ok ? null : Object.freeze({ code: ack.code, message: ack.message })
            }))
        : reconciledChatBase;

      return Object.freeze({
        ...state,
        transport: nextTransport,
        snapshot: nextSnapshot,
        awaitingInitialState: nextAwaitingInitial,
        resyncRequired: nextResyncRequired,
        pendingIntent: clearedPendingAfterEpochChange,
        cleanupIntent: epochChanged ? null : nextCleanup,
        safetyOutcome: epochChanged ? null : safetyOutcome,
        statusCheck: nextStatusCheck,
        recentMatch: nextRecent,
        retiredMatchIds: nextRetired,
        chat: nextChat,
        cooldowns: finalCooldowns,
        notice: (staleCounted && !epochChanged && !isSafetyOutcome) || (isChatAck && !epochChanged)
          ? state.notice
          : Object.freeze({
              code: ack.code,
              message: ack.message,
              tone: ack.ok ? 'success' : 'error',
              event: expectedEvent
            }),
        metrics: staleCounted || conflictDetected !== state.metrics.epochConflictDetected
          ? Object.freeze({
              ignoredStaleUpdates: state.metrics.ignoredStaleUpdates + staleCounted,
              epochConflictDetected: conflictDetected
            })
          : state.metrics
      });
    }

    case 'LOGOUT_REQUESTED': {
      // Logout initiation invalidates local private presentation immediately so HTTP 500 never restores it.
      return Object.freeze({
        ...state,
        loggingOut: true,
        snapshot: null,
        awaitingInitialState: false,
        resyncRequired: false,
        pendingIntent: null,
        cleanupIntent: null,
        safetyOutcome: null,
        statusCheck: null,
        recentMatch: null,
        retiredMatchIds: addRetiredMatchId(state.retiredMatchIds, state.snapshot?.match?.matchId),
        chat: EMPTY_CHAT,
        notice: clearSafetyNotice(state)
      });
    }

    case 'LOGOUT_SUCCEEDED': {
      return Object.freeze({
        ...createInitialMatchmakingState({ authStatus: 'anonymous' }),
        connectionGen: state.connectionGen + 1,
        notice: Object.freeze({ code: null, message: 'You have signed out.', tone: 'info' })
      });
    }

    case 'LOGOUT_FAILED': {
      // Preserve auth on HTTP 500, keep interrupted snapshot/private context cleared, and resync if connected.
      return Object.freeze({
        ...state,
        loggingOut: false,
        snapshot: null,
        resyncRequired: ['ready', 'authenticated'].includes(state.transport) ? true : state.resyncRequired,
        pendingIntent: null,
        cleanupIntent: null,
        safetyOutcome: null,
        statusCheck: null,
        recentMatch: null,
        retiredMatchIds: state.retiredMatchIds,
        chat: EMPTY_CHAT,
        notice: Object.freeze({
          code: 'LOGOUT_FAILED',
          message: typeof action.message === 'string' && action.message ? action.message : 'Could not sign out. Try again.',
          tone: 'error'
        })
      });
    }

    case 'TICK_NOW': {
      const nextRecent = pruneRecentMatch(state.recentMatch, now);
      const nextCooldowns = purgeExpiredCooldowns(state.cooldowns, now);
      if (nextRecent === state.recentMatch && nextCooldowns === state.cooldowns) return state;
      return Object.freeze({
        ...state,
        recentMatch: nextRecent,
        cooldowns: nextCooldowns
      });
    }

    default:
      return state;
  }
}
