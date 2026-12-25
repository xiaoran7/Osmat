/**
 * Desktop window zoom synchronization helpers (native Tauri WebView2 zoom with CSS fallback).
 * Author: Tanner
 */

export const OSMAT_WINDOW_ZOOM_EVENT = 'osmat-window-zoom-changed';

interface DesktopZoomTauriBridge {
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

const confirmedNativeZoomByHost = new WeakMap<object, number>();
const zoomQueueByHost = new WeakMap<object, Promise<void>>();

function clearCssZoom(): void {
  if (typeof document === 'undefined') return;
  const style = document.documentElement.style as CSSStyleDeclaration & { zoom?: string };
  style.zoom = '';
  style.removeProperty('--osmat-css-zoom');
}

function applyCssZoom(safe: number): void {
  if (typeof document !== 'undefined') {
    const style = document.documentElement.style as CSSStyleDeclaration & { zoom?: string };
    const isReset = Math.abs(safe - 1) < 0.005;
    style.zoom = isReset ? '' : String(safe);
    if (isReset) {
      style.removeProperty('--osmat-css-zoom');
    } else {
      style.setProperty('--osmat-css-zoom', String(safe));
    }
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent(OSMAT_WINDOW_ZOOM_EVENT, { detail: { zoom: safe } }));
  }
}

export function getActiveCssZoom(): number {
  if (typeof document === 'undefined') return 1;
  const raw = (document.documentElement.style as CSSStyleDeclaration & { zoom?: string }).zoom;
  if (!raw) return 1;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0.1) return 1;
  return parsed;
}

export async function syncDesktopWindowZoom(factor: number): Promise<void> {
  const safe = Number.isFinite(factor) ? Math.min(1.35, Math.max(0.75, factor)) : 1;
  const internals =
    typeof window !== 'undefined'
      ? (window as Window & { __TAURI_INTERNALS__?: DesktopZoomTauriBridge }).__TAURI_INTERNALS__
      : undefined;

  if (internals && typeof internals.invoke === 'function') {
    const invoke = internals.invoke;
    const run = async (): Promise<void> => {
      try {
        const ok = await invoke.call(internals, 'osmat_window_set_zoom', { factor: safe });
        if (ok) {
          confirmedNativeZoomByHost.set(internals, safe);
          clearCssZoom();
          return;
        }
      } catch {
        // Fallback handled below when native zoom is still at 1x
      }
      // Read the latest confirmed native zoom after the native call settles so rapid
      // consecutive updates never act on a stale pre-await snapshot.
      const confirmedNative = confirmedNativeZoomByHost.get(internals) ?? 1;
      if (Math.abs(confirmedNative - 1) >= 0.005) {
        clearCssZoom();
        return;
      }
      applyCssZoom(safe);
    };
    const prev = zoomQueueByHost.get(internals);
    const next = prev ? prev.then(run, run) : run();
    zoomQueueByHost.set(internals, next);
    return next;
  }

  applyCssZoom(safe);
}
