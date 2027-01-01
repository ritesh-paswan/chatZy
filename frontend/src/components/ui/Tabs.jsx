/**
 * Reusable accessible Tab / Segmented control group (hook-free for SSR and pure tree builders).
 * Supports ARIA `tablist` (arrow-key roving + aria-selected) and toggle `group` (aria-pressed),
 * plus optional dual desktop/mobile responsive labels without duplicating buttons.
 */
export default function TabGroup({
  items = [],
  value,
  onChange,
  mode = 'group',
  ariaLabel,
  disabled = false,
  className = '',
  buttonClassName = 'ui-tab',
  activeButtonClassName = 'is-active'
}) {
  const isTablist = mode === 'tablist';
  const isNav = mode === 'nav';

  function handleKeyDown(event, idx) {
    if (!isTablist || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const enabledIndexes = items
      .map((item, index) => (!disabled && !item.disabled ? index : -1))
      .filter(index => index >= 0);
    if (!enabledIndexes.length) return;

    const currentPos = enabledIndexes.indexOf(idx);
    let nextIndex = enabledIndexes[0];
    if (event.key === 'ArrowRight') {
      nextIndex = currentPos >= 0
        ? enabledIndexes[(currentPos + 1) % enabledIndexes.length]
        : enabledIndexes[0];
    } else if (event.key === 'ArrowLeft') {
      nextIndex = currentPos >= 0
        ? enabledIndexes[(currentPos - 1 + enabledIndexes.length) % enabledIndexes.length]
        : enabledIndexes[enabledIndexes.length - 1];
    } else if (event.key === 'Home') {
      nextIndex = enabledIndexes[0];
    } else if (event.key === 'End') {
      nextIndex = enabledIndexes[enabledIndexes.length - 1];
    }

    const nextItem = items[nextIndex];
    const buttons = event.currentTarget?.parentElement?.querySelectorAll?.('button');
    buttons?.[nextIndex]?.focus?.();
    if (nextItem) onChange?.(nextItem.key);
  }

  return (
    <div
      className={['ui-tabs', className].filter(Boolean).join(' ')}
      role={isTablist ? 'tablist' : isNav ? undefined : 'group'}
      aria-label={isNav ? undefined : ariaLabel}
    >
      {items.map((item, idx) => {
        const isActive = item.key === value;
        const btnClasses = [
          buttonClassName,
          isActive ? activeButtonClassName : '',
          item.className || ''
        ]
          .filter(Boolean)
          .join(' ');

        const labelNode = item.desktopLabel && item.mobileLabel ? (
          <span>
            <span className="workspace-nav-label-desktop">{item.desktopLabel}</span>
            <span className="workspace-nav-label-mobile">{item.mobileLabel}</span>
          </span>
        ) : (
          <span>{item.label}</span>
        );

        return (
          <button
            key={item.key}
            id={item.id || undefined}
            type="button"
            role={isTablist ? 'tab' : undefined}
            tabIndex={isTablist ? (isActive ? 0 : -1) : undefined}
            aria-selected={isTablist ? isActive : undefined}
            aria-pressed={!isTablist && !isNav && item.pressedRole !== false ? isActive : undefined}
            aria-current={item.currentPage ? (isActive ? 'page' : undefined) : undefined}
            aria-controls={item.ariaControls}
            disabled={disabled || item.disabled}
            className={btnClasses}
            onClick={() => onChange?.(item.key)}
            onKeyDown={event => handleKeyDown(event, idx)}
          >
            {labelNode}
            {item.badge}
          </button>
        );
      })}
    </div>
  );
}
