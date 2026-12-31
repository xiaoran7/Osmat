/**
 * Osmat Appearance Palettes, Effective Glass Blur & DOM Token Synchronization (`uiPrefsAppearance.ts`).
 * Extracted from `uiPreferences.ts` to keep appearance token logic cohesive and well below the 800-line ceiling.
 * Author: Tanner
 */
import { syncDocumentLanguage } from '../utils/useDocumentMetadata';
import {
  ACCENT_PALETTES,
  applyAccentTokensToStyle,
  type AccentPaletteTokens,
} from '../utils/accentTokens';
import type { BackgroundMode, OsmatUiPreferences, SurfaceMaterialStyle, TextScaleStop } from './uiPreferences';

export { ACCENT_PALETTES, type AccentPaletteTokens };

export const DEFAULT_MEDIA_PROBE_TIMEOUT_MS = 8000;

function parseExternalMediaUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

export function isValidExternalMediaUrl(raw: string): boolean {
  return parseExternalMediaUrl(raw) !== null;
}

export function isExternalVideoUrl(raw: string): boolean {
  const url = parseExternalMediaUrl(raw);
  return url !== null && /\.(mp4|webm|mov)$/i.test(url.pathname);
}

let runtimeMediaBackdropUnavailable = false;

export function setRuntimeBackdropMediaUnavailable(
  unavailable: boolean,
  prefs?: OsmatUiPreferences,
): void {
  const changed = runtimeMediaBackdropUnavailable !== unavailable;
  runtimeMediaBackdropUnavailable = unavailable;
  if (changed && prefs) {
    applyUiPrefsToDom(prefs);
  }
}

export function probeCustomMediaLoadable(
  src: string,
  kind: 'image' | 'video',
  timeoutMs: number = DEFAULT_MEDIA_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (!src) return Promise.resolve(false);
  if (kind === 'video') {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const video = document.createElement('video');
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.onloadedmetadata = null;
        video.onloadeddata = null;
        video.oncanplay = null;
        video.onerror = null;
        if (typeof video.removeAttribute === 'function') {
          video.removeAttribute('src');
        } else {
          video.src = '';
        }
        if (typeof video.load === 'function') {
          try {
            video.load();
          } catch { /* ignore media teardown error */ }
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      video.preload = 'metadata';
      video.muted = true;
      video.playsInline = true;
      video.onloadedmetadata = () => finish(true);
      video.onloadeddata = () => finish(true);
      video.oncanplay = () => finish(true);
      video.onerror = () => finish(false);
      video.src = src;
      if (typeof video.load === 'function') {
        try {
          video.load();
        } catch { /* ignore */ }
      }
    });
  }
  if (typeof Image === 'undefined') {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      if (!ok) {
        img.src = '';
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    img.src = src;
  });
}

const TEXT_SCALE_RATIO: Record<TextScaleStop, number> = {
  small: 0.875,
  default: 1,
  large: 1.125,
  largest: 1.25,
};

/**
 * Computes effective panel frost blur (`px`) from configured blur, panel opacity, and backdrop veil.
 * - Dropping `veilPct` to `0%` ("零雾化") or pushing transparency to `100%` (`glassAlpha <= 0.02`)
 *   cleanly turns frost blur down to `0px` so the wallpaper stays razor-sharp without gray haze.
 */
export function computeEffectiveGlassBlurPx(
  bg: Pick<OsmatUiPreferences['background'], 'acrylicBlurPx' | 'glassAlpha' | 'veilPct'>,
): number {
  const baseBlur = Math.min(48, Math.max(0, bg.acrylicBlurPx));
  const alpha = Math.min(1, Math.max(0, bg.glassAlpha));
  const veil = Math.min(75, Math.max(0, bg.veilPct ?? 14));
  if (baseBlur <= 0 || alpha <= 0.02 || veil <= 0) return 0;
  const alphaFactor = Math.min(1, alpha / 0.55);
  const veilFactor = Math.min(1, 0.35 + (veil / 14) * 0.65);
  return Math.round(baseBlur * alphaFactor * veilFactor);
}

export function isLightUltraGlassActive(
  isDark: boolean,
  surfaceStyle: SurfaceMaterialStyle,
  bg: Pick<OsmatUiPreferences['background'], 'mode' | 'glassAlpha' | 'veilPct'>,
): boolean {
  const clampedAlpha = Math.min(1, Math.max(0, bg.glassAlpha));
  const clampedVeil = Math.min(0.75, Math.max(0, (bg.veilPct ?? 14) / 100));
  return (
    !isDark &&
    surfaceStyle !== 'solid' &&
    bg.mode === 'default' &&
    clampedAlpha < 0.36 &&
    clampedVeil < 0.35
  );
}

export function isDefaultBackdropDarkInk(
  isDark: boolean,
  effectiveBackdropMode: BackgroundMode,
  veilPct?: number,
): boolean {
  const clampedVeil = Math.min(0.75, Math.max(0, (veilPct ?? 14) / 100));
  return !isDark && effectiveBackdropMode === 'default' && clampedVeil >= 0.35;
}

export function applyUiPrefsToDom(prefs: OsmatUiPreferences): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  syncDocumentLanguage(prefs.locale);
  root.dataset.surface = prefs.surfaceStyle;
  root.dataset.glassActive = prefs.surfaceStyle !== 'solid' ? 'true' : 'false';
  const hasConfiguredMedia =
    prefs.background.mode === 'media' &&
    (prefs.background.hasStoredBlob || isValidExternalMediaUrl(prefs.background.mediaExternalUrl));
  const effectiveBackdropMode: BackgroundMode =
    prefs.background.mode === 'media' && (!hasConfiguredMedia || runtimeMediaBackdropUnavailable)
      ? 'none'
      : prefs.background.mode;
  root.dataset.pureBlack = prefs.pureBlack && effectiveBackdropMode === 'none' ? 'true' : 'false';
  root.dataset.hasBackdrop = effectiveBackdropMode !== 'none' ? 'true' : 'false';
  root.dataset.backdropKind = effectiveBackdropMode;
  root.dataset.wrapCode = prefs.chat.wrapCode;

  const isDark = root.dataset.theme === 'dark';
  const clampedAlpha = Math.min(1, Math.max(0, prefs.background.glassAlpha));
  const effectiveBlur = prefs.surfaceStyle === 'solid' ? 0 : computeEffectiveGlassBlurPx(prefs.background);
  const clampedVeil = Math.min(0.75, Math.max(0, (prefs.background.veilPct ?? 14) / 100));
  const isUltraGlass = isLightUltraGlassActive(isDark, prefs.surfaceStyle, prefs.background);
  const isBackdropDarkInk = isDefaultBackdropDarkInk(isDark, effectiveBackdropMode, prefs.background.veilPct);
  const { accentId, palette: pal } = applyAccentTokensToStyle(
    root.style,
    isDark ? 'dark' : 'light',
    prefs.accent,
    isUltraGlass,
  );
  root.dataset.accent = accentId;

  // Respect OS text-scale (`<meta name="text-scale" content="scale">`): never lock `:root` font-size in px
  // Do NOT multiply by `zoomPct` here — zoom is applied once via WebView2 `set_zoom` or `html.style.zoom`
  const scaleRatio = typeof prefs.textSize === 'string' && Object.prototype.hasOwnProperty.call(TEXT_SCALE_RATIO, prefs.textSize)
    ? TEXT_SCALE_RATIO[prefs.textSize]
    : 1;
  root.style.setProperty('--osmat-font-scale', scaleRatio.toFixed(4));
  root.dataset.backdropInk = isBackdropDarkInk ? 'dark' : 'light';
  root.dataset.ultraGlass = isUltraGlass ? 'true' : 'false';
  root.dataset.glassBlurZero = effectiveBlur <= 0 ? 'true' : 'false';
  root.style.setProperty('--acrylic-blur', `${effectiveBlur}px`);
  root.style.setProperty('--glass-backdrop-filter', effectiveBlur <= 0 ? 'none' : `blur(${effectiveBlur}px) saturate(175%)`);
  root.style.setProperty('--glass-chrome-backdrop-filter', effectiveBlur <= 0 ? 'none' : `blur(${effectiveBlur}px) saturate(185%)`);
  root.style.setProperty('--acrylic-alpha', clampedAlpha.toFixed(3));
  root.style.setProperty('--backdrop-veil-alpha', clampedVeil.toFixed(3));
  if (typeof window !== 'undefined') {
    const bridge = (window as unknown as {
      OsmatAndroidBridge?: {
        setSystemBarAppearance?: (darkTheme: boolean, darkTopBackdrop: boolean) => void;
        setOverlayAppearance?: (dark: boolean, fill: string, ink: string) => void;
        setSystemBarTheme?: (dark: boolean) => void;
      };
    }).OsmatAndroidBridge;
    const darkTopBackdrop = prefs.background.mode === 'default';
    bridge?.setOverlayAppearance?.(isDark, isDark ? pal.darkFill : pal.lightFill, isDark ? pal.darkInk : pal.lightInk);
    if (bridge?.setSystemBarAppearance) {
      bridge.setSystemBarAppearance(isDark, darkTopBackdrop);
    } else if (bridge?.setSystemBarTheme) {
      bridge.setSystemBarTheme(isDark);
    }
  }
}
