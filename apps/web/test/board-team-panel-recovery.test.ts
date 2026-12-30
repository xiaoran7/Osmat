/**
 * Behavioral tests for Board and Team sidebar recovery controls:
 * header refresh wiring, loading skeletons, retryable load failures,
 * dismissible mutation errors, delete cancellation, and empty states
 * (`board-team-panel-recovery.test.ts`).
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentTeam, TaskBoard } from '@osmat/protocol';
import { MESSAGES } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    rightSidebarOpen: true,
    rightSidebarTab: 'board',
    rightSidebarWidth: 356,
    selectedWorkspacePath: '/tmp/ws',
    selectedModelId: 'gpt-5',
    activeSession: {
      sessionId: 'sess-current',
      workspacePath: '/tmp/ws',
      modelId: 'gpt-5',
      entries: [],
      todos: [],
    },
    checkpoints: [],
    streamingRun: null,
    setRightSidebarOpen: vi.fn(),
    setRightSidebarWidth: vi.fn(),
    refreshCompiledPrompt: vi.fn(async () => {}),
    selectSession: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeBoard(cards: TaskBoard['cards'] = []): TaskBoard {
  return { parallel: 0, cards };
}

function makeCard(id: string, overrides: Partial<TaskBoard['cards'][number]> = {}): TaskBoard['cards'][number] {
  return {
    id,
    title: `Card ${id}`,
    body: 'Implement feature',
    column: 'todo',
    workspacePath: '/tmp/ws',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeTeam(id: string, overrides: Partial<AgentTeam> = {}): AgentTeam {
  return {
    id,
    title: `Team ${id}`,
    workspacePath: '/tmp/ws',
    status: 'active',
    members: [
      { name: 'coordinator', role: 'coordinator', sessionId: `coord-${id}`, task: 'Lead', state: 'idle', seenSeq: 0 },
      { name: 'worker-1', role: 'worker', sessionId: `worker-${id}`, task: 'Build API', state: 'running', seenSeq: 0 },
    ],
    posts: [],
    runsLeft: 3,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object') {
    const el = node as AnyEl;
    if (typeof el.type === 'function') {
      return extractText((el.type as (props: Record<string, unknown>) => ReactNode)(el.props));
    }
    return extractText(el.props?.children as ReactNode);
  }
  return '';
}

function collectElements(node: ReactNode, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as AnyEl;
  if (typeof el.type === 'function') {
    collectElements((el.type as (props: Record<string, unknown>) => ReactNode)(el.props), out);
    return out;
  }
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function findButton(tree: ReactNode, labelOrAria: string): AnyEl | undefined {
  return collectElements(tree).find(
    (el) =>
      el.type === 'button' &&
      (extractText(el.props.children as ReactNode).trim() === labelOrAria || el.props['aria-label'] === labelOrAria),
  );
}

function clickButton(btn: AnyEl | undefined): void {
  expect(btn).toBeDefined();
  expect(btn!.props.disabled).not.toBe(true);
  (btn!.props.onClick as (() => void) | undefined)?.();
}

async function flush(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function installHookHarness(locale: 'en' | 'zh' = 'en') {
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const callbacks: Array<{ deps?: unknown[]; fn: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let memoIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;
  let idSeq = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

  const runEffect = (effect: () => (() => void) | void, deps?: unknown[]) => {
    const idx = effectIdx++;
    const prev = effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      pendingEffects.push(() => {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        effects[idx] = { deps, cleanup: effect() };
      });
    }
  };

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useId: () => `test-id-${idSeq++}`,
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
        const idx = memoIdx++;
        if (!memos[idx] || depsChanged(memos[idx]!.deps, deps)) {
          memos[idx] = { deps, value: factory() };
        }
        return memos[idx]!.value as T;
      },
      useCallback: <T,>(fn: T, deps?: unknown[]) => {
        const idx = cbIdx++;
        if (!callbacks[idx] || depsChanged(callbacks[idx]!.deps, deps)) {
          callbacks[idx] = { deps, fn };
        }
        return callbacks[idx]!.fn as T;
      },
      useEffect: runEffect,
      useLayoutEffect: runEffect,
    };
  });

  vi.doMock('../src/i18n/messages', () => ({
    useI18n: () => ({ locale, t: MESSAGES[locale] }),
  }));

  return {
    runRender<T>(fn: () => T): T {
      refIdx = 0;
      stateIdx = 0;
      memoIdx = 0;
      cbIdx = 0;
      effectIdx = 0;
      idSeq = 0;
      pendingEffects = [];
      const tree = fn();
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const run of toRun) run();
      return tree;
    },
    unmount() {
      for (const eff of effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
    },
  };
}

describe('OsmatContextSidebar header refresh for board and team tabs', () => {
  it('renders header Refresh on board and team tabs and increments refresh prop', async () => {
    for (const tab of ['board', 'team'] as const) {
      vi.resetModules();
      const harness = installHookHarness('en');
      const { OsmatContextSidebar } = await import('../src/components/OsmatContextSidebar');
      const store = makeStore({ rightSidebarTab: tab });

      const findPanelRefreshProp = (tree: ReactNode): number | undefined => {
        const queue: ReactNode[] = [tree];
        while (queue.length > 0) {
          const node = queue.shift();
          if (!node || typeof node !== 'object') continue;
          if (Array.isArray(node)) {
            queue.push(...node);
            continue;
          }
          const el = node as AnyEl;
          if (typeof el.props?.refresh === 'number') return el.props.refresh;
          if (el.props?.children) queue.push(el.props.children as ReactNode);
        }
        return undefined;
      };

      const tree1 = harness.runRender(() => OsmatContextSidebar({ store, isMobile: false }));
      expect(findPanelRefreshProp(tree1)).toBe(0);

      const refreshBtn = findButton(tree1, 'Refresh');
      expect(refreshBtn).toBeDefined();
      clickButton(refreshBtn);

      const tree2 = harness.runRender(() => OsmatContextSidebar({ store, isMobile: false }));
      expect(findPanelRefreshProp(tree2)).toBe(1);
      harness.unmount();
    }
  });
});

describe('ContextBoardPanel recovery controls', () => {
  it('shows skeleton while loading, retries failed initial load with disabled button, and recovers', async () => {
    vi.resetModules();
    const harness = installHookHarness('en');
    const first = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const second = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.doMock('../src/state/productApiClient', () => ({
      fetchProductJson: fetchMock,
      jsonPost: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
      resolveHubApiUrl: (path: string) => path,
    }));

    const { ContextBoardPanel } = await import('../src/components/ContextBoardPanel');
    const store = makeStore();

    const loadingTree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    const skeleton = collectElements(loadingTree).find(
      (el) => typeof el.props.className === 'string' && el.props.className.includes('osmat-skeleton-card'),
    );
    expect(skeleton?.props.role).toBe('status');
    expect(skeleton?.props['aria-label']).toBe('Loading board');

    first.resolve({ ok: false, status: 503, data: null });
    await flush();

    const errorTree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    const alert = collectElements(errorTree).find((el) => el.props.role === 'alert');
    expect(extractText(alert)).toContain('Could not load the board');

    const retryBtn = findButton(errorTree, 'Retry');
    clickButton(retryBtn);

    const retryingTree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    const retryingBtn = findButton(retryingTree, 'Retrying…');
    expect(retryingBtn?.props.disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    second.resolve({ ok: true, status: 200, data: { board: makeBoard([]) } });
    await flush();

    const emptyTree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    const emptyBox = collectElements(emptyTree).find(
      (el) => typeof el.props.className === 'string' && el.props.className.includes('ctx-empty-box'),
    );
    expect(extractText(emptyBox)).toContain('No cards yet');
    harness.unmount();
  });

  it('supports delete cancel without DELETE, resets deleting on refresh, dismisses errors, and reloads on header refresh', async () => {
    vi.resetModules();
    const harness = installHookHarness('en');
    const cardA = makeCard('a');
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn(async (url: string, init?: { method?: string; signal?: AbortSignal }) => {
      if (init?.signal) signals.push(init.signal);
      if (url === '/v1/board/cards/a/run') {
        return { ok: false, status: 500, data: { message: 'Worker offline' } };
      }
      if (fetchMock.mock.calls.length >= 3) {
        return { ok: true, status: 200, data: { board: makeBoard([]) } };
      }
      return { ok: true, status: 200, data: { board: makeBoard([cardA]) } };
    });
    vi.doMock('../src/state/productApiClient', () => ({
      fetchProductJson: fetchMock,
      jsonPost: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
      resolveHubApiUrl: (path: string) => path,
    }));

    const { ContextBoardPanel } = await import('../src/components/ContextBoardPanel');
    const store = makeStore();

    harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    await flush();
    let tree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));

    // Arm delete -> shows Confirm delete + Cancel; Cancel clears without calling DELETE
    clickButton(findButton(tree, 'Delete'));
    tree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    expect(findButton(tree, 'Confirm delete')).toBeDefined();
    clickButton(findButton(tree, 'Cancel'));
    tree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    expect(findButton(tree, 'Delete')).toBeDefined();
    expect(fetchMock.mock.calls.some(([, init]) => (init as { method?: string } | undefined)?.method === 'DELETE')).toBe(false);

    // Trigger mutation error -> dismissible alert with IconClose
    clickButton(findButton(tree, 'Start'));
    await flush();
    tree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    expect(extractText(collectElements(tree).find((el) => el.props.role === 'alert'))).toContain('Worker offline');
    clickButton(findButton(tree, 'Dismiss error'));
    tree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    expect(collectElements(tree).find((el) => el.props.role === 'alert')).toBeUndefined();

    // Arm delete again and trigger header refresh -> aborts previous signal, reloads board, clears deleting
    clickButton(findButton(tree, 'Delete'));
    tree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    expect(findButton(tree, 'Confirm delete')).toBeDefined();

    harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 1 }));
    expect(signals[0]?.aborted).toBe(true);
    await flush();
    tree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 1 }));
    expect(extractText(tree)).toContain('No cards yet');
    harness.unmount();
  });

  it('skips overlapping 3s auto-poll ticks on sustained slow responses (>3s) while manual refresh still supersedes', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const harness = installHookHarness('en');
    const first = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const second = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const manual = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
      if (init?.signal) signals.push(init.signal);
      if (fetchMock.mock.calls.length === 1) return first.promise;
      if (fetchMock.mock.calls.length === 2) return second.promise;
      return manual.promise;
    });
    vi.doMock('../src/state/productApiClient', () => ({
      fetchProductJson: fetchMock,
      jsonPost: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
      resolveHubApiUrl: (path: string) => path,
    }));

    const { ContextBoardPanel } = await import('../src/components/ContextBoardPanel');
    const store = makeStore();

    harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance past two 3s poll ticks while initial 4s+ load is still in flight
    vi.advanceTimersByTime(6_500);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Slow initial response resolves -> exits loading skeleton and renders board
    first.resolve({ ok: true, status: 200, data: { board: makeBoard([makeCard('slow-1')]) } });
    await flush();
    let tree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 0 }));
    expect(extractText(tree)).toContain('Card slow-1');

    // Once idle, next 3s tick starts poll #2; subsequent 3s tick skips while poll #2 is in flight
    vi.advanceTimersByTime(3_000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(3_000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Manual header refresh explicitly supersedes the in-flight slow poll
    harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 1 }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(signals[0]?.aborted).toBe(true);

    // Late resolution of superseded poll #2 is ignored; manual refresh populates UI
    second.resolve({ ok: true, status: 200, data: { board: makeBoard([makeCard('stale-2')]) } });
    await flush();
    manual.resolve({ ok: true, status: 200, data: { board: makeBoard([makeCard('fresh-3')]) } });
    await flush();
    tree = harness.runRender(() => ContextBoardPanel({ store, active: true, refresh: 1 }));
    expect(extractText(tree)).toContain('Card fresh-3');
    expect(extractText(tree)).not.toContain('Card stale-2');
    harness.unmount();
  });
});

describe('ContextTeamPanel recovery controls', () => {
  it('shows skeleton, retries initial load, and lists non-ended teams with Open chat when current session has no team', async () => {
    vi.resetModules();
    const harness = installHookHarness('en');
    const first = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const second = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.doMock('../src/state/productApiClient', () => ({
      fetchProductJson: fetchMock,
      jsonPost: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
      resolveHubApiUrl: (path: string) => path,
    }));

    const { ContextTeamPanel } = await import('../src/components/ContextTeamPanel');
    const store = makeStore();

    const loadingTree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    const skeleton = collectElements(loadingTree).find(
      (el) => typeof el.props.className === 'string' && el.props.className.includes('osmat-skeleton-card'),
    );
    expect(skeleton?.props.role).toBe('status');
    expect(skeleton?.props['aria-label']).toBe('Loading team');

    first.resolve({ ok: false, status: 503, data: null });
    await flush();
    const errorTree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    clickButton(findButton(errorTree, 'Retry'));

    const retryingTree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    expect(findButton(retryingTree, 'Retrying…')?.props.disabled).toBe(true);

    const activeTeam = makeTeam('alpha', { status: 'active' });
    const pausedFallbackTeam = makeTeam('beta', {
      status: 'paused',
      members: [{ name: 'worker-only', role: 'worker', sessionId: 'worker-beta', task: 'Test', state: 'idle', seenSeq: 0 }],
    });
    const endedTeam = makeTeam('gamma', { status: 'ended' });
    second.resolve({ ok: true, status: 200, data: { teams: [activeTeam, pausedFallbackTeam, endedTeam] } });
    await flush();

    const tree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    const text = extractText(tree);
    expect(text).toContain('Team alpha');
    expect(text).toContain('Team beta');
    expect(text).not.toContain('Team gamma');

    const openButtons = collectElements(tree).filter(
      (el) => el.type === 'button' && extractText(el.props.children as ReactNode).trim() === 'Open chat',
    );
    expect(openButtons).toHaveLength(2);
    clickButton(openButtons[0]);
    clickButton(openButtons[1]);
    expect(store.selectSession).toHaveBeenNthCalledWith(1, 'coord-alpha');
    expect(store.selectSession).toHaveBeenNthCalledWith(2, 'worker-beta');
    harness.unmount();
  });

  it('shows empty posts note instead of empty <ol>, dismisses mutation errors, and clears stale errors on header refresh', async () => {
    vi.resetModules();
    const harness = installHookHarness('en');
    const team = makeTeam('own', {
      members: [
        { name: 'coordinator', role: 'coordinator', sessionId: 'sess-current', task: 'Lead', state: 'idle', seenSeq: 0 },
        { name: 'worker-1', role: 'worker', sessionId: 'sess-worker', task: 'Code', state: 'running', seenSeq: 0 },
      ],
      posts: [],
    });
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn(async (url: string, init?: { signal?: AbortSignal }) => {
      if (init?.signal) signals.push(init.signal);
      if (url.includes('/stop')) {
        return { ok: false, status: 500, data: { message: 'Stop failed' } };
      }
      return { ok: true, status: 200, data: { teams: [team] } };
    });
    vi.doMock('../src/state/productApiClient', () => ({
      fetchProductJson: fetchMock,
      jsonPost: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
      resolveHubApiUrl: (path: string) => path,
    }));

    const { ContextTeamPanel } = await import('../src/components/ContextTeamPanel');
    const store = makeStore();

    harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    await flush();
    let tree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));

    // Empty posts note instead of <ol>
    expect(collectElements(tree).find((el) => el.type === 'ol')).toBeUndefined();
    expect(extractText(tree)).toContain('No messages on the board yet.');

    // Mutation error -> dismissible
    clickButton(findButton(tree, 'Stop'));
    await flush();
    tree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    expect(extractText(collectElements(tree).find((el) => el.props.role === 'alert'))).toContain('Stop failed');
    clickButton(findButton(tree, 'Dismiss error'));
    tree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    expect(collectElements(tree).find((el) => el.props.role === 'alert')).toBeUndefined();

    // Trigger mutation error again, then header refresh clears stale error & aborts previous controller
    clickButton(findButton(tree, 'Stop'));
    await flush();
    tree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    expect(collectElements(tree).find((el) => el.props.role === 'alert')).toBeDefined();

    harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 1 }));
    expect(signals[0]?.aborted).toBe(true);
    await flush();
    tree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 1 }));
    expect(collectElements(tree).find((el) => el.props.role === 'alert')).toBeUndefined();
    harness.unmount();
  });

  it('skips overlapping 3s auto-poll ticks on sustained slow responses (>3s) while manual refresh still supersedes', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const harness = installHookHarness('en');
    const first = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const second = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const manual = createDeferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
      if (init?.signal) signals.push(init.signal);
      if (fetchMock.mock.calls.length === 1) return first.promise;
      if (fetchMock.mock.calls.length === 2) return second.promise;
      return manual.promise;
    });
    vi.doMock('../src/state/productApiClient', () => ({
      fetchProductJson: fetchMock,
      jsonPost: (method: string, body: unknown) => ({ method, body: JSON.stringify(body) }),
      resolveHubApiUrl: (path: string) => path,
    }));

    const { ContextTeamPanel } = await import('../src/components/ContextTeamPanel');
    const store = makeStore();

    harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Advance past two 3s poll ticks while initial slow load is still in flight
    vi.advanceTimersByTime(6_500);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Slow initial response resolves -> exits loading skeleton and renders team
    first.resolve({ ok: true, status: 200, data: { teams: [makeTeam('slow-1')] } });
    await flush();
    let tree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 0 }));
    expect(extractText(tree)).toContain('Team slow-1');

    // Once idle, next 3s tick starts poll #2; subsequent 3s tick skips while poll #2 is in flight
    vi.advanceTimersByTime(3_000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(3_000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Manual header refresh explicitly supersedes the in-flight slow poll
    harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 1 }));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(signals[0]?.aborted).toBe(true);

    // Late resolution of superseded poll #2 is ignored; manual refresh populates UI
    second.resolve({ ok: true, status: 200, data: { teams: [makeTeam('stale-2')] } });
    await flush();
    manual.resolve({ ok: true, status: 200, data: { teams: [makeTeam('fresh-3')] } });
    await flush();
    tree = harness.runRender(() => ContextTeamPanel({ store, active: true, refresh: 1 }));
    expect(extractText(tree)).toContain('Team fresh-3');
    expect(extractText(tree)).not.toContain('Team stale-2');
    harness.unmount();
  });
});
