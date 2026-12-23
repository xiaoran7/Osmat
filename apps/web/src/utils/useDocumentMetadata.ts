/**
 * Centralized Document Language & Title Synchronization (`useDocumentMetadata.ts`).
 * - Reconciles `osmat.v24.ui-prefs` and legacy `osmat.v26.ui-prefs` locale storage keys.
 * - Keeps `<html lang="en|zh-CN">` and `document.title` synchronized across gateway and workspace views.
 * Author: Tanner
 */
import { useEffect } from 'react';
import type { PrimaryStageId } from './experienceContinuity';

export type DocumentLocale = 'zh' | 'en';

export const UI_PREFS_STORAGE_KEY = 'osmat.v24.ui-prefs';
export const LEGACY_GATEWAY_LOCALE_KEY = 'osmat.v26.ui-prefs';

export type GatewayDocumentView =
  | 'signin'
  | 'setup'
  | 'forgot-password'
  | 'verify-email'
  | 'reset-password'
  | 'gateway-error'
  | 'boot';

export function resolveDocumentLang(locale: DocumentLocale): 'en' | 'zh-CN' {
  return locale === 'en' ? 'en' : 'zh-CN';
}

export function syncDocumentLanguage(locale: DocumentLocale): void {
  if (typeof document === 'undefined') return;
  const nextLang = resolveDocumentLang(locale);
  if (document.documentElement.lang !== nextLang) {
    document.documentElement.lang = nextLang;
  }
}

function readLocaleFromKey(storage: Storage, key: string): DocumentLocale | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { locale?: unknown };
    if (parsed && (parsed.locale === 'en' || parsed.locale === 'zh')) {
      return parsed.locale;
    }
  } catch { /* ignore malformed JSON or restricted storage */ }
  return null;
}

export function readStoredLocale(): DocumentLocale {
  if (typeof window === 'undefined') return 'zh';
  try {
    const storage = window.localStorage;
    const primary = readLocaleFromKey(storage, UI_PREFS_STORAGE_KEY);
    if (primary) return primary;
    const legacy = readLocaleFromKey(storage, LEGACY_GATEWAY_LOCALE_KEY);
    if (legacy) return legacy;
  } catch { /* ignore */ }
  return 'zh';
}

export function persistStoredLocale(next: DocumentLocale): void {
  if (typeof window === 'undefined') return;
  try {
    const storage = window.localStorage;
    const raw = storage.getItem(UI_PREFS_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    storage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({ ...parsed, locale: next }));
    storage.removeItem(LEGACY_GATEWAY_LOCALE_KEY);
  } catch { /* ignore */ }
}

export function resolveGatewayDocumentTitle(view: GatewayDocumentView, locale: DocumentLocale): string {
  const isEn = locale === 'en';
  switch (view) {
    case 'verify-email':
      return isEn ? 'Verify Email | Osmat' : '验证邮箱 | Osmat';
    case 'reset-password':
      return isEn ? 'Reset Password | Osmat' : '重置密码 | Osmat';
    case 'forgot-password':
      return isEn ? 'Reset Password | Osmat' : '找回密码 | Osmat';
    case 'setup':
      return isEn ? 'Create Administrator Account | Osmat' : '初始化管理员账号 | Osmat';
    case 'gateway-error':
      return isEn ? 'Gateway Unavailable | Osmat' : '无法连接网关 | Osmat';
    case 'boot':
      return isEn ? 'Connecting | Osmat' : '正在连接 | Osmat';
    case 'signin':
    default:
      return isEn ? 'Sign in | Osmat' : '登录 | Osmat';
  }
}

export interface WorkspaceDocumentTitleInput {
  locale: DocumentLocale;
  settingsOpen: boolean;
  primaryStage: PrimaryStageId;
  remoteSessionTitle?: string | null;
  localSessionTitle?: string | null;
  connectionMode?: string;
}

export function resolveWorkspaceDocumentTitle({
  locale,
  settingsOpen,
  primaryStage,
  remoteSessionTitle,
  localSessionTitle,
  connectionMode,
}: WorkspaceDocumentTitleInput): string {
  const isEn = locale === 'en';
  if (settingsOpen) {
    return isEn ? 'Settings | Osmat' : '设置 | Osmat';
  }
  if (primaryStage === 'local' && remoteSessionTitle) {
    return `${remoteSessionTitle} | Osmat`;
  }
  if (primaryStage === 'dovet') {
    return isEn ? 'Dovet Transfer | Osmat' : 'Dovet 跨端互传 | Osmat';
  }
  if (primaryStage === 'magpie') {
    return isEn ? 'Magpie Console | Osmat' : 'Magpie 控制台 | Osmat';
  }
  if (localSessionTitle) {
    return `${localSessionTitle} | Osmat`;
  }
  return connectionMode === 'platform-gateway' ? 'Osmat' : 'Osmat Agent';
}

export function useDocumentMetadata({
  locale,
  title,
  enabled = true,
}: {
  locale: DocumentLocale;
  title?: string;
  enabled?: boolean;
}): void {
  useEffect(() => {
    if (!enabled) return;
    syncDocumentLanguage(locale);
  }, [enabled, locale]);

  useEffect(() => {
    if (!enabled || !title || typeof document === 'undefined') return;
    document.title = title;
  }, [enabled, title]);
}
