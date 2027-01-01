import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import { exactObject, FoundationError, integer, uuid } from '../matchmaking/validation.js';
import { withDeadline } from '../matchmaking/deadline.js';
import { hasUntrustedHttpOrigin } from '../http-errors.js';

// Signature-only admission; the service always performs current transactional DB authorization.
export function cookieActorReader({ jwtSecret, cookieName = 'chatzy_session' }) {
  if (typeof jwtSecret !== 'string' || jwtSecret.length < 32) throw new FoundationError('AUTH_CONFIGURATION_INVALID', 500);
  return req => {
    try {
      const payload = jwt.verify(req.cookies?.[cookieName], jwtSecret, { algorithms: ['HS256'], issuer: 'chatzy-api', audience: 'chatzy-web' });
      return { userId: uuid(payload.sub), sessionId: uuid(payload.jti), tokenExpiresAt: integer(payload.exp * 1000) };
    } catch { return null; }
  };
}

const messages = Object.freeze({
  INVALID_PAYLOAD: [400, 'Invalid request.'], INVALID_CURSOR: [400, 'Invalid page cursor.'],
  UNAUTHORIZED_SESSION: [401, 'Sign in again.'], ACCOUNT_INELIGIBLE: [403, 'Account unavailable.'], ADMIN_FORBIDDEN: [403, 'Action unavailable.'], ORIGIN_NOT_ALLOWED: [403, 'Forbidden origin.'],
  REPORT_NOT_FOUND: [404, 'Report unavailable.'], MATCH_NOT_FOUND: [404, 'Report unavailable.'],
  REVIEW_CONFLICT: [409, 'Review state changed.'], INVALID_STATE: [409, 'Action unavailable.'], OPERATION_ID_REUSED: [409, 'Invalid operation identifier.'], SELF_SUSPENSION_NOT_ALLOWED: [409, 'Another administrator must review this action.'],
  RATE_LIMIT_EXCEEDED: [429, 'Try later.'], BUSY: [503, 'Temporarily unavailable.'], DB_ADMISSION_TIMEOUT: [503, 'Temporarily unavailable.'], WRITE_OUTCOME_UNKNOWN: [503, 'The result is not yet confirmed. Retry the same operation identifier.'], NOTIFICATION_PENDING: [503, 'The result is not yet confirmed. Retry the same operation identifier.']
});

export function createSafetyRouter({ service, authenticate = () => null, webOrigins = [], handlerDeadlineMs = 8000 }) {
  const router = express.Router();
  router.use(cookieParser()); router.use(express.json({ limit: '2kb' }));
  router.use((req, _res, next) => {
    const rejectFormContentType = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (hasUntrustedHttpOrigin(req, webOrigins, { rejectFormContentType })) {
      return next(new FoundationError('ORIGIN_NOT_ALLOWED', 403));
    }
    next();
  });
  const handle = work => async (req, res, next) => {
    let timer, context;
    try {
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => { const error = new FoundationError('WRITE_OUTCOME_UNKNOWN', 503); context?.cancel(error); reject(error); }, handlerDeadlineMs); });
      const worker = withDeadline({ timeoutMs: handlerDeadlineMs }, async budget => {
        context = budget;
        const actor = await authenticate(req); budget.check(); if (!actor) throw new FoundationError('UNAUTHORIZED_SESSION', 401);
        const result = await work(req, actor); budget.check(); return result;
      });
      const result = await Promise.race([worker, timeout]);
      res.status(200).json(result);
    } catch (error) { next(error); }
    finally { clearTimeout(timer); }
  };
  router.get('/reports', handle((req, actor) => {
    if (Object.keys(req.query).some(key => !['limit','status','cursor'].includes(key)) || req.query.limit !== undefined && (typeof req.query.limit !== 'string' || !/^(?:[1-9]|1[0-9]|2[0-5])$/.test(req.query.limit)) || req.query.cursor !== undefined && typeof req.query.cursor !== 'string' || req.query.status !== undefined && !['OPEN','REVIEWING','RESOLVED','DISMISSED'].includes(req.query.status)) throw new FoundationError('INVALID_PAYLOAD');
    return service.list(actor, { limit: req.query.limit === undefined ? 25 : Number(req.query.limit), status: req.query.status ?? null, cursor: req.query.cursor ?? null });
  }));
  router.post('/reports/:reportId/review', handle((req, actor) => {
    uuid(req.params.reportId); exactObject(req.body, ['operationId','expectedReviewVersion','status','resolution']);
    if (Buffer.byteLength(JSON.stringify(req.body)) > 2048) throw new FoundationError('INVALID_PAYLOAD');
    uuid(req.body.operationId); integer(req.body.expectedReviewVersion, 0, Number.MAX_SAFE_INTEGER - 1);
    const { status, resolution } = req.body;
    if (status === 'REVIEWING' ? resolution !== null : status === 'RESOLVED' ? !['no_action','account_suspended'].includes(resolution) : status === 'DISMISSED' ? resolution !== 'dismissed' : true) throw new FoundationError('INVALID_PAYLOAD');
    return service.review(actor, req.params.reportId, req.body);
  }));
  router.use((error, _req, res, _next) => {
    const entry = messages[error.code] || (error.type === 'entity.parse.failed' || error.type === 'entity.too.large' ? messages.INVALID_PAYLOAD : [503, 'Temporarily unavailable.']);
    const code = messages[error.code] ? error.code : entry[0] === 400 ? 'INVALID_PAYLOAD' : 'SERVICE_UNAVAILABLE';
    res.status(entry[0]).json({ ok: false, code, message: entry[1] });
  });
  return router;
}
