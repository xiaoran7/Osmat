/**
 * Pre-release flush handshake & WebView2 close-to-tray continuity regression tests.
 * Verifies:
 * - Immediate scroll mirroring to localStorage + legacy sessionStorage fallback + 48-entry cap
 * - Synchronous pre-release flush inside closeDesktopWindow / releaseDesktopWebViewToTray
 * - Bounded osmat:prepare-release -> runPreReleaseFlush -> osmat_flush_complete handshake
 * - Zero dropped drafts or scroll anchors across 10 consecutive close-to-tray & reopen cycles
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  flushPreReleaseSync,
  readHistoryStart,
  readMessageAnchor,
  readPersistedStageState,
  readScrollPosition,
  readSessionDraft,
  registerPreReleaseFlushHandler,
  resetScrollMapCacheForTest,
  runPreReleaseFlush,
  saveScrollPosition,
  writePersistedStageState,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';
import {
  bindTauriPrepareReleaseListener,
  closeDesktopWindow,
  releaseDesktopWebViewToTray,
} from '../src/utils/tauriHostBridge';

interface MockStorage {
  map: Map<string, string>;
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
  clear: () => void;
}

function createMockStorage(): MockStorage {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
  };
}

function installMockBrowserEnv(invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const localStorage = createMockStorage();
  const sessionStorage = createMockStorage();
  const listeners = new Map<string, Set<(event: Event) => void>>();

  const win = {
    localStorage,
    sessionStorage,
    __TAURI_INTERNALS__: invoke ? { invoke } : undefined,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener: (type: string, fn: (event: Event) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (event: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: Event) => {
      for (const fn of Array.from(listeners.get(event.type) ?? [])) {
        fn(event);
      }
      return true;
    },
  };

  (globalThis as { window?: unknown }).window = win;
  (globalThis as { document?: unknown }).document = {
    hidden: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  return { win, localStorage, sessionStorage };
}

describe('pre-release flush handshake and scroll/draft continuity', () => {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origDocument = (globalThis as { document?: unknown }).document;
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    resetScrollMapCacheForTest();
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = origWindow;
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = origDocument;
  });

  it('persists scroll position and message anchor to localStorage immediately on pre-release flush and survives sessionStorage wipe', () => {
    const { sessionStorage } = installMockBrowserEnv();
    saveScrollPosition('local:sess-1', 640, 12, { id: 'msg-42', offset: -18 });

    // Before the 320ms debounce fires, simulate close-to-tray pre-release flush
    flushPreReleaseSync();

    // Simulate WebView2 destruction: sessionStorage + in-memory cache are wiped, localStorage survives
    sessionStorage.clear();
    resetScrollMapCacheForTest();

    expect(readScrollPosition('local:sess-1')).toBe(640);
    expect(readHistoryStart('local:sess-1')).toBe(12);
    expect(readMessageAnchor('local:sess-1')).toEqual({ id: 'msg-42', offset: -18 });
  });

  it('falls back to legacy sessionStorage scroll data when localStorage has no record yet and caps entries at 48', () => {
    const { sessionStorage } = installMockBrowserEnv();
    sessionStorage.setItem(
      'osmat.v25.scroll-positions',
      JSON.stringify({ 'legacy:sess': { top: 320, anchor: { id: 'm1', offset: 4 } } }),
    );
    resetScrollMapCacheForTest();
    expect(readScrollPosition('legacy:sess')).toBe(320);
    expect(readMessageAnchor('legacy:sess')).toEqual({ id: 'm1', offset: 4 });

    for (let i = 0; i < 60; i += 1) {
      saveScrollPosition(`cap:sess-${i}`, i * 10);
    }
    flushPreReleaseSync();
    resetScrollMapCacheForTest();

    expect(readScrollPosition('cap:sess-0')).toBeNull();
    expect(readScrollPosition('cap:sess-59')).toBe(590);
  });

  it('does not overwrite saved localStorage scroll records when closing without new scroll events', () => {
    const { sessionStorage } = installMockBrowserEnv();
    saveScrollPosition('local:keep', 480);
    flushPreReleaseSync();

    // Reopen WebView2 cleanly, do not scroll, then close immediately
    sessionStorage.clear();
    resetScrollMapCacheForTest();
    flushPreReleaseSync();

    resetScrollMapCacheForTest();
    expect(readScrollPosition('local:keep')).toBe(480);
  });

  it('flushes registered draft and scroll handlers synchronously before closeDesktopWindow and releaseDesktopWebViewToTray invoke Tauri', async () => {
    const events: string[] = [];
    const invoke = vi.fn(async (cmd: string) => {
      events.push(`invoke:${cmd}`);
      return true;
    });
    installMockBrowserEnv(invoke);

    let pendingDraft = 'unsaved prompt text';
    cleanups.push(
      registerPreReleaseFlushHandler(() => {
        writeSessionDraft('local:active', pendingDraft);
        events.push('flush:draft');
      }),
    );

    await closeDesktopWindow();
    expect(events).toEqual(['flush:draft', 'invoke:osmat_window_close']);
    expect(readSessionDraft('local:active')).toBe('unsaved prompt text');

    events.length = 0;
    pendingDraft = 'updated before tray release';
    await releaseDesktopWebViewToTray();
    expect(events).toEqual(['flush:draft', 'invoke:osmat_release_webview']);
    expect(readSessionDraft('local:active')).toBe('updated before tray release');
  });

  it('binds osmat:prepare-release, awaits bounded async flushes, and acknowledges osmat_flush_complete with the exact token', async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      return true;
    });
    const { win } = installMockBrowserEnv(invoke);
    cleanups.push(bindTauriPrepareReleaseListener());

    let asyncFlushed = false;
    cleanups.push(
      registerPreReleaseFlushHandler(async () => {
        await new Promise((r) => setTimeout(r, 15));
        asyncFlushed = true;
      }),
    );

    win.dispatchEvent(new CustomEvent('osmat:prepare-release', { detail: { token: 7 } }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({ cmd: 'osmat_flush_complete', args: { token: 7 } });
    });
    expect(asyncFlushed).toBe(true);
  });

  it('bounds hung async flush handlers and isolates thrown errors without blocking release', async () => {
    installMockBrowserEnv();
    cleanups.push(
      registerPreReleaseFlushHandler(() => {
        throw new Error('boom');
      }),
    );
    cleanups.push(
      registerPreReleaseFlushHandler(() => new Promise<void>(() => { /* intentionally never resolves */ })),
    );

    const start = Date.now();
    await runPreReleaseFlush(40);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(30);
    expect(elapsed).toBeLessThan(250);
  });

  it('preserves 100% of drafts and scroll anchors across 10 consecutive close-to-tray and reopen cycles', async () => {
    const { sessionStorage } = installMockBrowserEnv(async () => true);

    for (let cycle = 1; cycle <= 10; cycle += 1) {
      const draftText = `Cycle ${cycle} draft — 保持草稿与阅读位置`;
      const scrollTop = cycle * 125;
      const anchor = { id: `msg-${cycle}`, offset: -cycle };
      const unregister = registerPreReleaseFlushHandler(() => {
        writeSessionDraft('local:cycle-session', draftText);
      });

      saveScrollPosition('local:cycle-session', scrollTop, cycle, anchor);
      await releaseDesktopWebViewToTray();
      unregister();

      // Simulate full WebView2 destroy & fresh reopen
      sessionStorage.clear();
      resetScrollMapCacheForTest();

      expect(readSessionDraft('local:cycle-session')).toBe(draftText);
      expect(readScrollPosition('local:cycle-session')).toBe(scrollTop);
      expect(readHistoryStart('local:cycle-session')).toBe(cycle);
      expect(readMessageAnchor('local:cycle-session')).toEqual(anchor);
    }
  });

  it('reads legacy stage-state payloads without lastLocalSessionId or with non-string values as null', () => {
    const { localStorage } = installMockBrowserEnv();
    localStorage.setItem(
      'osmat.v25.stage-state',
      JSON.stringify({ stage: 'dovet', lastRemoteTarget: { runnerId: 'r-1', hubSessionId: 'h-1' } }),
    );
    expect(readPersistedStageState()).toEqual({
      stage: 'dovet',
      lastRemoteTarget: { runnerId: 'r-1', hubSessionId: 'h-1' },
      lastLocalSessionId: null,
    });

    for (const invalid of [42, true, { id: 's1' }, '   ']) {
      localStorage.setItem(
        'osmat.v25.stage-state',
        JSON.stringify({ stage: 'local', lastRemoteTarget: null, lastLocalSessionId: invalid }),
      );
      expect(readPersistedStageState().lastLocalSessionId).toBeNull();
    }
  });

  it('round-trips and clears lastLocalSessionId in osmat.v25.stage-state across WebView2 destroy cycles', () => {
    const { sessionStorage } = installMockBrowserEnv();
    writePersistedStageState({
      stage: 'local',
      lastRemoteTarget: null,
      lastLocalSessionId: 'sess-local-42',
    });

    sessionStorage.clear();
    expect(readPersistedStageState()).toEqual({
      stage: 'local',
      lastRemoteTarget: null,
      lastLocalSessionId: 'sess-local-42',
    });

    writePersistedStageState({
      stage: 'local',
      lastRemoteTarget: null,
      lastLocalSessionId: null,
    });
    expect(readPersistedStageState().lastLocalSessionId).toBeNull();
  });
});
