import { forwardRef } from 'react';
import { Spinner } from './LoadingState.jsx';

const VARIANT_CLASSES = Object.freeze({
  primary: 'ui-btn--primary',
  secondary: 'ui-btn--secondary',
  ghost: 'ui-btn--ghost',
  danger: 'ui-btn--danger'
});

const SIZE_CLASSES = Object.freeze({
  compact: 'ui-btn--compact',
  md: 'ui-btn--md',
  lg: 'ui-btn--lg'
});

/** Compute standardized `.ui-btn` class names cleanly for Button and pure view builders. */
export function getButtonClasses({
  variant = 'secondary',
  size = 'md',
  block = false,
  className = ''
} = {}) {
  return [
    'ui-btn',
    VARIANT_CLASSES[variant] || VARIANT_CLASSES.secondary,
    SIZE_CLASSES[size] || SIZE_CLASSES.md,
    block ? 'ui-btn--block' : '',
    className
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Standardized accessible button primitive preserving caller-supplied legacy class selectors.
 */
const Button = forwardRef(function Button(
  {
    type = 'button',
    variant = 'secondary',
    size = 'md',
    block = false,
    loading = false,
    loadingLabel = null,
    disabled = false,
    className = '',
    children,
    ...rest
  },
  ref
) {
  const classes = getButtonClasses({ variant, size, block, className });

  return (
    <button
      ref={ref}
      type={type}
      className={classes}
      disabled={disabled || loading}
      aria-busy={loading ? 'true' : undefined}
      {...rest}
    >
      {loading && <Spinner size="sm" />}
      {loading && loadingLabel ? loadingLabel : children}
    </button>
  );
});

export default Button;
