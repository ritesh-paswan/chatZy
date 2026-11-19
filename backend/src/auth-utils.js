import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const OTP_WINDOW_MS = 15 * 60 * 1000;
export const OTP_MAX_PER_WINDOW = 3;
export const OTP_MAX_ATTEMPTS = 5;

export function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length < 5 || email.length > 254) return null;
  // Deliberately conservative email parser for institutional addresses.
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)) return null;
  const localPart = email.split('@')[0];
  if (localPart.length > 64 || localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) return null;
  return email;
}

export function isAllowedEmail(email, allowedDomains) {
  if (!email) return false;
  const domain = email.slice(email.lastIndexOf('@') + 1);
  return allowedDomains.includes(domain); // exact match: no suffix spoofing
}

export function normalizeDisplayName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 60 || /[\x00-\x1F\x7F<>]/.test(name)) return null;
  return name;
}

export function isValidOtp(code) {
  return typeof code === 'string' && /^\d{6}$/.test(code);
}

export function generateOtp() {
  return String(randomInt(0, 1000000)).padStart(6, '0');
}

export function otpHash(email, code, key) {
  return createHmac('sha256', key).update(`${email}\0${code}`).digest('hex');
}

export function safeHashEquals(first, second) {
  if (typeof first !== 'string' || typeof second !== 'string') return false;
  if (!/^[a-f0-9]{64}$/i.test(first) || !/^[a-f0-9]{64}$/i.test(second)) return false;
  return timingSafeEqual(Buffer.from(first, 'hex'), Buffer.from(second, 'hex'));
}
