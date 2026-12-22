/**
 * Platform Gateway Tenant Cache Reset (`platformCacheReset.ts`).
 * Clears tenant-scoped remote caches from browser storage on workspace switch,
 * sign-out, or confirmed auth expiration while preserving non-tenant UI preferences
 * (`osmat.v26.ui-prefs`, `osmat-theme`, sidebar layout keys).
 * Author: Tanner
 */
import { resetScrollPositionMemory } from '../utils/experienceContinuity';

const TENANT_LOCAL_STORAGE_KEYS: readonly string[] = [
  'osmat.v25.agenthub-snapshot-cache',
  'osmat.v25.stage-state',
  'osmat.v25.session-drafts',
  'osmat.v26.remote-launch-agent',
];

const TENANT_SESSION_STORAGE_KEYS: readonly string[] = [
  'osmat.v25.scroll-positions',
];

const COMPOSER_KEY_PREFIX = 'osmat.composer.';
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

function safeRemoveStorageKeys(storage: Storage | undefined, keys: readonly string[]): void {
  if (!storage) return;
  for (const key of keys) {
    try {
      storage.removeItem(key);
    } catch { /* ignore storage restrictions */ }
  }
}

function collectRemoteComposerKeys(storage: Storage | undefined): string[] {
  if (!storage) return [];
  const matched: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && isRemoteComposerStorageKey(key)) {
        matched.push(key);
      }
    }
  } catch { /* ignore storage restrictions */ }
  return matched;
}

export function clearPlatformTenantCaches(): void {
  resetScrollPositionMemory();
  if (typeof window === 'undefined') return;
  const local = (() => {
    try { return window.localStorage; } catch { return undefined; }
  })();
  const session = (() => {
    try { return window.sessionStorage; } catch { return undefined; }
  })();
  safeRemoveStorageKeys(local, TENANT_LOCAL_STORAGE_KEYS);
  safeRemoveStorageKeys(local, collectRemoteComposerKeys(local));
  safeRemoveStorageKeys(session, TENANT_SESSION_STORAGE_KEYS);
  safeRemoveStorageKeys(session, collectRemoteComposerKeys(session));
}
