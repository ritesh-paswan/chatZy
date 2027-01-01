/**
 * Standardized modal foundation supporting Escape close, backdrop dismissal,
 * Tab/Shift+Tab focus containment, SSR safety, and explicit close controls.
 */
export default function Modal({
  open,
  onClose,
  ariaLabel,
  ariaLabelledBy,
  closeAriaLabel = 'Close dialog',
  closeText = null,
  overlayClassName = 'auth-overlay',
  dialogClassName = 'auth-dialog',
  closeButtonClassName = 'close-dialog',
  dialogRef = null,
  closeButtonRef = null,
  showCloseButton = true,
  trapFocus = true,
  children
}) {
  if (!open) return null;

  function handleKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation?.();
      onClose?.();
      return;
    }
    if (!trapFocus || event.key !== 'Tab') return;
    const container = dialogRef?.current
      ?? event.currentTarget?.querySelector?.('.ui-modal-dialog')
      ?? event.currentTarget;
    if (!container || typeof container.querySelectorAll !== 'function') return;

    const focusables = [
      ...container.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
    ].filter(el => (
      el
      && !el.disabled
      && el.getAttribute?.('type') !== 'hidden'
      && !el.classList?.contains?.('overlay-backdrop')
      && !el.closest?.('[aria-hidden="true"]')
    ));

    const doc = container.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    if (!doc) return;

    if (focusables.length === 0) {
      event.preventDefault();
      container.focus?.();
      return;
    }

    if (focusables.length === 1) {
      event.preventDefault();
      focusables[0].focus?.();
      return;
    }

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const activeIndex = focusables.indexOf(doc.activeElement);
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
  }

  return (
    <div
      className={['ui-modal-overlay', overlayClassName].filter(Boolean).join(' ')}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      onKeyDown={handleKeyDown}
    >
      <button
        type="button"
        className="overlay-backdrop"
        aria-hidden="true"
        tabIndex={-1}
        onClick={() => onClose?.()}
      />
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={['ui-modal-dialog', dialogClassName].filter(Boolean).join(' ')}
      >
        {showCloseButton && (
          <button
            ref={closeButtonRef}
            type="button"
            className={closeButtonClassName}
            aria-label={closeAriaLabel}
            onClick={() => onClose?.()}
          >
            {closeText || '×'}
          </button>
        )}
        {children}
      </div>
    </div>
  );
}
