const SIMPLE_FORM_MEDIA_TYPES = new Set([
  'application/x-www-form-urlencoded',
  'multipart/form-data',
  'text/plain'
]);
const POLLING_DISALLOWED_MEDIA_TYPES = new Set([
  'application/x-www-form-urlencoded',
  'multipart/form-data'
]);
const VALID_FETCH_SITES = new Set(['same-origin', 'same-site', 'cross-site', 'none']);
const SECURITY_SENSITIVE_HEADERS = new Set([
  'origin',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
  'referer',
  'content-type'
]);
const HAS_CONTROL_OR_NON_ASCII_WS = /[\u0000-\u0008\u000a-\u001f\u007f\u0080-\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
const HAS_ANY_WHITESPACE = /\s/;
const MULTI_URL_REFERER_PATTERN = /,(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const TOKEN_CHAR_MEDIA_TYPE = /^[!#$%&'*+\-.^_`|~0-9a-z]+\/[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const VALID_MEDIA_PARAM = /^[!#$%&'*+\-.^_`|~0-9a-z]+=(?:"(?:[^"\\\u0000-\u001f\u007f]|\\[^\u0000-\u001f\u007f])*"|[!#$%&'*+\-.^_`|~0-9a-z]+)$/i;

function collectRawSecurityHeaders(req) {
  const raw = req?.rawHeaders;
  if (raw === undefined) {
    return { hasRaw: false, invalid: false, duplicates: new Set(), values: new Map() };
  }
  if (!Array.isArray(raw) || raw.length % 2 !== 0) {
    return { hasRaw: true, invalid: true, duplicates: new Set(), values: new Map() };
  }
  const duplicates = new Set();
  const values = new Map();
  for (let i = 0; i < raw.length; i += 2) {
    const rawName = raw[i];
    const rawValue = raw[i + 1];
    if (typeof rawName !== 'string' || typeof rawValue !== 'string') {
      return { hasRaw: true, invalid: true, duplicates, values };
    }
    const trimmedName = rawName.trim();
    const lower = trimmedName.toLowerCase();
    if (!SECURITY_SENSITIVE_HEADERS.has(lower)) continue;
    // Security header names must never carry padding whitespace, and values must not carry CR/LF/NUL/CTL or non-ASCII space.
    if (rawName !== trimmedName || HAS_CONTROL_OR_NON_ASCII_WS.test(rawValue) || rawValue.includes('\t')) {
      return { hasRaw: true, invalid: true, duplicates, values };
    }
    if (values.has(lower)) {
      duplicates.add(lower);
    } else {
      values.set(lower, rawValue);
    }
  }
  return { hasRaw: true, invalid: false, duplicates, values };
}

function readSingleHeader(headers, name, rawState, { allowWhitespace = false } = {}) {
  if (rawState?.invalid) {
    return { present: true, invalid: true, value: null };
  }
  if (rawState?.duplicates?.has(name)) {
    return { present: true, invalid: true, value: null };
  }
  const headerVal = headers?.[name];
  const hasHeader = headers !== undefined && headerVal !== undefined;
  const hasRaw = rawState?.values?.has(name) ?? false;
  const rawVal = hasRaw ? rawState.values.get(name) : undefined;

  if (!hasHeader && !hasRaw) {
    return { present: false, invalid: false, value: null };
  }
  if (hasHeader && typeof headerVal !== 'string') {
    return { present: true, invalid: true, value: null };
  }
  if (hasRaw && hasHeader && rawVal.trim() !== headerVal.trim()) {
    return { present: true, invalid: true, value: null };
  }

  const raw = hasRaw ? rawVal : headerVal;
  if (HAS_CONTROL_OR_NON_ASCII_WS.test(raw) || raw.includes('\t')) {
    return { present: true, invalid: true, value: null };
  }
  const value = allowWhitespace ? raw.trim() : raw;
  if (!value || (!allowWhitespace && HAS_ANY_WHITESPACE.test(value))) {
    return { present: true, invalid: true, value: null };
  }
  return { present: true, invalid: false, value };
}

/** Validate a serialized HTTP Origin strictly against RFC 6454 origin syntax over the full input. */
export function parseStrictOrigin(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue || rawValue === 'null') return null;
  if (HAS_CONTROL_OR_NON_ASCII_WS.test(rawValue) || HAS_ANY_WHITESPACE.test(rawValue)) return null;
  if (rawValue.includes(',') || rawValue.includes('@')) return null;
  let parsed;
  try {
    parsed = new URL(rawValue);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    return null;
  }
  if (parsed.origin !== rawValue) {
    return null;
  }
  return parsed.origin;
}

function parseStrictRefererOrigin(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue) return null;
  if (HAS_CONTROL_OR_NON_ASCII_WS.test(rawValue) || HAS_ANY_WHITESPACE.test(rawValue)) return null;
  if (!/^https?:\/\//i.test(rawValue) || MULTI_URL_REFERER_PATTERN.test(rawValue)) return null;
  if (/^https?:\/\/[^/?#]*@/i.test(rawValue)) return null;
  let parsed;
  try {
    parsed = new URL(rawValue);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username
    || parsed.password
    || parsed.origin === 'null'
  ) {
    return null;
  }
  return parsed.origin;
}

function parseContentTypeEssence(rawValue) {
  if (typeof rawValue !== 'string' || HAS_CONTROL_OR_NON_ASCII_WS.test(rawValue) || rawValue.includes('\t')) {
    return { invalid: true, essence: null };
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { invalid: true, essence: null };
  }
  // Reject unquoted commas (comma-joined media types) and unclosed/dangling quotes, then split parameters cleanly.
  const segments = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && inQuotes) { escaped = true; continue; }
    if (ch === '"') { inQuotes = !inQuotes; continue; }
    if (!inQuotes && ch === ',') {
      return { invalid: true, essence: null };
    }
    if (!inQuotes && ch === ';') {
      segments.push(trimmed.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (inQuotes || escaped) {
    return { invalid: true, essence: null };
  }
  segments.push(trimmed.slice(start).trim());

  const essence = segments[0]?.toLowerCase() ?? '';
  if (!TOKEN_CHAR_MEDIA_TYPE.test(essence)) {
    return { invalid: true, essence: null };
  }
  for (let i = 1; i < segments.length; i++) {
    if (!VALID_MEDIA_PARAM.test(segments[i])) {
      return { invalid: true, essence: null };
    }
  }
  return { invalid: false, essence };
}

/** Detect duplicated, control-character-tainted, or syntactically invalid security headers early (e.g. before CORS). */
export function hasMalformedSecurityHeaders(req) {
  const rawState = collectRawSecurityHeaders(req);
  if (rawState.invalid || rawState.duplicates.size > 0) {
    return true;
  }
  const headers = req?.headers;
  for (const name of ['origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user', 'referer']) {
    const header = readSingleHeader(headers, name, rawState);
    if (header.invalid) return true;
  }
  const origin = readSingleHeader(headers, 'origin', rawState);
  if (origin.present && origin.value !== 'null' && parseStrictOrigin(origin.value) === null) {
    return true;
  }
  const contentType = readSingleHeader(headers, 'content-type', rawState, { allowWhitespace: true });
  if (contentType.invalid) return true;
  if (contentType.present && parseContentTypeEssence(contentType.value).invalid) {
    return true;
  }
  return false;
}

/** Enforce strict Content-Type validation for Engine.IO polling POST packets. */
export function hasDisallowedPollingContentType(req) {
  const rawState = collectRawSecurityHeaders(req);
  const contentType = readSingleHeader(req?.headers, 'content-type', rawState, { allowWhitespace: true });
  if (!contentType.present) return false;
  if (contentType.invalid) return true;
  const parsed = parseContentTypeEssence(contentType.value);
  return parsed.invalid || POLLING_DISALLOWED_MEDIA_TYPES.has(parsed.essence);
}

/**
 * Enforce allowlisted Origin and browser Fetch Metadata / Referer / form CSRF protections.
 * Policy: missing Origin is NOT implicitly trusted if any browser signal (Fetch Metadata,
 * Referer, form Content-Type, or malformed/duplicate security headers) is untrusted or contradictory;
 * non-browser clients omitting Origin and browser CSRF headers remain permitted where configured.
 */
export function hasUntrustedHttpOrigin(req, webOrigins = [], { rejectFormContentType = false } = {}) {
  const rawState = collectRawSecurityHeaders(req);
  if (rawState.invalid || rawState.duplicates.size > 0) {
    return true;
  }
  const headers = req?.headers;
  const origin = readSingleHeader(headers, 'origin', rawState);
  const secFetchSite = readSingleHeader(headers, 'sec-fetch-site', rawState);
  const secFetchMode = readSingleHeader(headers, 'sec-fetch-mode', rawState);
  const secFetchDest = readSingleHeader(headers, 'sec-fetch-dest', rawState);
  const secFetchUser = readSingleHeader(headers, 'sec-fetch-user', rawState);
  const referer = readSingleHeader(headers, 'referer', rawState);

  if (
    origin.invalid
    || secFetchSite.invalid
    || secFetchMode.invalid
    || secFetchDest.invalid
    || secFetchUser.invalid
    || referer.invalid
  ) {
    return true;
  }

  if (secFetchSite.present && !VALID_FETCH_SITES.has(secFetchSite.value.toLowerCase())) {
    return true;
  }

  let originOrigin = null;
  if (origin.present) {
    originOrigin = parseStrictOrigin(origin.value);
    if (!originOrigin || !webOrigins.includes(originOrigin)) {
      return true;
    }
    if (secFetchSite.present && secFetchSite.value.toLowerCase() === 'none') {
      return true;
    }
  } else {
    const mode = secFetchMode.present ? secFetchMode.value.toLowerCase() : null;
    if (secFetchSite.present && !['same-origin', 'same-site'].includes(secFetchSite.value.toLowerCase())) {
      return true;
    }
    // Undici/Node fetch() omits Origin and Sec-Fetch-Site while defaulting to Sec-Fetch-Mode: cors;
    // any other Fetch Metadata signal without Sec-Fetch-Site, or cors/websocket Fetch Metadata without Origin, fails closed.
    if ((secFetchDest.present || secFetchUser.present || (mode && mode !== 'cors')) && !secFetchSite.present) {
      return true;
    }
    if (secFetchSite.present && mode && ['cors', 'websocket'].includes(mode)) {
      return true;
    }
  }

  if (referer.present) {
    const refOrigin = parseStrictRefererOrigin(referer.value);
    if (!refOrigin || !webOrigins.includes(refOrigin)) {
      return true;
    }
    if (origin.present && refOrigin !== originOrigin) {
      return true;
    }
  }

  if (rejectFormContentType) {
    const contentType = readSingleHeader(headers, 'content-type', rawState, { allowWhitespace: true });
    if (contentType.invalid) {
      return true;
    }
    if (contentType.present) {
      const parsedCt = parseContentTypeEssence(contentType.value);
      if (parsedCt.invalid || SIMPLE_FORM_MEDIA_TYPES.has(parsedCt.essence)) {
        return true;
      }
    }
  }

  return false;
}

const TRANSIENT_DB_503_MESSAGES = Object.freeze({
  BUSY: 'Server is temporarily busy. Please try again shortly.',
  DB_ADMISSION_TIMEOUT: 'Database admission timed out. Please try again shortly.',
  DB_CONNECTION_TIMEOUT: 'Database connection timed out. Please try again shortly.',
  DB_OPERATION_TIMEOUT: 'Database operation timed out. Please try again shortly.'
});

export function apiErrorHandler(error, _req, res, _next) {
  if (error.status === 403) return res.status(403).json({ error: 'Forbidden origin' });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body.' });
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large.' });
  if (error.status === 503 && typeof error.code === 'string' && Object.hasOwn(TRANSIENT_DB_503_MESSAGES, error.code)) {
    console.error('API error:', safeErrorCode(error));
    return res.status(503).json({ error: TRANSIENT_DB_503_MESSAGES[error.code], code: error.code });
  }
  console.error('API error:', safeErrorCode(error));
  res.status(500).json({ error: 'Internal server error' });
}
export function safeErrorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
    ? error.code : 'UNEXPECTED_ERROR';
}
