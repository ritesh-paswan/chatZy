import { Server } from 'socket.io';
import { config } from './config.js';
import { COOKIE_NAME, sessionFromToken, onSessionRevoked } from './session.js';

function readCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(index + 1).trim()); }
    catch { return null; }
  }
  return null;
}

export function attachSocketServer(server) {
  const io = new Server(server, {
    cors: { origin: config.webOrigins, credentials: true },
    maxHttpBufferSize: 10000,
    transports: ['websocket', 'polling']
  });
  const sessionRoom = id => `session:${id}`;
  const unsubscribe = onSessionRevoked(id => io.in(sessionRoom(id)).disconnectSockets(true));
  server.once('close', unsubscribe);

  io.use(async (socket, next) => {
    try {
      const origin = socket.handshake.headers.origin;
      if (origin && !config.webOrigins.includes(origin)) return next(new Error('Forbidden origin'));
      const token = readCookie(socket.handshake.headers.cookie, COOKIE_NAME);
      const session = await sessionFromToken(token);
      if (!session) return next(new Error('Authentication required'));
      socket.data.user = session.user;
      socket.data.sessionId = session.id;
      next();
    } catch {
      next(new Error('Authentication required'));
    }
  });

  io.on('connection', async socket => {
    let expiryTimer;
    socket.once('disconnect', () => clearTimeout(expiryTimer));
    try {
      await socket.join(sessionRoom(socket.data.sessionId));
      // Close the lookup/join race: a logout before joining must not leave a live socket.
      const token = readCookie(socket.handshake.headers.cookie, COOKIE_NAME);
      const session = await sessionFromToken(token);
      if (!session || !socket.connected) return socket.disconnect(true);
      expiryTimer = setTimeout(() => socket.disconnect(true), Math.max(0, session.expiresAt - Date.now()));
      expiryTimer.unref();
      // This tests authenticated real-time access; there is NO matching queue yet.
      socket.emit('authenticated', { userId: session.user.id });
    } catch { socket.disconnect(true); }
  });
  return io;
}
