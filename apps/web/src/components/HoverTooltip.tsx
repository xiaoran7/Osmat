/**
 * Osmat — Shared WCAG 2.2 SC 1.4.13 Hover Tooltip Primitive (`HoverTooltip.tsx`).
 * Dismissible (capture-phase Escape without moving pointer/focus), Hoverable (real DOM
 * `role="tooltip"` + close grace timer), and Persistent (no auto-hide while hovered/focused).
 * Author: Tanner
 */
import {
  useCallback,
  useEffect,
  useRef,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useHoverIntent } from '../utils/interactionPhysics';
import { registerOverlayBackHandler } from '../utils/overlayBackStack';

export interface UseHoverTooltipOptions {
  disabled?: boolean;
  openDelayMs?: number;
  closeDelayMs?: number;
}

export interface HoverTooltipTriggerProps {
  onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => void;
  onFocus: (event: ReactFocusEvent<HTMLElement>) => void;
  onBlur: () => void;
}

export interface HoverTooltipSurfaceProps {
  role: 'tooltip';
  onPointerEnter: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerLeave: (event: ReactPointerEvent<HTMLElement>) => void;
}

function isFocusVisible(element: HTMLElement): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return true;
  }
}

export function useHoverTooltip(options?: UseHoverTooltipOptions) {
  const disabled = options?.disabled ?? false;
  const openDelayMs = options?.openDelayMs ?? 0;
  const closeDelayMs = options?.closeDelayMs ?? 200;
  const { open, scheduleOpen, scheduleClose, openImmediately, closeImmediately, toggleImmediately } = useHoverIntent({
    openDelayMs,
    closeDelayMs,
  });
  const suppressedRef = useRef(false);
  const triggerHoveredRef = useRef(false);
  const triggerFocusedRef = useRef(false);
  const isOpen = open && !disabled;

  useEffect(() => {
    if (disabled) {
      suppressedRef.current = false;
      closeImmediately();
    }
  }, [disabled, closeImmediately]);

  const dismiss = useCallback(() => {
    if (triggerHoveredRef.current || triggerFocusedRef.current) {
      suppressedRef.current = true;
    }
    closeImmediately();
  }, [closeImmediately]);

  const toggle = useCallback(() => {
    if (disabled) return;
    suppressedRef.current = false;
    toggleImmediately();
  }, [disabled, toggleImmediately]);

  useEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;
    const unregisterBack = registerOverlayBackHandler(dismiss);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      unregisterBack();
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isOpen, dismiss]);

  const triggerProps: HoverTooltipTriggerProps = {
    onPointerEnter: (event) => {
      if (event.pointerType === 'touch') return;
      triggerHoveredRef.current = true;
      if (disabled || suppressedRef.current) return;
      if (openDelayMs <= 0) openImmediately();
      else scheduleOpen();
    },
    onPointerLeave: (event) => {
      if (event.pointerType === 'touch') return;
      triggerHoveredRef.current = false;
      if (!triggerFocusedRef.current) {
        suppressedRef.current = false;
        scheduleClose();
      }
    },
    onFocus: (event) => {
      if (!isFocusVisible(event.currentTarget)) return;
      triggerFocusedRef.current = true;
      if (disabled || suppressedRef.current) return;
      openImmediately();
    },
    onBlur: () => {
      triggerFocusedRef.current = false;
      if (!triggerHoveredRef.current) {
        suppressedRef.current = false;
        closeImmediately();
      }
    },
  };

  const tooltipProps: HoverTooltipSurfaceProps = {
    role: 'tooltip',
    onPointerEnter: (event) => {
      if (event.pointerType === 'touch' || disabled) return;
      openImmediately();
    },
    onPointerLeave: (event) => {
      if (event.pointerType === 'touch') return;
      if (!triggerFocusedRef.current) scheduleClose();
    },
  };

  return {
    open: isOpen,
    triggerProps,
    tooltipProps,
    closeImmediately,
    dismiss,
    toggle,
  };
}

export function HoverTooltip({
  open,
  tooltipProps,
  className,
  children,
}: {
  open: boolean;
  tooltipProps: HoverTooltipSurfaceProps;
  className: string;
  children: ReactNode;
}) {
  if (!open) return null;
  return (
    <div {...tooltipProps} className={className}>
      {children}
    </div>
  );
}
