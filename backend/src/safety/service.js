import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { actorContext, exactObject, fail, FoundationError, integer, uuid } from '../matchmaking/validation.js';

async function mutationFailure(error, { fence, committed, operation }) {
  const key = error.details?.operation ?? operation;
  const failure = committed ? new FoundationError('NOTIFICATION_PENDING', 503, { ...error.details, operation: key, outcome: 'COMMITTED' }) : error;
  if (fence) {
    if (committed || ['WRITE_OUTCOME_UNKNOWN', 'NOTIFICATION_PENDING'].includes(error.code)) {
      try { await fence.unknown(key); }
      catch { throw new FoundationError(failure.code, failure.status, { ...failure.details, operation: key, fencePending: true }); }
    } else await fence.rollback();
  }
  throw failure;
}

// These callbacks deliberately supply no engine, room or socket implementation.
export function foundationCallbacks() {
  const token = () => ({ complete: async () => {}, rollback: async () => {}, unknown: async () => {} });
  return Object.freeze({ mode: 'foundation', beginPair: async () => token(), beginAccount: async () => token(), afterBlock: async () => {}, afterSuspension: async () => {} });
}

export class SafetyService {
  #cursorKey;
  #rates = new Map();
  constructor({ repository, cursorSecret, effects = foundationCallbacks(), now = Date.now }) {
    if (!(typeof cursorSecret === 'string' && cursorSecret.length >= 32 || Buffer.isBuffer(cursorSecret) && cursorSecret.length >= 32)) fail('CURSOR_SECRET_REQUIRED', 500);
    this.repository = repository; this.effects = effects; this.now = now;
    this.#cursorKey = createHmac('sha256', cursorSecret).update('chatzy-admin-cursor-v1').digest();
  }
  binding(actor, options) { return Buffer.from(JSON.stringify(['v1', this.repository.scope, actor.userId, options.status, options.limit])); }
  encodeCursor(actor, options, last) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.#cursorKey, iv);
    cipher.setAAD(this.binding(actor, options));
    const bytes = Buffer.concat([cipher.update(JSON.stringify({ createdAt: last.createdAt, reportId: last.reportId, expiresAt: this.now() + 900000 })), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
  }
  decodeCursor(actor, options, value) {
    if (typeof value !== 'string' || value.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(value)) fail('INVALID_CURSOR');
    try {
      const bytes = Buffer.from(value, 'base64url'); if (bytes.length < 29 || bytes.toString('base64url') !== value) fail('INVALID_CURSOR');
      const decipher = createDecipheriv('aes-256-gcm', this.#cursorKey, bytes.subarray(0, 12));
      decipher.setAAD(this.binding(actor, options)); decipher.setAuthTag(bytes.subarray(12, 28));
      const data = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'));
      exactObject(data, ['createdAt', 'reportId', 'expiresAt']); integer(data.createdAt); uuid(data.reportId); integer(data.expiresAt);
      if (data.expiresAt <= this.now()) fail('INVALID_CURSOR');
      return { createdAt: data.createdAt, reportId: data.reportId };
    } catch { fail('INVALID_CURSOR'); }
  }
  async list(actor, { limit = 25, status = null, cursor = null } = {}) {
    return this.repository.withDeadline({}, async () => {
    actorContext(actor); integer(limit, 1, 25);
    const options = { limit, status }, after = cursor === null ? null : this.decodeCursor(actor, options, cursor);
    const result = await this.repository.listReports(actor, { ...options, after });
    const last = result.reports.at(-1);
    return { ok: true, code: 'REPORTS_LISTED', reports: result.reports, nextCursor: result.hasMore && last ? this.encodeCursor(actor, options, last) : null };
    });
  }
  mutationLimit(actor, operationId) {
    const now = this.now();
    for (const [id, value] of this.#rates) if (now >= value.startedAt + 60000) this.#rates.delete(id);
    if (!this.#rates.has(actor.userId)) {
      if (this.#rates.size >= 5000) fail('BUSY', 503);
      this.#rates.set(actor.userId, { startedAt: now, operations: new Set() });
    }
    const counter = this.#rates.get(actor.userId);
    if (!counter.operations.has(operationId) && counter.operations.size >= 10) fail('RATE_LIMIT_EXCEEDED', 429);
    counter.operations.add(operationId);
  }
  async block(actor, matchId) {
    let context, fence, committed = false;
    const failed = error => mutationFailure(error, { fence, committed, operation: {
      kind: 'block', matchId, blockerId: actor.userId, blockedId: context?.counterpartId,
      actorId: actor.userId, actorSessionId: actor.sessionId
    } });
    return this.repository.withDeadline({ onCompletionError: failed }, async budget => {
    context = await this.repository.safetyContext(actor, matchId, 'block'); budget.check();
    fence = await this.effects.beginPair({ actor, ...context });
    try {
      budget.check();
      const result = await this.repository.block(actor, matchId); committed = true; budget.check();
      await this.effects.afterBlock({ ...context, actor, result }); budget.check();
      await fence.complete(); budget.check();
      return { action: 'block', matchId, result: result.created ? 'created' : 'already_exists' };
    } catch (error) { return failed(error); }
    });
  }
  async report(actor, matchId, category, options) {
    return this.repository.withDeadline({}, async () => {
    const result = await this.repository.report(actor, matchId, category, options);
    return { action: 'report', matchId, reportId: result.report.reportId, result: result.created ? 'created' : 'already_exists' };
    });
  }
  async review(actor, reportId, request) {
    let fence, committed = false;
    const failed = error => mutationFailure(error, { fence, committed, operation: {
      kind: 'review', reportId, operationId: request.operationId, expectedReviewVersion: request.expectedReviewVersion,
      actorId: actor.userId, actorSessionId: actor.sessionId
    } });
    return this.repository.withDeadline({ onCompletionError: failed }, async budget => {
    exactObject(request, ['operationId', 'expectedReviewVersion', 'status', 'resolution']);
    uuid(request.operationId); integer(request.expectedReviewVersion, 0, Number.MAX_SAFE_INTEGER - 1);
    const { status, resolution } = request;
    if (status === 'REVIEWING' ? resolution !== null : status === 'RESOLVED' ? !['no_action', 'account_suspended'].includes(resolution) : status === 'DISMISSED' ? resolution !== 'dismissed' : true) fail('INVALID_PAYLOAD');
    const suspension = request.resolution === 'account_suspended';
    const context = await this.repository.adminContext(actor, reportId, suspension ? 'critical-interactive' : 'foreground'); budget.check();
    if (suspension && context.subjectId === actor.userId) fail('SELF_SUSPENSION_NOT_ALLOWED', 409);
    this.mutationLimit(actor, request.operationId);
    fence = suspension ? await this.effects.beginAccount({ actor, subjectId: context.subjectId, operationId: request.operationId }) : null;
    try {
      budget.check();
      const result = await this.repository.review(actor, reportId, request); committed = true; budget.check();
      if (suspension) {
        await this.effects.afterSuspension({ subjectId: context.subjectId, actor, result }); budget.check();
        await fence.complete(); budget.check();
      }
      return { ok: true, code: result.applied ? 'REVIEW_APPLIED' : 'REVIEW_ALREADY_APPLIED', operationId: request.operationId, report: result.report };
    } catch (error) { return failed(error); }
    });
  }
}
