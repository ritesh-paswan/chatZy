import {
  DEFAULT_POST_MUTATION_TIMEOUT_MS,
  executeMutationRequest,
  resolveColdStartPolicy,
  runBoundedGetWithColdStartRetry
} from '../cold-start.js';

export const ADMIN_REPORT_STATUSES = Object.freeze(['OPEN', 'REVIEWING', 'RESOLVED', 'DISMISSED']);
export const ADMIN_REPORT_FILTERS = Object.freeze(['ALL', ...ADMIN_REPORT_STATUSES]);
export const ADMIN_PAGE_LIMITS = Object.freeze([10, 25]);
export const DEFAULT_ADMIN_PAGE_LIMIT = 10;

export const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const ADMIN_CATEGORY_LABELS = Object.freeze({
  spam: 'Spam',
  harassment: 'Harassment',
  hate_or_discrimination: 'Hate or discrimination',
  sexual_content: 'Sexual content',
  threat_or_safety: 'Threat or safety concern',
  suspected_underage: 'Concern about possible underage use',
  other: 'Other'
});

export const ADMIN_RESOLUTION_LABELS = Object.freeze({
  no_action: 'No account action',
  account_suspended: 'Account suspended (sessions revoked)',
  dismissed: 'Dismissed'
});

export const MODERATION_ACTIONS = Object.freeze([
  Object.freeze({
    key: 'start_review',
    label: 'Start review',
    status: 'REVIEWING',
    resolution: null,
    allowedFrom: Object.freeze(['OPEN']),
    confirmRequired: false,
    destructive: false,
    description: 'Mark this open report as under active review.',
    confirmPrompt: null
  }),
  Object.freeze({
    key: 'resolve_no_action',
    label: 'Resolve · No action',
    status: 'RESOLVED',
    resolution: 'no_action',
    allowedFrom: Object.freeze(['OPEN', 'REVIEWING']),
    confirmRequired: true,
    destructive: false,
    description: 'Resolve this report without sanctioning the reported account.',
    confirmPrompt: 'Confirm resolving this report with no account action? This finalizes the report and increments review version.'
  }),
  Object.freeze({
    key: 'resolve_suspend',
    label: 'Resolve · Suspend account',
    status: 'RESOLVED',
    resolution: 'account_suspended',
    allowedFrom: Object.freeze(['OPEN', 'REVIEWING']),
    confirmRequired: true,
    destructive: true,
    description: 'Disable the reported account and revoke all active sessions immediately.',
    confirmPrompt: 'Confirm suspending the reported account? All active sessions for that account will be immediately revoked unless self-suspension policy blocks it.'
  }),
  Object.freeze({
    key: 'dismiss',
    label: 'Dismiss report',
    status: 'DISMISSED',
    resolution: 'dismissed',
    allowedFrom: Object.freeze(['OPEN', 'REVIEWING']),
    confirmRequired: true,
    destructive: false,
    description: 'Close this report as dismissed without enforcement action.',
    confirmPrompt: 'Confirm dismissing this report? Dismissed reports are terminal and cannot be reopened.'
  })
]);

const MODERATION_ACTION_MAP = new Map(MODERATION_ACTIONS.map(action => [action.key, action]));
const ADMIN_ERROR_MESSAGES = Object.freeze({
  INVALID_PAYLOAD: 'Invalid moderation request parameters.',
  INVALID_CURSOR: 'Pagination cursor expired or no longer matches this filter or session. Returned to the first page.',
  UNAUTHORIZED_SESSION: 'Your session is no longer valid. Sign in again to continue.',
  ACCOUNT_INELIGIBLE: 'Your account is not eligible for moderation access.',
  ADMIN_FORBIDDEN: 'Moderation access denied. Your signed-in account is not authorized as an administrator.',
  ORIGIN_NOT_ALLOWED: 'Origin rejected by server security policy.',
  REPORT_NOT_FOUND: 'This report could not be found or is unavailable in this deployment.',
  MATCH_NOT_FOUND: 'Report context is no longer available.',
  REVIEW_CONFLICT: 'Report state changed elsewhere (stale review version). Refresh the queue before acting.',
  INVALID_STATE: 'This transition is not permitted for the report’s current status.',
  OPERATION_ID_REUSED: 'This operation identifier was already used for another payload. Review the refreshed report and try again.',
  SELF_SUSPENSION_NOT_ALLOWED: 'Self-suspension is blocked: another administrator must review actions targeting your own account.',
  RATE_LIMIT_EXCEEDED: 'Moderation request limit reached. Wait briefly before trying again.',
  BUSY: 'The moderation service is temporarily busy. Please try again.',
  DB_ADMISSION_TIMEOUT: 'The database admission queue timed out. Please try again.',
  WRITE_OUTCOME_UNKNOWN: 'Outcome not yet confirmed by the server. Retry with the same operation identifier or refresh before choosing a new action.',
  NOTIFICATION_PENDING: 'The action may have completed while notification handling failed. Retry with the same operation identifier or refresh to confirm.'
});

function defaultNow() {
  return Date.now();
}

function defaultFetch(...args) {
  return globalThis.fetch(...args);
}

const DEFAULT_TIMERS = Object.freeze({
  setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
  clearTimeout: id => globalThis.clearTimeout(id)
});

/** Check strict lowercase UUIDv4 format accepted by backend safety validation. */
export function isUuidV4(value) {
  return typeof value === 'string' && UUID_V4_PATTERN.test(value);
}

/** Generate an RFC 4122 lowercase UUIDv4 using Web Crypto without Math.random fallback. */
export function createOperationUuid(cryptoObj = globalThis.crypto) {
  if (typeof cryptoObj?.randomUUID === 'function') {
    const generated = String(cryptoObj.randomUUID()).toLowerCase();
    if (isUuidV4(generated)) return generated;
  }
  if (typeof cryptoObj?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error('Secure Web Crypto API is unavailable for operation identifier generation.');
}

/** Return the Moderation Action descriptor for a key or matching { status, resolution } pair. */
export function getModerationAction(keyOrSpec) {
  if (typeof keyOrSpec === 'string') {
    return MODERATION_ACTION_MAP.get(keyOrSpec) ?? null;
  }
  if (keyOrSpec && typeof keyOrSpec === 'object') {
    return MODERATION_ACTIONS.find(
      action => action.status === keyOrSpec.status && action.resolution === (keyOrSpec.resolution ?? null)
    ) ?? null;
  }
  return null;
}

/** Check whether a moderation action is valid from a report's current status. */
export function isActionAllowedForStatus(action, reportStatus) {
  if (!action || typeof reportStatus !== 'string') return false;
  return action.allowedFrom.includes(reportStatus);
}

export function formatCategoryLabel(category) {
  if (typeof category !== 'string' || !category.trim()) return 'Uncategorized';
  return ADMIN_CATEGORY_LABELS[category] ?? category.replace(/_/g, ' ');
}

export function formatResolutionLabel(resolution) {
  if (resolution === null || resolution === undefined || resolution === '') return 'Pending';
  return ADMIN_RESOLUTION_LABELS[resolution] ?? String(resolution);
}

export function formatModerationTimestamp(timestampMs) {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'Not available';
  try {
    return new Date(timestampMs).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
  } catch {
    return 'Not available';
  }
}

export function sanitizeAdminErrorText(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001F\u007F<>]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}

export function formatAdminErrorMessage(error, { context = 'list' } = {}) {
  const serverCode = typeof error?.serverCode === 'string' ? error.serverCode : '';
  if (serverCode && ADMIN_ERROR_MESSAGES[serverCode]) {
    return ADMIN_ERROR_MESSAGES[serverCode];
  }
  if (error?.status === 401) {
    return ADMIN_ERROR_MESSAGES.UNAUTHORIZED_SESSION;
  }
  if (error?.status === 403) {
    return ADMIN_ERROR_MESSAGES.ADMIN_FORBIDDEN;
  }
  if (error?.status === 404) {
    return context === 'list'
      ? 'Moderation API is unavailable in this server mode (matchmaking runtime disabled or route unmounted).'
      : ADMIN_ERROR_MESSAGES.REPORT_NOT_FOUND;
  }
  if (error?.uncertainOutcome) {
    return sanitizeAdminErrorText(error.message) || ADMIN_ERROR_MESSAGES.WRITE_OUTCOME_UNKNOWN;
  }
  const safe = sanitizeAdminErrorText(error?.message);
  return safe || 'Moderation request failed.';
}

/** Validate query parameters for GET /api/admin/safety/reports. */
export function validateAdminListParams({ limit = DEFAULT_ADMIN_PAGE_LIMIT, status = 'ALL', cursor = null } = {}) {
  const numericLimit = typeof limit === 'string' && /^\d+$/.test(limit.trim()) ? Number(limit.trim()) : limit;
  if (!Number.isSafeInteger(numericLimit) || numericLimit < 1 || numericLimit > 25) {
    return { ok: false, error: 'Page size must be an integer between 1 and 25.' };
  }

  let normalizedStatus = null;
  if (status !== null && status !== undefined && status !== '' && status !== 'ALL') {
    if (!ADMIN_REPORT_STATUSES.includes(status)) {
      return { ok: false, error: 'Invalid report status filter.' };
    }
    normalizedStatus = status;
  }

  let normalizedCursor = null;
  if (cursor !== null && cursor !== undefined && cursor !== '') {
    if (typeof cursor !== 'string' || /[\u0000-\u0020\u007F<>]/.test(cursor) || cursor.length > 512) {
      return { ok: false, error: 'Invalid pagination cursor.' };
    }
    normalizedCursor = cursor;
  }

  return {
    ok: true,
    params: {
      limit: numericLimit,
      status: normalizedStatus,
      cursor: normalizedCursor
    }
  };
}

/** Build the exact /api/admin/safety/reports query URL cleanly. */
export function buildAdminReportsUrl(baseUrl, listOptions = {}) {
  const validated = validateAdminListParams(listOptions);
  if (!validated.ok) {
    const error = new Error(validated.error);
    error.status = 400;
    error.code = 'INVALID_PAYLOAD';
    throw error;
  }
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  const query = new URLSearchParams();
  query.set('limit', String(validated.params.limit));
  if (validated.params.status) {
    query.set('status', validated.params.status);
  }
  if (validated.params.cursor) {
    query.set('cursor', validated.params.cursor);
  }
  return `${cleanUrl}/api/admin/safety/reports?${query.toString()}`;
}

/** Strictly construct and validate the 4-key review mutation body allowed by the backend. */
export function validateAdminReviewInput({ reportId, operationId, expectedReviewVersion, status, resolution }) {
  if (!isUuidV4(reportId)) {
    return { ok: false, error: 'Invalid report identifier.' };
  }
  if (!isUuidV4(operationId)) {
    return { ok: false, error: 'Invalid operation identifier.' };
  }
  if (!Number.isSafeInteger(expectedReviewVersion) || expectedReviewVersion < 0 || expectedReviewVersion >= Number.MAX_SAFE_INTEGER) {
    return { ok: false, error: 'Invalid review version.' };
  }
  const action = getModerationAction({ status, resolution: resolution ?? null });
  if (!action) {
    return { ok: false, error: 'Unsupported moderation status or resolution.' };
  }
  return {
    ok: true,
    reportId,
    payload: {
      operationId,
      expectedReviewVersion,
      status: action.status,
      resolution: action.resolution
    }
  };
}

function createErrorCaptureFetch(fetchImpl, capture) {
  return async (inputUrl, init) => {
    const response = await fetchImpl(inputUrl, init);
    if (response && !response.ok) {
      const ct = String(response.headers?.get?.('content-type') || '').toLowerCase();
      const isHtmlOrXml = /\b(?:text\/html|application\/xhtml\+xml|text\/xml|application\/xml)\b/.test(ct);
      if (!isHtmlOrXml) {
        let rawText = null;
        let parsed = null;
        if (typeof response.text === 'function') {
          rawText = await response.text().catch(() => null);
          if (rawText !== null && !/^\s*</.test(rawText) && rawText.trim()) {
            try {
              parsed = JSON.parse(rawText);
            } catch {
              parsed = null;
            }
          }
        } else if (typeof response.json === 'function') {
          parsed = await response.json().catch(() => null);
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          capture.body = parsed;
        }
        return {
          ok: response.ok,
          status: response.status,
          headers: response.headers,
          text: async () => (rawText !== null ? rawText : JSON.stringify(parsed ?? {})),
          json: async () => {
            if (parsed !== null) return parsed;
            if (rawText !== null) return JSON.parse(rawText);
            return {};
          }
        };
      }
    }
    return response;
  };
}

function enrichAdminApiError(error, capturedBody, { context = 'list' } = {}) {
  if (!error || typeof error !== 'object') return error;
  const serverCode = typeof capturedBody?.code === 'string' && capturedBody.code.trim()
    ? capturedBody.code.trim()
    : null;
  if (serverCode) {
    error.serverCode = serverCode;
  }
  if (serverCode === 'WRITE_OUTCOME_UNKNOWN' || serverCode === 'NOTIFICATION_PENDING') {
    error.uncertainOutcome = true;
  }
  if (!error.aborted) {
    error.message = formatAdminErrorMessage(error, { context });
  }
  return error;
}

/**
 * Fetch a bounded page of moderation reports via cold-start-safe idempotent GET retries.
 * Authorization/forbidden/not-found responses fail immediately without retrying.
 */
export async function fetchAdminReports({
  baseUrl,
  limit = DEFAULT_ADMIN_PAGE_LIMIT,
  status = 'ALL',
  cursor = null,
  fetchImpl = defaultFetch,
  policy = null,
  signal = null,
  now = defaultNow,
  timers = DEFAULT_TIMERS
}) {
  const url = buildAdminReportsUrl(baseUrl, { limit, status, cursor });
  const resolvedPolicy = policy ?? resolveColdStartPolicy(baseUrl);
  const capture = { body: null };
  const wrappedFetch = createErrorCaptureFetch(fetchImpl, capture);

  try {
    const res = await runBoundedGetWithColdStartRetry({
      method: 'GET',
      url,
      fetchImpl: wrappedFetch,
      fetchOptions: {
        credentials: 'include',
        headers: { Accept: 'application/json' }
      },
      policy: resolvedPolicy,
      signal,
      now,
      timers
    });
    const body = res?.body ?? {};
    return {
      ok: Boolean(body.ok !== false),
      code: typeof body.code === 'string' ? body.code : 'REPORTS_LISTED',
      reports: Array.isArray(body.reports) ? body.reports : [],
      nextCursor: typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null
    };
  } catch (error) {
    throw enrichAdminApiError(error, capture.body, { context: 'list' });
  }
}

/**
 * Submit a single non-retried moderation review mutation using an explicit UUIDv4 operationId.
 * Callers retain and resend the exact same operationId when retrying uncertain 503/timeout outcomes.
 */
export async function submitAdminReview({
  baseUrl,
  reportId,
  operationId,
  expectedReviewVersion,
  status,
  resolution,
  fetchImpl = defaultFetch,
  timeoutMs = DEFAULT_POST_MUTATION_TIMEOUT_MS,
  signal = null,
  timers = DEFAULT_TIMERS
}) {
  const validated = validateAdminReviewInput({
    reportId,
    operationId,
    expectedReviewVersion,
    status,
    resolution
  });
  if (!validated.ok) {
    const error = new Error(validated.error);
    error.status = 400;
    error.code = 'INVALID_PAYLOAD';
    error.serverCode = 'INVALID_PAYLOAD';
    throw error;
  }

  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
  const capture = { body: null };
  const wrappedFetch = createErrorCaptureFetch(fetchImpl, capture);

  try {
    const res = await executeMutationRequest({
      url: `${cleanUrl}/api/admin/safety/reports/${encodeURIComponent(validated.reportId)}/review`,
      options: {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(validated.payload)
      },
      fetchImpl: wrappedFetch,
      timeoutMs,
      signal,
      timers
    });
    const body = res?.body ?? {};
    const replayed = body.code === 'REVIEW_ALREADY_APPLIED' || body.applied === false;
    return {
      ok: Boolean(body.ok !== false),
      code: typeof body.code === 'string' ? body.code : 'REVIEW_APPLIED',
      applied: !replayed,
      operationId: typeof body.operationId === 'string' ? body.operationId : validated.payload.operationId,
      report: body.report ?? null
    };
  } catch (error) {
    throw enrichAdminApiError(error, capture.body, { context: 'review' });
  }
}
