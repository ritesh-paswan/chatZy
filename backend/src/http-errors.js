export function apiErrorHandler(error, _req, res, _next) {
  if (error.status === 403) return res.status(403).json({ error: 'Forbidden origin' });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body.' });
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large.' });
  console.error('API error:', safeErrorCode(error));
  res.status(500).json({ error: 'Internal server error' });
}
export function safeErrorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
    ? error.code : 'UNEXPECTED_ERROR';
}
