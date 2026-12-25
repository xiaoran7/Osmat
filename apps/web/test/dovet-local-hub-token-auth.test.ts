/**
 * Regression tests for unified local Hub query-token auth in `dovetPluginClient.ts`
 * and `osmat:hub-token-ready` recovery in `useDovetPluginStore.ts` (`dovet-local-hub-token-auth.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import {
  buildDovetFileProxyUrl,
  subscribeDovetLiveStream,
} from '../src/lib/dovetPluginClient';
import {
  isDesktopLocalHubRequestUrl,
  resetAndroidLoopbackTokenCacheForTest,
  setStoredGatewayBaseUrl,
} from '../src/state/productApiClient';
import {
  setDesktopHubToken,
  syncAndroidLoopbackTokenFromNative,
} from '../src/state/productAndroidBridge';
import { useDovetPluginStore } from '../src/state/useDovetPluginStore';

function renderHook<T>(h: HookHarness, fn: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    activeHarness = null;
  }
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHook(h: HookHarness): void {
  for (const eff of h.effects) {
    eff?.cleanup?.();
  }
  h.effects = [];
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, Set<EventListener>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: EventListener): void {
    this.listeners.get(type)?.delete(fn);
  }

  close(): void {
    this.closed = true;
  }
}

function createFakeWindow(loc: Partial<Location>) {
  const storage = new Map<string, string>();
  const target = new EventTarget();
  const win = {
    location: {
      protocol: 'http:',
      hostname: 'tauri.localhost',
      port: '',
      origin: 'http://tauri.localhost',
      pathname: '/',
      search: '',
      ...loc,
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)); },
      removeItem: (k: string) => { storage.delete(k); },
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };
  return win;
}

describe('Dovet local hub query-token auth & osmat:hub-token-ready recovery', () => {
  const origWindow = globalThis.window;
  const origEventSource = globalThis.EventSource;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    FakeEventSource.instances = [];
    resetAndroidLoopbackTokenCacheForTest();
    setStoredGatewayBaseUrl('');
    (globalThis as unknown as { window?: unknown }).window = origWindow;
    (globalThis as unknown as { EventSource?: unknown }).EventSource = origEventSource;
    globalThis.fetch = origFetch;
  });

  it('appends desktop osmat_token for 127.0.0.1:4390 and Tauri relative URLs, and omits it for unrelated origins', () => {
    const token = ['desk', 'hub', 'token', 'abc'].join('-');
    const uuid = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    (globalThis as unknown as { window: unknown }).window = createFakeWindow({
      protocol: 'http:',
      hostname: 'tauri.localhost',
      port: '',
      origin: 'http://tauri.localhost',
    });
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
    setDesktopHubToken(token);

    // Tauri desktop resolves relative paths to http://127.0.0.1:4390/...
    expect(buildDovetFileProxyUrl(uuid, 'preview.png', false)).toBe(
      `http://127.0.0.1:4390/v1/plugins/dovet/file/${uuid}/preview.png?osmat_token=${encodeURIComponent(token)}`,
    );
    expect(buildDovetFileProxyUrl(uuid, 'preview.png', true)).toBe(
      `http://127.0.0.1:4390/v1/plugins/dovet/file/${uuid}/preview.png?download=1&osmat_token=${encodeURIComponent(token)}`,
    );
    expect(isDesktopLocalHubRequestUrl(`/v1/plugins/dovet/file/${uuid}/preview.png`)).toBe(true);

    const unsubLocal = subscribeDovetLiveStream({ onEvent: () => {} });
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0]?.url).toBe(
      `http://127.0.0.1:4390/v1/plugins/dovet/stream?osmat_token=${encodeURIComponent(token)}`,
    );
    unsubLocal();

    // Unrelated external origin must NEVER receive desktop hub token
    setStoredGatewayBaseUrl('https://remote-hub.example.com');
    expect(buildDovetFileProxyUrl(uuid, 'preview.png', false)).toBe(
      `https://remote-hub.example.com/v1/plugins/dovet/file/${uuid}/preview.png`,
    );
    expect(buildDovetFileProxyUrl(uuid, 'preview.png', true)).toBe(
      `https://remote-hub.example.com/v1/plugins/dovet/file/${uuid}/preview.png?download=1`,
    );
    const unsubExt = subscribeDovetLiveStream({ onEvent: () => {} });
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1]?.url).toBe('https://remote-hub.example.com/v1/plugins/dovet/stream');
    unsubExt();
  });

  it('uses Android loopback token on Android loopback runtime without leaking desktop token', () => {
    const deskToken = ['desk', 'token', '999'].join('-');
    const androidToken = ['android', 'loop', '4391'].join('-');
    const uuid = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    (globalThis as unknown as { window: unknown }).window = createFakeWindow({
      protocol: 'http:',
      hostname: '127.0.0.1',
      port: '4391',
      origin: 'http://127.0.0.1:4391',
    });
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
    setDesktopHubToken(deskToken);
    syncAndroidLoopbackTokenFromNative(androidToken);

    expect(buildDovetFileProxyUrl(uuid, 'photo.jpg', false)).toBe(
      `/v1/plugins/dovet/file/${uuid}/photo.jpg?osmat_token=${encodeURIComponent(androidToken)}`,
    );
    const unsub = subscribeDovetLiveStream({ onEvent: () => {} });
    expect(FakeEventSource.instances[0]?.url).toBe(
      `/v1/plugins/dovet/stream?osmat_token=${encodeURIComponent(androidToken)}`,
    );
    unsub();
  });

  it('reconnects Dovet SSE and bumps streamNonce when osmat:hub-token-ready fires', async () => {
    const token1 = ['desk', 'token', 'v1'].join('-');
    const token2 = ['desk', 'token', 'v2'].join('-');
    const uuid = 'cccccccccccccccccccccccccccccccc';
    (globalThis as unknown as { window: unknown }).window = createFakeWindow({
      protocol: 'http:',
      hostname: 'tauri.localhost',
      port: '',
      origin: 'http://tauri.localhost',
    });
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

    const enabledConfig = {
      enabled: true,
      serverUrl: 'https://relay.example.com',
      effectiveServerUrl: 'https://relay.example.com',
      hasAuthCode: true,
      authCodePreview: '••••',
      defaultRoom: 'osmat',
      senderId: 'osmat',
      senderName: 'Osma',
      autoDiscoverLocalConfig: true,
      enableAgentTools: true,
      configSource: 'saved',
    };

    let configCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith('/v1/plugins/dovet/config')) {
        configCalls += 1;
        // Simulate 401 before token1 arrives
        if (!headers.get('X-Osmat-Token')) {
          return new Response(JSON.stringify({ ok: false, error: 'API_TOKEN_REQUIRED' }), { status: 401 });
        }
        return new Response(JSON.stringify({ ok: true, config: enabledConfig }), { status: 200 });
      }
      if (url.endsWith('/v1/plugins/dovet/channels')) {
        return new Response(JSON.stringify({ ok: true, channels: [] }), { status: 200 });
      }
      if (url.includes('/v1/plugins/dovet/messages')) {
        return new Response(JSON.stringify({ ok: true, room: 'osmat', items: [], hasMore: false, total: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const harness = createHookHarness();
    const renderStore = () =>
      renderHook(harness, () =>
        useDovetPluginStore({
          connectionMode: 'local-hub',
          isDovetStageActive: true,
          onToast: () => {},
        }),
      );

    // 1. Initial mount before desktop token is hydrated -> config fetch hits 401
    renderStore();
    flushEffects(harness);
    await new Promise((r) => setTimeout(r, 0));
    expect(configCalls).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(0);

    // 2. Desktop token hydrates -> osmat:hub-token-ready triggers reloadConfig -> SSE connects with token1
    setDesktopHubToken(token1);
    await new Promise((r) => setTimeout(r, 0));
    const storeV1 = renderStore();
    flushEffects(harness);
    expect(configCalls).toBe(2);
    expect(storeV1.config.enabled).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0]?.url).toBe(
      `http://127.0.0.1:4390/v1/plugins/dovet/stream?osmat_token=${encodeURIComponent(token1)}`,
    );
    expect(buildDovetFileProxyUrl(uuid, 'a.png', false)).toContain(`osmat_token=${encodeURIComponent(token1)}`);

    // 3. Hub restarts and rotates token -> osmat:hub-token-ready bumps streamNonce, closes old ES, reconnects with token2
    setDesktopHubToken(token2);
    const storeV2 = renderStore();
    flushEffects(harness);
    expect(storeV2).not.toBe(storeV1);
    expect((storeV2.streamNonce ?? 0)).toBeGreaterThan(storeV1.streamNonce ?? 0);
    expect(FakeEventSource.instances[0]?.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1]?.url).toBe(
      `http://127.0.0.1:4390/v1/plugins/dovet/stream?osmat_token=${encodeURIComponent(token2)}`,
    );
    expect(buildDovetFileProxyUrl(uuid, 'a.png', false)).toContain(`osmat_token=${encodeURIComponent(token2)}`);

    unmountHook(harness);
  });
});
