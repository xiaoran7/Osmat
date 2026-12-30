import type { OsmatProductStore } from '../types/product';

interface LocalModelReadinessStore {
  connectionMode: OsmatProductStore['connectionMode'];
  bootstrapped?: boolean;
  magpieConnected?: boolean;
  models: ReadonlyArray<{ id: string }>;
  settings: Pick<OsmatProductStore['settings'], 'upstreamBaseUrl' | 'upstreamApiKey' | 'hasUpstreamApiKey'>;
}

export function checkLocalModelSubmitReadiness(store: LocalModelReadinessStore) {
  if (store.connectionMode === 'platform-gateway' || store.bootstrapped === false) return { ready: true } as const;
  const { upstreamBaseUrl, upstreamApiKey, hasUpstreamApiKey } = store.settings;
  const configured = upstreamBaseUrl.trim() || upstreamApiKey.trim() || hasUpstreamApiKey;
  if (store.models.length || configured || (store.connectionMode === 'browser-local' && store.magpieConnected)) {
    return { ready: true } as const;
  }
  return { ready: false, reason: 'unconfigured_provider' } as const;
}

export function focusQuickProviderSetupCard(): boolean {
  if (typeof document === 'undefined') return false;
  const card = document.querySelector<HTMLElement>('[data-quick-provider-setup="true"]');
  if (!card) return false;
  card.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  const target =
    card.querySelector<HTMLElement>('[data-quick-setup-focus="primary"]:not([disabled])') ??
    card.querySelector<HTMLElement>('input:not([disabled]), button:not([disabled])') ??
    card;
  target.focus?.();
  return true;
}

export function guardLocalModelSubmitReadiness(
  store: LocalModelReadinessStore & Pick<OsmatProductStore, 'pushToast'>,
  setupRequiredToast: string,
): boolean {
  if (checkLocalModelSubmitReadiness(store).ready) return true;
  store.pushToast(setupRequiredToast);
  focusQuickProviderSetupCard();
  return false;
}
