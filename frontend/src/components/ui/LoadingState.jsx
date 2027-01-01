/**
 * Pure CSS border spinner respecting `prefers-reduced-motion: reduce`.
 */
export function Spinner({ size = 'sm', className = '' }) {
  return (
    <span
      className={['ui-spinner', `ui-spinner--${size}`, className].filter(Boolean).join(' ')}
      aria-hidden="true"
    />
  );
}

/**
 * Standardized accessible loading indicator for async panels and queues.
 */
export default function LoadingState({
  message = 'Loading…',
  detail = null,
  role = 'status',
  ariaLive = 'polite',
  className = ''
}) {
  return (
    <div className={['ui-loading-state', className].filter(Boolean).join(' ')} role={role} aria-live={ariaLive}>
      <Spinner size="md" />
      <div className="ui-loading-copy">
        <strong>{message}</strong>
        {detail && <p>{detail}</p>}
      </div>
    </div>
  );
}
