/**
 * Osmat Appearance Palettes, Effective Glass Blur & DOM Token Synchronization (`uiPrefsAppearance.ts`).
 * Extracted from `uiPreferences.ts` to keep appearance token logic cohesive and well below the 800-line ceiling.
 * Author: Tanner
 */
import { syncDocumentLanguage } from '../utils/useDocumentMetadata';
import type { AccentPresetId, BackgroundMode, OsmatUiPreferences, TextScaleStop } from './uiPreferences';

export const DEFAULT_MEDIA_PROBE_TIMEOUT_MS = 8000;

export function isValidExternalMediaUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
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

export interface AccentPaletteTokens {
  swatch: string;
  lightFill: string;
  lightInk: string;
  lightHover: string;
  lightSoft: string;
  lightBubble: string;
  lightBubbleBorder: string;
  darkFill: string;
  darkInk: string;
  darkHover: string;
  darkSoft: string;
  darkBubble: string;
  darkBubbleBorder: string;
}

export const ACCENT_PALETTES: Record<AccentPresetId, AccentPaletteTokens> = {
  osmanthus: {
    swatch: '#c96a2b',
    lightFill: '#b8591e', lightInk: '#9e4812', lightHover: '#9f4a16', lightSoft: 'rgba(184, 89, 30, 0.12)', lightBubble: '#f7ece0', lightBubbleBorder: '#e8d1b8',
    darkFill: '#e08b52', darkInk: '#f2ae72', darkHover: '#ea9d64', darkSoft: 'rgba(224, 139, 82, 0.17)', darkBubble: '#2e231a', darkBubbleBorder: '#4d3928',
  },
  forest: {
    swatch: '#267861',
    lightFill: '#267861', lightInk: '#1f6a57', lightHover: '#1d5e4c', lightSoft: 'rgba(38, 120, 97, 0.12)', lightBubble: '#e5f3ec', lightBubbleBorder: '#c5e0d4',
    darkFill: '#5cb870', darkInk: '#8ee5a1', darkHover: '#73cd94', darkSoft: 'rgba(115, 205, 148, 0.16)', darkBubble: '#1a2b22', darkBubbleBorder: '#2c4637',
  },
  teal: {
    swatch: '#0c7792',
    lightFill: '#0c7792', lightInk: '#095f75', lightHover: '#085266', lightSoft: 'rgba(12, 119, 146, 0.12)', lightBubble: '#e3f4f8', lightBubbleBorder: '#bce1ea',
    darkFill: '#22d3ee', darkInk: '#67e8f9', darkHover: '#38bdf8', darkSoft: 'rgba(34, 211, 238, 0.16)', darkBubble: '#142930', darkBubbleBorder: '#234752',
  },
  blue: {
    swatch: '#2f6bf5',
    lightFill: '#2f6bf5', lightInk: '#1f56d6', lightHover: '#1d4ed8', lightSoft: 'rgba(47, 107, 245, 0.12)', lightBubble: '#e8effe', lightBubbleBorder: '#c6d8fc',
    darkFill: '#6094ff', darkInk: '#93b8ff', darkHover: '#7aa5ff', darkSoft: 'rgba(96, 148, 255, 0.16)', darkBubble: '#17233b', darkBubbleBorder: '#293e66',
  },
  violet: {
    swatch: '#7c3aed',
    lightFill: '#7c3aed', lightInk: '#6d28d9', lightHover: '#5b21b6', lightSoft: 'rgba(124, 58, 237, 0.12)', lightBubble: '#f0eafe', lightBubbleBorder: '#d8c8fc',
    darkFill: '#a78bfa', darkInk: '#c4b5fd', darkHover: '#b69dfc', darkSoft: 'rgba(167, 139, 250, 0.16)', darkBubble: '#241c38', darkBubbleBorder: '#3c2e5e',
  },
  amber: {
    swatch: '#c25e0e',
    lightFill: '#b8590d', lightInk: '#9a4706', lightHover: '#853c05', lightSoft: 'rgba(194, 94, 14, 0.12)', lightBubble: '#fcf0e3', lightBubbleBorder: '#f0d4b6',
    darkFill: '#f59e0b', darkInk: '#fcd34d', darkHover: '#fbbf24', darkSoft: 'rgba(245, 158, 11, 0.16)', darkBubble: '#302312', darkBubbleBorder: '#523b1c',
  },
  rose: {
    swatch: '#be2970',
    lightFill: '#be2970', lightInk: '#9d1757', lightHover: '#831849', lightSoft: 'rgba(190, 41, 112, 0.12)', lightBubble: '#fce8f1', lightBubbleBorder: '#f2c4da',
    darkFill: '#f472b6', darkInk: '#f9a8d4', darkHover: '#f68cc3', darkSoft: 'rgba(244, 114, 182, 0.16)', darkBubble: '#331a27', darkBubbleBorder: '#572b42',
  },
};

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
  const isUltraGlass =
    !isDark &&
    prefs.surfaceStyle !== 'solid' &&
    prefs.background.mode === 'default' &&
    clampedAlpha < 0.36 &&
    clampedVeil < 0.35;
  const pal = typeof prefs.accent === 'string' && Object.prototype.hasOwnProperty.call(ACCENT_PALETTES, prefs.accent)
    ? ACCENT_PALETTES[prefs.accent]
    : ACCENT_PALETTES.osmanthus;
  root.style.setProperty('--osmat-light-clay-ink', pal.lightInk);
  root.style.setProperty('--osmat-light-clay-soft', pal.lightSoft);
  root.style.setProperty('--cds-clay', isDark ? pal.darkFill : pal.lightFill);
  root.style.setProperty('--cds-clay-ink', isDark || isUltraGlass ? pal.darkInk : pal.lightInk);
  root.style.setProperty('--cds-clay-hover', isDark ? pal.darkHover : pal.lightHover);
  root.style.setProperty('--cds-clay-soft', isDark || isUltraGlass ? pal.darkSoft : pal.lightSoft);
  root.style.setProperty('--cds-on-clay', isDark ? '#0b1410' : '#ffffff');
  root.style.setProperty('--remote-accent', isDark ? pal.darkFill : pal.lightFill);
  root.style.setProperty('--accent-primary', isDark ? pal.darkFill : pal.lightFill);
  root.style.setProperty('--remote-selected', isDark || isUltraGlass ? pal.darkSoft : pal.lightSoft);
  root.style.setProperty('--remote-user-msg-bg', isDark ? pal.darkBubble : pal.lightBubble);
  root.style.setProperty('--remote-user-msg-border', isDark ? pal.darkBubbleBorder : pal.lightBubbleBorder);

  // Respect OS text-scale (`<meta name="text-scale" content="scale">`): never lock `:root` font-size in px
  // Do NOT multiply by `zoomPct` here — zoom is applied once via WebView2 `set_zoom` or `html.style.zoom`
  const scaleRatio = typeof prefs.textSize === 'string' && Object.prototype.hasOwnProperty.call(TEXT_SCALE_RATIO, prefs.textSize)
    ? TEXT_SCALE_RATIO[prefs.textSize]
    : 1;
  root.style.setProperty('--osmat-font-scale', scaleRatio.toFixed(4));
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
