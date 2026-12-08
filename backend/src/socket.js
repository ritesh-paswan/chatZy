import { Server } from 'socket.io';
import { config } from './config.js';
import { COOKIE_NAME, sessionFromToken, onSessionRevoked } from './session.js';
import { readCookie } from './session-cookie.js';

export function attachSocketServer(server, { sessions = { sessionFromToken, onSessionRevoked }, gateway = null, origins = config.webOrigins } = {}) {
  const io = new Server(server, {
    cors: { origin: origins, credentials: true },
    maxHttpBufferSize: 10000,
    transports: ['websocket', 'polling']
  });
  const sessionRoom = id => `session:${id}`;
  const initializations = new WeakMap();
  const finishInitialization = socket => {
    const entry = initializations.get(socket); if (!entry) return;
    entry.guard.release(); socket.client.conn.off('close', entry.close); initializations.delete(socket);
  };
  const unsubscribe = sessions.onSessionRevoked?.(id => io.in(sessionRoom(id)).disconnectSockets(true)) ?? (() => {});
  server.once('close', unsubscribe);

  io.use(async (socket, next) => {
    try {
      const origin = socket.handshake.headers.origin;
      if (origin && !origins.includes(origin)) return next(new Error('Forbidden origin'));
      const token = readCookie(socket.handshake.headers.cookie, COOKIE_NAME);
      const guard = sessions.beginSocket?.(token);
      if (guard) {
        const entry = { guard, phase: 'authentication', close: null };
        entry.close = () => { guard.cancel(); if (entry.phase === 'accepted') finishInitialization(socket); };
        initializations.set(socket, entry); socket.client.conn.once('close', entry.close);
      }
      const authenticate = async budget => {
        const session = await sessions.sessionFromToken(token); budget?.check();
        if (!session) throw new Error('Authentication required');
        socket.data.user = session.user; socket.data.sessionId = session.id;
      };
      if (guard) await guard.run(authenticate); else await authenticate();
      const entry = initializations.get(socket); if (entry) entry.phase = 'accepted';
      if (socket.client.conn.readyState !== 'open') { finishInitialization(socket); return next(new Error('Authentication required')); }
      next();
    } catch {
      finishInitialization(socket);
      next(new Error('Authentication required'));
    }
  });

  io.on('connection', async socket => {
    let expiryTimer;
    socket.once('disconnect', () => clearTimeout(expiryTimer));
    try {
      const entry = initializations.get(socket); if (entry) entry.phase = 'registration';
      const initialize = async budget => {
      await socket.join(sessionRoom(socket.data.sessionId));
      budget?.check();
      // Close the lookup/join race: a logout before joining must not leave a live socket.
      const token = readCookie(socket.handshake.headers.cookie, COOKIE_NAME);
      const session = await sessions.sessionFromToken(token);
      budget?.check();
      if (!session || !socket.connected) return socket.disconnect(true);
      expiryTimer = setTimeout(() => socket.disconnect(true), Math.max(0, session.expiresAt - Date.now()));
      expiryTimer.unref();
      // This tests authenticated real-time access; there is NO matching queue yet.
      socket.emit('authenticated', { userId: session.user.id });
      if (gateway) await gateway.attach(socket, token);
      budget?.check();
      };
      if (entry) await entry.guard.run(initialize); else await initialize();
    } catch { socket.disconnect(true); }
    finally { finishInitialization(socket); }
  });
  return io;
}
