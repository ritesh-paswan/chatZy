/**
 * Standardized empty state container preserving `.profile-empty-card` contracts.
 */
export default function EmptyState({
  title,
  description = null,
  action = null,
  role = 'status',
  className = '',
  ...rest
}) {
  return (
    <div className={['profile-empty-card', 'ui-empty-state', className].filter(Boolean).join(' ')} role={role} {...rest}>
      <strong>{title}</strong>
      {description && <p>{description}</p>}
      {action && <div className="ui-empty-state-action">{action}</div>}
    </div>
  );
}
