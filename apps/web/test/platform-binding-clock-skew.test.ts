/**
 * Fake-gateway clock-skew regression tests for workstation binding code expiry (`platform-binding-clock-skew.test.ts`).
 * Verifies that `createPlatformDeviceBinding` derives `ttlMs` strictly on the server clock (body TTL > HTTP Date > null)
 * and that `PlatformDevicesPanel` anchors countdown, copy guard, and local display expiry to a client monotonic deadline
 * regardless of positive (+11m) or negative (-15m) browser clock skew.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface HarnessState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }>;
  stateCursor: number;
  refCursor: number;
  memoCursor: number;
  effectCursor: number;
  idCounter: number;
  active: boolean;
}

const h = vi.hoisted((): HarnessState => ({
  states: [],
  refs: [],
  memos: [],
  effects: [],
  pendingEffects: [],
  stateCursor: 0,
  refCursor: 0,
  memoCursor: 0,
  effectCursor: 0,
  idCounter: 0,
  active: false,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!h.active) return actual.useState(initial);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setter] as const;
    },
    useRef<T>(initial: T) {
      if (!h.active) return actual.useRef(initial);
      const idx = h.refCursor++;
      if (!(idx in h.refs)) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      if (!h.active) return actual.useMemo(factory, deps);
      const idx = h.memoCursor++;
      const prev = h.memos[idx];
      if (prev && !depsChanged(prev.deps, deps)) return prev.value as T;
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      if (!h.active) return actual.useCallback(fn, []);
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!h.active) return actual.useEffect(fn, deps);
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ idx, fn, deps });
      }
    },
    useId() {
      if (!h.active) return actual.useId();
      return `:bind-skew-${++h.idCounter}:`;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!h.active) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { createPlatformDeviceBinding } from '../src/lib/platformGateway';
import { formatPlatformShortTime } from '../src/components/PlatformAccountPanel';
import {
  PlatformDevicesPanel,
  evaluateBindingDeadline,
} from '../src/components/PlatformDevicesAndAuditPanels';
import type { OsmatProductStore } from '../src/types/product';

function resetHarness(): void {
  h.states = [];
  h.refs = [];
  h.memos = [];
  h.effects = [];
  h.pendingEffects = [];
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.effectCursor = 0;
  h.idCounter = 0;
  h.active = false;
}

function flushEffects(): void {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    h.effects[item.idx]?.cleanup?.();
    const cleanup = item.fn();
    h.effects[item.idx] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
  }
}

function cleanupHarness(): void {
  for (const eff of h.effects) eff?.cleanup?.();
  resetHarness();
}

function renderPanel(store: OsmatProductStore): ReactElement {
  h.active = true;
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.effectCursor = 0;
  const el = PlatformDevicesPanel({ store });
  flushEffects();
  return el;
}

function textContent(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement(node)) {
    return textContent((node.props as { children?: ReactNode }).children);
  }
  return '';
}

function findElements(node: ReactNode, predicate: (el: ReactElement) => boolean, out: ReactElement[] = []): ReactElement[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    if (predicate(node)) out.push(node);
    findElements((node.props as { children?: ReactNode }).children, predicate, out);
  }
  return out;
}

function findButtonByText(tree: ReactElement, label: string): ReactElement {
  const matches = findElements(tree, (el) => el.type === 'button' && textContent(el).includes(label));
  expect(matches.length, `expected button containing "${label}"`).toBeGreaterThan(0);
  return matches[0]!;
}

async function clickButton(btn: ReactElement): Promise<void> {
  (btn.props as { onClick: () => void }).onClick();
  for (let i = 0; i < 24; i += 1) {
    await Promise.resolve();
  }
}

function makeFakeGatewayFetch(
  bindingHandler: () => Response | Promise<Response>,
): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/v1/devices') {
      return new Response(JSON.stringify({ devices: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/v1/device-bindings') {
      return bindingHandler();
    }
    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
  }) as unknown as typeof fetch;
}

describe('platform device binding clock-skew handling', () => {
  const SERVER_NOW_MS = Date.parse('2026-12-25T10:00:00.000Z');
  const TEN_MIN_MS = 10 * 60 * 1000;
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetHarness();
    vi.useFakeTimers();
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    vi.stubGlobal('navigator', {
      clipboard: { writeText: writeTextMock },
    });
  });

  afterEach(() => {
    cleanupHarness();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('derives ttlMs strictly on the server clock: body TTL > HTTP Date > null', async () => {
    // Client clock is +11 minutes ahead of server; must never affect ttlMs.
    vi.setSystemTime(SERVER_NOW_MS + 11 * 60 * 1000);
    const serverDate = new Date(SERVER_NOW_MS).toUTCString();
    const serverExpiresAt = new Date(SERVER_NOW_MS + TEN_MIN_MS).toISOString();

    // 1. expires_in_seconds takes precedence over ttl_seconds and HTTP Date
    vi.stubGlobal('fetch', makeFakeGatewayFetch(() => new Response(
      JSON.stringify({
        binding_code: 'CODE-EXPIRES-IN',
        expires_at: serverExpiresAt,
        expires_in_seconds: 120,
        ttl_seconds: 300,
      }),
      { status: 200, headers: { 'content-type': 'application/json', date: serverDate } },
    )));
    const fromExpiresIn = await createPlatformDeviceBinding();
    expect(fromExpiresIn.ttlMs).toBe(120_000);

    // 2. ttl_seconds takes precedence over HTTP Date when expires_in_seconds is absent or non-positive
    vi.stubGlobal('fetch', makeFakeGatewayFetch(() => new Response(
      JSON.stringify({
        binding_code: 'CODE-TTL-SEC',
        expires_at: serverExpiresAt,
        expires_in_seconds: 0,
        ttl_seconds: 300,
      }),
      { status: 200, headers: { 'content-type': 'application/json', date: serverDate } },
    )));
    const fromTtlSeconds = await createPlatformDeviceBinding();
    expect(fromTtlSeconds.ttlMs).toBe(300_000);

    // 3. HTTP Date fallback derives exact server-clock lifetime
    vi.stubGlobal('fetch', makeFakeGatewayFetch(() => new Response(
      JSON.stringify({
        binding_code: 'CODE-HTTP-DATE',
        expires_at: serverExpiresAt,
      }),
      { status: 200, headers: { 'content-type': 'application/json', date: serverDate } },
    )));
    const fromDateHeader = await createPlatformDeviceBinding();
    expect(fromDateHeader.ttlMs).toBe(TEN_MIN_MS);

    // 4. Missing both body TTL and HTTP Date yields null (never compares server expires_at with client Date.now())
    vi.stubGlobal('fetch', makeFakeGatewayFetch(() => new Response(
      JSON.stringify({
        binding_code: 'CODE-NO-DATE',
        expires_at: serverExpiresAt,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    const indeterminate = await createPlatformDeviceBinding();
    expect(indeterminate.ttlMs).toBeNull();
  });

  it('disables copying the previous code while its replacement is being generated', async () => {
    const response = (binding_code: string) => Response.json({
      binding_code, expires_at: new Date(SERVER_NOW_MS + TEN_MIN_MS).toISOString(), expires_in: 600,
    });
    let finish!: (value: Response) => void;
    const replacement = new Promise<Response>((resolve) => { finish = resolve; });
    let first = true;
    vi.stubGlobal('fetch', makeFakeGatewayFetch(() => {
      if (!first) return replacement;
      first = false;
      return response('FIRST');
    }));
    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    await clickButton(findButtonByText(renderPanel(store), '生成绑定码'));
    await clickButton(findButtonByText(renderPanel(store), '生成绑定码'));
    const copy = findButtonByText(renderPanel(store), '复制');
    expect((copy.props as { disabled: boolean }).disabled).toBe(true);
    await clickButton(copy);
    expect(writeTextMock).not.toHaveBeenCalled();
    finish(response('SECOND'));
    await vi.advanceTimersByTimeAsync(0);
    expect(textContent(renderPanel(store))).not.toContain('已复制');
  });

  it('does not report a late copy of the old code as a copy of the regenerated binding', async () => {
    let seq = 0;
    vi.stubGlobal('fetch', makeFakeGatewayFetch(() => Response.json({
      binding_code: 'TEST-' + ++seq, expires_at: new Date(SERVER_NOW_MS + TEN_MIN_MS).toISOString(), expires_in: 600,
    })));
    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    let finish!: () => void;
    writeTextMock.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    await clickButton(findButtonByText(renderPanel(store), '生成绑定码'));
    await clickButton(findButtonByText(renderPanel(store), '复制'));
    expect(writeTextMock).toHaveBeenCalledWith('TEST-1');
    await clickButton(findButtonByText(renderPanel(store), '生成绑定码'));
    finish();
    await Promise.resolve();
    expect(textContent(renderPanel(store))).not.toContain('已复制');
    expect(store.pushToast).not.toHaveBeenCalledWith('绑定码已复制');
    await clickButton(findButtonByText(renderPanel(store), '复制'));
    expect(writeTextMock).toHaveBeenLastCalledWith('TEST-2');
    expect(textContent(renderPanel(store))).toContain('已复制');
  });

  it('keeps a fresh 10-minute binding code active and copyable at +11m client clock skew, then expires after 10m', async () => {
    const clientStartMs = SERVER_NOW_MS + 11 * 60 * 1000;
    vi.setSystemTime(clientStartMs);
    const serverDate = new Date(SERVER_NOW_MS).toUTCString();
    const serverExpiresAt = new Date(SERVER_NOW_MS + TEN_MIN_MS).toISOString();
    let codeSeq = 0;
    vi.stubGlobal('fetch', makeFakeGatewayFetch(() => new Response(
      JSON.stringify({
        binding_code: `BIND-FAST-${++codeSeq}`,
        expires_at: serverExpiresAt,
      }),
      { status: 200, headers: { 'content-type': 'application/json', date: serverDate } },
    )));

    const toasts: string[] = [];
    const store = { pushToast: (msg: string) => toasts.push(msg) } as unknown as OsmatProductStore;

    let tree = renderPanel(store);
    const genBtn = findButtonByText(tree, '生成绑定码');
    await clickButton(genBtn);

    tree = renderPanel(store);
    const copyBtn = findButtonByText(tree, '复制');
    expect((copyBtn.props as { disabled?: boolean }).disabled).toBe(false);
    expect(textContent(tree)).not.toContain('绑定码已过期');

    // Display timestamp aligns to local wall clock (clientStartMs + 10m), not raw server expires_at
    const expectedLocalDisplay = formatPlatformShortTime(new Date(clientStartMs + TEN_MIN_MS).toISOString(), false);
    expect(textContent(tree)).toContain(`有效期至 ${expectedLocalDisplay}`);

    // Copying works cleanly while active
    await clickButton(copyBtn);
    expect(writeTextMock).toHaveBeenCalledWith('BIND-FAST-1');

    // Still active at 9m 59s elapsed
    await vi.advanceTimersByTimeAsync(TEN_MIN_MS - 1_000);
    tree = renderPanel(store);
    expect((findButtonByText(tree, '已复制').props as { disabled?: boolean }).disabled).toBe(false);

    // Expires right after 10m elapsed; Copy is disabled and Regenerate appears
    await vi.advanceTimersByTimeAsync(1_000);
    tree = renderPanel(store);
    const expiredCopyBtn = findButtonByText(tree, '已复制');
    expect((expiredCopyBtn.props as { disabled?: boolean }).disabled).toBe(true);
    expect(textContent(tree)).toContain('绑定码已过期');

    // handleCopyCode refuses to copy once expired
    writeTextMock.mockClear();
    await clickButton(expiredCopyBtn);
    expect(writeTextMock).not.toHaveBeenCalled();

    // Regenerate issues a fresh active code with a new monotonic deadline
    const regenBtn = findButtonByText(tree, '重新生成');
    await clickButton(regenBtn);
    tree = renderPanel(store);
    expect((findButtonByText(tree, '复制').props as { disabled?: boolean }).disabled).toBe(false);
    expect(textContent(tree)).not.toContain('绑定码已过期');
  });

  it('expires after 10m elapsed at -15m client clock skew instead of staying active for 25m', async () => {
    const clientStartMs = SERVER_NOW_MS - 15 * 60 * 1000;
    vi.setSystemTime(clientStartMs);
    const serverDate = new Date(SERVER_NOW_MS).toUTCString();
    const serverExpiresAt = new Date(SERVER_NOW_MS + TEN_MIN_MS).toISOString();
    vi.stubGlobal('fetch', makeFakeGatewayFetch(() => new Response(
      JSON.stringify({
        binding_code: 'BIND-SLOW-1',
        expires_at: serverExpiresAt,
      }),
      { status: 200, headers: { 'content-type': 'application/json', date: serverDate } },
    )));

    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    let tree = renderPanel(store);
    await clickButton(findButtonByText(tree, '生成绑定码'));

    tree = renderPanel(store);
    expect((findButtonByText(tree, '复制').props as { disabled?: boolean }).disabled).toBe(false);

    // After 10m elapsed (client wall clock is still 5m behind server expires_at), panel must expire
    await vi.advanceTimersByTimeAsync(TEN_MIN_MS);
    tree = renderPanel(store);
    expect((findButtonByText(tree, '复制').props as { disabled?: boolean }).disabled).toBe(true);
    expect(textContent(tree)).toContain('绑定码已过期');
  });

  it('falls back safely without disabling Copy when legacy gateway omits both body TTL and HTTP Date', async () => {
    vi.setSystemTime(SERVER_NOW_MS + 11 * 60 * 1000);
    const serverExpiresAt = new Date(SERVER_NOW_MS + TEN_MIN_MS).toISOString();
    vi.stubGlobal('fetch', makeFakeGatewayFetch(() => new Response(
      JSON.stringify({
        binding_code: 'BIND-LEGACY-1',
        expires_at: serverExpiresAt,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));

    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    let tree = renderPanel(store);
    await clickButton(findButtonByText(tree, '生成绑定码'));

    tree = renderPanel(store);
    const copyBtn = findButtonByText(tree, '复制');
    expect((copyBtn.props as { disabled?: boolean }).disabled).toBe(false);
    expect(textContent(tree)).not.toContain('绑定码已过期');
    expect(evaluateBindingDeadline(null)).toEqual({ expired: false, remainingMs: null });

    await clickButton(copyBtn);
    expect(writeTextMock).toHaveBeenCalledWith('BIND-LEGACY-1');
  });
});
