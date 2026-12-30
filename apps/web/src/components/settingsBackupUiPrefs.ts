/**
 * Pure UI preference backup sanitization, URL credential redaction, and typed merge/replace restore helpers.
 * Extracted from `SettingsBackupCard.tsx` to keep every module focused and well under the 800-line ceiling.
 * Author: Tanner
 */
import {
  hasRedactedPlaceholder,
  isPlainRecord,
  REDACTED_SECRET_PLACEHOLDER,
  redactUrlSecrets,
  resolveRedactedUrl,
  type ConfigRestoreMode as RestoreMode,
} from '@osmat/protocol';
import { validateNtfyServerUrl } from '../state/notificationValidation';
import {
  CURRENT_CHAT_SCHEMA_VER,
  CURRENT_GLASS_SCHEMA_VER,
  CURRENT_NOTIF_SCHEMA_VER,
  CURRENT_PALETTE_VER,
  DEFAULT_UI_PREFS,
  type AccentPresetId,
  type BackgroundMode,
  type OsmatBackgroundPrefs,
  type OsmatUiPreferences,
  type SurfaceMaterialStyle,
  type TextScaleStop,
} from '../state/uiPreferences';
import { ACCENT_PALETTES, isValidExternalMediaUrl } from '../state/uiPrefsAppearance';
import {
  emitUiPrefSanitizeWarning,
  isLegacyDefaultGlassAppearance,
  normalizeMediaRevision,
  sanitizeBackgroundPrefs,
  sanitizeChatUiPrefs,
  sanitizeCrossDevicePrefs,
  sanitizeNotificationPrefs,
  VALID_BG_MODES,
} from '../state/uiPrefsSanitize';
import { sanitizeShortcutKeybindings } from '../utils/shortcutKeybindings';

export { redactUrlSecrets, resolveRedactedUrl };

const VALID_SURFACE_STYLES = new Set<SurfaceMaterialStyle>(['solid', 'acrylic', 'liquid']);
const VALID_TEXT_SIZES = new Set<TextScaleStop>(['small', 'default', 'large', 'largest']);

function resolveNormalizedNtfyTarget(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const candidate = raw.trim() ? raw : DEFAULT_UI_PREFS.notifications.ntfyServer;
  const checked = validateNtfyServerUrl(candidate);
  if (!checked.ok) return null;
  try {
    const parsed = new URL(checked.normalizedUrl);
    const normalizedPath = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    return null;
  }
}

/**
 * Produces a portable declarative snapshot of client UI preferences:
 * - Excludes IndexedDB wallpaper blobs (`hasStoredBlob: false`, `mediaRevision: ''`)
 * - Redacts `notifications.ntfyToken` and embedded URL credentials unless `includeSecrets` is explicitly true
 * - Includes sanitized custom `keybindings`
 */
export function sanitizeUiPrefsForBackup(
  prefs: OsmatUiPreferences,
  includeSecrets: boolean,
): Record<string, unknown> {
  const sanitizedMediaUrl = redactUrlSecrets(prefs.background.mediaExternalUrl ?? '', includeSecrets);
  const hasExternalUrl = Boolean(sanitizedMediaUrl.trim());
  const background = {
    ...prefs.background,
    mediaExternalUrl: sanitizedMediaUrl,
    hasStoredBlob: false,
    mediaRevision: '',
    ...(prefs.background.mode === 'media' && !hasExternalUrl
      ? { mode: 'none' as const, mediaKind: null }
      : {}),
  };
  const rawToken = (prefs.notifications.ntfyToken ?? '').trim();
  const notifications = {
    ...prefs.notifications,
    ntfyServer: redactUrlSecrets(prefs.notifications.ntfyServer ?? '', includeSecrets),
    ntfyToken: !rawToken ? '' : includeSecrets ? rawToken : REDACTED_SECRET_PLACEHOLDER,
  };
  return {
    locale: prefs.locale,
    surfaceStyle: prefs.surfaceStyle,
    accent: prefs.accent,
    paletteVer: prefs.paletteVer,
    pureBlack: prefs.pureBlack,
    textSize: prefs.textSize,
    background,
    notifications,
    chat: { ...prefs.chat },
    ...(prefs.crossDevice ? { crossDevice: { ...prefs.crossDevice } } : {}),
    keybindings: sanitizeShortcutKeybindings(prefs.keybindings),
  };
}

/**
 * Applies validated `uiPreferences` from a backup bundle onto current client preferences.
 * Enforces typed per-field sanitization, redacted URL resolution, origin-bound `ntfyToken` inheritance,
 * local IndexedDB wallpaper preservation on partial merge, schema upgrades, and shortcut keybinding sync.
 */
export function mergeRestoredUiPrefs(
  prev: OsmatUiPreferences,
  incoming: Record<string, unknown>,
  mode: RestoreMode,
): OsmatUiPreferences {
  const base = mode === 'replace' ? DEFAULT_UI_PREFS : prev;
  const invalidPaths: string[] = [];
  const onInvalid = (path: string) => {
    invalidPaths.push(path);
  };
  const rawBg = isPlainRecord(incoming.background) ? incoming.background : {};
  const rawNotif = isPlainRecord(incoming.notifications) ? incoming.notifications : {};

  let surfaceStyle: SurfaceMaterialStyle = base.surfaceStyle;
  if (typeof incoming.surfaceStyle === 'string' && VALID_SURFACE_STYLES.has(incoming.surfaceStyle as SurfaceMaterialStyle)) {
    surfaceStyle = incoming.surfaceStyle as SurfaceMaterialStyle;
  } else if (incoming.surfaceStyle !== undefined) {
    onInvalid('surfaceStyle');
  }
  const fallbackGlassSchemaVer = base.background.glassSchemaVer ?? CURRENT_GLASS_SCHEMA_VER;
  const oldDefault = isLegacyDefaultGlassAppearance(rawBg, surfaceStyle, base.background, fallbackGlassSchemaVer);
  if (oldDefault) {
    surfaceStyle = 'solid';
  }

  // Background external URL & local IndexedDB blob preservation
  const hasLocalBlob =
    mode === 'merge' &&
    prev.background.mode === 'media' &&
    prev.background.hasStoredBlob === true;
  const incomingOverridesBgMode =
    typeof rawBg.mode === 'string' &&
    VALID_BG_MODES.has(rawBg.mode as BackgroundMode) &&
    rawBg.mode !== 'media';
  const incomingOverridesMediaUrl = typeof rawBg.mediaExternalUrl === 'string';
  const preserveLocalBlob = hasLocalBlob && !incomingOverridesBgMode && !incomingOverridesMediaUrl;

  let resolvedMediaUrl = isValidExternalMediaUrl(base.background.mediaExternalUrl)
    ? base.background.mediaExternalUrl.trim()
    : '';
  if (typeof rawBg.mediaExternalUrl === 'string') {
    if (hasRedactedPlaceholder(rawBg.mediaExternalUrl)) {
      const resolved = resolveRedactedUrl(rawBg.mediaExternalUrl, prev.background.mediaExternalUrl, mode);
      resolvedMediaUrl = resolved.ok && isValidExternalMediaUrl(resolved.value) ? resolved.value.trim() : '';
    } else if (!rawBg.mediaExternalUrl.trim()) {
      resolvedMediaUrl = '';
    } else if (isValidExternalMediaUrl(rawBg.mediaExternalUrl)) {
      resolvedMediaUrl = rawBg.mediaExternalUrl.trim();
    } else {
      onInvalid('background.mediaExternalUrl');
    }
  } else if (rawBg.mediaExternalUrl !== undefined) {
    onInvalid('background.mediaExternalUrl');
  }

  const bgInput = isPlainRecord(incoming.background)
    ? { ...incoming.background, mediaExternalUrl: undefined, hasStoredBlob: undefined, mediaRevision: undefined }
    : incoming.background;
  const sanitizedBg = sanitizeBackgroundPrefs(bgInput, base.background, {
    currentSchemaVer: CURRENT_GLASS_SCHEMA_VER,
    fallbackSchemaVer: fallbackGlassSchemaVer,
    applySchemaMigrations: true,
    forceModeNone: oldDefault,
    surfaceStyle,
    migrationDefaults: DEFAULT_UI_PREFS.background,
    onInvalid,
  });
  const safeBgMode: BackgroundMode =
    sanitizedBg.mode === 'media' && !resolvedMediaUrl && !preserveLocalBlob ? 'none' : sanitizedBg.mode;
  const safeMediaKind: OsmatBackgroundPrefs['mediaKind'] =
    sanitizedBg.mode === 'media' && safeBgMode === 'none'
      ? null
      : preserveLocalBlob
        ? prev.background.mediaKind
        : sanitizedBg.mediaKind;

  const background: OsmatBackgroundPrefs = {
    ...sanitizedBg,
    mode: safeBgMode,
    mediaKind: safeMediaKind,
    mediaExternalUrl: preserveLocalBlob ? '' : resolvedMediaUrl,
    hasStoredBlob: preserveLocalBlob,
    mediaRevision: preserveLocalBlob ? normalizeMediaRevision(prev.background.mediaRevision) : '',
  };

  // Notification ntfyServer & origin-bound ntfyToken sanitization
  const baseServerChecked = validateNtfyServerUrl(base.notifications.ntfyServer);
  let resolvedNtfyServer = baseServerChecked.ok ? base.notifications.ntfyServer : DEFAULT_UI_PREFS.notifications.ntfyServer;
  let incomingServerFailed = false;

  if (rawNotif.ntfyServer !== undefined) {
    if (typeof rawNotif.ntfyServer !== 'string') {
      incomingServerFailed = true;
      onInvalid('notifications.ntfyServer');
    } else if (hasRedactedPlaceholder(rawNotif.ntfyServer)) {
      const resolved = resolveRedactedUrl(rawNotif.ntfyServer, prev.notifications.ntfyServer, mode);
      if (resolved.ok) {
        const validated = validateNtfyServerUrl(resolved.value);
        if (validated.ok) {
          resolvedNtfyServer = validated.normalizedUrl;
        } else {
          resolvedNtfyServer = '';
          incomingServerFailed = true;
        }
      } else {
        resolvedNtfyServer = '';
        incomingServerFailed = true;
      }
    } else if (!rawNotif.ntfyServer.trim()) {
      resolvedNtfyServer = '';
    } else {
      const validated = validateNtfyServerUrl(rawNotif.ntfyServer);
      if (validated.ok) {
        resolvedNtfyServer = validated.normalizedUrl;
      } else {
        incomingServerFailed = true;
        onInvalid('notifications.ntfyServer');
      }
    }
  }

  const incomingToken = typeof rawNotif.ntfyToken === 'string' ? rawNotif.ntfyToken.trim() : '';
  const isRedactedToken = !incomingToken || hasRedactedPlaceholder(incomingToken);
  let resolvedNtfyToken = '';
  if (!isRedactedToken) {
    resolvedNtfyToken = incomingToken;
  } else if (mode === 'merge' && !incomingServerFailed) {
    const prevTarget = resolveNormalizedNtfyTarget(prev.notifications.ntfyServer);
    const nextTarget = resolveNormalizedNtfyTarget(resolvedNtfyServer);
    if (prevTarget !== null && nextTarget !== null && prevTarget === nextTarget) {
      resolvedNtfyToken = prev.notifications.ntfyToken;
    }
  }

  const notifInput = isPlainRecord(incoming.notifications)
    ? { ...incoming.notifications, ntfyServer: resolvedNtfyServer, ntfyToken: resolvedNtfyToken }
    : incoming.notifications;
  const sanitizedNotif = sanitizeNotificationPrefs(notifInput, base.notifications, CURRENT_NOTIF_SCHEMA_VER, {
    fallbackSchemaVer: base.notifications.notifSchemaVer ?? CURRENT_NOTIF_SCHEMA_VER,
    onInvalid,
  });
  const notifications = {
    ...sanitizedNotif,
    ntfyServer: resolvedNtfyServer,
    ntfyToken: resolvedNtfyToken,
  };

  // Chat preferences sanitization (covers both native Osmat & remote AgentHub shared prefs)
  const chat = sanitizeChatUiPrefs(incoming.chat, base.chat, CURRENT_CHAT_SCHEMA_VER, {
    fallbackSchemaVer: base.chat.chatSchemaVer ?? CURRENT_CHAT_SCHEMA_VER,
    onInvalid,
  });

  // Cross-device preferences sanitization
  const baseCross = base.crossDevice ?? DEFAULT_UI_PREFS.crossDevice!;
  const crossDevice = sanitizeCrossDevicePrefs(incoming.crossDevice, baseCross, onInvalid);

  // Shortcut keybindings sanitization & merge/replace semantics
  const baseKeybindings = sanitizeShortcutKeybindings(base.keybindings);
  let keybindings = baseKeybindings;
  if (incoming.keybindings !== undefined) {
    if (isPlainRecord(incoming.keybindings)) {
      const incomingKeybindings = sanitizeShortcutKeybindings(incoming.keybindings);
      keybindings =
        mode === 'replace'
          ? incomingKeybindings
          : sanitizeShortcutKeybindings({ ...baseKeybindings, ...incomingKeybindings });
    } else {
      onInvalid('keybindings');
    }
  }

  const explicitPaletteVer =
    typeof incoming.paletteVer === 'number' && Number.isFinite(incoming.paletteVer)
      ? incoming.paletteVer
      : undefined;
  let accent: AccentPresetId = base.accent;
  if (typeof incoming.accent === 'string' && Object.prototype.hasOwnProperty.call(ACCENT_PALETTES, incoming.accent)) {
    accent = incoming.accent as AccentPresetId;
  } else if (incoming.accent !== undefined) {
    onInvalid('accent');
  }
  const accentSchemaVer =
    incoming.accent !== undefined
      ? (explicitPaletteVer ?? (base.paletteVer ?? CURRENT_PALETTE_VER))
      : (base.paletteVer ?? CURRENT_PALETTE_VER);
  if (accentSchemaVer < CURRENT_PALETTE_VER && accent === 'forest') {
    accent = 'osmanthus';
  }

  let pureBlack = base.pureBlack;
  if (typeof incoming.pureBlack === 'boolean') {
    pureBlack = incoming.pureBlack;
  } else if (incoming.pureBlack !== undefined) {
    onInvalid('pureBlack');
  }

  let textSize: TextScaleStop = base.textSize;
  if (typeof incoming.textSize === 'string' && VALID_TEXT_SIZES.has(incoming.textSize as TextScaleStop)) {
    textSize = incoming.textSize as TextScaleStop;
  } else if (incoming.textSize !== undefined) {
    onInvalid('textSize');
  }

  let locale = base.locale;
  if (incoming.locale === 'zh' || incoming.locale === 'en') {
    locale = incoming.locale;
  } else if (incoming.locale !== undefined) {
    onInvalid('locale');
  }

  emitUiPrefSanitizeWarning(invalidPaths, 'backup');

  return {
    locale,
    surfaceStyle,
    accent,
    paletteVer: CURRENT_PALETTE_VER,
    pureBlack,
    textSize,
    background,
    notifications,
    chat,
    crossDevice,
    keybindings,
  };
}
