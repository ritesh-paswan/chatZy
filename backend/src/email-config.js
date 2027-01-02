import { normalizeEmail } from './auth-utils.js';

const CONTROL_CHARS_RE = /[\r\n\x00-\x1F\x7F]/;
const BRACKETED_SENDER_RE = /^([^<>]*?)<([^<>]+)>$/;
const DISALLOWED_DISPLAY_NAME_CHARS_RE = /[@,;:\\]/;
const PLACEHOLDER_SENDER_DOMAIN_RE = /^(?:[a-z0-9-]+\.)*your-verified-domain\.com$/i;

/**
 * Parse and strictly validate an `EMAIL_FROM` header value in either bare-email or
 * display-name (`Name <addr@domain>`) format for both Brevo and legacy Resend delivery.
 */
export function parseEmailSender(emailFrom) {
  if (typeof emailFrom !== 'string' || CONTROL_CHARS_RE.test(emailFrom)) return null;
  const raw = emailFrom.trim();
  if (!raw) return null;

  let displayName = '';
  let rawAddress = raw;

  if (raw.includes('<') || raw.includes('>')) {
    const match = BRACKETED_SENDER_RE.exec(raw);
    if (!match) return null;

    const rawDisplay = match[1].trim();
    rawAddress = match[2];
    if (!rawAddress || /\s/.test(rawAddress)) return null;

    if (rawDisplay) {
      let unquoted = rawDisplay;
      if (rawDisplay.startsWith('"') || rawDisplay.endsWith('"')) {
        const quotedMatch = /^"([^"]*)"$/.exec(rawDisplay);
        if (!quotedMatch) return null;
        unquoted = quotedMatch[1].trim();
        if (!unquoted) return null;
      }
      displayName = unquoted.replace(/\s+/g, ' ');
      if (displayName.length > 100 || DISALLOWED_DISPLAY_NAME_CHARS_RE.test(displayName)) return null;
    }
  } else if (/\s/.test(rawAddress)) {
    return null;
  }

  const normalizedEmail = normalizeEmail(rawAddress);
  if (!normalizedEmail) return null;
  const domain = normalizedEmail.slice(normalizedEmail.lastIndexOf('@') + 1);
  if (PLACEHOLDER_SENDER_DOMAIN_RE.test(domain)) return null;

  return Object.freeze({
    name: displayName || 'chatZy',
    email: normalizedEmail,
    raw
  });
}

/**
 * Validate supported email-provider credentials without exposing secrets or sender addresses.
 */
export function hasValidEmailDeliveryConfig({ brevoApiKey, resendApiKey, emailFrom } = {}) {
  const apiKey = typeof brevoApiKey === 'string' && brevoApiKey
    ? brevoApiKey
    : resendApiKey;
  if (typeof apiKey !== 'string' || !apiKey) return false;
  if (/[\s\x00-\x1F\x7F]/.test(apiKey)) return false;
  return parseEmailSender(emailFrom) !== null;
}
