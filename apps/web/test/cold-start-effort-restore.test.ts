import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, PersistentChatSession } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';
import { resolveSelectedModelEffort } from '../src/state/composerPreferences';

function makeModel(id: string, supportedEfforts: ModelDescriptor['supportedEfforts']): ModelDescriptor {
  return {
    id,
    displayName: id,
    provider: 'openai',
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    modalities: { input: ['text'], output: ['text'] },
    reasoning: supportedEfforts.length > 0,
    supportedEfforts,
    preferredWireApi: 'responses',
  };
}

function makeSession(sessionId: string, modelId: string, effort: PersistentChatSession['effort']): PersistentChatSession {
  return {
    sessionId,
    title: sessionId,
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:01:00Z',
    agentId: 'osmat',
    modelId,
    effort,
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    strengthProfile: 'auto',
    entries: [
      {
        id: `e_${sessionId}`,
        parentId: null,
        kind: 'user',
        role: 'user',
        content: 'hello',
        createdAt: '2026-12-25T00:00:10Z',
      },
    ],
  };
}

function makeBootstrapResponse(params: {
  sessions: PersistentChatSession[];
  models: ModelDescriptor[];
  magpieConnected: boolean;
  errorCode?: string;
}) {
  return Response.json({
    ok: true,
    version: '2.11.1',
    sessions: params.sessions,
    memory: { memoryMd: '', userMd: '', memoryEntries: [], userEntries: [] },
    skills: [],
    checkpoints: [],
    settings: {
      upstreamBaseUrl: 'https://slow.example.com/v1',
      defaultModelId: params.models[0]?.id ?? 'openai/gpt-5.4',
      defaultHarnessMode: 'pi-sovereign',
      defaultExecutionPlane: 'cloud-hub',
    },
    hostCapabilities: { platform: 'node', workspaceRoot: '/ws' },
    models: params.models,
    magpieConnected: params.magpieConnected,
    ...(params.errorCode
      ? { magpieDiscovery: { connected: false, errorCode: params.errorCode, fallbackUsed: false } }
      : { magpieDiscovery: { connected: params.magpieConnected, fallbackUsed: false } }),
    agents: [{ id: 'osmat', name: 'Osmat', available: true }],
    workspaces: [],
  });
}

async function createProductStoreHarness(fetchImpl: typeof fetch, initialLocalSessionId?: string) {
  const storage = new Map<string, string>();
  const mockStorage = {
    get length() { return storage.size; },
    key: (i: number) => Array.from(storage.keys())[i] ?? null,
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
    clear: () => { storage.clear(); },
  };
  vi.stubGlobal('window', {
    location: new URL('http://127.0.0.1:4390/'),
    localStorage: mockStorage,
    sessionStorage: mockStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    requestAnimationFrame: (cb: () => void) => { cb(); return 0; },
  });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    getElementById: () => null,
  });
  vi.stubGlobal('fetch', fetchImpl);

  vi.resetModules();
  const stateSlots: unknown[] = [];
  const refSlots: Array<{ current: unknown }> = [];
  let stateIdx = 0;
  let refIdx = 0;

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: <T,>(initial: T | (() => T)) => {
        const i = stateIdx++;
        if (!(i in stateSlots)) {
          stateSlots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          stateSlots[i] = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[i] as T) : next;
        };
        return [stateSlots[i] as T, setter] as const;
      },
      useRef: <T,>(initial: T) => {
        const i = refIdx++;
        if (!(i in refSlots)) refSlots[i] = { current: initial };
        return refSlots[i] as { current: T };
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useMemo: <T,>(fn: () => T) => fn(),
      useEffect: () => {},
      useLayoutEffect: () => {},
    };
  });

  const { useProductStore } = await import('../src/state/useProductStore');
  return (): OsmatProductStore => {
    stateIdx = 0;
    refIdx = 0;
    return useProductStore(initialLocalSessionId ? { initialLocalSessionId } : undefined);
  };
}

describe('cold-start empty catalog session effort restoration', () => {
  afterEach(() => {
    vi.doUnmock('react');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('resolveSelectedModelEffort distinguishes empty catalog from known unsupported model', () => {
    const unsupportedCatalog = [makeModel('openai/gpt-4.1-mini', [])];
    expect(resolveSelectedModelEffort([], 'openai/gpt-5.4', 'high', { preserveOnEmptyCatalog: true })).toBe('high');
    expect(resolveSelectedModelEffort([], 'openai/gpt-5.4', 'invalid' as never, { preserveOnEmptyCatalog: true })).toBe('');
    expect(resolveSelectedModelEffort([], 'openai/gpt-5.4', 'high')).toBe('');
    expect(resolveSelectedModelEffort(unsupportedCatalog, 'openai/gpt-4.1-mini', 'high', { preserveOnEmptyCatalog: true })).toBe('');
  });

  it('preserves saved session effort across cold-start UPSTREAM_TIMEOUT empty catalog and keeps it when delayed catalog supports it', async () => {
    const savedSession = makeSession('sess-cold-supported', 'openai/gpt-5.4', 'high');
    let bootstrapCalls = 0;
    const renderStore = await createProductStoreHarness(vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        bootstrapCalls += 1;
        if (bootstrapCalls === 1) {
          return makeBootstrapResponse({
            sessions: [savedSession],
            models: [],
            magpieConnected: false,
            errorCode: 'UPSTREAM_TIMEOUT',
          });
        }
        return makeBootstrapResponse({
          sessions: [savedSession],
          models: [makeModel('openai/gpt-5.4', ['low', 'medium', 'high'])],
          magpieConnected: true,
        });
      }
      return Response.json({ ok: true, runs: [] });
    }) as typeof fetch, 'sess-cold-supported');

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    expect(store.activeSessionId).toBe('sess-cold-supported');
    expect(store.models).toEqual([]);
    expect(store.selectedModelId).toBe('openai/gpt-5.4');
    expect(store.effortLevel).toBe('high');

    // Delayed catalog succeeds with gpt-5.4 supporting high -> effort remains high
    await store.refreshBootstrap();
    store = renderStore();
    expect(store.models.map((m) => m.id)).toEqual(['openai/gpt-5.4']);
    expect(store.selectedModelId).toBe('openai/gpt-5.4');
    expect(store.effortLevel).toBe('high');
  });

  it('preserves saved effort during cold-start empty catalog, then clears it once delayed catalog confirms model does not support it', async () => {
    const sessionA = makeSession('sess-cold-unsupported', 'openai/gpt-4.1-mini', 'high');
    const sessionB = makeSession('sess-warm-unsupported', 'openai/gpt-4.1-mini', 'high');
    let bootstrapCalls = 0;
    const renderStore = await createProductStoreHarness(vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        bootstrapCalls += 1;
        if (bootstrapCalls === 1) {
          return makeBootstrapResponse({
            sessions: [sessionA, sessionB],
            models: [],
            magpieConnected: false,
            errorCode: 'UPSTREAM_TIMEOUT',
          });
        }
        return makeBootstrapResponse({
          sessions: [sessionA, sessionB],
          models: [makeModel('openai/gpt-4.1-mini', [])],
          magpieConnected: true,
        });
      }
      return Response.json({ ok: true, runs: [] });
    }) as typeof fetch, 'sess-cold-unsupported');

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    expect(store.activeSessionId).toBe('sess-cold-unsupported');
    expect(store.selectedModelId).toBe('openai/gpt-4.1-mini');
    expect(store.effortLevel).toBe('high');

    // Delayed catalog arrives without effort support -> reconciled to ''
    await store.refreshBootstrap();
    store = renderStore();
    expect(store.selectedModelId).toBe('openai/gpt-4.1-mini');
    expect(store.effortLevel).toBe('');

    // Switching to another session while catalog IS loaded immediately clamps unsupported effort to ''
    store.selectSession('sess-warm-unsupported');
    store = renderStore();
    expect(store.activeSessionId).toBe('sess-warm-unsupported');
    expect(store.effortLevel).toBe('');
  });
});
