import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOCAL_HUB_PORT,
  getDesktopHubPort,
  getDesktopLocalHubOrigin,
  isDesktopLocalHubRequestUrl,
  resetAndroidLoopbackTokenCacheForTest,
  resolveLoopbackStreamAuthHeaders,
  setDesktopHubPort,
  setDesktopHubToken,
  withAndroidLoopbackAuth,
} from '../src/state/productAndroidBridge';
import {
  fetchProductBootstrap,
  resolveHubApiUrl,
} from '../src/state/productApiClient';
import { probeDesktopControl } from '../src/utils/desktopDriverClient';
import {
  DESKTOP_SYSTEM_RESUMED_EVENT,
  ensureDesktopLocalHub,
  subscribeDesktopSystemResumed,
} from '../src/utils/tauriHostBridge';

const origWindow = (globalThis as { window?: unknown }).window;
const origFetch = globalThis.fetch;

afterEach(() => {
  resetAndroidLoopbackTokenCacheForTest();
  (globalThis as { window?: unknown }).window = origWindow;
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe('Desktop profile-scoped local Hub port discovery and power-resume bridge', () => {
  it('defaults to port 4390 when unset or invalid and switches auth/origin to active port', () => {
    expect(getDesktopHubPort()).toBe(DEFAULT_LOCAL_HUB_PORT);
    expect(getDesktopLocalHubOrigin()).toBe('http://127.0.0.1:4390');

    setDesktopHubPort(undefined);
    expect(getDesktopHubPort()).toBe(4390);
    setDesktopHubPort(0);
    expect(getDesktopHubPort()).toBe(4390);
    setDesktopHubPort(70000);
    expect(getDesktopHubPort()).toBe(4390);

    setDesktopHubPort(54321);
    setDesktopHubToken('iso_profile_tok');
    expect(getDesktopHubPort()).toBe(54321);
    expect(getDesktopLocalHubOrigin()).toBe('http://127.0.0.1:54321');

    expect(isDesktopLocalHubRequestUrl('http://127.0.0.1:54321/v1/sessions')).toBe(true);
    expect(isDesktopLocalHubRequestUrl('http://127.0.0.1:4390/v1/sessions')).toBe(false);

    const activeReq = withAndroidLoopbackAuth('http://127.0.0.1:54321/v1/sessions');
    expect(new Headers(activeReq.headers).get('X-Osmat-Token')).toBe('iso_profile_tok');

    const foreignReq = withAndroidLoopbackAuth('http://127.0.0.1:4390/v1/sessions');
    expect(new Headers(foreignReq.headers).get('X-Osmat-Token')).toBeNull();

    expect(resolveLoopbackStreamAuthHeaders('http://127.0.0.1:54321/v1/runs/stream')).toEqual({
      'X-Osmat-Token': 'iso_profile_tok',
    });
    expect(resolveLoopbackStreamAuthHeaders('http://127.0.0.1:4390/v1/runs/stream')).toEqual({});
  });

  it('propagates port and token from osmat_ensure_local_hub to productApiClient and desktopDriverClient', async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'osmat_ensure_local_hub') {
        return {
          ok: true,
          healthy: true,
          port: 51234,
          apiToken: 'hub_tok_51234',
        };
      }
      return null;
    });
    const storageMap = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: 'tauri.localhost', protocol: 'http:', port: '', search: '', origin: 'http://tauri.localhost' },
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v),
        removeItem: (k: string) => storageMap.delete(k),
      },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      __TAURI_INTERNALS__: { invoke: invokeMock },
    };

    const status = await ensureDesktopLocalHub();
    expect(status?.port).toBe(51234);
    expect(resolveHubApiUrl('/v1/sessions')).toBe('http://127.0.0.1:51234/v1/sessions');

    const requestedUrls: Array<{ url: string; token: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const token = new Headers(init?.headers).get('X-Osmat-Token');
      requestedUrls.push({ url, token });
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: '2.10.5',
            sessions: [],
            settings: {},
            models: [],
            agents: [],
            workspaces: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('server-hub');
    expect(requestedUrls[0]?.url).toContain('http://127.0.0.1:51234/v1/product/bootstrap');
    expect(requestedUrls[0]?.token).toBe('hub_tok_51234');

    const probe = await probeDesktopControl();
    expect(probe.ok).toBe(true);
    expect(requestedUrls[1]?.url).toBe('http://127.0.0.1:51234/v1/desktop/control-status');
    expect(requestedUrls[1]?.token).toBe('hub_tok_51234');
  });

  it('defaults to port 4390 when osmat_ensure_local_hub omits a valid port', async () => {
    setDesktopHubPort(55555);
    (globalThis as { window?: unknown }).window = {
      location: { hostname: 'tauri.localhost', protocol: 'http:', port: '', search: '' },
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async () => ({ ok: true, healthy: true, port: 0 })),
      },
    };

    await ensureDesktopLocalHub();
    expect(getDesktopHubPort()).toBe(4390);
    expect(resolveHubApiUrl('/v1/health')).toBe('http://127.0.0.1:4390/v1/health');
  });

  it('subscribes and unsubscribes to osmat://system-resumed via Tauri internals', async () => {
    const callbacks = new Map<number, (payload: unknown) => void>();
    let nextCbId = 1;
    const unregisterCallback = vi.fn((id: number) => {
      callbacks.delete(id);
    });
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'plugin:event|listen') return 77;
      return null;
    });
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: invokeMock,
        transformCallback: (cb: (payload: unknown) => void) => {
          const id = nextCbId++;
          callbacks.set(id, cb);
          return id;
        },
        unregisterCallback,
      },
    };

    const onResumed = vi.fn();
    const unsub = subscribeDesktopSystemResumed(onResumed);
    await Promise.resolve();

    expect(invokeMock).toHaveBeenCalledWith('plugin:event|listen', {
      event: DESKTOP_SYSTEM_RESUMED_EVENT,
      target: { kind: 'Any' },
      handler: 1,
    });

    callbacks.get(1)?.({ event: DESKTOP_SYSTEM_RESUMED_EVENT });
    expect(onResumed).toHaveBeenCalledTimes(1);

    unsub();
    expect(invokeMock).toHaveBeenCalledWith('plugin:event|unlisten', {
      event: DESKTOP_SYSTEM_RESUMED_EVENT,
      eventId: 77,
    });
    expect(unregisterCallback).toHaveBeenCalledWith(1);
  });
});
