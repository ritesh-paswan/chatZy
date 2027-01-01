const TONE_CLASSES = Object.freeze({
  neutral: 'ui-badge--neutral',
  accent: 'ui-badge--accent',
  info: 'ui-badge--info',
  success: 'ui-badge--success',
  warning: 'ui-badge--warning',
  danger: 'ui-badge--danger'
});

/**
 * Standardized status badge and pill indicator primitive.
 */
export default function Badge({
  tone = 'neutral',
  dot = false,
  pill = true,
  className = '',
  children,
  ...rest
}) {
  const classes = [
    'ui-badge',
    TONE_CLASSES[tone] || TONE_CLASSES.neutral,
    pill ? 'ui-badge--pill' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes} {...rest}>
      {dot && <span className="ui-badge-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}
