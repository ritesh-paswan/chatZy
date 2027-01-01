import { config } from './config.js';
import { pool } from './db.js';
import { createServerLifecycle } from './server-lifecycle.js';

export const serverLifecycle = createServerLifecycle({
  config,
  pool,
  onForceExitTimeout: (_receipt, runtime) => {
    try { runtime?.httpServer?.closeAllConnections?.(); } catch {}
    const timer = setTimeout(() => process.exit(1), 25);
    timer.unref();
  }
});

try {
  await serverLifecycle.start();
} catch {
  // Sanitized error code and non-zero exitCode are recorded by serverLifecycle.
}
