/**
 * Platform Gateway Tenant Cache Reset (`platformCacheReset.ts`).
 * Zero-store browser storage cleanup module with a lightweight reset-hook and
 * tenant-scope registry so the unauthenticated Cloud Gateway shell never pulls
 * workbench stores into its entry chunk.
 *
 * Clears tenant-scoped remote caches from browser storage on workspace switch,
 * sign-out, or confirmed auth expiration while preserving non-tenant UI preferences
 * (`osmat.v24.ui-prefs`, `osmat-theme`, sidebar layout keys) and user-scoped
 * `PLATFORM_PUSH_OWNER_STORAGE_KEY` (cleared by `disablePlatformWebPush` on
 * sign-out, auth expiry, or cold-boot 401).
 * Author: Tanner
 */

export type PlatformTenantResetPhase = 'before-storage' | 'after-storage';
export type PlatformTenantResetHook = () => void;
export type PlatformTenantScopeListener = (scope: string) => void;

const beforeStorageResetHooks = new Map<string, PlatformTenantResetHook>();
const afterStorageResetHooks = new Map<string, PlatformTenantResetHook>();
const tenantScopeListeners = new Map<string, PlatformTenantScopeListener>();
let activePlatformTenantScope = '';

const TENANT_LOCAL_STORAGE_KEYS: readonly string[] = [
  'osmat.v25.agenthub-snapshot-cache',
  'osmat.v25.stage-state',
  'osmat.v25.session-drafts',
  'osmat.draft-sync-lru',
  'osmat.v26.remote-launch-agent',
  'osmat.v25.bootstrap-swr',
  // Mirrors LS_PRODUCT_KEYS in state/productAndroidBridge.ts without importing workbench stores.
  'osmat.v2.settings',
  'osmat.v2.sessions',
  'osmat.v2.memory',
  'osmat.v2.skills',
  'osmat.v2.checkpoints',
  'osmat.v2.android-session-meta',
];

const TENANT_SESSION_STORAGE_KEYS: readonly string[] = [
  'osmat.v25.scroll-positions',
];

const COMPOSER_KEY_PREFIX = 'osmat.composer.';
const DRAFT_SYNC_KEY_PREFIX = 'osmat.draft-sync:';
const ARCHIVED_REMOTE_KEY_PREFIX = 'osmat.archivedRemoteSessions.v1';
const ARCHIVED_REMOTE_SCOPE_KEY = `${ARCHIVED_REMOTE_KEY_PREFIX}.scope`;
const REMOTE_LAUNCH_AGENT_KEY_PREFIX = 'osmat.v26.remote-launch-agent.';
const REMOTE_COMPOSER_SCOPES = new Set(['target', 'pending', 'session', 'remote', 'permission']);

export function registerPlatformTenantResetHook(
  key: string,
  hook: PlatformTenantResetHook,
  phase: PlatformTenantResetPhase = 'before-storage',
): () => void {
  const target = phase === 'after-storage' ? afterStorageResetHooks : beforeStorageResetHooks;
  target.set(key, hook);
  return () => {
    if (target.get(key) === hook) target.delete(key);
  };
}

export function registerPlatformTenantScopeListener(
  key: string,
  listener: PlatformTenantScopeListener,
): () => void {
  tenantScopeListeners.set(key, listener);
  if (activePlatformTenantScope) {
    try { listener(activePlatformTenantScope); } catch { /* ignore listener errors */ }
  }
  return () => {
    if (tenantScopeListeners.get(key) === listener) tenantScopeListeners.delete(key);
  };
}

export function setPlatformTenantScope(scope: string | null | undefined): void {
  const next = typeof scope === 'string' ? scope.trim() : '';
  activePlatformTenantScope = next;
  for (const listener of tenantScopeListeners.values()) {
    try { listener(next); } catch { /* ignore listener errors */ }
  }
}

export function getPlatformTenantScope(): string {
  return activePlatformTenantScope;
}

export function isRemoteComposerStorageKey(key: string): boolean {
  if (!key.startsWith(COMPOSER_KEY_PREFIX)) return false;
  try {
    const parsed: unknown = JSON.parse(key.slice(COMPOSER_KEY_PREFIX.length));
    return Array.isArray(parsed) && typeof parsed[0] === 'string' && REMOTE_COMPOSER_SCOPES.has(parsed[0]);
  } catch {
    return false;
  }
}

export function isTenantScopedDynamicKey(key: string): boolean {
  return (
    isRemoteComposerStorageKey(key) ||
    key.startsWith(REMOTE_LAUNCH_AGENT_KEY_PREFIX) ||
    key.startsWith(DRAFT_SYNC_KEY_PREFIX) ||
    key.startsWith(ARCHIVED_REMOTE_KEY_PREFIX)
  );
}

function safeRemoveStorageKeys(storage: Storage | undefined, keys: readonly string[]): void {
  if (!storage) return;
  for (const key of keys) {
    try {
      storage.removeItem(key);
    } catch { /* ignore storage restrictions */ }
  }
}

function collectTenantDynamicKeys(storage: Storage | undefined): string[] {
  if (!storage) return [];
  const matched: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && isTenantScopedDynamicKey(key)) {
        matched.push(key);
      }
    }
  } catch { /* ignore storage restrictions */ }
  return matched;
}

function runHooks(hooks: Map<string, PlatformTenantResetHook>): void {
  for (const hook of hooks.values()) {
    try { hook(); } catch { /* keep cleaning remaining tenant state */ }
  }
}

export function clearPlatformTenantCaches(): void {
  runHooks(beforeStorageResetHooks);
  if (typeof window === 'undefined') {
    runHooks(afterStorageResetHooks);
    return;
  }
  const local = (() => {
    try { return window.localStorage; } catch { return undefined; }
  })();
  const session = (() => {
    try { return window.sessionStorage; } catch { return undefined; }
  })();
  safeRemoveStorageKeys(local, TENANT_LOCAL_STORAGE_KEYS);
  safeRemoveStorageKeys(local, collectTenantDynamicKeys(local));
  safeRemoveStorageKeys(session, TENANT_SESSION_STORAGE_KEYS);
  safeRemoveStorageKeys(session, collectTenantDynamicKeys(session));
  runHooks(afterStorageResetHooks);
  safeRemoveStorageKeys(local, [ARCHIVED_REMOTE_SCOPE_KEY]);
}
