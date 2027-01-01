import { CATEGORIES, UUID, exactObject, integer, uuid, fail } from './validation.js';

export const CLIENT_EVENTS = Object.freeze(['match:join', 'match:cancel', 'match:skip', 'match:leave', 'match:status', 'safety:block', 'safety:report', 'chat:send']);
const common = ['requestId', 'epoch', 'knownRevision'];
export function requestReference(value) {
  try { const descriptor = value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'requestId') : null;
    return typeof descriptor?.value === 'string' && UUID.test(descriptor.value) ? descriptor.value : null;
  } catch { return null; }
}
export const MAX_CHAT_TEXT_LENGTH = 400;

export function normalizeChatText(value) {
  if (typeof value !== 'string') fail('INVALID_PAYLOAD');
  const normalized = value.replace(/\r\n?/g, '\n');
  if (/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/.test(normalized)) fail('INVALID_PAYLOAD');
  const trimmed = normalized.trim();
  if (!trimmed.length || trimmed.length > MAX_CHAT_TEXT_LENGTH) fail('INVALID_PAYLOAD');
  return trimmed;
}

export function parseEvent(event, value, ack) {
  if (!CLIENT_EVENTS.includes(event)) fail('INVALID_PAYLOAD');
  if (event !== 'match:status' && typeof ack !== 'function') fail('INVALID_PAYLOAD');
  const extra = event === 'match:cancel' ? ['searchId'] : event === 'match:leave' ? ['searchId', 'matchId'] : ['match:skip', 'safety:block'].includes(event) ? ['matchId'] : event === 'safety:report' ? ['matchId', 'category'] : event === 'chat:send' ? ['matchId', 'text'] : [];
  exactObject(value, event === 'match:status' ? ['requestId', 'epoch'] : [...common, ...extra]);
  // Disallow accessors, symbols and non-JSON own properties in direct adapters as
  // well as on the actual JSON transport. No getter is evaluated by validation.
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !d.enumerable || !Object.hasOwn(d, 'value')) fail('INVALID_PAYLOAD');
  }
  uuid(value.requestId);
  if (event === 'match:status' && value.epoch === null) {} else uuid(value.epoch);
  if (event !== 'match:status') integer(value.knownRevision);
  for (const key of extra) {
    if (key === 'category') { if (!CATEGORIES.includes(value.category)) fail('INVALID_PAYLOAD'); }
    else if (key === 'text') { normalizeChatText(value.text); }
    else if (event === 'match:leave' && value[key] === null) {} else uuid(value[key]);
  }
  if (event === 'match:leave' && value.searchId !== null && value.matchId !== null) fail('INVALID_PAYLOAD');
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 2048) fail('INVALID_PAYLOAD');
  return Object.freeze({ ...value, ...(event === 'chat:send' ? { text: normalizeChatText(value.text) } : {}) });
}
const messages = Object.freeze({
  JOINED: 'Search started.', ALREADY_QUEUED: 'Search is already in progress.', CANCELLED: 'Search cancelled.', ALREADY_CANCELLED: 'Search cancelled.',
  SKIPPED: 'Previous match ended and a new search started.', LEFT: 'You have left.', ALREADY_ENDED: 'You have left.', STATE: 'Current state.',
  BLOCKED: 'Block saved.', BLOCK_ALREADY_EXISTS: 'Block saved.', REPORTED: 'Report received.', DUPLICATE_REPORT: 'Report received.',
  MESSAGE_SENT: 'Message sent.',
  UNAUTHORIZED_SESSION: 'Sign in again.', SESSION_REVOKED: 'Sign in again.', SESSION_EXPIRED: 'Sign in again.',
  ACCOUNT_SUSPENDED: 'Account unavailable.', ACCOUNT_INELIGIBLE: 'Account unavailable.', ORIGIN_NOT_ALLOWED: 'Connection unavailable.',
  INVALID_PAYLOAD: 'Invalid request.', INVALID_STATE: 'Action unavailable.', OWNERSHIP_CONFLICT: 'Another connection controls matchmaking.', ALREADY_MATCHED: 'A match is active.',
  MATCH_NOT_FOUND: 'Match unavailable.', STALE_MATCH: 'Refresh match state.', STALE_SEARCH: 'Refresh search state.', STALE_EPOCH: 'Refresh connection state.',
  QUEUE_FULL: 'Search capacity reached.', RATE_LIMIT_EXCEEDED: 'Retry later.', SKIP_COOLDOWN: 'Wait before skipping again.', SEARCH_TIMEOUT: 'Search deadline expired.',
  BLOCK_NOT_PERMITTED: 'Action unavailable.', BLOCK_LIMIT_REACHED: 'Block capacity reached.', REPORT_NOT_PERMITTED: 'Action unavailable.',
  REQUEST_ID_REUSED: 'Invalid request identifier.', BUSY: 'Temporarily busy.', SERVICE_UNAVAILABLE: 'Temporarily unavailable.'
});
const success = new Set(['JOINED', 'ALREADY_QUEUED', 'CANCELLED', 'ALREADY_CANCELLED', 'SKIPPED', 'LEFT', 'ALREADY_ENDED', 'STATE', 'BLOCKED', 'BLOCK_ALREADY_EXISTS', 'REPORTED', 'DUPLICATE_REPORT', 'MESSAGE_SENT']);
export function safeSnapshot(value) {
  exactObject(value, ['epoch', 'revision', 'state', 'ownership', 'availability', 'search', 'match']);
  uuid(value.epoch); integer(value.revision);
  if (!['OFFLINE', 'IDLE', 'QUEUED', 'MATCHING', 'MATCHED'].includes(value.state) || !['none', 'self', 'other'].includes(value.ownership) || !['READY', 'RECOVERING', 'DRAINING'].includes(value.availability)) fail('INVALID_PAYLOAD');
  if (value.search !== null) { exactObject(value.search, ['searchId', 'deadlineAt']); uuid(value.search.searchId); integer(value.search.deadlineAt); if (value.ownership !== 'self' || !['QUEUED', 'MATCHING'].includes(value.state)) fail('INVALID_PAYLOAD'); }
  if (value.match !== null) {
    exactObject(value.match, ['matchId', 'mode', 'partner']); uuid(value.match.matchId);
    exactObject(value.match.partner, ['label', 'collegeEmailVerified', 'adultAttested']);
    if (value.ownership !== 'self' || value.state !== 'MATCHED' || value.match.mode !== 'text' || value.match.partner.label !== 'Verified partner' || value.match.partner.collegeEmailVerified !== true || value.match.partner.adultAttested !== true) fail('INVALID_PAYLOAD');
  }
  if (value.ownership !== 'self' && (value.search !== null || value.match !== null)) fail('INVALID_PAYLOAD');
  if (value.ownership === 'self' && ['QUEUED', 'MATCHING'].includes(value.state) && value.search === null ||
      value.ownership === 'self' && value.state === 'MATCHED' && value.match === null ||
      !['QUEUED', 'MATCHING'].includes(value.state) && value.search !== null || value.state !== 'MATCHED' && value.match !== null) fail('INVALID_PAYLOAD');
  if (['QUEUED', 'MATCHING', 'MATCHED'].includes(value.state) && value.ownership === 'none' || value.state === 'OFFLINE' && value.ownership !== 'none') fail('INVALID_PAYLOAD');
  return { epoch: value.epoch, revision: value.revision, state: value.state, ownership: value.ownership, availability: value.availability,
    search: value.search === null ? null : { searchId: value.search.searchId, deadlineAt: value.search.deadlineAt },
    match: value.match === null ? null : { matchId: value.match.matchId, mode: 'text', partner: { label: 'Verified partner', collegeEmailVerified: true, adultAttested: true } } };
}
export function acknowledgement(requestId, code, { snapshot = null, reportId = null, retryAfterMs = null } = {}) {
  if (!Object.hasOwn(messages, code)) code = 'SERVICE_UNAVAILABLE';
  if (snapshot !== null) snapshot = safeSnapshot(snapshot);
  if (!['REPORTED', 'DUPLICATE_REPORT'].includes(code)) reportId = null;
  else if (reportId === null) fail('INVALID_PAYLOAD');
  if (reportId !== null) uuid(reportId);
  retryAfterMs = ['BUSY', 'RATE_LIMIT_EXCEEDED', 'SKIP_COOLDOWN'].includes(code) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(Number.isFinite(retryAfterMs) ? retryAfterMs : code === 'SKIP_COOLDOWN' ? 2000 : 250))) : null;
  return { requestId: typeof requestId === 'string' && UUID.test(requestId) ? requestId : null, ok: success.has(code), code, message: messages[code], snapshot, reportId, retryAfterMs };
}
export function outbound(event, payload) {
  const keys = {
    'match:state': ['snapshot'], 'match:queued': ['searchId', 'deadlineAt', 'snapshot'], 'match:found': ['matchId', 'mode', 'partner', 'snapshot'],
    'match:ended': ['matchId', 'reason', 'endedAt', 'reportWindowEndsAt', 'snapshot'], 'match:timeout': ['searchId', 'code', 'snapshot'],
    'safety:confirmed': ['requestId', 'action', 'matchId', 'result', 'reportId', 'snapshot'],
    'chat:message': ['messageId', 'matchId', 'sender', 'text', 'sentAt']
  };
  if (!Object.hasOwn(keys, event)) fail('INVALID_PAYLOAD'); exactObject(payload, keys[event]);
  if (event === 'chat:message') {
    uuid(payload.messageId); uuid(payload.matchId);
    if (!['self', 'partner'].includes(payload.sender)) fail('INVALID_PAYLOAD');
    const text = normalizeChatText(payload.text);
    integer(payload.sentAt);
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 2048) fail('INVALID_PAYLOAD');
    return { ...structuredClone(payload), text };
  }
  const snapshot = safeSnapshot(payload.snapshot);
  if (event === 'match:queued' && (snapshot.state !== 'QUEUED' || payload.searchId !== snapshot.search?.searchId || payload.deadlineAt !== snapshot.search?.deadlineAt)) fail('INVALID_PAYLOAD');
  if (event === 'match:found') {
    exactObject(payload.partner, ['label', 'collegeEmailVerified', 'adultAttested']);
    if (snapshot.state !== 'MATCHED' || payload.matchId !== snapshot.match?.matchId || payload.mode !== 'text' || Object.keys(payload.partner).some(key => payload.partner[key] !== snapshot.match?.partner[key])) fail('INVALID_PAYLOAD');
  }
  if (event === 'match:ended') { uuid(payload.matchId); integer(payload.endedAt); integer(payload.reportWindowEndsAt); if (!['left', 'skipped', 'partner_left', 'service_error', 'server_shutdown'].includes(payload.reason) || payload.reportWindowEndsAt !== payload.endedAt + 86400000) fail('INVALID_PAYLOAD'); }
  if (event === 'match:timeout') { uuid(payload.searchId); if (payload.code !== 'SEARCH_TIMEOUT') fail('INVALID_PAYLOAD'); }
  if (event === 'safety:confirmed') { uuid(payload.requestId); uuid(payload.matchId); if (!['block', 'report'].includes(payload.action) || !['created', 'already_exists'].includes(payload.result)) fail('INVALID_PAYLOAD'); if (payload.action === 'report') uuid(payload.reportId); else if (payload.reportId !== null) fail('INVALID_PAYLOAD'); }
  if (event !== 'match:state' && snapshot.ownership === 'other') fail('INVALID_PAYLOAD');
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 2048) fail('INVALID_PAYLOAD');
  return { ...structuredClone(payload), snapshot, ...(event === 'match:found' ? { partner: snapshot.match.partner } : {}) };
}
