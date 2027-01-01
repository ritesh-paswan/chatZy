import { forwardRef } from 'react';

function joinDescribedBy(...ids) {
  const cleaned = ids.filter(Boolean);
  return cleaned.length ? cleaned.join(' ') : undefined;
}

/**
 * Labeled form field container connecting label, optional hint, validation error, and counter cleanly.
 */
export function Field({
  id,
  label,
  hint = null,
  hintId = null,
  error = null,
  errorId = null,
  meta = null,
  className = '',
  children
}) {
  return (
    <div className={['ui-field', className].filter(Boolean).join(' ')}>
      {label && <label htmlFor={id} className="ui-label">{label}</label>}
      {children}
      {hint && (
        <p id={hintId || (id ? `${id}-hint` : undefined)} className="field-hint ui-field-hint">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId || (id ? `${id}-error` : undefined)} className="ui-field-error" role="alert">
          {error}
        </p>
      )}
      {meta && <span className="profile-field-meta ui-field-meta">{meta}</span>}
    </div>
  );
}

/** Standardized single-line text input primitive. */
export const TextInput = forwardRef(function TextInput(
  {
    id,
    type = 'text',
    invalid = false,
    describedBy = null,
    className = '',
    ...rest
  },
  ref
) {
  return (
    <input
      ref={ref}
      id={id}
      type={type}
      aria-invalid={invalid ? 'true' : undefined}
      aria-describedby={joinDescribedBy(describedBy)}
      className={['ui-input', className].filter(Boolean).join(' ')}
      {...rest}
    />
  );
});

/** Standardized six-digit verification OTP numeric input with tabular monospace rhythm. */
export const OtpInput = forwardRef(function OtpInput(
  {
    id,
    className = '',
    ...rest
  },
  ref
) {
  return (
    <input
      ref={ref}
      id={id}
      type="text"
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9]{6}"
      maxLength={6}
      className={['ui-input', 'otp-input', className].filter(Boolean).join(' ')}
      {...rest}
    />
  );
});

/** Standardized multiline textarea input primitive. */
export const TextArea = forwardRef(function TextArea(
  {
    id,
    invalid = false,
    describedBy = null,
    className = '',
    ...rest
  },
  ref
) {
  return (
    <textarea
      ref={ref}
      id={id}
      aria-invalid={invalid ? 'true' : undefined}
      aria-describedby={joinDescribedBy(describedBy)}
      className={['ui-input', 'ui-textarea', className].filter(Boolean).join(' ')}
      {...rest}
    />
  );
});

/** Standardized select dropdown primitive. */
export const SelectField = forwardRef(function SelectField(
  {
    id,
    invalid = false,
    describedBy = null,
    className = '',
    children,
    ...rest
  },
  ref
) {
  return (
    <select
      ref={ref}
      id={id}
      aria-invalid={invalid ? 'true' : undefined}
      aria-describedby={joinDescribedBy(describedBy)}
      className={['ui-input', 'ui-select', className].filter(Boolean).join(' ')}
      {...rest}
    >
      {children}
    </select>
  );
});
