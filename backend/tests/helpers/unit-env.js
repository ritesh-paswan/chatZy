import { randomBytes } from 'node:crypto';

// These process-local values override dotenv. Unit tests never use local DB credentials.
Object.assign(process.env, {
  NODE_ENV: 'development', PORT: '4000', WEB_ORIGINS: 'http://localhost:5173',
  HOST: '127.0.0.1',
  TRUST_PROXY_HOPS: '0',
  ALLOWED_COLLEGE_DOMAINS: 'college.test', DB_HOST: 'unit.invalid', DB_PORT: '4000',
  DB_USER: 'unit-unused', DB_PASSWORD: 'unit-unused', DB_NAME: 'unit-unused', DB_SSL: 'false',
  JWT_SECRET: randomBytes(32).toString('hex'), OTP_HMAC_KEY: randomBytes(32).toString('hex'),
  DEV_PRINT_OTP: 'true', BREVO_API_KEY: '', RESEND_API_KEY: '', EMAIL_FROM: '', COOKIE_SAMESITE: 'lax'
});
