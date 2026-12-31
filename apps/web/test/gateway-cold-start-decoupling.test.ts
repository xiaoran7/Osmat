/**
 * Behavioral regression tests for Web Gateway cold-start decoupling (`gateway-cold-start-decoupling.test.ts`).
 * Verifies:
 * 1. Gateway bootstrap returns `EMPTY_DECLARATIVE_MEMORY` and `[]` without loading `@osmat/harness`,
 *    while standalone memory/skill mutations load only the memory-and-skills subpath.
 * 2. `clearPlatformTenantCaches` clears browser storage keys even before runtime store hooks are
 *    registered, and invokes registered store reset hooks once registered.
 * 3. `osmatTheme` helpers preserve query/storage persistence, DOM attributes, Android bridge sync,
 *    and desktop theme sync hook invocation without a static `tauriHostBridge` dependency.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
    key(index: number) { return Array.from(store.keys())[index] ?? null; },
    removeItem(key: string) { store.delete(key); },
    setItem(key: string, value: string) { store.set(key, String(value)); },
  };
}

function createFakeWindow(options: {
  origin?: string;
  search?: string;
  prefersDark?: boolean;
  androidBridge?: Record<string, unknown>;
} = {}) {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const url = new URL(options.origin ?? 'https://gateway.example.test');
  const win = {
    localStorage,
    sessionStorage,
    location: {
      origin: url.origin,
      hostname: url.hostname,
      protocol: url.protocol,
      port: url.port,
      pathname: '/',
      search: options.search ?? '',
      hash: '',
    },
    matchMedia: (query: string) => ({
      media: query,
      matches: query.includes('prefers-color-scheme: dark') ? Boolean(options.prefersDark) : false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    ...(options.androidBridge ? { OsmatAndroidBridge: options.androidBridge } : {}),
  };
  return { win, localStorage, sessionStorage };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Gateway bootstrap harness lazy-loading', () => {
  it('returns EMPTY_DECLARATIVE_MEMORY and [] without loading @osmat/harness during gateway bootstrap', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_OSMAT_PLATFORM_MODE', 'gateway');
    const { win, localStorage, sessionStorage } = createFakeWindow();
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('sessionStorage', sessionStorage);

    const harnessLoaded = vi.fn();
    const memoryLoaded = vi.fn();
    vi.doMock('@osmat/harness/memory-and-skills', async () => {
      memoryLoaded();
      return vi.importActual('@osmat/harness/memory-and-skills');
    });
    vi.doMock('@osmat/harness', async () => {
      harnessLoaded();
      return vi.importActual<typeof import('@osmat/harness')>('@osmat/harness');
    });

    const { fetchProductBootstrap, mutateProductMemory } = await import('../src/state/productApiClient');
    const { EMPTY_DECLARATIVE_MEMORY } = await import('../src/state/productSseClient');

    const payload = await fetchProductBootstrap();
    expect(payload.connectionMode).toBe('platform-gateway');
    expect(payload.memory).toEqual(EMPTY_DECLARATIVE_MEMORY);
    expect(payload.skills).toEqual([]);
    expect(harnessLoaded).not.toHaveBeenCalled();
    expect(memoryLoaded).not.toHaveBeenCalled();

    const mutation = await mutateProductMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'On-demand gateway note',
    });
    expect(mutation.ok).toBe(true);
    expect(memoryLoaded).toHaveBeenCalledTimes(1);
    expect(harnessLoaded).not.toHaveBeenCalled();

    vi.doUnmock('@osmat/harness/memory-and-skills');
    vi.doUnmock('@osmat/harness');
  });
});

describe('platformCacheReset pre-auth storage wipe and hook registry', () => {
  it('clears tenant storage keys before runtime stores load and invokes hooks after registration', async () => {
    vi.resetModules();
    const { win, localStorage, sessionStorage } = createFakeWindow();
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('sessionStorage', sessionStorage);

    const {
      clearPlatformTenantCaches,
      registerPlatformTenantCacheResetHook,
    } = await import('../src/lib/platformCacheReset');

    // Seed tenant keys (static + dynamic) and non-tenant UI preferences before any store loads.
    localStorage.setItem('osmat.v25.agenthub-snapshot-cache', '{"runners":[]}');
    localStorage.setItem('osmat.v25.bootstrap-swr', '{"sessions":[]}');
    localStorage.setItem('osmat.v2.memory', '{"memoryRaw":"secret"}');
    localStorage.setItem('osmat.v2.skills', '[{"id":"s1"}]');
    localStorage.setItem('osmat.v2.sessions', '[{"sessionId":"s1"}]');
    localStorage.setItem('osmat.composer.["remote","r1"]', '{"model":"gpt-5"}');
    localStorage.setItem('osmat.archivedRemoteSessions.v1.ws-a', '["h:r1:s1"]');
    sessionStorage.setItem('osmat.v25.scroll-positions', '{"s1":120}');
    localStorage.setItem('osmat-theme', 'dark');
    localStorage.setItem('osmat.v24.ui-prefs', '{"locale":"zh"}');

    // Before App / runtime stores register hooks, storage keys are still wiped cleanly.
    clearPlatformTenantCaches();
    expect(localStorage.getItem('osmat.v25.agenthub-snapshot-cache')).toBeNull();
    expect(localStorage.getItem('osmat.v25.bootstrap-swr')).toBeNull();
    expect(localStorage.getItem('osmat.v2.memory')).toBeNull();
    expect(localStorage.getItem('osmat.v2.skills')).toBeNull();
    expect(localStorage.getItem('osmat.v2.sessions')).toBeNull();
    expect(localStorage.getItem('osmat.composer.["remote","r1"]')).toBeNull();
    expect(localStorage.getItem('osmat.archivedRemoteSessions.v1.ws-a')).toBeNull();
    expect(sessionStorage.getItem('osmat.v25.scroll-positions')).toBeNull();
    expect(localStorage.getItem('osmat-theme')).toBe('dark');
    expect(localStorage.getItem('osmat.v24.ui-prefs')).toBe('{"locale":"zh"}');

    // Register runtime store reset hooks and verify invocation + disposal.
    const hookA = vi.fn();
    const hookB = vi.fn();
    const unregisterA = registerPlatformTenantCacheResetHook(hookA);
    const unregisterB = registerPlatformTenantCacheResetHook(hookB);

    clearPlatformTenantCaches();
    expect(hookA).toHaveBeenCalledTimes(1);
    expect(hookB).toHaveBeenCalledTimes(1);

    unregisterA();
    clearPlatformTenantCaches();
    expect(hookA).toHaveBeenCalledTimes(1);
    expect(hookB).toHaveBeenCalledTimes(2);
    unregisterB();
  });
});

describe('Standalone osmatTheme helpers', () => {
  it('persists theme, updates DOM attributes, and syncs Android and registered desktop bridges', async () => {
    vi.resetModules();
    const setSystemBarAppearance = vi.fn();
    const { win, localStorage } = createFakeWindow({
      search: '?theme=dark',
      prefersDark: true,
      androidBridge: { setSystemBarAppearance },
    });
    const dataset: Record<string, string> = { backdropKind: 'default' };
    const meta = { content: '' };
    const doc = {
      documentElement: { dataset },
      querySelector: (selector: string) => (selector === 'meta[name="color-scheme"]' ? meta : null),
    };
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', localStorage);
    vi.stubGlobal('document', doc);

    const {
      applyOsmatTheme,
      readStoredOsmatTheme,
      registerDesktopThemeSync,
      resolveOsmatTheme,
    } = await import('../src/utils/osmatTheme');

    expect(readStoredOsmatTheme()).toBe('dark');
    expect(localStorage.getItem('osmat-theme')).toBe('dark');
    expect(resolveOsmatTheme('system')).toBe('dark');

    const desktopSync = vi.fn();
    registerDesktopThemeSync(desktopSync);

    const resolved = applyOsmatTheme('system');
    expect(resolved).toBe('dark');
    expect(dataset.theme).toBe('dark');
    expect(dataset.themeMode).toBe('system');
    expect(meta.content).toBe('light dark');
    expect(localStorage.getItem('osmat-theme')).toBe('system');
    expect(setSystemBarAppearance).toHaveBeenCalledWith(true, true);
    expect(desktopSync).toHaveBeenCalledWith(true, 'system');

    applyOsmatTheme('light', { persist: false });
    expect(dataset.theme).toBe('light');
    expect(dataset.themeMode).toBe('light');
    expect(meta.content).toBe('light');
    expect(localStorage.getItem('osmat-theme')).toBe('system');
    expect(desktopSync).toHaveBeenLastCalledWith(false, 'light');

    registerDesktopThemeSync(null);
  });
});
