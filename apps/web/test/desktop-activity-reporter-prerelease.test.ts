import { afterEach, describe, expect, it, vi } from 'vitest';

type ActivityEffectHarness = {
  cleanups: Array<() => void>;
};

let activeEffectHarness: ActivityEffectHarness | null = null;

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const harness = activeEffectHarness;
      if (!harness) return actual.useEffect(create, deps);
      const cleanup = create();
      if (typeof cleanup === 'function') harness.cleanups.push(cleanup);
    },
  };
});

import type { OsmatProductStore } from '../src/types/product';
import { resetAndroidLoopbackTokenCacheForTest } from '../src/state/productSseClient';
import { useDesktopActivityReporter } from '../src/state/useDesktopActivityReporter';
import { runPreReleaseFlush } from '../src/utils/experienceContinuity';

const origWindow = (globalThis as { window?: unknown }).window;
const origDocument = (globalThis as { document?: unknown }).document;
const origFetch = globalThis.fetch;

afterEach(() => {
  activeEffectHarness = null;
  resetAndroidLoopbackTokenCacheForTest();
  (globalThis as { window?: unknown }).window = origWindow;
  (globalThis as { document?: unknown }).document = origDocument;
  globalThis.fetch = origFetch;
});

describe('useDesktopActivityReporter pre-release flush', () => {
  it('awaits keepalive inactive presence during runPreReleaseFlush, deduplicates teardown events, and unregisters on unmount', async () => {
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    let hidden = false;
    let focused = true;

    const dispatchWin = (type: string) => {
      for (const fn of Array.from(winListeners.get(type) ?? [])) fn();
    };

    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4390', origin: 'http://127.0.0.1:4390', pathname: '/', search: '' },
      __TAURI_INTERNALS__: { invoke: vi.fn() },
      addEventListener: (type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    (globalThis as { document?: unknown }).document = {
      get hidden() {
        return hidden;
      },
      hasFocus: () => focused,
      addEventListener: (type: string, fn: () => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    const requests: Array<{ url: string; init?: RequestInit; body: Record<string, unknown> }> = [];
    const pendingInactiveResolvers: Array<(status?: number) => void> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url: String(input), init, body });
      if (body.active === false) {
        const status = await new Promise<number>((resolve) => {
          pendingInactiveResolvers.push((code = 200) => resolve(code));
        });
        return new Response(JSON.stringify({ ok: status >= 200 && status < 300, accepted: status < 300 }), { status });
      }
      return new Response(JSON.stringify({ ok: true, accepted: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const mountReporter = (mode: OsmatProductStore['connectionMode']) => {
      const harness: ActivityEffectHarness = { cleanups: [] };
      activeEffectHarness = harness;
      useDesktopActivityReporter(mode);
      activeEffectHarness = null;
      return () => {
        for (const cleanup of harness.cleanups.splice(0)) cleanup();
      };
    };

    // 1. Non-server-hub mode sends nothing and registers no pre-release flush handler
    const unmountBrowserLocal = mountReporter('browser-local');
    await runPreReleaseFlush(180);
    unmountBrowserLocal();
    expect(requests).toHaveLength(0);

    // 2. Active server-hub desktop session awaits inactive keepalive POST during runPreReleaseFlush
    const unmountFirst = mountReporter('server-hub');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain('/v1/desktop/presence');
    expect(requests[0]!.body).toMatchObject({ active: true, focused: true, visible: true, platform: 'tauri-desktop' });
    const firstClientId = requests[0]!.body.clientId;

    let flushResolved = false;
    const flushPromise = runPreReleaseFlush(180).then(() => {
      flushResolved = true;
    });
    await Promise.resolve();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.init?.keepalive).toBe(true);
    expect(requests[1]!.body).toMatchObject({ active: false, clientId: firstClientId, focused: false, visible: true });
    expect(flushResolved).toBe(false);

    // Duplicate blur, pagehide, and unmount while/after flushing do not send duplicate inactive requests
    dispatchWin('blur');
    dispatchWin('pagehide');
    unmountFirst();
    expect(requests).toHaveLength(2);

    pendingInactiveResolvers.shift()!(200);
    await flushPromise;
    expect(flushResolved).toBe(true);

    // 3. Prior blur still in-flight: runPreReleaseFlush awaits the same in-flight inactive POST without resolving early or duplicating
    const unmountSecond = mountReporter('server-hub');
    expect(requests).toHaveLength(3);
    expect(requests[2]!.body.active).toBe(true);
    dispatchWin('blur');
    expect(requests).toHaveLength(4);
    expect(requests[3]!.body.active).toBe(false);
    expect(requests[3]!.init?.keepalive).toBeUndefined();

    let secondFlushResolved = false;
    const secondFlushPromise = runPreReleaseFlush(180).then(() => {
      secondFlushResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(secondFlushResolved).toBe(false);
    expect(requests).toHaveLength(4);

    pendingInactiveResolvers.shift()!(200);
    await secondFlushPromise;
    expect(secondFlushResolved).toBe(true);
    expect(requests).toHaveLength(4);

    // Already-succeeded blur does not send a duplicate request on subsequent flush
    await runPreReleaseFlush(180);
    expect(requests).toHaveLength(4);

    // Unmount unregisters flush handler: subsequent focus/flush does not invoke stale handler
    unmountSecond();
    hidden = false;
    focused = true;
    await runPreReleaseFlush(180);
    expect(requests).toHaveLength(4);
    expect(winListeners.get('blur')?.size ?? 0).toBe(0);
    expect(winListeners.get('pagehide')?.size ?? 0).toBe(0);
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);

    // 4. Prior blur in-flight fails: runPreReleaseFlush retries once with keepalive: true and awaits retry completion
    const unmountThird = mountReporter('server-hub');
    expect(requests).toHaveLength(5);
    expect(requests[4]!.body.active).toBe(true);
    dispatchWin('blur');
    expect(requests).toHaveLength(6);
    expect(requests[5]!.body.active).toBe(false);
    expect(requests[5]!.init?.keepalive).toBeUndefined();

    let thirdFlushResolved = false;
    const thirdFlushPromise = runPreReleaseFlush(180).then(() => {
      thirdFlushResolved = true;
    });
    await Promise.resolve();
    expect(thirdFlushResolved).toBe(false);

    pendingInactiveResolvers.shift()!(500);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(thirdFlushResolved).toBe(false);
    expect(requests).toHaveLength(7);
    expect(requests[6]!.body.active).toBe(false);
    expect(requests[6]!.init?.keepalive).toBe(true);

    pendingInactiveResolvers.shift()!(200);
    await thirdFlushPromise;
    expect(thirdFlushResolved).toBe(true);
    unmountThird();
    expect(requests).toHaveLength(7);
  });
});
