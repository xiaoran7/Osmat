/**
 * Shared runtime store for split i18n message catalogs (`messageCatalogStore.ts`).
 * Kept separate from `messages.ts` so lazy-stage slice registration modules do not
 * depend on React or break tests that mock `../src/i18n/messages`.
 * Author: Tanner
 */
export type OsmatLocale = 'zh' | 'en';

type TestI18nPreload = {
  zh: Record<string, unknown>;
  en: Record<string, unknown>;
};

const testPreload = (globalThis as { __OSMAT_TEST_I18N_PRELOAD__?: TestI18nPreload }).__OSMAT_TEST_I18N_PRELOAD__;

export const zhCatalog: Record<string, unknown> = testPreload ? { ...testPreload.zh } : {};
export const enCatalog: Record<string, unknown> = testPreload ? { ...testPreload.en } : {};

export const loadedCoreLocales = new Set<OsmatLocale>(testPreload ? ['zh', 'en'] : []);
const inFlightCoreLoads = new Map<OsmatLocale, Promise<void>>();
const registeredSlices = new Set<string>();
const catalogListeners = new Set<() => void>();
let catalogVersion = 0;

export function emitCatalogChange(): void {
  catalogVersion += 1;
  for (const listener of catalogListeners) {
    try { listener(); } catch { /* ignore subscriber errors */ }
  }
}

export function subscribeCatalog(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

export function getCatalogVersion(): number {
  return catalogVersion;
}

export function ensureCoreLocaleMessages(locale: OsmatLocale): Promise<void> {
  if (loadedCoreLocales.has(locale)) return Promise.resolve();
  const existing = inFlightCoreLoads.get(locale);
  if (existing) return existing;
  const load = (
    locale === 'en'
      ? import('./coreMessagesEn').then(({ CORE_MESSAGES_EN }) => Object.assign(enCatalog, CORE_MESSAGES_EN))
      : import('./coreMessagesZh').then(({ CORE_MESSAGES_ZH }) => Object.assign(zhCatalog, CORE_MESSAGES_ZH))
  ).then(() => {
    loadedCoreLocales.add(locale);
    emitCatalogChange();
  }).finally(() => inFlightCoreLoads.delete(locale));
  inFlightCoreLoads.set(locale, load);
  return load;
}

export function registerMessageCatalogSlice(
  sliceId: string,
  zhSlice: Record<string, unknown>,
  enSlice: Record<string, unknown>,
): void {
  if (registeredSlices.has(sliceId)) return;
  registeredSlices.add(sliceId);
  Object.assign(zhCatalog, zhSlice);
  Object.assign(enCatalog, enSlice);
  emitCatalogChange();
}
