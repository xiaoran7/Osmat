/**
 * Shared accessible scrollable code/diff/output region primitive (`ScrollableCodeRegion.tsx`).
 * Ensures bounded overflow code, diff, command, and output viewers are keyboard-focusable
 * (`tabIndex={0}`), announced as named landmark regions (`role="region"` + `aria-label`),
 * and display an unclipped inset `:focus-visible` ring.
 * Author: Tanner
 */
import type { HTMLAttributes, ReactNode } from 'react';

type ScrollableCodeTag = 'pre' | 'div';

type ScrollableCodeRegionOwnProps<T extends ScrollableCodeTag> = {
  as?: T;
  'aria-label': string;
  className?: string;
  children?: ReactNode;
};

export type ScrollableCodeRegionProps<T extends ScrollableCodeTag = 'pre'> =
  ScrollableCodeRegionOwnProps<T> &
  Omit<
    HTMLAttributes<T extends 'div' ? HTMLDivElement : HTMLPreElement>,
    'aria-label' | 'role' | 'tabIndex' | 'className' | 'children'
  >;

export function ScrollableCodeRegion<T extends ScrollableCodeTag = 'pre'>({
  as,
  'aria-label': ariaLabel,
  className,
  children,
  ...rest
}: ScrollableCodeRegionProps<T>) {
  const Tag = (as ?? 'pre') as 'pre' | 'div';
  const mergedClassName = className
    ? `scrollable-code-region ${className}`
    : 'scrollable-code-region';
  return (
    <Tag
      {...(rest as HTMLAttributes<HTMLElement>)}
      className={mergedClassName}
      role="region"
      tabIndex={0}
      aria-label={ariaLabel}
    >
      {children}
    </Tag>
  );
}
