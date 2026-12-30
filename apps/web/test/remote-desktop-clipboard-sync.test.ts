/**
 * Behavioral Regression Suite for Remote Clipboard Sync (`remote-desktop-clipboard-sync.test.ts`):
 * - Fail-closed `writeRunnerDesktopClipboard` requiring `written === true` and forwarding `AbortSignal`
 * - `RemoteDesktopStage` clipboard sync failure toast on `written: false`, rapid double-click superseding,
 *   unmount abort (including late clipboard permission rejection), and `runnerId` switch without stale toasts
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { hookState, resetHooks } = vi.hoisted(() => {
  const hookState = {
    sIdx: 0,
    rIdx: 0,
    cIdx: 0,
    eIdx: 0,
    stateSlots: [] as Array<{ value: unknown; setter: (next: unknown) => void }>,
    refSlots: [] as Array<{ current: unknown }>,
    callbackSlots: [] as Array<{ fn: unknown; deps: unknown[] | undefined }>,
    effects: [] as Array<{ deps: unknown[] | undefined; cleanup?: (() => void) | void }>,
    pendingEffects: [] as Array<{ idx: number; fn: () => (() => void) | void }>,
  };
  return {
    hookState,
    resetHooks: () => {
      for (const eff of hookState.effects) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
      }
      hookState.sIdx = 0;
      hookState.rIdx = 0;
      hookState.cIdx = 0;
      hookState.eIdx = 0;
      hookState.stateSlots.length = 0;
      hookState.refSlots.length = 0;
      hookState.callbackSlots.length = 0;
      hookState.effects.length = 0;
      hookState.pendingEffects.length = 0;
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const depsChanged = (prev: unknown[] | undefined, next: unknown[] | undefined) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const idx = hookState.sIdx++;
      if (!hookState.stateSlots[idx]) {
        const initVal = typeof initial === 'function' ? (initial as () => T)() : initial;
        const slot = {
          value: initVal as unknown,
          setter: (updater: unknown) => {
            slot.value = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(slot.value) : updater;
          },
        };
        hookState.stateSlots[idx] = slot;
      }
      return [hookState.stateSlots[idx]!.value as T, hookState.stateSlots[idx]!.setter] as const;
    },
    useRef: <T>(initial: T) => {
      const idx = hookState.rIdx++;
      if (!hookState.refSlots[idx]) hookState.refSlots[idx] = { current: initial };
      return hookState.refSlots[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => {
      const idx = hookState.cIdx++;
      const prev = hookState.callbackSlots[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.callbackSlots[idx] = { fn, deps };
      }
      return hookState.callbackSlots[idx]!.fn as T;
    },
    useEffect: (fn: () => (() => void) | void, deps?: unknown[]) => {
      const idx = hookState.eIdx++;
      const prev = hookState.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        if (prev && typeof prev.cleanup === 'function') prev.cleanup();
        hookState.effects[idx] = { deps };
        hookState.pendingEffects.push({ idx, fn });
      }
    },
  };
});

vi.mock('../src/styles/device-remote.css', () => ({}));
vi.mock('../src/components/Primitives', () => ({
  registerOverlayBackHandler: () => () => {},
}));

import { writeRunnerDesktopClipboard } from '../src/lib/remoteDesktopClient';
import { RemoteDesktopStage } from '../src/components/RemoteDesktopStage';
import { RemoteDesktopTopbar } from '../src/components/RemoteDesktopStageChrome';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function findElementByType(node: ReactNode, targetType: unknown): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findElementByType(item, targetType);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === targetType) return el;
  if (el.props && 'children' in el.props) {
    return findElementByType(el.props.children as ReactNode, targetType);
  }
  return null;
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
};

function renderStage(runnerId: string, onToast: (msg: string) => void, isEn = false) {
  hookState.sIdx = 0;
  hookState.rIdx = 0;
  hookState.cIdx = 0;
  hookState.eIdx = 0;
  const tree = RemoteDesktopStage({
    target: {
      deviceKey: runnerId,
      deviceName: `PC-${runnerId}`,
      runnerId,
      online: true,
      runningTaskCount: 0,
    },
    isMobile: false,
    isEn,
    onClose: () => {},
    onToast,
  });
  const pending = hookState.pendingEffects.splice(0);
  for (const eff of pending) {
    hookState.effects[eff.idx]!.cleanup = eff.fn();
  }
  const topbar = findElementByType(tree, RemoteDesktopTopbar);
  if (!topbar) throw new Error('RemoteDesktopTopbar not rendered');
  return topbar.props.onSyncClipboard as () => void;
}

function abortableResponse(gate: Promise<Response>, signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    void gate.then(
      (res) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(res);
      },
      (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

describe('Remote desktop clipboard sync fail-closed & lifecycle guards', () => {
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const setClipboardReadText = (readText: () => Promise<string>) => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { readText } },
    });
  };

  beforeEach(() => {
    resetHooks();
    const fakeWin = {
      location: {
        origin: 'http://127.0.0.1:4390',
        href: 'http://127.0.0.1:4390/',
        protocol: 'http:',
        hostname: '127.0.0.1',
        host: '127.0.0.1:4390',
        port: '4390',
        pathname: '/',
        search: '',
      },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };
    const fakeDoc = {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as Record<string, unknown>).window = fakeWin;
    (globalThis as Record<string, unknown>).document = fakeDoc;
  });

  afterEach(() => {
    resetHooks();
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).document = origDocument;
    if (origNavigator) {
      Object.defineProperty(globalThis, 'navigator', origNavigator);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    vi.restoreAllMocks();
  });

  it('fails closed on unconfirmed clipboard writes, accepts written: true, preserves offline/403, and forwards AbortSignal', async () => {
    for (const body of [{ ok: true }, { ok: true, written: false }, { ok: true, written: 'false' }]) {
      globalThis.fetch = async () => Response.json(body);
      const res = await writeRunnerDesktopClipboard('pc-1', 'hello');
      expect(res.ok).toBe(false);
      expect(res.status).toBe(200);
      expect(res.error).toBe('工作站未确认剪贴板写入');
      expect(res.data).toBeUndefined();
    }

    let seenSignal: AbortSignal | undefined;
    let seenPayload: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      seenPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return Response.json({ ok: true, written: true });
    }) as typeof fetch;

    const ac = new AbortController();
    const okRes = await writeRunnerDesktopClipboard('pc-1', 'hello', ac.signal);
    expect(okRes).toEqual({ ok: true, status: 200, data: { written: true } });
    expect(seenPayload).toEqual({ action: 'clipboard_set', text: 'hello' });
    expect(seenSignal).toBeDefined();

    // Preserves offline & 403 metadata for RemotePageDialog
    globalThis.fetch = async () => Response.json({ ok: false, error: 'runner_offline' }, { status: 503 });
    const offlineRes = await writeRunnerDesktopClipboard('pc-1', 'http://localhost:3000');
    expect(offlineRes.ok).toBe(false);
    expect(offlineRes.offline).toBe(true);
    expect(offlineRes.status).toBe(503);

    globalThis.fetch = async () => Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
    const forbiddenRes = await writeRunnerDesktopClipboard('pc-1', 'http://localhost:3000');
    expect(forbiddenRes.ok).toBe(false);
    expect(forbiddenRes.status).toBe(403);

    // Forwards AbortSignal and maps abort cleanly
    const abortCtrl = new AbortController();
    let abortedSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      abortedSignal = init?.signal ?? undefined;
      return abortableResponse(deferred<Response>().promise, init?.signal);
    }) as typeof fetch;
    const pending = writeRunnerDesktopClipboard('pc-1', 'hello', abortCtrl.signal);
    abortCtrl.abort();
    const aborted = await pending;
    expect(abortedSignal?.aborted).toBe(true);
    expect(aborted).toEqual({ ok: false, aborted: true, error: 'aborted', data: undefined });
  });

  it('shows failure toast on written: false and success toast on written: true in RemoteDesktopStage', async () => {
    const toasts: string[] = [];
    setClipboardReadText(async () => 'copied text');
    let clipboardReply: Record<string, unknown> = { ok: true, written: false };

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { action?: string };
      if (req.action === 'clipboard_set') return Response.json(clipboardReply);
      return abortableResponse(deferred<Response>().promise, init?.signal);
    }) as typeof fetch;

    const onSyncClipboard = renderStage('runner-a', (msg) => toasts.push(msg));
    onSyncClipboard();
    await flushMicrotasks();
    expect(toasts).toEqual(['工作站未确认剪贴板写入']);

    clipboardReply = { ok: true, written: true };
    onSyncClipboard();
    await flushMicrotasks();
    expect(toasts).toEqual(['工作站未确认剪贴板写入', '已同步剪贴板至远端电脑']);
  });

  it('supersedes rapid double-click clipboard syncs and suppresses stale toasts and writes', async () => {
    const toasts: string[] = [];
    const req1 = deferred<Response>();
    const req2 = deferred<Response>();
    const signals: Array<AbortSignal | undefined> = [];
    const texts: string[] = [];

    let readCount = 0;
    setClipboardReadText(async () => {
      readCount += 1;
      return readCount === 1 ? 'first' : 'second';
    });

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { action?: string; text?: string };
      if (req.action === 'clipboard_set') {
        signals.push(init?.signal ?? undefined);
        texts.push(req.text ?? '');
        const gate = signals.length === 1 ? req1.promise : req2.promise;
        return abortableResponse(gate, init?.signal);
      }
      return abortableResponse(deferred<Response>().promise, init?.signal);
    }) as typeof fetch;

    const onSyncClipboard = renderStage('runner-a', (msg) => toasts.push(msg));
    onSyncClipboard();
    await flushMicrotasks(2);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // Second click supersedes the first
    onSyncClipboard();
    await flushMicrotasks(2);
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(texts).toEqual(['first', 'second']);

    // Resolving req1 after abort produces no toast; only req2 produces a toast
    req1.resolve(Response.json({ ok: true, written: false }));
    await flushMicrotasks();
    expect(toasts).toEqual([]);

    req2.resolve(Response.json({ ok: true, written: true }));
    await flushMicrotasks();
    expect(toasts).toEqual(['已同步剪贴板至远端电脑']);

    // Superseding while readText() is still pending prevents stale write altogether
    const read1 = deferred<string>();
    const read2 = deferred<string>();
    let pendingReadCall = 0;
    const sentTexts: string[] = [];
    setClipboardReadText(() => {
      pendingReadCall += 1;
      return pendingReadCall === 1 ? read1.promise : read2.promise;
    });
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { action?: string; text?: string };
      if (req.action === 'clipboard_set') {
        sentTexts.push(req.text ?? '');
        return Response.json({ ok: true, written: true });
      }
      return abortableResponse(deferred<Response>().promise, init?.signal);
    }) as typeof fetch;

    onSyncClipboard();
    onSyncClipboard();
    read1.resolve('stale-read');
    read2.resolve('fresh-read');
    await flushMicrotasks();
    expect(sentTexts).toEqual(['fresh-read']);
    expect(toasts).toEqual(['已同步剪贴板至远端电脑', '已同步剪贴板至远端电脑']);
  });

  it('aborts in-flight clipboard sync on unmount and suppresses late permission-denied toast', async () => {
    const toasts: string[] = [];
    let clipboardSignal: AbortSignal | undefined;
    const reqGate = deferred<Response>();

    setClipboardReadText(async () => 'unmount-text');
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { action?: string };
      if (req.action === 'clipboard_set') {
        clipboardSignal = init?.signal ?? undefined;
        return abortableResponse(reqGate.promise, init?.signal);
      }
      return abortableResponse(deferred<Response>().promise, init?.signal);
    }) as typeof fetch;

    const onSyncClipboard = renderStage('runner-a', (msg) => toasts.push(msg));
    onSyncClipboard();
    await flushMicrotasks(2);
    expect(clipboardSignal?.aborted).toBe(false);

    // Unmount
    resetHooks();
    expect(clipboardSignal?.aborted).toBe(true);
    reqGate.resolve(Response.json({ ok: true, written: true }));
    await flushMicrotasks();
    expect(toasts).toEqual([]);

    // Late readText() rejection after unmount emits no permission-denied toast
    const readGate = deferred<string>();
    let writeCalled = false;
    setClipboardReadText(() => readGate.promise);
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { action?: string };
      if (req.action === 'clipboard_set') {
        writeCalled = true;
        return Response.json({ ok: true, written: true });
      }
      return abortableResponse(deferred<Response>().promise, init?.signal);
    }) as typeof fetch;

    const onSyncClipboard2 = renderStage('runner-a', (msg) => toasts.push(msg));
    onSyncClipboard2();
    resetHooks();
    readGate.reject(new Error('NotAllowedError'));
    await flushMicrotasks();
    expect(writeCalled).toBe(false);
    expect(toasts).toEqual([]);
  });

  it('aborts in-flight clipboard sync on runnerId switch and emits no stale toast', async () => {
    const toasts: string[] = [];
    let runnerASignal: AbortSignal | undefined;
    const runnerAGate = deferred<Response>();

    setClipboardReadText(async () => 'switch-text');
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { action?: string };
      if (req.action === 'clipboard_set') {
        runnerASignal = init?.signal ?? undefined;
        return abortableResponse(runnerAGate.promise, init?.signal);
      }
      return abortableResponse(deferred<Response>().promise, init?.signal);
    }) as typeof fetch;

    const onSyncRunnerA = renderStage('runner-a', (msg) => toasts.push(msg));
    onSyncRunnerA();
    await flushMicrotasks(2);
    expect(runnerASignal?.aborted).toBe(false);

    // Switch runnerId from runner-a to runner-b
    renderStage('runner-b', (msg) => toasts.push(msg));
    expect(runnerASignal?.aborted).toBe(true);

    runnerAGate.resolve(Response.json({ ok: true, written: true }));
    await flushMicrotasks();
    expect(toasts).toEqual([]);
  });
});
