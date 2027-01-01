import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { REPORT_CATEGORIES } from './protocol.js';
import { Alert, getButtonClasses } from '../components/ui/index.js';

/** Exact seven approved Phase 1 report categories and UI labels per contract §B.1 / B.3. */
export const SAFETY_REPORT_CATEGORIES = Object.freeze([
  Object.freeze({ value: 'spam', label: 'Spam' }),
  Object.freeze({ value: 'harassment', label: 'Harassment' }),
  Object.freeze({ value: 'hate_or_discrimination', label: 'Hate or discrimination' }),
  Object.freeze({ value: 'sexual_content', label: 'Sexual content' }),
  Object.freeze({ value: 'threat_or_safety', label: 'Threat or safety concern' }),
  Object.freeze({
    value: 'suspected_underage',
    label: 'Concern about possible underage use',
    helperText: 'Records a concern for restricted human review. It is not proof of age or automatic grounds for account suspension.'
  }),
  Object.freeze({ value: 'other', label: 'Other' })
]);

const VALID_CATEGORY_SET = new Set(REPORT_CATEGORIES);

const SAFETY_SHARED_CODES = new Set(['RATE_LIMIT_EXCEEDED', 'BUSY', 'SERVICE_UNAVAILABLE']);

const SAFETY_NOTICE_MAP = Object.freeze({
  BLOCKED: Object.freeze({
    tone: 'success',
    text: 'Partner blocked. You will not be paired with this person again.'
  }),
  BLOCK_ALREADY_EXISTS: Object.freeze({
    tone: 'info',
    text: 'This partner was already blocked. You will not be paired with them again.'
  }),
  REPORTED: Object.freeze({
    tone: 'success',
    text: 'Report submitted for restricted human review. Reporting does not automatically block this partner, end a match, or apply an account penalty.'
  }),
  DUPLICATE_REPORT: Object.freeze({
    tone: 'info',
    text: 'A report for this match was already recorded earlier. Submitting again does not add another sanction or notify the other participant.'
  }),
  BLOCK_NOT_PERMITTED: Object.freeze({
    tone: 'error',
    text: 'Blocking is not available for this match.'
  }),
  REPORT_NOT_PERMITTED: Object.freeze({
    tone: 'error',
    text: 'Reporting is not available for this match.'
  }),
  MATCH_NOT_FOUND: Object.freeze({
    tone: 'error',
    text: 'Safety actions are unavailable because this match context is no longer active.'
  }),
  RATE_LIMIT_EXCEEDED: Object.freeze({
    tone: 'warning',
    text: 'You have reached the temporary limit for safety requests. Wait briefly before trying again.'
  }),
  BUSY: Object.freeze({
    tone: 'warning',
    text: 'The service is temporarily busy. Wait briefly before trying again.'
  }),
  SERVICE_UNAVAILABLE: Object.freeze({
    tone: 'error',
    text: 'The service could not confirm that request right now. Do not assume it was saved.'
  })
});

/** Format remaining post-match 24h report window in readable coarse units without per-second jitter. */
export function formatSafetyWindowRemaining(remainingMs) {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return '0m';
  const totalMinutes = Math.floor(remainingMs / 60_000);
  if (totalMinutes < 1) return 'under 1m';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

/**
 * Derive authorization, target distinction (active match vs previous match),
 * 24-hour deadline validity, and uncertainty state strictly from Unit 6.1/6.2 state.
 */
export function deriveSafetyDescriptor(matchmaking, now = Date.now()) {
  const currentTime = Number.isFinite(now) ? now : 0;
  const state = matchmaking?.state;
  const snapshot = state?.snapshot ?? null;
  const recentSafety = matchmaking?.recentSafety ?? null;
  const capabilities = matchmaking?.capabilities ?? {};
  const pending = state?.pendingIntent ?? null;
  const notice = state?.safetyOutcome ?? state?.notice ?? null;
  const mainNotice = state?.notice;

  const isAuthenticatedReady = Boolean(
    state?.auth?.status === 'authenticated'
    && !state?.loggingOut
    && state?.transport === 'ready'
    && snapshot !== null
    && !state?.resyncRequired
    && snapshot.ownership !== 'other'
  );

  const isActiveMatched = Boolean(
    isAuthenticatedReady
    && snapshot?.state === 'MATCHED'
    && snapshot?.ownership === 'self'
    && snapshot?.match?.matchId
  );

  const hasEligibleEndedRecent = Boolean(
    isAuthenticatedReady
    && snapshot?.state !== 'MATCHED'
    && recentSafety
    && recentSafety.status === 'ended'
    && Number.isFinite(recentSafety.reportWindowEndsAt)
    && currentTime < recentSafety.reportWindowEndsAt
  );

  let targetKind = null;
  let contextKey = '';
  let windowRemainingMs = 0;
  let alreadyBlocked = false;
  let alreadyReported = false;
  let isDuringNewSearch = false;

  if (isActiveMatched) {
    targetKind = 'active_match';
    contextKey = `${state.auth.userId ?? ''}:${state.connectionGen}:${snapshot.epoch}:active:${snapshot.match.matchId}`;
    alreadyBlocked = Boolean(recentSafety?.matchId === snapshot.match.matchId && recentSafety?.blocked);
    alreadyReported = Boolean(recentSafety?.matchId === snapshot.match.matchId && recentSafety?.reportId);
  } else if (hasEligibleEndedRecent) {
    targetKind = 'previous_match';
    contextKey = `${state.auth.userId ?? ''}:${state.connectionGen}:${snapshot.epoch}:ended:${recentSafety.matchId}`;
    windowRemainingMs = Math.max(0, recentSafety.reportWindowEndsAt - currentTime);
    alreadyBlocked = Boolean(recentSafety.blocked);
    alreadyReported = Boolean(recentSafety.reportId);
    isDuringNewSearch = ['QUEUED', 'MATCHING'].includes(snapshot?.state);
  }

  const visible = targetKind !== null;
  const availability = snapshot?.availability ?? 'READY';
  const pendingSafetyEvent = pending?.event === 'safety:block' || pending?.event === 'safety:report'
    ? pending.event
    : null;
  const pendingPhase = pendingSafetyEvent ? pending.phase : null;
  const isUncertainSafety = pendingPhase === 'uncertain';
  const canRetrySafety = Boolean(isUncertainSafety && matchmaking?.canRetry);

  let outcomeNoticeCode = null;
  let outcomeNotice = null;
  if (pendingPhase === 'sending') {
    outcomeNotice = Object.freeze({
      tone: 'info',
      text: pendingSafetyEvent === 'safety:block'
        ? 'Submitting block request… Waiting for server confirmation.'
        : 'Submitting report… Waiting for server confirmation.'
    });
  } else if (pendingPhase === 'uncertain') {
    outcomeNotice = Object.freeze({
      tone: 'warning',
      text: pendingSafetyEvent === 'safety:block'
        ? 'Your block request has not been confirmed yet. A status response alone does not prove it was saved.'
        : 'Your report submission has not been confirmed yet. A status response alone does not prove it was saved.'
    });
  } else if (
    notice?.code
    && Object.hasOwn(SAFETY_NOTICE_MAP, notice.code)
    && (!SAFETY_SHARED_CODES.has(notice.code) || notice.event === 'safety:block' || notice.event === 'safety:report')
  ) {
    outcomeNoticeCode = notice.code;
    outcomeNotice = SAFETY_NOTICE_MAP[notice.code];
  }
  const targetId = isActiveMatched ? snapshot.match.matchId : hasEligibleEndedRecent ? recentSafety.matchId : null;
  const requestTarget = pendingSafetyEvent ? pending.targetMatchId : state?.safetyOutcome?.targetMatchId;
  if (outcomeNotice && targetId && requestTarget && requestTarget !== targetId) {
    outcomeNotice = Object.freeze({ ...outcomeNotice, text: `Previous match safety request: ${outcomeNotice.text}` });
  }
  const ownsMainNotice = Boolean(mainNotice && (
    (Object.hasOwn(SAFETY_NOTICE_MAP, mainNotice.code)
      && (!SAFETY_SHARED_CODES.has(mainNotice.code) || ['safety:block', 'safety:report'].includes(mainNotice.event)))
    || (pendingSafetyEvent && mainNotice.code === 'PENDING_UNCERTAIN' && (!mainNotice.event || mainNotice.event === pendingSafetyEvent))
  ));

  let availabilityNote = null;
  if (visible && availability === 'RECOVERING') {
    availabilityNote = 'Service recovering — safety submissions and retries pause briefly until ready.';
  } else if (visible && availability === 'DRAINING') {
    availabilityNote = 'Server is draining briefly for maintenance — safety submissions and retries are paused.';
  }

  return Object.freeze({
    visible,
    targetKind,
    contextKey,
    isDuringNewSearch,
    windowRemainingMs,
    alreadyBlocked,
    alreadyReported,
    blockEnabled: visible && Boolean(capabilities.block),
    reportEnabled: visible && Boolean(capabilities.report),
    availability,
    availabilityNote,
    pendingSafetyEvent,
    pendingPhase,
    isUncertainSafety,
    canRetrySafety,
    retryUsed: Boolean(pending?.retryUsed),
    loggingOut: Boolean(state?.loggingOut),
    outcomeNotice,
    outcomeNoticeCode,
    ownsMainNotice
  });
}

/** Validate category against the exact seven protocol categories without invoking mutations on failure. */
export function isValidReportCategory(category) {
  return typeof category === 'string' && VALID_CATEGORY_SET.has(category);
}

/**
 * Pure React view builder for SafetyActions so component state, form validation,
 * category payloads, button disabled gates, and privacy can be verified cleanly.
 */
export function renderSafetyActionsView({
  matchmaking,
  now = Date.now(),
  baseId = 'safety',
  activeDialog = null,
  selectedCategory = '',
  formError = '',
  submitting = false,
  onOpenBlock,
  onOpenReport,
  onCancelDialog,
  onConfirmBlock,
  onSelectCategory,
  onSubmitReport,
  onRetrySafety,
  refs = {}
}) {
  const descriptor = deriveSafetyDescriptor(matchmaking, now);
  const retryControls = descriptor.isUncertainSafety && (
    <div className="matchmaking-actions">
      <button
        type="button"
        className={getButtonClasses({ variant: 'primary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-primary matchmaking-btn-compact' })}
        onClick={onRetrySafety}
        disabled={!descriptor.canRetrySafety}
        aria-label="Retry unconfirmed safety request using same request identifier"
      >
        {descriptor.retryUsed ? 'Safety retry used' : 'Retry safety request'}
      </button>
      <button
        type="button"
        className={getButtonClasses({ variant: 'ghost', size: 'compact', className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact' })}
        onClick={() => matchmaking?.requestStatus?.()}
        disabled={!matchmaking?.capabilities?.status || Boolean(matchmaking?.state?.statusCheck)}
        aria-label="Check server status for unconfirmed safety request"
      >
        Check status
      </button>
    </div>
  );
  if (!descriptor.visible) {
    // Preserve explicit safety failure notices only when state is otherwise cleared without a stale form.
    if (descriptor.outcomeNotice && !descriptor.loggingOut) {
      return (
        <section className="matchmaking-safety" aria-label="Safety status notice" data-safety-visible="false">
          <Alert as="p" variant="notice" tone={descriptor.outcomeNotice.tone}>
            {descriptor.outcomeNotice.text}
          </Alert>
          {retryControls}
        </section>
      );
    }
    return null;
  }

  const isActiveTarget = descriptor.targetKind === 'active_match';
  const targetBadgeLabel = isActiveTarget ? 'Current match' : 'Previous match';
  const blockButtonLabel = isActiveTarget ? 'Block partner' : 'Block previous partner';
  const reportButtonLabel = descriptor.alreadyReported
    ? (isActiveTarget ? 'Partner reported' : 'Previous partner reported')
    : (isActiveTarget ? 'Report partner' : 'Report previous partner');

  const showBlockedFlag = descriptor.alreadyBlocked
    && !['BLOCKED', 'BLOCK_ALREADY_EXISTS'].includes(descriptor.outcomeNoticeCode);
  const showReportedFlag = descriptor.alreadyReported
    && !['REPORTED', 'DUPLICATE_REPORT'].includes(descriptor.outcomeNoticeCode);

  const blockDisabled = submitting || !descriptor.blockEnabled || descriptor.pendingPhase !== null;
  const reportDisabled = submitting || descriptor.alreadyReported || !descriptor.reportEnabled || descriptor.pendingPhase !== null;
  const submitReportDisabled = reportDisabled || !isValidReportCategory(selectedCategory);

  return (
    <section
      className="matchmaking-safety"
      aria-label={isActiveTarget ? 'Current match safety controls' : 'Previous match safety controls'}
      data-safety-target={descriptor.targetKind}
    >
      <div className="matchmaking-safety-header">
        <div>
          <span className="matchmaking-safety-badge">{targetBadgeLabel}</span>
          <h3 className="matchmaking-safety-title">
            {isActiveTarget ? 'Safety & boundaries' : 'Previous match safety window'}
          </h3>
        </div>
        {!isActiveTarget && (
          <div className="matchmaking-safety-window" aria-live="off">
            Window left: <strong>{formatSafetyWindowRemaining(descriptor.windowRemainingMs)}</strong>
          </div>
        )}
      </div>

      <p className="matchmaking-safety-copy">
        {isActiveTarget
          ? 'Blocking prevents future pairing with this partner and ends your active match. Reporting records a private concern for restricted review without notifying your partner or applying an automatic sanction.'
          : descriptor.isDuringNewSearch
            ? 'These safety controls apply only to your previous ended match, never to your active search.'
            : 'These controls remain available until 24 hours after your previous match ended on the server.'}
      </p>

      {(showBlockedFlag || showReportedFlag) && (
        <p className="matchmaking-safety-flags" role="status" aria-live="polite">
          {showBlockedFlag && 'Blocked in this session.'}
          {showBlockedFlag && showReportedFlag ? ' ' : ''}
          {showReportedFlag && 'Report recorded for restricted review.'}
        </p>
      )}

      {descriptor.availabilityNote && (
        <Alert variant="banner" tone="warning">
          {descriptor.availabilityNote}
        </Alert>
      )}

      {descriptor.outcomeNotice && (
        <Alert as="p" variant="notice" tone={descriptor.outcomeNotice.tone}>
          {descriptor.outcomeNotice.text}
        </Alert>
      )}

      {retryControls}

      <div className="matchmaking-safety-controls">
        <button
          ref={refs.blockTriggerRef}
          type="button"
          className={getButtonClasses({ variant: 'secondary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact' })}
          onClick={onOpenBlock}
          disabled={blockDisabled}
          aria-expanded={activeDialog === 'block'}
          aria-controls={activeDialog === 'block' ? `${baseId}-block-panel` : undefined}
        >
          {blockButtonLabel}
        </button>

        <button
          ref={refs.reportTriggerRef}
          type="button"
          className={getButtonClasses({ variant: 'ghost', size: 'compact', className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact' })}
          onClick={onOpenReport}
          disabled={reportDisabled}
          aria-expanded={activeDialog === 'report'}
          aria-controls={activeDialog === 'report' ? `${baseId}-report-panel` : undefined}
        >
          {reportButtonLabel}
        </button>
      </div>

      {activeDialog === 'block' && (
        <div
          id={`${baseId}-block-panel`}
          className="matchmaking-safety-panel"
          role="dialog"
          aria-modal="false"
          aria-labelledby={`${baseId}-block-title`}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onCancelDialog?.('block');
            }
          }}
        >
          <h4 id={`${baseId}-block-title`} className="matchmaking-safety-panel-title">
            {isActiveTarget ? 'Confirm block partner' : 'Confirm block previous partner'}
          </h4>
          <p className="matchmaking-safety-panel-copy">
            {isActiveTarget
              ? 'Blocking prevents future pairing with this partner and ends your current match cleanly without revealing block details to them.'
              : 'Blocking prevents future pairing with your previous match partner without notifying them.'}
          </p>
          <div className="matchmaking-actions">
            <button
              type="button"
              className={getButtonClasses({ variant: 'danger', size: 'compact', className: 'matchmaking-btn matchmaking-btn-danger matchmaking-btn-compact' })}
              onClick={onConfirmBlock}
              disabled={blockDisabled}
            >
              Confirm block
            </button>
            <button
              ref={refs.confirmBlockCancelRef}
              type="button"
              className={getButtonClasses({ variant: 'ghost', size: 'compact', className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact' })}
              onClick={() => onCancelDialog?.('block')}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {activeDialog === 'report' && (
        <form
          id={`${baseId}-report-panel`}
          className="matchmaking-safety-panel"
          aria-labelledby={`${baseId}-report-title`}
          onSubmit={onSubmitReport}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onCancelDialog?.('report');
            }
          }}
          noValidate
        >
          <h4 id={`${baseId}-report-title`} className="matchmaking-safety-panel-title">
            {isActiveTarget ? 'Report partner' : 'Report previous partner'}
          </h4>
          <p className="matchmaking-safety-panel-copy">
            Reports go privately to restricted human review and do not automatically block this partner, end a match, suspend an account, or reveal your identity.
          </p>

          <fieldset className="matchmaking-safety-fieldset">
            <legend className="matchmaking-safety-legend">Select one report category</legend>
            <div className="matchmaking-safety-options">
              {SAFETY_REPORT_CATEGORIES.map((category, idx) => {
                const inputId = `${baseId}-cat-${category.value}`;
                return (
                  <label key={category.value} htmlFor={inputId} className="matchmaking-safety-option">
                    <input
                      ref={idx === 0 ? refs.firstCategoryRadioRef : undefined}
                      id={inputId}
                      type="radio"
                      name={`${baseId}-report-category`}
                      value={category.value}
                      checked={selectedCategory === category.value}
                      onChange={() => onSelectCategory?.(category.value)}
                      disabled={reportDisabled}
                    />
                    <span>
                      <strong className="matchmaking-safety-option-label">{category.label}</strong>
                      {category.helperText && (
                        <small className="matchmaking-safety-option-help">{category.helperText}</small>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          {formError && (
            <Alert as="p" variant="notice" tone="error" role="alert">
              {formError}
            </Alert>
          )}

          <div className="matchmaking-actions">
            <button
              type="submit"
              className={getButtonClasses({ variant: 'primary', size: 'compact', className: 'matchmaking-btn matchmaking-btn-primary matchmaking-btn-compact' })}
              disabled={submitReportDisabled}
            >
              Submit report
            </button>
            <button
              type="button"
              className={getButtonClasses({ variant: 'ghost', size: 'compact', className: 'matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact' })}
              onClick={() => onCancelDialog?.('report')}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/**
 * In-memory, accessibility-focused Phase 1 safety UI driven exclusively by Unit 6.1/6.2 state.
 * Resets target-specific forms immediately on match change, expiry, disconnect, reconnect, or logout.
 */
export default function SafetyActions({
  matchmaking,
  now = Date.now()
}) {
  const baseId = useId();
  const descriptor = deriveSafetyDescriptor(matchmaking, now);

  const [trackedContextKey, setTrackedContextKey] = useState(descriptor.contextKey);
  const [activeDialog, setActiveDialog] = useState(null);
  const [selectedCategory, setSelectedCategory] = useState('');
  const [formError, setFormError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const submittingRef = useRef(false);
  const blockTriggerRef = useRef(null);
  const reportTriggerRef = useRef(null);
  const confirmBlockCancelRef = useRef(null);
  const firstCategoryRadioRef = useRef(null);

  // Clear local target-specific form/confirmation state synchronously if context changes, expires, or logs out.
  if (
    trackedContextKey !== descriptor.contextKey
    || !descriptor.visible
    || descriptor.loggingOut
  ) {
    if (trackedContextKey !== descriptor.contextKey) setTrackedContextKey(descriptor.contextKey);
    if (activeDialog !== null) setActiveDialog(null);
    if (selectedCategory !== '') setSelectedCategory('');
    if (formError !== '') setFormError('');
    if (isSubmitting) setIsSubmitting(false);
  } else if (descriptor.alreadyReported && activeDialog === 'report') {
    setActiveDialog(null);
    if (selectedCategory !== '') setSelectedCategory('');
    if (formError !== '') setFormError('');
  }

  // Release the submission guard whenever no reducer safety mutation remains pending—including when React
  // batches start and completion updates without an intermediate 'sending' commit—or on target reset/expiry.
  useEffect(() => {
    if (descriptor.pendingPhase === null || !descriptor.visible || descriptor.loggingOut) {
      submittingRef.current = false;
      if (isSubmitting) {
        setIsSubmitting(false);
      }
    }
  }, [
    descriptor.pendingPhase,
    descriptor.visible,
    descriptor.loggingOut,
    descriptor.contextKey,
    isSubmitting
  ]);

  useEffect(() => {
    if (activeDialog === 'block') {
      confirmBlockCancelRef.current?.focus?.();
    } else if (activeDialog === 'report') {
      firstCategoryRadioRef.current?.focus?.();
    }
  }, [activeDialog]);

  useEffect(() => () => {
    submittingRef.current = false;
  }, []);

  const handleCancelDialog = useCallback(kind => {
    setActiveDialog(null);
    setSelectedCategory('');
    setFormError('');
    if (kind === 'block') {
      blockTriggerRef.current?.focus?.();
    } else if (kind === 'report') {
      reportTriggerRef.current?.focus?.();
    }
  }, []);

  const handleOpenBlock = useCallback(() => {
    if (submittingRef.current || isSubmitting || !descriptor.blockEnabled || descriptor.pendingPhase !== null) return;
    setSelectedCategory('');
    setFormError('');
    setActiveDialog(curr => (curr === 'block' ? null : 'block'));
  }, [descriptor.blockEnabled, descriptor.pendingPhase, isSubmitting]);

  const handleOpenReport = useCallback(() => {
    if (submittingRef.current || isSubmitting || descriptor.alreadyReported || !descriptor.reportEnabled || descriptor.pendingPhase !== null) return;
    setSelectedCategory('');
    setFormError('');
    setActiveDialog(curr => (curr === 'report' ? null : 'report'));
  }, [descriptor.alreadyReported, descriptor.reportEnabled, descriptor.pendingPhase, isSubmitting]);

  const handleConfirmBlock = useCallback(() => {
    if (submittingRef.current || isSubmitting || !descriptor.blockEnabled || descriptor.pendingPhase !== null) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setFormError('');
    let result = null;
    try {
      result = matchmaking?.block?.();
    } catch (_err) {
      submittingRef.current = false;
      setIsSubmitting(false);
      setActiveDialog(null);
      return;
    }
    setActiveDialog(null);
    if (!result?.accepted) {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  }, [descriptor.blockEnabled, descriptor.pendingPhase, isSubmitting, matchmaking]);

  const handleSubmitReport = useCallback(event => {
    event?.preventDefault?.();
    if (submittingRef.current || isSubmitting || descriptor.alreadyReported || !descriptor.reportEnabled || descriptor.pendingPhase !== null) return;
    if (!isValidReportCategory(selectedCategory)) {
      setFormError('Select one approved report category before submitting.');
      return;
    }
    submittingRef.current = true;
    setIsSubmitting(true);
    setFormError('');
    let result = null;
    try {
      result = matchmaking?.report?.(selectedCategory);
    } catch (_err) {
      submittingRef.current = false;
      setIsSubmitting(false);
      setFormError('Report could not be submitted right now. Refresh status and try again.');
      return;
    }
    if (result?.accepted) {
      setActiveDialog(null);
      setSelectedCategory('');
    } else {
      submittingRef.current = false;
      setIsSubmitting(false);
      setFormError('Report could not be submitted right now. Refresh status and try again.');
    }
  }, [descriptor.reportEnabled, descriptor.pendingPhase, isSubmitting, matchmaking, selectedCategory]);

  return renderSafetyActionsView({
    matchmaking,
    now,
    baseId,
    activeDialog,
    selectedCategory,
    formError,
    submitting: isSubmitting,
    onOpenBlock: handleOpenBlock,
    onOpenReport: handleOpenReport,
    onCancelDialog: handleCancelDialog,
    onConfirmBlock: handleConfirmBlock,
    onSelectCategory: cat => {
      setSelectedCategory(cat);
      setFormError('');
    },
    onSubmitReport: handleSubmitReport,
    onRetrySafety: () => matchmaking?.retry?.(),
    refs: {
      blockTriggerRef,
      reportTriggerRef,
      confirmBlockCancelRef,
      firstCategoryRadioRef
    }
  });
}
