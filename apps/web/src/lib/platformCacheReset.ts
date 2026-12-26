/**
 * Platform Gateway Tenant Cache Reset (`platformCacheReset.ts`).
 * Clears tenant-scoped remote caches from browser storage on workspace switch,
 * sign-out, or confirmed auth expiration while preserving non-tenant UI preferences
 * (`osmat.v24.ui-prefs`, `osmat-theme`, sidebar layout keys) and user-scoped
 * `PLATFORM_PUSH_OWNER_STORAGE_KEY` (cleared by `disablePlatformWebPush` on
 * sign-out, auth expiry, or cold-boot 401).
 * Author: Tanner
 */
import { clearAgentHubInsightsCache } from './agenthubInsightsCache';
import { clearApprovalCommandAttempts, clearQuestionCommandAttempts } from '../state/agentHubFsm';
import { clearCachedRemoteSessionEvents } from '../state/agentHubPreload';
import { disconnectArchiveSync, resetArchiveCapabilities } from '../state/archivedSessionsStore';
import { clearBootstrapSwrSnapshot, LS_PRODUCT_KEYS } from '../state/productAndroidBridge';
import { resetStandaloneMemoryStore } from '../state/productSseClient';
import { clearAllQuestionDrafts } from '../state/questionDraftStore';
import { resetRemoteComposerCapabilities } from '../state/remoteSessionPreferences';
import { resetDraftEndpointCapabilities } from '../state/useSharedDraft';
import { invalidateSessionDraftMirror, resetScrollPositionMemory } from '../utils/experienceContinuity';
import { resetEphemeralTenantStores } from '../state/ephemeralStores';

const TENANT_LOCAL_STORAGE_KEYS: readonly string[] = [
  'osmat.v25.agenthub-snapshot-cache',
  'osmat.v25.stage-state',
  'osmat.v25.session-drafts',
  'osmat.draft-sync-lru',
  'osmat.v26.remote-launch-agent',
  ...Object.values(LS_PRODUCT_KEYS),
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

export function clearPlatformTenantCaches(): void {
  resetScrollPositionMemory();
  invalidateSessionDraftMirror();
  resetEphemeralTenantStores();
  clearBootstrapSwrSnapshot();
  resetStandaloneMemoryStore();
  clearAgentHubInsightsCache();
  clearCachedRemoteSessionEvents();
  clearApprovalCommandAttempts();
  clearQuestionCommandAttempts();
  clearAllQuestionDrafts();
  if (typeof window === 'undefined') {
    disconnectArchiveSync();
    resetArchiveCapabilities();
    resetDraftEndpointCapabilities();
    resetRemoteComposerCapabilities();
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
  disconnectArchiveSync();
  resetArchiveCapabilities();
  resetDraftEndpointCapabilities();
  resetRemoteComposerCapabilities();
  safeRemoveStorageKeys(local, [ARCHIVED_REMOTE_SCOPE_KEY]);
}
