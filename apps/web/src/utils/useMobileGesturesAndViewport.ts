/**
 * Osmat v2.5.0 — Mobile Edge-Swipe Drawers with Gesture Disambiguation, Velocity Continuity,
 * Touch Slop, `touchcancel` Recovery, `visualViewport` Keyboard Lift & Native Android Back Bridge.
 * Author: Tanner
 */
import { useEffect, useRef } from 'react';
import { consumeTopOverlayBack, hasActiveOverlayBack } from '../components/Primitives';
import type { OsmatProductStore } from '../types/product';
import {
  GestureDisambiguator,
  VelocityTracker,
  triggerTactileFeedback,
} from './interactionPhysics';
import { getActiveCssZoom, OSMAT_WINDOW_ZOOM_EVENT } from './tauriHostBridge';

declare global {
  interface Window {
    __osmatHandleAndroidBack?: () => boolean;
  }
}

export const MOBILE_LAYOUT_QUERY = '(max-width: 700px), (pointer: coarse) and (max-height: 700px)';

export function triggerOsmatHaptic(kind: 'light' | 'confirm' = 'light'): void {
  triggerTactileFeedback(kind);
}

const HORIZONTAL_SCROLLER_SELECTOR = [
  '[data-scroll-snap]',
  '.ah-runner-ribbon',
  '.product-tablist',
  '.mp-stage-tablist',
  '.mp-tablist',
  '.ht-seg-track',
  '.dovet-channel-list',
  '.remote-composer-left',
  '.ah-composer-tools-left',
  '.ah-msg-images.is-composer',
  '.remote-bg-task-cmd',
  '.ah-composer-attachments',
  '.ah-effort-strip',
  '.composer-workspace-bar',
  '.ctx-host-switcher',
  '.remote-md-table-wrapper',
  '.md-math-block-wrap',
  '.md-math-block',
  'pre',
  '.table-scroll-region',
].join(', ');

export function isInsideHorizontalScroller(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(HORIZONTAL_SCROLLER_SELECTOR)) return true;
  let node: Element | null = target;
  for (let depth = 0; depth < 10 && node && node !== document.body && node !== document.documentElement; depth += 1) {
    if (node.scrollWidth > node.clientWidth + 2) {
      const overflowX = typeof window !== 'undefined' ? window.getComputedStyle(node).overflowX : '';
      if (overflowX === 'auto' || overflowX === 'scroll') return true;
    }
    node = node.parentElement;
  }
  return false;
}

export function isEditableTouchTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  if (target.closest('input, textarea, select')) return true;
  let node: Element | null = target.closest('[contenteditable]');
  while (node) {
    const attr = node.getAttribute?.('contenteditable');
    if (attr !== null && attr !== undefined) {
      const normalized = attr.trim().toLowerCase();
      if (normalized === 'false') return false;
      if (normalized === '' || normalized === 'true' || normalized === 'plaintext-only') return true;
    }
    node = node.parentElement?.closest('[contenteditable]') ?? null;
  }
  return (target as { isContentEditable?: boolean }).isContentEditable === true;
}

export function attachMobileEdgeSwipeListeners(
  getStore: () => OsmatProductStore,
  win: Pick<Window, 'innerWidth' | 'addEventListener' | 'removeEventListener'> = window,
): () => void {
  const disambiguator = new GestureDisambiguator({ slopPx: 12, biasRatio: 1.4 });
  const velocity = new VelocityTracker(100);
  let startX = 0;
  let tracking = false;

  const resetGesture = () => {
    tracking = false;
    disambiguator.reset();
    velocity.reset();
  };

  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) {
      resetGesture();
      return;
    }
    const s = getStore();
    if (s.settingsOpen || s.commandPaletteOpen || s.checkpointsModalOpen || hasActiveOverlayBack()) {
      resetGesture();
      return;
    }
    if (isEditableTouchTarget(e.target)) {
      resetGesture();
      return;
    }
    if (!s.drawerOpen && isInsideHorizontalScroller(e.target)) {
      resetGesture();
      return;
    }
    const t = e.touches[0]!;
    startX = t.clientX;
    const nearLeftEdge = startX <= 30;
    const nearRightEdge = startX >= win.innerWidth - 30;
    tracking = s.drawerOpen || s.rightSidebarOpen || nearLeftEdge || nearRightEdge;
    if (tracking) {
      disambiguator.begin(t.clientX, t.clientY);
      velocity.reset(t.clientX, e.timeStamp);
    }
  };

  const onTouchMove = (e: TouchEvent) => {
    if (!tracking || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    const sample = disambiguator.move(t.clientX, t.clientY);
    if (sample.axis === 'vertical') {
      // Vertical scroll won disambiguation: drop horizontal swipe immediately
      resetGesture();
      return;
    }
    velocity.add(t.clientX, e.timeStamp);
  };

  const onTouchEnd = (e: TouchEvent) => {
    if (!tracking || e.changedTouches.length === 0) {
      resetGesture();
      return;
    }
    const t = e.changedTouches[0]!;
    const sample = disambiguator.move(t.clientX, t.clientY);
    const vx = velocity.velocity(e.timeStamp);
    const axis = sample.axis;
    const dx = sample.dx;
    resetGesture();

    if (axis !== 'horizontal') return;
    const fastFling = Math.abs(vx) >= 0.42 && Math.abs(dx) >= 28;
    if (Math.abs(dx) < 52 && !fastFling) return;

    const s = getStore();
    if (s.settingsOpen || s.commandPaletteOpen || s.checkpointsModalOpen || hasActiveOverlayBack()) return;
    if (dx > 0) {
      if (s.rightSidebarOpen) {
        s.setRightSidebarOpen(false);
        triggerTactileFeedback('light');
      } else if (!s.drawerOpen && startX <= 30) {
        s.setDrawerOpen(true);
        triggerTactileFeedback('light');
      }
    } else {
      if (s.drawerOpen) {
        s.setDrawerOpen(false);
        triggerTactileFeedback('light');
      } else if (!s.rightSidebarOpen && startX >= win.innerWidth - 30) {
        s.openContextSidebar('review');
        triggerTactileFeedback('light');
      }
    }
  };

  const onTouchCancel = () => {
    disambiguator.cancel();
    resetGesture();
  };

  win.addEventListener('touchstart', onTouchStart, { passive: true });
  win.addEventListener('touchmove', onTouchMove, { passive: true });
  win.addEventListener('touchend', onTouchEnd, { passive: true });
  win.addEventListener('touchcancel', onTouchCancel, { passive: true });
  return () => {
    win.removeEventListener('touchstart', onTouchStart);
    win.removeEventListener('touchmove', onTouchMove);
    win.removeEventListener('touchend', onTouchEnd);
    win.removeEventListener('touchcancel', onTouchCancel);
  };
}

export function handleOsmatAndroidBack(
  store: OsmatProductStore,
  isMobile: boolean,
  isCompactOverlay = false,
  backStage?: () => boolean,
): boolean {
  if (consumeTopOverlayBack()) return true;
  if (store.commandPaletteOpen) { store.setCommandPaletteOpen(false); return true; }
  if (store.checkpointsModalOpen) { store.setCheckpointsModalOpen(false); return true; }
  if (store.settingsOpen) { store.setSettingsOpen(false); return true; }
  if (store.findInChatOpen) { store.setFindInChatOpen(false); return true; }
  if (store.rightSidebarOpen && (isMobile || isCompactOverlay || store.rightSidebarTab === 'sidechat' || store.rightSidebarTab === 'subagents')) {
    store.setRightSidebarOpen(false);
    return true;
  }
  if (store.drawerOpen) {
    store.setDrawerOpen(false);
    return true;
  }
  return backStage?.() ?? false;
}

export function useMobileGesturesAndViewport(
  store: OsmatProductStore,
  isMobile: boolean,
  backStage?: () => boolean,
  isCompactOverlay = false,
): void {
  const stageBack = useRef(backStage);
  stageBack.current = backStage;
  const storeRef = useRef(store);
  const mobileRef = useRef(isMobile);
  const compactOverlayRef = useRef(isCompactOverlay);
  storeRef.current = store;
  mobileRef.current = isMobile;
  compactOverlayRef.current = isCompactOverlay;

  // 1. Dynamic `--vvh` & `--vv-bottom-inset` sync on mobile so Android soft keyboard lifts composer & bottom sheets cleanly.
  // Desktop relies on `height: 100%` so browser CSS `zoom` (90% / 110%) never overflows or leaves bottom gaps.
  // Observe root `style` mutations so external `document.documentElement.style.zoom` updates keep `--osmat-css-zoom`, `--vvh` & `--vv-bottom-inset` aligned.
  useEffect(() => {
    const root = document.documentElement;
    const rootStyle = root.style;
    const vv = window.visualViewport;
    let lastVvhZoom: number | null = null;
    let lastVvHeight: number | null = null;
    let lastVvBottomInset: number | null = null;

    const syncCssZoom = (): number => {
      const zoom = getActiveCssZoom();
      const nextCssZoom = Math.abs(zoom - 1) < 0.005 ? '' : String(zoom);
      const currentCssZoom = rootStyle.getPropertyValue?.('--osmat-css-zoom')?.trim() ?? '';
      if (currentCssZoom !== nextCssZoom) {
        if (nextCssZoom) rootStyle.setProperty('--osmat-css-zoom', nextCssZoom);
        else rootStyle.removeProperty('--osmat-css-zoom');
      }
      return zoom;
    };

    const syncViewportHeight = (forceVvh = true) => {
      const zoom = syncCssZoom();
      if (!isMobile || !vv) return;
      const height = vv.height;
      const offsetTop = Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0;
      const layoutHeight =
        typeof window.innerHeight === 'number' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
          ? window.innerHeight
          : typeof root.clientHeight === 'number' && Number.isFinite(root.clientHeight) && root.clientHeight > 0
            ? root.clientHeight
            : height;
      const bottomInsetPx = Math.max(0, Math.round((layoutHeight - (offsetTop + height)) / zoom));
      const nextVvh = `${Math.round(height / zoom)}px`;
      const nextBottomInset = bottomInsetPx > 0 ? `${bottomInsetPx}px` : '';
      const currentVvh = rootStyle.getPropertyValue?.('--vvh')?.trim() ?? '';
      const currentBottomInset = rootStyle.getPropertyValue?.('--vv-bottom-inset')?.trim() ?? '';
      if (zoom !== lastVvhZoom || height !== lastVvHeight || (forceVvh && currentVvh !== nextVvh)) {
        lastVvhZoom = zoom;
        lastVvHeight = height;
        if (currentVvh !== nextVvh) {
          rootStyle.setProperty('--vvh', nextVvh);
        }
      }
      if (bottomInsetPx !== lastVvBottomInset || (forceVvh && currentBottomInset !== nextBottomInset)) {
        lastVvBottomInset = bottomInsetPx;
        if (currentBottomInset !== nextBottomInset) {
          if (nextBottomInset) rootStyle.setProperty('--vv-bottom-inset', nextBottomInset);
          else rootStyle.removeProperty('--vv-bottom-inset');
        }
      }
    };

    const onViewportEvent = () => syncViewportHeight(true);
    const onRootStyleMutation = () => syncViewportHeight(false);

    if (!isMobile || !vv) {
      rootStyle.removeProperty('--vvh');
      rootStyle.removeProperty('--vv-bottom-inset');
    }
    syncViewportHeight(true);

    const observer =
      typeof MutationObserver === 'function'
        ? new MutationObserver(onRootStyleMutation)
        : null;
    observer?.observe(root, { attributes: true, attributeFilter: ['style'] });

    if (isMobile && vv) {
      vv.addEventListener('resize', onViewportEvent);
      vv.addEventListener('scroll', onViewportEvent);
      window.addEventListener('resize', onViewportEvent);
      window.addEventListener(OSMAT_WINDOW_ZOOM_EVENT, onViewportEvent);
    }

    return () => {
      observer?.disconnect();
      if (isMobile && vv) {
        vv.removeEventListener('resize', onViewportEvent);
        vv.removeEventListener('scroll', onViewportEvent);
        window.removeEventListener('resize', onViewportEvent);
        window.removeEventListener(OSMAT_WINDOW_ZOOM_EVENT, onViewportEvent);
      }
      rootStyle.removeProperty('--vvh');
      rootStyle.removeProperty('--vv-bottom-inset');
    };
  }, [isMobile]);

  // 2. Native Android hardware/gesture Back interceptor (`window.__osmatHandleAndroidBack`)
  useEffect(() => {
    window.__osmatHandleAndroidBack = () => {
      const handled = handleOsmatAndroidBack(
        storeRef.current,
        mobileRef.current,
        compactOverlayRef.current,
        stageBack.current,
      );
      if (handled) triggerTactileFeedback('tick');
      return handled;
    };
    return () => {
      delete window.__osmatHandleAndroidBack;
    };
  }, []);

  // 3. Disambiguated, velocity-aware edge-swipe drawers with `touchcancel` safety
  useEffect(() => {
    if (!isMobile) return;
    return attachMobileEdgeSwipeListeners(() => storeRef.current);
  }, [isMobile]);
}
