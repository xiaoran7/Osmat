/**
 * Osmat v2.5.0 — Interactive BottomSheet Pointer-Capture Physics & Focus Management (`useBottomSheetPhysics.ts`).
 * - `setPointerCapture` + `pointercancel` / `lostpointercapture` safe recovery
 * - Touch slop + vertical gesture disambiguation
 * - Hyperbolic rubber-band resistance on upward over-pull
 * - Velocity-preserving interruptible `SpringAnimator` snap-back / fling-to-close
 * - Automatic trigger focus capture on open and focus restoration on close
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import {
  GestureDisambiguator,
  SpringAnimator,
  VelocityTracker,
  applyRubberBand,
  triggerTactileFeedback,
} from './interactionPhysics';

const INTERACTIVE_DRAG_EXEMPT_SELECTOR =
  'button, a, input, select, textarea, label, summary, [role="button"], [data-no-sheet-drag]';

export function isInteractiveDragExemptTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as { closest?: unknown }).closest !== 'function') return false;
  return Boolean((target as Element).closest(INTERACTIVE_DRAG_EXEMPT_SELECTOR));
}

let pendingSheetTriggerEl: HTMLElement | null = null;

function readFocusedTrigger(panel?: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined' || typeof HTMLElement === 'undefined') return null;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  if (active === document.body || active === document.documentElement) return null;
  if (panel?.contains(active)) return null;
  return active;
}

export function capturePendingSheetTrigger(): void {
  const active = readFocusedTrigger();
  if (active) pendingSheetTriggerEl = active;
}

export function useBottomSheetPhysics(params: {
  open: boolean;
  enabled: boolean;
  panelRef: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  dismissThresholdPx?: number;
  flingVelocityPxPerMs?: number;
}) {
  const {
    open,
    enabled,
    panelRef,
    onDismiss,
    dismissThresholdPx = 76,
    flingVelocityPxPerMs = 0.48,
  } = params;

  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const activePointerIdRef = useRef<number | null>(null);
  const pointerCapturedRef = useRef<boolean>(false);
  const gestureRef = useRef(new GestureDisambiguator({ slopPx: 8, biasRatio: 1.25 }));
  const velocityRef = useRef(new VelocityTracker(100));
  const springRef = useRef(new SpringAnimator({ stiffness: 380, damping: 32, mass: 1 }));
  const currentOffsetRef = useRef(0);
  const startOffsetRef = useRef(0);
  const triggerElRef = useRef<HTMLElement | null>(null);
  const restoreRafRef = useRef<number | null>(null);

  const applyTransform = useCallback(
    (y: number, dragging: boolean) => {
      currentOffsetRef.current = y;
      const el = panelRef.current;
      if (!el) return;
      if (dragging) {
        el.classList.add('is-dragging');
        el.style.transition = 'none';
        el.style.animation = 'none';
        el.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
      } else if (Math.abs(y) < 0.4) {
        el.classList.remove('is-dragging');
        el.style.transform = '';
        el.style.transition = '';
      } else {
        el.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
      }
    },
    [panelRef],
  );

  // Focus capture on open & unmount-safe focus restoration on close
  useEffect(() => {
    const restoreTriggerFocus = () => {
      const prevTrigger = triggerElRef.current;
      triggerElRef.current = null;
      if (!prevTrigger) return;
      const focusTrigger = () => {
        restoreRafRef.current = null;
        if (typeof document !== 'undefined') {
          const active = document.activeElement;
          if (
            active
            && active !== document.body
            && active !== document.documentElement
            && !panelRef.current?.contains(active)
          ) {
            return;
          }
        }
        if (prevTrigger.isConnected) {
          try { prevTrigger.focus({ preventScroll: true }); } catch { /* ignore */ }
        }
      };
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        if (restoreRafRef.current !== null) window.cancelAnimationFrame(restoreRafRef.current);
        restoreRafRef.current = window.requestAnimationFrame(focusTrigger);
      } else {
        focusTrigger();
      }
    };

    if (!open) {
      springRef.current.stop();
      currentOffsetRef.current = 0;
      const el = panelRef.current;
      if (el) {
        el.classList.remove('is-dragging');
        el.style.transform = '';
        el.style.transition = '';
        el.style.animation = '';
      }
      restoreTriggerFocus();
      return;
    }

    if (restoreRafRef.current !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(restoreRafRef.current);
      restoreRafRef.current = null;
    }

    const liveTrigger = readFocusedTrigger(panelRef.current);
    const pendingTrigger = pendingSheetTriggerEl;
    pendingSheetTriggerEl = null;
    if (liveTrigger) {
      triggerElRef.current = liveTrigger;
    } else if (pendingTrigger && pendingTrigger.isConnected && !panelRef.current?.contains(pendingTrigger)) {
      triggerElRef.current = pendingTrigger;
    }
    const raf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame(() => {
        const panel = panelRef.current;
        if (!panel || panel.contains(document.activeElement)) return;
        const autofocusEl = panel.querySelector<HTMLElement>('[autofocus]');
        try {
          (autofocusEl ?? panel).focus({ preventScroll: true });
        } catch { /* ignore */ }
      })
      : null;
    return () => {
      if (raf !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(raf);
      }
      springRef.current.stop();
      restoreTriggerFocus();
    };
  }, [open, panelRef]);

  const finishDrag = useCallback(
    (cancelled: boolean) => {
      activePointerIdRef.current = null;
      const axis = gestureRef.current.axis;
      gestureRef.current.reset();
      if (axis !== 'vertical' && Math.abs(currentOffsetRef.current) < 0.5) {
        applyTransform(0, false);
        return;
      }

      const offset = currentOffsetRef.current;
      const vel = cancelled ? 0 : velocityRef.current.velocity();
      const shouldDismiss =
        !cancelled && (offset >= dismissThresholdPx || (offset > 24 && vel >= flingVelocityPxPerMs));

      if (shouldDismiss) {
        triggerTactileFeedback('light');
        const panelHeight = Math.max(260, panelRef.current?.getBoundingClientRect().height ?? 360);
        springRef.current.animateTo({
          from: offset,
          to: panelHeight + 24,
          initialVelocityPxPerMs: Math.max(vel, 0.35),
          onFrame: (val) => applyTransform(val, true),
          onComplete: () => {
            onDismissRef.current();
          },
        });
        return;
      }

      springRef.current.animateTo({
        from: offset,
        to: 0,
        initialVelocityPxPerMs: vel,
        onFrame: (val) => applyTransform(val, true),
        onComplete: () => applyTransform(0, false),
      });
    },
    [applyTransform, dismissThresholdPx, flingVelocityPxPerMs, panelRef],
  );

  const onDragPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!enabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
      // Never intercept clicks/taps on interactive controls (X close, <- back, Refresh, inputs)
      if (isInteractiveDragExemptTarget(e.target)) {
        return;
      }
      // Interruptible spring: catch live transform cleanly if user grabs mid-rebound
      const liveOffset = springRef.current.stop();
      startOffsetRef.current = liveOffset;
      activePointerIdRef.current = e.pointerId;
      pointerCapturedRef.current = false;
      gestureRef.current.begin(e.clientX, e.clientY);
      velocityRef.current.reset(liveOffset, e.timeStamp);
    },
    [enabled],
  );

  const onDragPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (activePointerIdRef.current !== e.pointerId) return;
      const sample = gestureRef.current.move(e.clientX, e.clientY);
      if (sample.axis !== 'vertical') return;
      // Defer pointer capture until vertical drag actually commits so plain taps never lose click synthesis
      if (!pointerCapturedRef.current) {
        pointerCapturedRef.current = true;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
      const rawY = startOffsetRef.current + sample.dy;
      // Rubber-band when pulling past top resting boundary (rawY < 0)
      const nextY = rawY < 0 ? applyRubberBand(rawY, 160, 0.36) : rawY;
      velocityRef.current.add(nextY, e.timeStamp);
      applyTransform(nextY, true);
    },
    [applyTransform],
  );

  const onDragPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (activePointerIdRef.current !== e.pointerId) return;
      if (pointerCapturedRef.current) {
        pointerCapturedRef.current = false;
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      }
      finishDrag(false);
    },
    [finishDrag],
  );

  const onDragPointerCancel = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (activePointerIdRef.current !== e.pointerId) return;
      if (pointerCapturedRef.current) {
        pointerCapturedRef.current = false;
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      }
      gestureRef.current.cancel();
      finishDrag(true);
    },
    [finishDrag],
  );

  return {
    dragBind: {
      onPointerDown: onDragPointerDown,
      onPointerMove: onDragPointerMove,
      onPointerUp: onDragPointerUp,
      onPointerCancel: onDragPointerCancel,
      onLostPointerCapture: onDragPointerCancel,
    },
  };
}
