/**
 * Component regression tests for `SettingsSchedulesPanel` and `SettingsBotsPanel`:
 * - Native `ModalDialog` delete confirmation (confirm, cancel, busy lock, error reporting, zero `window.confirm`)
 * - Initial `osmat-skeleton-card` loading placeholders with `role="status"` and `aria-busy="true"`
 * - Retryable `InlineErrorBanner` (`role="alert"`) on list load failure with retrying state and recovery
 * - Explicit run-history loading, empty, and retryable error states in `SettingsSchedulesPanel`
 * - Hidden-tab (`document.hidden`) 5-second polling guard in `SettingsSchedulesPanel`
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotView, ScheduledTask, ScheduleRunRecord } from '@osmat/protocol';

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
      return `:sched-bot-test-${++h.idCounter}:`;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!h.active) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { SettingsSchedulesPanel, toScheduleValue } from '../src/components/SettingsSchedulesPanel';
import { SettingsBotsPanel } from '../src/components/SettingsBotsPanel';
import { InlineErrorBanner, ModalDialog } from '../src/components/Primitives';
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

function renderWithHarness(renderFn: () => ReactElement): { tree: ReactElement; html: string } {
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.effectCursor = 0;
  h.idCounter = 0;
  h.pendingEffects = [];
  h.active = true;
  const tree = renderFn();
  h.active = false;
  const html = renderToStaticMarkup(tree);
  return { tree, html };
}

function flushEffects(): void {
  const pending = h.pendingEffects.splice(0);
  for (const item of pending) {
    h.effects[item.idx]?.cleanup?.();
    const cleanup = item.fn();
    h.effects[item.idx] = {
      deps: item.deps,
      cleanup: typeof cleanup === 'function' ? cleanup : undefined,
    };
  }
}

function unmountHarness(): void {
  for (const eff of h.effects) eff?.cleanup?.();
  resetHarness();
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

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

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node) return acc;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) acc.push(node);
    findElements(node.props.children as ReactNode, predicate, acc);
  }
  return acc;
}

function findButton(
  node: ReactNode,
  predicate: (btn: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  return findElements(node, (el) => el.type === 'button' && predicate(el))[0] ?? null;
}

function makeStore(): OsmatProductStore {
  return {
    selectedModelId: 'gpt-5',
    selectedWorkspacePath: '/tmp/workspace',
    activeSession: { workspacePath: '/tmp/workspace' },
    models: [{ id: 'gpt-5', displayName: 'GPT-5' }],
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 'task-1',
    name: 'Daily Digest',
    prompt: 'Summarize recent commits',
    kind: 'cron',
    schedule: '0 9 * * *',
    timezone: 'UTC',
    enabled: true,
    nextRunAt: '2026-12-26T09:00:00.000Z',
    ...overrides,
  } as ScheduledTask;
}

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-1',
    name: 'Research Helper',
    persona: 'Helps track engineering notes and summaries.',
    modelId: 'gpt-5',
    sessionId: 'sess-1',
    running: false,
    memory: ['Prefers concise bullet summaries'],
    schedules: [],
    ...overrides,
  } as BotView;
}

const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const origDocument = globalThis.document;

function installBrowserGlobals(initialHidden = false): {
  confirmSpy: ReturnType<typeof vi.fn>;
  setHidden: (hidden: boolean) => void;
} {
  let hidden = initialHidden;
  const confirmSpy = vi.fn(() => {
    throw new Error('window.confirm must not be called');
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      confirm: confirmSpy,
      location: {
        origin: 'http://localhost:3430',
        protocol: 'http:',
        host: 'localhost:3430',
        hostname: 'localhost',
        port: '3430',
        pathname: '/',
        search: '',
        href: 'http://localhost:3430/',
      },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: { lang: 'zh-CN' },
      get hidden() {
        return hidden;
      },
    },
  });
  return {
    confirmSpy,
    setHidden: (next: boolean) => {
      hidden = next;
    },
  };
}

beforeEach(() => {
  resetHarness();
});

afterEach(() => {
  unmountHarness();
  vi.useRealTimers();
  globalThis.fetch = origFetch;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
});

it('rejects a nonexistent local time during the spring clock change', () => {
  vi.stubEnv('TZ', 'America/New_York');
  try {
    expect(toScheduleValue('at', '2027-03-14T01:30')).toBe('2027-03-14T06:30:00.000Z');
    expect(toScheduleValue('at', '2027-03-14T02:30')).toBeNull();
    expect(toScheduleValue('at', '2027-03-14T03:30')).toBe('2027-03-14T07:30:00.000Z');
    expect(toScheduleValue('at', '2027-02-30T08:00')).toBeNull();
    expect(toScheduleValue('at', 'invalid')).toBeNull();
    expect(toScheduleValue('cron', ' 30 2 * * * ')).toBe('30 2 * * *');
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('SettingsSchedulesPanel', () => {
  it('renders height-matched osmat-skeleton-card placeholders with aria-busy while initial fetch is pending', async () => {
    installBrowserGlobals();
    const pending = createDeferred<Response>();
    globalThis.fetch = vi.fn(() => pending.promise) as typeof fetch;

    const store = makeStore();
    const render = () => SettingsSchedulesPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() });
    let view = renderWithHarness(render);
    flushEffects();

    expect(view.html).toContain('role="status"');
    expect(view.html).toContain('aria-busy="true"');
    expect(view.html).toContain('osmat-skeleton-card');
    expect(view.html).not.toContain('role="alert"');

    pending.resolve(jsonRes({ tasks: [makeTask()] }));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(view.html).not.toContain('osmat-skeleton-card');
    expect(view.html).toContain('Daily Digest');
  });

  it('renders retryable InlineErrorBanner on load failure, shows retrying state, and recovers on retry', async () => {
    installBrowserGlobals();
    const retryDeferred = createDeferred<Response>();
    let callCount = 0;
    globalThis.fetch = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(jsonRes({ message: 'offline' }, 503));
      return retryDeferred.promise;
    }) as typeof fetch;

    const store = makeStore();
    const render = () => SettingsSchedulesPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() });
    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(view.html).not.toContain('osmat-skeleton-card');
    const banners = findElements(view.tree, (el) => el.type === InlineErrorBanner);
    expect(banners).toHaveLength(1);
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('重试');

    // Trigger retry and verify retrying state while in flight
    (banners[0].props.onRetry as () => void)();
    view = renderWithHarness(render);
    const retryingBanner = findElements(view.tree, (el) => el.type === InlineErrorBanner)[0];
    expect(retryingBanner.props.retrying).toBe(true);
    expect(view.html).toContain('重试中…');

    retryDeferred.resolve(jsonRes({ tasks: [makeTask()] }));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)).toHaveLength(0);
    expect(view.html).toContain('Daily Digest');
  });

  it('uses ModalDialog for delete cancel/confirm without window.confirm, disables while busy, and preserves toast errors', async () => {
    const { confirmSpy } = installBrowserGlobals();
    const deleteDeferred = createDeferred<Response>();
    const calls: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (method === 'DELETE') return deleteDeferred.promise;
      return Promise.resolve(jsonRes({ tasks: [makeTask()] }));
    }) as typeof fetch;

    const store = makeStore();
    const render = () => SettingsSchedulesPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() });
    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();
    view = renderWithHarness(render);

    // Click Delete -> opens ModalDialog without invoking window.confirm
    const deleteBtn = findButton(view.tree, (b) => extractText(b.props.children).trim() === '删除');
    expect(deleteBtn).not.toBeNull();
    (deleteBtn!.props.onClick as () => void)();
    expect(confirmSpy).not.toHaveBeenCalled();

    view = renderWithHarness(render);
    const dialogs = findElements(view.tree, (el) => el.type === ModalDialog);
    expect(dialogs).toHaveLength(1);
    expect(String(dialogs[0].props.title)).toContain('Daily Digest');
    expect(view.html).toContain('正在进行的运行');

    // Click Cancel -> aborts cleanly without DELETE request
    const cancelBtn = findButton(dialogs[0], (b) => extractText(b.props.children).trim() === '取消');
    expect(cancelBtn).not.toBeNull();
    (cancelBtn!.props.onClick as () => void)();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === ModalDialog)).toHaveLength(0);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);

    // Re-open and confirm delete -> disables button while in-flight, closes on completion, pushes toast on failure
    const deleteBtnAgain = findButton(view.tree, (b) => extractText(b.props.children).trim() === '删除');
    (deleteBtnAgain!.props.onClick as () => void)();
    view = renderWithHarness(render);
    const dialogOpen = findElements(view.tree, (el) => el.type === ModalDialog)[0];
    const confirmBtn = findButton(dialogOpen, (b) => extractText(b.props.children).trim() === '删除');
    expect(confirmBtn).not.toBeNull();
    (confirmBtn!.props.onClick as () => void)();

    view = renderWithHarness(render);
    const dialogBusy = findElements(view.tree, (el) => el.type === ModalDialog)[0];
    const busyConfirmBtn = findButton(dialogBusy, (b) => extractText(b.props.children).trim() === '删除中…');
    expect(busyConfirmBtn?.props.disabled).toBe(true);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);

    // Resolve DELETE with error -> closes dialog and reports error via toast
    deleteDeferred.resolve(jsonRes({ message: 'Task locked' }, 500));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === ModalDialog)).toHaveLength(0);
    expect(store.pushToast).toHaveBeenCalledWith('Task locked');
  });

  it('tracks explicit run-history loading, empty, and retryable error states without flashing No runs yet', async () => {
    installBrowserGlobals();
    let runsDeferred = createDeferred<Response>();
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/runs')) return runsDeferred.promise;
      return Promise.resolve(jsonRes({ tasks: [makeTask()] }));
    }) as typeof fetch;

    const store = makeStore();
    const render = () => SettingsSchedulesPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() });
    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();
    view = renderWithHarness(render);

    // Click History -> shows loading state, never flashes "还没有运行记录"
    const historyBtn = findButton(view.tree, (b) => extractText(b.props.children).trim() === '运行记录');
    expect(historyBtn).not.toBeNull();
    (historyBtn!.props.onClick as () => void)();

    view = renderWithHarness(render);
    flushEffects();
    expect(view.html).toContain('aria-busy="true"');
    expect(view.html).not.toContain('还没有运行记录');

    // Fail /runs -> shows retryable InlineErrorBanner
    runsDeferred.resolve(jsonRes({ message: 'boom' }, 500));
    await flushMicrotasks();
    view = renderWithHarness(render);
    const runBanners = findElements(view.tree, (el) => el.type === InlineErrorBanner);
    expect(runBanners).toHaveLength(1);
    expect(view.html).not.toContain('还没有运行记录');

    // Retry /runs -> recovers with empty list and now shows "还没有运行记录"
    runsDeferred = createDeferred<Response>();
    (runBanners[0].props.onRetry as () => void)();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)[0].props.retrying).toBe(true);

    runsDeferred.resolve(jsonRes({ runs: [] as ScheduleRunRecord[] }));
    await flushMicrotasks();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)).toHaveLength(0);
    expect(view.html).toContain('还没有运行记录');
  });

  it('guards the 5-second polling interval with !document.hidden', async () => {
    vi.useFakeTimers();
    const { setHidden } = installBrowserGlobals(false);
    const fetchSpy = vi.fn(() => Promise.resolve(jsonRes({ tasks: [makeTask()] })));
    globalThis.fetch = fetchSpy as typeof fetch;

    const store = makeStore();
    renderWithHarness(() => SettingsSchedulesPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() }));
    flushEffects();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Tab hidden -> interval ticks must not poll
    setHidden(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Tab visible again -> next 5s interval tick resumes polling
    setHidden(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('ignores stale poll failure and stale poll data after a newer manual retry succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    installBrowserGlobals(false);
    const stalePollErr = createDeferred<Response>();
    const retryOk = createDeferred<Response>();
    const stalePollOk = createDeferred<Response>();
    const freshPollOk = createDeferred<Response>();
    let call = 0;
    globalThis.fetch = vi.fn(() => {
      call += 1;
      if (call === 1) return Promise.resolve(jsonRes({ message: 'offline' }, 503));
      if (call === 2) return stalePollErr.promise;
      if (call === 3) return retryOk.promise;
      if (call === 4) return stalePollOk.promise;
      return freshPollOk.promise;
    }) as typeof fetch;

    const store = makeStore();
    const render = () => SettingsSchedulesPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() });
    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();

    // Initial load failed -> error banner visible
    view = renderWithHarness(render);
    const banner = findElements(view.tree, (el) => el.type === InlineErrorBanner)[0];
    expect(banner).toBeDefined();

    // 5s poll A starts and hangs, then manual retry B starts and succeeds
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call).toBe(2);
    (banner.props.onRetry as () => void)();
    expect(call).toBe(3);

    retryOk.resolve(jsonRes({ tasks: [makeTask({ id: 'task-b', name: 'Fresh Task' })] }));
    await flushMicrotasks();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)).toHaveLength(0);
    expect(view.html).toContain('Fresh Task');

    // Stale poll A fails after retry B succeeded -> must not re-show error banner
    stalePollErr.resolve(jsonRes({ message: 'stale error' }, 503));
    await flushMicrotasks();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)).toHaveLength(0);
    expect(view.html).toContain('Fresh Task');

    // Stale poll C hangs, newer poll D succeeds with latest list, then C resolves with older list
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call).toBe(4);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call).toBe(5);
    freshPollOk.resolve(jsonRes({ tasks: [makeTask({ id: 'task-d', name: 'Latest Task' })] }));
    await flushMicrotasks();
    stalePollOk.resolve(jsonRes({ tasks: [makeTask({ id: 'task-c', name: 'Stale Task' })] }));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(view.html).toContain('Latest Task');
    expect(view.html).not.toContain('Stale Task');
  });
});

describe('SettingsBotsPanel', () => {
  it('renders osmat-skeleton-card placeholders while initial fetch is pending', async () => {
    installBrowserGlobals();
    const pending = createDeferred<Response>();
    globalThis.fetch = vi.fn(() => pending.promise) as typeof fetch;

    const store = makeStore();
    const render = () => SettingsBotsPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() });
    let view = renderWithHarness(render);
    flushEffects();

    expect(view.html).toContain('role="status"');
    expect(view.html).toContain('aria-busy="true"');
    expect(view.html).toContain('osmat-skeleton-card');

    pending.resolve(jsonRes({ bots: [makeBot()] }));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(view.html).not.toContain('osmat-skeleton-card');
    expect(view.html).toContain('Research Helper');
  });

  it('renders retryable InlineErrorBanner on load failure and recovers on retry', async () => {
    installBrowserGlobals();
    const retryDeferred = createDeferred<Response>();
    let callCount = 0;
    globalThis.fetch = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(jsonRes({ message: 'offline' }, 503));
      return retryDeferred.promise;
    }) as typeof fetch;

    const store = makeStore();
    const render = () => SettingsBotsPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() });
    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(view.html).not.toContain('osmat-skeleton-card');
    const banners = findElements(view.tree, (el) => el.type === InlineErrorBanner);
    expect(banners).toHaveLength(1);
    expect(view.html).toContain('role="alert"');

    (banners[0].props.onRetry as () => void)();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)[0].props.retrying).toBe(true);

    retryDeferred.resolve(jsonRes({ bots: [makeBot()] }));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)).toHaveLength(0);
    expect(view.html).toContain('Research Helper');
  });

  it('uses ModalDialog for assistant delete cancel/confirm without window.confirm and preserves alert error on failure', async () => {
    const { confirmSpy } = installBrowserGlobals();
    const deleteDeferred = createDeferred<Response>();
    const calls: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (method === 'DELETE') return deleteDeferred.promise;
      return Promise.resolve(jsonRes({ bots: [makeBot()] }));
    }) as typeof fetch;

    const store = makeStore();
    const render = () => SettingsBotsPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() });
    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();
    view = renderWithHarness(render);

    // Click Delete -> opens ModalDialog with consequence copy
    const deleteBtn = findButton(view.tree, (b) => extractText(b.props.children).trim() === '删除');
    expect(deleteBtn).not.toBeNull();
    (deleteBtn!.props.onClick as () => void)();
    expect(confirmSpy).not.toHaveBeenCalled();

    view = renderWithHarness(render);
    const dialogs = findElements(view.tree, (el) => el.type === ModalDialog);
    expect(dialogs).toHaveLength(1);
    expect(String(dialogs[0].props.title)).toContain('Research Helper');
    expect(view.html).toContain('记忆会被删除');
    expect(view.html).toContain('对话会保留');
    expect(view.html).toContain('定时任务会停用');

    // Cancel aborts deletion
    const cancelBtn = findButton(dialogs[0], (b) => extractText(b.props.children).trim() === '取消');
    (cancelBtn!.props.onClick as () => void)();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === ModalDialog)).toHaveLength(0);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);

    // Confirm sends DELETE, disables confirm while busy, closes on completion, and renders alert on failure
    const deleteBtnAgain = findButton(view.tree, (b) => extractText(b.props.children).trim() === '删除');
    (deleteBtnAgain!.props.onClick as () => void)();
    view = renderWithHarness(render);
    const dialogOpen = findElements(view.tree, (el) => el.type === ModalDialog)[0];
    const confirmBtn = findButton(dialogOpen, (b) => extractText(b.props.children).trim() === '删除');
    (confirmBtn!.props.onClick as () => void)();

    view = renderWithHarness(render);
    const dialogBusy = findElements(view.tree, (el) => el.type === ModalDialog)[0];
    const busyConfirmBtn = findButton(dialogBusy, (b) => extractText(b.props.children).trim() === '删除中…');
    expect(busyConfirmBtn?.props.disabled).toBe(true);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);

    deleteDeferred.resolve(jsonRes({ message: 'Bot busy' }, 409));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === ModalDialog)).toHaveLength(0);
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('Bot busy');
  });

  it('ignores stale poll failure and stale poll data after a newer manual retry succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    installBrowserGlobals(false);
    const stalePollErr = createDeferred<Response>();
    const retryOk = createDeferred<Response>();
    const stalePollOk = createDeferred<Response>();
    const freshPollOk = createDeferred<Response>();
    let call = 0;
    globalThis.fetch = vi.fn(() => {
      call += 1;
      if (call === 1) return Promise.resolve(jsonRes({ message: 'offline' }, 503));
      if (call === 2) return stalePollErr.promise;
      if (call === 3) return retryOk.promise;
      if (call === 4) return stalePollOk.promise;
      return freshPollOk.promise;
    }) as typeof fetch;

    const store = makeStore();
    const render = () => SettingsBotsPanel({ store, onBack: vi.fn(), onOpenSession: vi.fn() });
    let view = renderWithHarness(render);
    flushEffects();
    await flushMicrotasks();

    view = renderWithHarness(render);
    const banner = findElements(view.tree, (el) => el.type === InlineErrorBanner)[0];
    expect(banner).toBeDefined();

    // 5s poll A hangs, manual retry B succeeds
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call).toBe(2);
    (banner.props.onRetry as () => void)();
    expect(call).toBe(3);

    retryOk.resolve(jsonRes({ bots: [makeBot({ id: 'bot-b', name: 'Fresh Helper' })] }));
    await flushMicrotasks();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)).toHaveLength(0);
    expect(view.html).toContain('Fresh Helper');

    // Stale poll A fails -> must not overwrite recovered state with error banner
    stalePollErr.resolve(jsonRes({ message: 'stale error' }, 503));
    await flushMicrotasks();
    view = renderWithHarness(render);
    expect(findElements(view.tree, (el) => el.type === InlineErrorBanner)).toHaveLength(0);
    expect(view.html).toContain('Fresh Helper');

    // Stale poll C hangs, newer poll D succeeds, then C resolves with older list
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call).toBe(4);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call).toBe(5);
    freshPollOk.resolve(jsonRes({ bots: [makeBot({ id: 'bot-d', name: 'Latest Helper' })] }));
    await flushMicrotasks();
    stalePollOk.resolve(jsonRes({ bots: [makeBot({ id: 'bot-c', name: 'Stale Helper' })] }));
    await flushMicrotasks();

    view = renderWithHarness(render);
    expect(view.html).toContain('Latest Helper');
    expect(view.html).not.toContain('Stale Helper');
  });
});
