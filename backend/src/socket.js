import { Server } from 'socket.io';
import { config } from './config.js';
import { COOKIE_NAME, userFromSession } from './session.js';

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

  io.use(async (socket, next) => {
    try {
      const origin = socket.handshake.headers.origin;
      if (origin && !config.webOrigins.includes(origin)) return next(new Error('Forbidden origin'));
      const token = readCookie(socket.handshake.headers.cookie, COOKIE_NAME);
      const user = await userFromSession(token);
      if (!user) return next(new Error('Authentication required'));
      socket.data.user = user;
      next();
    } catch {
      next(new Error('Authentication required'));
    }
  });

  io.on('connection', socket => {
    // This tests authenticated real-time access; there is NO matching queue yet.
    socket.emit('authenticated', { userId: socket.data.user.id });
  });
  return io;
}
