/**
 * Osmat v2.6.9 — Store & Hook Toast / Status Messages (`storeToastMessages.ts`).
 * Re-exports split zh/en toast catalogs and provides shared active-locale resolver.
 * Author: Tanner
 */
import { readStoredLocale, type DocumentLocale } from '../utils/useDocumentMetadata';
import { STORE_TOAST_MESSAGES_ZH, type StoreToastMessages } from './storeToastMessagesZh';
import { STORE_TOAST_MESSAGES_EN } from './storeToastMessagesEn';

export type { StoreToastMessages };
export { STORE_TOAST_MESSAGES_ZH, STORE_TOAST_MESSAGES_EN };

export function resolveActiveLocale(): DocumentLocale {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement?.lang?.toLowerCase() ?? '';
    if (lang.startsWith('en')) return 'en';
    if (lang.startsWith('zh')) return 'zh';
  }
  return readStoredLocale();
}

export function getActiveStoreMessages(getLocale?: () => DocumentLocale): StoreToastMessages {
  const locale = getLocale ? getLocale() : resolveActiveLocale();
  return locale === 'en' ? STORE_TOAST_MESSAGES_EN : STORE_TOAST_MESSAGES_ZH;
}
