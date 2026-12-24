/**
 * Document Language & Title Synchronization (`useDocumentMetadata.ts`).
 * Reconciles `osmat.v24.ui-prefs` and legacy `osmat.v26.ui-prefs` locale storage keys.
 * Author: Tanner
 */
import { useEffect } from 'react';
import type { PrimaryStageId } from './experienceContinuity';

export type DocumentLocale = 'zh' | 'en';
export const UI_PREFS_STORAGE_KEY = 'osmat.v24.ui-prefs';
export const LEGACY_GATEWAY_LOCALE_KEY = 'osmat.v26.ui-prefs';
export type GatewayDocumentView =
  | 'signin' | 'setup' | 'forgot-password' | 'verify-email' | 'reset-password' | 'gateway-error' | 'boot';

const GATEWAY_TITLES: Record<GatewayDocumentView, readonly [string, string]> = {
  'verify-email': ['验证邮箱 | Osmat', 'Verify Email | Osmat'],
  'reset-password': ['重置密码 | Osmat', 'Reset Password | Osmat'],
  'forgot-password': ['找回密码 | Osmat', 'Reset Password | Osmat'],
  setup: ['初始化管理员账号 | Osmat', 'Create Administrator Account | Osmat'],
  'gateway-error': ['无法连接网关 | Osmat', 'Gateway Unavailable | Osmat'],
  boot: ['正在连接 | Osmat', 'Connecting | Osmat'],
  signin: ['登录 | Osmat', 'Sign in | Osmat'],
};

export const resolveDocumentLang = (locale: DocumentLocale): 'en' | 'zh-CN' => (locale === 'en' ? 'en' : 'zh-CN');

export function syncDocumentLanguage(locale: DocumentLocale): void {
  if (typeof document === 'undefined') return;
  const next = resolveDocumentLang(locale);
  if (document.documentElement.lang !== next) document.documentElement.lang = next;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readStoredLocale(): DocumentLocale {
  if (typeof window === 'undefined') return 'zh';
  for (const key of [UI_PREFS_STORAGE_KEY, LEGACY_GATEWAY_LOCALE_KEY]) {
    try {
      const raw = window.localStorage.getItem(key);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (isPlainObject(parsed) && (parsed.locale === 'en' || parsed.locale === 'zh')) return parsed.locale;
    } catch { /* ignore */ }
  }
  return 'zh';
}

export function persistStoredLocale(next: DocumentLocale): void {
  if (typeof window === 'undefined') return;
  let existing: Record<string, unknown> = {};
  try {
    const raw = window.localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (isPlainObject(parsed)) existing = parsed;
    }
  } catch { /* ignore corrupt existing prefs and overwrite cleanly */ }
  try {
    window.localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify({ ...existing, locale: next }));
    window.localStorage.removeItem(LEGACY_GATEWAY_LOCALE_KEY);
  } catch { /* ignore */ }
}

export function resolveGatewayDocumentTitle(view: GatewayDocumentView, locale: DocumentLocale): string {
  const pair = GATEWAY_TITLES[view] ?? GATEWAY_TITLES.signin;
  return locale === 'en' ? pair[1] : pair[0];
}

export function resolveWorkspaceDocumentTitle(input: {
  locale: DocumentLocale; settingsOpen: boolean; primaryStage: PrimaryStageId;
  remoteSessionTitle?: string | null; localSessionTitle?: string | null; connectionMode?: string;
}): string {
  const isEn = input.locale === 'en';
  if (input.settingsOpen) return isEn ? 'Settings | Osmat' : '设置 | Osmat';
  if (input.primaryStage === 'local' && input.remoteSessionTitle) return `${input.remoteSessionTitle} | Osmat`;
  if (input.primaryStage === 'dovet') return isEn ? 'Dovet Transfer | Osmat' : 'Dovet 跨端互传 | Osmat';
  if (input.primaryStage === 'magpie') return isEn ? 'Magpie Gateway | Osmat' : 'Magpie 控制台 | Osmat';
  if (input.localSessionTitle) return `${input.localSessionTitle} | Osmat`;
  return input.connectionMode === 'platform-gateway' ? 'Osmat' : 'Osmat Agent';
}

export function useDocumentMetadata({ locale, title, enabled = true }: { locale: DocumentLocale; title?: string; enabled?: boolean }): void {
  useEffect(() => {
    if (!enabled) return;
    syncDocumentLanguage(locale);
    if (title && typeof document !== 'undefined') document.title = title;
  }, [enabled, locale, title]);
}
