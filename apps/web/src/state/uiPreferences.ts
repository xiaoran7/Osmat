/**
 * Osmat v2.4.0 — Unified Appearance, Acrylic Glass, DIY Dynamic Background,
 * Bilingual (`zh`/`en`), Notification & Chat Behavior Preferences (`uiPreferences.ts`).
 * Includes IndexedDB wallpaper/video blob storage so HD media never hits 5MB localStorage limits.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { applyOsmatTheme, type OsmatThemeMode } from '../components/Primitives';
import type { OsmatLocale } from '../i18n/messages';
import {
  dispatchOsmatNotification,
  ensureNotificationPermission,
  hasAndroidNotificationBridge,
  openAutoStartSettingsAction,
  openBackgroundPowerSettingsAction,
  openSystemNotificationSettings,
  readBatteryOptimizationIgnored,
  readNotificationPermissionState,
  requestIgnoreBatteryOptimizationsAction,
  requestNotificationPermissionAction,
  setCachedHapticsEnabled,
  syncNativeAlertsEnabled,
  type NotificationPermissionRequestResult,
  type NotificationPermissionState,
} from './notificationsBridge';

import { triggerTactileFeedback as triggerOsmatHaptic } from '../utils/interactionPhysics';
import { LEGACY_GATEWAY_LOCALE_KEY, UI_PREFS_STORAGE_KEY, isPlainObject, readStoredLocale, syncDocumentLanguage } from '../utils/useDocumentMetadata';

export {
  dispatchOsmatNotification,
  ensureNotificationPermission,
  hasAndroidNotificationBridge,
  openAutoStartSettingsAction,
  openBackgroundPowerSettingsAction,
  openSystemNotificationSettings,
  readBatteryOptimizationIgnored,
  readNotificationPermissionState,
  requestIgnoreBatteryOptimizationsAction,
  requestNotificationPermissionAction,
  syncNativeAlertsEnabled,
  triggerOsmatHaptic,
  type NotificationPermissionRequestResult,
  type NotificationPermissionState,
};

import { publicAssetUrl } from '../lib/platformGateway';

export type SurfaceMaterialStyle = 'solid' | 'acrylic' | 'liquid';
export type AccentPresetId = 'osmanthus' | 'forest' | 'teal' | 'blue' | 'violet' | 'amber' | 'rose';
export type TextScaleStop = 'small' | 'default' | 'large' | 'largest';
export type RunningSendMode = 'steer' | 'queue';
export type BackgroundMode = 'default' | 'none' | 'preset' | 'diy' | 'media';
export type DynamicPresetId = 'aurora' | 'bokeh' | 'ocean' | 'sunset' | 'prism' | 'emerald';
export type MotionSpeedKind = 'paused' | 'calm' | 'vivid';
export type BackdropStrengthKind = 'faint' | 'medium' | 'strong';

export const DEFAULT_DESKTOP_WALLPAPER_URL = publicAssetUrl('wallpapers/osma-desktop.webp');
export const DEFAULT_MOBILE_WALLPAPER_URL = publicAssetUrl('wallpapers/osma-mobile.webp');
export const CURRENT_GLASS_SCHEMA_VER = 7;
export const CURRENT_PALETTE_VER = 2;
export const CURRENT_NOTIF_SCHEMA_VER = 2;
export const CURRENT_CHAT_SCHEMA_VER = 2;

export interface OsmatBackgroundPrefs {
  mode: BackgroundMode;
  preset: DynamicPresetId;
  diyColorA: string;
  diyColorB: string;
  diyColorC: string;
  motionSpeed: MotionSpeedKind;
  strength: BackdropStrengthKind;
  /** 0px (crystal clear) .. 48px (deep frost) */
  acrylicBlurPx: number;
  /** 0.04 (96% transparent crystal) .. 0.96 (4% transparent solid-like) */
  glassAlpha: number;
  /** 0 .. 100 — Apple Liquid Glass specular rim & caustic refraction intensity */
  specularPct: number;
  /** 0 .. 75 — Backdrop dim/softening veil (0 = raw vivid backdrop, zero milky wash) */
  veilPct: number;
  glassSchemaVer?: number;
  mediaKind: 'image' | 'video' | null;
  mediaExternalUrl: string;
  hasStoredBlob: boolean;
}

export interface OsmatNotificationPrefs {
  enabled?: boolean;
  notifSchemaVer?: number;
  notifyApprovals: boolean;
  notifyReplies: boolean;
  inAppBanner: boolean;
  haptics: boolean;
  fcmEnabled: boolean;
  agentHubFcmEnabled?: boolean;
  smartPcActiveMute?: boolean;
  ntfyEnabled: boolean;
  ntfyServer: string;
  ntfyTopic: string;
  ntfyToken: string;
}

export interface OsmatChatUiPrefs {
  contextPolicy?: import('@osmat/protocol').ContextPolicy;
  syncDrafts?: boolean;
  runningSend: RunningSendMode;
  showReasoning: boolean;
  chatSchemaVer?: number;
  showToolActivity: boolean;
  mergeAdjacentTools?: boolean;
  showTimestamps: boolean;
  wrapCode: 'auto' | 'always' | 'never';
  suggestedReplies: boolean;
  closeToTray: boolean;
  zoomPct: 90 | 100 | 110;
}

export interface OsmatCrossDevicePrefs {
  /** Mobile Osmat: expose native tools for operating same-account online PCs running Osmat. */
  enablePcControlTools: boolean;
  /** Desktop Osmat: expose native tools for operating same-account online Android phones running Osmat. */
  enablePhoneControlTools: boolean;
  /** Allow same-account peer Osmat devices to invoke guarded control tools on this device. */
  allowRemoteDeviceControl: boolean;
  /** Prefer osmat-runner authenticated channel on AgentHub for Remote Control. */
  reuseRunnerForRemoteControl: boolean;
}

export interface OsmatUiPreferences {
  locale: OsmatLocale;
  surfaceStyle: SurfaceMaterialStyle;
  accent: AccentPresetId;
  paletteVer?: number;
  pureBlack: boolean;
  textSize: TextScaleStop;
  background: OsmatBackgroundPrefs;
  notifications: OsmatNotificationPrefs;
  chat: OsmatChatUiPrefs;
  crossDevice?: OsmatCrossDevicePrefs;
}

export interface UpdateUiPrefsOptions {
  /** Debounce localStorage writes (150 ms) for continuous controls; flushed on page lifecycle exit. */
  debounce?: boolean;
}

export type UpdateUiPrefsFn = (
  updater: (prev: OsmatUiPreferences) => OsmatUiPreferences,
  options?: UpdateUiPrefsOptions,
) => void;

const PREFS_STORAGE_KEY = UI_PREFS_STORAGE_KEY;
const PREFS_DEBOUNCE_MS = 150;
const IDB_NAME = 'osmat_media_store_v1';
const IDB_STORE = 'wallpapers';
const IDB_KEY = 'custom_backdrop_blob';

export const ACCENT_PALETTES: Record<
  AccentPresetId,
  { swatch: string; lightFill: string; lightInk: string; lightHover: string; lightSoft: string; lightBubble: string; lightBubbleBorder: string; darkFill: string; darkInk: string; darkHover: string; darkSoft: string; darkBubble: string; darkBubbleBorder: string }
> = {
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

export const DEFAULT_UI_PREFS: OsmatUiPreferences = {
  locale: 'zh',
  surfaceStyle: 'solid',
  accent: 'osmanthus',
  paletteVer: CURRENT_PALETTE_VER,
  pureBlack: false,
  textSize: 'default',
  background: {
    mode: 'none',
    preset: 'sunset',
    diyColorA: '#d97757',
    diyColorB: '#e6a94e',
    diyColorC: '#9c6644',
    motionSpeed: 'calm',
    strength: 'medium',
    acrylicBlurPx: 22,
    glassAlpha: 0.72,
    specularPct: 64,
    veilPct: 14,
    glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
    mediaKind: null,
    mediaExternalUrl: '',
    hasStoredBlob: false,
  },
  notifications: {
    enabled: true,
    notifSchemaVer: CURRENT_NOTIF_SCHEMA_VER,
    notifyApprovals: true,
    notifyReplies: true,
    inAppBanner: true,
    haptics: true,
    fcmEnabled: true,
    agentHubFcmEnabled: false,
    smartPcActiveMute: true,
    ntfyEnabled: false,
    ntfyServer: 'https://ntfy.sh',
    ntfyTopic: '',
    ntfyToken: '',
  },
  chat: {
    runningSend: 'queue',
    syncDrafts: false,
    showReasoning: false,
    chatSchemaVer: CURRENT_CHAT_SCHEMA_VER,
    showToolActivity: true,
    mergeAdjacentTools: true,
    showTimestamps: false,
    wrapCode: 'auto',
    suggestedReplies: false,
    closeToTray: true,
    zoomPct: 100,
  },
  crossDevice: {
    enablePcControlTools: true,
    enablePhoneControlTools: true,
    allowRemoteDeviceControl: false,
    reuseRunnerForRemoteControl: true,
  },
};

export function applySurfaceMaterialChoice(
  prev: OsmatUiPreferences,
  nextStyle: SurfaceMaterialStyle,
): OsmatUiPreferences {
  if (nextStyle === 'solid') {
    return {
      ...prev,
      surfaceStyle: 'solid',
      background: {
        ...prev.background,
        glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
      },
    };
  }
  const isLiquid = nextStyle === 'liquid';
  return {
    ...prev,
    surfaceStyle: nextStyle,
    background: {
      ...prev.background,
      glassAlpha: prev.surfaceStyle === 'solid' ? 0.72 : prev.background.glassAlpha,
      acrylicBlurPx: isLiquid ? 20 : 22,
      specularPct: isLiquid ? 88 : 64,
      veilPct: prev.background.veilPct > 30 ? 14 : prev.background.veilPct,
      glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
    },
  };
}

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

let cachedHapticsEnabled: boolean | null = null;
let hapticsStorageSyncBound = false;

export function getCachedHapticsEnabled(): boolean {
  if (cachedHapticsEnabled !== null) return cachedHapticsEnabled;
  const enabled = readStoredUiPrefs().notifications.haptics;
  cachedHapticsEnabled = enabled;
  setCachedHapticsEnabled(enabled);
  if (!hapticsStorageSyncBound && typeof window !== 'undefined') {
    hapticsStorageSyncBound = true;
    window.addEventListener('storage', (evt) => {
      if (!evt.key || evt.key === PREFS_STORAGE_KEY) {
        cachedHapticsEnabled = null;
      }
    });
  }
  return enabled;
}

function readFallbackUiPrefs(): OsmatUiPreferences {
  cachedHapticsEnabled = DEFAULT_UI_PREFS.notifications.haptics;
  setCachedHapticsEnabled(DEFAULT_UI_PREFS.notifications.haptics);
  const fallbackLocale = readStoredLocale();
  return fallbackLocale === DEFAULT_UI_PREFS.locale ? DEFAULT_UI_PREFS : { ...DEFAULT_UI_PREFS, locale: fallbackLocale };
}

export function readStoredUiPrefs(): OsmatUiPreferences {
  if (typeof window === 'undefined') return DEFAULT_UI_PREFS;
  let parsedRaw: unknown = null;
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    parsedRaw = raw ? JSON.parse(raw) : null;
  } catch {
    return readFallbackUiPrefs();
  }
  if (!isPlainObject(parsedRaw)) return readFallbackUiPrefs();
  const parsed = parsedRaw as Partial<OsmatUiPreferences>;
  const rawBg: Partial<OsmatBackgroundPrefs> = isPlainObject(parsed.background) ? parsed.background : {};
    const schemaVer = typeof rawBg.glassSchemaVer === 'number' ? rawBg.glassSchemaVer : 0;
    const cleanMediaUrl =
      typeof rawBg.mediaExternalUrl === 'string' && isValidExternalMediaUrl(rawBg.mediaExternalUrl)
        ? rawBg.mediaExternalUrl.trim()
        : '';
    const oldDefault = schemaVer < 7 && rawBg.mode === 'default' && parsed.surfaceStyle === 'acrylic'
      && (rawBg.glassAlpha ?? 0.72) === 0.72 && (rawBg.acrylicBlurPx ?? 22) === 22
      && (rawBg.veilPct ?? 14) === 14 && (rawBg.specularPct ?? 64) === 64;
    const migratedMode = !oldDefault && rawBg.mode && ['default', 'preset', 'diy', 'media'].includes(rawBg.mode)
      ? rawBg.mode : 'none';
    const surfaceStyle = !oldDefault && (parsed.surfaceStyle === 'liquid' || parsed.surfaceStyle === 'acrylic')
      ? parsed.surfaceStyle : 'solid';
    // v2.5.4 (schema v6): lift overly transparent legacy glass (< 0.56 alpha) on upgrade,
    // while allowing full 0%–100% DIY transparency (`glassAlpha` 0.00–1.00) once on v6+.
    const rawAlpha = typeof rawBg.glassAlpha === 'number' ? rawBg.glassAlpha : DEFAULT_UI_PREFS.background.glassAlpha;
    const migratedAlpha = schemaVer < 2 || (schemaVer < 6 && surfaceStyle !== 'solid' && rawAlpha < 0.56)
      ? DEFAULT_UI_PREFS.background.glassAlpha
      : Math.min(1, Math.max(0, rawAlpha));
    const migratedBlur =
      schemaVer < 6 && surfaceStyle !== 'solid' && (typeof rawBg.acrylicBlurPx !== 'number' || rawBg.acrylicBlurPx < 18)
        ? (surfaceStyle === 'liquid' ? 20 : DEFAULT_UI_PREFS.background.acrylicBlurPx)
        : (typeof rawBg.acrylicBlurPx === 'number' ? rawBg.acrylicBlurPx : DEFAULT_UI_PREFS.background.acrylicBlurPx);
    const rawNotif: Partial<OsmatNotificationPrefs> = isPlainObject(parsed.notifications) ? parsed.notifications : {};
    const prevNotifVer = typeof rawNotif.notifSchemaVer === 'number' ? rawNotif.notifSchemaVer : 0;
    const mergedNotif: OsmatNotificationPrefs = {
      ...DEFAULT_UI_PREFS.notifications,
      ...rawNotif,
      notifSchemaVer: CURRENT_NOTIF_SCHEMA_VER,
    };
    // v2.7.0 (notifSchemaVer v2): migrate legacy installs where `notifyReplies` defaulted to false
    // to WeChat-style heads-up reply alerts while honoring explicit master opt-out (`enabled === false`).
    const notifications: OsmatNotificationPrefs =
      prevNotifVer < CURRENT_NOTIF_SCHEMA_VER && mergedNotif.enabled !== false
        ? { ...mergedNotif, notifyReplies: true }
        : mergedNotif;
    cachedHapticsEnabled = notifications.haptics;
    setCachedHapticsEnabled(notifications.haptics);
    const prevPaletteVer = typeof parsed.paletteVer === 'number' ? parsed.paletteVer : 0;
    const migratedAccent: AccentPresetId =
      prevPaletteVer < CURRENT_PALETTE_VER && (!parsed.accent || parsed.accent === 'forest')
        ? 'osmanthus'
        : typeof parsed.accent === 'string' && Object.prototype.hasOwnProperty.call(ACCENT_PALETTES, parsed.accent)
          ? (parsed.accent as AccentPresetId)
          : 'osmanthus';
    const rawChat: Partial<OsmatChatUiPrefs> = isPlainObject(parsed.chat) ? parsed.chat : {};
    const wrapCode: unknown = rawChat.wrapCode;
    const prevChatVer = typeof rawChat.chatSchemaVer === 'number' ? rawChat.chatSchemaVer : 0;
    const chat: OsmatChatUiPrefs = {
      ...DEFAULT_UI_PREFS.chat,
      ...rawChat,
      runningSend: rawChat.runningSend === 'steer' ? 'steer' : 'queue',
      wrapCode: wrapCode === true || wrapCode === 'always' ? 'always' : wrapCode === 'never' ? 'never' : 'auto',
      showReasoning: prevChatVer < CURRENT_CHAT_SCHEMA_VER ? false : rawChat.showReasoning === true,
      chatSchemaVer: CURRENT_CHAT_SCHEMA_VER,
    };
    return {
      locale: parsed.locale === 'en' || parsed.locale === 'zh' ? parsed.locale : readStoredLocale(),
      surfaceStyle,
      accent: migratedAccent,
      paletteVer: CURRENT_PALETTE_VER,
      pureBlack: Boolean(parsed.pureBlack),
      textSize: parsed.textSize && ['small', 'default', 'large', 'largest'].includes(parsed.textSize) ? parsed.textSize : 'default',
      background: {
        ...DEFAULT_UI_PREFS.background,
        ...rawBg,
        mode: migratedMode,
        mediaExternalUrl: cleanMediaUrl,
        hasStoredBlob: Boolean(rawBg.hasStoredBlob && (migratedMode === 'media' || rawBg.mediaKind)),
        glassAlpha: migratedAlpha,
        acrylicBlurPx: migratedBlur,
        veilPct: typeof rawBg.veilPct === 'number' ? rawBg.veilPct : DEFAULT_UI_PREFS.background.veilPct,
        specularPct: typeof rawBg.specularPct === 'number' ? rawBg.specularPct : (surfaceStyle === 'liquid' ? 88 : 64),
        glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
      },
      notifications,
      chat,
      crossDevice: { ...DEFAULT_UI_PREFS.crossDevice!, ...(isPlainObject(parsed.crossDevice) ? parsed.crossDevice : {}) },
    };
}

function writeStoredUiPrefs(prefs: OsmatUiPreferences): void {
  cachedHapticsEnabled = prefs.notifications.haptics;
  setCachedHapticsEnabled(prefs.notifications.haptics);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    window.localStorage.removeItem(LEGACY_GATEWAY_LOCALE_KEY);
  } catch { /* ignore */ }
}

export function createUiPrefsPersister(debounceMs: number = PREFS_DEBOUNCE_MS) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingSnapshot: OsmatUiPreferences | null = null;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    cancelTimer();
    const snapshot = pendingSnapshot;
    if (!snapshot) return;
    pendingSnapshot = null;
    writeStoredUiPrefs(snapshot);
  };

  const persistImmediate = (prefs: OsmatUiPreferences) => {
    cancelTimer();
    pendingSnapshot = null;
    writeStoredUiPrefs(prefs);
  };

  const persistDebounced = (prefs: OsmatUiPreferences) => {
    pendingSnapshot = prefs;
    cancelTimer();
    timer = setTimeout(() => {
      timer = null;
      const snapshot = pendingSnapshot;
      if (!snapshot) return;
      pendingSnapshot = null;
      writeStoredUiPrefs(snapshot);
    }, debounceMs);
  };

  const bindLifecycleFlush = (): (() => void) => {
    if (typeof window === 'undefined') return flush;
    const handleFlush = () => flush();
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flush();
      }
    };
    window.addEventListener('pagehide', handleFlush);
    window.addEventListener('beforeunload', handleFlush);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      window.removeEventListener('pagehide', handleFlush);
      window.removeEventListener('beforeunload', handleFlush);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      flush();
    };
  };

  return { persistImmediate, persistDebounced, flush, bindLifecycleFlush };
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
export function computeEffectiveGlassBlurPx(bg: Pick<OsmatUiPreferences['background'], 'acrylicBlurPx' | 'glassAlpha' | 'veilPct'>): number {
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
  root.dataset.pureBlack = prefs.pureBlack && prefs.background.mode === 'none' ? 'true' : 'false';
  root.dataset.hasBackdrop = prefs.background.mode !== 'none' ? 'true' : 'false';
  root.dataset.backdropKind = prefs.background.mode;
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

/* IndexedDB Media Blob Storage for Custom Image / Video Wallpapers */
function openMediaDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCustomBackdropBlob(blob: Blob): Promise<void> {
  const db = await openMediaDb();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      db.close();
      if (err !== undefined) reject(err);
      else resolve();
    };
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.oncomplete = () => finish();
    tx.onerror = () => finish(tx.error ?? new Error('IDB transaction error'));
    tx.onabort = () => finish(tx.error ?? new Error('IDB transaction aborted'));
    tx.objectStore(IDB_STORE).put(blob, IDB_KEY);
  });
}

export async function loadCustomBackdropBlob(): Promise<Blob | null> {
  try {
    const db = await openMediaDb();
    return await new Promise<Blob | null>((resolve) => {
      let settled = false;
      const finish = (val: Blob | null) => {
        if (settled) return;
        settled = true;
        db.close();
        resolve(val);
      };
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => finish((req.result as Blob | undefined) ?? null);
      req.onerror = () => finish(null);
      tx.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    });
  } catch {
    return null;
  }
}

export async function clearCustomBackdropBlob(): Promise<void> {
  try {
    const db = await openMediaDb();
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        db.close();
        resolve();
      };
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
      tx.objectStore(IDB_STORE).delete(IDB_KEY);
    });
  } catch { /* ignore */ }
}

/* Notification, Haptics & Remote Push helpers re-exported from ./notificationsBridge.ts */

export function useUiPreferences(themeMode: OsmatThemeMode = 'light') {
  const [prefs, setPrefs] = useState<OsmatUiPreferences>(readStoredUiPrefs);
  const [customMediaObjectUrl, setCustomMediaObjectUrlState] = useState<string>('');
  const latestPrefsRef = useRef<OsmatUiPreferences>(prefs);
  latestPrefsRef.current = prefs;
  const persisterRef = useRef<ReturnType<typeof createUiPrefsPersister> | null>(null);
  if (!persisterRef.current) {
    persisterRef.current = createUiPrefsPersister(PREFS_DEBOUNCE_MS);
  }
  const currentObjectUrlRef = useRef<string>('');
  const loadSeqRef = useRef<number>(0);

  const flushPendingUiPrefs = useCallback(() => {
    persisterRef.current?.flush();
  }, []);

  const updateUiPrefs = useCallback<UpdateUiPrefsFn>((updater, options) => {
    const next = updater(latestPrefsRef.current);
    if (Object.is(next, latestPrefsRef.current)) return;
    latestPrefsRef.current = next;
    setPrefs(next);
    if (options?.debounce) {
      persisterRef.current?.persistDebounced(next);
    } else {
      persisterRef.current?.persistImmediate(next);
    }
  }, []);

  const setCustomMediaObjectUrl = useCallback((nextUrl: string) => {
    loadSeqRef.current += 1;
    if (currentObjectUrlRef.current && currentObjectUrlRef.current !== nextUrl) {
      URL.revokeObjectURL(currentObjectUrlRef.current);
    }
    currentObjectUrlRef.current = nextUrl;
    setCustomMediaObjectUrlState(nextUrl);
  }, []);

  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const qLang = params.get('lang');
      const qSurface = params.get('surface');
      const qPreset = params.get('bg') as DynamicPresetId | null;
      const qAlpha = params.get('alpha');
      if (qLang === 'en' || qLang === 'zh' || qSurface === 'acrylic' || qSurface === 'liquid' || qSurface === 'solid' || qPreset || qAlpha) {
        updateUiPrefs((prev) => {
          let next: OsmatUiPreferences = {
            ...prev,
            ...(qLang === 'en' || qLang === 'zh' ? { locale: qLang } : {}),
          };
          if (qSurface === 'acrylic' || qSurface === 'liquid' || qSurface === 'solid') {
            next = applySurfaceMaterialChoice(next, qSurface);
          }
          if (qPreset && ['aurora', 'bokeh', 'ocean', 'sunset', 'prism', 'emerald'].includes(qPreset)) {
            next = { ...next, background: { ...next.background, mode: 'preset', preset: qPreset } };
          }
          if (qAlpha !== null && !Number.isNaN(Number(qAlpha))) {
            next = {
              ...next,
              background: { ...next.background, glassAlpha: Math.min(0.96, Math.max(0.04, Number(qAlpha))) },
            };
          }
          return next;
        });
      }
    } catch { /* ignore */ }
  }, [updateUiPrefs]);

  useEffect(() => {
    applyOsmatTheme(themeMode);
    applyUiPrefsToDom(prefs);
  }, [prefs, themeMode]);

  useEffect(() => persisterRef.current?.bindLifecycleFlush(), []);

  useEffect(() => {
    if (prefs.background.mode === 'media' && prefs.background.hasStoredBlob) {
      if (currentObjectUrlRef.current) return;
      const seq = ++loadSeqRef.current;
      void loadCustomBackdropBlob().then((blob) => {
        if (seq !== loadSeqRef.current) return;
        if (!blob) {
          if (!isValidExternalMediaUrl(prefs.background.mediaExternalUrl)) {
            updateUiPrefs((prev) =>
              prev.background.mode === 'media' && prev.background.hasStoredBlob
                ? {
                    ...prev,
                    background: {
                      ...prev.background,
                      mode: 'none',
                      hasStoredBlob: false,
                      mediaKind: null,
                      glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
                    },
                  }
                : prev,
            );
          }
          return;
        }
        const created = URL.createObjectURL(blob);
        if (currentObjectUrlRef.current && currentObjectUrlRef.current !== created) {
          URL.revokeObjectURL(currentObjectUrlRef.current);
        }
        currentObjectUrlRef.current = created;
        setCustomMediaObjectUrlState(created);
      });
    } else if (currentObjectUrlRef.current) {
      setCustomMediaObjectUrl('');
    }
  }, [prefs.background.mode, prefs.background.hasStoredBlob, prefs.background.mediaExternalUrl, setCustomMediaObjectUrl, updateUiPrefs]);

  useEffect(
    () => () => {
      loadSeqRef.current += 1;
      if (currentObjectUrlRef.current) {
        URL.revokeObjectURL(currentObjectUrlRef.current);
        currentObjectUrlRef.current = '';
      }
    },
    [],
  );

  const resetAppearance = useCallback(async () => {
    await clearCustomBackdropBlob();
    setCustomMediaObjectUrl('');
    updateUiPrefs((prev) => ({
      ...prev,
      surfaceStyle: DEFAULT_UI_PREFS.surfaceStyle,
      accent: 'osmanthus',
      paletteVer: CURRENT_PALETTE_VER,
      pureBlack: false,
      textSize: 'default',
      background: { ...DEFAULT_UI_PREFS.background },
      chat: { ...prev.chat, zoomPct: 100 },
    }));
  }, [setCustomMediaObjectUrl, updateUiPrefs]);

  return { prefs, updateUiPrefs, flushPendingUiPrefs, resetAppearance, customMediaObjectUrl, setCustomMediaObjectUrl };
}
