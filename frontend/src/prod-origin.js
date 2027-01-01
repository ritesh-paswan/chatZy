export const DEFAULT_DEV_API_URL = 'http://localhost:4000';

const LOCAL_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  '127.0.0.1',
  '::',
  '[::]',
  '::1',
  '[::1]',
  '0.0.0.0',
  '[::ffff:7f00:1]',
  '[::ffff:0:0]'
]);

function failOrigin(code, message) {
  const error = new Error(`[${code}] ${message}`);
  error.code = code;
  return error;
}

function isDisallowedBuildHost(hostname) {
  // Strip trailing DNS root dots so FQDN forms like `localhost.` or `127.0.0.1.` cannot bypass checks.
  const lower = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  return !lower
    || LOCAL_HOSTS.has(lower)
    || lower.endsWith('.localhost')
    || lower.endsWith('.localhost.localdomain')
    || lower.endsWith('.local')
    || lower.endsWith('.localdomain')
    || lower.startsWith('127.')
    || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/i.test(lower);
}

/**
 * Strictly validate that a configured build/runtime API URL is an explicit HTTPS non-loopback origin.
 */
export function assertProdClientApiUrl(rawApiUrl) {
  const raw = typeof rawApiUrl === 'string' ? rawApiUrl.trim() : '';
  if (!raw) {
    throw failOrigin(
      'VITE_API_URL_MISSING',
      'Staging/production Vite builds require an explicit HTTPS VITE_API_URL origin (e.g. https://api-staging.<domain>).'
    );
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw failOrigin('VITE_API_URL_MALFORMED', 'VITE_API_URL must be a valid URL origin (https://<host>).');
  }

  if (parsed.username || parsed.password || !parsed.hostname || parsed.hostname.includes('..')) {
    throw failOrigin('VITE_API_URL_MALFORMED', 'VITE_API_URL must be a well-formed origin without credentials.');
  }
  if (parsed.protocol !== 'https:') {
    throw failOrigin('VITE_API_URL_HTTPS_REQUIRED', 'Staging/production VITE_API_URL must use https://.');
  }
  if (isDisallowedBuildHost(parsed.hostname)) {
    throw failOrigin('VITE_API_URL_LOCALHOST', 'Staging/production builds must not embed loopback API URLs.');
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw failOrigin('VITE_API_URL_NOT_ORIGIN', 'VITE_API_URL must be a bare origin without path, query, or hash segments.');
  }

  return parsed.origin;
}

/**
 * Dev and unit-test fallback API origin resolver; tree-shaken out of Vite production builds.
 */
export function resolveDevClientApiUrl(rawApiUrl) {
  if (import.meta.env?.PROD) {
    return assertProdClientApiUrl(rawApiUrl ?? import.meta.env?.VITE_API_URL);
  }
  const trimmed = typeof rawApiUrl === 'string' ? rawApiUrl.trim().replace(/\/+$/, '') : '';
  return trimmed || DEFAULT_DEV_API_URL;
}
