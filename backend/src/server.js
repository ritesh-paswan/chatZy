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

const app = express();
app.disable('x-powered-by');
if (config.nodeEnv === 'production') app.set('trust proxy', 1);
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || config.webOrigins.includes(origin)) return callback(null, true);
    callback(new Error('CORS origin not allowed'));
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

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'campusconnect-api' }));
app.use('/api/auth', authRouter);
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((error, _req, res, _next) => {
  console.error('API error:', error.message);
  res.status(500).json({ error: 'Internal server error' });
});

const httpServer = createServer(app);
attachSocketServer(httpServer);

try {
  await pool.query('SELECT 1 AS ok');
  httpServer.listen(config.port, () => {
    console.info(`CampusConnect API listening at http://localhost:${config.port}`);
    console.info(`Allowed institution domains: ${config.collegeDomains.join(', ')}`);
  });
} catch (error) {
  console.error('Database connection failed:', error.message);
  process.exitCode = 1;
  await pool.end();
}
