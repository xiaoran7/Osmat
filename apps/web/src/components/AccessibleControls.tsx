/**
 * Shared accessible form and icon-only button primitives (`AccessibleControls.tsx`).
 * Enforces WCAG 2.2 SC 4.1.2 (Name, Role, Value), SC 3.3.2 (Labels or Instructions),
 * and SC 1.3.1 (Info and Relationships) by construction.
 * Author: Tanner
 */
import {
  useId,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type Ref,
} from 'react';

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** Required accessible name mapped to `aria-label` (WCAG 2.2 Technique ARIA14). */
  label: string;
  /** Optional native tooltip text. */
  title?: string;
  ref?: Ref<HTMLButtonElement>;
}

/**
 * Native `<button type="button">` wrapper for icon-only controls.
 * Because shared icons in `Icons.tsx` render with `aria-hidden="true"`,
 * `label` is required at compile time to guarantee an accessible name.
 */
export function IconButton({
  label,
  title,
  type = 'button',
  children,
  ref,
  ...rest
}: IconButtonProps) {
  return (
    <button ref={ref} type={type} aria-label={label} title={title} {...rest}>
      {children}
    </button>
  );
}

export interface HiddenFileInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'hidden'> {
  ref?: Ref<HTMLInputElement>;
}

/**
 * Programmatic file input hidden with the native `hidden` attribute so it is
 * excluded from the tab order and accessibility tree while remaining triggerable
 * via `ref.current?.click()`.
 */
export function HiddenFileInput({ ref, ...rest }: HiddenFileInputProps) {
  return <input ref={ref} type="file" hidden {...rest} />;
}

export interface FormFieldProps {
  /** Optional explicit ID; defaults to a unique React `useId()`. */
  id?: string;
  /** Visible or visually-hidden label text bound via `<label htmlFor>` (WCAG 2.2 Technique H44). */
  label: ReactNode;
  /** Render the `<label>` with `.visually-hidden` to preserve compact layouts. */
  hiddenLabel?: boolean;
  /** Optional class name applied to a visible `<label>`. */
  labelClassName?: string;
  /** Optional wrapper `<div className={className}>`; omitted renders a Fragment to preserve flex/grid layouts. */
  className?: string;
  /** Render prop receiving the generated `id` to bind to the child `<input>` or `<textarea>`. */
  children: (id: string) => ReactNode;
}

/**
 * Generates a stable unique ID via `useId()` and associates a semantic `<label htmlFor>`
 * with its child form control.
 */
export function FormField({
  id,
  label,
  hiddenLabel = false,
  labelClassName,
  className,
  children,
}: FormFieldProps) {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  const resolvedLabelClass = hiddenLabel
    ? labelClassName ? `visually-hidden ${labelClassName}` : 'visually-hidden'
    : labelClassName;

  const content = (
    <>
      <label htmlFor={fieldId} className={resolvedLabelClass}>
        {label}
      </label>
      {children(fieldId)}
    </>
  );

  return className ? <div className={className}>{content}</div> : content;
}
