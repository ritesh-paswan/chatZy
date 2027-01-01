import { FoundationError, UUID, exactObject, integer, uuid, fail } from './validation.js';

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
export const DEFAULT_RING_TIMEOUT_MS = 45000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 45000;
export const DEFAULT_RETIRED_CALL_TTL_MS = 120000;

const CALL_ACK_MESSAGES = Object.freeze({
  CALL_INVITED: 'Call invitation sent.',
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
  INVALID_PAYLOAD: 'Invalid call payload.',
  INVALID_STATE: 'Call action unavailable.',
  OWNERSHIP_CONFLICT: 'Another connection controls this match.',
  STALE_MATCH: 'Match unavailable.',
  STALE_EPOCH: 'Refresh connection state.',
  STALE_CALL: 'Call session is no longer active.',
  RATE_LIMIT_EXCEEDED: 'Too many call actions. Wait briefly before retrying.',
  BUSY: 'Call capacity temporarily busy.',
  SERVICE_UNAVAILABLE: 'Call signaling temporarily unavailable.'
});

const CALL_SUCCESS_CODES = new Set([
  'CALL_INVITED',
  'CALL_ACCEPTED',
  'CALL_REJECTED',
  'CALL_SIGNAL_RELAYED',
  'CALL_ENDED'
]);

/** Safely read a lowercase UUIDv4 callId from an untrusted object without invoking getters. */
export function callReference(value) {
  try {
    const desc = value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'callId') : null;
    return typeof desc?.value === 'string' && UUID.test(desc.value) ? desc.value : null;
  } catch {
    return null;
  }
}

function assertOwnPlainData(value) {
  for (const key of Reflect.ownKeys(value)) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !d || !d.enumerable || !Object.hasOwn(d, 'value')) {
      fail('INVALID_PAYLOAD');
    }
  }
}

function validateSdp(sdpObj, expectedType) {
  exactObject(sdpObj, ['type', 'sdp']);
  assertOwnPlainData(sdpObj);
  if (sdpObj.type !== expectedType || typeof sdpObj.sdp !== 'string') fail('INVALID_PAYLOAD');
  const text = sdpObj.sdp;
  if (!text.length || text.length > MAX_SDP_LENGTH) fail('INVALID_PAYLOAD');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/.test(text)) fail('INVALID_PAYLOAD');
  if (!/^v=0\r?\n/.test(text) || !/\r?\nm=/.test(text)) fail('INVALID_PAYLOAD');
  return Object.freeze({ type: expectedType, sdp: text });
}

function validateIceCandidate(candObj) {
  exactObject(candObj, ['candidate', 'sdpMid', 'sdpMLineIndex']);
  assertOwnPlainData(candObj);
  if (typeof candObj.candidate !== 'string') fail('INVALID_PAYLOAD');
  if (!candObj.candidate.length || candObj.candidate.length > MAX_ICE_CANDIDATE_LENGTH) fail('INVALID_PAYLOAD');
  if (/[\u0000-\u001F\u007F-\u009F]/.test(candObj.candidate)) fail('INVALID_PAYLOAD');
  if (candObj.sdpMid !== null && (typeof candObj.sdpMid !== 'string' || candObj.sdpMid.length > MAX_ICE_MID_LENGTH || /[\u0000-\u001F\u007F-\u009F]/.test(candObj.sdpMid))) {
    fail('INVALID_PAYLOAD');
  }
  if (candObj.sdpMLineIndex !== null) integer(candObj.sdpMLineIndex, 0, 16);
  if (candObj.sdpMid === null && candObj.sdpMLineIndex === null) fail('INVALID_PAYLOAD');
  return Object.freeze({
    candidate: candObj.candidate,
    sdpMid: candObj.sdpMid,
    sdpMLineIndex: candObj.sdpMLineIndex
  });
}

/** Strictly parse and validate inbound client-to-server WebRTC signaling events. */
export function parseCallEvent(event, value, ack) {
  if (!CALL_CLIENT_EVENTS.includes(event) || typeof ack !== 'function') fail('INVALID_PAYLOAD');
  const expectedKeys = event === 'call:invite' || event === 'call:accept'
    ? ['callId', 'matchId', 'epoch', 'mediaType']
    : event === 'call:reject' || event === 'call:end'
      ? ['callId', 'matchId', 'epoch', 'reason']
      : event === 'call:offer' || event === 'call:answer'
        ? ['callId', 'matchId', 'epoch', 'sdp']
        : ['callId', 'matchId', 'epoch', 'candidate'];

  exactObject(value, expectedKeys);
  assertOwnPlainData(value);
  uuid(value.callId);
  uuid(value.matchId);
  uuid(value.epoch);

  if (event === 'call:offer' || event === 'call:answer') {
    const sdp = validateSdp(value.sdp, event === 'call:offer' ? 'offer' : 'answer');
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_SDP_PAYLOAD_BYTES) fail('INVALID_PAYLOAD');
    return Object.freeze({ callId: value.callId, matchId: value.matchId, epoch: value.epoch, sdp });
  }
  if (event === 'call:ice') {
    const candidate = validateIceCandidate(value.candidate);
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_ICE_PAYLOAD_BYTES) fail('INVALID_PAYLOAD');
    return Object.freeze({ callId: value.callId, matchId: value.matchId, epoch: value.epoch, candidate });
  }

  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_CONTROL_PAYLOAD_BYTES) fail('INVALID_PAYLOAD');

  if (event === 'call:invite' || event === 'call:accept') {
    if (!CALL_MEDIA_TYPES.includes(value.mediaType)) fail('INVALID_PAYLOAD');
    return Object.freeze({ callId: value.callId, matchId: value.matchId, epoch: value.epoch, mediaType: value.mediaType });
  }
  if (event === 'call:reject') {
    if (!CALL_REJECT_REASONS.includes(value.reason)) fail('INVALID_PAYLOAD');
    return Object.freeze({ callId: value.callId, matchId: value.matchId, epoch: value.epoch, reason: value.reason });
  }
  if (event === 'call:end') {
    if (!CALL_END_REASONS.includes(value.reason)) fail('INVALID_PAYLOAD');
    return Object.freeze({ callId: value.callId, matchId: value.matchId, epoch: value.epoch, reason: value.reason });
  }
  fail('INVALID_PAYLOAD');
}

/** Validate outbound server-to-client WebRTC signaling payloads with strict key allowlists. */
export function outboundCallEvent(event, payload) {
  const keys = event === 'call:incoming' || event === 'call:accepted'
    ? ['callId', 'matchId', 'mediaType']
    : event === 'call:rejected' || event === 'call:ended'
      ? ['callId', 'matchId', 'reason']
      : event === 'call:offer' || event === 'call:answer'
        ? ['callId', 'matchId', 'sdp']
        : event === 'call:ice'
          ? ['callId', 'matchId', 'candidate']
          : null;
  if (!keys) fail('INVALID_PAYLOAD');
  exactObject(payload, keys);
  assertOwnPlainData(payload);
  uuid(payload.callId);
  uuid(payload.matchId);

  if (event === 'call:incoming' || event === 'call:accepted') {
    if (!CALL_MEDIA_TYPES.includes(payload.mediaType)) fail('INVALID_PAYLOAD');
    return Object.freeze({ callId: payload.callId, matchId: payload.matchId, mediaType: payload.mediaType });
  }
  if (event === 'call:rejected') {
    if (!CALL_REJECT_REASONS.includes(payload.reason)) fail('INVALID_PAYLOAD');
    return Object.freeze({ callId: payload.callId, matchId: payload.matchId, reason: payload.reason });
  }
  if (event === 'call:ended') {
    if (!CALL_END_REASONS.includes(payload.reason)) fail('INVALID_PAYLOAD');
    return Object.freeze({ callId: payload.callId, matchId: payload.matchId, reason: payload.reason });
  }
  if (event === 'call:offer' || event === 'call:answer') {
    const sdp = validateSdp(payload.sdp, event === 'call:offer' ? 'offer' : 'answer');
    return Object.freeze({ callId: payload.callId, matchId: payload.matchId, sdp });
  }
  const candidate = validateIceCandidate(payload.candidate);
  return Object.freeze({ callId: payload.callId, matchId: payload.matchId, candidate });
}

/** Build fixed sanitized acknowledgement for a client WebRTC signaling event. */
export function callAcknowledgement(callId, code, { retryAfterMs = null } = {}) {
  if (!Object.hasOwn(CALL_ACK_MESSAGES, code)) code = 'SERVICE_UNAVAILABLE';
  const boundedRetry = ['BUSY', 'RATE_LIMIT_EXCEEDED'].includes(code)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(Number.isFinite(retryAfterMs) ? retryAfterMs : 250)))
    : null;
  return {
    callId: typeof callId === 'string' && UUID.test(callId) ? callId : null,
    ok: CALL_SUCCESS_CODES.has(code),
    code,
    message: CALL_ACK_MESSAGES[code],
    retryAfterMs: boundedRetry
  };
}

/**
 * Bounded, ephemeral call signaling state machine.
 * Stores strictly metadata (`callId`, `matchId`, participants, phase, timestamps);
 * SDP offers/answers and ICE candidates are transiently relayed and never persisted.
 */
export class CallCoordinator {
  #byMatch = new Map();
  #byConnection = new Map();
  #retiredCallIds = new Map();
  #callsCursor = null;
  #retiredCursor = null;
  #metrics = { initiated: 0, connected: 0, ended: 0, rejected: 0, expired: 0 };

  constructor({
    now = () => performance.now(),
    capacity = 2000,
    maxRetired = 4000,
    ringTimeoutMs = DEFAULT_RING_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    retiredTtlMs = DEFAULT_RETIRED_CALL_TTL_MS,
    emitToConnection
  } = {}) {
    if (typeof now !== 'function'
      || !Number.isInteger(capacity) || capacity < 1 || capacity > 5000
      || !Number.isInteger(maxRetired) || maxRetired < 1 || maxRetired > 10000
      || !Number.isFinite(ringTimeoutMs) || ringTimeoutMs < 100
      || !Number.isFinite(connectTimeoutMs) || connectTimeoutMs < 100
      || !Number.isFinite(retiredTtlMs) || retiredTtlMs < 1000
      || typeof emitToConnection !== 'function') {
      throw new FoundationError('CALL_CONFIGURATION_INVALID', 500);
    }
    this.now = now;
    this.capacity = capacity;
    this.maxRetired = maxRetired;
    this.ringTimeoutMs = ringTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.retiredTtlMs = retiredTtlMs;
    this.emitToConnection = emitToConnection;
  }

  #retire(record) {
    if (this.#byMatch.get(record.matchId) === record) {
      this.#byMatch.delete(record.matchId);
    }
    if (this.#byConnection.get(record.callerConnId) === record) {
      this.#byConnection.delete(record.callerConnId);
    }
    if (this.#byConnection.get(record.calleeConnId) === record) {
      this.#byConnection.delete(record.calleeConnId);
    }
    while (this.#retiredCallIds.size >= this.maxRetired) {
      const oldestKey = this.#retiredCallIds.keys().next().value;
      if (oldestKey === undefined) break;
      this.#retiredCallIds.delete(oldestKey);
    }
    this.#retiredCallIds.set(record.callId, this.now());
  }

  sweep() {
    const t = this.now();
    this.#callsCursor ??= this.#byMatch.entries();
    for (let i = 0; i < 32; i++) {
      const next = this.#callsCursor.next();
      if (next.done) { this.#callsCursor = null; break; }
      const [, record] = next.value;
      const limitMs = record.phase === 'RINGING'
        ? this.ringTimeoutMs
        : record.phase === 'CONNECTING'
          ? this.connectTimeoutMs
          : null;
      if (limitMs !== null && t >= record.updatedAt + limitMs) {
        this.#retire(record);
        this.#metrics.expired++;
        const payload = outboundCallEvent('call:ended', {
          callId: record.callId,
          matchId: record.matchId,
          reason: 'timeout'
        });
        this.emitToConnection(record.callerConnId, 'call:ended', payload);
        this.emitToConnection(record.calleeConnId, 'call:ended', payload);
      }
    }

    this.#retiredCursor ??= this.#retiredCallIds.entries();
    for (let i = 0; i < 32; i++) {
      const next = this.#retiredCursor.next();
      if (next.done) { this.#retiredCursor = null; break; }
      const [callId, retiredAt] = next.value;
      if (t >= retiredAt + this.retiredTtlMs) {
        this.#retiredCallIds.delete(callId);
      }
    }
  }

  clearMatch(matchId, { notifyPeers = false, reason = 'disconnect' } = {}) {
    if (typeof matchId !== 'string' || !UUID.test(matchId)) return false;
    const record = this.#byMatch.get(matchId);
    if (!record) return false;
    this.#retire(record);
    this.#metrics.ended++;
    if (notifyPeers) {
      const payload = outboundCallEvent('call:ended', { callId: record.callId, matchId: record.matchId, reason });
      this.emitToConnection(record.callerConnId, 'call:ended', payload);
      this.emitToConnection(record.calleeConnId, 'call:ended', payload);
    }
    return true;
  }

  clearConnection(connectionId, reason = 'disconnect') {
    if (typeof connectionId !== 'string' || !connectionId) return false;
    const record = this.#byConnection.get(connectionId);
    if (!record) return false;
    const peerConnId = record.callerConnId === connectionId ? record.calleeConnId : record.callerConnId;
    this.#retire(record);
    this.#metrics.ended++;
    const safeReason = CALL_END_REASONS.includes(reason) ? reason : 'disconnect';
    const payload = outboundCallEvent('call:ended', { callId: record.callId, matchId: record.matchId, reason: safeReason });
    this.emitToConnection(peerConnId, 'call:ended', payload);
    return true;
  }

  process({ event, payload, senderConnId, senderUserId, partnerConnId, partnerUserId }) {
    this.sweep();
    const { callId, matchId } = payload;

    if (event === 'call:invite') {
      if (this.#retiredCallIds.has(callId)) fail('STALE_CALL', 409);
      const existing = this.#byMatch.get(matchId);
      if (existing || this.#byConnection.has(senderConnId) || this.#byConnection.has(partnerConnId)) {
        fail('INVALID_STATE', 409);
      }
      if (this.#byMatch.size >= this.capacity) fail('BUSY', 503);

      const now = this.now();
      const record = {
        callId,
        matchId,
        mediaType: payload.mediaType,
        phase: 'RINGING',
        callerConnId: senderConnId,
        calleeConnId: partnerConnId,
        callerUserId: senderUserId,
        calleeUserId: partnerUserId,
        sdpOffered: false,
        sdpAnswered: false,
        createdAt: now,
        updatedAt: now
      };
      this.#byMatch.set(matchId, record);
      this.#byConnection.set(senderConnId, record);
      this.#byConnection.set(partnerConnId, record);
      this.#metrics.initiated++;

      const delivered = this.emitToConnection(partnerConnId, 'call:incoming', outboundCallEvent('call:incoming', {
        callId,
        matchId,
        mediaType: payload.mediaType
      }));
      if (!delivered) {
        this.#retire(record);
        fail('STALE_MATCH', 409);
      }
      return { code: 'CALL_INVITED' };
    }

    const record = this.#byMatch.get(matchId);
    if (!record || record.callId !== callId) {
      fail('STALE_CALL', 409);
    }
    if ((record.callerConnId !== senderConnId && record.calleeConnId !== senderConnId)
      || (record.callerConnId !== partnerConnId && record.calleeConnId !== partnerConnId)) {
      fail('STALE_CALL', 409);
    }

    if (event === 'call:accept') {
      if (record.phase !== 'RINGING' || senderConnId !== record.calleeConnId || payload.mediaType !== record.mediaType) {
        fail('INVALID_STATE', 409);
      }
      record.phase = 'CONNECTING';
      record.updatedAt = this.now();
      const delivered = this.emitToConnection(partnerConnId, 'call:accepted', outboundCallEvent('call:accepted', {
        callId,
        matchId,
        mediaType: record.mediaType
      }));
      if (!delivered) {
        this.#retire(record);
        fail('STALE_MATCH', 409);
      }
      return { code: 'CALL_ACCEPTED' };
    }

    if (event === 'call:reject') {
      if (record.phase !== 'RINGING' || senderConnId !== record.calleeConnId) {
        fail('INVALID_STATE', 409);
      }
      this.#retire(record);
      this.#metrics.rejected++;
      this.emitToConnection(partnerConnId, 'call:rejected', outboundCallEvent('call:rejected', {
        callId,
        matchId,
        reason: payload.reason
      }));
      return { code: 'CALL_REJECTED' };
    }

    if (event === 'call:offer') {
      if (record.phase !== 'CONNECTING' || senderConnId !== record.callerConnId || record.sdpOffered) {
        fail('INVALID_STATE', 409);
      }
      record.sdpOffered = true;
      record.updatedAt = this.now();
      // SDP is transiently relayed and never retained on the call record.
      const delivered = this.emitToConnection(partnerConnId, 'call:offer', outboundCallEvent('call:offer', {
        callId,
        matchId,
        sdp: payload.sdp
      }));
      if (!delivered) {
        this.#retire(record);
        fail('STALE_MATCH', 409);
      }
      return { code: 'CALL_SIGNAL_RELAYED' };
    }

    if (event === 'call:answer') {
      if (record.phase !== 'CONNECTING' || !record.sdpOffered || record.sdpAnswered || senderConnId !== record.calleeConnId) {
        fail('INVALID_STATE', 409);
      }
      record.sdpAnswered = true;
      record.phase = 'CONNECTED';
      record.updatedAt = this.now();
      this.#metrics.connected++;
      const delivered = this.emitToConnection(partnerConnId, 'call:answer', outboundCallEvent('call:answer', {
        callId,
        matchId,
        sdp: payload.sdp
      }));
      if (!delivered) {
        this.#retire(record);
        fail('STALE_MATCH', 409);
      }
      return { code: 'CALL_SIGNAL_RELAYED' };
    }

    if (event === 'call:ice') {
      if (!['CONNECTING', 'CONNECTED'].includes(record.phase)) {
        fail('INVALID_STATE', 409);
      }
      record.updatedAt = this.now();
      const delivered = this.emitToConnection(partnerConnId, 'call:ice', outboundCallEvent('call:ice', {
        callId,
        matchId,
        candidate: payload.candidate
      }));
      if (!delivered) {
        this.#retire(record);
        fail('STALE_MATCH', 409);
      }
      return { code: 'CALL_SIGNAL_RELAYED' };
    }

    if (event === 'call:end') {
      this.#retire(record);
      this.#metrics.ended++;
      this.emitToConnection(partnerConnId, 'call:ended', outboundCallEvent('call:ended', {
        callId,
        matchId,
        reason: payload.reason
      }));
      return { code: 'CALL_ENDED' };
    }

    fail('INVALID_PAYLOAD');
  }

  gauges() {
    return {
      active: this.#byMatch.size,
      connections: this.#byConnection.size,
      retired: this.#retiredCallIds.size,
      metrics: { ...this.#metrics }
    };
  }

  shutdown() {
    const active = [...this.#byMatch.values()];
    this.#byMatch.clear();
    this.#byConnection.clear();
    this.#callsCursor = null;
    this.#retiredCallIds.clear();
    this.#retiredCursor = null;
    for (const record of active) {
      const payload = outboundCallEvent('call:ended', {
        callId: record.callId,
        matchId: record.matchId,
        reason: 'disconnect'
      });
      this.emitToConnection(record.callerConnId, 'call:ended', payload);
      this.emitToConnection(record.calleeConnId, 'call:ended', payload);
    }
    return { cleared: active.length };
  }
}
