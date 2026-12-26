/**
 * Unit & static render tests for `SettingsBackupCard` client UI preference sanitization,
 * merge/replace restore semantics, and bilingual ZH/EN rendering.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import {
  REDACTED_SECRET_PLACEHOLDER,
  SettingsBackupCard,
  mergeRestoredUiPrefs,
  sanitizeUiPrefsForBackup,
} from '../src/components/SettingsBackupCard';

function makeStoreStub(): OsmatProductStore {
  return {
    pushToast: vi.fn(),
    refreshBootstrap: vi.fn().mockResolvedValue(undefined),
    refreshCommands: vi.fn().mockResolvedValue(undefined),
  } as unknown as OsmatProductStore;
}

describe('SettingsBackupCard helpers & bilingual UI', () => {
  it('excludes IndexedDB wallpaper blobs and redacts ntfyToken by default, including raw token only on opt-in', () => {
    const prefs: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      locale: 'en',
      accent: 'teal',
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: '',
        hasStoredBlob: true,
        mediaRevision: 'rev-123',
      },
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyEnabled: true,
        ntfyTopic: 'osmat-alerts',
        ntfyToken: 'tk_secret_ntfy_999',
      },
    };

    const redacted = sanitizeUiPrefsForBackup(prefs, false);
    const bgRedacted = redacted.background as Record<string, unknown>;
    const notifRedacted = redacted.notifications as Record<string, unknown>;
    expect(bgRedacted.hasStoredBlob).toBe(false);
    expect(bgRedacted.mediaRevision).toBe('');
    expect(bgRedacted.mode).toBe('none');
    expect(notifRedacted.ntfyToken).toBe(REDACTED_SECRET_PLACEHOLDER);

    const withSecrets = sanitizeUiPrefsForBackup(prefs, true);
    const notifFull = withSecrets.notifications as Record<string, unknown>;
    expect(notifFull.ntfyToken).toBe('tk_secret_ntfy_999');
  });

  it('preserves local ntfyToken in merge mode when incoming bundle is redacted and clears it in replace mode', () => {
    const current: OsmatUiPreferences = {
      ...DEFAULT_UI_PREFS,
      accent: 'osmanthus',
      notifications: {
        ...DEFAULT_UI_PREFS.notifications,
        ntfyToken: 'tk_local_existing_token',
      },
    };
    const incoming = {
      accent: 'blue',
      notifications: {
        ntfyEnabled: true,
        ntfyToken: REDACTED_SECRET_PLACEHOLDER,
      },
      background: {
        mode: 'media',
        hasStoredBlob: true,
        mediaExternalUrl: '',
      },
    };

    const merged = mergeRestoredUiPrefs(current, incoming, 'merge');
    expect(merged.accent).toBe('blue');
    expect(merged.notifications.ntfyToken).toBe('tk_local_existing_token');
    expect(merged.background.hasStoredBlob).toBe(false);
    expect(merged.background.mode).toBe('none');

    const replaced = mergeRestoredUiPrefs(current, incoming, 'replace');
    expect(replaced.accent).toBe('blue');
    expect(replaced.notifications.ntfyToken).toBe('');
    expect(replaced.background.hasStoredBlob).toBe(false);
  });

  it('renders clean bilingual EN and ZH UI with zero Chinese leakage in EN and zero color emojis', () => {
    const store = makeStoreStub();
    const updateUiPrefs = vi.fn();

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(SettingsBackupCard, { store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' }, updateUiPrefs }),
      ),
    );
    expect(enHtml).toContain('Backup &amp; Restore');
    expect(enHtml).toContain('Export Settings');
    expect(enHtml).toContain('Choose JSON File');
    expect(enHtml).toContain('Merge');
    expect(enHtml).toContain('Replace');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);
    expect(/\p{Extended_Pictographic}/u.test(enHtml)).toBe(false);

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh' },
        createElement(SettingsBackupCard, { store, prefs: { ...DEFAULT_UI_PREFS, locale: 'zh' }, updateUiPrefs }),
      ),
    );
    expect(zhHtml).toContain('配置备份与恢复');
    expect(zhHtml).toContain('导出配置');
    expect(zhHtml).toContain('选择备份文件');
    expect(zhHtml).toContain('合并');
    expect(zhHtml).toContain('替换');
    expect(/\p{Extended_Pictographic}/u.test(zhHtml)).toBe(false);
  });
});
