import dotenv from 'dotenv';
import { isIP } from 'node:net';
import { hasValidEmailDeliveryConfig } from './email-config.js';
import { normalizeCollegeDomain } from './auth-utils.js';

// Prevent live-test, diagnostic, or disposable-DB runs from silently falling back to backend/.env.
const isolatedTestMode = process.env.CHATZY_DISABLE_DOTENV === '1'
  || process.env.CHATZY_DISPOSABLE_TEST_DB === '1'
  || process.env.CHATZY_INTEGRATION === '1'
  || process.env.CHATZY_FOUNDATION_INTEGRATION === '1'
  || process.env.CHATZY_LATENCY_DIAGNOSTIC === '1';
if (!isolatedTestMode) dotenv.config();

const nodeEnv = process.env.NODE_ENV ?? 'development';
if (!['development', 'test', 'production'].includes(nodeEnv)) throw new Error('NODE_ENV must be test, development or production.');
const host = process.env.HOST?.trim() || '127.0.0.1';
if (!isIP(host)) throw new Error('HOST must be an IP address.');
if (nodeEnv !== 'production' && host !== '127.0.0.1') throw new Error('Development and test servers must bind to HOST=127.0.0.1.');
const dbSsl = process.env.DB_SSL ?? 'true';
if (!['true', 'false'].includes(dbSsl)) throw new Error('DB_SSL must be true or false.');
if (nodeEnv === 'production' && dbSsl !== 'true') throw new Error('Production requires DB_SSL=true with certificate and hostname verification.');

function parseBoundedInteger(name, fallback, min, max) {
  const raw = process.env[name]?.trim();
  const value = raw ? (/^\d+$/.test(raw) ? Number(raw) : NaN) : fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return value;
}
const port = parseBoundedInteger('PORT', 4000, 0, 65535);
const dbPort = parseBoundedInteger('DB_PORT', 4000, 1, 65535);
const keepAliveTimeoutMs = parseBoundedInteger('HTTP_KEEP_ALIVE_TIMEOUT_MS', 65000, 1000, 290000);
const headersTimeoutMs = parseBoundedInteger('HTTP_HEADERS_TIMEOUT_MS', Math.max(66000, keepAliveTimeoutMs + 1000), 2000, 295000);
if (headersTimeoutMs <= keepAliveTimeoutMs) throw new Error('HTTP_HEADERS_TIMEOUT_MS must exceed HTTP_KEEP_ALIVE_TIMEOUT_MS.');
const requestTimeoutMs = parseBoundedInteger('HTTP_REQUEST_TIMEOUT_MS', 300000, 2000, 600000);
if (requestTimeoutMs < headersTimeoutMs) throw new Error('HTTP_REQUEST_TIMEOUT_MS must be greater than or equal to HTTP_HEADERS_TIMEOUT_MS.');

const matchmakingEnabled = process.env.MATCHMAKING_ENABLED ?? 'false';
if (!['true', 'false'].includes(matchmakingEnabled)) throw new Error('MATCHMAKING_ENABLED must be true or false.');
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const adminUserIds = (process.env.SAFETY_ADMIN_USER_IDS || '').split(',').map(value => value.trim()).filter(Boolean);
const deploymentId = process.env.MATCHMAKING_DEPLOYMENT_ID?.trim() || null;
if (adminUserIds.some(value => !idPattern.test(value)) || deploymentId !== null && !idPattern.test(deploymentId)) throw new Error('Safety administrator and matchmaking deployment identifiers must be canonical UUID v4 values.');
if (matchmakingEnabled === 'true' && deploymentId === null) throw new Error('MATCHMAKING_DEPLOYMENT_ID is required when MATCHMAKING_ENABLED=true.');
const shutdownTimeoutMs = parseBoundedInteger('MATCHMAKING_SHUTDOWN_TIMEOUT_MS', 5000, 1, 60000);
function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}
function splitCsv(input) { return input.split(',').map(v => v.trim().toLowerCase()).filter(Boolean); }

const jwtSecret = required('JWT_SECRET');
const otpHmacKey = required('OTP_HMAC_KEY');
if (jwtSecret.length < 32 || otpHmacKey.length < 32 || jwtSecret === otpHmacKey) throw new Error('JWT_SECRET and OTP_HMAC_KEY must be different strings of at least 32 characters.');
const rawCursorSecret = process.env.MATCHMAKING_CURSOR_SECRET?.trim() || '';
if (rawCursorSecret && (rawCursorSecret.length < 32 || rawCursorSecret === jwtSecret || rawCursorSecret === otpHmacKey)) throw new Error('MATCHMAKING_CURSOR_SECRET must be at least 32 characters and differ from authentication secrets.');

const webOrigins = required('WEB_ORIGINS').split(',').map(v => v.trim()).filter(Boolean);
const rawCollegeDomains = splitCsv(required('ALLOWED_COLLEGE_DOMAINS'));
if (!webOrigins.length || !rawCollegeDomains.length) throw new Error('Set at least one web origin and college domain.');
const collegeDomains = [];
for (const entry of rawCollegeDomains) {
  const normalized = normalizeCollegeDomain(entry);
  if (!normalized) throw new Error('ALLOWED_COLLEGE_DOMAINS contains an invalid domain.');
  if (!collegeDomains.includes(normalized)) collegeDomains.push(normalized);
}
const trustProxyHops = parseBoundedInteger('TRUST_PROXY_HOPS', 0, 0, 10);
const cookieSameSite = (process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
if (!['lax', 'strict', 'none'].includes(cookieSameSite)) throw new Error('Invalid COOKIE_SAMESITE');
if (cookieSameSite === 'none' && nodeEnv !== 'production') throw new Error('COOKIE_SAMESITE=none requires HTTPS production deployment.');

const brevoApiKey = process.env.BREVO_API_KEY?.trim() || '';
const resendApiKey = process.env.RESEND_API_KEY?.trim() || '';
const emailFrom = process.env.EMAIL_FROM?.trim() || '';
const emailRequired = process.env.EMAIL_REQUIRED ?? 'false';
if (!['true', 'false'].includes(emailRequired)) throw new Error('EMAIL_REQUIRED must be true or false.');
const emailDeliveryConfigured = hasValidEmailDeliveryConfig({ brevoApiKey, resendApiKey, emailFrom });
if (emailRequired === 'true' && !emailDeliveryConfigured) throw new Error('EMAIL_REQUIRED is true: valid BREVO_API_KEY (or legacy RESEND_API_KEY) and EMAIL_FROM are required.');

const baseConfig = {
  nodeEnv, host, trustProxyHops,
  matchmaking: Object.freeze({ enabled: matchmakingEnabled === 'true', deploymentId, adminUserIds: Object.freeze([...new Set(adminUserIds)]) }),
  port, shutdownTimeoutMs,
  httpTimeouts: Object.freeze({ keepAliveTimeoutMs, headersTimeoutMs, requestTimeoutMs }),
  webOrigins, collegeDomains, jwtSecret, otpHmacKey, cookieSameSite,
  emailRequired: emailRequired === 'true', emailDeliveryConfigured,
  devPrintOtp: nodeEnv !== 'production' && process.env.DEV_PRINT_OTP === 'true',
  db: {
    host: required('DB_HOST'), port: dbPort, user: required('DB_USER'), password: required('DB_PASSWORD'), database: required('DB_NAME'),
    ssl: dbSsl === 'true' ? { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true } : undefined
  }
};
Object.defineProperties(baseConfig, {
  brevoApiKey: { value: brevoApiKey, enumerable: false },
  resendApiKey: { value: resendApiKey, enumerable: false },
  emailFrom: { value: emailFrom, enumerable: false },
  ...(rawCursorSecret ? { matchmakingCursorSecret: { value: rawCursorSecret, enumerable: false } } : {})
});
export const config = Object.freeze(baseConfig);
