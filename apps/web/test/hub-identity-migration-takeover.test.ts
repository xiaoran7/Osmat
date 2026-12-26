/**
 * Regression tests verifying that a single `migrateRemoteHubIdentityState` transition
 * preserves scroll continuity (`migrateScrollPosition`), shared-draft sync metadata
 * (`migrateSharedDraftSyncState`), and remote session preferences (`migrateRemoteSessionPreference`)
 * together, including when the destination session already holds a draft and scroll position.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateRemoteHubIdentityState } from '../src/lib/remoteCandidateConnect';
import { composerKey } from '../src/state/composerPreferences';
import {
  getPendingPreferenceCount,
  normalizePreferenceScopeKey,
  rememberRemoteSession,
  resetRemotePreferenceStateForTest,
  sessionChoice,
} from '../src/state/remoteSessionPreferences';
import { remoteQueuePath } from '../src/state/useRemotePromptQueue';
import {
  buildDraftStorageKey,
  buildSessionDraftScopeKey,
  draftAction,
  type DraftScopeIdentity,
} from '../src/state/useSharedDraft';
import {
  readHistoryStart,
  readMessageAnchor,
  readScrollPosition,
  readSessionDraft,
  resetScrollMapCacheForTest,
  resetSessionDraftCacheForTest,
  saveScrollPosition,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
}

describe('migrateRemoteHubIdentityState combined takeover migration', () => {
  beforeEach(() => {
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', {
      localStorage,
      sessionStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    resetSessionDraftCacheForTest();
    resetScrollMapCacheForTest();
    resetRemotePreferenceStateForTest();
  });

  afterEach(() => {
    resetSessionDraftCacheForTest();
    resetScrollMapCacheForTest();
    resetRemotePreferenceStateForTest();
    vi.unstubAllGlobals();
  });

  it('migrates scroll position, draft text, draft sync metadata, and session preferences in a single transition', () => {
    const scope: DraftScopeIdentity = { endpoint: 'https://gw.example.com', account: 'alice', explicitAccount: true };
    const scopeKey = normalizePreferenceScopeKey(scope);
    const runnerId = 'pc-1';
    const fromHub = 'hub-preview';
    const toHub = 'hub-controlled';

    const fromDraftKey = buildSessionDraftScopeKey({ runnerId, hubSessionId: fromHub }, scope);
    const toDraftKey = buildSessionDraftScopeKey({ runnerId, hubSessionId: toHub }, scope);
    const fromSyncKey = buildDraftStorageKey(remoteQueuePath({ runnerId, hubSessionId: fromHub }), scope);
    const toSyncKey = buildDraftStorageKey(remoteQueuePath({ runnerId, hubSessionId: toHub }), scope);
    const fromScrollKey = `ah:${runnerId}::${fromHub}`;
    const toScrollKey = `ah:${runnerId}::${toHub}`;

    writeSessionDraft(fromDraftKey, 'draft before takeover');
    window.localStorage.setItem(fromSyncKey, JSON.stringify({ revision: 3, dirty: true }));
    window.localStorage.setItem('osmat.draft-sync-lru', JSON.stringify([fromSyncKey]));
    saveScrollPosition(fromScrollKey, 720, 16, { id: 'msg-42', offset: 28 });
    rememberRemoteSession(
      runnerId,
      fromHub,
      { model: 'gpt-5', custom: false, effort: 'high', permissionMode: 'bypassPermissions' },
      undefined,
      { scope },
    );
    const migrateAttachments = vi.fn();

    expect(
      migrateRemoteHubIdentityState({
        runnerId,
        fromHubSessionId: fromHub,
        toHubSessionId: toHub,
        draftScope: scope,
        migrateAttachments,
      }),
    ).toBe(true);

    // Draft text & shared-draft sync metadata migrated together
    expect(readSessionDraft(toDraftKey)).toBe('draft before takeover');
    expect(readSessionDraft(fromDraftKey)).toBe('');
    expect(window.localStorage.getItem(fromSyncKey)).toBeNull();
    const migratedSync = JSON.parse(window.localStorage.getItem(toSyncKey) ?? 'null') as {
      revision: number;
      dirty: boolean;
    } | null;
    expect(migratedSync).toEqual({ revision: 3, dirty: true });
    expect(JSON.parse(window.localStorage.getItem('osmat.draft-sync-lru') ?? '[]')).toEqual([toSyncKey]);
    expect(draftAction('draft before takeover', { text: 'remote v3', revision: 3 }, migratedSync)).toBe('push');

    // Scroll position, historyStart, and message anchor migrated together
    expect(readScrollPosition(toScrollKey)).toBe(720);
    expect(readHistoryStart(toScrollKey)).toBe(16);
    expect(readMessageAnchor(toScrollKey)).toEqual({ id: 'msg-42', offset: 28 });
    expect(readScrollPosition(fromScrollKey)).toBeNull();

    // Session composer preferences and pending patch migrated together
    expect(sessionChoice({ runnerId, hubSessionId: toHub }, scope)).toEqual({
      model: 'gpt-5',
      custom: false,
      effort: 'high',
      permissionMode: 'bypassPermissions',
    });
    expect(sessionChoice({ runnerId, hubSessionId: fromHub }, scope)).toEqual({});
    expect(getPendingPreferenceCount(scope)).toBe(1);
    const pendingRaw = JSON.parse(window.localStorage.getItem(composerKey('pending', scopeKey)) ?? '{}') as {
      entries?: Record<string, unknown>;
    };
    expect(pendingRaw.entries?.[`${runnerId}::${fromHub}`]).toBeUndefined();
    expect(pendingRaw.entries?.[`${runnerId}::${toHub}`]).toBeDefined();
    expect(migrateAttachments).toHaveBeenCalledWith(
      { runnerId, hubSessionId: fromHub },
      { runnerId, hubSessionId: toHub },
    );
  });

  it('preserves existing destination draft, draft sync metadata, and scroll position while still migrating preferences', () => {
    const scope: DraftScopeIdentity = { endpoint: 'https://gw.example.com', account: 'alice', explicitAccount: true };
    const runnerId = 'pc-1';
    const fromHub = 'hub-preview-existing';
    const toHub = 'hub-target-existing';

    const fromDraftKey = buildSessionDraftScopeKey({ runnerId, hubSessionId: fromHub }, scope);
    const toDraftKey = buildSessionDraftScopeKey({ runnerId, hubSessionId: toHub }, scope);
    const fromSyncKey = buildDraftStorageKey(remoteQueuePath({ runnerId, hubSessionId: fromHub }), scope);
    const toSyncKey = buildDraftStorageKey(remoteQueuePath({ runnerId, hubSessionId: toHub }), scope);
    const fromScrollKey = `ah:${runnerId}::${fromHub}`;
    const toScrollKey = `ah:${runnerId}::${toHub}`;

    // Destination already has a local draft (with lower revision sync metadata) and a scroll position
    writeSessionDraft(fromDraftKey, 'source draft');
    writeSessionDraft(toDraftKey, 'existing target draft');
    window.localStorage.setItem(fromSyncKey, JSON.stringify({ revision: 6, dirty: false }));
    window.localStorage.setItem(toSyncKey, JSON.stringify({ revision: 2, dirty: true }));
    window.localStorage.setItem('osmat.draft-sync-lru', JSON.stringify([fromSyncKey, toSyncKey]));
    saveScrollPosition(fromScrollKey, 320, 8, { id: 'old-msg', offset: 14 });
    saveScrollPosition(toScrollKey, 910, 24, { id: 'target-msg', offset: 6 });
    rememberRemoteSession(
      runnerId,
      fromHub,
      { model: 'claude-sonnet', custom: false, effort: 'medium', permissionMode: 'auto' },
      undefined,
      { scope },
    );

    expect(
      migrateRemoteHubIdentityState({
        runnerId,
        fromHubSessionId: fromHub,
        toHubSessionId: toHub,
        draftScope: scope,
      }),
    ).toBe(true);

    // Existing destination draft text AND its sync metadata must remain intact (not clobbered by source revision 6 clean state)
    expect(readSessionDraft(toDraftKey)).toBe('existing target draft');
    expect(readSessionDraft(fromDraftKey)).toBe('source draft');
    expect(JSON.parse(window.localStorage.getItem(toSyncKey) ?? 'null')).toEqual({ revision: 2, dirty: true });
    expect(JSON.parse(window.localStorage.getItem(fromSyncKey) ?? 'null')).toEqual({ revision: 6, dirty: false });
    expect(
      draftAction(
        'existing target draft',
        { text: 'remote v6', revision: 6 },
        JSON.parse(window.localStorage.getItem(toSyncKey) ?? 'null'),
      ),
    ).toBe('conflict');

    // Existing destination scroll position must remain intact
    expect(readScrollPosition(toScrollKey)).toBe(910);
    expect(readHistoryStart(toScrollKey)).toBe(24);
    expect(readMessageAnchor(toScrollKey)).toEqual({ id: 'target-msg', offset: 6 });
    expect(readScrollPosition(fromScrollKey)).toBe(320);

    // Session composer preferences still migrate to destination
    expect(sessionChoice({ runnerId, hubSessionId: toHub }, scope)).toEqual({
      model: 'claude-sonnet',
      custom: false,
      effort: 'medium',
      permissionMode: 'auto',
    });
    expect(sessionChoice({ runnerId, hubSessionId: fromHub }, scope)).toEqual({});

    // Destination with an existing unsynced draft (null sync metadata) must not inherit source clean sync metadata
    const fromHubNull = 'hub-preview-null-sync';
    const toHubNull = 'hub-target-null-sync';
    const toDraftNullKey = buildSessionDraftScopeKey({ runnerId, hubSessionId: toHubNull }, scope);
    const fromSyncNullKey = buildDraftStorageKey(remoteQueuePath({ runnerId, hubSessionId: fromHubNull }), scope);
    const toSyncNullKey = buildDraftStorageKey(remoteQueuePath({ runnerId, hubSessionId: toHubNull }), scope);
    writeSessionDraft(toDraftNullKey, 'unsynced local target draft');
    window.localStorage.setItem(fromSyncNullKey, JSON.stringify({ revision: 4, dirty: false }));
    expect(
      migrateRemoteHubIdentityState({
        runnerId,
        fromHubSessionId: fromHubNull,
        toHubSessionId: toHubNull,
        draftScope: scope,
      }),
    ).toBe(true);
    expect(readSessionDraft(toDraftNullKey)).toBe('unsynced local target draft');
    expect(window.localStorage.getItem(toSyncNullKey)).toBeNull();
    expect(draftAction('unsynced local target draft', { text: 'remote v5', revision: 5 }, null)).toBe('conflict');
  });
});
