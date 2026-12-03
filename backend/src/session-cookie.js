export const COOKIE_NAME = 'chatzy_session';

export function readCookie(header, name = COOKIE_NAME) {
  if (typeof header !== 'string' || !header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1 || part.slice(0, index).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(index + 1).trim()); }
    catch { return null; }
  }
  return null;
}
