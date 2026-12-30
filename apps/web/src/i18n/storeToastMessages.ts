/**
 * Osmat v2.6.9 — Store & Hook Toast / Status Messages (`storeToastMessages.ts`).
 * Re-exports split zh/en toast catalogs and provides shared active-locale resolver.
 * Author: Tanner
 */
import { readStoredLocale, type DocumentLocale } from '../utils/useDocumentMetadata';
import { enCatalog, zhCatalog } from './messageCatalogStore';
import type { StoreToastMessages } from './storeToastMessagesZh';

export type { StoreToastMessages };

const loadedToastCatalogs: Partial<Record<DocumentLocale, StoreToastMessages>> = {};
const inFlightToastLoads = new Map<DocumentLocale, Promise<StoreToastMessages>>();

function readLoadedToastCatalog(locale: DocumentLocale): StoreToastMessages | null {
  const cached = loadedToastCatalogs[locale];
  if (cached) return cached;
  const core = locale === 'en' ? enCatalog : zhCatalog;
  if (typeof core.toastSettingsSaved === 'string') {
    return core as unknown as StoreToastMessages;
  }
  return null;
}

export function ensureStoreToastMessages(locale: DocumentLocale): Promise<StoreToastMessages> {
  const cached = readLoadedToastCatalog(locale);
  if (cached) {
    loadedToastCatalogs[locale] = cached;
    return Promise.resolve(cached);
  }
  const existing = inFlightToastLoads.get(locale);
  if (existing) return existing;
  const loadPromise = (
    locale === 'en'
      ? import('./storeToastMessagesEn').then((mod) => mod.STORE_TOAST_MESSAGES_EN)
      : import('./storeToastMessagesZh').then((mod) => mod.STORE_TOAST_MESSAGES_ZH)
  )
    .then((catalog) => {
      loadedToastCatalogs[locale] = catalog;
      inFlightToastLoads.delete(locale);
      return catalog;
    })
    .catch((err) => {
      inFlightToastLoads.delete(locale);
      throw err;
    });
  inFlightToastLoads.set(locale, loadPromise);
  return loadPromise;
}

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
  const primary = readLoadedToastCatalog(locale);
  if (primary) return primary;
  const fallback = readLoadedToastCatalog(locale === 'en' ? 'zh' : 'en');
  if (fallback) return fallback;
  void ensureStoreToastMessages(locale).catch(() => {});
  return (locale === 'en' ? enCatalog : zhCatalog) as unknown as StoreToastMessages;
}
