/**
 * Platform account transitions: binds browser caches to the signed-in tenant and wipes them on sign-out,
 * session expiry, or account switch.
 * Author: Tanner
 */
import { useCallback, useRef } from 'react';
import { setBootstrapSwrTenantScope } from '../state/productAndroidBridge';
import { clearPlatformTenantCaches } from './platformCacheReset';
import { fetchPlatformAccount, logoutPlatformAccount, type PlatformAccountView } from './platformGateway';
import { disablePlatformWebPush } from './platformPush';

export function resolvePlatformTenantScope(account: PlatformAccountView | null | undefined): string {
  return account ? `${account.user.user_id}:${account.workspace?.workspace_owner_id ?? ''}` : '';
}

export async function performPlatformSignOut(): Promise<void> {
  await disablePlatformWebPush().catch(() => {});
  await logoutPlatformAccount().catch(() => {});
  setBootstrapSwrTenantScope('');
  clearPlatformTenantCaches();
}

export async function recheckPlatformAuthSession(): Promise<boolean> {
  const acc = await fetchPlatformAccount();
  if (acc) return false;
  await disablePlatformWebPush({ skipServerDelete: true }).catch(() => {});
  setBootstrapSwrTenantScope('');
  clearPlatformTenantCaches();
  return true;
}

export function applyFetchedPlatformAccount(next: PlatformAccountView | null): PlatformAccountView | null {
  setBootstrapSwrTenantScope(resolvePlatformTenantScope(next));
  if (!next) {
    clearPlatformTenantCaches();
    void disablePlatformWebPush({ skipServerDelete: true }).catch(() => {});
  }
  return next;
}

export function usePlatformTenantScope() {
  const lastScopeRef = useRef('');
  const applyAccountScope = useCallback((next: PlatformAccountView | null | undefined) => {
    const nextScope = resolvePlatformTenantScope(next);
    if (lastScopeRef.current && lastScopeRef.current !== nextScope) clearPlatformTenantCaches();
    lastScopeRef.current = nextScope;
    setBootstrapSwrTenantScope(nextScope);
  }, []);
  const forgetAccountScope = useCallback(() => {
    lastScopeRef.current = '';
  }, []);
  return { applyAccountScope, forgetAccountScope };
}
