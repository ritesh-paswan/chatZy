import dotenv from 'dotenv';
import { isIP } from 'node:net';

// Prevent live-test, diagnostic, or disposable-DB runs from silently falling back to backend/.env.
const isolatedTestMode = process.env.CHATZY_DISABLE_DOTENV === '1'
  || process.env.CHATZY_DISPOSABLE_TEST_DB === '1'
  || process.env.CHATZY_INTEGRATION === '1'
  || process.env.CHATZY_FOUNDATION_INTEGRATION === '1'
  || process.env.CHATZY_LATENCY_DIAGNOSTIC === '1';
if (!isolatedTestMode) {
  dotenv.config();
}

const nodeEnv = process.env.NODE_ENV ?? 'development';
if (!['development', 'test', 'production'].includes(nodeEnv)) {
  throw new Error('NODE_ENV must be development, test or production.');
}
const host = process.env.HOST?.trim() || '127.0.0.1';
if (!isIP(host)) throw new Error('HOST must be an IP address.');
if (nodeEnv !== 'production' && host !== '127.0.0.1') {
  throw new Error('Development and test servers must bind to HOST=127.0.0.1.');
}
const dbSsl = process.env.DB_SSL ?? 'true';
if (!['true', 'false'].includes(dbSsl)) throw new Error('DB_SSL must be true or false.');
if (nodeEnv === 'production' && dbSsl !== 'true') {
  throw new Error('Production requires DB_SSL=true with certificate and hostname verification.');
}

const matchmakingEnabled = process.env.MATCHMAKING_ENABLED ?? 'false';
if (!['true', 'false'].includes(matchmakingEnabled)) throw new Error('MATCHMAKING_ENABLED must be true or false.');
if (matchmakingEnabled === 'true') throw new Error('Matchmaking cannot be enabled before the complete Phase 1 integration is reviewed.');
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const adminUserIds = (process.env.SAFETY_ADMIN_USER_IDS || '').split(',').map(value => value.trim()).filter(Boolean);
const deploymentId = process.env.MATCHMAKING_DEPLOYMENT_ID?.trim() || null;
if (adminUserIds.some(value => !idPattern.test(value)) || deploymentId !== null && !idPattern.test(deploymentId)) {
  throw new Error('Safety administrator and matchmaking deployment identifiers must be canonical UUID v4 values.');
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function splitCsv(input) {
  return input.split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
}

const jwtSecret = required('JWT_SECRET');
const otpHmacKey = required('OTP_HMAC_KEY');
if (jwtSecret.length < 32 || otpHmacKey.length < 32 || jwtSecret === otpHmacKey) {
  throw new Error('JWT_SECRET and OTP_HMAC_KEY must be different strings of at least 32 characters.');
}

const webOrigins = required('WEB_ORIGINS').split(',').map(v => v.trim()).filter(Boolean);
const collegeDomains = splitCsv(required('ALLOWED_COLLEGE_DOMAINS'));
if (!webOrigins.length || !collegeDomains.length) throw new Error('Set at least one web origin and college domain.');

const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 10) {
  throw new Error('TRUST_PROXY_HOPS must be an integer from 0 to 10.');
}
const cookieSameSite = (process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
if (!['lax', 'strict', 'none'].includes(cookieSameSite)) throw new Error('Invalid COOKIE_SAMESITE');
if (cookieSameSite === 'none' && nodeEnv !== 'production') {
  throw new Error('COOKIE_SAMESITE=none requires HTTPS production deployment.');
}

export const config = Object.freeze({
  nodeEnv,
  host,
  trustProxyHops,
  matchmaking: Object.freeze({ enabled: false, deploymentId, adminUserIds: Object.freeze([...new Set(adminUserIds)]) }),
  port: Number(process.env.PORT || 4000),
  webOrigins,
  collegeDomains,
  jwtSecret,
  otpHmacKey,
  cookieSameSite,
  resendApiKey: process.env.RESEND_API_KEY?.trim() || '',
  emailFrom: process.env.EMAIL_FROM?.trim() || '',
  devPrintOtp: nodeEnv !== 'production' && process.env.DEV_PRINT_OTP === 'true',
  db: {
    host: required('DB_HOST'),
    port: Number(process.env.DB_PORT || 4000),
    user: required('DB_USER'),
    password: required('DB_PASSWORD'),
    database: required('DB_NAME'),
    ssl: dbSsl === 'true' ? { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true } : undefined
  }
});
