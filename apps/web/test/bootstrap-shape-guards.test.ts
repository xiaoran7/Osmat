import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { LS_PRODUCT_KEYS, readLocalJson, sortSessionsList } from '../src/state/productAndroidBridge';
import { DEFAULT_PRODUCT_SETTINGS, normalizeProductSettings } from '../src/state/productSseClient';
import { fetchProductBootstrap } from '../src/state/productApiClient';

function installMockLocalStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const localStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
  vi.stubGlobal('window', {
    localStorage,
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { protocol: 'http:', hostname: 'localhost', port: '5173', pathname: '/', search: '', hash: '', origin: 'http://localhost:5173' },
  });
  return store;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('readLocalJson runtime shape guards', () => {
  it('rejects mismatched object, array, and primitive shapes without modifying localStorage', () => {
    const store = installMockLocalStorage({
      [LS_PRODUCT_KEYS.settings]: 'null',
      [LS_PRODUCT_KEYS.sessions]: '{}',
      'osmat.test.array-null': 'null',
      'osmat.test.obj-array': '["a"]',
      'osmat.test.str': '123',
      'osmat.test.num': '"42"',
      'osmat.test.bool': '"true"',
      'osmat.test.bad-json': '{broken',
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(readLocalJson(LS_PRODUCT_KEYS.settings, DEFAULT_PRODUCT_SETTINGS)).toEqual(DEFAULT_PRODUCT_SETTINGS);
    expect(readLocalJson<PersistentChatSession[]>(LS_PRODUCT_KEYS.sessions, [])).toEqual([]);
    expect(readLocalJson<string[]>('osmat.test.array-null', [])).toEqual([]);
    expect(readLocalJson<Record<string, unknown>>('osmat.test.obj-array', { ok: true })).toEqual({ ok: true });
    expect(readLocalJson<string>('osmat.test.str', 'fallback')).toBe('fallback');
    expect(readLocalJson<number>('osmat.test.num', 7)).toBe(7);
    expect(readLocalJson<boolean>('osmat.test.bool', false)).toBe(false);
    expect(readLocalJson<Record<string, unknown>>('osmat.test.bad-json', {})).toEqual({});

    expect(warn).toHaveBeenCalledTimes(8);
    expect(warn.mock.calls[0]?.[0]).toContain(LS_PRODUCT_KEYS.settings);
    expect(warn.mock.calls[1]?.[0]).toContain(LS_PRODUCT_KEYS.sessions);
    expect(store.get(LS_PRODUCT_KEYS.settings)).toBe('null');
    expect(store.get(LS_PRODUCT_KEYS.sessions)).toBe('{}');
    expect(store.get('osmat.test.bad-json')).toBe('{broken');
  });

  it('preserves permissive behavior for null fallbacks and accepts valid matching shapes', () => {
    installMockLocalStorage({
      'osmat.test.nullable-arr': '[1,2]',
      'osmat.test.nullable-obj': '{"a":1}',
      'osmat.test.nullable-null': 'null',
      'osmat.test.str-ok': '"hello"',
      'osmat.test.num-ok': '42',
      'osmat.test.bool-ok': 'true',
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(readLocalJson<number[] | null>('osmat.test.nullable-arr', null)).toEqual([1, 2]);
    expect(readLocalJson<{ a: number } | null>('osmat.test.nullable-obj', null)).toEqual({ a: 1 });
    expect(readLocalJson<Record<string, unknown> | null>('osmat.test.nullable-null', null)).toBeNull();
    expect(readLocalJson<string>('osmat.test.str-ok', '')).toBe('hello');
    expect(readLocalJson<number>('osmat.test.num-ok', 0)).toBe(42);
    expect(readLocalJson<boolean>('osmat.test.bool-ok', false)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('normalizeProductSettings leaf-level sanitization', () => {
  it('handles settings="null" and non-object raw inputs safely', () => {
    installMockLocalStorage({ [LS_PRODUCT_KEYS.settings]: 'null' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(normalizeProductSettings(null)).toMatchObject(DEFAULT_PRODUCT_SETTINGS);
    expect(normalizeProductSettings(['chat'] as unknown as Record<string, unknown>)).toMatchObject(DEFAULT_PRODUCT_SETTINGS);
  });

  it('preserves valid sibling fields when sidebarPages or individual saved leaves are corrupt', () => {
    const store = installMockLocalStorage({
      [LS_PRODUCT_KEYS.settings]: JSON.stringify({
        sidebarPages: 'chat',
        startInstruction: 'keep this instruction',
        defaultModelId: 'gpt-5',
        defaultExecutionPlane: 'cloud-hub',
        upstreamBaseUrl: 'https://api.example.com',
        hasUpstreamApiKey: true,
        upstreamApiKeyMasked: 'sk-***1234',
        agentHubBaseUrl: 'https://hub.example.com',
        hasAgentHubAuth: true,
        agentHubTokenMasked: 'ah-***9999',
        agentHubAuthFingerprint: 'fp-1234',
        smartPcActiveMute: false,
      }),
    });

    const normalized = normalizeProductSettings(null);
    expect(normalized.sidebarPages).toEqual(DEFAULT_PRODUCT_SETTINGS.sidebarPages);
    expect(normalized.startInstruction).toBe('keep this instruction');
    expect(normalized.defaultModelId).toBe('gpt-5');
    expect(normalized.defaultExecutionPlane).toBe('cloud-hub');
    expect(normalized.upstreamBaseUrl).toBe('https://api.example.com');
    expect(normalized.hasUpstreamApiKey).toBe(true);
    expect(normalized.upstreamApiKeyMasked).toBe('sk-***1234');
    expect(normalized.agentHubBaseUrl).toBe('https://hub.example.com');
    expect(normalized.hasAgentHubAuth).toBe(true);
    expect(normalized.agentHubTokenMasked).toBe('ah-***9999');
    expect(normalized.agentHubAuthFingerprint).toBe('fp-1234');
    expect(normalized.smartPcActiveMute).toBe(false);
    expect(store.get(LS_PRODUCT_KEYS.settings)).toContain('"sidebarPages":"chat"');

    store.set(LS_PRODUCT_KEYS.settings, JSON.stringify({
      startInstruction: 123,
      defaultModelId: { bad: true },
      defaultExecutionPlane: 'not-a-plane',
      upstreamBaseUrl: 'https://valid.example.com',
      hasUpstreamApiKey: true,
      upstreamApiKeyMasked: 999,
      hasAgentHubAuth: 'yes',
      agentHubTokenMasked: ['bad'],
      agentHubAuthFingerprint: 456,
      sidebarPages: ['chat', 'devices'],
    }));

    const partial = normalizeProductSettings(null);
    expect(partial.startInstruction).toBe('');
    expect(partial.defaultModelId).toBe('');
    expect(partial.defaultExecutionPlane).toBe('hybrid-auto');
    expect(partial.upstreamBaseUrl).toBe('https://valid.example.com');
    expect(partial.hasUpstreamApiKey).toBe(true);
    expect(partial.upstreamApiKeyMasked).toBe('');
    expect(partial.hasAgentHubAuth).toBe(false);
    expect(partial.agentHubTokenMasked).toBe('');
    expect(partial.agentHubAuthFingerprint).toBe('');
    expect(partial.sidebarPages).toEqual(['chat', 'devices']);
  });
});

describe('sortSessionsList and offline bootstrap resilience', () => {
  it('guards non-array inputs and filters invalid session items while sorting valid ones', () => {
    expect(sortSessionsList(null as unknown as PersistentChatSession[])).toEqual([]);
    expect(sortSessionsList({} as unknown as PersistentChatSession[])).toEqual([]);

    const older = { sessionId: 's1', pinned: false, updatedAt: '2026-12-20T00:00:00Z' } as PersistentChatSession;
    const newer = { sessionId: 's2', pinned: false, updatedAt: '2026-12-22T00:00:00Z' } as PersistentChatSession;
    const pinned = { sessionId: 's3', pinned: true, updatedAt: '2026-12-19T00:00:00Z' } as PersistentChatSession;

    const sorted = sortSessionsList([
      null,
      'bad',
      [],
      { title: 'missing-id' },
      { sessionId: 123 },
      older,
      newer,
      pinned,
    ] as unknown as PersistentChatSession[]);

    expect(sorted.map((s) => s.sessionId)).toEqual(['s3', 's2', 's1']);
  });

  it('recovers cleanly during offline fetchProductBootstrap with corrupt settings and sessions payloads', async () => {
    const store = installMockLocalStorage({
      [LS_PRODUCT_KEYS.settings]: '{"sidebarPages":"chat","startInstruction":"preserved"}',
      [LS_PRODUCT_KEYS.sessions]: '{}',
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));

    const boot1 = await fetchProductBootstrap();
    expect(boot1.connectionMode).toBe('browser-local');
    expect(boot1.sessions).toEqual([]);
    expect(boot1.settings.sidebarPages).toEqual(DEFAULT_PRODUCT_SETTINGS.sidebarPages);
    expect(boot1.settings.startInstruction).toBe('preserved');
    expect(store.get(LS_PRODUCT_KEYS.sessions)).toBe('{}');

    store.set(LS_PRODUCT_KEYS.settings, 'null');
    store.set(LS_PRODUCT_KEYS.sessions, 'null');
    const boot2 = await fetchProductBootstrap();
    expect(boot2.connectionMode).toBe('browser-local');
    expect(boot2.sessions).toEqual([]);
    expect(boot2.settings).toMatchObject(DEFAULT_PRODUCT_SETTINGS);
  });
});

describe('useProductStore refreshBootstrap error recovery', () => {
  it('catches bootstrap rejections, exits connecting state to browser-local, logs warning, and reports via pushToast', async () => {
    installMockLocalStorage();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pushToast = vi.fn();
    const stateValues: unknown[] = [];
    const stateSetters: Array<(next: unknown) => void> = [];
    const effects: Array<() => unknown> = [];

    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>();
      return {
        ...actual,
        useState: (initial: unknown) => {
          const idx = stateValues.length;
          stateValues.push(typeof initial === 'function' ? (initial as () => unknown)() : initial);
          const setter = (next: unknown) => {
            stateValues[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateValues[idx]) : next;
          };
          stateSetters.push(setter);
          return [stateValues[idx], setter];
        },
        useRef: (initial: unknown) => ({ current: initial }),
        useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
        useMemo: <T>(fn: () => T) => fn(),
        useEffect: (fn: () => unknown) => { effects.push(fn); },
      };
    });
    vi.doMock('../src/state/productApiClient', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
      return {
        ...actual,
        readCachedProductBootstrap: () => null,
        fetchProductBootstrap: vi.fn(async () => { throw new Error('bootstrap exploded'); }),
      };
    });
    vi.doMock('../src/state/useProductStoreAux', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/state/useProductStoreAux')>();
      return {
        ...actual,
        useProductToasts: () => ({
          toasts: [],
          pushToast,
          dismissToast: vi.fn(),
          pauseToast: vi.fn(),
          resumeToast: vi.fn(),
        }),
      };
    });

    const { useProductStore } = await import('../src/state/useProductStore');
    const store = useProductStore();

    const labelIdx = stateValues.indexOf('正在连接服务…');
    expect(labelIdx).toBeGreaterThanOrEqual(0);
    const modeIdx = labelIdx - 1;
    stateSetters[modeIdx]?.('server-hub');

    await expect(store.refreshBootstrap()).resolves.toEqual({ ok: false, models: [] });

    expect(warn).toHaveBeenCalledWith('[osmat] Failed to refresh bootstrap:', expect.any(Error));
    expect(stateValues[modeIdx]).toBe('browser-local');
    expect(stateValues[labelIdx]).toBe('未连接本机服务');
    expect(pushToast).toHaveBeenCalledWith('初始化连接失败，已切换到本地模式');
  });
});
