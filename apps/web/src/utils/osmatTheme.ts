/**
 * Standalone Osmat Theme Persistence & Host Sync Helpers (`osmatTheme.ts`).
 * Extracted from `Primitives.tsx` so the pre-auth gateway shell can apply light/dark themes
 * without pulling `Primitives.tsx` or `tauriHostBridge.ts` into the entry chunk.
 * Author: Tanner
 */
export type OsmatThemeMode = 'light' | 'dark' | 'system';

type DesktopThemeSyncHandler = (dark: boolean, mode: OsmatThemeMode) => void | Promise<void>;

interface AndroidBridgeWindow extends Window {
  OsmatAndroidBridge?: {
    setSystemBarAppearance?: (darkTheme: boolean, darkTopBackdrop: boolean) => void;
    setSystemBarTheme?: (isDark: boolean) => void;
  };
}

let desktopThemeSyncHandler: DesktopThemeSyncHandler | null = null;

export function registerDesktopThemeSync(handler: DesktopThemeSyncHandler | null): void {
  desktopThemeSyncHandler = handler;
}

export function readStoredOsmatTheme(): OsmatThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    const q = new URLSearchParams(window.location.search).get('theme');
    if (q === 'light' || q === 'dark' || q === 'system') {
      try { localStorage.setItem('osmat-theme', q); } catch { /* ignore */ }
      return q;
    }
  } catch { /* ignore */ }
  try {
    const raw = localStorage.getItem('osmat-theme');
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch { /* ignore */ }
  return 'light';
}

export function resolveOsmatTheme(mode: OsmatThemeMode): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode;
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

export function applyOsmatTheme(
  mode: OsmatThemeMode,
  options?: { persist?: boolean },
): 'light' | 'dark' {
  const resolved = resolveOsmatTheme(mode);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themeMode = mode;
    const meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
    if (meta) meta.content = mode === 'system' ? 'light dark' : resolved;
  }
  if (typeof window !== 'undefined') {
    if (options?.persist !== false) {
      try { localStorage.setItem('osmat-theme', mode); } catch { /* ignore */ }
    }
    const hostWin = window as AndroidBridgeWindow;
    try {
      const bridge = hostWin.OsmatAndroidBridge;
      if (typeof bridge?.setSystemBarAppearance === 'function') {
        const darkTopBackdrop =
          typeof document !== 'undefined' && document.documentElement?.dataset?.backdropKind === 'default';
        bridge.setSystemBarAppearance(resolved === 'dark', darkTopBackdrop);
      } else {
        bridge?.setSystemBarTheme?.(resolved === 'dark');
      }
    } catch { /* ignore */ }
    if (desktopThemeSyncHandler) {
      void desktopThemeSyncHandler(resolved === 'dark', mode);
    } else if (typeof (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke === 'function') {
      void import('./tauriHostBridge')
        .then((mod) => mod.syncDesktopWindowTheme(resolved === 'dark', mode))
        .catch(() => {});
    }
  }
  return resolved;
}
