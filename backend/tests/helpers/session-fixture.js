import jwt from 'jsonwebtoken';
import { config } from '../../src/config.js';

export const fixtureSessionId = '00000000-0000-4000-8000-000000000001';
export function tokenFor(userId, options = {}) {
  return jwt.sign({}, config.jwtSecret, { subject: userId, issuer: 'chatzy-api', audience: 'chatzy-web', expiresIn: '5m', jwtid: fixtureSessionId, ...options });
}
export function sessionRow(user, overrides = {}) {
  return { ...user, session_id: fixtureSessionId, expires_at: Date.now() + 600000, revoked_at: null, ...overrides };
}
