/**
 * Osmat Preference Leaf Sanitization (`uiPrefsSanitize.ts`).
 * Shared pure leaf sanitizers for both startup hydration (`readStoredUiPrefs`) and
 * backup restore (`mergeRestoredUiPrefs`) so single-field corruption falls back per field.
 * Author: Tanner
 */
import { parseContextPolicy } from '@osmat/protocol';
import { isPlainObject } from '../utils/useDocumentMetadata';
import { isValidExternalMediaUrl } from './uiPrefsAppearance';
import type {
  BackdropStrengthKind,
  BackgroundMode,
  DynamicPresetId,
  MotionSpeedKind,
  OsmatBackgroundPrefs,
  OsmatChatUiPrefs,
  OsmatCrossDevicePrefs,
  OsmatNotificationPrefs,
  SurfaceMaterialStyle,
} from './uiPreferences';

export type UiPrefInvalidLeafReporter = (path: string) => void;

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const QUIET_HOUR_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const VALID_BG_MODES = new Set<BackgroundMode>(['default', 'none', 'preset', 'diy', 'media']);
const VALID_DYNAMIC_PRESETS = new Set<DynamicPresetId>(['aurora', 'bokeh', 'ocean', 'sunset', 'prism', 'emerald']);
const VALID_MOTION_SPEEDS = new Set<MotionSpeedKind>(['paused', 'calm', 'vivid']);
const VALID_STRENGTHS = new Set<BackdropStrengthKind>(['faint', 'medium', 'strong']);

export function emitUiPrefSanitizeWarning(invalidPaths: readonly string[], source: 'boot' | 'backup' = 'boot'): void {
  if (invalidPaths.length === 0) return;
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(`[osmat:ui-prefs:${source}] Sanitized invalid preference leaves: ${invalidPaths.join(', ')}`);
  }
}

function createScopedReporter(onInvalid?: UiPrefInvalidLeafReporter): {
  report: UiPrefInvalidLeafReporter;
  flush: () => void;
} {
  if (onInvalid) {
    return { report: onInvalid, flush: () => {} };
  }
  const issues: string[] = [];
  return {
    report: (path: string) => {
      issues.push(path);
    },
    flush: () => emitUiPrefSanitizeWarning(issues),
  };
}

function pickBoolean(
  value: unknown,
  fallback: boolean,
  path: string,
  report: UiPrefInvalidLeafReporter,
): boolean {
  if (typeof value === 'boolean') return value;
  if (value !== undefined) report(path);
  return fallback;
}

function pickString(
  value: unknown,
  fallback: string,
  path: string,
  report: UiPrefInvalidLeafReporter,
): string {
  if (typeof value === 'string') return value;
  if (value !== undefined) report(path);
  return fallback;
}

function pickEnum<T extends string>(
  value: unknown,
  validSet: ReadonlySet<T>,
  fallback: T,
  path: string,
  report: UiPrefInvalidLeafReporter,
): T {
  if (typeof value === 'string' && validSet.has(value as T)) return value as T;
  if (value !== undefined) report(path);
  return fallback;
}

function clampFiniteNumber(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
  path?: string,
  onInvalid?: UiPrefInvalidLeafReporter,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    if (value !== undefined && path && onInvalid) onInvalid(path);
    return fallback;
  }
  const clamped = Math.min(max, Math.max(min, value));
  if (clamped !== value && path && onInvalid) onInvalid(path);
  return clamped;
}

export function sanitizeHexColor(
  value: unknown,
  fallback: string,
  path?: string,
  onInvalid?: UiPrefInvalidLeafReporter,
): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (HEX_COLOR_RE.test(trimmed)) return trimmed;
  }
  if (value !== undefined && path && onInvalid) onInvalid(path);
  return fallback;
}

export function sanitizeQuietHour(
  value: unknown,
  fallback: string,
  path?: string,
  onInvalid?: UiPrefInvalidLeafReporter,
): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (QUIET_HOUR_RE.test(trimmed)) return trimmed;
  }
  if (value !== undefined && path && onInvalid) onInvalid(path);
  return fallback;
}

export function normalizeMediaRevision(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return String(Math.floor(raw));
  }
  return '';
}

function pickSchemaVersion(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export interface SanitizeBackgroundOptions {
  currentSchemaVer?: number;
  fallbackSchemaVer?: number;
  applySchemaMigrations?: boolean;
  forceModeNone?: boolean;
  surfaceStyle?: SurfaceMaterialStyle;
  migrationDefaults?: Pick<OsmatBackgroundPrefs, 'glassAlpha' | 'acrylicBlurPx'>;
  onInvalid?: UiPrefInvalidLeafReporter;
}

export function isLegacyDefaultGlassAppearance(
  rawBg: Record<string, unknown>,
  surfaceStyle: SurfaceMaterialStyle,
  defaults: Pick<OsmatBackgroundPrefs, 'mode' | 'glassAlpha' | 'acrylicBlurPx' | 'veilPct' | 'specularPct'>,
  fallbackSchemaVer = 0,
): boolean {
  const schemaVer = pickSchemaVersion(rawBg.glassSchemaVer, fallbackSchemaVer);
  return (
    schemaVer < 7 &&
    (rawBg.mode ?? defaults.mode) === 'default' &&
    surfaceStyle === 'acrylic' &&
    (rawBg.glassAlpha ?? defaults.glassAlpha) === 0.72 &&
    (rawBg.acrylicBlurPx ?? defaults.acrylicBlurPx) === 22 &&
    (rawBg.veilPct ?? defaults.veilPct) === 14 &&
    (rawBg.specularPct ?? defaults.specularPct) === 64
  );
}

export function sanitizeBackgroundPrefs(
  raw: unknown,
  defaults: OsmatBackgroundPrefs,
  options: SanitizeBackgroundOptions = {},
): OsmatBackgroundPrefs {
  const { report, flush } = createScopedReporter(options.onInvalid);
  const currentSchemaVer = options.currentSchemaVer ?? 7;
  const surfaceStyle = options.surfaceStyle ?? 'solid';
  const migrationDefaults = options.migrationDefaults ?? defaults;
  const isObj = isPlainObject(raw);
  if (raw !== undefined && !isObj) report('background');
  const src: Record<string, unknown> = isObj ? raw : {};

  const schemaVer = pickSchemaVersion(src.glassSchemaVer, options.fallbackSchemaVer ?? 0);
  const mode: BackgroundMode = options.forceModeNone
    ? 'none'
    : pickEnum(src.mode, VALID_BG_MODES, defaults.mode, 'background.mode', report);

  const clampedAlpha = clampFiniteNumber(
    src.glassAlpha,
    0,
    1,
    defaults.glassAlpha,
    'background.glassAlpha',
    report,
  );
  const glassAlpha =
    options.applySchemaMigrations &&
    (schemaVer < 2 || (schemaVer < 6 && surfaceStyle !== 'solid' && clampedAlpha < 0.56))
      ? migrationDefaults.glassAlpha
      : clampedAlpha;

  const clampedBlur = clampFiniteNumber(
    src.acrylicBlurPx,
    0,
    48,
    defaults.acrylicBlurPx,
    'background.acrylicBlurPx',
    report,
  );
  const acrylicBlurPx =
    options.applySchemaMigrations &&
    schemaVer < 6 &&
    surfaceStyle !== 'solid' &&
    (typeof src.acrylicBlurPx !== 'number' || !Number.isFinite(src.acrylicBlurPx) || src.acrylicBlurPx < 18)
      ? (surfaceStyle === 'liquid' ? 20 : migrationDefaults.acrylicBlurPx)
      : clampedBlur;

  const specularPct = clampFiniteNumber(
    src.specularPct,
    0,
    100,
    defaults.specularPct,
    'background.specularPct',
    report,
  );
  const veilPct = clampFiniteNumber(
    src.veilPct,
    0,
    75,
    defaults.veilPct,
    'background.veilPct',
    report,
  );

  let mediaKind: OsmatBackgroundPrefs['mediaKind'] = defaults.mediaKind;
  if (src.mediaKind === 'image' || src.mediaKind === 'video' || src.mediaKind === null) {
    mediaKind = src.mediaKind;
  } else if (src.mediaKind !== undefined) {
    report('background.mediaKind');
  }

  let mediaExternalUrl = '';
  if (typeof src.mediaExternalUrl === 'string') {
    const trimmed = src.mediaExternalUrl.trim();
    if (!trimmed) {
      mediaExternalUrl = '';
    } else if (isValidExternalMediaUrl(trimmed)) {
      mediaExternalUrl = trimmed;
    } else {
      report('background.mediaExternalUrl');
    }
  } else if (src.mediaExternalUrl !== undefined) {
    report('background.mediaExternalUrl');
  }

  const rawHasStoredBlob = pickBoolean(
    src.hasStoredBlob,
    defaults.hasStoredBlob,
    'background.hasStoredBlob',
    report,
  );
  const hasStoredBlob = rawHasStoredBlob && (mode === 'media' || mediaKind !== null);

  let mediaRevision = '';
  if (src.mediaRevision !== undefined) {
    if (typeof src.mediaRevision === 'string' || (typeof src.mediaRevision === 'number' && Number.isFinite(src.mediaRevision) && src.mediaRevision >= 0)) {
      mediaRevision = normalizeMediaRevision(src.mediaRevision);
    } else {
      report('background.mediaRevision');
    }
  }

  const result: OsmatBackgroundPrefs = {
    mode,
    preset: pickEnum(src.preset, VALID_DYNAMIC_PRESETS, defaults.preset, 'background.preset', report),
    diyColorA: sanitizeHexColor(src.diyColorA, defaults.diyColorA, 'background.diyColorA', report),
    diyColorB: sanitizeHexColor(src.diyColorB, defaults.diyColorB, 'background.diyColorB', report),
    diyColorC: sanitizeHexColor(src.diyColorC, defaults.diyColorC, 'background.diyColorC', report),
    motionSpeed: pickEnum(src.motionSpeed, VALID_MOTION_SPEEDS, defaults.motionSpeed, 'background.motionSpeed', report),
    strength: pickEnum(src.strength, VALID_STRENGTHS, defaults.strength, 'background.strength', report),
    acrylicBlurPx,
    glassAlpha,
    specularPct,
    veilPct,
    glassSchemaVer: currentSchemaVer,
    mediaKind,
    mediaExternalUrl,
    hasStoredBlob,
    mediaRevision,
  };
  flush();
  return result;
}

export function sanitizeCrossDevicePrefs(
  raw: unknown,
  defaults: OsmatCrossDevicePrefs,
  onInvalid?: UiPrefInvalidLeafReporter,
): OsmatCrossDevicePrefs {
  const { report, flush } = createScopedReporter(onInvalid);
  const isObj = isPlainObject(raw);
  if (raw !== undefined && !isObj) report('crossDevice');
  const src: Record<string, unknown> = isObj ? raw : {};

  const result: OsmatCrossDevicePrefs = {
    enablePcControlTools: pickBoolean(
      src.enablePcControlTools,
      defaults.enablePcControlTools,
      'crossDevice.enablePcControlTools',
      report,
    ),
    enablePhoneControlTools: pickBoolean(
      src.enablePhoneControlTools,
      defaults.enablePhoneControlTools,
      'crossDevice.enablePhoneControlTools',
      report,
    ),
    allowRemoteDeviceControl: pickBoolean(
      src.allowRemoteDeviceControl,
      defaults.allowRemoteDeviceControl,
      'crossDevice.allowRemoteDeviceControl',
      report,
    ),
    reuseRunnerForRemoteControl: pickBoolean(
      src.reuseRunnerForRemoteControl,
      defaults.reuseRunnerForRemoteControl,
      'crossDevice.reuseRunnerForRemoteControl',
      report,
    ),
  };
  flush();
  return result;
}

export interface SanitizeLeafSectionOptions {
  fallbackSchemaVer?: number;
  onInvalid?: UiPrefInvalidLeafReporter;
}

export function sanitizeNotificationPrefs(
  raw: unknown,
  defaults: OsmatNotificationPrefs,
  currentSchemaVer = 2,
  options: SanitizeLeafSectionOptions = {},
): OsmatNotificationPrefs {
  const { report, flush } = createScopedReporter(options.onInvalid);
  const isObj = isPlainObject(raw);
  if (raw !== undefined && !isObj) report('notifications');
  const src: Record<string, unknown> = isObj ? raw : {};
  const prevNotifVer = pickSchemaVersion(src.notifSchemaVer, options.fallbackSchemaVer ?? 0);
  const enabled = pickBoolean(src.enabled, defaults.enabled ?? true, 'notifications.enabled', report);
  const rawNotifyReplies = pickBoolean(src.notifyReplies, defaults.notifyReplies, 'notifications.notifyReplies', report);
  // v2.7.0 (notifSchemaVer v2): migrate legacy installs where `notifyReplies` defaulted to false
  // to WeChat-style heads-up reply alerts while honoring explicit master opt-out (`enabled === false`).
  const notifyReplies = prevNotifVer < currentSchemaVer && enabled !== false ? true : rawNotifyReplies;

  const result: OsmatNotificationPrefs = {
    enabled,
    notifSchemaVer: currentSchemaVer,
    notifyApprovals: pickBoolean(src.notifyApprovals, defaults.notifyApprovals, 'notifications.notifyApprovals', report),
    notifyReplies,
    notifyErrors: pickBoolean(src.notifyErrors, defaults.notifyErrors ?? true, 'notifications.notifyErrors', report),
    soundEnabled: pickBoolean(src.soundEnabled, defaults.soundEnabled ?? true, 'notifications.soundEnabled', report),
    quietHoursEnabled: pickBoolean(
      src.quietHoursEnabled,
      defaults.quietHoursEnabled ?? false,
      'notifications.quietHoursEnabled',
      report,
    ),
    quietHoursStart: sanitizeQuietHour(
      src.quietHoursStart,
      defaults.quietHoursStart ?? '22:00',
      'notifications.quietHoursStart',
      report,
    ),
    quietHoursEnd: sanitizeQuietHour(
      src.quietHoursEnd,
      defaults.quietHoursEnd ?? '08:00',
      'notifications.quietHoursEnd',
      report,
    ),
    inAppBanner: pickBoolean(src.inAppBanner, defaults.inAppBanner, 'notifications.inAppBanner', report),
    haptics: pickBoolean(src.haptics, defaults.haptics, 'notifications.haptics', report),
    fcmEnabled: pickBoolean(src.fcmEnabled, defaults.fcmEnabled, 'notifications.fcmEnabled', report),
    agentHubFcmEnabled: pickBoolean(
      src.agentHubFcmEnabled,
      defaults.agentHubFcmEnabled ?? false,
      'notifications.agentHubFcmEnabled',
      report,
    ),
    smartPcActiveMute: pickBoolean(
      src.smartPcActiveMute,
      defaults.smartPcActiveMute ?? true,
      'notifications.smartPcActiveMute',
      report,
    ),
    ntfyEnabled: pickBoolean(src.ntfyEnabled, defaults.ntfyEnabled, 'notifications.ntfyEnabled', report),
    ntfyServer: pickString(src.ntfyServer, defaults.ntfyServer, 'notifications.ntfyServer', report),
    ntfyTopic: pickString(src.ntfyTopic, defaults.ntfyTopic, 'notifications.ntfyTopic', report),
    ntfyToken: pickString(src.ntfyToken, defaults.ntfyToken, 'notifications.ntfyToken', report),
  };
  flush();
  return result;
}

const MAX_PINNED_MODEL_IDS = 200;

export function sanitizePinnedModelIds(
  raw: unknown,
  fallback: readonly string[] = [],
): string[] {
  const source = Array.isArray(raw) ? raw : fallback;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_PINNED_MODEL_IDS) break;
  }
  return out;
}

export function sanitizeChatUiPrefs(
  raw: unknown,
  defaults: OsmatChatUiPrefs,
  currentSchemaVer = 2,
  options: SanitizeLeafSectionOptions = {},
): OsmatChatUiPrefs {
  const { report, flush } = createScopedReporter(options.onInvalid);
  const isObj = isPlainObject(raw);
  if (raw !== undefined && !isObj) report('chat');
  const src: Record<string, unknown> = isObj ? raw : {};
  const prevChatVer = pickSchemaVersion(src.chatSchemaVer, options.fallbackSchemaVer ?? 0);

  let contextPolicy = defaults.contextPolicy;
  if (src.contextPolicy !== undefined) {
    if (isPlainObject(src.contextPolicy)) {
      const parsedPolicy = parseContextPolicy(src.contextPolicy);
      const hasPolicyFields =
        parsedPolicy.thresholdPct !== undefined || parsedPolicy.keepRecentTurns !== undefined;
      if (hasPolicyFields) {
        contextPolicy = parsedPolicy;
      } else {
        if (Object.keys(src.contextPolicy).length > 0) report('chat.contextPolicy');
        contextPolicy = defaults.contextPolicy;
      }
    } else {
      report('chat.contextPolicy');
      contextPolicy = defaults.contextPolicy;
    }
  }

  let runningSend: OsmatChatUiPrefs['runningSend'] = defaults.runningSend;
  if (src.runningSend === 'steer' || src.runningSend === 'queue') {
    runningSend = src.runningSend;
  } else if (src.runningSend !== undefined) {
    report('chat.runningSend');
  }

  const rawWrapCode: unknown = src.wrapCode;
  let wrapCode: OsmatChatUiPrefs['wrapCode'] = defaults.wrapCode;
  if (rawWrapCode === true || rawWrapCode === 'always') {
    wrapCode = 'always';
  } else if (rawWrapCode === 'never' || rawWrapCode === 'auto') {
    wrapCode = rawWrapCode;
  } else if (rawWrapCode === false) {
    wrapCode = 'auto';
  } else if (rawWrapCode !== undefined) {
    report('chat.wrapCode');
  }

  let zoomPct: OsmatChatUiPrefs['zoomPct'] = defaults.zoomPct;
  if (src.zoomPct === 90 || src.zoomPct === 100 || src.zoomPct === 110) {
    zoomPct = src.zoomPct;
  } else if (src.zoomPct !== undefined) {
    report('chat.zoomPct');
  }

  if (src.pinnedModelIds !== undefined && !Array.isArray(src.pinnedModelIds)) {
    report('chat.pinnedModelIds');
  }

  const result: OsmatChatUiPrefs = {
    ...(contextPolicy !== undefined ? { contextPolicy } : {}),
    syncDrafts: pickBoolean(src.syncDrafts, defaults.syncDrafts ?? false, 'chat.syncDrafts', report),
    runningSend,
    showReasoning:
      prevChatVer < currentSchemaVer
        ? false
        : pickBoolean(src.showReasoning, defaults.showReasoning, 'chat.showReasoning', report),
    chatSchemaVer: currentSchemaVer,
    showToolActivity: pickBoolean(src.showToolActivity, defaults.showToolActivity, 'chat.showToolActivity', report),
    mergeAdjacentTools: pickBoolean(
      src.mergeAdjacentTools,
      defaults.mergeAdjacentTools ?? true,
      'chat.mergeAdjacentTools',
      report,
    ),
    showTimestamps: pickBoolean(src.showTimestamps, defaults.showTimestamps, 'chat.showTimestamps', report),
    wrapCode,
    suggestedReplies: pickBoolean(src.suggestedReplies, defaults.suggestedReplies, 'chat.suggestedReplies', report),
    closeToTray: pickBoolean(src.closeToTray, defaults.closeToTray, 'chat.closeToTray', report),
    zoomPct,
    pinnedModelIds: sanitizePinnedModelIds(src.pinnedModelIds, defaults.pinnedModelIds ?? []),
  };
  flush();
  return result;
}
