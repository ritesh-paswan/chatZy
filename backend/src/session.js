import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { pool } from './db.js';

export const COOKIE_NAME = 'campusconnect_session';
const DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export const cookieOptions = {
  httpOnly: true,
  secure: config.nodeEnv === 'production',
  sameSite: config.cookieSameSite,
  path: '/',
  maxAge: DURATION_MS
};

export function signSession(userId) {
  return jwt.sign({}, config.jwtSecret, {
    algorithm: 'HS256',
    subject: userId,
    issuer: 'campusconnect-api',
    audience: 'campusconnect-web',
    expiresIn: '7d'
  });
}

export async function userFromSession(token) {
  if (!token) return null;
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret, {
      algorithms: ['HS256'],
      issuer: 'campusconnect-api',
      audience: 'campusconnect-web'
    });
  } catch {
    return null;
  }
  if (typeof payload.sub !== 'string') return null;
  const [rows] = await pool.execute(
    'SELECT id, email, display_name, college_domain, status FROM users WHERE id=? LIMIT 1',
    [payload.sub]
  );
  if (!rows.length || rows[0].status !== 'active') return null;
  const u = rows[0];
  return { id: u.id, email: u.email, displayName: u.display_name, collegeDomain: u.college_domain };
}

export async function requireAuth(req, res, next) {
  try {
    const user = await userFromSession(req.cookies?.[COOKIE_NAME]);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    req.user = user;
    next();
  } catch (error) {
    next(error);
  }
}
