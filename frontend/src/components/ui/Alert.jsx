/**
 * Standardized accessible inline Alert primitive mapping seamlessly onto existing notice/banner classes.
 * Preserves exact `matchmaking-notice matchmaking-notice-{tone}` class compatibility when legacy selectors apply.
 */
export default function Alert({
  variant = 'notice',
  tone = 'info',
  role: explicitRole = undefined,
  ariaLive = undefined,
  title = null,
  actions = null,
  as: Component = 'div',
  className = '',
  children,
  ...rest
}) {
  const effectiveRole = explicitRole !== undefined
    ? (explicitRole || undefined)
    : (tone === 'error' ? 'alert' : 'status');
  const effectiveLive = ariaLive !== undefined
    ? (ariaLive || undefined)
    : (effectiveRole === 'alert' ? 'assertive' : effectiveRole === 'status' ? 'polite' : undefined);
  const baseClass = variant === 'banner'
    ? `matchmaking-banner matchmaking-banner-${tone}`
    : `matchmaking-notice matchmaking-notice-${tone}`;
  const classes = [baseClass, className].filter(Boolean).join(' ');

  return (
    <Component className={classes} role={effectiveRole} aria-live={effectiveLive} {...rest}>
      {title && <strong>{title}</strong>}
      {children}
      {actions}
    </Component>
  );
}
