import { createServer } from 'node:http';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { pool } from './db.js';
import { authRouter } from './auth-routes.js';
import { attachSocketServer } from './socket.js';
import { apiErrorHandler, safeErrorCode } from './http-errors.js';

const app = express();
app.disable('x-powered-by');
if (config.nodeEnv === 'production' && config.trustProxyHops > 0) app.set('trust proxy', config.trustProxyHops);
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || config.webOrigins.includes(origin)) return callback(null, true);
    const error = new Error('CORS origin not allowed');
    error.status = 403;
    callback(error);
  },
  credentials: true,
}));

// CSRF defense for cookie-authenticated mutation requests in browser contexts.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      origin && !config.webOrigins.includes(origin)) {
    return res.status(403).json({ error: 'Forbidden origin' });
  }
  next();
});
app.use(express.json({ limit: '16kb', type: 'application/json' }));
app.use(cookieParser());
app.use('/api', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 150,
  standardHeaders: 'draft-7',
  legacyHeaders: false
}));

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'chatzy-api' }));
app.use('/api/auth', authRouter);
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
app.use(apiErrorHandler);

const httpServer = createServer(app);
attachSocketServer(httpServer);

try {
  await pool.query('SELECT 1 AS ok');
  await pool.query('SELECT id, user_id, expires_at, revoked_at FROM auth_sessions LIMIT 0');
  httpServer.listen(config.port, config.host, () => {
    const { address, port } = httpServer.address();
    const host = address.includes(':') ? `[${address}]` : address;
    console.info(`chatZy API listening at http://${host}:${port}`);
    console.info(`Allowed institution domains: ${config.collegeDomains.join(', ')}`);
  });
} catch (error) {
  console.error('Database connection failed:', safeErrorCode(error));
  process.exitCode = 1;
  await pool.end();
}
