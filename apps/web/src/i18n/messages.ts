/**
 * Osmat v2.4.0 — Bilingual (`zh` / `en`) Product Copy & Context (`messages.ts`).
 * Dynamically loads core shell copy for the active locale (`zh` or `en`) and
 * registers lazy-stage sub-catalogs on demand so first paint downloads only
 * active-locale core strings with zero flash.
 * Author: Tanner
 */
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { AGENTHUB_PANEL_MESSAGES_ZH } from './agentHubPanelMessages';
import type { COLLAB_WORKSPACE_MESSAGES_ZH } from './collabWorkspaceMessages';
import type { CORE_MESSAGES_ZH } from './coreMessagesZh';
import type { DEVICES_TERMINAL_MESSAGES_ZH } from './devicesTerminalMessages';
import type { MAGPIE_MESSAGES_ZH } from './magpieMessages';
import type { MODAL_MESSAGES_ZH } from './modalMessages';
import {
  emitCatalogChange,
  enCatalog,
  getCatalogVersion,
  loadedCoreLocales,
  registerMessageCatalogSlice,
  subscribeCatalog,
  zhCatalog,
  type OsmatLocale,
} from './messageCatalogStore';

export type { OsmatLocale };
export { registerMessageCatalogSlice };

export type MessageCatalog = typeof CORE_MESSAGES_ZH &
  typeof MODAL_MESSAGES_ZH &
  typeof COLLAB_WORKSPACE_MESSAGES_ZH &
  typeof DEVICES_TERMINAL_MESSAGES_ZH &
  typeof AGENTHUB_PANEL_MESSAGES_ZH &
  typeof MAGPIE_MESSAGES_ZH;

export type OsmatMessageBundle = MessageCatalog;

export const MESSAGES: { readonly zh: MessageCatalog; readonly en: MessageCatalog } = {
  zh: zhCatalog as unknown as MessageCatalog,
  en: enCatalog as unknown as MessageCatalog,
};

const inFlightCoreLoads = new Map<OsmatLocale, Promise<void>>();

export function isCoreLocaleLoaded(locale: OsmatLocale): boolean {
  return loadedCoreLocales.has(locale);
}

export function ensureCoreLocaleMessages(locale: OsmatLocale): Promise<void> {
  if (loadedCoreLocales.has(locale)) return Promise.resolve();
  const existing = inFlightCoreLoads.get(locale);
  if (existing) return existing;
  const loadPromise = (
    locale === 'en'
      ? import('./coreMessagesEn').then((mod) => {
          Object.assign(enCatalog, mod.CORE_MESSAGES_EN);
        })
      : import('./coreMessagesZh').then((mod) => {
          Object.assign(zhCatalog, mod.CORE_MESSAGES_ZH);
        })
  ).then(() => {
    loadedCoreLocales.add(locale);
    inFlightCoreLoads.delete(locale);
    emitCatalogChange();
  }).catch((err) => {
    inFlightCoreLoads.delete(locale);
    throw err;
  });
  inFlightCoreLoads.set(locale, loadPromise);
  return loadPromise;
}

export function getMessages(locale: OsmatLocale): MessageCatalog {
  return MESSAGES[locale];
}

export interface I18nContextValue {
  locale: OsmatLocale;
  t: MessageCatalog;
  m: MessageCatalog;
  setLocale: (next: OsmatLocale) => void;
}

const defaultI18n: I18nContextValue = {
  locale: 'zh',
  t: MESSAGES.zh,
  m: MESSAGES.zh,
  setLocale: () => {},
};
export const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({
  locale = defaultI18n.locale,
  setLocale = defaultI18n.setLocale,
  children,
}: {
  locale: OsmatLocale;
  setLocale: (next: OsmatLocale) => void;
  children: ReactNode;
}) {
  const version = useSyncExternalStore(subscribeCatalog, getCatalogVersion, getCatalogVersion);

  useEffect(() => {
    if (loadedCoreLocales.has(locale)) return;
    void ensureCoreLocaleMessages(locale).catch(() => {});
  }, [locale]);

  const fallback: OsmatLocale = locale === 'en' ? 'zh' : 'en';
  const renderedLocale: OsmatLocale = loadedCoreLocales.has(locale)
    ? locale
    : (loadedCoreLocales.has(fallback) ? fallback : locale);

  const value = useMemo<I18nContextValue>(() => {
    const bundle = { ...MESSAGES[renderedLocale] };
    return {
      locale: renderedLocale,
      t: bundle,
      m: bundle,
      setLocale,
    };
  }, [renderedLocale, setLocale, version]);

  return createElement(I18nContext.Provider, { value }, children);
}

export function useI18n(): I18nContextValue {
  try {
    return useContext(I18nContext) ?? defaultI18n;
  } catch {
    return defaultI18n;
  }
}
