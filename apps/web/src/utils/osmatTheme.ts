/**
 * Standalone Osmat Theme Persistence & Host Sync Helpers (`osmatTheme.ts`).
 * Extracted from `Primitives.tsx` so the pre-auth gateway shell can apply light/dark themes
 * without pulling `Primitives.tsx` or `tauriHostBridge.ts` into the entry chunk.
 * Author: Tanner
 */
import { applyAccentTokensToStyle, isAccentPresetId, resolveAccentPresetId, type AccentPresetId } from './accentTokens';

export type OsmatThemeMode = 'light' | 'dark' | 'system';

type DesktopThemeSyncHandler = (dark: boolean, mode: OsmatThemeMode) => void | Promise<void>;

interface AndroidBridgeWindow extends Window {
  OsmatAndroidBridge?: {
    setOverlayAppearance?: (dark: boolean, fill: string, ink: string) => void;
    setSystemBarAppearance?: (darkTheme: boolean, darkTopBackdrop: boolean) => void;
    setSystemBarTheme?: (isDark: boolean) => void;
  };
}

let desktopThemeSyncHandler: DesktopThemeSyncHandler | null = null;

function readStoredAccentId(): AccentPresetId {
  if (typeof window === 'undefined') return 'osmanthus';
  try {
    const raw = localStorage.getItem('osmat.v24.ui-prefs');
    if (!raw) return 'osmanthus';
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'osmanthus';
    const record = parsed as { paletteVer?: unknown; accent?: unknown };
    const palVer = typeof record.paletteVer === 'number' ? record.paletteVer : 0;
    if (palVer < 2 && (!record.accent || record.accent === 'forest')) {
      return 'osmanthus';
    }
    return resolveAccentPresetId(record.accent);
  } catch {
    return 'osmanthus';
  }
}

function resolveActiveAccentId(root: HTMLElement | null | undefined): AccentPresetId {
  const fromDataset = root?.dataset?.accent;
  if (isAccentPresetId(fromDataset)) return fromDataset;
  return readStoredAccentId();
}

function resolveUltraGlassForTheme(
  root: HTMLElement | null | undefined,
  isDark: boolean,
): boolean {
  if (isDark || !root?.dataset) return false;
  const { surface, backdropKind } = root.dataset;
  if (!surface || surface === 'solid' || backdropKind !== 'default') return false;
  if (typeof root.style?.getPropertyValue === 'function') {
    const alpha = Number.parseFloat(root.style.getPropertyValue('--acrylic-alpha'));
    const veil = Number.parseFloat(root.style.getPropertyValue('--backdrop-veil-alpha'));
    if (Number.isFinite(alpha) && Number.isFinite(veil)) {
      return alpha < 0.36 && veil < 0.35;
    }
  }
  return root.dataset.ultraGlass === 'true';
}

function resolveBackdropInkForTheme(
  root: HTMLElement | null | undefined,
  isDark: boolean,
): 'dark' | 'light' {
  if (isDark || !root?.dataset) return 'light';
  if (root.dataset.backdropKind !== 'default') return 'light';
  if (typeof root.style?.getPropertyValue === 'function') {
    const veil = Number.parseFloat(root.style.getPropertyValue('--backdrop-veil-alpha'));
    if (Number.isFinite(veil)) {
      return veil >= 0.35 ? 'dark' : 'light';
    }
  }
  return root.dataset.backdropInk === 'dark' ? 'dark' : 'light';
}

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
  const isDark = resolved === 'dark';
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const activeAccentId = resolveActiveAccentId(root);
  const isUltraGlass = resolveUltraGlassForTheme(root, isDark);
  const backdropInk = resolveBackdropInkForTheme(root, isDark);
  const { accentId, palette } = applyAccentTokensToStyle(
    root?.style,
    resolved,
    activeAccentId,
    isUltraGlass,
  );
  if (root) {
    root.dataset.theme = resolved;
    root.dataset.themeMode = mode;
    root.dataset.accent = accentId;
    root.dataset.backdropInk = backdropInk;
    root.dataset.ultraGlass = isUltraGlass ? 'true' : 'false';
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
      if (typeof bridge?.setOverlayAppearance === 'function') {
        bridge.setOverlayAppearance(
          isDark,
          isDark ? palette.darkFill : palette.lightFill,
          isDark ? palette.darkInk : palette.lightInk,
        );
      }
      if (typeof bridge?.setSystemBarAppearance === 'function') {
        const darkTopBackdrop = root?.dataset?.backdropKind === 'default';
        bridge.setSystemBarAppearance(isDark, darkTopBackdrop);
      } else {
        bridge?.setSystemBarTheme?.(isDark);
      }
    } catch { /* ignore */ }
    if (desktopThemeSyncHandler) {
      void desktopThemeSyncHandler(isDark, mode);
    } else if (import.meta.env.VITE_OSMAT_PLATFORM_MODE !== 'gateway' && typeof window.__TAURI_INTERNALS__?.invoke === 'function') {
      void import('./tauriHostBridge')
        .then((mod) => mod.syncDesktopWindowTheme(isDark, mode))
        .catch(() => {});
    }
  }
  return resolved;
}
