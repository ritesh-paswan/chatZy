import 'dotenv/config';
import { isIP } from 'node:net';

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
