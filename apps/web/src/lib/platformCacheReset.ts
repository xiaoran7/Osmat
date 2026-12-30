/**
 * Platform Gateway Tenant Cache Reset (`platformCacheReset.ts`).
 * Clears tenant-scoped remote caches from browser storage on workspace switch,
 * sign-out, or confirmed auth expiration while preserving non-tenant UI preferences
 * (`osmat.v24.ui-prefs`, `osmat-theme`, sidebar layout keys) and user-scoped
 * `PLATFORM_PUSH_OWNER_STORAGE_KEY` (cleared by `disablePlatformWebPush` on
 * sign-out, auth expiry, or cold-boot 401).
 * Runtime in-memory stores register their reset callbacks via `registerPlatformTenantCacheResetHook`
 * when loaded, keeping the pre-auth gateway shell free of runtime store imports.
 * Author: Tanner
 */
export type PlatformTenantCacheResetHook = () => void;

const tenantCacheResetHooks = new Set<PlatformTenantCacheResetHook>();

export function registerPlatformTenantCacheResetHook(hook: PlatformTenantCacheResetHook): () => void {
  tenantCacheResetHooks.add(hook);
  return () => {
    tenantCacheResetHooks.delete(hook);
  };
}

const TENANT_LOCAL_STORAGE_KEYS: readonly string[] = [
  'osmat.v25.agenthub-snapshot-cache',
  'osmat.v25.bootstrap-swr',
  'osmat.v25.stage-state',
  'osmat.v25.session-drafts',
  'osmat.v25.scroll-positions',
  'osmat.draft-sync-lru',
  'osmat.remote-inflight-cmds.v1',
  'osmat.v26.remote-launch-agent',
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
const REMOTE_GROUPS_KEY_PREFIX = 'osmat.remoteSessionGroups.v1';
const REMOTE_GROUPS_SCOPE_KEY = `${REMOTE_GROUPS_KEY_PREFIX}.scope`;
const REMOTE_LAUNCH_AGENT_KEY_PREFIX = 'osmat.v26.remote-launch-agent.';
const SESSION_READ_KEY_PREFIX = 'osmat:session-read:';
const REMOTE_COMPOSER_SCOPES = new Set(['target', 'pending', 'session', 'remote', 'permission']);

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
    key.startsWith('osmat:session-pins:') ||
    key.startsWith(REMOTE_LAUNCH_AGENT_KEY_PREFIX) ||
    key.startsWith(DRAFT_SYNC_KEY_PREFIX) ||
    key.startsWith(ARCHIVED_REMOTE_KEY_PREFIX) ||
    key.startsWith(REMOTE_GROUPS_KEY_PREFIX) ||
    key.startsWith(SESSION_READ_KEY_PREFIX)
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

export function clearPlatformTenantCaches(): void {
  const hasWindow = typeof window !== 'undefined';
  const local = hasWindow
    ? (() => {
        try { return window.localStorage; } catch { return undefined; }
      })()
    : undefined;
  const session = hasWindow
    ? (() => {
        try { return window.sessionStorage; } catch { return undefined; }
      })()
    : undefined;
  if (hasWindow) {
    safeRemoveStorageKeys(local, TENANT_LOCAL_STORAGE_KEYS);
    safeRemoveStorageKeys(local, collectTenantDynamicKeys(local));
    safeRemoveStorageKeys(session, TENANT_SESSION_STORAGE_KEYS);
    safeRemoveStorageKeys(session, collectTenantDynamicKeys(session));
  }
  for (const hook of Array.from(tenantCacheResetHooks)) {
    hook();
  }
  if (hasWindow) {
    safeRemoveStorageKeys(local, [ARCHIVED_REMOTE_SCOPE_KEY, REMOTE_GROUPS_SCOPE_KEY]);
  }
}
