import {
  DEFAULT_DEV_API_URL,
  assertProdClientApiUrl,
  resolveDevClientApiUrl
} from './prod-origin.js';

export { assertProdClientApiUrl, resolveDevClientApiUrl };

function failBuildConfig(code, message) {
  const error = new Error(`[${code}] ${message}`);
  error.code = code;
  return error;
}

/**
 * Validate `VITE_API_URL` fail-closed for `vite build` while preserving local dev and E2E `serve` URLs.
 */
export function validateBuildApiUrl({ command = 'build', apiUrl } = {}) {
  const raw = typeof apiUrl === 'string' ? apiUrl.trim() : '';

  if (command === 'serve') {
    if (!raw) return DEFAULT_DEV_API_URL;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw failBuildConfig('VITE_API_URL_MALFORMED', 'VITE_API_URL must be a valid HTTP/HTTPS origin in development.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
      throw failBuildConfig('VITE_API_URL_MALFORMED', 'VITE_API_URL must be a bare http:// or https:// origin in development.');
    }
    return parsed.origin;
  }

  return assertProdClientApiUrl(raw);
}

/**
 * Render Cloudflare Pages `_headers` with root/entry no-cache revalidation, immutable hashed assets,
 * and a CSP permitting Google Fonts alongside environment-pinned HTTPS/WSS API endpoints.
 */
export function renderCloudflareHeaders({ apiOrigin = null } = {}) {
  let connectOrigins = "'self'";
  if (apiOrigin !== null && apiOrigin !== undefined) {
    const validatedOrigin = assertProdClientApiUrl(apiOrigin);
    const host = new URL(validatedOrigin).host;
    connectOrigins = `'self' https://${host} wss://${host}`;
  }

  const cspDirectives = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    `connect-src ${connectOrigins}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ];

  return [
    '/*',
    '  X-Content-Type-Options: nosniff',
    '  X-Frame-Options: DENY',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  Permissions-Policy: camera=(self), microphone=(self), geolocation=()',
    `  Content-Security-Policy: ${cspDirectives.join('; ')}`,
    '',
    '/',
    '  Cache-Control: public, max-age=0, must-revalidate',
    '',
    '/index.html',
    '  Cache-Control: public, max-age=0, must-revalidate',
    '',
    '/chatzy-home.png',
    '  Cache-Control: public, max-age=3600, must-revalidate',
    '',
    '/chatzy-symbol.svg',
    '  Cache-Control: public, max-age=3600, must-revalidate',
    '',
    '/assets/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    ''
  ].join('\n');
}
