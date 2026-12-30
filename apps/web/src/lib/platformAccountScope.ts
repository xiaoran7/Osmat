/**
 * Platform account transitions: binds browser caches to the signed-in tenant and wipes them on sign-out,
 * session expiry, or account switch.
 * Author: Tanner
 */
import { useCallback, useRef } from 'react';
import { setBootstrapSwrTenantScope } from '../state/bootstrapSwrCache';
import { clearPlatformTenantCaches } from './platformCacheReset';
import { markGatewayAuthHint } from './gatewayBootPreload';
import { fetchPlatformAccount, logoutPlatformAccount, type PlatformAccountView } from './platformGateway';
import { disablePlatformWebPush, teardownForeignPlatformWebPush } from './platformPush';

export function resolvePlatformTenantScope(account: PlatformAccountView | null | undefined): string {
  return account ? `${account.user.user_id}:${account.workspace?.workspace_owner_id ?? ''}` : '';
}

function resolveScopeUserId(scope: string): string {
  const sep = scope.indexOf(':');
  return sep >= 0 ? scope.slice(0, sep) : scope;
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
  const scope = resolvePlatformTenantScope(next);
  setBootstrapSwrTenantScope(scope);
  if (next) {
    markGatewayAuthHint();
    void teardownForeignPlatformWebPush(next.user.user_id).catch(() => {});
  } else {
    clearPlatformTenantCaches();
    void disablePlatformWebPush({ skipServerDelete: true }).catch(() => {});
  }
  return next;
}

export function usePlatformTenantScope() {
  const lastScopeRef = useRef('');
  const applyAccountScope = useCallback((next: PlatformAccountView | null | undefined) => {
    const prevScope = lastScopeRef.current;
    const nextScope = resolvePlatformTenantScope(next);
    if (prevScope && prevScope !== nextScope) {
      clearPlatformTenantCaches();
      const prevUserId = resolveScopeUserId(prevScope);
      const nextUserId = next?.user.user_id ?? '';
      if (next) {
        markGatewayAuthHint();
        if (prevUserId && prevUserId !== nextUserId) {
          void teardownForeignPlatformWebPush(nextUserId).catch(() => {});
        }
      } else {
        void disablePlatformWebPush({ skipServerDelete: true }).catch(() => {});
      }
    }
    lastScopeRef.current = nextScope;
    setBootstrapSwrTenantScope(nextScope);
  }, []);
  const forgetAccountScope = useCallback(() => {
    lastScopeRef.current = '';
  }, []);
  return { applyAccountScope, forgetAccountScope };
}
