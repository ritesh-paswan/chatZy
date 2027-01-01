import { assertNonNegativeInt, assertUuidV4, createRequestId, isPlainExactObject, isUuidV4 } from './protocol.js';

export const CALL_STATES = Object.freeze([
  'IDLE',
  'OUTGOING',
  'INCOMING',
  'CONNECTING',
  'CONNECTED',
  'ENDING',
  'ENDED',
  'FAILED'
]);

export const CALL_CLIENT_EVENTS = Object.freeze([
  'call:invite',
  'call:accept',
  'call:reject',
  'call:offer',
  'call:answer',
  'call:ice',
  'call:end'
]);

export const CALL_SERVER_EVENTS = Object.freeze([
  'call:incoming',
  'call:accepted',
  'call:rejected',
  'call:offer',
  'call:answer',
  'call:ice',
  'call:ended'
]);

export const CALL_MEDIA_TYPES = Object.freeze(['audio', 'video']);
export const CALL_REJECT_REASONS = Object.freeze(['declined', 'busy', 'unsupported', 'permission_denied']);
export const CALL_END_REASONS = Object.freeze(['hangup', 'cancel', 'failed', 'timeout', 'disconnect']);

export const MAX_SDP_LENGTH = 12288;
export const MAX_SDP_PAYLOAD_BYTES = 16384;
export const MAX_ICE_CANDIDATE_LENGTH = 1024;
export const MAX_ICE_MID_LENGTH = 64;
export const MAX_ICE_PAYLOAD_BYTES = 2048;
export const MAX_CONTROL_PAYLOAD_BYTES = 1024;
export const MAX_ICE_CANDIDATES_PER_CALL = 12;
export const MAX_HOST_ICE_CANDIDATES_PER_CALL = 8;
export const MAX_HOST_TCP_ICE_CANDIDATES_PER_CALL = 2;
export const MAX_REMOTE_ICE_BUFFER = 32;
export const DEFAULT_CALL_RING_TIMEOUT_MS = 45000;

/**
 * Extract candidate type (`host`, `srflx`, `prflx`, `relay`) and transport protocol (`udp`, `tcp`)
 * without exposing or logging raw candidate IP/port strings.
 */
export function parseIceCandidateMeta(candidate) {
  const raw = typeof candidate?.candidate === 'string' ? candidate.candidate : '';
  const tokens = raw.trim().split(/\s+/);
  let candidateType = typeof candidate?.type === 'string' && candidate.type ? candidate.type.toLowerCase() : null;
  let protocol = typeof candidate?.protocol === 'string' && candidate.protocol ? candidate.protocol.toLowerCase() : null;
  if (!protocol && tokens.length >= 3 && tokens[2]) {
    protocol = tokens[2].toLowerCase();
  }
  if (!candidateType) {
    const typIdx = tokens.indexOf('typ');
    if (typIdx >= 0 && tokens[typIdx + 1]) {
      candidateType = tokens[typIdx + 1].toLowerCase();
    }
  }
  return Object.freeze({
    candidateType: candidateType || 'unknown',
    protocol: protocol || 'unknown'
  });
}

/**
 * Standard free public STUN configuration only. No paid TURN credentials are embedded.
 * Note: STUN-only connectivity cannot traverse symmetric NATs or restrictive firewalls;
 * reliable cross-network production calling requires adding a TURN server later.
 */
export const DEFAULT_ICE_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' })
]);

const utf8Encoder = new TextEncoder();

const CALL_FATAL_AUTH_CODES = new Set([
  'UNAUTHORIZED_SESSION',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'ACCOUNT_SUSPENDED',
  'ACCOUNT_INELIGIBLE'
]);

const SAFE_CALL_ACK_MESSAGES = Object.freeze({
  CALL_INVITED: 'Calling partner…',
  CALL_ACCEPTED: 'Call accepted.',
  CALL_REJECTED: 'Call declined.',
  CALL_SIGNAL_RELAYED: 'Call signal delivered.',
  CALL_ENDED: 'Call ended.',
  UNAUTHORIZED_SESSION: 'Sign in again.',
  SESSION_REVOKED: 'Sign in again.',
  SESSION_EXPIRED: 'Sign in again.',
  ACCOUNT_SUSPENDED: 'Account unavailable.',
  ACCOUNT_INELIGIBLE: 'Account unavailable.',
  ORIGIN_NOT_ALLOWED: 'Connection unavailable.',
  INVALID_PAYLOAD: 'Invalid call signal payload.',
  INVALID_STATE: 'Call action unavailable right now.',
  OWNERSHIP_CONFLICT: 'Another active tab controls matchmaking.',
  STALE_MATCH: 'This match is no longer active.',
  STALE_EPOCH: 'Connection refreshed. Try again.',
  STALE_CALL: 'Call session is no longer active.',
  RATE_LIMIT_EXCEEDED: 'Too many call actions. Wait briefly before trying again.',
  BUSY: 'Call service busy. Try again shortly.',
  SERVICE_UNAVAILABLE: 'Call signaling unavailable.',
  SIGNAL_TIMEOUT: 'Timed out waiting for call signaling confirmation.',
  NOT_CONNECTED: 'Matchmaking socket is not connected.'
});

function failCallProtocol(message) {
  const err = new Error(message);
  err.code = 'INVALID_CALL_PROTOCOL';
  return err;
}

export function createCallId(cryptoProvider = globalThis.crypto) {
  return createRequestId(cryptoProvider);
}

export function validateSdpDescription(value, expectedType) {
  if (!isPlainExactObject(value, ['type', 'sdp'])) throw failCallProtocol('Invalid SDP shape.');
  if (value.type !== expectedType || typeof value.sdp !== 'string') throw failCallProtocol('Invalid SDP type.');
  if (!value.sdp.length || value.sdp.length > MAX_SDP_LENGTH) throw failCallProtocol('Invalid SDP length.');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/.test(value.sdp)) throw failCallProtocol('Invalid SDP characters.');
  if (!/^v=0\r?\n/.test(value.sdp) || !/\r?\nm=/.test(value.sdp)) throw failCallProtocol('Malformed SDP body.');
  return Object.freeze({ type: expectedType, sdp: value.sdp });
}

export function validateIceCandidatePayload(value) {
  if (!isPlainExactObject(value, ['candidate', 'sdpMid', 'sdpMLineIndex'])) throw failCallProtocol('Invalid ICE shape.');
  if (typeof value.candidate !== 'string' || !value.candidate.length || value.candidate.length > MAX_ICE_CANDIDATE_LENGTH) {
    throw failCallProtocol('Invalid ICE candidate string.');
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(value.candidate)) throw failCallProtocol('Invalid ICE control chars.');
  if (value.sdpMid !== null && (typeof value.sdpMid !== 'string' || value.sdpMid.length > MAX_ICE_MID_LENGTH || /[\u0000-\u001F\u007F-\u009F]/.test(value.sdpMid))) {
    throw failCallProtocol('Invalid ICE sdpMid.');
  }
  if (value.sdpMLineIndex !== null && (!Number.isSafeInteger(value.sdpMLineIndex) || value.sdpMLineIndex < 0 || value.sdpMLineIndex > 16)) {
    throw failCallProtocol('Invalid ICE sdpMLineIndex.');
  }
  if (value.sdpMid === null && value.sdpMLineIndex === null) throw failCallProtocol('ICE candidate needs sdpMid or sdpMLineIndex.');
  return Object.freeze({
    candidate: value.candidate,
    sdpMid: value.sdpMid,
    sdpMLineIndex: value.sdpMLineIndex
  });
}

/** Construct strictly schema-validated client WebRTC signaling payloads. */
export function buildCallSignalPayload(event, fields = {}) {
  if (!CALL_CLIENT_EVENTS.includes(event)) throw failCallProtocol(`Unsupported call event: ${String(event)}`);
  const callId = assertUuidV4(fields.callId, 'callId');
  const matchId = assertUuidV4(fields.matchId, 'matchId');
  const epoch = assertUuidV4(fields.epoch, 'epoch');

  let payload;
  let maxBytes = MAX_CONTROL_PAYLOAD_BYTES;

  if (event === 'call:invite' || event === 'call:accept') {
    if (!CALL_MEDIA_TYPES.includes(fields.mediaType)) throw failCallProtocol('Invalid call mediaType.');
    payload = { callId, matchId, epoch, mediaType: fields.mediaType };
  } else if (event === 'call:reject') {
    if (!CALL_REJECT_REASONS.includes(fields.reason)) throw failCallProtocol('Invalid call reject reason.');
    payload = { callId, matchId, epoch, reason: fields.reason };
  } else if (event === 'call:end') {
    if (!CALL_END_REASONS.includes(fields.reason)) throw failCallProtocol('Invalid call end reason.');
    payload = { callId, matchId, epoch, reason: fields.reason };
  } else if (event === 'call:offer' || event === 'call:answer') {
    maxBytes = MAX_SDP_PAYLOAD_BYTES;
    const sdp = validateSdpDescription(fields.sdp, event === 'call:offer' ? 'offer' : 'answer');
    payload = { callId, matchId, epoch, sdp };
  } else {
    maxBytes = MAX_ICE_PAYLOAD_BYTES;
    const candidate = validateIceCandidatePayload(fields.candidate);
    payload = { callId, matchId, epoch, candidate };
  }

  if (utf8Encoder.encode(JSON.stringify(payload)).length > maxBytes) {
    throw failCallProtocol('Call payload exceeds maximum size.');
  }
  return Object.freeze(payload);
}

/** Validate inbound server WebRTC signaling events before dispatching to call manager. */
export function parseCallServerEvent(event, value) {
  const keys = event === 'call:incoming' || event === 'call:accepted'
    ? ['callId', 'matchId', 'mediaType']
    : event === 'call:rejected' || event === 'call:ended'
      ? ['callId', 'matchId', 'reason']
      : event === 'call:offer' || event === 'call:answer'
        ? ['callId', 'matchId', 'sdp']
        : event === 'call:ice'
          ? ['callId', 'matchId', 'candidate']
          : null;
  if (!keys || !isPlainExactObject(value, keys)) throw failCallProtocol('Invalid inbound call event shape.');
  const callId = assertUuidV4(value.callId, 'callId');
  const matchId = assertUuidV4(value.matchId, 'matchId');

  if (event === 'call:incoming' || event === 'call:accepted') {
    if (!CALL_MEDIA_TYPES.includes(value.mediaType)) throw failCallProtocol('Invalid inbound mediaType.');
    return Object.freeze({ callId, matchId, mediaType: value.mediaType });
  }
  if (event === 'call:rejected') {
    if (!CALL_REJECT_REASONS.includes(value.reason)) throw failCallProtocol('Invalid inbound reject reason.');
    return Object.freeze({ callId, matchId, reason: value.reason });
  }
  if (event === 'call:ended') {
    if (!CALL_END_REASONS.includes(value.reason)) throw failCallProtocol('Invalid inbound end reason.');
    return Object.freeze({ callId, matchId, reason: value.reason });
  }
  if (event === 'call:offer' || event === 'call:answer') {
    const sdp = validateSdpDescription(value.sdp, event === 'call:offer' ? 'offer' : 'answer');
    return Object.freeze({ callId, matchId, sdp });
  }
  const candidate = validateIceCandidatePayload(value.candidate);
  return Object.freeze({ callId, matchId, candidate });
}

export function parseCallAcknowledgement(rawAck) {
  if (!isPlainExactObject(rawAck, ['callId', 'ok', 'code', 'message', 'retryAfterMs'])) return null;
  if (typeof rawAck.ok !== 'boolean' || typeof rawAck.code !== 'string') return null;
  if (rawAck.callId !== null && !isUuidV4(rawAck.callId)) return null;
  if (rawAck.retryAfterMs !== null) {
    try { assertNonNegativeInt(rawAck.retryAfterMs, 'retryAfterMs'); } catch { return null; }
  }
  return Object.freeze({
    callId: rawAck.callId,
    ok: rawAck.ok,
    code: rawAck.code,
    message: SAFE_CALL_ACK_MESSAGES[rawAck.code] ?? 'Call request could not be completed.',
    retryAfterMs: rawAck.retryAfterMs,
    fatalAuth: CALL_FATAL_AUTH_CODES.has(rawAck.code),
    originDenied: rawAck.code === 'ORIGIN_NOT_ALLOWED'
  });
}

export function classifyCallMediaError(error) {
  const name = String(error?.name || '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return Object.freeze({
      code: 'PERMISSION_DENIED',
      message: 'Microphone or camera permission was denied. Allow browser access and try again.'
    });
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return Object.freeze({
      code: 'DEVICE_NOT_FOUND',
      message: 'No compatible microphone or camera was found on this device.'
    });
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return Object.freeze({
      code: 'DEVICE_BUSY',
      message: 'Your microphone or camera is currently in use by another application.'
    });
  }
  if (name === 'OverconstrainedError') {
    return Object.freeze({
      code: 'MEDIA_UNSUPPORTED',
      message: 'The requested audio or video device settings are unavailable.'
    });
  }
  return Object.freeze({
    code: 'MEDIA_ERROR',
    message: 'Could not access microphone or camera. Check permissions and try again.'
  });
}

export function sanitizeCallErrorMessage(code, fallback = 'Call could not be completed.') {
  if (typeof code === 'string' && SAFE_CALL_ACK_MESSAGES[code]) {
    return SAFE_CALL_ACK_MESSAGES[code];
  }
  return fallback;
}
