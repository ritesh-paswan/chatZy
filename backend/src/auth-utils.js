import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const OTP_WINDOW_MS = 15 * 60 * 1000;
export const OTP_MAX_PER_WINDOW = 3;
export const OTP_MAX_ATTEMPTS = 5;

const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_TLD_PATTERN = /^[a-z]{2,63}$/;

export function normalizeCollegeDomain(value) {
  if (typeof value !== 'string') return null;
  const domain = value.trim().toLowerCase();
  if (domain.length < 4 || domain.length > 253) return null;
  if (/[^a-z0-9.-]/.test(domain) || domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) {
    return null;
  }
  const labels = domain.split('.');
  if (labels.length < 2) return null;
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    if (!DOMAIN_LABEL_PATTERN.test(label)) return null;
    if (i === labels.length - 1 && !DOMAIN_TLD_PATTERN.test(label)) return null;
  }
  return domain;
}

export function normalizeCollegeDomains(domains) {
  if (!Array.isArray(domains)) return [];
  const normalized = [];
  const seen = new Set();
  for (const item of domains) {
    const clean = normalizeCollegeDomain(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }
  return normalized;
}

export function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length < 6 || email.length > 254) return null;
  const atIndex = email.indexOf('@');
  if (atIndex <= 0 || atIndex !== email.lastIndexOf('@')) return null;
  const localPart = email.slice(0, atIndex);
  const domainPart = normalizeCollegeDomain(email.slice(atIndex + 1));
  if (!domainPart) return null;
  if (localPart.length > 64 || localPart.startsWith('.') || localPart.endsWith('.') || localPart.includes('..')) return null;
  // Deliberately conservative email parser for institutional addresses.
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(localPart)) return null;
  return `${localPart}@${domainPart}`;
}

export function isAllowedEmail(email, allowedDomains) {
  const normalized = normalizeEmail(email);
  if (!normalized) return false;
  const allowed = normalizeCollegeDomains(allowedDomains);
  const domain = normalized.slice(normalized.lastIndexOf('@') + 1);
  return allowed.includes(domain); // exact match: no suffix spoofing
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
