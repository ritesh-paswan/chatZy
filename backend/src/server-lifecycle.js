import { createMatchmakingRuntime } from './matchmaking/runtime.js';
import { FoundationError } from './matchmaking/validation.js';
import { safeErrorCode } from './http-errors.js';
import { COOKIE_NAME } from './session-cookie.js';

function assertLifecycleDependencies(config, pool, createRuntime) {
  if (!config || typeof config !== 'object'
    || !config.matchmaking || typeof config.matchmaking.enabled !== 'boolean'
    || !Array.isArray(config.collegeDomains) || !Array.isArray(config.webOrigins)
    || typeof config.jwtSecret !== 'string' || typeof config.otpHmacKey !== 'string') {
    throw new FoundationError('FOUNDATION_CONFIGURATION_INVALID', 500);
  }
  if (!pool || typeof pool.query !== 'function' || typeof pool.execute !== 'function') {
    throw new FoundationError('FOUNDATION_CONFIGURATION_INVALID', 500);
  }
  if (typeof createRuntime !== 'function') {
    throw new FoundationError('FOUNDATION_CONFIGURATION_INVALID', 500);
  }
}

/**
 * Manage one idempotent server runtime lifecycle with bounded SIGTERM/SIGINT graceful shutdown.
 */
export function createServerLifecycle({
  config,
  pool,
  createRuntime = createMatchmakingRuntime,
  logger = console,
  signals = ['SIGTERM', 'SIGINT'],
  processTarget = process,
  exitOnFailure = true,
  runtimeOptions = {},
  onForceExitTimeout = null
} = {}) {
  assertLifecycleDependencies(config, pool, createRuntime);

  const signalNames = [...new Set(Array.isArray(signals) ? signals.filter(Boolean) : [])];
  const configuredClosePool = runtimeOptions.closePool ?? true;
  const defaultShutdownTimeoutMs = runtimeOptions.shutdownTimeoutMs ?? config.shutdownTimeoutMs ?? 5000;

  let runtime = null;
  let startPromise = null;
  let startReceipt = null;
  let startFailed = false;
  let closing = false;
  let shutdownPromise = null;
  let settledShutdownReceipt = null;
  let poolClosedFallback = false;
  let signalPromise = null;
  const registeredSignals = new Map();

  function detachSignals() {
    if (typeof processTarget?.off !== 'function') return;
    for (const [signal, listener] of registeredSignals.entries()) {
      processTarget.off(signal, listener);
    }
    registeredSignals.clear();
  }

  function attachSignals() {
    if (typeof processTarget?.on !== 'function' || registeredSignals.size > 0) return;
    for (const signal of signalNames) {
      const listener = () => {
        void handleSignal(signal);
      };
      registeredSignals.set(signal, listener);
      processTarget.on(signal, listener);
    }
  }

  function logListening(addr, startResult) {
    if (!addr || typeof addr !== 'object' || !addr.address) return;
    const displayHost = addr.address.includes(':') ? `[${addr.address}]` : addr.address;
    logger.info?.(`chatZy API listening at http://${displayHost}:${addr.port}`);
    logger.info?.(`Allowed institution domains: ${config.collegeDomains.join(', ')}`);
    logger.info?.(`Email delivery configured: ${Boolean(config.emailDeliveryConfigured)}`);
    if (runtime?.enabled) {
      logger.info?.(
        `Matchmaking runtime active (availability=${startResult.availability}, deploymentId=${runtime.deploymentId})`
      );
    }
  }

  async function closePoolIfUnowned() {
    if (!configuredClosePool || poolClosedFallback || typeof pool?.end !== 'function') return false;
    poolClosedFallback = true;
    await pool.end().catch(() => {});
    return true;
  }

  function buildRuntime() {
    if (runtime) return runtime;
    runtime = createRuntime({
      enabled: config.matchmaking.enabled,
      pool,
      closePool: true,
      deploymentId: config.matchmaking.deploymentId,
      collegeDomains: config.collegeDomains,
      adminUserIds: config.matchmaking.adminUserIds,
      webOrigins: config.webOrigins,
      jwtSecret: config.jwtSecret,
      otpHmacKey: config.otpHmacKey,
      ...(config.matchmakingCursorSecret !== undefined ? { cursorSecret: config.matchmakingCursorSecret } : {}),
      cookieName: COOKIE_NAME,
      nodeEnv: config.nodeEnv,
      host: config.host,
      port: config.port,
      trustProxyHops: config.trustProxyHops,
      shutdownTimeoutMs: defaultShutdownTimeoutMs,
      ...(config.httpTimeouts !== undefined ? { httpTimeouts: config.httpTimeouts } : {}),
      ...runtimeOptions
    });
    return runtime;
  }

  /** Create and start the configured runtime once; coalesce concurrent calls. */
  async function start({ listen = true } = {}) {
    if (closing || shutdownPromise || settledShutdownReceipt || startFailed) {
      throw new FoundationError('SERVICE_UNAVAILABLE', 503);
    }
    if (startReceipt) return { ...startReceipt };
    if (startPromise) return startPromise;

    startPromise = (async () => {
      attachSignals();
      try {
        const instance = buildRuntime();
        const result = await instance.start({ listen });
        if (closing) {
          throw new FoundationError('SERVICE_UNAVAILABLE', 503);
        }
        startReceipt = Object.freeze({ ...result });
        logListening(instance.httpServer?.address?.(), result);
        return { ...startReceipt };
      } catch (error) {
        startFailed = true;
        if (!runtime) {
          await closePoolIfUnowned();
        }
        if (!closing) {
          detachSignals();
          logger.error?.('Server startup failed:', safeErrorCode(error));
          if (exitOnFailure && processTarget) {
            processTarget.exitCode = 1;
          }
        }
        throw error;
      }
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  /** Stop accepting requests, drain active work within bounded time, and close resources once. */
  async function shutdown({ reason = 'manual', timeoutMs } = {}) {
    closing = true;
    if (settledShutdownReceipt) {
      detachSignals();
      return { ...settledShutdownReceipt };
    }
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      if (!runtime) {
        const closed = await closePoolIfUnowned();
        const receipt = Object.freeze({
          enabled: config.matchmaking.enabled,
          reason,
          drained: true,
          timedOut: false,
          ioDrained: true,
          httpClosed: true,
          poolClosed: closed
        });
        settledShutdownReceipt = receipt;
        detachSignals();
        return { ...receipt };
      }

      const opts = timeoutMs !== undefined ? { timeoutMs } : {};
      const receipt = await runtime.shutdown(opts);
      const tagged = Object.freeze({ ...receipt, reason });
      if (tagged.drained) {
        settledShutdownReceipt = tagged;
        detachSignals();
      }
      return { ...tagged };
    })();

    try {
      return await shutdownPromise;
    } finally {
      shutdownPromise = null;
    }
  }

  /** Handle OS termination signals exactly once while coalescing repeated signals. */
  function handleSignal(signal) {
    if (signalPromise) return signalPromise;
    let forced = false;
    const triggerForceTimeout = receipt => {
      if (forced) return;
      forced = true;
      onForceExitTimeout?.(receipt, runtime);
    };
    const watchdog = setTimeout(() => {
      logger.error?.('Graceful shutdown incomplete:', 'SHUTDOWN_WATCHDOG_TIMEOUT');
      if (exitOnFailure && processTarget) {
        processTarget.exitCode = 1;
      }
      triggerForceTimeout(null);
    }, defaultShutdownTimeoutMs + 2000);
    watchdog.unref?.();

    signalPromise = (async () => {
      try {
        const receipt = await shutdown({ reason: signal });
        clearTimeout(watchdog);
        detachSignals();
        if (!receipt.drained) {
          logger.error?.('Graceful shutdown incomplete:', receipt.timedOut ? 'SHUTDOWN_TIMEOUT' : 'SHUTDOWN_INCOMPLETE');
          if (exitOnFailure && processTarget) {
            processTarget.exitCode = 1;
          }
          triggerForceTimeout(receipt);
        }
        return receipt;
      } catch (error) {
        clearTimeout(watchdog);
        detachSignals();
        logger.error?.('Graceful shutdown failed:', safeErrorCode(error));
        if (exitOnFailure && processTarget) {
          processTarget.exitCode = 1;
        }
        triggerForceTimeout(null);
        throw error;
      }
    })();
    return signalPromise;
  }

  return Object.freeze({
    start,
    shutdown,
    handleSignal,
    detachSignals,
    runtime: () => runtime,
    state: () => ({
      started: Boolean(startReceipt),
      closing,
      draining: closing,
      drained: Boolean(settledShutdownReceipt?.drained),
      signalsAttached: registeredSignals.size,
      emailDeliveryConfigured: Boolean(config.emailDeliveryConfigured),
      emailRequired: Boolean(config.emailRequired)
    })
  });
}
