import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ADMIN_PAGE_LIMITS,
  ADMIN_REPORT_FILTERS,
  DEFAULT_ADMIN_PAGE_LIMIT,
  MODERATION_ACTIONS,
  createOperationUuid,
  fetchAdminReports,
  formatCategoryLabel,
  formatModerationTimestamp,
  formatResolutionLabel,
  getModerationAction,
  isActionAllowedForStatus,
  submitAdminReview
} from './admin-api.js';
import {
  Alert,
  Badge,
  Card,
  EmptyState,
  LoadingState,
  SelectField,
  TabGroup,
  getButtonClasses
} from '../components/ui/index.js';

const FILTER_LABELS = Object.freeze({
  ALL: 'All',
  OPEN: 'Open',
  REVIEWING: 'In review',
  RESOLVED: 'Resolved',
  DISMISSED: 'Dismissed'
});

const STATUS_BADGE_CLASSES = Object.freeze({
  OPEN: 'is-open',
  REVIEWING: 'is-reviewing',
  RESOLVED: 'is-resolved',
  DISMISSED: 'is-dismissed'
});

function defaultFetch(...args) {
  return globalThis.fetch(...args);
}

function defaultNow() {
  return Date.now();
}

const DEFAULT_TIMERS = Object.freeze({
  setTimeout: (fn, delayMs) => globalThis.setTimeout(fn, delayMs),
  clearTimeout: id => globalThis.clearTimeout(id)
});

function classifyAdminAccessStatus(error) {
  if (!error) return 'error';
  if (error.status === 401 || error.serverCode === 'UNAUTHORIZED_SESSION') return 'unauthorized';
  if (
    error.status === 403
    || error.serverCode === 'ADMIN_FORBIDDEN'
    || error.serverCode === 'ACCOUNT_INELIGIBLE'
    || error.serverCode === 'ORIGIN_NOT_ALLOWED'
  ) {
    return 'forbidden';
  }
  if (error.status === 404 && error.serverCode !== 'REPORT_NOT_FOUND' && error.serverCode !== 'MATCH_NOT_FOUND') {
    return 'disabled';
  }
  return 'error';
}

/**
 * Pure presentation helper for Admin Safety Moderation so unit tests and SSR can verify
 * fail-closed access barriers, list filtering/pagination, detail context, confirmations,
 * uncertain-outcome retry state, and PII safety cleanly.
 */
export function renderAdminModerationView({
  user = null,
  queueState = {
    status: 'idle',
    reports: [],
    nextCursor: null,
    pageIndex: 0,
    canGoPrev: false,
    error: ''
  },
  filters = { status: 'ALL', limit: DEFAULT_ADMIN_PAGE_LIMIT },
  selectedReportId = null,
  selectedReportOverride = null,
  pendingConfirm = null,
  pendingRetryOp = null,
  actionState = {
    submitting: false,
    activeActionKey: null,
    notice: '',
    error: ''
  },
  onClose = null,
  ids = {},
  refs = {},
  handlers = {}
} = {}) {
  if (!user) return null;

  const headingId = ids.headingId ?? 'admin-moderation-heading';
  const limitSelectId = ids.limitSelectId ?? 'admin-moderation-limit';
  const reports = Array.isArray(queueState.reports) ? queueState.reports : [];
  const selectedReport = (
    reports.find(item => item.reportId === selectedReportId)
    ?? (selectedReportOverride && selectedReportOverride.reportId === selectedReportId ? selectedReportOverride : null)
    ?? reports[0]
    ?? null
  );
  const effectiveSelectedId = selectedReport?.reportId ?? null;
  const activeFilter = ADMIN_REPORT_FILTERS.includes(filters.status) ? filters.status : 'ALL';
  const activeLimit = ADMIN_PAGE_LIMITS.includes(Number(filters.limit)) ? Number(filters.limit) : DEFAULT_ADMIN_PAGE_LIMIT;
  const isTerminal = selectedReport ? (selectedReport.status === 'RESOLVED' || selectedReport.status === 'DISMISSED') : false;
  const isBlockedAccess = queueState.status === 'unauthorized'
    || queueState.status === 'forbidden'
    || queueState.status === 'disabled';
  const isBusyQueue = queueState.status === 'loading';
  const isMutating = Boolean(actionState.submitting);

  return (
    <Card as="section" className="profile-workspace admin-moderation-workspace" padding="none" aria-labelledby={headingId} data-admin-status={queueState.status}>
      <div className="profile-workspace-header">
        <div>
          <div className="step-label">SAFETY ADMINISTRATION</div>
          <h2 id={headingId}>Moderation report queue</h2>
        </div>
        <div className="admin-header-actions">
          <button
            ref={refs.headerRefreshRef}
            type="button"
            className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
            onClick={handlers.onRefresh}
            disabled={isBusyQueue || isMutating}
          >
            {isBusyQueue ? 'Refreshing…' : 'Refresh queue'}
          </button>
          {typeof onClose === 'function' && (
            <button
              ref={refs.closeBtnRef}
              type="button"
              className={getButtonClasses({ variant: 'ghost', size: 'compact', className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact' })}
              onClick={onClose}
              aria-label="Close moderation workspace"
            >
              Close
            </button>
          )}
        </div>
      </div>

      <div className="profile-privacy-banner">
        Privacy boundary: this admin queue exposes only non-sensitive report projections (report ID, match ID,
        category, status, timestamps, review version, and resolution). Reporter and reported user emails or IDs
        are never included.
      </div>

      {queueState.status === 'loading' && reports.length === 0 && (
        <LoadingState
          message="Loading safety reports…"
          detail="Verifying administrator authorization on the server before displaying any reports."
        />
      )}

      {isBlockedAccess && (
        <Alert
          variant={queueState.status === 'disabled' ? 'banner' : 'notice'}
          tone={queueState.status === 'disabled' ? 'warning' : 'error'}
          role="alert"
          className="admin-alert"
          data-admin-access-state={queueState.status}
          title={queueState.status === 'unauthorized'
            ? 'Sign-in required'
            : queueState.status === 'forbidden'
              ? 'Administrator access required'
              : 'Moderation endpoint unavailable'}
        >
          <p>{queueState.error}</p>
        </Alert>
      )}

      {queueState.status === 'error' && (
        <Alert
          variant="notice"
          tone="error"
          role="alert"
          className="admin-alert"
          title="Could not load moderation reports"
        >
          <p>{queueState.error}</p>
        </Alert>
      )}

      {!isBlockedAccess && queueState.status === 'ready' && (
        <>
          <div className="admin-toolbar">
            <TabGroup
              ariaLabel="Filter reports by status"
              className="discovery-scope-toggle"
              value={activeFilter}
              disabled={isBusyQueue || isMutating}
              onChange={statusKey => handlers.onFilterChange?.(statusKey)}
              items={ADMIN_REPORT_FILTERS.map(statusKey => ({
                key: statusKey,
                label: FILTER_LABELS[statusKey] || statusKey
              }))}
            />

            <div className="admin-toolbar-right">
              <label htmlFor={limitSelectId} className="admin-limit-label">
                Page size
              </label>
              <SelectField
                id={limitSelectId}
                className="admin-limit-select"
                value={String(activeLimit)}
                disabled={isBusyQueue || isMutating}
                onChange={e => handlers.onLimitChange?.(Number(e.target.value))}
              >
                {ADMIN_PAGE_LIMITS.map(opt => (
                  <option key={opt} value={String(opt)}>
                    {opt} per page
                  </option>
                ))}
              </SelectField>
            </div>
          </div>

          {reports.length === 0 ? (
            <EmptyState
              title={activeFilter === 'ALL'
                ? 'No safety reports found'
                : `No ${FILTER_LABELS[activeFilter]?.toLowerCase() || activeFilter} reports`}
              description={activeFilter === 'ALL'
                ? 'There are currently no submitted reports in this deployment scope.'
                : 'Try another status filter or refresh the queue to check for updates.'}
            />
          ) : (
            <div className="admin-moderation-layout">
              <div className="admin-queue-pane">
                <ul className="admin-report-list" aria-label="Safety reports">
                  {reports.map(report => {
                    const isSelected = report.reportId === effectiveSelectedId;
                    const badgeClass = STATUS_BADGE_CLASSES[report.status] || '';
                    return (
                      <li key={report.reportId} className="admin-report-list-item">
                        <button
                          ref={isSelected ? refs.selectedReportRowRef : undefined}
                          type="button"
                          className={`admin-report-row ${isSelected ? 'is-selected' : ''}`}
                          aria-current={isSelected ? 'true' : undefined}
                          onClick={() => handlers.onSelectReport?.(report.reportId)}
                        >
                          <div className="admin-report-row-top">
                            <Badge className={`admin-status-pill ${badgeClass}`}>
                              {report.status}
                            </Badge>
                            <span className="admin-version-badge">v{report.reviewVersion}</span>
                          </div>
                          <strong className="admin-report-category">
                            {formatCategoryLabel(report.category)}
                          </strong>
                          <div className="admin-report-meta-line">
                            <span>Report {report.reportId.slice(0, 8)}…</span>
                            <span>{formatModerationTimestamp(report.createdAt)}</span>
                          </div>
                          {report.resolution && (
                            <span className="admin-resolution-chip">
                              {formatResolutionLabel(report.resolution)}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>

                <div className="admin-pagination-bar" role="navigation" aria-label="Report queue pagination">
                  <button
                    type="button"
                    className={getButtonClasses({ variant: 'ghost', size: 'compact', className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact' })}
                    disabled={!queueState.canGoPrev || isBusyQueue || isMutating}
                    onClick={handlers.onPrevPage}
                  >
                    Previous page
                  </button>
                  <span className="admin-page-indicator">
                    Page {(queueState.pageIndex ?? 0) + 1} · {reports.length} shown
                  </span>
                  <button
                    type="button"
                    className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
                    disabled={!queueState.nextCursor || isBusyQueue || isMutating}
                    onClick={handlers.onNextPage}
                  >
                    Next page
                  </button>
                </div>
              </div>

              <div className="admin-detail-pane" aria-label="Selected report details">
                {selectedReport && (
                  <>
                    <div className="admin-detail-header">
                      <div>
                        <Badge className={`admin-status-pill ${STATUS_BADGE_CLASSES[selectedReport.status] || ''}`}>
                          {selectedReport.status}
                        </Badge>
                        <h3>{formatCategoryLabel(selectedReport.category)}</h3>
                      </div>
                      <span className="admin-version-badge">
                        Review version v{selectedReport.reviewVersion}
                      </span>
                    </div>

                    <dl className="admin-detail-grid">
                      <div>
                        <dt>Report ID</dt>
                        <dd><code>{selectedReport.reportId}</code></dd>
                      </div>
                      <div>
                        <dt>Match ID</dt>
                        <dd><code>{selectedReport.matchId}</code></dd>
                      </div>
                      <div>
                        <dt>Category code</dt>
                        <dd><code>{selectedReport.category}</code></dd>
                      </div>
                      <div>
                        <dt>Resolution</dt>
                        <dd>{formatResolutionLabel(selectedReport.resolution)}</dd>
                      </div>
                      <div>
                        <dt>Submitted</dt>
                        <dd>{formatModerationTimestamp(selectedReport.createdAt)}</dd>
                      </div>
                      <div>
                        <dt>Reviewed at</dt>
                        <dd>
                          {selectedReport.reviewedAt
                            ? formatModerationTimestamp(selectedReport.reviewedAt)
                            : 'Not yet reviewed'}
                        </dd>
                      </div>
                    </dl>

                    {actionState.notice && (
                      <Alert variant="notice" tone="success">
                        {actionState.notice}
                      </Alert>
                    )}

                    {actionState.error && (
                      <Alert variant="notice" tone="error" className="admin-alert" title="Moderation action error">
                        <p>{actionState.error}</p>
                      </Alert>
                    )}

                    {pendingRetryOp && pendingRetryOp.reportId === selectedReport.reportId && (
                      <Alert
                        variant="banner"
                        tone="warning"
                        role="region"
                        aria-label="Uncertain moderation outcome"
                        className="admin-alert"
                        title="Confirmation needed before choosing another action"
                        actions={(
                          <div className="admin-confirm-actions">
                            <button
                              ref={refs.retryActionBtnRef}
                              type="button"
                              className={getButtonClasses({ variant: 'primary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-primary matchmaking-btn-compact' })}
                              disabled={isMutating}
                              onClick={handlers.onRetryUncertain}
                            >
                              {isMutating ? 'Retrying…' : 'Retry with same operation ID'}
                            </button>
                            <button
                              type="button"
                              className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
                              disabled={isMutating || isBusyQueue}
                              onClick={handlers.onDiscardRetryAndRefresh}
                            >
                              Refresh queue instead
                            </button>
                          </div>
                        )}
                      >
                        <p>
                          Pending operation ID: <code>{pendingRetryOp.operationId}</code>
                        </p>
                      </Alert>
                    )}

                    <div className="admin-actions-panel">
                      <h4>Moderation actions</h4>
                      {isTerminal ? (
                        <p className="admin-terminal-note">
                          This report has already been finalized as <strong>{selectedReport.status}</strong> ({formatResolutionLabel(selectedReport.resolution)}). No further moderation transitions are permitted.
                        </p>
                      ) : (
                        <div className="admin-action-grid">
                          {MODERATION_ACTIONS.map(action => {
                            const allowed = isActionAllowedForStatus(action, selectedReport.status);
                            const blockedByPendingRetry = Boolean(
                              pendingRetryOp && pendingRetryOp.reportId === selectedReport.reportId
                            );
                            const isThisSubmitting = isMutating && actionState.activeActionKey === action.key;
                            const variant = action.destructive
                              ? 'danger'
                              : action.key === 'dismiss'
                                ? 'ghost'
                                : 'secondary';
                            const legacyClass = action.destructive
                              ? 'matchmaking-btn-danger'
                              : action.key === 'dismiss'
                                ? 'matchmaking-btn-ghost'
                                : 'matchmaking-btn-secondary';
                            return (
                              <div key={action.key} className="admin-action-card">
                                <button
                                  ref={el => {
                                    if (refs.setActionButtonRef) refs.setActionButtonRef(action.key, el);
                                  }}
                                  type="button"
                                  className={getButtonClasses({
                                    variant,
                                    size: 'compact',
                                    className: `matchmaking-btn ${legacyClass} matchmaking-btn-compact`
                                  })}
                                  disabled={!allowed || isMutating || blockedByPendingRetry}
                                  onClick={() => handlers.onRequestAction?.(action.key)}
                                >
                                  {isThisSubmitting ? 'Applying…' : action.label}
                                </button>
                                <small>{action.description}</small>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {pendingConfirm && pendingConfirm.reportId === selectedReport.reportId && (() => {
                        const action = getModerationAction(pendingConfirm.actionKey);
                        if (!action) return null;
                        return (
                          <div
                            ref={refs.confirmBoxRef}
                            className={`admin-confirm-box ${action.destructive ? 'is-destructive' : ''}`}
                            role="dialog"
                            aria-modal="false"
                            aria-label="Confirm moderation action"
                            tabIndex={-1}
                            onKeyDown={event => {
                              if (event.key === 'Escape') {
                                event.preventDefault();
                                event.stopPropagation?.();
                                handlers.onCancelConfirm?.();
                                return;
                              }
                              if (event.key !== 'Tab') return;
                              const container = event.currentTarget;
                              if (!container || typeof container.querySelectorAll !== 'function') return;
                              const focusables = [...container.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
                                .filter(el => el && !el.disabled);
                              if (!focusables.length) return;
                              if (focusables.length === 1) {
                                event.preventDefault();
                                focusables[0].focus?.();
                                return;
                              }
                              const doc = container.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
                              const activeIndex = doc ? focusables.indexOf(doc.activeElement) : -1;
                              const first = focusables[0];
                              const last = focusables[focusables.length - 1];
                              if (activeIndex === -1) {
                                event.preventDefault();
                                (event.shiftKey ? last : first).focus?.();
                              } else if (event.shiftKey && activeIndex === 0) {
                                event.preventDefault();
                                last.focus?.();
                              } else if (!event.shiftKey && activeIndex === focusables.length - 1) {
                                event.preventDefault();
                                first.focus?.();
                              }
                            }}
                          >
                            <strong>
                              {action.destructive
                                ? 'High-consequence account suspension'
                                : `Confirm: ${action.label}`}
                            </strong>
                            <p>{action.confirmPrompt}</p>
                            <div className="admin-confirm-actions">
                              <button
                                ref={refs.confirmPrimaryRef}
                                type="button"
                                className={getButtonClasses({
                                  variant: action.destructive ? 'danger' : 'primary',
                                  size: 'compact',
                                  className: `matchmaking-btn matchmaking-btn-compact ${action.destructive ? 'matchmaking-btn-danger' : 'matchmaking-btn-primary'}`
                                })}
                                disabled={isMutating}
                                onClick={handlers.onConfirmAction}
                              >
                                {isMutating ? 'Applying…' : `Confirm ${action.label}`}
                              </button>
                              <button
                                ref={refs.confirmCancelRef}
                                type="button"
                                className={getButtonClasses({
                                  variant: 'ghost',
                                  size: 'compact',
                                  className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact'
                                })}
                                disabled={isMutating}
                                onClick={handlers.onCancelConfirm}
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </Card>
  );
}

/**
 * Interactive stateful Admin Safety Moderation workspace.
 * Enforces fail-closed authorization via backend responses, bounded cursor pagination,
 * explicit confirmation for resolve/dismiss/suspension actions, and safe operationId reuse.
 */
export default function AdminModerationPanel({
  user,
  apiUrl,
  fetchImpl = defaultFetch,
  now = defaultNow,
  timers = DEFAULT_TIMERS,
  coldStartPolicy = null,
  postTimeoutMs,
  onClose = null,
  autoLoad = true,
  initialQueueState = null
}) {
  const headingId = useId();
  const limitSelectId = useId();

  const [filters, setFilters] = useState({ status: 'ALL', limit: DEFAULT_ADMIN_PAGE_LIMIT });
  const [cursorStack, setCursorStack] = useState([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const [queueState, setQueueState] = useState(() => (
    initialQueueState ?? {
      status: 'idle',
      reports: [],
      nextCursor: null,
      error: ''
    }
  ));
  const [selectedReportId, setSelectedReportId] = useState(
    () => initialQueueState?.reports?.[0]?.reportId ?? null
  );
  const [selectedReportOverride, setSelectedReportOverride] = useState(null);
  const [pendingConfirm, setPendingConfirm] = useState(null);
  const [pendingRetryOp, setPendingRetryOp] = useState(null);
  const [actionState, setActionState] = useState({
    submitting: false,
    activeActionKey: null,
    notice: '',
    error: ''
  });

  const submitLockRef = useRef(false);
  const loadEpochRef = useRef(0);
  const abortControllerRef = useRef(null);
  const prevUserIdRef = useRef(user?.id ?? null);
  const confirmBoxRef = useRef(null);
  const confirmPrimaryRef = useRef(null);
  const confirmCancelRef = useRef(null);
  const headerRefreshRef = useRef(null);
  const closeBtnRef = useRef(null);
  const selectedReportRowRef = useRef(null);
  const retryActionBtnRef = useRef(null);
  const actionButtonRefs = useRef({});
  const confirmTriggerActionKeyRef = useRef(null);
  const pendingOutcomeFocusRef = useRef(null);

  useEffect(() => {
    if (!pendingConfirm?.operationId) return undefined;
    // Focus safe Cancel button by default so accidental double Enter/Space never confirms suspension.
    const focusTarget = confirmCancelRef.current ?? confirmPrimaryRef.current ?? confirmBoxRef.current;
    focusTarget?.focus?.();
    return undefined;
  }, [pendingConfirm?.operationId]);

  useEffect(() => {
    const req = pendingOutcomeFocusRef.current;
    if (!req || pendingConfirm || actionState.submitting) return undefined;
    pendingOutcomeFocusRef.current = null;

    if (queueState.status !== 'ready') {
      const fallback = headerRefreshRef.current && !headerRefreshRef.current.disabled
        ? headerRefreshRef.current
        : closeBtnRef.current;
      fallback?.focus?.();
      return undefined;
    }

    const candidates = [
      pendingRetryOp?.reportId === req.reportId ? retryActionBtnRef.current : null,
      actionButtonRefs.current[req.actionKey],
      selectedReportRowRef.current,
      headerRefreshRef.current,
      closeBtnRef.current
    ];
    for (const target of candidates) {
      if (target && !target.disabled && target.isConnected !== false) {
        target.focus?.();
        break;
      }
    }
    return undefined;
  }, [actionState.submitting, pendingConfirm, pendingRetryOp, queueState.status]);

  const loadReports = useCallback(async ({
    status = filters.status,
    limit = filters.limit,
    stack = cursorStack,
    targetPageIndex = pageIndex,
    preserveActionFeedback = false,
    signal = null
  } = {}) => {
    if (!user?.id) return;
    const cursor = stack[targetPageIndex] ?? null;
    const requestEpoch = ++loadEpochRef.current;
    try { abortControllerRef.current?.abort(); } catch { /* noop */ }
    const localController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    abortControllerRef.current = localController;

    const combinedSignal = signal ?? localController?.signal ?? null;
    setQueueState(prev => ({
      ...prev,
      status: 'loading',
      error: ''
    }));
    if (!preserveActionFeedback) {
      setActionState(prev => ({ ...prev, error: '', notice: '' }));
    }

    try {
      const data = await fetchAdminReports({
        baseUrl: apiUrl,
        limit,
        status,
        cursor,
        fetchImpl,
        policy: coldStartPolicy,
        signal: combinedSignal,
        now,
        timers
      });
      if (combinedSignal?.aborted || requestEpoch !== loadEpochRef.current) return;
      const incoming = Array.isArray(data.reports) ? data.reports : [];
      setQueueState({
        status: 'ready',
        reports: incoming,
        nextCursor: data.nextCursor ?? null,
        error: ''
      });
      setSelectedReportId(prevId => {
        if (prevId && incoming.some(r => r.reportId === prevId)) return prevId;
        return incoming[0]?.reportId ?? null;
      });
      setSelectedReportOverride(null);
      setPendingConfirm(null);
    } catch (error) {
      if (error?.aborted || combinedSignal?.aborted || requestEpoch !== loadEpochRef.current) return;
      const accessStatus = classifyAdminAccessStatus(error);
      if (accessStatus === 'error' && error?.serverCode === 'INVALID_CURSOR' && targetPageIndex > 0) {
        setCursorStack([null]);
        setPageIndex(0);
      }
      setQueueState(prev => ({
        status: accessStatus,
        reports: accessStatus === 'error' ? prev.reports : [],
        nextCursor: accessStatus === 'error' ? prev.nextCursor : null,
        error: error.message || 'Could not load safety reports.'
      }));
      if (accessStatus !== 'error') {
        setSelectedReportId(null);
        setSelectedReportOverride(null);
        setPendingConfirm(null);
        setPendingRetryOp(null);
      }
    }
  }, [apiUrl, coldStartPolicy, cursorStack, fetchImpl, filters.limit, filters.status, now, pageIndex, timers, user?.id]);

  useEffect(() => {
    const currentUserId = user?.id ?? null;
    const switchedUser = prevUserIdRef.current !== currentUserId;
    prevUserIdRef.current = currentUserId;

    if (switchedUser) {
      loadEpochRef.current += 1;
      try { abortControllerRef.current?.abort(); } catch { /* noop */ }
      submitLockRef.current = false;
      setFilters({ status: 'ALL', limit: DEFAULT_ADMIN_PAGE_LIMIT });
      setCursorStack([null]);
      setPageIndex(0);
      setQueueState(initialQueueState ?? { status: 'idle', reports: [], nextCursor: null, error: '' });
      setSelectedReportId(initialQueueState?.reports?.[0]?.reportId ?? null);
      setSelectedReportOverride(null);
      setPendingConfirm(null);
      setPendingRetryOp(null);
      setActionState({ submitting: false, activeActionKey: null, notice: '', error: '' });
    }

    if (!currentUserId || !autoLoad) return undefined;
    if (!switchedUser && initialQueueState) return undefined;

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    loadReports({
      status: 'ALL',
      limit: DEFAULT_ADMIN_PAGE_LIMIT,
      stack: [null],
      targetPageIndex: 0,
      signal: controller?.signal ?? null
    });
    return () => {
      try { controller?.abort(); } catch { /* noop */ }
      try { abortControllerRef.current?.abort(); } catch { /* noop */ }
    };
  }, [autoLoad, user?.id]);

  const activeReport = (
    queueState.reports.find(r => r.reportId === selectedReportId)
    ?? (selectedReportOverride && selectedReportOverride.reportId === selectedReportId ? selectedReportOverride : null)
    ?? queueState.reports[0]
    ?? null
  );

  const executeAction = useCallback(async ({ actionKey, report, operationId }) => {
    if (!report || submitLockRef.current) return;
    const action = getModerationAction(actionKey);
    if (!action || !isActionAllowedForStatus(action, report.status)) return;

    submitLockRef.current = true;
    setActionState({ submitting: true, activeActionKey: action.key, notice: '', error: '' });

    try {
      const result = await submitAdminReview({
        baseUrl: apiUrl,
        reportId: report.reportId,
        operationId,
        expectedReviewVersion: report.reviewVersion,
        status: action.status,
        resolution: action.resolution,
        fetchImpl,
        timeoutMs: postTimeoutMs,
        timers
      });

      const updatedReport = result.report;
      setPendingConfirm(null);
      setPendingRetryOp(null);

      if (updatedReport) {
        setSelectedReportId(updatedReport.reportId);
        setSelectedReportOverride(updatedReport);
        setQueueState(prev => ({
          ...prev,
          reports: prev.reports.map(item => (item.reportId === updatedReport.reportId ? updatedReport : item))
        }));
      }

      const replayNote = result.applied === false ? ' (confirmed via idempotent replay)' : '';
      setActionState({
        submitting: false,
        activeActionKey: null,
        notice: `${action.label} applied${replayNote}. New status: ${updatedReport?.status ?? action.status}.`,
        error: ''
      });
    } catch (error) {
      const accessStatus = classifyAdminAccessStatus(error);
      if (accessStatus === 'unauthorized' || accessStatus === 'forbidden' || accessStatus === 'disabled') {
        setPendingConfirm(null);
        setPendingRetryOp(null);
        setQueueState({
          status: accessStatus,
          reports: [],
          nextCursor: null,
          error: error.message || 'Moderation access unavailable.'
        });
        setActionState({ submitting: false, activeActionKey: null, notice: '', error: '' });
        return;
      }

      if (error?.uncertainOutcome) {
        setPendingConfirm(null);
        setPendingRetryOp({
          actionKey: action.key,
          reportId: report.reportId,
          expectedReviewVersion: report.reviewVersion,
          status: action.status,
          resolution: action.resolution,
          operationId
        });
        setActionState({
          submitting: false,
          activeActionKey: null,
          notice: '',
          error: error.message || 'The server could not confirm this outcome.'
        });
        return;
      }

      setPendingConfirm(null);
      if (error?.serverCode === 'OPERATION_ID_REUSED') {
        setPendingRetryOp(null);
      }
      setActionState({
        submitting: false,
        activeActionKey: null,
        notice: '',
        error: error.message || 'Could not apply moderation action.'
      });

      if (error?.serverCode === 'REVIEW_CONFLICT' || error?.serverCode === 'INVALID_STATE') {
        setPendingRetryOp(null);
        loadReports({
          status: filters.status,
          limit: filters.limit,
          stack: cursorStack,
          targetPageIndex: pageIndex,
          preserveActionFeedback: true
        });
      }
    } finally {
      submitLockRef.current = false;
    }
  }, [apiUrl, cursorStack, fetchImpl, filters.limit, filters.status, loadReports, pageIndex, postTimeoutMs, timers]);

  const handleRequestAction = actionKey => {
    if (!activeReport || submitLockRef.current || actionState.submitting) return;
    if (pendingRetryOp && pendingRetryOp.reportId === activeReport.reportId) return;
    const action = getModerationAction(actionKey);
    if (!action || !isActionAllowedForStatus(action, activeReport.status)) return;

    const operationId = createOperationUuid();
    if (action.confirmRequired) {
      confirmTriggerActionKeyRef.current = action.key;
      setActionState(prev => ({ ...prev, error: '', notice: '' }));
      setPendingConfirm({
        actionKey: action.key,
        reportId: activeReport.reportId,
        operationId
      });
      return;
    }

    setPendingConfirm(null);
    executeAction({ actionKey: action.key, report: activeReport, operationId });
  };

  return renderAdminModerationView({
    user,
    queueState: {
      ...queueState,
      pageIndex,
      canGoPrev: pageIndex > 0
    },
    filters,
    selectedReportId: activeReport?.reportId ?? null,
    selectedReportOverride,
    pendingConfirm,
    pendingRetryOp,
    actionState,
    onClose,
    ids: { headingId, limitSelectId },
    refs: {
      confirmBoxRef,
      confirmPrimaryRef,
      confirmCancelRef,
      headerRefreshRef,
      closeBtnRef,
      selectedReportRowRef,
      retryActionBtnRef,
      setActionButtonRef: (actionKey, el) => {
        if (el) actionButtonRefs.current[actionKey] = el;
        else delete actionButtonRefs.current[actionKey];
      }
    },
    handlers: {
      onRefresh: () => loadReports({ status: filters.status, limit: filters.limit, stack: cursorStack, targetPageIndex: pageIndex }),
      onFilterChange: nextStatus => {
        if (submitLockRef.current) return;
        const resetStack = [null];
        setFilters(prev => ({ ...prev, status: nextStatus }));
        setCursorStack(resetStack);
        setPageIndex(0);
        setSelectedReportOverride(null);
        setPendingConfirm(null);
        setPendingRetryOp(null);
        loadReports({ status: nextStatus, limit: filters.limit, stack: resetStack, targetPageIndex: 0 });
      },
      onLimitChange: nextLimit => {
        if (submitLockRef.current) return;
        const resetStack = [null];
        setFilters(prev => ({ ...prev, limit: nextLimit }));
        setCursorStack(resetStack);
        setPageIndex(0);
        setSelectedReportOverride(null);
        setPendingConfirm(null);
        setPendingRetryOp(null);
        loadReports({ status: filters.status, limit: nextLimit, stack: resetStack, targetPageIndex: 0 });
      },
      onSelectReport: reportId => {
        if (submitLockRef.current) return;
        setSelectedReportId(reportId);
        setSelectedReportOverride(null);
        setPendingConfirm(null);
        setPendingRetryOp(null);
        setActionState(prev => ({ ...prev, error: '', notice: '' }));
      },
      onNextPage: () => {
        if (!queueState.nextCursor || submitLockRef.current) return;
        const nextIdx = pageIndex + 1;
        const nextStack = [...cursorStack.slice(0, nextIdx), queueState.nextCursor];
        setCursorStack(nextStack);
        setPageIndex(nextIdx);
        setSelectedReportOverride(null);
        setPendingConfirm(null);
        setPendingRetryOp(null);
        loadReports({ status: filters.status, limit: filters.limit, stack: nextStack, targetPageIndex: nextIdx });
      },
      onPrevPage: () => {
        if (pageIndex <= 0 || submitLockRef.current) return;
        const prevIdx = pageIndex - 1;
        setPageIndex(prevIdx);
        setSelectedReportOverride(null);
        setPendingConfirm(null);
        setPendingRetryOp(null);
        loadReports({ status: filters.status, limit: filters.limit, stack: cursorStack, targetPageIndex: prevIdx });
      },
      onRequestAction: handleRequestAction,
      onConfirmAction: () => {
        if (!pendingConfirm || !activeReport || pendingConfirm.reportId !== activeReport.reportId) return;
        pendingOutcomeFocusRef.current = {
          reportId: activeReport.reportId,
          actionKey: pendingConfirm.actionKey
        };
        executeAction({
          actionKey: pendingConfirm.actionKey,
          report: activeReport,
          operationId: pendingConfirm.operationId
        });
      },
      onCancelConfirm: () => {
        if (submitLockRef.current) return;
        const triggerKey = pendingConfirm?.actionKey ?? confirmTriggerActionKeyRef.current;
        confirmTriggerActionKeyRef.current = null;
        setPendingConfirm(null);
        const targetBtn = triggerKey ? actionButtonRefs.current[triggerKey] : null;
        targetBtn?.focus?.();
      },
      onRetryUncertain: () => {
        if (!pendingRetryOp || !activeReport || pendingRetryOp.reportId !== activeReport.reportId) return;
        pendingOutcomeFocusRef.current = {
          reportId: activeReport.reportId,
          actionKey: pendingRetryOp.actionKey
        };
        executeAction({
          actionKey: pendingRetryOp.actionKey,
          report: activeReport,
          operationId: pendingRetryOp.operationId
        });
      },
      onDiscardRetryAndRefresh: () => {
        if (submitLockRef.current) return;
        setPendingRetryOp(null);
        loadReports({ status: filters.status, limit: filters.limit, stack: cursorStack, targetPageIndex: pageIndex });
      }
    }
  });
}
