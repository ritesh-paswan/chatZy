export class FoundationError extends Error {
  constructor(code, status = 400, details) {
    super(code === 'WRITE_OUTCOME_UNKNOWN' ? 'Database outcome is uncertain.' : 'Foundation operation could not be completed.');
    this.name = 'FoundationError';
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const CATEGORIES = Object.freeze(['spam', 'harassment', 'hate_or_discrimination', 'sexual_content', 'threat_or_safety', 'suspected_underage', 'other']);
export const END_REASONS = Object.freeze(['left', 'skip', 'disconnect', 'session_revoked', 'session_expired', 'account_suspended', 'blocked', 'search_cancelled', 'search_timeout', 'reservation_expired', 'activation_failed', 'service_error', 'server_shutdown', 'server_restart']);
export const DAY = 86400000;
export function fail(code, status = 400, details) { throw new FoundationError(code, status, details); }
export function uuid(value) { if (typeof value !== 'string' || !UUID.test(value)) fail('INVALID_PAYLOAD'); return value; }
export function integer(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_PAYLOAD');
  return value;
}
export function exactObject(value, keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(key => !keys.includes(key)) || keys.some(key => !Object.hasOwn(value, key))) fail('INVALID_PAYLOAD');
  return value;
}
export function pair(a, b) { uuid(a); uuid(b); if (a === b) fail('INVALID_PARTICIPANTS'); return [a, b].sort(); }
export function actorContext(actor) {
  exactObject(actor, ['userId', 'sessionId', 'tokenExpiresAt']);
  uuid(actor.userId); uuid(actor.sessionId); integer(actor.tokenExpiresAt);
  return actor;
}
export function matchRow(row) {
  if (!row) return null;
  for (const field of ['id', 'creation_key', 'deployment_id', 'server_epoch', 'user_a_id', 'user_b_id']) uuid(row[field]);
  if (row.created_at === null || row.created_at === undefined) fail('INVALID_MATCH_RECORD', 500);
  if (row.user_a_id >= row.user_b_id) fail('INVALID_MATCH_RECORD', 500);
  for (const field of ['created_at', 'started_at', 'ended_at']) {
    if (row[field] !== null) row[field] = integer(Number(row[field]));
  }
  const started = row.started_at !== null, ended = row.ended_at !== null;
  if (started && row.started_at < row.created_at || ended && row.ended_at < (row.started_at ?? row.created_at)) fail('INVALID_MATCH_RECORD', 500);
  const valid = row.status === 'PENDING' && !started && !ended && row.end_reason === null && row.publication_state === 'UNPUBLISHED'
    || row.status === 'ACTIVE' && started && !ended && row.end_reason === null && ['UNPUBLISHED', 'PUBLISHED'].includes(row.publication_state)
    || row.status === 'ENDED' && ended && END_REASONS.includes(row.end_reason) && ['UNPUBLISHED', 'PUBLISHED', 'ABORTED', 'UNCERTAIN'].includes(row.publication_state) && (row.publication_state !== 'PUBLISHED' || started);
  if (!valid) fail('INVALID_MATCH_RECORD', 500);
  return row;
}
export function reportRow(row) {
  for (const field of ['id', 'match_id', 'reporter_id', 'subject_id']) uuid(row[field]);
  if (row.reporter_id === row.subject_id || !CATEGORIES.includes(row.category)) fail('INVALID_REPORT_RECORD', 500);
  row.created_at = integer(Number(row.created_at));
  row.review_version = integer(Number(row.review_version));
  if (row.last_review_key !== null) uuid(row.last_review_key);
  if (row.reviewed_by !== null) uuid(row.reviewed_by);
  if (row.reviewed_at !== null) row.reviewed_at = integer(Number(row.reviewed_at), row.created_at);
  const untouched = row.status === 'OPEN' && row.review_version === 0 && row.last_review_key === null;
  const reviewing = row.status === 'REVIEWING' && row.review_version > 0 && row.last_review_key !== null;
  const terminal = row.status === 'RESOLVED' && ['no_action', 'account_suspended'].includes(row.resolution) || row.status === 'DISMISSED' && row.resolution === 'dismissed';
  if ((untouched || reviewing) ? row.reviewed_at !== null || row.reviewed_by !== null || row.resolution !== null : !terminal || row.review_version < 1 || row.last_review_key === null || row.reviewed_at === null || row.reviewed_by === null) fail('INVALID_REPORT_RECORD', 500);
  return row;
}
export function reportProjection(row) {
  reportRow(row);
  return {
    reportId: row.id, matchId: row.match_id, category: row.category, status: row.status,
    createdAt: Number(row.created_at), reviewedAt: row.reviewed_at === null ? null : Number(row.reviewed_at),
    resolution: row.resolution, reviewVersion: Number(row.review_version)
  };
}
