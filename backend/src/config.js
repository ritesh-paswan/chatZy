import 'dotenv/config';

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

const nodeEnv = process.env.NODE_ENV || 'development';
const cookieSameSite = (process.env.COOKIE_SAMESITE || 'lax').toLowerCase();
if (!['lax', 'strict', 'none'].includes(cookieSameSite)) throw new Error('Invalid COOKIE_SAMESITE');
if (cookieSameSite === 'none' && nodeEnv !== 'production') {
  throw new Error('COOKIE_SAMESITE=none requires HTTPS production deployment.');
}

export const config = Object.freeze({
  nodeEnv,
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
    ssl: process.env.DB_SSL !== 'false' ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : undefined
  }
});
