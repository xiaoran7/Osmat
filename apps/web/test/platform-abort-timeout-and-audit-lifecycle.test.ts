/**
 * Regression tests for `platformFetch` caller-abort + timeout composition,
 * `fetchPlatformAudit` signal forwarding, `PlatformSystemAuditPanel` abort/unmount lifecycle,
 * and `PlatformDevicesPanel` post-unmount mutation guards
 * (`platform-abort-timeout-and-audit-lifecycle.test.ts`).
 * Author: Tanner
 */
import { type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OsmatProductStore } from '../src/types/product';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createAbortablePendingFetch() {
  const signals: Array<AbortSignal | undefined> = [];
  const urls: string[] = [];
  const deferreds: Array<Deferred<Response>> = [];
  const mock = vi.fn<typeof fetch>((input, init) => {
    urls.push(String(input));
    const signal = init?.signal ?? undefined;
    signals.push(signal);
    const deferred = createDeferred<Response>();
    deferreds.push(deferred);
    const onAbort = () => {
      deferred.reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }
    return deferred.promise;
  });
  return { mock, signals, urls, deferreds };
}

function installFakeAbortSignalTimeout() {
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    }, ms);
    return controller.signal;
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  } as unknown as Response;
}

function createDelayedBodyFetch(status = 200) {
  const signals: Array<AbortSignal | undefined> = [];
  const bodyDeferreds: Array<Deferred<unknown>> = [];
  let jsonCalls = 0;
  const mock = vi.fn<typeof fetch>((_input, init) => {
    const signal = init?.signal ?? undefined;
    signals.push(signal);
    const bodyDeferred = createDeferred<unknown>();
    bodyDeferreds.push(bodyDeferred);
    const response = {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => {
        jsonCalls += 1;
        const onAbort = () => {
          bodyDeferred.reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
        };
        if (signal?.aborted) {
          onAbort();
        } else {
          signal?.addEventListener('abort', onAbort, { once: true });
        }
        return bodyDeferred.promise;
      },
    } as unknown as Response;
    return Promise.resolve(response);
  });
  return { mock, signals, bodyDeferreds, getJsonCalls: () => jsonCalls };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

const hookHarness = vi.hoisted(() => {
  const stateSlots: unknown[] = [];
  const stateSetCounts: number[] = [];
  const refSlots: Array<{ current: unknown }> = [];
  const callbackSlots: Array<{ fn: unknown; deps?: readonly unknown[] }> = [];
  const effectDeps: Array<readonly unknown[] | undefined> = [];
  const effectCleanups: Array<(() => void) | undefined> = [];
  const pendingEffects: Array<{ idx: number; effect: () => void | (() => void) }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let callbackCursor = 0;
  let effectCursor = 0;
  let enabled = false;
  let totalStateSets = 0;

  return {
    locale: 'en' as 'en' | 'zh',
    reset() {
      stateSlots.length = 0;
      stateSetCounts.length = 0;
      refSlots.length = 0;
      callbackSlots.length = 0;
      effectDeps.length = 0;
      effectCleanups.length = 0;
      pendingEffects.length = 0;
      stateCursor = 0;
      refCursor = 0;
      callbackCursor = 0;
      effectCursor = 0;
      totalStateSets = 0;
      enabled = false;
    },
    enable() {
      enabled = true;
    },
    isEnabled() {
      return enabled;
    },
    getTotalStateSets() {
      return totalStateSets;
    },
    getStateSlots() {
      return stateSlots;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      callbackCursor = 0;
      effectCursor = 0;
      pendingEffects.length = 0;
    },
    flushEffects() {
      const queued = pendingEffects.splice(0, pendingEffects.length);
      for (const { idx, effect } of queued) {
        effectCleanups[idx]?.();
        const cleanup = effect();
        effectCleanups[idx] = typeof cleanup === 'function' ? cleanup : undefined;
      }
    },
    unmount() {
      for (let i = 0; i < effectCleanups.length; i += 1) {
        effectCleanups[i]?.();
        effectCleanups[i] = undefined;
      }
    },
    useState<T>(initial: T | (() => T)): readonly [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        stateSetCounts[idx] = 0;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        totalStateSets += 1;
        stateSetCounts[idx] = (stateSetCounts[idx] ?? 0) + 1;
        const prev = stateSlots[idx] as T;
        stateSlots[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [stateSlots[idx] as T, setState] as const;
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refCursor++;
      if (!(idx in refSlots)) {
        refSlots[idx] = { current: initial };
      }
      return refSlots[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
      const idx = callbackCursor++;
      const prev = callbackSlots[idx];
      const changed = !prev || !deps || !prev.deps || prev.deps.length !== deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        callbackSlots[idx] = { fn, deps };
      }
      return callbackSlots[idx]!.fn as T;
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = effectCursor++;
      const prev = effectDeps[idx];
      const changed = !prev || !deps || prev.length !== deps.length || deps.some((d, i) => !Object.is(d, prev[i]));
      if (changed) {
        effectDeps[idx] = deps;
        pendingEffects.push({ idx, effect });
      }
    },
  };
});

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      return hookHarness.isEnabled() ? hookHarness.useState(initial) : actual.useState(initial);
    },
    useRef<T>(initial: T) {
      return hookHarness.isEnabled() ? hookHarness.useRef(initial) : actual.useRef(initial);
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) {
      return hookHarness.isEnabled() ? hookHarness.useCallback(fn, deps) : actual.useCallback(fn, deps);
    },
    useMemo<T>(fn: () => T, deps: readonly unknown[]) {
      return hookHarness.isEnabled() ? fn() : actual.useMemo(fn, deps);
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      if (hookHarness.isEnabled()) {
        hookHarness.useEffect(effect, deps);
        return;
      }
      actual.useEffect(effect, deps);
    },
    useId() {
      return hookHarness.isEnabled() ? ':r0:' : actual.useId();
    },
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => (hookHarness.isEnabled()
      ? { locale: hookHarness.locale, t: actual.MESSAGES[hookHarness.locale], setLocale: () => {} }
      : actual.useI18n()),
  };
});

vi.mock('../src/utils/useNativeModalDialog', () => ({
  useNativeModalDialog: vi.fn(),
}));

vi.mock('../src/components/ContextHostTelemetryCard', () => ({
  ContextHostTelemetryCard: () => null,
}));

import {
  PlatformAccountError,
  fetchPlatformAudit,
  fetchPlatformDevices,
  platformAccountErrorMessage,
} from '../src/lib/platformGateway';
import {
  PlatformDevicesPanel,
  PlatformSystemAuditPanel,
} from '../src/components/PlatformDevicesAndAuditPanels';

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (typeof el.type === 'function') {
    const rendered = (el.type as (props: Record<string, unknown>) => ReactNode)(el.props);
    collectElements(rendered, predicate, out);
    return out;
  }
  if (predicate(el)) out.push(el);
  if (el.props && 'children' in el.props) {
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

describe('platformFetch combined caller abort + 12s timeout and fetchPlatformAudit signal', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('aborts stalled fetchPlatformDevices(ctrl.signal) at 12,000ms with TimeoutError under fake timers', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    const { mock, signals } = createAbortablePendingFetch();
    vi.stubGlobal('fetch', mock);

    const ctrl = new AbortController();
    let caught: unknown = null;
    const req = fetchPlatformDevices(ctrl.signal).catch((err) => {
      caught = err;
    });

    await vi.advanceTimersByTimeAsync(11_999);
    expect(caught).toBeNull();
    expect(signals[0]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await req;
    expect(signals[0]?.aborted).toBe(true);
    expect(caught).toBeInstanceOf(DOMException);
    expect((caught as DOMException).name).toBe('TimeoutError');
    expect(platformAccountErrorMessage(caught, true)).toContain('timed out');
    expect(platformAccountErrorMessage(caught, false)).toContain('超时');
  });

  it('aborts fetchPlatformDevices(ctrl.signal) immediately when ctrl.abort() fires before 12,000ms', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    const { mock, signals } = createAbortablePendingFetch();
    vi.stubGlobal('fetch', mock);

    const ctrl = new AbortController();
    let caught: unknown = null;
    const req = fetchPlatformDevices(ctrl.signal).catch((err) => {
      caught = err;
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(caught).toBeNull();

    ctrl.abort(new DOMException('panel closed', 'AbortError'));
    await req;
    expect(signals[0]?.aborted).toBe(true);
    expect((caught as DOMException).name).toBe('AbortError');
  });

  it('falls back to a linked AbortController when AbortSignal.any is unavailable and cleans up listeners on settle', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    const origAny = AbortSignal.any;
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });

    try {
      // 1) Timeout fires at 12,000ms
      const pending1 = createAbortablePendingFetch();
      vi.stubGlobal('fetch', pending1.mock);
      const ctrl1 = new AbortController();
      const removeSpy1 = vi.spyOn(ctrl1.signal, 'removeEventListener');
      let err1: unknown = null;
      const p1 = fetchPlatformDevices(ctrl1.signal).catch((e) => { err1 = e; });

      await vi.advanceTimersByTimeAsync(12_000);
      await p1;
      expect((err1 as Error).name).toBe('TimeoutError');
      expect(removeSpy1).toHaveBeenCalledWith('abort', expect.any(Function));

      // 2) Caller abort fires immediately and listener cleans up
      const pending2 = createAbortablePendingFetch();
      vi.stubGlobal('fetch', pending2.mock);
      const ctrl2 = new AbortController();
      const removeSpy2 = vi.spyOn(ctrl2.signal, 'removeEventListener');
      let err2: unknown = null;
      const p2 = fetchPlatformDevices(ctrl2.signal).catch((e) => { err2 = e; });

      ctrl2.abort(new DOMException('caller canceled', 'AbortError'));
      await p2;
      expect((err2 as Error).name).toBe('AbortError');
      expect(removeSpy2).toHaveBeenCalledWith('abort', expect.any(Function));
    } finally {
      Object.defineProperty(AbortSignal, 'any', { value: origAny, configurable: true, writable: true });
    }
  });

  it('falls back to setTimeout + AbortController when AbortSignal.timeout is unavailable and clears timers on settle', async () => {
    vi.useFakeTimers();
    const origTimeout = AbortSignal.timeout;
    Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true, writable: true });

    try {
      const pending = createAbortablePendingFetch();
      vi.stubGlobal('fetch', pending.mock);
      const ctrl = new AbortController();
      const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

      const p = fetchPlatformDevices(ctrl.signal);
      pending.deferreds[0]!.resolve(jsonResponse({ devices: [] }));
      const devices = await p;
      expect(devices).toEqual([]);
      expect(clearTimeoutSpy).toHaveBeenCalled();

      // Also verify timeout fires at 12,000ms when stalled
      const stalled = createAbortablePendingFetch();
      vi.stubGlobal('fetch', stalled.mock);
      let err: unknown = null;
      const p2 = fetchPlatformDevices(new AbortController().signal).catch((e) => { err = e; });
      await vi.advanceTimersByTimeAsync(12_000);
      await p2;
      expect((err as Error).name).toBe('TimeoutError');
    } finally {
      Object.defineProperty(AbortSignal, 'timeout', { value: origTimeout, configurable: true, writable: true });
    }
  });

  it('forwards caller signal in fetchPlatformAudit combined with the 12,000ms timeout', async () => {
    vi.useFakeTimers();
    installFakeAbortSignalTimeout();
    const { mock, signals, urls } = createAbortablePendingFetch();
    vi.stubGlobal('fetch', mock);

    const ctrl = new AbortController();
    let caught: unknown = null;
    const req = fetchPlatformAudit('workspace', 'evt_prev', ctrl.signal).catch((e) => { caught = e; });
    expect(urls[0]).toBe('/v1/audit?scope=workspace&limit=30&before=evt_prev');
    expect(signals[0]?.aborted).toBe(false);

    ctrl.abort(new DOMException('switched scope', 'AbortError'));
    await req;
    expect(signals[0]?.aborted).toBe(true);
    expect((caught as DOMException).name).toBe('AbortError');
  });

  it.each([
    { mode: 'native' as const },
    { mode: 'no-any' as const },
    { mode: 'no-timeout' as const },
  ])(
    'keeps abort and 12s timeout active after 200 headers while json() is pending ($mode)',
    async ({ mode }) => {
      vi.useFakeTimers();
      const origAny = AbortSignal.any;
      const origTimeout = AbortSignal.timeout;
      if (mode === 'native') {
        installFakeAbortSignalTimeout();
      } else if (mode === 'no-any') {
        installFakeAbortSignalTimeout();
        Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
      } else {
        Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true, writable: true });
      }

      try {
        // 1) Delayed 200 body on fetchPlatformAudit: caller abort after entering json()
        const delayedAudit = createDelayedBodyFetch(200);
        vi.stubGlobal('fetch', delayedAudit.mock);
        const auditCtrl = new AbortController();
        let auditErr: unknown = null;
        const auditReq = fetchPlatformAudit('account', undefined, auditCtrl.signal).catch((e) => {
          auditErr = e;
        });
        await flushMicrotasks();
        expect(delayedAudit.getJsonCalls()).toBe(1);
        expect(delayedAudit.signals[0]?.aborted).toBe(false);

        auditCtrl.abort(new DOMException('audit closed during body', 'AbortError'));
        await auditReq;
        expect(delayedAudit.signals[0]?.aborted).toBe(true);
        expect((auditErr as Error).name).toBe('AbortError');

        // 2) Delayed 200 body on fetchPlatformDevices: 12,000ms timeout after entering json()
        const delayedDevices = createDelayedBodyFetch(200);
        vi.stubGlobal('fetch', delayedDevices.mock);
        const devCtrl = new AbortController();
        let devErr: unknown = null;
        const devReq = fetchPlatformDevices(devCtrl.signal).catch((e) => {
          devErr = e;
        });
        await flushMicrotasks();
        expect(delayedDevices.getJsonCalls()).toBe(1);
        await vi.advanceTimersByTimeAsync(11_999);
        expect(delayedDevices.signals[0]?.aborted).toBe(false);
        expect(devErr).toBeNull();

        await vi.advanceTimersByTimeAsync(1);
        await devReq;
        expect(delayedDevices.signals[0]?.aborted).toBe(true);
        expect((devErr as Error).name).toBe('TimeoutError');
      } finally {
        Object.defineProperty(AbortSignal, 'any', { value: origAny, configurable: true, writable: true });
        Object.defineProperty(AbortSignal, 'timeout', { value: origTimeout, configurable: true, writable: true });
      }
    },
  );

  it.each([
    { mode: 'no-any' as const },
    { mode: 'no-timeout' as const },
  ])(
    'covers error-body parsing and cleans up fallback listeners/timers only after body settles ($mode)',
    async ({ mode }) => {
      vi.useFakeTimers();
      const origAny = AbortSignal.any;
      const origTimeout = AbortSignal.timeout;
      if (mode === 'no-any') {
        installFakeAbortSignalTimeout();
        Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
      } else {
        Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true, writable: true });
      }

      try {
        // 1) Normal 200 body: cleanup must wait until res.json() finishes
        const okFetch = createDelayedBodyFetch(200);
        vi.stubGlobal('fetch', okFetch.mock);
        const okCtrl = new AbortController();
        const removeSpy = vi.spyOn(okCtrl.signal, 'removeEventListener');
        const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
        const okReq = fetchPlatformDevices(okCtrl.signal);
        await flushMicrotasks();
        expect(okFetch.getJsonCalls()).toBe(1);
        expect(removeSpy).not.toHaveBeenCalled();
        if (mode === 'no-timeout') expect(clearSpy).not.toHaveBeenCalled();

        okFetch.bodyDeferreds[0]!.resolve({ devices: [] });
        expect(await okReq).toEqual([]);
        expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
        if (mode === 'no-timeout') expect(clearSpy).toHaveBeenCalled();

        // 2) Delayed 500 error body: caller abort during toError() aborts signal & cleans up
        const errAbortFetch = createDelayedBodyFetch(500);
        vi.stubGlobal('fetch', errAbortFetch.mock);
        const errCtrl = new AbortController();
        let errAbort: unknown = null;
        const errAbortReq = fetchPlatformAudit('workspace', undefined, errCtrl.signal).catch((e) => {
          errAbort = e;
        });
        await flushMicrotasks();
        expect(errAbortFetch.getJsonCalls()).toBe(1);
        errCtrl.abort(new DOMException('cancel error body', 'AbortError'));
        await errAbortReq;
        expect(errAbortFetch.signals[0]?.aborted).toBe(true);
        expect((errAbort as Error).name).toBe('AbortError');

        // 3) Delayed 500 error body: 12s timeout during toError() aborts signal; normal error body resolves PlatformAccountError and cleans up
        const errTimeoutFetch = createDelayedBodyFetch(500);
        vi.stubGlobal('fetch', errTimeoutFetch.mock);
        let errTimeout: unknown = null;
        const errTimeoutReq = fetchPlatformDevices(new AbortController().signal).catch((e) => {
          errTimeout = e;
        });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(12_000);
        await errTimeoutReq;
        expect(errTimeoutFetch.signals[0]?.aborted).toBe(true);
        expect((errTimeout as Error).name).toBe('TimeoutError');

        const errNormalFetch = createDelayedBodyFetch(502);
        vi.stubGlobal('fetch', errNormalFetch.mock);
        const normalErrCtrl = new AbortController();
        const normalErrRemoveSpy = vi.spyOn(normalErrCtrl.signal, 'removeEventListener');
        const normalErrReq = fetchPlatformDevices(normalErrCtrl.signal);
        await flushMicrotasks();
        expect(normalErrRemoveSpy).not.toHaveBeenCalled();
        errNormalFetch.bodyDeferreds[0]!.resolve({ error: 'gateway_unreachable' });
        await expect(normalErrReq).rejects.toMatchObject({
          name: 'PlatformAccountError',
          status: 502,
          code: 'gateway_unreachable',
        } satisfies Partial<PlatformAccountError>);
        expect(normalErrRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      } finally {
        Object.defineProperty(AbortSignal, 'any', { value: origAny, configurable: true, writable: true });
        Object.defineProperty(AbortSignal, 'timeout', { value: origTimeout, configurable: true, writable: true });
      }
    },
  );
});

describe('PlatformSystemAuditPanel abort & unmount lifecycle', () => {
  beforeEach(() => {
    hookHarness.reset();
    hookHarness.enable();
    hookHarness.locale = 'en';
  });

  afterEach(() => {
    hookHarness.unmount();
    hookHarness.reset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('aborts in-flight /v1/audit request on scope switch and on unmount without post-unmount state updates', async () => {
    const pending = createAbortablePendingFetch();
    vi.stubGlobal('fetch', pending.mock);
    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;

    const renderPanel = () => {
      hookHarness.beginRender();
      const tree = PlatformSystemAuditPanel({ store, resetAppearance: async () => {} });
      hookHarness.flushEffects();
      return tree;
    };

    // Initial mount fetches account audit
    const tree = renderPanel();
    expect(pending.urls).toEqual(['/v1/audit?scope=account&limit=30']);
    expect(pending.signals[0]?.aborted).toBe(false);

    // Switch scope to workspace -> previous account fetch aborts immediately
    const workspaceBtn = collectElements(
      tree,
      (el) =>
        el.type === 'button'
        && el.props.role === 'radio'
        && typeof el.props.id === 'string'
        && el.props.id.endsWith('-seg-workspace'),
    );
    expect(workspaceBtn).toHaveLength(1);
    (workspaceBtn[0]!.props.onClick as () => void)();
    expect(pending.signals[0]?.aborted).toBe(true);

    renderPanel();
    expect(pending.urls).toEqual([
      '/v1/audit?scope=account&limit=30',
      '/v1/audit?scope=workspace&limit=30',
    ]);
    expect(pending.signals[1]?.aborted).toBe(false);

    // Unmount while workspace fetch is in-flight -> aborts immediately and skips post-unmount setState
    const setsBeforeUnmount = hookHarness.getTotalStateSets();
    hookHarness.unmount();
    expect(pending.signals[1]?.aborted).toBe(true);

    await flushMicrotasks();
    expect(hookHarness.getTotalStateSets()).toBe(setsBeforeUnmount);
  });
});

describe('PlatformDevicesPanel post-unmount mutation guards', () => {
  beforeEach(() => {
    hookHarness.reset();
    hookHarness.enable();
    hookHarness.locale = 'en';
  });

  afterEach(() => {
    hookHarness.unmount();
    hookHarness.reset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips post-unmount state updates and toasts when handleGenerateBinding settles after unmount', async () => {
    const bindDeferred = createDeferred<Response>();
    let deviceFetchCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>((input) => {
        const url = String(input);
        if (url === '/v1/devices') {
          deviceFetchCount += 1;
          return Promise.resolve(jsonResponse({ devices: [] }));
        }
        if (url === '/v1/device-bindings') {
          return bindDeferred.promise;
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    const renderPanel = () => {
      hookHarness.beginRender();
      const tree = PlatformDevicesPanel({ store });
      hookHarness.flushEffects();
      return tree;
    };

    renderPanel();
    await flushMicrotasks();
    const tree = renderPanel();
    expect(deviceFetchCount).toBe(1);

    const generateBtn = collectElements(
      tree,
      (el) => el.type === 'button' && el.props.children === 'Generate code',
    );
    expect(generateBtn).toHaveLength(1);
    const bindPromise = (generateBtn[0]!.props.onClick as () => void)();

    // Unmount before /v1/device-bindings resolves
    hookHarness.unmount();
    bindDeferred.resolve(jsonResponse({
      binding_code: 'OSMAT-BIND-1234',
      expires_at: '2026-12-26T22:00:00Z',
      ttl_seconds: 600,
    }));
    await bindPromise;
    await flushMicrotasks();

    // Binding state slot should remain null and no toast should fire
    expect(hookHarness.getStateSlots()[4]).toBeNull();
    expect(store.pushToast).not.toHaveBeenCalled();
  });

  it('skips post-unmount loadDevices() while still emitting confirmation toast when handleConfirmRevoke resolves after unmount', async () => {
    const revokeDeferred = createDeferred<Response>();
    let deviceFetchCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>((input, init) => {
        const url = String(input);
        if (url === '/v1/devices') {
          deviceFetchCount += 1;
          return Promise.resolve(jsonResponse({
            devices: [{
              device_id: 'dev-1',
              display_name: 'Workstation A',
              created_at: '2026-12-25T00:00:00Z',
              last_seen_at: '2026-12-26T00:00:00Z',
              online: true,
              revoked: false,
            }],
          }));
        }
        if (url === '/v1/devices/dev-1' && init?.method === 'DELETE') {
          return revokeDeferred.promise;
        }
        return Promise.resolve(jsonResponse({}));
      }),
    );

    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    const renderPanel = () => {
      hookHarness.beginRender();
      const tree = PlatformDevicesPanel({ store });
      hookHarness.flushEffects();
      return tree;
    };

    renderPanel();
    await flushMicrotasks();
    let tree = renderPanel();
    expect(deviceFetchCount).toBe(1);

    // Click Revoke to set pendingRevoke, then re-render and click confirm
    const revokeBtn = collectElements(
      tree,
      (el) => el.type === 'button' && el.props.children === 'Revoke',
    );
    expect(revokeBtn).toHaveLength(1);
    (revokeBtn[0]!.props.onClick as () => void)();

    tree = renderPanel();
    const confirmBtn = collectElements(
      tree,
      (el) => el.type === 'button' && el.props.children === 'Revoke device',
    );
    expect(confirmBtn).toHaveLength(1);
    const revokePromise = (confirmBtn[0]!.props.onClick as () => void)();

    // Unmount before DELETE /v1/devices/dev-1 resolves
    hookHarness.unmount();
    revokeDeferred.resolve(jsonResponse({ revoked: true }));
    await revokePromise;
    await flushMicrotasks();

    // Must not call loadDevices() again after unmount, while still emitting confirmation toast
    expect(deviceFetchCount).toBe(1);
    expect(store.pushToast).toHaveBeenCalledWith('Device revoked');
  });
});
