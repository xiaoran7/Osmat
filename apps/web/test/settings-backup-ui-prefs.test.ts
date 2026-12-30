/**
 * Unit tests for `settingsBackupUiPrefs` & `validateNtfyServerUrl` backup hardening:
 * - URL credential redaction on export (`ntfyServer`, `mediaExternalUrl`)
 * - Origin+pathname-bound `ntfyToken` inheritance and safe redacted URL restore/fallback
 * - Strict per-field sanitization of malformed `uiPreferences` without NaN or unsafe URLs
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateNtfyServerUrl } from '../src/state/notificationValidation';
import {
  CURRENT_CHAT_SCHEMA_VER,
  CURRENT_GLASS_SCHEMA_VER,
  CURRENT_NOTIF_SCHEMA_VER,
  CURRENT_PALETTE_VER,
  DEFAULT_UI_PREFS,
  readStoredUiPrefs,
  type OsmatUiPreferences,
} from '../src/state/uiPreferences';
import { UI_PREFS_STORAGE_KEY } from '../src/utils/useDocumentMetadata';
import { REDACTED_SECRET_PLACEHOLDER } from '@osmat/protocol';
import { mergeRestoredUiPrefs, sanitizeUiPrefsForBackup } from '../src/components/settingsBackupUiPrefs';

describe('settingsBackupUiPrefs hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it('redacts URL credentials in ntfyServer and mediaExternalUrl on export and preserves raw URLs on opt-in', () => {
    const prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'https://alice:topsecret@cdn.example.test/bg/photo.webp?token=tok_123&size=lg#sig=hmac_99',
      },
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyServer: 'https://ntfyuser:ntfypass@push.example.test/alerts?auth=abc123&fmt=json#token=frag_secret',
        ntfyToken: 'tk_secret_ntfy_999',
      },
    };

    const redacted = sanitizeUiPrefsForBackup(prefs, false);
    const bg = redacted.background as Record<string, unknown>;
    const notif = redacted.notifications as Record<string, unknown>;
    expect(bg.mediaExternalUrl).toBe(
      `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@cdn.example.test/bg/photo.webp?token=${REDACTED_SECRET_PLACEHOLDER}&size=lg#sig=${REDACTED_SECRET_PLACEHOLDER}`,
    );
    expect(notif.ntfyServer).toBe(
      `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@push.example.test/alerts?auth=${REDACTED_SECRET_PLACEHOLDER}&fmt=json#token=${REDACTED_SECRET_PLACEHOLDER}`,
    );
    expect(bg.mode).toBe('media');

    const withSecrets = sanitizeUiPrefsForBackup(prefs, true);
    expect((withSecrets.background as Record<string, unknown>).mediaExternalUrl).toBe(prefs.background.mediaExternalUrl);
    expect((withSecrets.notifications as Record<string, unknown>).ntfyServer).toBe(prefs.notifications.ntfyServer);
  });

  it('enforces origin-bound ntfyToken inheritance and safe redacted URL merge/fallback', () => {
    const current: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'https://alice:secret@cdn.example.test/wall.jpg?token=tok_1',
      },
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyServer: 'https://user:pass@ntfy.example.test/app?auth=sec_1',
        ntfyToken: 'tk_local_secret',
      },
    };

    // 1. Same origin + pathname in merge mode restores both redacted URLs and keeps ntfyToken
    const sameOriginMerged = mergeRestoredUiPrefs(
      current,
      {
        background: {
          mode: 'media',
          mediaKind: 'image',
          mediaExternalUrl: `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@cdn.example.test/wall.jpg?token=${REDACTED_SECRET_PLACEHOLDER}`,
        },
        notifications: {
          ntfyServer: `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@ntfy.example.test/app?auth=${REDACTED_SECRET_PLACEHOLDER}`,
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
      },
      'merge',
    );
    expect(sameOriginMerged.background.mediaExternalUrl).toBe('https://alice:secret@cdn.example.test/wall.jpg?token=tok_1');
    expect(sameOriginMerged.background.mode).toBe('media');
    expect(sameOriginMerged.notifications.ntfyServer).toBe('https://user:pass@ntfy.example.test/app?auth=sec_1');
    expect(sameOriginMerged.notifications.ntfyToken).toBe('tk_local_secret');

    // 2. Cross-origin ntfyServer clears ntfyToken even in merge mode (both [REDACTED] and empty token)
    const crossOriginRedacted = mergeRestoredUiPrefs(
      current,
      {
        notifications: {
          ntfyServer: 'https://attacker.example.test',
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
      },
      'merge',
    );
    expect(crossOriginRedacted.notifications.ntfyServer).toBe('https://attacker.example.test');
    expect(crossOriginRedacted.notifications.ntfyToken).toBe('');

    const crossOriginEmpty = mergeRestoredUiPrefs(
      current,
      {
        notifications: {
          ntfyServer: 'https://attacker.example.test',
          ntfyToken: '',
        },
      },
      'merge',
    );
    expect(crossOriginEmpty.notifications.ntfyToken).toBe('');

    // 3. Mismatched redacted URL clears literal [REDACTED] to "" and resets media mode to 'none'
    const mismatchedRedacted = mergeRestoredUiPrefs(
      current,
      {
        background: {
          mode: 'media',
          mediaKind: 'image',
          mediaExternalUrl: `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@other.example.test/wall.jpg`,
        },
        notifications: {
          ntfyServer: `https://${REDACTED_SECRET_PLACEHOLDER}:${REDACTED_SECRET_PLACEHOLDER}@other.example.test/app`,
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
      },
      'merge',
    );
    expect(mismatchedRedacted.background.mediaExternalUrl).toBe('');
    expect(mismatchedRedacted.background.mode).toBe('none');
    expect(mismatchedRedacted.background.mediaKind).toBeNull();
    expect(mismatchedRedacted.notifications.ntfyServer).toBe('');
    expect(mismatchedRedacted.notifications.ntfyToken).toBe('');

    // 4. Empty prev ntfyServer normalizes against DEFAULT_UI_PREFS.notifications.ntfyServer
    const emptyPrev: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyServer: '',
        ntfyToken: 'tk_default_origin',
      },
    };
    const defaultOriginMerged = mergeRestoredUiPrefs(
      emptyPrev,
      { notifications: { ntfyServer: 'https://ntfy.sh/', ntfyToken: REDACTED_SECRET_PLACEHOLDER } },
      'merge',
    );
    expect(defaultOriginMerged.notifications.ntfyToken).toBe('tk_default_origin');

    // 5. Same origin with different pathname does not inherit ntfyToken, while trailing slash on same pathname matches
    const subpathPrev: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyServer: 'https://ntfy.example.test/team-a',
        ntfyToken: 'tk_team_a_secret',
      },
    };
    const sameOriginDiffPathRedacted = mergeRestoredUiPrefs(
      subpathPrev,
      { notifications: { ntfyServer: 'https://ntfy.example.test/team-b', ntfyToken: REDACTED_SECRET_PLACEHOLDER } },
      'merge',
    );
    expect(sameOriginDiffPathRedacted.notifications.ntfyServer).toBe('https://ntfy.example.test/team-b');
    expect(sameOriginDiffPathRedacted.notifications.ntfyToken).toBe('');

    const sameOriginDiffPathOmitted = mergeRestoredUiPrefs(
      subpathPrev,
      { notifications: { ntfyServer: 'https://ntfy.example.test/team-b' } },
      'merge',
    );
    expect(sameOriginDiffPathOmitted.notifications.ntfyToken).toBe('');

    const samePathTrailingSlash = mergeRestoredUiPrefs(
      subpathPrev,
      { notifications: { ntfyServer: 'https://ntfy.example.test/team-a/', ntfyToken: REDACTED_SECRET_PLACEHOLDER } },
      'merge',
    );
    expect(samePathTrailingSlash.notifications.ntfyServer).toBe('https://ntfy.example.test/team-a');
    expect(samePathTrailingSlash.notifications.ntfyToken).toBe('tk_team_a_secret');

    const samePathQueryTrailingSlash = mergeRestoredUiPrefs(
      subpathPrev,
      { notifications: { ntfyServer: 'https://ntfy.example.test/team-a/?fmt=json' } },
      'merge',
    );
    expect(samePathQueryTrailingSlash.notifications.ntfyToken).toBe('tk_team_a_secret');

    // 6. Replace mode never keeps literal [REDACTED] URLs or local ntfyToken
    const replaced = mergeRestoredUiPrefs(
      current,
      {
        background: {
          mode: 'media',
          mediaKind: 'image',
          mediaExternalUrl: `https://${REDACTED_SECRET_PLACEHOLDER}@cdn.example.test/wall.jpg`,
        },
        notifications: {
          ntfyServer: `https://${REDACTED_SECRET_PLACEHOLDER}@ntfy.example.test/app`,
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
      },
      'replace',
    );
    expect(replaced.background.mediaExternalUrl).toBe('');
    expect(replaced.background.mode).toBe('none');
    expect(replaced.notifications.ntfyServer).toBe('');
    expect(replaced.notifications.ntfyToken).toBe('');
  });

  it('sanitizes malformed uiPreferences fields without NaN or javascript: URLs and guards non-string ntfyServer', () => {
    expect(validateNtfyServerUrl(12345)).toEqual({ ok: false, error: 'INVALID_NTFY_URL' });
    expect(validateNtfyServerUrl(null)).toEqual({ ok: false, error: 'INVALID_NTFY_URL' });

    const current: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyToken: 'tk_local_secret',
      },
    };
    const merged = mergeRestoredUiPrefs(
      current,
      {
        accent: 'invalid-accent',
        pureBlack: 'not-a-bool',
        background: {
          mode: 'media',
          glassAlpha: 'bad-alpha',
          acrylicBlurPx: 120,
          veilPct: -10,
          specularPct: 250,
          mediaExternalUrl: 'javascript:alert(1)',
        },
        notifications: {
          ntfyServer: 12345,
          ntfyToken: REDACTED_SECRET_PLACEHOLDER,
        },
        chat: {
          showReasoning: true,
          showToolActivity: false,
          mergeAdjacentTools: false,
          showTimestamps: true,
          zoomPct: 999,
          wrapCode: 'invalid',
          contextPolicy: { thresholdPct: 75, keepRecentTurns: 8 },
        },
        crossDevice: {
          allowRemoteDeviceControl: 'yes',
          enablePcControlTools: false,
        },
      },
      'merge',
    );

    expect(merged.accent).toBe(DEFAULT_UI_PREFS.accent);
    expect(merged.pureBlack).toBe(false);
    expect(Number.isFinite(merged.background.glassAlpha)).toBe(true);
    expect(merged.background.glassAlpha).toBe(DEFAULT_UI_PREFS.background.glassAlpha);
    expect(merged.background.acrylicBlurPx).toBe(48);
    expect(merged.background.veilPct).toBe(0);
    expect(merged.background.specularPct).toBe(100);
    expect(merged.background.mediaExternalUrl).toBe('');
    expect(merged.background.mode).toBe('none');
    expect(merged.notifications.ntfyServer).toBe(DEFAULT_UI_PREFS.notifications.ntfyServer);
    expect(merged.notifications.ntfyToken).toBe('');
    expect(merged.chat.showReasoning).toBe(true);
    expect(merged.chat.showToolActivity).toBe(false);
    expect(merged.chat.mergeAdjacentTools).toBe(false);
    expect(merged.chat.showTimestamps).toBe(true);
    expect(merged.chat.zoomPct).toBe(100);
    expect(merged.chat.wrapCode).toBe('auto');
    expect(merged.chat.contextPolicy).toEqual({ thresholdPct: 75, keepRecentTurns: 8 });
    expect(merged.crossDevice?.allowRemoteDeviceControl).toBe(false);
    expect(merged.crossDevice?.enablePcControlTools).toBe(false);
  });

  it('exports sanitized keybindings and preserves or merges keybindings across restore modes', () => {
    const current: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      keybindings: {
        'nav-sidebar-search': { binding: ['Mod', 'Shift', 'S'] },
        'chat-find': { enabled: false },
      },
    };

    const exported = sanitizeUiPrefsForBackup(
      {
        ...current,
        keybindings: {
          ...current.keybindings,
          'unknown-id': { binding: ['Mod', 'Q'] },
          'cmdk-toggle': { binding: ['NotAKey' as never] },
        },
      },
      false,
    );
    expect(exported.keybindings).toEqual({
      'nav-sidebar-search': { binding: ['Mod', 'Shift', 'S'] },
      'chat-find': { enabled: false },
    });

    // Partial merge omitting keybindings preserves local custom shortcuts
    const mergedOmitted = mergeRestoredUiPrefs(current, { accent: 'teal' }, 'merge');
    expect(mergedOmitted.keybindings).toEqual(current.keybindings);

    // Partial merge with new shortcut merges cleanly without wiping local shortcuts
    const mergedAdded = mergeRestoredUiPrefs(
      current,
      {
        keybindings: {
          'nav-open-dovet': { binding: ['Alt', '9'] },
          'unknown-shortcut': { binding: ['Mod', 'Shift', 'X'] },
        },
      },
      'merge',
    );
    expect(mergedAdded.keybindings).toEqual({
      'nav-sidebar-search': { binding: ['Mod', 'Shift', 'S'] },
      'nav-open-dovet': { binding: ['Alt', '9'] },
      'chat-find': { enabled: false },
    });

    // Malformed keybindings field in merge mode falls back to local keybindings with warning
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mergedInvalid = mergeRestoredUiPrefs(current, { keybindings: ['bad'] }, 'merge');
    expect(mergedInvalid.keybindings).toEqual(current.keybindings);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('keybindings');

    // Replace mode resets keybindings to sanitized incoming snapshot
    const replaced = mergeRestoredUiPrefs(
      current,
      { keybindings: { 'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] } } },
      'replace',
    );
    expect(replaced.keybindings).toEqual({
      'cmdk-toggle': { binding: ['Mod', 'Shift', 'P'] },
    });
  });

  it('preserves active local IndexedDB wallpaper state on partial merge and clears it on explicit override or replace', () => {
    const withLocalWallpaper: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: '',
        hasStoredBlob: true,
        mediaRevision: 'rev-local-42',
        acrylicBlurPx: 20,
      },
    };

    // 1. Omitted background preserves local IndexedDB wallpaper completely
    const mergedOmittedBg = mergeRestoredUiPrefs(withLocalWallpaper, { accent: 'blue' }, 'merge');
    expect(mergedOmittedBg.background.mode).toBe('media');
    expect(mergedOmittedBg.background.hasStoredBlob).toBe(true);
    expect(mergedOmittedBg.background.mediaRevision).toBe('rev-local-42');
    expect(mergedOmittedBg.background.mediaKind).toBe('image');

    // 2. Partial background update (blur/veil only) preserves local IndexedDB wallpaper
    const mergedBlurOnly = mergeRestoredUiPrefs(
      withLocalWallpaper,
      { background: { acrylicBlurPx: 14, veilPct: 20 } },
      'merge',
    );
    expect(mergedBlurOnly.background.mode).toBe('media');
    expect(mergedBlurOnly.background.hasStoredBlob).toBe(true);
    expect(mergedBlurOnly.background.mediaRevision).toBe('rev-local-42');
    expect(mergedBlurOnly.background.mediaKind).toBe('image');
    expect(mergedBlurOnly.background.acrylicBlurPx).toBe(14);
    expect(mergedBlurOnly.background.veilPct).toBe(20);

    // 2b. Partial background update with conflicting mediaKind only still keeps the local blob's mediaKind
    const mergedVideoKindOnly = mergeRestoredUiPrefs(
      withLocalWallpaper,
      { background: { mediaKind: 'video' } },
      'merge',
    );
    expect(mergedVideoKindOnly.background.mode).toBe('media');
    expect(mergedVideoKindOnly.background.hasStoredBlob).toBe(true);
    expect(mergedVideoKindOnly.background.mediaRevision).toBe('rev-local-42');
    expect(mergedVideoKindOnly.background.mediaKind).toBe('image');
    expect(mergedVideoKindOnly.background.mediaExternalUrl).toBe('');

    const mergedNullKindOnly = mergeRestoredUiPrefs(
      withLocalWallpaper,
      { background: { mediaKind: null } },
      'merge',
    );
    expect(mergedNullKindOnly.background.mode).toBe('media');
    expect(mergedNullKindOnly.background.hasStoredBlob).toBe(true);
    expect(mergedNullKindOnly.background.mediaRevision).toBe('rev-local-42');
    expect(mergedNullKindOnly.background.mediaKind).toBe('image');
    expect(mergedNullKindOnly.background.mediaExternalUrl).toBe('');

    // 3. Explicit mode override clears local IndexedDB wallpaper flags
    const mergedPresetOverride = mergeRestoredUiPrefs(
      withLocalWallpaper,
      { background: { mode: 'preset', preset: 'aurora' } },
      'merge',
    );
    expect(mergedPresetOverride.background.mode).toBe('preset');
    expect(mergedPresetOverride.background.preset).toBe('aurora');
    expect(mergedPresetOverride.background.hasStoredBlob).toBe(false);
    expect(mergedPresetOverride.background.mediaRevision).toBe('');

    // 4. Explicit external media URL override replaces local IndexedDB wallpaper
    const mergedExternalOverride = mergeRestoredUiPrefs(
      withLocalWallpaper,
      {
        background: {
          mode: 'media',
          mediaKind: 'video',
          mediaExternalUrl: 'https://cdn.example.test/loop.mp4',
        },
      },
      'merge',
    );
    expect(mergedExternalOverride.background.mode).toBe('media');
    expect(mergedExternalOverride.background.mediaKind).toBe('video');
    expect(mergedExternalOverride.background.mediaExternalUrl).toBe('https://cdn.example.test/loop.mp4');
    expect(mergedExternalOverride.background.hasStoredBlob).toBe(false);
    expect(mergedExternalOverride.background.mediaRevision).toBe('');

    // 5. Replace mode never preserves local IndexedDB wallpaper
    const replaced = mergeRestoredUiPrefs(withLocalWallpaper, { accent: 'blue' }, 'replace');
    expect(replaced.background.mode).toBe('none');
    expect(replaced.background.hasStoredBlob).toBe(false);
    expect(replaced.background.mediaRevision).toBe('');
  });

  it('upgrades stale schema versions, migrates legacy chat.wrapCode: true, and rejects invalid hex colors and HH:MM quiet hours', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const current: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      background: {
        ...DEFAULT_UI_PREFS.background,
        diyColorA: '#112233',
        diyColorB: '#445566',
        diyColorC: '#778899',
      },
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        quietHoursStart: '22:30',
        quietHoursEnd: '07:30',
      },
    };

    const restored = mergeRestoredUiPrefs(
      current,
      {
        paletteVer: 1,
        background: {
          glassSchemaVer: 3,
          diyColorA: '#abcdef',
          diyColorB: 'rgb(255, 0, 0)',
          diyColorC: '#zzzzzz',
        },
        notifications: {
          notifSchemaVer: 1,
          quietHoursEnabled: true,
          quietHoursStart: '24:00',
          quietHoursEnd: '06:15',
        },
        chat: {
          chatSchemaVer: 1,
          wrapCode: true,
          showToolActivity: false,
          mergeAdjacentTools: false,
          showTimestamps: true,
          contextPolicy: { thresholdPct: 80, keepRecentTurns: 6 },
        },
        crossDevice: {
          allowRemoteDeviceControl: 'false',
          enablePhoneControlTools: false,
        },
      },
      'merge',
    );

    expect(restored.paletteVer).toBe(CURRENT_PALETTE_VER);
    expect(restored.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);
    expect(restored.notifications.notifSchemaVer).toBe(CURRENT_NOTIF_SCHEMA_VER);
    expect(restored.chat.chatSchemaVer).toBe(CURRENT_CHAT_SCHEMA_VER);
    expect(restored.background.diyColorA).toBe('#abcdef');
    expect(restored.background.diyColorB).toBe('#445566');
    expect(restored.background.diyColorC).toBe('#778899');
    expect(restored.notifications.quietHoursStart).toBe('22:30');
    expect(restored.notifications.quietHoursEnd).toBe('06:15');
    expect(restored.chat.wrapCode).toBe('always');
    expect(restored.chat.showReasoning).toBe(false);
    expect(restored.chat.showToolActivity).toBe(false);
    expect(restored.chat.mergeAdjacentTools).toBe(false);
    expect(restored.chat.showTimestamps).toBe(true);
    expect(restored.chat.contextPolicy).toEqual({ thresholdPct: 80, keepRecentTurns: 6 });
    expect(restored.crossDevice?.allowRemoteDeviceControl).toBe(false);
    expect(restored.crossDevice?.enablePhoneControlTools).toBe(false);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warningMsg = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(warningMsg).toContain('background.diyColorB');
    expect(warningMsg).toContain('background.diyColorC');
    expect(warningMsg).toContain('notifications.quietHoursStart');
    expect(warningMsg).toContain('crossDevice.allowRemoteDeviceControl');
  });

  it('runs legacy glassSchemaVer/oldDefault/paletteVer migrations on restore before stamping current schema and stays consistent on hydration', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, String(value)); },
        removeItem: (key: string) => { store.delete(key); },
      },
      location: { search: '' },
      addEventListener: vi.fn(),
    });

    // 1. Legacy v5 acrylic + diy with low alpha/blur migrates to readability baseline (0.72 / 22 / v7)
    // even when local prev has custom low alpha/blur on v7, and survives round-trip hydration.
    const prevCustomAcrylic: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      surfaceStyle: 'acrylic',
      background: {
        ...DEFAULT_UI_PREFS.background,
        glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
        glassAlpha: 0.32,
        acrylicBlurPx: 10,
      },
    };
    const restoredLegacyAcrylic = mergeRestoredUiPrefs(
      prevCustomAcrylic,
      {
        surfaceStyle: 'acrylic',
        paletteVer: 1,
        accent: 'forest',
        background: {
          glassSchemaVer: 5,
          mode: 'diy',
          glassAlpha: 0.1,
          acrylicBlurPx: 4,
        },
      },
      'merge',
    );
    expect(restoredLegacyAcrylic.surfaceStyle).toBe('acrylic');
    expect(restoredLegacyAcrylic.accent).toBe('osmanthus');
    expect(restoredLegacyAcrylic.paletteVer).toBe(CURRENT_PALETTE_VER);
    expect(restoredLegacyAcrylic.background.mode).toBe('diy');
    expect(restoredLegacyAcrylic.background.glassAlpha).toBe(0.72);
    expect(restoredLegacyAcrylic.background.acrylicBlurPx).toBe(22);
    expect(restoredLegacyAcrylic.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);

    store.set(UI_PREFS_STORAGE_KEY, JSON.stringify(restoredLegacyAcrylic));
    const hydratedAcrylic = readStoredUiPrefs();
    expect(hydratedAcrylic.surfaceStyle).toBe('acrylic');
    expect(hydratedAcrylic.accent).toBe('osmanthus');
    expect(hydratedAcrylic.background.mode).toBe('diy');
    expect(hydratedAcrylic.background.glassAlpha).toBe(0.72);
    expect(hydratedAcrylic.background.acrylicBlurPx).toBe(22);
    expect(hydratedAcrylic.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);

    // 2. Legacy v5 liquid + diy migrates blur to 20 and alpha to 0.72
    const restoredLegacyLiquid = mergeRestoredUiPrefs(
      DEFAULT_UI_PREFS,
      {
        surfaceStyle: 'liquid',
        background: {
          glassSchemaVer: 5,
          mode: 'diy',
          glassAlpha: 0.1,
          acrylicBlurPx: 4,
        },
      },
      'replace',
    );
    expect(restoredLegacyLiquid.surfaceStyle).toBe('liquid');
    expect(restoredLegacyLiquid.background.glassAlpha).toBe(0.72);
    expect(restoredLegacyLiquid.background.acrylicBlurPx).toBe(20);
    expect(restoredLegacyLiquid.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);

    // 3. Legacy v6 default appearance (acrylic + mode 'default' + old default knobs) migrates to solid + none
    const restoredLegacyDefault = mergeRestoredUiPrefs(
      DEFAULT_UI_PREFS,
      {
        surfaceStyle: 'acrylic',
        background: {
          glassSchemaVer: 6,
          mode: 'default',
          glassAlpha: 0.72,
          acrylicBlurPx: 22,
          veilPct: 14,
          specularPct: 64,
        },
      },
      'replace',
    );
    expect(restoredLegacyDefault.surfaceStyle).toBe('solid');
    expect(restoredLegacyDefault.background.mode).toBe('none');
    expect(restoredLegacyDefault.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);

    store.set(UI_PREFS_STORAGE_KEY, JSON.stringify(restoredLegacyDefault));
    const hydratedDefault = readStoredUiPrefs();
    expect(hydratedDefault.surfaceStyle).toBe('solid');
    expect(hydratedDefault.background.mode).toBe('none');
    expect(hydratedDefault.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);

    // 4. Partial merge omitting glassSchemaVer/paletteVer does NOT mis-migrate modern preferences
    const modernPartialMerge = mergeRestoredUiPrefs(
      prevCustomAcrylic,
      {
        accent: 'forest',
        background: {
          glassAlpha: 0.28,
          acrylicBlurPx: 8,
        },
      },
      'merge',
    );
    expect(modernPartialMerge.surfaceStyle).toBe('acrylic');
    expect(modernPartialMerge.accent).toBe('forest');
    expect(modernPartialMerge.background.glassAlpha).toBe(0.28);
    expect(modernPartialMerge.background.acrylicBlurPx).toBe(8);
    expect(modernPartialMerge.background.glassSchemaVer).toBe(CURRENT_GLASS_SCHEMA_VER);

    // 5. Modern v7 acrylic + default wallpaper preserved on partial merge without glassSchemaVer
    const modernDefaultAcrylic: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      surfaceStyle: 'acrylic',
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'default',
        glassSchemaVer: CURRENT_GLASS_SCHEMA_VER,
      },
    };
    const modernDefaultMerged = mergeRestoredUiPrefs(
      modernDefaultAcrylic,
      { accent: 'teal' },
      'merge',
    );
    expect(modernDefaultMerged.surfaceStyle).toBe('acrylic');
    expect(modernDefaultMerged.background.mode).toBe('default');
    expect(modernDefaultMerged.accent).toBe('teal');
  });
});
