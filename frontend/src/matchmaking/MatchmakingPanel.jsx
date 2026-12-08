import { useEffect, useId, useState } from 'react';
import SafetyActions, { deriveSafetyDescriptor } from './SafetyActions.jsx';

const SAFE_END_REASON_COPY = Object.freeze({
  left: 'You left the previous match.',
  skipped: 'Previous match ended cleanly.',
  partner_left: 'Your verified partner left the match.',
  service_error: 'The previous match ended because of a temporary service interruption.',
  server_shutdown: 'The previous match ended because the server restarted.'
});

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Format a remaining duration in milliseconds as m:ss without sub-second jitter. */
export function formatCountdown(remainingMs) {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return '0:00';
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function sanitizeUserNotice(notice) {
  if (!notice || typeof notice.message !== 'string') return null;
  if (notice.code && Object.hasOwn(SAFE_END_REASON_COPY, notice.code)) {
    return Object.freeze({ tone: notice.tone || 'info', text: SAFE_END_REASON_COPY[notice.code] });
  }
  const trimmed = notice.message.trim();
  if (!trimmed || UUID_PATTERN.test(trimmed) || trimmed.length > 180) {
    return Object.freeze({
      tone: notice.tone === 'error' || notice.tone === 'warning' ? notice.tone : 'info',
      text: 'Status updated. Refresh status if details look out of date.'
    });
  }
  return Object.freeze({
    tone: ['success', 'warning', 'error', 'info'].includes(notice.tone) ? notice.tone : 'info',
    text: trimmed
  });
}

function activeCooldown(cooldowns, now) {
  if (!cooldowns) return { type: null, remainingMs: 0 };
  const entries = [
    { type: 'skip', until: cooldowns.skipUntil },
    { type: 'rate_limit', until: cooldowns.rateLimitedUntil },
    { type: 'busy', until: cooldowns.busyUntil }
  ];
  let best = { type: null, remainingMs: 0 };
  for (const entry of entries) {
    if (Number.isFinite(entry.until) && entry.until > now) {
      const rem = entry.until - now;
      if (rem > best.remainingMs) {
        best = { type: entry.type, remainingMs: rem };
      }
    }
  }
  return best;
}

/** Derive all explicit dashboard screen, availability, deadline, and status labels from Unit 6.1/6.2 state. */
export function derivePanelDescriptor(matchmaking, now = Date.now()) {
  const currentTime = Number.isFinite(now) ? now : 0;
  const state = matchmaking?.state;
  const health = matchmaking?.health ?? { status: 'idle', availability: null };
  const viewMode = matchmaking?.viewMode ?? 'checking';
  const snapshot = state?.snapshot ?? null;
  const notice = state?.notice ?? null;
  const pending = state?.cleanupIntent ?? state?.pendingIntent ?? null;
  const statusCheck = state?.statusCheck ?? null;
  const connected = Boolean(matchmaking?.connected);

  const availability = snapshot?.availability ?? health?.availability ?? null;
  const isRecovering = availability === 'RECOVERING';
  const isDraining = availability === 'DRAINING';

  let screen = 'connecting';
  if (viewMode === 'checking') {
    screen = 'checking';
  } else if (viewMode === 'anonymous') {
    screen = 'anonymous';
  } else if (viewMode === 'disabled' || health?.status === 'disabled') {
    screen = 'disabled';
  } else if (viewMode === 'unavailable') {
    screen = 'unavailable';
  } else if (viewMode === 'other_owner') {
    screen = 'other_owner';
  } else if (viewMode === 'queued') {
    screen = 'queued';
  } else if (viewMode === 'matching') {
    screen = 'matching';
  } else if (viewMode === 'matched') {
    screen = 'matched';
  } else if (viewMode === 'ended_idle') {
    screen = 'ended_idle';
  } else if (viewMode === 'idle') {
    screen = snapshot?.ownership === 'self' ? 'idle_self' : 'idle_none';
  } else if (notice?.code === 'STATUS_SYNC_TIMEOUT') {
    screen = 'status_timeout';
  } else if (health?.status === 'unreachable' || (state?.transport === 'disconnected' && notice?.code === 'SERVICE_UNAVAILABLE')) {
    screen = 'unavailable';
  } else {
    screen = 'connecting';
  }

  const searchRemainingMs = (screen === 'queued' || screen === 'matching')
    && snapshot?.ownership === 'self'
    && Number.isFinite(snapshot?.search?.deadlineAt)
    ? Math.max(0, snapshot.search.deadlineAt - currentTime)
    : 0;

  const cooldown = activeCooldown(state?.cooldowns, currentTime);
  const partner = screen === 'matched' && snapshot?.match?.partner
    ? Object.freeze({
        label: snapshot.match.partner.label === 'Verified partner' ? 'Verified partner' : 'Verified partner',
        collegeEmailVerified: snapshot.match.partner.collegeEmailVerified === true,
        adultAttested: snapshot.match.partner.adultAttested === true
      })
    : null;

  const originBlocked = notice?.code === 'ORIGIN_NOT_ALLOWED';
  const identityBlocked = state?.transport === 'blocked' && !originBlocked;

  let liveAnnouncement = 'Checking matchmaking status.';
  if (screen === 'checking') liveAnnouncement = 'Checking your session.';
  else if (screen === 'anonymous') liveAnnouncement = 'Sign in with a verified college email and 18+ self-attestation to use matchmaking.';
  else if (screen === 'disabled') liveAnnouncement = 'Live matchmaking is currently disabled on this server.';
  else if (screen === 'status_timeout') liveAnnouncement = 'Status synchronization timed out. Refresh status or reconnect.';
  else if (screen === 'unavailable') liveAnnouncement = originBlocked ? 'Matchmaking connection is blocked from this origin.' : identityBlocked ? 'Session revalidation required before reconnecting.' : 'Matchmaking service is currently unreachable.';
  else if (screen === 'connecting') liveAnnouncement = isRecovering ? 'Matchmaking service is recovering.' : isDraining ? 'Server is restarting or draining connections.' : 'Connecting to matchmaking.';
  else if (screen === 'other_owner') liveAnnouncement = 'Another open tab currently controls matchmaking.';
  else if (screen === 'idle_self') liveAnnouncement = 'Ready to search. This tab holds active session ownership.';
  else if (screen === 'idle_none') liveAnnouncement = 'Ready to search across participating college domains.';
  else if (screen === 'ended_idle') liveAnnouncement = 'Previous match ended. Ready to start a new search.';
  else if (screen === 'queued') liveAnnouncement = 'Searching across accounts with verified college emails and 18+ self-attestation.';
  else if (screen === 'matching') liveAnnouncement = 'Pairing in progress.';
  else if (screen === 'matched') liveAnnouncement = 'Matched with a verified partner.';

  return Object.freeze({
    screen,
    availability,
    isRecovering,
    isDraining,
    connected,
    originBlocked,
    identityBlocked,
    searchRemainingMs,
    cooldownType: cooldown.type,
    cooldownRemainingMs: cooldown.remainingMs,
    pendingPhase: pending?.phase ?? null,
    pendingEvent: pending?.event ?? null,
    pendingCleanup: Boolean(state?.cleanupIntent),
    parallelPendingPhase: state?.cleanupIntent && state?.pendingIntent
      && !['safety:block', 'safety:report'].includes(state.pendingIntent.event) ? state.pendingIntent.phase : null,
    parallelRetryUsed: Boolean(state?.pendingIntent?.retryUsed),
    retryUsed: Boolean(pending?.retryUsed),
    isPreAckJoinPending: pending?.event === 'match:join' && snapshot?.state === 'IDLE',
    isCheckingStatus: Boolean(statusCheck),
    isCheckingHealth: health?.status === 'checking',
    loggingOut: Boolean(state?.loggingOut),
    partner,
    safeNotice: sanitizeUserNotice(notice),
    liveAnnouncement
  });
}

function statusPillMeta(descriptor) {
  if (descriptor.screen === 'matched') return { label: 'Matched', tone: 'success' };
  if (descriptor.screen === 'queued' || descriptor.screen === 'matching') return { label: 'Searching', tone: 'info' };
  if (descriptor.screen === 'disabled') return { label: 'Disabled', tone: 'muted' };
  if (descriptor.screen === 'unavailable' || descriptor.screen === 'status_timeout') return { label: 'Attention needed', tone: 'error' };
  if (descriptor.isRecovering) return { label: 'Recovering', tone: 'warning' };
  if (descriptor.isDraining) return { label: 'Draining', tone: 'warning' };
  if (descriptor.screen === 'other_owner') return { label: 'Read-only tab', tone: 'warning' };
  if (descriptor.screen === 'idle_self') return { label: 'Active tab · Ready', tone: 'success' };
  if (descriptor.screen === 'idle_none' || descriptor.screen === 'ended_idle') return { label: 'Ready', tone: 'success' };
  if (descriptor.screen === 'checking' || descriptor.screen === 'connecting') return { label: 'Connecting', tone: 'info' };
  return { label: 'Sign in required', tone: 'muted' };
}

/**
 * Pure React view builder for MatchmakingPanel so component state and button props/handlers
 * can be driven deterministically from Unit 6.1/6.2 snapshots without side effects.
 */
export function renderMatchmakingPanelView({
  matchmaking,
  now = Date.now(),
  headingId = 'matchmaking-heading',
  onOpenAuth = null
}) {
  const capabilities = matchmaking?.capabilities ?? {};
  const descriptor = derivePanelDescriptor(matchmaking, now);
  const safetyDescriptor = deriveSafetyDescriptor(matchmaking, now);
  const pill = statusPillMeta(descriptor);
  const isLoggingOut = descriptor.loggingOut;
  const isPendingSending = descriptor.pendingPhase === 'sending';
  const isPendingUncertain = descriptor.pendingPhase === 'uncertain';
  const isSafetyPending = descriptor.pendingEvent === 'safety:block' || descriptor.pendingEvent === 'safety:report';
  const noticeOwnedBySafety = Boolean(safetyDescriptor.ownsMainNotice);
  const hideStateNoticeDuringUncertainty = matchmaking?.state?.notice?.code === 'STATE' && isPendingUncertain;

  const joinDisabled = isLoggingOut || !capabilities.join;
  const cancelDisabled = isLoggingOut || !capabilities.cancel;
  const skipDisabled = isLoggingOut || !capabilities.skip;
  const leaveDisabled = isLoggingOut || !capabilities.leave;
  const statusDisabled = isLoggingOut || !capabilities.status || descriptor.isCheckingStatus;
  const retryDisabled = isLoggingOut || !(descriptor.pendingCleanup ? matchmaking?.canRetryCleanup : matchmaking?.canRetry);
  const reconnectDisabled = isLoggingOut || descriptor.originBlocked || descriptor.identityBlocked || descriptor.isCheckingHealth;

  return (
    <section className="matchmaking-card" aria-labelledby={headingId} data-screen={descriptor.screen}>
      <div className="matchmaking-header">
        <div>
          <p className="matchmaking-eyebrow">Campus Matchmaking · Phase 1</p>
          <h2 id={headingId} className="matchmaking-title">
            College Match Discovery
          </h2>
        </div>
        <span className={`matchmaking-pill matchmaking-pill-${pill.tone}`}>
          <span className="matchmaking-pill-dot" aria-hidden="true" />
          {pill.label}
        </span>
      </div>

      {/* Discrete status announcements only; live countdown numbers remain outside aria-live. */}
      <p className="matchmaking-sr-only" role="status" aria-live="polite" aria-atomic="true">
        {descriptor.liveAnnouncement}
      </p>

      {descriptor.isRecovering && descriptor.screen !== 'disabled' && (
        <div className="matchmaking-banner matchmaking-banner-warning" role="status">
          <strong>Service recovering:</strong> Matchmaking is restoring active state. Starting searches, skipping partners, and manual retries pause briefly until ready.
        </div>
      )}

      {descriptor.isDraining && descriptor.screen !== 'disabled' && (
        <div className="matchmaking-banner matchmaking-banner-warning" role="status">
          <strong>Server draining:</strong> The matchmaking service is preparing to restart. New searches and retries are paused.
        </div>
      )}

      {descriptor.screen === 'checking' && (
        <div className="matchmaking-body">
          <p className="matchmaking-lead">Checking your campus session…</p>
          <p className="matchmaking-copy">Please wait while we confirm your sign-in status before initializing live matchmaking.</p>
        </div>
      )}

      {descriptor.screen === 'anonymous' && (
        <div className="matchmaking-body">
          <p className="matchmaking-lead">Sign in with your college email to join campus matchmaking.</p>
          <p className="matchmaking-copy">
            chatZy connects users with verified college emails and 18+ self-attestation across participating college domains.
          </p>
          {typeof onOpenAuth === 'function' && (
            <div className="matchmaking-actions">
              <button
                type="button"
                className="matchmaking-btn matchmaking-btn-primary"
                onClick={onOpenAuth}
                aria-label="Open college email sign in"
              >
                Verify college email
              </button>
            </div>
          )}
        </div>
      )}

      {descriptor.screen === 'disabled' && (
        <div className="matchmaking-body">
          <p className="matchmaking-lead">Matchmaking is currently turned off on this server.</p>
          <p className="matchmaking-copy">
            Your account has a verified college email and 18+ self-attestation, and Phase 0 sign-in/session features remain available while Phase 1 matchmaking stays disabled in configuration.
          </p>
        </div>
      )}

      {descriptor.screen === 'connecting' && (
        <div className="matchmaking-body">
          <p className="matchmaking-lead">
            {descriptor.isRecovering
              ? 'Connecting while matchmaking recovers…'
              : descriptor.isDraining
                ? 'Server is restarting or draining connections…'
                : 'Connecting to live matchmaking…'}
          </p>
          <p className="matchmaking-copy">
            Confirming your verified session and loading authoritative server state.
          </p>
          <div className="matchmaking-actions">
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-secondary"
              onClick={() => matchmaking?.requestStatus?.()}
              disabled={statusDisabled}
              aria-label="Refresh matchmaking status"
            >
              {descriptor.isCheckingStatus ? 'Checking status…' : 'Refresh status'}
            </button>
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-ghost"
              onClick={() => matchmaking?.reconnect?.()}
              disabled={reconnectDisabled}
              aria-label="Reconnect to matchmaking"
            >
              Reconnect
            </button>
          </div>
        </div>
      )}

      {descriptor.screen === 'status_timeout' && (
        <div className="matchmaking-body">
          <p className="matchmaking-lead">Could not synchronize your matchmaking state.</p>
          <p className="matchmaking-copy">
            The status check timed out before the server responded. Local state has not been guessed—refresh status or reconnect cleanly.
          </p>
          <div className="matchmaking-actions">
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-primary"
              onClick={() => matchmaking?.requestStatus?.()}
              disabled={statusDisabled}
              aria-label="Retry status synchronization"
            >
              {descriptor.isCheckingStatus ? 'Checking status…' : 'Refresh status'}
            </button>
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-secondary"
              onClick={() => matchmaking?.reconnect?.()}
              disabled={reconnectDisabled}
              aria-label="Reconnect matchmaking socket"
            >
              Reconnect
            </button>
          </div>
        </div>
      )}

      {descriptor.screen === 'unavailable' && (
        <div className="matchmaking-body">
          <p className="matchmaking-lead">
            {descriptor.originBlocked
              ? 'Connection blocked for this browser origin.'
              : descriptor.identityBlocked
                ? 'Session revalidation required.'
                : 'Matchmaking service is temporarily unreachable.'}
          </p>
          <p className="matchmaking-copy">
            {descriptor.originBlocked
              ? 'This web origin is not permitted to open real-time matchmaking on the server.'
              : descriptor.identityBlocked
                ? 'Your browser session changed from the signed-in profile. Please sign out and verify again if the mismatch persists.'
                : 'No active match or search data is retained locally while disconnected. Your college sign-in remains intact.'}
          </p>
          {!descriptor.originBlocked && !descriptor.identityBlocked && (
            <div className="matchmaking-actions">
              <button
                type="button"
                className="matchmaking-btn matchmaking-btn-primary"
                onClick={() => matchmaking?.reconnect?.()}
                disabled={reconnectDisabled}
                aria-label="Retry connection to matchmaking"
              >
                {descriptor.isCheckingHealth ? 'Checking server…' : 'Try reconnecting'}
              </button>
            </div>
          )}
        </div>
      )}

      {descriptor.screen === 'other_owner' && (
        <div className="matchmaking-body">
          <p className="matchmaking-lead">Matchmaking is active in another tab.</p>
          <p className="matchmaking-copy">
            Only one tab per account can search or hold a live match at once. This secondary tab stays read-only so you never split queue or match ownership.
          </p>
          <div className="matchmaking-actions">
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-secondary"
              onClick={() => matchmaking?.requestStatus?.()}
              disabled={statusDisabled}
              aria-label="Refresh matchmaking status in this tab"
            >
              {descriptor.isCheckingStatus ? 'Checking status…' : 'Refresh status'}
            </button>
          </div>
        </div>
      )}

      {(descriptor.screen === 'idle_none' || descriptor.screen === 'idle_self' || descriptor.screen === 'ended_idle') && (
        <div className="matchmaking-body">
          <p className="matchmaking-lead">
            {descriptor.screen === 'ended_idle'
              ? 'Your previous match has ended.'
              : descriptor.screen === 'idle_self'
                ? 'Ready to search — this tab holds active ownership.'
                : 'Ready to match across participating college domains.'}
          </p>
          <p className="matchmaking-copy">
            {descriptor.screen === 'ended_idle'
              ? 'Start a new search whenever you are ready. Post-match block and report options remain available within the server 24-hour window.'
              : descriptor.screen === 'idle_self'
                ? 'You can start searching right away or release idle ownership so another tab can take control.'
                : 'Start searching to be paired one-to-one with an online account that has a verified college email and 18+ self-attestation across participating college domains.'}
          </p>

          <div className="matchmaking-actions">
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-primary"
              onClick={() => matchmaking?.join?.()}
              disabled={joinDisabled}
              aria-label="Start searching for a peer match"
            >
              {isPendingSending && descriptor.pendingEvent === 'match:join'
                ? 'Starting search…'
                : 'Start searching'}
            </button>

            {descriptor.isPreAckJoinPending && capabilities.leave && (
              <button
                type="button"
                className="matchmaking-btn matchmaking-btn-secondary"
                onClick={() => matchmaking?.leave?.()}
                disabled={leaveDisabled}
                aria-label="Cancel pending search request"
              >
                Cancel pending search
              </button>
            )}

            {descriptor.screen === 'idle_self' && !descriptor.isPreAckJoinPending && (
              <button
                type="button"
                className="matchmaking-btn matchmaking-btn-secondary"
                onClick={() => matchmaking?.leave?.()}
                disabled={leaveDisabled}
                aria-label="Release idle session ownership"
              >
                Release ownership
              </button>
            )}

            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-ghost"
              onClick={() => matchmaking?.requestStatus?.()}
              disabled={statusDisabled}
              aria-label="Refresh current status"
            >
              {descriptor.isCheckingStatus ? 'Checking status…' : 'Refresh status'}
            </button>
          </div>
        </div>
      )}

      {(descriptor.screen === 'queued' || descriptor.screen === 'matching') && (
        <div className="matchmaking-body">
          <div className="matchmaking-search-box">
            <div>
              <p className="matchmaking-lead">
                {descriptor.screen === 'matching'
                  ? 'Pairing you with a match…'
                  : 'Searching across college domains…'}
              </p>
              <p className="matchmaking-copy">
                {descriptor.screen === 'matching'
                  ? 'Finalizing a one-to-one match with the server.'
                  : 'Your place in the cross-college queue is active. Server confirmation controls transition to a match.'}
              </p>
            </div>
            <div className="matchmaking-timer" aria-live="off">
              <span className="matchmaking-timer-label">Time left</span>
              <strong className="matchmaking-timer-value">{formatCountdown(descriptor.searchRemainingMs)}</strong>
            </div>
          </div>

          <div className="matchmaking-actions">
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-secondary"
              onClick={() => matchmaking?.cancel?.()}
              disabled={cancelDisabled}
              aria-label="Cancel active matchmaking search"
            >
              {isPendingSending && descriptor.pendingEvent === 'match:cancel' ? 'Cancelling…' : 'Cancel search'}
            </button>
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-ghost"
              onClick={() => matchmaking?.leave?.()}
              disabled={leaveDisabled}
              aria-label="Leave matchmaking queue session"
            >
              Leave session
            </button>
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-ghost"
              onClick={() => matchmaking?.requestStatus?.()}
              disabled={statusDisabled}
              aria-label="Refresh search status"
            >
              {descriptor.isCheckingStatus ? 'Checking status…' : 'Refresh status'}
            </button>
          </div>
        </div>
      )}

      {descriptor.screen === 'matched' && descriptor.partner && (
        <div className="matchmaking-body">
          <div className="matchmaking-partner-card">
            <div className="matchmaking-partner-avatar" aria-hidden="true">VP</div>
            <div className="matchmaking-partner-meta">
              <strong className="matchmaking-partner-label">{descriptor.partner.label}</strong>
              <ul className="matchmaking-partner-badges" aria-label="Partner verification details">
                {descriptor.partner.collegeEmailVerified && (
                  <li className="matchmaking-verified-chip">Verified college email</li>
                )}
                {descriptor.partner.adultAttested && (
                  <li className="matchmaking-verified-chip">18+ attested (self-attested)</li>
                )}
              </ul>
            </div>
          </div>

          <div className="matchmaking-phase-note">
            Live text messaging opens in Phase 2. Phase 1 establishes one-to-one matching using college-email verification and 18+ self-attestation only; neither age nor current student enrollment is independently verified.
          </div>

          <div className="matchmaking-actions">
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-primary"
              onClick={() => matchmaking?.skip?.()}
              disabled={skipDisabled}
              aria-label="Skip current partner and start a new search"
            >
              {isPendingSending && descriptor.pendingEvent === 'match:skip'
                ? 'Skipping…'
                : descriptor.cooldownType === 'skip'
                  ? `Wait ${formatCountdown(descriptor.cooldownRemainingMs)}`
                  : 'Skip partner'}
            </button>
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-secondary"
              onClick={() => matchmaking?.leave?.()}
              disabled={leaveDisabled}
              aria-label="Leave current match"
            >
              {isPendingSending && descriptor.pendingEvent === 'match:leave' ? 'Leaving…' : 'Leave match'}
            </button>
            <button
              type="button"
              className="matchmaking-btn matchmaking-btn-ghost"
              onClick={() => matchmaking?.requestStatus?.()}
              disabled={statusDisabled}
              aria-label="Refresh match status"
            >
              {descriptor.isCheckingStatus ? 'Checking status…' : 'Refresh status'}
            </button>
          </div>
        </div>
      )}

      <SafetyActions matchmaking={matchmaking} now={now} />

      {descriptor.cooldownRemainingMs > 0 && (
        <div className="matchmaking-banner matchmaking-banner-info" aria-live="off">
          {descriptor.cooldownType === 'skip'
            ? `Skip cooldown active — ${formatCountdown(descriptor.cooldownRemainingMs)} remaining.`
            : descriptor.cooldownType === 'rate_limit'
              ? `Search rate limit active — try again in ${formatCountdown(descriptor.cooldownRemainingMs)}.`
              : `Server temporarily busy — retry available in ${formatCountdown(descriptor.cooldownRemainingMs)}.`}
        </div>
      )}

      {isPendingSending && !isSafetyPending && (
        <div className="matchmaking-banner matchmaking-banner-info" role="status">
          Waiting for server confirmation before applying your request…
        </div>
      )}

      {descriptor.parallelPendingPhase !== null && (
        <div className="matchmaking-banner matchmaking-banner-info" role="status">
          {descriptor.parallelPendingPhase === 'uncertain'
            ? 'Your earlier action is still unconfirmed. Leaving or cancelling does not establish its original result.'
            : 'Your earlier action is still awaiting confirmation while leaving or cancelling is processed separately.'}
          {descriptor.parallelPendingPhase === 'uncertain' && (
            <div className="matchmaking-actions">
              <button
                type="button"
                className="matchmaking-btn matchmaking-btn-secondary matchmaking-btn-compact"
                onClick={() => matchmaking?.retry?.()}
                disabled={!matchmaking?.canRetry}
                aria-label="Retry earlier unconfirmed request using same request identifier"
              >
                {descriptor.parallelRetryUsed ? 'Earlier retry used' : 'Retry earlier request'}
              </button>
            </div>
          )}
        </div>
      )}

      {isPendingUncertain && !isSafetyPending && (
        <div className="matchmaking-banner matchmaking-banner-warning" role="status">
          <div className="matchmaking-uncertain-row">
            <div>
              <strong>Action not yet confirmed:</strong> The server acknowledgement timed out. Check your status or use your single safe retry when service is ready.
            </div>
            <div className="matchmaking-uncertain-actions">
              <button
                type="button"
                className="matchmaking-btn matchmaking-btn-primary matchmaking-btn-compact"
                onClick={() => descriptor.pendingCleanup ? matchmaking?.retryCleanup?.() : matchmaking?.retry?.()}
                disabled={retryDisabled}
                aria-label="Retry unconfirmed request using same request identifier"
              >
                {descriptor.retryUsed ? 'Retry already used' : 'Retry request'}
              </button>
              <button
                type="button"
                className="matchmaking-btn matchmaking-btn-ghost matchmaking-btn-compact"
                onClick={() => matchmaking?.requestStatus?.()}
                disabled={statusDisabled}
                aria-label="Check server status for unconfirmed request"
              >
                Check status
              </button>
            </div>
          </div>
        </div>
      )}

      {descriptor.safeNotice && !noticeOwnedBySafety && !hideStateNoticeDuringUncertainty && (
        <p
          role={descriptor.safeNotice.tone === 'error' ? 'alert' : 'status'}
          className={`matchmaking-notice matchmaking-notice-${descriptor.safeNotice.tone}`}
        >
          {descriptor.safeNotice.text}
        </p>
      )}
    </section>
  );
}

/**
 * Authenticated college-verified matchmaking dashboard rendered directly from Unit 6.1/6.2 state.
 * Preserves server authority, bounded timers, accessibility live updates, and Phase 1 boundaries.
 */
export default function MatchmakingPanel({
  matchmaking,
  now: nowProp = null,
  onOpenAuth = null
}) {
  const headingId = useId();
  const [displayNow, setDisplayNow] = useState(() => Date.now());
  const effectiveNow = Number.isFinite(nowProp) ? nowProp : displayNow;

  const snapshot = matchmaking?.state?.snapshot ?? null;
  const recentSafety = matchmaking?.recentSafety ?? null;
  const cooldowns = matchmaking?.state?.cooldowns ?? null;

  const hasSearchDeadline = Boolean(
    snapshot
    && snapshot.ownership === 'self'
    && ['QUEUED', 'MATCHING'].includes(snapshot.state)
    && Number.isFinite(snapshot?.search?.deadlineAt)
  );
  const hasActiveCooldown = Boolean(
    cooldowns
    && [cooldowns.skipUntil, cooldowns.rateLimitedUntil, cooldowns.busyUntil]
      .some(until => Number.isFinite(until) && until > effectiveNow)
  );
  const hasSafetyDeadline = Boolean(
    recentSafety?.status === 'ended'
    && Number.isFinite(recentSafety.reportWindowEndsAt)
    && recentSafety.reportWindowEndsAt > effectiveNow
  );
  const needsDisplayTick = !Number.isFinite(nowProp) && (hasSearchDeadline || hasActiveCooldown || hasSafetyDeadline);

  useEffect(() => {
    if (!needsDisplayTick) return undefined;
    const initialNow = Date.now();
    setDisplayNow(initialNow);
    const intervalId = setInterval(() => {
      const nextNow = Date.now();
      setDisplayNow(nextNow);
      if (
        recentSafety?.status === 'ended'
        && Number.isFinite(recentSafety.reportWindowEndsAt)
        && nextNow >= recentSafety.reportWindowEndsAt
      ) {
        matchmaking?.recheckDeadlines?.();
      }
    }, 500);
    return () => clearInterval(intervalId);
  }, [
    needsDisplayTick,
    snapshot?.search?.deadlineAt,
    recentSafety?.status,
    recentSafety?.reportWindowEndsAt,
    cooldowns?.skipUntil,
    cooldowns?.rateLimitedUntil,
    cooldowns?.busyUntil,
    matchmaking
  ]);

  return renderMatchmakingPanelView({
    matchmaking,
    now: effectiveNow,
    headingId,
    onOpenAuth
  });
}
