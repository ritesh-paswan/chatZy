/**
 * Authoritative Phase 1 Socket.IO wire contract helpers and schema validators.
 * Mirrors backend `gateway-contract.js`, `gateway-policy.js`, and
 * `docs/phase1-socket-contract.md` without introducing transport or React state.
 */

export const CLIENT_EVENTS = Object.freeze([
  'match:join',
  'match:cancel',
  'match:skip',
  'match:leave',
  'match:status',
  'safety:block',
  'safety:report',
  'chat:send'
]);

export const SERVER_EVENTS = Object.freeze([
  'authenticated',
  'match:state',
  'match:queued',
  'match:found',
  'match:ended',
  'match:timeout',
  'safety:confirmed',
  'chat:message'
]);

export const MAX_CHAT_TEXT_LENGTH = 400;

export const REPORT_CATEGORIES = Object.freeze([
  'spam',
  'harassment',
  'hate_or_discrimination',
  'sexual_content',
  'threat_or_safety',
  'suspected_underage',
  'other'
]);

export const STATES = Object.freeze(['OFFLINE', 'IDLE', 'QUEUED', 'MATCHING', 'MATCHED']);
export const OWNERSHIP_MODES = Object.freeze(['none', 'self', 'other']);
export const AVAILABILITY_MODES = Object.freeze(['READY', 'RECOVERING', 'DRAINING']);
export const END_REASONS = Object.freeze([
  'left',
  'skipped',
  'partner_left',
  'service_error',
  'server_shutdown'
]);

export const CLIENT_ACK_WAIT_MS = 10_000;
export const SERVER_LEDGER_TTL_MS = 120_000;
export const REPORT_WINDOW_MS = 86_400_000;
export const MAX_PAYLOAD_BYTES = 2048;

export const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const PARTNER_KEYS = ['label', 'collegeEmailVerified', 'adultAttested'];
const SNAPSHOT_KEYS = ['epoch', 'revision', 'state', 'ownership', 'availability', 'search', 'match'];
const ACK_KEYS = ['requestId', 'ok', 'code', 'message', 'snapshot', 'reportId', 'retryAfterMs'];

const RETRY_AFTER_CODES = new Set(['BUSY', 'RATE_LIMIT_EXCEEDED', 'SKIP_COOLDOWN']);
const REPORT_ID_CODES = new Set(['REPORTED', 'DUPLICATE_REPORT']);
const FATAL_AUTH_CODES = new Set([
  'UNAUTHORIZED_SESSION',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'ACCOUNT_SUSPENDED',
  'ACCOUNT_INELIGIBLE'
]);
const TRANSIENT_RETRY_CODES = new Set(['BUSY', 'SERVICE_UNAVAILABLE']);

/** Complete 36 Section E acknowledgement definitions matching backend `gateway-contract.js`. */
export const ACK_DEFINITIONS = Object.freeze({
  JOINED: Object.freeze({ ok: true, message: 'Search started.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  ALREADY_QUEUED: Object.freeze({ ok: true, message: 'Search is already in progress.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  CANCELLED: Object.freeze({ ok: true, message: 'Search cancelled.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  ALREADY_CANCELLED: Object.freeze({ ok: true, message: 'Search cancelled.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  SKIPPED: Object.freeze({ ok: true, message: 'Previous match ended and a new search started.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  LEFT: Object.freeze({ ok: true, message: 'You have left.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  ALREADY_ENDED: Object.freeze({ ok: true, message: 'You have left.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  STATE: Object.freeze({ ok: true, message: 'Current state.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  BLOCKED: Object.freeze({ ok: true, message: 'Block saved.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  BLOCK_ALREADY_EXISTS: Object.freeze({ ok: true, message: 'Block saved.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  REPORTED: Object.freeze({ ok: true, message: 'Report received.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  DUPLICATE_REPORT: Object.freeze({ ok: true, message: 'Report received.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  MESSAGE_SENT: Object.freeze({ ok: true, message: 'Message sent.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  UNAUTHORIZED_SESSION: Object.freeze({ ok: false, message: 'Sign in again.', retryable: false, fatalAuth: true, requiresRetryAfterMs: false }),
  SESSION_REVOKED: Object.freeze({ ok: false, message: 'Sign in again.', retryable: false, fatalAuth: true, requiresRetryAfterMs: false }),
  SESSION_EXPIRED: Object.freeze({ ok: false, message: 'Sign in again.', retryable: false, fatalAuth: true, requiresRetryAfterMs: false }),
  ACCOUNT_SUSPENDED: Object.freeze({ ok: false, message: 'Account unavailable.', retryable: false, fatalAuth: true, requiresRetryAfterMs: false }),
  ACCOUNT_INELIGIBLE: Object.freeze({ ok: false, message: 'Account unavailable.', retryable: false, fatalAuth: true, requiresRetryAfterMs: false }),
  ORIGIN_NOT_ALLOWED: Object.freeze({ ok: false, message: 'Connection unavailable.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  INVALID_PAYLOAD: Object.freeze({ ok: false, message: 'Invalid request.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  INVALID_STATE: Object.freeze({ ok: false, message: 'Action unavailable.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  OWNERSHIP_CONFLICT: Object.freeze({ ok: false, message: 'Another connection controls matchmaking.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  ALREADY_MATCHED: Object.freeze({ ok: false, message: 'A match is active.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  MATCH_NOT_FOUND: Object.freeze({ ok: false, message: 'Match unavailable.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  STALE_MATCH: Object.freeze({ ok: false, message: 'Refresh match state.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  STALE_SEARCH: Object.freeze({ ok: false, message: 'Refresh search state.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  STALE_EPOCH: Object.freeze({ ok: false, message: 'Refresh connection state.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  QUEUE_FULL: Object.freeze({ ok: false, message: 'Search capacity reached.', retryable: true, fatalAuth: false, requiresRetryAfterMs: false }),
  RATE_LIMIT_EXCEEDED: Object.freeze({ ok: false, message: 'Retry later.', retryable: true, fatalAuth: false, requiresRetryAfterMs: true }),
  SKIP_COOLDOWN: Object.freeze({ ok: false, message: 'Wait before skipping again.', retryable: true, fatalAuth: false, requiresRetryAfterMs: true }),
  SEARCH_TIMEOUT: Object.freeze({ ok: false, message: 'Search deadline expired.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  BLOCK_NOT_PERMITTED: Object.freeze({ ok: false, message: 'Action unavailable.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  BLOCK_LIMIT_REACHED: Object.freeze({ ok: false, message: 'Block capacity reached.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  REPORT_NOT_PERMITTED: Object.freeze({ ok: false, message: 'Action unavailable.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  REQUEST_ID_REUSED: Object.freeze({ ok: false, message: 'Invalid request identifier.', retryable: false, fatalAuth: false, requiresRetryAfterMs: false }),
  BUSY: Object.freeze({ ok: false, message: 'Temporarily busy.', retryable: true, fatalAuth: false, requiresRetryAfterMs: true }),
  SERVICE_UNAVAILABLE: Object.freeze({ ok: false, message: 'Temporarily unavailable.', retryable: true, fatalAuth: false, requiresRetryAfterMs: false })
});

export const ACK_CODES = Object.freeze(Object.keys(ACK_DEFINITIONS));

const utf8Encoder = new TextEncoder();

function failProtocol(message) {
  const error = new Error(message);
  error.code = 'INVALID_PROTOCOL_DATA';
  return error;
}

export function isPlainExactObject(value, keys) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== keys.length) return false;
  for (const key of ownKeys) {
    if (typeof key !== 'string' || !keys.includes(key)) return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value')) return false;
  }
  return keys.every(key => Object.hasOwn(value, key));
}

export function isUuidV4(value) {
  return typeof value === 'string' && UUID_V4_PATTERN.test(value);
}

export function assertUuidV4(value, label = 'uuid') {
  if (!isUuidV4(value)) throw failProtocol(`Invalid ${label}: expected lowercase UUIDv4.`);
  return value;
}

export function isNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function assertNonNegativeInt(value, label = 'integer') {
  if (!isNonNegativeInt(value)) throw failProtocol(`Invalid ${label}: expected nonnegative safe integer.`);
  return value;
}

export function normalizeChatText(value) {
  if (typeof value !== 'string') throw failProtocol('Invalid chat message text.');
  const normalized = value.replace(/\r\n?/g, '\n');
  if (/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/.test(normalized)) {
    throw failProtocol('Chat message contains unsupported control characters.');
  }
  const trimmed = normalized.trim();
  if (!trimmed.length || trimmed.length > MAX_CHAT_TEXT_LENGTH) {
    throw failProtocol(`Chat message must be between 1 and ${MAX_CHAT_TEXT_LENGTH} characters.`);
  }
  return trimmed;
}

export function payloadByteLength(value) {
  return utf8Encoder.encode(JSON.stringify(value)).length;
}

/** Generate a lowercase UUIDv4 using Web Crypto CSPRNG (never Math.random). */
export function createRequestId(cryptoProvider = globalThis.crypto) {
  if (cryptoProvider && typeof cryptoProvider.randomUUID === 'function') {
    return cryptoProvider.randomUUID().toLowerCase();
  }
  if (cryptoProvider && typeof cryptoProvider.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoProvider.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw failProtocol('Cryptographically secure random UUID generator is unavailable.');
}

/** Validate and clone a server-projected matchmaking snapshot per Section B.1. */
export function parseSnapshot(value) {
  if (!isPlainExactObject(value, SNAPSHOT_KEYS)) throw failProtocol('Invalid snapshot shape.');
  const epoch = assertUuidV4(value.epoch, 'snapshot.epoch');
  const revision = assertNonNegativeInt(value.revision, 'snapshot.revision');
  if (!STATES.includes(value.state)) throw failProtocol('Invalid snapshot.state.');
  if (!OWNERSHIP_MODES.includes(value.ownership)) throw failProtocol('Invalid snapshot.ownership.');
  if (!AVAILABILITY_MODES.includes(value.availability)) throw failProtocol('Invalid snapshot.availability.');

  let search = null;
  if (value.search !== null) {
    if (!isPlainExactObject(value.search, ['searchId', 'deadlineAt'])) throw failProtocol('Invalid snapshot.search.');
    search = Object.freeze({
      searchId: assertUuidV4(value.search.searchId, 'snapshot.search.searchId'),
      deadlineAt: assertNonNegativeInt(value.search.deadlineAt, 'snapshot.search.deadlineAt')
    });
  }

  let match = null;
  if (value.match !== null) {
    if (!isPlainExactObject(value.match, ['matchId', 'mode', 'partner'])) throw failProtocol('Invalid snapshot.match.');
    if (!isPlainExactObject(value.match.partner, PARTNER_KEYS)) throw failProtocol('Invalid snapshot.match.partner.');
    const partner = value.match.partner;
    if (value.match.mode !== 'text' || partner.label !== 'Verified partner' || partner.collegeEmailVerified !== true || partner.adultAttested !== true) {
      throw failProtocol('Invalid partner projection.');
    }
    match = Object.freeze({
      matchId: assertUuidV4(value.match.matchId, 'snapshot.match.matchId'),
      mode: 'text',
      partner: Object.freeze({
        label: 'Verified partner',
        collegeEmailVerified: true,
        adultAttested: true
      })
    });
  }

  if (value.ownership !== 'self' && (search !== null || match !== null)) {
    throw failProtocol('Non-owner snapshot must redact search and match.');
  }
  if (value.ownership === 'self' && ['QUEUED', 'MATCHING'].includes(value.state) && search === null) {
    throw failProtocol('Self QUEUED/MATCHING snapshot must include search.');
  }
  if (value.ownership === 'self' && value.state === 'MATCHED' && match === null) {
    throw failProtocol('Self MATCHED snapshot must include match.');
  }
  if (!['QUEUED', 'MATCHING'].includes(value.state) && search !== null) {
    throw failProtocol('search must be null outside QUEUED/MATCHING.');
  }
  if (value.state !== 'MATCHED' && match !== null) {
    throw failProtocol('match must be null outside MATCHED.');
  }
  if (['QUEUED', 'MATCHING', 'MATCHED'].includes(value.state) && value.ownership === 'none') {
    throw failProtocol('Active state cannot have ownership none.');
  }
  if (value.state === 'OFFLINE' && value.ownership !== 'none') {
    throw failProtocol('OFFLINE state must have ownership none.');
  }

  return Object.freeze({
    epoch,
    revision,
    state: value.state,
    ownership: value.ownership,
    availability: value.availability,
    search,
    match
  });
}

export function snapshotsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.epoch === b.epoch
    && a.revision === b.revision
    && a.state === b.state
    && a.ownership === b.ownership
    && a.availability === b.availability
    && (a.search === null ? b.search === null : b.search !== null && a.search.searchId === b.search.searchId && a.search.deadlineAt === b.search.deadlineAt)
    && (a.match === null ? b.match === null : b.match !== null && a.match.matchId === b.match.matchId && a.match.mode === b.match.mode);
}

/** Validate and normalize a Section D acknowledgement envelope. */
export function parseAcknowledgement(value) {
  if (!isPlainExactObject(value, ACK_KEYS)) throw failProtocol('Invalid acknowledgement envelope.');
  if (typeof value.ok !== 'boolean') throw failProtocol('Invalid acknowledgement.ok.');
  if (typeof value.code !== 'string' || !Object.hasOwn(ACK_DEFINITIONS, value.code)) {
    throw failProtocol(`Unknown acknowledgement code: ${String(value.code)}`);
  }
  const meta = ACK_DEFINITIONS[value.code];
  if (value.ok !== meta.ok) throw failProtocol(`Mismatched ok flag for acknowledgement ${value.code}.`);
  if (value.requestId !== null && !isUuidV4(value.requestId)) throw failProtocol('Invalid acknowledgement.requestId.');
  if (typeof value.message !== 'string' || !value.message) throw failProtocol('Invalid acknowledgement.message.');

  const snapshot = value.snapshot === null ? null : parseSnapshot(value.snapshot);

  if (REPORT_ID_CODES.has(value.code)) {
    assertUuidV4(value.reportId, 'acknowledgement.reportId');
  } else if (value.reportId !== null) {
    throw failProtocol('Non-report acknowledgement must have null reportId.');
  }

  if (RETRY_AFTER_CODES.has(value.code)) {
    assertNonNegativeInt(value.retryAfterMs, 'acknowledgement.retryAfterMs');
  } else if (value.retryAfterMs !== null) {
    throw failProtocol('Unexpected retryAfterMs on acknowledgement.');
  }

  return Object.freeze({
    requestId: value.requestId,
    ok: value.ok,
    code: value.code,
    message: meta.message,
    snapshot,
    reportId: value.reportId,
    retryAfterMs: value.retryAfterMs
  });
}

export function classifyAckCode(code) {
  if (typeof code !== 'string' || !Object.hasOwn(ACK_DEFINITIONS, code)) return null;
  const meta = ACK_DEFINITIONS[code];
  return Object.freeze({
    code,
    ok: meta.ok,
    message: meta.message,
    fatalAuth: FATAL_AUTH_CODES.has(code),
    originDenied: code === 'ORIGIN_NOT_ALLOWED',
    transient: TRANSIENT_RETRY_CODES.has(code),
    retryable: meta.retryable,
    requiresRetryAfterMs: meta.requiresRetryAfterMs
  });
}

/** Validate an incoming Socket.IO server event matching `outbound()` and Phase 0 `authenticated`. */
export function parseServerEvent(event, payload) {
  if (!SERVER_EVENTS.includes(event)) throw failProtocol(`Unsupported server event: ${String(event)}`);

  if (event === 'authenticated') {
    if (!isPlainExactObject(payload, ['userId']) || typeof payload.userId !== 'string' || !payload.userId || payload.userId.length > 64) {
      throw failProtocol('Invalid authenticated payload.');
    }
    return Object.freeze({ event, userId: payload.userId });
  }

  if (event === 'match:state') {
    if (!isPlainExactObject(payload, ['snapshot'])) throw failProtocol('Invalid match:state payload.');
    const snapshot = parseSnapshot(payload.snapshot);
    const normalized = Object.freeze({ snapshot });
    if (payloadByteLength(normalized) > MAX_PAYLOAD_BYTES) throw failProtocol('Server event exceeds byte limit.');
    return Object.freeze({ event, payload: normalized });
  }

  if (event === 'match:queued') {
    if (!isPlainExactObject(payload, ['searchId', 'deadlineAt', 'snapshot'])) throw failProtocol('Invalid match:queued payload.');
    const snapshot = parseSnapshot(payload.snapshot);
    const searchId = assertUuidV4(payload.searchId, 'match:queued.searchId');
    const deadlineAt = assertNonNegativeInt(payload.deadlineAt, 'match:queued.deadlineAt');
    if (snapshot.state !== 'QUEUED' || snapshot.ownership !== 'self' || snapshot.search?.searchId !== searchId || snapshot.search?.deadlineAt !== deadlineAt) {
      throw failProtocol('Inconsistent match:queued snapshot.');
    }
    const normalized = Object.freeze({ searchId, deadlineAt, snapshot });
    if (payloadByteLength(normalized) > MAX_PAYLOAD_BYTES) throw failProtocol('Server event exceeds byte limit.');
    return Object.freeze({ event, payload: normalized });
  }

  if (event === 'match:found') {
    if (!isPlainExactObject(payload, ['matchId', 'mode', 'partner', 'snapshot'])) throw failProtocol('Invalid match:found payload.');
    const snapshot = parseSnapshot(payload.snapshot);
    const matchId = assertUuidV4(payload.matchId, 'match:found.matchId');
    if (payload.mode !== 'text' || !isPlainExactObject(payload.partner, PARTNER_KEYS)) throw failProtocol('Invalid match:found partner.');
    if (snapshot.state !== 'MATCHED' || snapshot.ownership !== 'self' || snapshot.match?.matchId !== matchId) {
      throw failProtocol('Inconsistent match:found snapshot.');
    }
    for (const k of PARTNER_KEYS) {
      if (payload.partner[k] !== snapshot.match.partner[k]) throw failProtocol('Mismatched partner details.');
    }
    const normalized = Object.freeze({ matchId, mode: 'text', partner: snapshot.match.partner, snapshot });
    if (payloadByteLength(normalized) > MAX_PAYLOAD_BYTES) throw failProtocol('Server event exceeds byte limit.');
    return Object.freeze({ event, payload: normalized });
  }

  if (event === 'match:ended') {
    if (!isPlainExactObject(payload, ['matchId', 'reason', 'endedAt', 'reportWindowEndsAt', 'snapshot'])) {
      throw failProtocol('Invalid match:ended payload.');
    }
    const snapshot = parseSnapshot(payload.snapshot);
    const matchId = assertUuidV4(payload.matchId, 'match:ended.matchId');
    if (!END_REASONS.includes(payload.reason)) throw failProtocol('Invalid match:ended reason.');
    const endedAt = assertNonNegativeInt(payload.endedAt, 'match:ended.endedAt');
    const reportWindowEndsAt = assertNonNegativeInt(payload.reportWindowEndsAt, 'match:ended.reportWindowEndsAt');
    if (reportWindowEndsAt !== endedAt + REPORT_WINDOW_MS || snapshot.ownership === 'other') {
      throw failProtocol('Inconsistent match:ended metadata.');
    }
    const normalized = Object.freeze({ matchId, reason: payload.reason, endedAt, reportWindowEndsAt, snapshot });
    if (payloadByteLength(normalized) > MAX_PAYLOAD_BYTES) throw failProtocol('Server event exceeds byte limit.');
    return Object.freeze({ event, payload: normalized });
  }

  if (event === 'match:timeout') {
    if (!isPlainExactObject(payload, ['searchId', 'code', 'snapshot'])) throw failProtocol('Invalid match:timeout payload.');
    const snapshot = parseSnapshot(payload.snapshot);
    const searchId = assertUuidV4(payload.searchId, 'match:timeout.searchId');
    if (payload.code !== 'SEARCH_TIMEOUT' || snapshot.ownership === 'other') {
      throw failProtocol('Inconsistent match:timeout metadata.');
    }
    const normalized = Object.freeze({ searchId, code: 'SEARCH_TIMEOUT', snapshot });
    if (payloadByteLength(normalized) > MAX_PAYLOAD_BYTES) throw failProtocol('Server event exceeds byte limit.');
    return Object.freeze({ event, payload: normalized });
  }

  if (event === 'chat:message') {
    if (!isPlainExactObject(payload, ['messageId', 'matchId', 'sender', 'text', 'sentAt'])) {
      throw failProtocol('Invalid chat:message payload.');
    }
    const messageId = assertUuidV4(payload.messageId, 'chat:message.messageId');
    const matchId = assertUuidV4(payload.matchId, 'chat:message.matchId');
    if (!['self', 'partner'].includes(payload.sender)) {
      throw failProtocol('Invalid chat:message.sender.');
    }
    const text = normalizeChatText(payload.text);
    const sentAt = assertNonNegativeInt(payload.sentAt, 'chat:message.sentAt');
    const normalized = Object.freeze({ messageId, matchId, sender: payload.sender, text, sentAt });
    if (payloadByteLength(normalized) > MAX_PAYLOAD_BYTES) throw failProtocol('Server event exceeds byte limit.');
    return Object.freeze({ event, payload: normalized });
  }

  // safety:confirmed
  if (!isPlainExactObject(payload, ['requestId', 'action', 'matchId', 'result', 'reportId', 'snapshot'])) {
    throw failProtocol('Invalid safety:confirmed payload.');
  }
  const snapshot = parseSnapshot(payload.snapshot);
  const requestId = assertUuidV4(payload.requestId, 'safety:confirmed.requestId');
  const matchId = assertUuidV4(payload.matchId, 'safety:confirmed.matchId');
  if (!['block', 'report'].includes(payload.action) || !['created', 'already_exists'].includes(payload.result) || snapshot.ownership === 'other') {
    throw failProtocol('Invalid safety:confirmed action/result.');
  }
  if (payload.action === 'report') assertUuidV4(payload.reportId, 'safety:confirmed.reportId');
  else if (payload.reportId !== null) throw failProtocol('Block confirmation must have null reportId.');

  const normalized = Object.freeze({
    requestId,
    action: payload.action,
    matchId,
    result: payload.result,
    reportId: payload.reportId,
    snapshot
  });
  if (payloadByteLength(normalized) > MAX_PAYLOAD_BYTES) throw failProtocol('Server event exceeds byte limit.');
  return Object.freeze({ event, payload: normalized });
}

const REQUEST_PARAMS_ALLOWED = Object.freeze({
  'match:join': ['requestId', 'epoch', 'knownRevision'],
  'match:cancel': ['requestId', 'epoch', 'knownRevision', 'searchId'],
  'match:skip': ['requestId', 'epoch', 'knownRevision', 'matchId'],
  'match:leave': ['requestId', 'epoch', 'knownRevision', 'searchId', 'matchId'],
  'match:status': ['requestId', 'epoch'],
  'safety:block': ['requestId', 'epoch', 'knownRevision', 'matchId'],
  'safety:report': ['requestId', 'epoch', 'knownRevision', 'matchId', 'category'],
  'chat:send': ['requestId', 'epoch', 'knownRevision', 'matchId', 'text']
});

/** Build a frozen, schema-verified client event envelope with zero identity/room fields. */
export function buildClientRequest(event, params = {}, { generateRequestId = () => createRequestId() } = {}) {
  if (!CLIENT_EVENTS.includes(event)) throw failProtocol(`Unsupported client event: ${String(event)}`);
  if (!params || typeof params !== 'object' || Object.getPrototypeOf(params) !== Object.prototype) {
    throw failProtocol('Request parameters must be a plain object.');
  }
  const allowedKeys = REQUEST_PARAMS_ALLOWED[event];
  for (const key of Reflect.ownKeys(params)) {
    if (typeof key !== 'string' || !allowedKeys.includes(key)) {
      throw failProtocol(`Unsupported request field: ${String(key)}`);
    }
    const desc = Object.getOwnPropertyDescriptor(params, key);
    if (!desc || !desc.enumerable || !Object.hasOwn(desc, 'value')) {
      throw failProtocol(`Invalid descriptor on field: ${key}`);
    }
  }

  const requestId = params.requestId === undefined
    ? assertUuidV4(generateRequestId(), 'generated requestId')
    : assertUuidV4(params.requestId, 'requestId');

  let payload;
  if (event === 'match:status') {
    const epoch = params.epoch === undefined || params.epoch === null ? null : assertUuidV4(params.epoch, 'epoch');
    payload = { requestId, epoch };
  } else {
    const epoch = assertUuidV4(params.epoch, 'epoch');
    const knownRevision = assertNonNegativeInt(params.knownRevision, 'knownRevision');
    if (event === 'match:join') {
      payload = { requestId, epoch, knownRevision };
    } else if (event === 'match:cancel') {
      payload = { requestId, epoch, knownRevision, searchId: assertUuidV4(params.searchId, 'searchId') };
    } else if (event === 'match:skip' || event === 'safety:block') {
      payload = { requestId, epoch, knownRevision, matchId: assertUuidV4(params.matchId, 'matchId') };
    } else if (event === 'match:leave') {
      const searchId = params.searchId === undefined || params.searchId === null ? null : assertUuidV4(params.searchId, 'searchId');
      const matchId = params.matchId === undefined || params.matchId === null ? null : assertUuidV4(params.matchId, 'matchId');
      if (searchId !== null && matchId !== null) {
        throw failProtocol('match:leave cannot specify both searchId and matchId.');
      }
      payload = { requestId, epoch, knownRevision, searchId, matchId };
    } else if (event === 'chat:send') {
      payload = {
        requestId,
        epoch,
        knownRevision,
        matchId: assertUuidV4(params.matchId, 'matchId'),
        text: normalizeChatText(params.text)
      };
    } else {
      if (!REPORT_CATEGORIES.includes(params.category)) throw failProtocol('Invalid safety:report category.');
      payload = {
        requestId,
        epoch,
        knownRevision,
        matchId: assertUuidV4(params.matchId, 'matchId'),
        category: params.category
      };
    }
  }

  if (payloadByteLength(payload) > MAX_PAYLOAD_BYTES) {
    throw failProtocol('Outbound request exceeds 2048 UTF-8 bytes.');
  }
  return Object.freeze({ event, payload: Object.freeze(payload) });
}

/** Classify GET /api/health to detect disabled Phase 0 server vs Phase 1 runtime. */
export function classifyHealthResponse(body) {
  if (!body || typeof body !== 'object' || Object.getPrototypeOf(body) !== Object.prototype) {
    return Object.freeze({ reachable: false, enabled: null, availability: null });
  }
  if (body.ok !== true || body.service !== 'chatzy-api') {
    return Object.freeze({ reachable: false, enabled: null, availability: null });
  }
  if (!Object.hasOwn(body, 'availability') || body.availability === undefined) {
    return Object.freeze({ reachable: true, enabled: false, availability: null });
  }
  if (AVAILABILITY_MODES.includes(body.availability)) {
    return Object.freeze({ reachable: true, enabled: true, availability: body.availability });
  }
  return Object.freeze({ reachable: false, enabled: null, availability: null });
}
