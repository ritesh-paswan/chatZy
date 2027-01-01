import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { config } from './config.js';
import { pool } from './db.js';
import { COOKIE_NAME } from './session-cookie.js';
import { normalizeCollegeDomain, normalizeCollegeDomains } from './auth-utils.js';

export { COOKIE_NAME };
const DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sessionEvents = new EventEmitter();

export const cookieOptions = {
  httpOnly: true,
  secure: config.nodeEnv === 'production',
  sameSite: config.cookieSameSite,
  path: '/',
  maxAge: DURATION_MS
};

export async function createSession(userId, executor = pool) {
  const id = randomUUID();
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt * 1000 + DURATION_MS;
  const token = jwt.sign({ iat: issuedAt, exp: expiresAt / 1000 }, config.jwtSecret, {
    algorithm: 'HS256',
    subject: userId,
    issuer: 'chatzy-api',
    audience: 'chatzy-web',
    jwtid: id
  });
  await executor.execute(
    'INSERT INTO auth_sessions (id, user_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
    [id, userId, Date.now(), expiresAt]
  );
  return { id, token, expiresAt };
}

function verifiedPayload(token, ignoreExpiration = false) {
  if (typeof token !== 'string' || !token) return null;
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret, {
      algorithms: ['HS256'],
      issuer: 'chatzy-api',
      audience: 'chatzy-web',
      ignoreExpiration
    });
  } catch {
    return null;
  }
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 36 ||
      typeof payload.jti !== 'string' || !sessionIdPattern.test(payload.jti) ||
      !Number.isSafeInteger(payload.exp)) return null;
  return payload;
}

export function sessionIdentity(token) {
  const payload = verifiedPayload(token, true);
  return payload ? { userId: payload.sub, sessionId: payload.jti, tokenExpiresAt: payload.exp * 1000 } : null;
}

// Structured own-session classification with consistent college-domain enforcement.
export async function inspectSession(token, { executor = pool, collegeDomains = config.collegeDomains } = {}) {
  const payload = verifiedPayload(token, true);
  const denied = code => ({ session: null, code });
  if (!payload) return denied('UNAUTHORIZED_SESSION');
  if (payload.exp * 1000 <= Date.now()) return denied('SESSION_EXPIRED');
  const [rows] = await executor.execute(
    `SELECT u.id, u.email, u.display_name, u.college_domain, u.status,
            u.email_verified, u.adult_attested,
            s.id AS session_id, s.expires_at, s.revoked_at
       FROM auth_sessions s JOIN users u ON u.id=s.user_id
      WHERE s.id=? AND s.user_id=? LIMIT 1`,
    [payload.jti, payload.sub]
  );
  const u = rows[0];
  if (!u || u.id !== payload.sub || u.session_id !== payload.jti) return denied('UNAUTHORIZED_SESSION');
  if (u.revoked_at !== null) return denied('SESSION_REVOKED');
  if (!Number.isSafeInteger(Number(u.expires_at)) || Number(u.expires_at) <= Date.now()) return denied('SESSION_EXPIRED');
  if (u.status !== 'active') return denied('ACCOUNT_SUSPENDED');
  const userDomain = normalizeCollegeDomain(u.college_domain);
  const allowedDomains = Array.isArray(collegeDomains) ? normalizeCollegeDomains(collegeDomains) : null;
  if (Number(u.email_verified) !== 1 || Number(u.adult_attested) !== 1 || !userDomain ||
      (allowedDomains && !allowedDomains.includes(userDomain))) {
    return denied('ACCOUNT_INELIGIBLE');
  }
  return { code: null, session: {
    id: u.session_id,
    expiresAt: Math.min(Number(u.expires_at), payload.exp * 1000),
    user: { id: u.id, email: u.email, displayName: u.display_name, collegeDomain: userDomain }
  } };
}

export async function sessionFromToken(token, options = {}) {
  return (await inspectSession(token, options)).session;
}

export async function userFromSession(token) {
  return (await sessionFromToken(token))?.user || null;
}

export function onSessionRevoked(listener) {
  sessionEvents.on('revoked', listener);
  return () => sessionEvents.off('revoked', listener);
}

export async function revokeSession(token) {
  // A signed expired token can still log out its own record and disconnect its sockets.
  const payload = verifiedPayload(token, true);
  if (!payload) return;
  await pool.execute(
    'UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at, ?) WHERE id=? AND user_id=?',
    [Date.now(), payload.jti, payload.sub]
  );
  sessionEvents.emit('revoked', payload.jti);
}

export function createRequireAuth({ collegeDomains = config.collegeDomains } = {}) {
  return async function requireAuthMiddleware(req, res, next) {
    try {
      const session = await sessionFromToken(req.cookies?.[COOKIE_NAME], { collegeDomains });
      if (!session) return res.status(401).json({ error: 'Unauthorized' });
      req.user = session.user;
      req.sessionId = session.id;
      next();
    } catch (error) {
      next(error);
    }
  };
}

export const requireAuth = createRequireAuth();
