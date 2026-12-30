/**
 * Osmat — Shared Draft Scope, Storage Metadata & Error Classification (`sharedDraftStorage.ts`).
 * Pure storage/parsing/classification helpers extracted from `useSharedDraft.ts`.
 * Author: Tanner
 */
import type { RemoteSessionInfo } from './agenthubRemoteClient';
import { readSessionDraft, writeSessionDraft } from '../utils/experienceContinuity';
import { readLocalJson, writeLocalJson } from '../state/productAndroidBridge';

export type SharedDraftSnapshot = { revision: number; text: string };
export type DraftSyncMeta = { revision: number; dirty: boolean; ownerTabId?: string; textHash?: string };

export interface DraftScopeIdentity {
  endpoint?: string;
  account?: string;
  explicitAccount?: boolean;
}

export type DraftEndpointCapability = 'unknown' | 'supported' | 'unsupported';
export type SharedDraftErrorKind = 'unsupported' | 'conflict' | 'auth' | 'network' | 'server';
export type SharedDraftStatus = 'disabled' | 'idle' | 'syncing' | 'synced' | 'conflict' | 'unsupported' | 'error';

export interface ClassifiedDraftError {
  kind: SharedDraftErrorKind;
  status?: number;
  code: string;
  remoteDraft?: SharedDraftSnapshot;
}

const DEFAULT_ENDPOINT_SCOPE = 'default';
const ANONYMOUS_ACCOUNT_SCOPE = 'anonymous';
const DRAFT_SYNC_KEY_PREFIX = 'osmat.draft-sync:';
const DRAFT_SYNC_LRU_KEY = 'osmat.draft-sync-lru';
const DRAFT_TAB_ID_KEY = 'osmat.draft-tab-id';
const MAX_DRAFT_SYNC_ENTRIES = 64;
let fallbackDraftTabId: string | null = null;
const BUSINESS_NOT_FOUND_RE = /(?:^|_)(?:session|device|runner)_not_found$/i;
const UNSUPPORTED_CODE_RE = /^(HTTP_(404|405|501)|not_found|route_not_found|method_not_allowed|not_implemented|unsupported|draft_unsupported|capability_unsupported|unknown_action|invalid_action)$/i;

export function normalizeDraftEndpoint(endpoint?: string): string {
  const raw = (endpoint ?? '').trim().replace(/\/+$/, '');
  if (!raw) return DEFAULT_ENDPOINT_SCOPE;
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return raw.toLowerCase();
  }
}

export function normalizeDraftAccount(account?: string): string {
  const raw = (account ?? '').trim();
  return raw || ANONYMOUS_ACCOUNT_SCOPE;
}

export function hasExplicitDraftAccount(scope?: DraftScopeIdentity): boolean {
  if (typeof scope?.explicitAccount === 'boolean') return scope.explicitAccount;
  const normalized = normalizeDraftAccount(scope?.account);
  return normalized !== ANONYMOUS_ACCOUNT_SCOPE && normalized !== 'local';
}

export function buildDraftStorageKey(path: string, scope?: DraftScopeIdentity): string {
  return `${DRAFT_SYNC_KEY_PREFIX}${JSON.stringify([
    normalizeDraftEndpoint(scope?.endpoint),
    normalizeDraftAccount(scope?.account),
    path,
  ])}`;
}

export function hashDraftText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

export function makeDraftTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tab_${crypto.randomUUID()}`;
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function getOrCreateDraftTabId(): string {
  if (typeof window !== 'undefined') {
    try {
      const storage = window.sessionStorage;
      if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
        const existing = storage.getItem(DRAFT_TAB_ID_KEY)?.trim();
        if (existing) return existing;
        const created = makeDraftTabId();
        storage.setItem(DRAFT_TAB_ID_KEY, created);
        const persisted = storage.getItem(DRAFT_TAB_ID_KEY)?.trim();
        if (persisted) return persisted;
      }
    } catch {
      // Fall back to a module-scoped ID when sessionStorage is unavailable or throws.
    }
  }
  if (!fallbackDraftTabId) fallbackDraftTabId = makeDraftTabId();
  return fallbackDraftTabId;
}

export function readDraftSyncState(storageKey: string): DraftSyncMeta | null {
  const raw = readLocalJson<Record<string, unknown> | null>(storageKey, null);
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.revision !== 'number' || !Number.isFinite(raw.revision)) return null;
  const dirty = Boolean(raw.dirty);
  const ownerTabId = typeof raw.ownerTabId === 'string' && raw.ownerTabId ? raw.ownerTabId : undefined;
  const textHash = typeof raw.textHash === 'string' && raw.textHash ? raw.textHash : undefined;
  return {
    revision: raw.revision,
    dirty,
    ...(dirty && ownerTabId ? { ownerTabId } : {}),
    ...(dirty && textHash ? { textHash } : {}),
  };
}

export function writeDraftSyncState(storageKey: string, value: DraftSyncMeta): void {
  writeLocalJson(storageKey, value);
  if (typeof window === 'undefined') return;
  let storage: Storage | undefined;
  try { storage = window.localStorage; } catch { return; }
  if (!storage) return;

  const tracked = readLocalJson<string[]>(DRAFT_SYNC_LRU_KEY, []).filter(
    (key) => typeof key === 'string' && key.startsWith(DRAFT_SYNC_KEY_PREFIX) && key !== storageKey,
  );
  const existingTracked = new Set<string>(tracked);
  const untrackedLegacy: string[] = [];
  if (typeof storage.length === 'number' && typeof storage.key === 'function') {
    try {
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && key.startsWith(DRAFT_SYNC_KEY_PREFIX) && key !== storageKey && !existingTracked.has(key)) {
          untrackedLegacy.push(key);
        }
      }
    } catch { /* ignore storage enumeration restrictions */ }
  }
  const ordered = [
    ...untrackedLegacy,
    ...tracked.filter((key) => {
      try { return storage!.getItem(key) !== null; } catch { return true; }
    }),
    storageKey,
  ];
  while (ordered.length > MAX_DRAFT_SYNC_ENTRIES) {
    const oldest = ordered.shift();
    if (!oldest) break;
    try { storage.removeItem?.(oldest); } catch { /* ignore */ }
  }
  writeLocalJson(DRAFT_SYNC_LRU_KEY, ordered);
}

export function removeDraftSyncState(storageKey: string): void {
  if (typeof window === 'undefined') return;
  let storage: Storage | undefined;
  try { storage = window.localStorage; } catch { return; }
  if (!storage) return;
  try { storage.removeItem?.(storageKey); } catch { /* ignore */ }
  const tracked = readLocalJson<string[]>(DRAFT_SYNC_LRU_KEY, []);
  const nextTracked = tracked.filter((key) => typeof key === 'string' && key !== storageKey);
  if (nextTracked.length !== tracked.length) {
    writeLocalJson(DRAFT_SYNC_LRU_KEY, nextTracked);
  }
}

export function legacySessionDraftScopeKey(session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>): string {
  return `ah:${session.runnerId}::${session.hubSessionId}`;
}

export function buildSessionDraftScopeKey(
  session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
  scope?: DraftScopeIdentity,
): string {
  return `ah:${JSON.stringify([
    normalizeDraftEndpoint(scope?.endpoint),
    normalizeDraftAccount(scope?.account),
    session.runnerId,
    session.hubSessionId,
  ])}`;
}

export function readScopedSessionDraft(
  session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
  scope?: DraftScopeIdentity,
): string {
  const scoped = readSessionDraft(buildSessionDraftScopeKey(session, scope));
  if (scoped) return scoped;
  if (hasExplicitDraftAccount(scope)) return '';
  return readSessionDraft(legacySessionDraftScopeKey(session));
}

export function clearScopedSessionDraft(
  session: Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
  scope?: DraftScopeIdentity,
  expectedText?: string,
): void {
  const scopedKey = buildSessionDraftScopeKey(session, scope);
  const scoped = readSessionDraft(scopedKey);
  if (expectedText !== undefined && scoped && scoped !== expectedText) return;
  writeSessionDraft(scopedKey, '');
  if (!hasExplicitDraftAccount(scope)) {
    writeSessionDraft(legacySessionDraftScopeKey(session), '');
  }
}

function extractDraftSnapshot(payload?: Record<string, unknown>): SharedDraftSnapshot | undefined {
  if (!payload) return undefined;
  const candidate = payload.draft && typeof payload.draft === 'object'
    ? (payload.draft as Record<string, unknown>)
    : payload;
  if (typeof candidate.text === 'string' && typeof candidate.revision === 'number' && Number.isFinite(candidate.revision)) {
    return { text: candidate.text, revision: candidate.revision };
  }
  return undefined;
}

export function classifyDraftError(error: unknown): ClassifiedDraftError {
  const errObj = error && typeof error === 'object'
    ? (error as { status?: unknown; code?: unknown; message?: unknown; name?: unknown; payload?: unknown })
    : null;
  const message = typeof errObj?.message === 'string' ? errObj.message : String(error ?? '');
  const code = (typeof errObj?.code === 'string' && errObj.code.trim()) || message;
  const statusFromMsg = /^HTTP_(\d{3})$/i.exec(code)?.[1];
  const status = typeof errObj?.status === 'number' ? errObj.status : (statusFromMsg ? Number(statusFromMsg) : undefined);
  const payload = errObj?.payload && typeof errObj.payload === 'object'
    ? (errObj.payload as Record<string, unknown>)
    : undefined;
  const remoteDraft = extractDraftSnapshot(payload);

  // Business 404s (e.g. an unbound session/device) must NEVER mark the whole gateway unsupported.
  if (BUSINESS_NOT_FOUND_RE.test(code)) {
    return { kind: 'server', status, code };
  }
  if (status === 404 || status === 405 || status === 501 || UNSUPPORTED_CODE_RE.test(code)) {
    return { kind: 'unsupported', status, code };
  }
  if (status === 409 || /^(HTTP_409|conflict|draft_conflict|revision_conflict|version_conflict|stale_revision)$/i.test(code)) {
    return { kind: 'conflict', status, code, remoteDraft };
  }
  if (status === 401 || status === 403 || code === 'authentication_required') {
    return { kind: 'auth', status, code };
  }
  if (
    error instanceof TypeError ||
    errObj?.name === 'AbortError' ||
    errObj?.name === 'TimeoutError' ||
    /network|fetch|timeout|abort|offline/i.test(code)
  ) {
    return { kind: 'network', status, code };
  }
  return { kind: 'server', status, code };
}

export function draftAction(local: string, remote: SharedDraftSnapshot, sync: DraftSyncMeta | null) {
  if (local === remote.text) return 'match';
  if (!sync) return !local ? 'pull' : (!remote.revision || !remote.text) ? 'push' : 'conflict';
  if (sync.revision === remote.revision) return sync.dirty ? 'push' : 'pull';
  return sync.dirty ? 'conflict' : 'pull';
}
