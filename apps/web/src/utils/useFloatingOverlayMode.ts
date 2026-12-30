/**
 * Osmat — Reactive Android Floating Overlay Mode Hook (`useFloatingOverlayMode.ts`).
 * Subscribes to `:root[data-osmat-floating]` toggled by Android `FloatingSessionWindow`
 * so composers render the compact single-row live capsule in floating mode while keeping
 * the full composer permanently visible in regular mobile and desktop views.
 * Author: Tanner
 */
import { useEffect, useState } from 'react';

const subscribers = new Set<() => void>();
let observer: MutationObserver | null = null;

function subscribe(cb: () => void): () => void {
  subscribers.add(cb);
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (!observer && root && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => {
      for (const fn of subscribers) fn();
    });
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['data-osmat-floating'],
    });
  }
  return () => {
    subscribers.delete(cb);
    if (subscribers.size === 0 && observer) {
      observer.disconnect();
      observer = null;
    }
  };
}

export function isFloatingOverlayActive(): boolean {
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (!root) return false;
  if (typeof root.hasAttribute === 'function') return root.hasAttribute('data-osmat-floating');
  return Boolean(root.dataset && 'osmatFloating' in root.dataset);
}

export function useFloatingOverlayMode(): boolean {
  const [floating, setFloating] = useState<boolean>(() => isFloatingOverlayActive());
  useEffect(() => {
    const sync = () => setFloating(isFloatingOverlayActive());
    sync();
    return subscribe(sync);
  }, []);
  return floating;
}
