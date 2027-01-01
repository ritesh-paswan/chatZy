export const DEFAULT_COLD_START_MAX_WAIT_MS = 65_000;
export const DEFAULT_COLD_START_ATTEMPT_TIMEOUT_MS = 10_000;
export const DEFAULT_COLD_START_INITIAL_DELAY_MS = 1_500;
export const DEFAULT_COLD_START_MAX_DELAY_MS = 12_000;
export const DEFAULT_COLD_START_BACKOFF_FACTOR = 2;
export const DEFAULT_COLD_START_MAX_ATTEMPTS = 6;
export const DEFAULT_POST_MUTATION_TIMEOUT_MS = 75_000;

const TRANSIENT_HTTP_STATUSES = new Set([502, 503, 504]);
const LOOPBACK_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  '127.0.0.1',
  '::',
  '[::]',
  '::1',
  '[::1]',
  '0.0.0.0',
  '[::ffff:7f00:1]',
  '[::ffff:0:0]'
]);

const singleFlightByFetch = new WeakMap();

function defaultTimers() {
  return {
    setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
    clearTimeout: id => globalThis.clearTimeout(id)
  };
}

function isLoopbackHost(hostname) {
  const lower = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  return !lower
    || LOOPBACK_HOSTS.has(lower)
    || lower.endsWith('.localhost')
    || lower.endsWith('.localhost.localdomain')
    || lower.endsWith('.local')
    || lower.endsWith('.localdomain')
    || lower.startsWith('127.')
    || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/i.test(lower);
}

/** Return true when apiUrl targets a non-loopback HTTPS endpoint likely subject to remote cold starts. */
export function isRemoteHttpsOrigin(apiUrl) {
  if (typeof apiUrl !== 'string' || !apiUrl.trim()) return false;
  try {
    const parsed = new URL(apiUrl.trim());
    return parsed.protocol === 'https:' && !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function pickNonNegInt(candidate, fallback, min = 0) {
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= min
    ? candidate
    : fallback;
}

/**
 * Resolve bounded cold-start retry configuration for GET bootstrap/health requests.
 * Local development and loopback unit-test origins keep 0ms wait unless explicitly opted in.
 */
export function resolveColdStartPolicy(apiUrl, overrides = {}) {
  const hasExplicitWait = typeof overrides.maxWaitMs === 'number'
    && Number.isFinite(overrides.maxWaitMs)
    && overrides.maxWaitMs >= 0;
  const enabled = hasExplicitWait
    ? overrides.maxWaitMs > 0
    : (overrides.enabled === true || (overrides.enabled !== false && isRemoteHttpsOrigin(apiUrl)));

  if (!enabled) {
    return Object.freeze({
      enabled: false,
      maxWaitMs: 0,
      maxAttempts: 1,
      attemptTimeoutMs: pickNonNegInt(overrides.attemptTimeoutMs, 4_000, 1),
      initialDelayMs: 0,
      maxDelayMs: 0,
      backoffFactor: 1
    });
  }

  const maxWaitMs = hasExplicitWait
    ? overrides.maxWaitMs
    : pickNonNegInt(overrides.maxWaitMs, DEFAULT_COLD_START_MAX_WAIT_MS, 1);

  return Object.freeze({
    enabled: true,
    maxWaitMs,
    maxAttempts: pickNonNegInt(overrides.maxAttempts, DEFAULT_COLD_START_MAX_ATTEMPTS, 1),
    attemptTimeoutMs: pickNonNegInt(overrides.attemptTimeoutMs, DEFAULT_COLD_START_ATTEMPT_TIMEOUT_MS, 1),
    initialDelayMs: pickNonNegInt(overrides.initialDelayMs, DEFAULT_COLD_START_INITIAL_DELAY_MS, 0),
    maxDelayMs: pickNonNegInt(overrides.maxDelayMs, DEFAULT_COLD_START_MAX_DELAY_MS, 0),
    backoffFactor: pickNonNegInt(overrides.backoffFactor, DEFAULT_COLD_START_BACKOFF_FACTOR, 1)
  });
}

/** Compute capped exponential backoff clamped strictly inside the remaining wake budget. */
export function computeColdStartDelayMs({
  retryIndex = 0,
  initialDelayMs = DEFAULT_COLD_START_INITIAL_DELAY_MS,
  maxDelayMs = DEFAULT_COLD_START_MAX_DELAY_MS,
  backoffFactor = DEFAULT_COLD_START_BACKOFF_FACTOR,
  remainingMs = Infinity
} = {}) {
  if (!Number.isFinite(remainingMs) && remainingMs !== Infinity) return 0;
  if (remainingMs <= 0 || maxDelayMs <= 0 || initialDelayMs <= 0) return 0;
  const raw = Math.round(initialDelayMs * (backoffFactor ** Math.max(0, retryIndex)));
  const capped = Math.min(maxDelayMs, Number.isFinite(raw) ? raw : maxDelayMs);
  return Math.max(0, Math.min(capped, remainingMs));
}

export function createApiError(message, {
  status = null,
  code = 'API_ERROR',
  transient = false,
  uncertainOutcome = false,
  aborted = false
} = {}) {
  const error = new Error(message);
  if (status !== null && status !== undefined) error.status = status;
  error.code = code;
  error.transient = Boolean(transient);
  error.uncertainOutcome = Boolean(uncertainOutcome);
  error.aborted = Boolean(aborted);
  return error;
}

/**
 * Safely parse JSON responses while detecting HTML interstitials or truncated cold-start payloads.
 */
export async function parseSafeJsonResponse(response, { method = 'GET' } = {}) {
  const upperMethod = String(method || 'GET').toUpperCase();
  const isGet = upperMethod === 'GET';
  const status = typeof response?.status === 'number' ? response.status : (response?.ok ? 200 : 503);
  const rawContentType = response?.headers?.get?.('content-type');
  const contentType = typeof rawContentType === 'string' ? rawContentType.trim().toLowerCase() : '';
  const isExplicitHtmlOrXml = /\b(?:text\/html|application\/xhtml\+xml|text\/xml|application\/xml)\b/.test(contentType);
  const isExplicitJson = /\bjson\b|\+json\b/.test(contentType);

  const nonJsonError = () => createApiError(
    isGet
      ? 'The server returned an unexpected response while starting up. Please try again.'
      : 'The server returned an unexpected response before confirmation. If it was starting up, your action may still have been processed—check your inbox or refresh before retrying.',
    {
      status,
      code: 'NON_JSON_RESPONSE',
      transient: response?.ok === true || TRANSIENT_HTTP_STATUSES.has(status),
      uncertainOutcome: !isGet
    }
  );

  if (isExplicitHtmlOrXml) {
    if (typeof response?.text === 'function') {
      await response.text().catch(() => '');
    }
    throw nonJsonError();
  }

  let body;
  try {
    if (contentType && !isExplicitJson) {
      if (typeof response?.text === 'function') {
        const raw = await response.text();
        if (!raw || /^\s*</.test(raw)) {
          throw nonJsonError();
        }
        body = JSON.parse(raw);
      } else {
        throw nonJsonError();
      }
    } else if (typeof response?.json === 'function') {
      body = await response.json();
    } else if (typeof response?.text === 'function') {
      const raw = await response.text();
      if (/^\s*</.test(raw)) {
        throw nonJsonError();
      }
      body = raw ? JSON.parse(raw) : {};
    } else {
      body = {};
    }
  } catch (err) {
    if (err?.code === 'NON_JSON_RESPONSE') {
      throw err;
    }
    throw createApiError(
      isGet
        ? 'Could not read the server response. Please try again.'
        : 'Could not confirm the server response. If the server was starting up or busy, your action may still have been processed—check your inbox or refresh before retrying.',
      {
        status,
        code: 'INVALID_JSON_RESPONSE',
        transient: response?.ok === true || TRANSIENT_HTTP_STATUSES.has(status),
        uncertainOutcome: !isGet
      }
    );
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createApiError(
      isGet
        ? 'The server returned an unexpected response format.'
        : 'The server returned an unexpected response before confirmation. Check your inbox or refresh before retrying.',
      {
        status,
        code: 'INVALID_JSON_RESPONSE',
        transient: response?.ok === true || TRANSIENT_HTTP_STATUSES.has(status),
        uncertainOutcome: !isGet
      }
    );
  }

  if (!response?.ok) {
    const serverMsg = typeof body.error === 'string' && body.error.trim() ? body.error.trim() : null;
    const isTransientGateway = TRANSIENT_HTTP_STATUSES.has(status);
    const message = serverMsg
      || (isGet
        ? `Request failed (${status})`
        : isTransientGateway
          ? `Server unavailable (${status}) before confirmation. If the server was restarting or busy, your action may still have been processed—check your inbox or refresh before retrying.`
          : `Request failed (${status})`);
    throw createApiError(message, {
      status,
      code: isTransientGateway && !serverMsg ? 'TRANSIENT_HTTP_ERROR' : 'HTTP_ERROR',
      transient: isTransientGateway,
      uncertainOutcome: !isGet && !serverMsg && isTransientGateway
    });
  }

  return { status, body };
}

function attachAbortForwarder(signal, targetController) {
  if (!signal || !targetController) return () => {};
  if (signal.aborted) {
    try { targetController.abort(); } catch { /* noop */ }
    return () => {};
  }
  const onAbort = () => {
    try { targetController.abort(); } catch { /* noop */ }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

function sleepWithAbort(delayMs, { signal, timers = defaultTimers() } = {}) {
  if (delayMs <= 0) {
    return signal?.aborted
      ? Promise.reject(createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true }))
      : Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true }));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timerId = null;

    const cleanup = () => {
      if (timerId !== null) {
        timers.clearTimeout(timerId);
        timerId = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true }));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timerId = timers.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, delayMs);
  });
}

async function runAttemptWithTimeout({
  attemptTimeoutMs,
  signal,
  timers,
  runAttempt,
  timeoutErrorFactory
}) {
  if (signal?.aborted) {
    throw createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true });
  }

  const attemptAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const detachForwarder = attachAbortForwarder(signal, attemptAbort);

  let timerId = null;
  let timedOut = false;
  let detachRaceAbort = () => {};

  const abortPromise = signal
    ? new Promise((_, reject) => {
        const onRaceAbort = () => {
          reject(createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true }));
        };
        if (signal.aborted) {
          onRaceAbort();
          return;
        }
        signal.addEventListener('abort', onRaceAbort, { once: true });
        detachRaceAbort = () => signal.removeEventListener('abort', onRaceAbort);
      })
    : null;
  abortPromise?.catch?.(() => {});

  const timeoutPromise = new Promise((_, reject) => {
    timerId = timers.setTimeout(() => {
      timerId = null;
      timedOut = true;
      try { attemptAbort?.abort(); } catch { /* noop */ }
      reject(timeoutErrorFactory());
    }, Math.max(1, attemptTimeoutMs));
  });
  timeoutPromise.catch(() => {});

  const workPromise = Promise.resolve().then(() => runAttempt(attemptAbort?.signal ?? null));
  workPromise.catch(() => {});

  const contenders = abortPromise ? [workPromise, timeoutPromise, abortPromise] : [workPromise, timeoutPromise];

  try {
    return await Promise.race(contenders);
  } catch (error) {
    if (signal?.aborted) {
      throw createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true });
    }
    if (timedOut) {
      throw timeoutErrorFactory();
    }
    throw error;
  } finally {
    detachRaceAbort();
    detachForwarder();
    if (timerId !== null) {
      timers.clearTimeout(timerId);
      timerId = null;
    }
  }
}

/**
 * Execute an idempotent HTTP GET operation with bounded exponential backoff retries across cold starts.
 * Rejects any non-GET HTTP method synchronously.
 */
export async function runBoundedGetWithColdStartRetry({
  method = 'GET',
  url,
  fetchImpl = globalThis.fetch,
  fetchOptions = {},
  requestFn = null,
  policy,
  signal = null,
  now = () => Date.now(),
  timers = defaultTimers(),
  onRetry = null
} = {}) {
  const upperMethod = String(method || 'GET').toUpperCase();
  if (upperMethod !== 'GET') {
    throw createApiError('Cold-start automatic retries are strictly limited to idempotent GET requests.', {
      code: 'NON_IDEMPOTENT_RETRY_BLOCKED',
      transient: false
    });
  }

  const resolvedPolicy = policy ?? resolveColdStartPolicy(url);
  const startMs = Number.isFinite(now()) ? now() : Date.now();
  const deadlineMs = resolvedPolicy.enabled ? startMs + resolvedPolicy.maxWaitMs : startMs;

  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      throw createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true });
    }

    attempt += 1;
    const currentMs = Number.isFinite(now()) ? now() : Date.now();
    const remainingBudget = resolvedPolicy.enabled ? Math.max(1, deadlineMs - currentMs) : resolvedPolicy.attemptTimeoutMs;
    const attemptTimeoutMs = Math.max(1, Math.min(resolvedPolicy.attemptTimeoutMs, remainingBudget));

    try {
      return await runAttemptWithTimeout({
        attemptTimeoutMs,
        signal,
        timers,
        timeoutErrorFactory: () => createApiError('Could not connect to the server. Please try again.', {
          code: 'COLD_START_ATTEMPT_TIMEOUT',
          transient: true
        }),
        runAttempt: async attemptSignal => {
          if (typeof requestFn === 'function') {
            return await requestFn(attemptSignal, { attempt, attemptTimeoutMs });
          }
          let response;
          try {
            response = await fetchImpl(url, {
              ...fetchOptions,
              method: 'GET',
              ...(attemptSignal ? { signal: attemptSignal } : {})
            });
          } catch (fetchError) {
            if (signal?.aborted || attemptSignal?.aborted) {
              throw createApiError('Could not connect to the server. Please try again.', {
                code: 'COLD_START_ATTEMPT_TIMEOUT',
                transient: true
              });
            }
            throw createApiError('Could not connect to the server. Please try again.', {
              code: 'NETWORK_ERROR',
              transient: true,
              status: fetchError?.status ?? null
            });
          }
          return await parseSafeJsonResponse(response, { method: 'GET' });
        }
      });
    } catch (error) {
      if (signal?.aborted || error?.aborted || error?.code === 'COLD_START_ABORTED') {
        throw createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true });
      }
      if (!error?.transient) {
        throw error;
      }

      const afterAttemptMs = Number.isFinite(now()) ? now() : Date.now();
      const remainingMs = deadlineMs - afterAttemptMs;
      if (!resolvedPolicy.enabled || attempt >= resolvedPolicy.maxAttempts || remainingMs <= 0) {
        throw error;
      }

      const delayMs = computeColdStartDelayMs({
        retryIndex: attempt - 1,
        initialDelayMs: resolvedPolicy.initialDelayMs,
        maxDelayMs: resolvedPolicy.maxDelayMs,
        backoffFactor: resolvedPolicy.backoffFactor,
        remainingMs
      });

      onRetry?.({
        attempt,
        nextAttempt: attempt + 1,
        maxAttempts: resolvedPolicy.maxAttempts,
        delayMs,
        remainingMs,
        error
      });

      await sleepWithAbort(delayMs, { signal, timers });
    }
  }
}

/**
 * Execute one non-retryable mutation request (POST/PUT/PATCH/DELETE) with bounded timeout and
 * unambiguous uncertain-outcome error semantics so timeouts never falsely imply cancellation.
 */
export async function executeMutationRequest({
  url,
  options = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_POST_MUTATION_TIMEOUT_MS,
  signal = null,
  timers = defaultTimers()
} = {}) {
  const method = String(options?.method || 'POST').toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    throw createApiError('Use GET helper for idempotent read requests.', { code: 'INVALID_MUTATION_METHOD' });
  }

  return await runAttemptWithTimeout({
    attemptTimeoutMs: pickNonNegInt(timeoutMs, DEFAULT_POST_MUTATION_TIMEOUT_MS, 1),
    signal,
    timers,
    timeoutErrorFactory: () => createApiError(
      'The request timed out before confirmation. If the server was starting up or busy, your action may still have been processed—check your inbox or refresh before retrying.',
      {
        code: 'MUTATION_TIMEOUT',
        transient: false,
        uncertainOutcome: true
      }
    ),
    runAttempt: async attemptSignal => {
      let response;
      try {
        response = await fetchImpl(url, {
          ...options,
          method,
          ...(attemptSignal ? { signal: attemptSignal } : {})
        });
      } catch {
        if (signal?.aborted) {
          throw createApiError('Request cancelled.', { code: 'REQUEST_ABORTED', aborted: true });
        }
        throw createApiError(
          'Could not confirm whether the server received your request. If the server was starting up or busy, your action may still have been processed—check your inbox or refresh before retrying.',
          {
            code: 'MUTATION_NETWORK_ERROR',
            transient: false,
            uncertainOutcome: true
          }
        );
      }
      return await parseSafeJsonResponse(response, { method });
    }
  });
}

/**
 * Deduplicate concurrent idempotent GET/wake operations across mounted components while canceling
 * underlying retries only when every subscriber has aborted/unmounted.
 */
export function createSingleFlightCoordinator() {
  const entries = new Map();

  function run(key, taskFn, { signal = null } = {}) {
    if (signal?.aborted) {
      return Promise.reject(createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true }));
    }

    let entry = entries.get(key);
    if (!entry) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const waiters = new Set();
      const promise = (async () => await taskFn(controller?.signal ?? null))()
        .finally(() => {
          if (entries.get(key) === entry) {
            entries.delete(key);
          }
        });
      entry = { controller, waiters, promise };
      entries.set(key, entry);
      promise.catch(() => {});
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {};

      const cleanup = () => {
        entry.waiters.delete(waiter);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (entry.waiters.size === 0) {
          try { entry.controller?.abort(); } catch { /* noop */ }
          if (entries.get(key) === entry) {
            entries.delete(key);
          }
        }
        reject(createApiError('Request cancelled.', { code: 'COLD_START_ABORTED', aborted: true }));
      };

      entry.waiters.add(waiter);
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }

      entry.promise.then(
        value => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        }
      );
    });
  }

  return Object.freeze({
    run,
    pendingCount: () => entries.size
  });
}

/** Return an isolated single-flight coordinator per fetch implementation reference. */
export function getSharedCoordinatorForFetch(fetchImpl = globalThis.fetch) {
  if (!fetchImpl || (typeof fetchImpl !== 'function' && typeof fetchImpl !== 'object')) {
    return createSingleFlightCoordinator();
  }
  let coord = singleFlightByFetch.get(fetchImpl);
  if (!coord) {
    coord = createSingleFlightCoordinator();
    singleFlightByFetch.set(fetchImpl, coord);
  }
  return coord;
}
