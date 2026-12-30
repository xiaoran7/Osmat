/**
 * Regression tests for pushing an unsynced local draft over a cleared remote draft
 * (`{ text: '', revision > 0 }`) when no local sync baseline exists (`sync === null`),
 * while preserving optimistic concurrency (HTTP 409) and true conflict detection.
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readDraftSyncState,
  writeDraftSyncState,
} from '../src/lib/sharedDraftStorage';
import {
  buildDraftStorageKey,
  createSharedDraftSync,
  draftAction,
  resetDraftEndpointCapabilities,
  type SharedDraftErrorKind,
  type SharedDraftSnapshot,
  type SharedDraftStatus,
} from '../src/state/useSharedDraft';

function stubBrowserWindow() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  vi.stubGlobal('window', {
    localStorage: storage,
    sessionStorage: storage,
    location: new URL('http://localhost/'),
    addEventListener: (ev: string, fn: () => void) => {
      (winListeners.get(ev) ?? winListeners.set(ev, new Set()).get(ev)!).add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => { winListeners.get(ev)?.delete(fn); },
  });
  vi.stubGlobal('document', {
    hidden: false,
    documentElement: { lang: 'zh-CN' },
    addEventListener: (ev: string, fn: () => void) => {
      (docListeners.get(ev) ?? docListeners.set(ev, new Set()).get(ev)!).add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => { docListeners.get(ev)?.delete(fn); },
  });
  return { store };
}

describe('Shared draft sync — cleared remote draft without local sync baseline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetDraftEndpointCapabilities();
    stubBrowserWindow();
  });

  afterEach(() => {
    resetDraftEndpointCapabilities();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('returns push for cleared remote draft without sync baseline, and conflict for non-empty or diverged dirty drafts', () => {
    // Cleared remote draft (revision > 0, text === '') with no sync baseline should push local text
    expect(draftAction('fix login', { text: '', revision: 2 }, null)).toBe('push');
    // Uninitialized remote draft (revision === 0) continues to push
    expect(draftAction('fix login', { text: '', revision: 0 }, null)).toBe('push');
    // Empty local text with cleared remote draft matches
    expect(draftAction('', { text: '', revision: 2 }, null)).toBe('match');
    // Empty local text with non-empty remote draft pulls
    expect(draftAction('', { text: 'remote note', revision: 2 }, null)).toBe('pull');
    // Non-empty remote text without sync baseline remains a conflict
    expect(draftAction('fix login', { text: 'other device draft', revision: 2 }, null)).toBe('conflict');
    // Whitespace-only remote text is non-empty (!remote.text is false) and remains a conflict
    expect(draftAction('fix login', { text: '   ', revision: 2 }, null)).toBe('conflict');
    // Previously synced dirty local draft against a newer remote clear still conflicts
    expect(draftAction('fix login', { text: '', revision: 2 }, { revision: 1, dirty: true })).toBe('conflict');
    // Clean local baseline against a newer remote clear still pulls the clear
    expect(draftAction('old draft', { text: '', revision: 2 }, { revision: 1, dirty: false })).toBe('pull');
  });

  it('pushes local draft over cleared remote draft with remote.revision and enters synced without conflict', async () => {
    const endpoint = 'https://draft-cleared.example.com';
    const path = '/sessions/pc/hub-1/draft';
    const storageKey = buildDraftStorageKey(path, { endpoint, account: 'user:alice' });
    let text = 'fix login';
    const conflicts: Array<SharedDraftSnapshot | null> = [];
    const statuses: Array<{ status: SharedDraftStatus; error: SharedDraftErrorKind | null }> = [];
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];

    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: (d) => { conflicts.push(d); },
      onStatus: (status, error) => { statuses.push({ status, error }); },
      requestFn: async (reqPath, body) => {
        const record = body as Record<string, unknown>;
        requests.push({ path: reqPath, body: record });
        if (record.action === 'draft') {
          return { text: '', revision: 2 };
        }
        if (record.action === 'save_draft') {
          expect(record.revision).toBe(2);
          expect(record.text).toBe('fix login');
          return { text: String(record.text), revision: 3 };
        }
        throw new Error(`unexpected action: ${String(record.action)}`);
      },
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(requests).toEqual([
      { path, body: { action: 'draft' } },
      { path, body: { action: 'save_draft', text: 'fix login', revision: 2 } },
    ]);
    expect(text).toBe('fix login');
    expect(conflicts.at(-1)).toBeNull();
    expect(statuses.at(-1)).toEqual({ status: 'synced', error: null });
    expect(readDraftSyncState(storageKey)).toEqual({ revision: 3, dirty: false });

    engine.stop();
  });

  it('surfaces real conflict via handleConflictSnapshot when concurrent remote write rejects save_draft with HTTP 409', async () => {
    const endpoint = 'https://draft-409.example.com';
    const path = '/sessions/pc/hub-409/draft';
    const storageKey = buildDraftStorageKey(path, { endpoint, account: 'user:alice' });
    let text = 'fix login';
    let lastConflict: SharedDraftSnapshot | null = null;
    let lastStatus: SharedDraftStatus = 'idle';
    const requests: Array<Record<string, unknown>> = [];

    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: (d) => { lastConflict = d; },
      onStatus: (status) => { lastStatus = status; },
      requestFn: async (_reqPath, body) => {
        const record = body as Record<string, unknown>;
        requests.push(record);
        if (record.action === 'draft') {
          return { text: '', revision: 2 };
        }
        if (record.action === 'save_draft') {
          throw Object.assign(new Error('HTTP_409'), {
            status: 409,
            code: 'draft_conflict',
            payload: { draft: { text: 'concurrent edit from phone', revision: 3 } },
          });
        }
        throw new Error(`unexpected action: ${String(record.action)}`);
      },
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(requests).toEqual([
      { action: 'draft' },
      { action: 'save_draft', text: 'fix login', revision: 2 },
    ]);
    expect(lastStatus).toBe('conflict');
    expect(lastConflict).toEqual({ text: 'concurrent edit from phone', revision: 3 });
    expect(text).toBe('fix login');

    engine.stop();
  });

  it('still blocks on conflict when a dirty local draft diverges from a newer remote clear', async () => {
    const endpoint = 'https://draft-dirty-clear.example.com';
    const path = '/sessions/pc/hub-dirty/draft';
    const storageKey = buildDraftStorageKey(path, { endpoint, account: 'user:alice' });
    writeDraftSyncState(storageKey, { revision: 1, dirty: true });

    let text = 'local unsent edit';
    let lastConflict: SharedDraftSnapshot | null = null;
    let lastStatus: SharedDraftStatus = 'idle';
    const actions: string[] = [];

    const engine = createSharedDraftSync({
      path,
      storageKey,
      endpoint,
      getText: () => text,
      setText: (v) => { text = v; },
      onConflict: (d) => { lastConflict = d; },
      onStatus: (status) => { lastStatus = status; },
      requestFn: async (_reqPath, body) => {
        const record = body as Record<string, unknown>;
        actions.push(String(record.action));
        if (record.action === 'save_draft') {
          expect(record.revision).toBe(1);
          throw Object.assign(new Error('HTTP_409'), {
            status: 409,
            code: 'draft_conflict',
            payload: { draft: { text: '', revision: 2 } },
          });
        }
        return { text: '', revision: 2 };
      },
    });

    engine.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(actions).toEqual(['save_draft']);
    expect(lastStatus).toBe('conflict');
    expect(lastConflict).toEqual({ text: '', revision: 2 });
    expect(text).toBe('local unsent edit');

    engine.stop();
  });
});
