const VARIANT_CLASSES = Object.freeze({
  surface: 'ui-card--surface',
  elevated: 'ui-card--elevated',
  subtle: 'ui-card--subtle',
  callout: 'ui-card--callout'
});

const PADDING_CLASSES = Object.freeze({
  none: 'ui-card--pad-none',
  sm: 'ui-card--pad-sm',
  md: 'ui-card--pad-md',
  lg: 'ui-card--pad-lg'
});

/**
 * Standardized luminance-stepped card/panel primitive preserving arbitrary element semantics and CSS hooks.
 */
export default function Card({
  as: Component = 'section',
  variant = 'surface',
  padding = 'md',
  className = '',
  children,
  ...rest
}) {
  const classes = [
    'ui-card',
    VARIANT_CLASSES[variant] || VARIANT_CLASSES.surface,
    PADDING_CLASSES[padding] || PADDING_CLASSES.md,
    className
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Component className={classes} {...rest}>
      {children}
    </Component>
  );
}
