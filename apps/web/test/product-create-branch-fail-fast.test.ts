import { afterEach, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import {
  branchProductSession,
  createProductSession,
  fetchProductBootstrap,
  resetAndroidLoopbackTokenCacheForTest,
} from '../src/state/productApiClient';
import { LS_PRODUCT_KEYS } from '../src/state/productAndroidBridge';

afterEach(() => {
  vi.unstubAllGlobals();
  resetAndroidLoopbackTokenCacheForTest();
});

function entry(id: string, parentId: string | null, kind: SessionTreeEntry['kind'] = 'assistant'): SessionTreeEntry {
  return { id, parentId, kind, timestamp: '2026-12-21T00:00:00Z', harnessMode: 'pi-sovereign' };
}

function chatSession(sessionId: string, extra?: Partial<PersistentChatSession>): PersistentChatSession {
  return {
    sessionId,
    title: sessionId,
    pinned: false,
    archived: false,
    workspaceLabel: '',
    agentId: 'osmat',
    strengthProfile: 'auto',
    modelId: 'm1',
    effort: '',
    harnessMode: 'pi-sovereign',
    executionPlane: 'local',
    createdAt: '2026-12-21T00:00:00Z',
    updatedAt: '2026-12-21T00:00:00Z',
    entries: [],
    todos: [],
    ...extra,
  };
}

async function connectServerHub() {
  vi.stubGlobal('fetch', async () => Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} }));
  expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');
}

it('fails fast with null on remote createProductSession and android branchProductSession errors without writing localStorage', async () => {
  const storageMap = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
    removeItem: (k: string) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); },
  };
  vi.stubGlobal('localStorage', mockStorage);
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', protocol: 'http:', port: '4390', pathname: '/', search: '', hash: '' },
    localStorage: mockStorage,
    sessionStorage: mockStorage,
  });

  // 1. server-hub: HTTP 500, HTTP 503, and network failure on createProductSession return null and leave LS_PRODUCT_KEYS.sessions empty
  await connectServerHub();
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: false, error: 'db_error' }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: 'starting' }, { status: 503 }))
    .mockRejectedValueOnce(new Error('network down')));
  expect(await createProductSession({ sessionId: 's_hub_500', title: 'Hub 500' })).toBeNull();
  expect(await createProductSession({ sessionId: 's_hub_503', title: 'Hub 503' })).toBeNull();
  expect(await createProductSession({ sessionId: 's_hub_net', title: 'Hub Net' })).toBeNull();
  expect(mockStorage.getItem(LS_PRODUCT_KEYS.sessions)).toBeNull();

  // 2. android-standalone: HTTP 500, HTTP 503, and network failure on createProductSession and branchProductSession return null
  resetAndroidLoopbackTokenCacheForTest();
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4391', hostname: '127.0.0.1', protocol: 'http:', port: '4391', pathname: '/', search: '', hash: '' },
    localStorage: mockStorage,
    sessionStorage: mockStorage,
    OsmatAndroidBridge: { getLoopbackToken: () => 'tok_fail_fast' },
  });
  let failKind: 'http500' | 'http503' | 'network' = 'http500';
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.endsWith('/v1/android/status')) {
      return Response.json({ ok: true, version: '2.11.1', config: { defaultModel: 'm1' } });
    }
    if (url.endsWith('/v1/sessions') && method === 'GET') return Response.json({ ok: true, sessions: [] });
    if (url.endsWith('/v1/memory')) return Response.json({ ok: true, memoryMd: '', userMd: '' });
    if (url.endsWith('/v1/models/probe')) return Response.json({ ok: true, models: [] });
    if (method === 'POST' && (url.endsWith('/v1/sessions') || url.endsWith('/branch'))) {
      if (failKind === 'network') throw new Error('android loopback unreachable');
      if (failKind === 'http503') return Response.json({ ok: false, error: 'starting' }, { status: 503 });
      return Response.json({ ok: false, error: 'sqlite_busy' }, { status: 500 });
    }
    return Response.json({ ok: false }, { status: 404 });
  }));
  expect((await fetchProductBootstrap()).connectionMode).toBe('android-standalone');

  const source = chatSession('s_android_src', { entries: [entry('e1', null, 'user'), entry('e2', 'e1', 'assistant')] });
  expect(await createProductSession({ sessionId: 's_and_500', title: 'Android 500' })).toBeNull();
  expect(await branchProductSession('s_android_src', 'e2', source)).toBeNull();
  failKind = 'http503';
  expect(await createProductSession({ sessionId: 's_and_503', title: 'Android 503' })).toBeNull();
  expect(await branchProductSession('s_android_src', 'e2', source)).toBeNull();
  failKind = 'network';
  expect(await createProductSession({ sessionId: 's_and_net', title: 'Android Net' })).toBeNull();
  expect(await branchProductSession('s_android_src', 'e2', source)).toBeNull();
  expect(mockStorage.getItem(LS_PRODUCT_KEYS.sessions)).toBeNull();
  expect(mockStorage.getItem(LS_PRODUCT_KEYS.androidOverlay)).toBeNull();

  // 3. browser-local: creating and branching continue writing to LS_PRODUCT_KEYS.sessions
  resetAndroidLoopbackTokenCacheForTest();
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', protocol: 'http:', port: '4390', pathname: '/', search: '', hash: '' },
    localStorage: mockStorage,
    sessionStorage: mockStorage,
  });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  expect((await fetchProductBootstrap()).connectionMode).toBe('browser-local');
  const localCreated = await createProductSession({ sessionId: 's_local_1', title: 'Local 1' });
  expect(localCreated?.sessionId).toBe('s_local_1');
  const localBranched = await branchProductSession('s_android_src', 'e2', source);
  expect(localBranched?.parentSessionId).toBe('s_android_src');
  expect(localBranched?.entries.map((e) => e.id)).toEqual(['e1', 'e2']);
  expect(JSON.parse(mockStorage.getItem(LS_PRODUCT_KEYS.sessions) ?? '[]').length).toBe(2);
});
