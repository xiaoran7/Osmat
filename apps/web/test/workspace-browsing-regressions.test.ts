import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceBrowseResult } from '@osmat/protocol';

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
  return next.some((d, i) => !Object.is(d, prev[i]));
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = activeHarness;
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects.length = 0;
  try {
    return fn();
  } finally {
    activeHarness = prev;
  }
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
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useContext<T>(ctx: Parameters<typeof actual.useContext<T>>[0]) {
      const h = activeHarness;
      if (!h) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue?: T })._currentValue as T;
    },
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { fetchSessionFiles } from '../src/lib/agenthubRemoteClient';
import {
  browseProductDirectory,
  fetchProductBootstrap,
  fetchProductWorkspaceFiles,
  readProductWorkspaceFile,
} from '../src/state/productApiClient';
import { useProductStoreAux } from '../src/state/useProductStoreAux';
import { ComposerWorkspaceBrowser } from '../src/components/ComposerWorkspaceBrowser';
import { createWorkspaceFilesCacheController } from '../src/components/ComposerSlashAndFileMenu';
import { confirmWorkspaceSelection } from '../src/components/composerWorkspaceSelection';
import { ContextWorkspaceFilesPanel } from '../src/components/ContextWorkspaceFilesPanel';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { createImeCompositionGuard } from '../src/utils/useImeCompositionGuard';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as AnyEl;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object') {
    return extractText((node as AnyEl).props?.children as ReactNode);
  }
  return '';
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function connectServerHub(extraHandler?: (url: string, init?: RequestInit) => Promise<Response | Record<string, unknown>>) {
  const headers = new Headers({ 'content-type': 'application/json' });
  const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/v1/product/bootstrap')) {
      return {
        ok: true,
        status: 200,
        headers,
        json: async () => ({
          ok: true,
          serverVersion: '2.10.7',
          sessions: [],
          checkpoints: [],
          workspaces: [],
        }),
      };
    }
    if (extraHandler) return extraHandler(url, init);
    return { ok: true, status: 200, headers, json: async () => ({ ok: true }) };
  });
  vi.stubGlobal('fetch', fetchSpy);
  await fetchProductBootstrap();
  fetchSpy.mockClear();
  return fetchSpy;
}

function makeMinimalStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'darwin', workspaceRoot: '/Users/example/secret-host-root' },
    rightSidebarOpen: true,
    rightSidebarTab: 'files',
    setRightSidebarOpen: vi.fn(),
    setRightSidebarTab: vi.fn(),
    openContextSidebar: vi.fn(),
    settingsOpen: false,
    selectedWorkspacePath: '',
    workspaces: [],
    activeSession: {
      sessionId: 's1',
      title: 'Test',
      workspacePath: '',
      workspaceLabel: '',
      updatedAt: '2026-12-23T00:00:00Z',
      todos: [],
      entries: [],
    } as unknown as OsmatProductStore['activeSession'],
    checkpoints: [],
    streamingRun: null,
    listWorkspaceTree: vi.fn(async () => []),
    readWorkspaceFile: vi.fn(async () => ({ ok: false, path: '', content: 'blocked', truncated: false })),
    addQuote: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('workspace isolation, error recovery, and folder navigation regressions', () => {
  it('preserves empty workspace isolation in store aux, API client, sidebar, and files panel', async () => {
    const fetchSpy = await connectServerHub();

    let aux!: ReturnType<typeof useProductStoreAux>;
    function Probe() {
      aux = useProductStoreAux({
        activeSessionIdRef: { current: 's1' },
        selectedWorkspacePath: '',
        setSelectedWorkspacePathState: vi.fn(),
        setSessions: vi.fn(),
        pushToast: vi.fn(),
        addQuote: vi.fn(),
        setHostCapabilities: vi.fn(),
      });
      return null;
    }
    renderToStaticMarkup(createElement(Probe));

    const truncatedCalls: boolean[] = [];
    const files = await aux.listWorkspaceTree('', { onTruncated: (v) => truncatedCalls.push(v) });
    expect(files).toEqual([]);
    expect(truncatedCalls).toEqual([false]);

    const readRes = await aux.readWorkspaceFile('README.md');
    expect(readRes.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    const store = makeMinimalStore({ selectedWorkspacePath: '' });
    const sidebarHtml = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(OsmatContextSidebar, { store })),
    );
    expect(sidebarHtml).not.toContain('secret-host-root');

    const panelHtml = renderToStaticMarkup(
      createElement(ContextWorkspaceFilesPanel, { store }),
    );
    expect(panelHtml).toContain('未选择工作区');
    expect(panelHtml).not.toContain('secret-host-root');
  });

  it('propagates non-OK HTTP, network, timeout, and abort errors from fetchProductWorkspaceFiles while keeping autocomplete resilient', async () => {
    const headers = new Headers({ 'content-type': 'application/json' });
    await connectServerHub(async (url, init) => {
      if (url.includes('err-500')) {
        return {
          ok: false,
          status: 500,
          headers,
          json: async () => ({ ok: false, error: 'workspace_not_registered' }),
        };
      }
      if (url.includes('err-network')) {
        throw new Error('ECONNREFUSED');
      }
      if (url.includes('err-abort')) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError')));
        });
      }
      return { ok: true, status: 200, headers, json: async () => ({ ok: true, files: [], truncated: false }) };
    });

    let truncated = true;
    await expect(
      fetchProductWorkspaceFiles('/tmp/err-500', undefined, false, (t) => { truncated = t; }),
    ).rejects.toThrow('当前工作区未注册或已失效');
    expect(truncated).toBe(false);

    await expect(fetchProductWorkspaceFiles('/tmp/err-network')).rejects.toThrow('ECONNREFUSED');

    const caller = new AbortController();
    const pending = fetchProductWorkspaceFiles('/tmp/err-abort', undefined, false, undefined, caller.signal);
    caller.abort(new DOMException('Cancelled', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    let latestFiles: unknown[] = [];
    const cache = createWorkspaceFilesCacheController('', (next) => { latestFiles = next.files; });
    const listTree = vi.fn<OsmatProductStore['listWorkspaceTree']>()
      .mockRejectedValueOnce(new Error('HTTP 500'))
      .mockResolvedValueOnce([{ path: 'src/app.ts', name: 'app.ts', isDir: false, sizeBytes: 10, updatedAt: '' }]);
    await expect(
      cache.ensureLoaded({ workspacePath: '/tmp/ws', cacheKey: '/tmp/ws|0', activeAtQuery: '', listWorkspaceTree: listTree }),
    ).resolves.toBeUndefined();
    await cache.ensureLoaded({ workspacePath: '/tmp/ws', cacheKey: '/tmp/ws|0', activeAtQuery: '', listWorkspaceTree: listTree });
    expect(latestFiles).toHaveLength(1);
  });

  it('keeps the 30-second timeout alongside caller cancellation in fetchSessionFiles', async () => {
    const deadline = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    }));

    const caller = new AbortController();
    const listReq = fetchSessionFiles('runner-1', 'hub-1', 'list', '', caller.signal);
    const readReq = fetchSessionFiles('runner-1', 'hub-1', 'read', 'src/index.ts', caller.signal);
    expect(timeoutSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(timeoutSpy.mock.calls.every(([ms]) => ms === 30_000)).toBe(true);

    deadline.abort(new DOMException('deadline', 'TimeoutError'));
    await expect(listReq).rejects.toThrow(/请求超时/);
    await expect(readReq).rejects.toThrow(/请求超时/);
    expect(caller.signal.aborted).toBe(false);
  });

  it('forwards AbortSignal in readProductWorkspaceFile so closing local preview cancels in-flight reads', async () => {
    let observedSignal: AbortSignal | null | undefined;
    await connectServerHub(async (_url, init) => {
      observedSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });

    const ctrl = new AbortController();
    const pending = readProductWorkspaceFile('/tmp/ws', 'README.md', ctrl.signal);
    ctrl.abort();
    const res = await pending;
    expect(res.ok).toBe(false);
    expect(observedSignal?.aborted).toBe(true);
  });

  it('preserves server-returned parentPath and currentPath on permission_denied in browseProductDirectory', async () => {
    const headers = new Headers({ 'content-type': 'application/json' });
    await connectServerHub(async () => ({
      ok: false,
      status: 403,
      headers,
      json: async () => ({
        ok: false,
        error: 'permission_denied',
        message: '无法读取目录。',
        currentPath: '',
        parentPath: '/Users/example',
        roots: ['/Users/example', '/'],
        entries: [],
      }),
    }));

    const res = await browseProductDirectory('/Users/example/restricted');
    expect(res).toEqual({
      ok: false,
      error: 'permission_denied',
      currentPath: '/Users/example/restricted',
      parentPath: '/Users/example',
      roots: ['/Users/example', '/'],
      entries: [],
      message: '无法读取目录。',
    });
  });

  it('clears remoteLaunchTarget and closes workspace menu only after selectWorkspacePath succeeds', async () => {
    const clearRemote = vi.fn();
    const closeMenu = vi.fn();

    const failed = await confirmWorkspaceSelection({
      path: '/tmp/missing',
      selectWorkspacePath: vi.fn(async () => ({ ok: false, error: '目录不可用' })),
      onClearRemoteTarget: clearRemote,
      onClose: closeMenu,
    });
    expect(failed).toEqual({ ok: false, error: '目录不可用' });
    expect(clearRemote).not.toHaveBeenCalled();
    expect(closeMenu).not.toHaveBeenCalled();

    const abortCtrl = new AbortController();
    const aborted = await confirmWorkspaceSelection({
      path: '/tmp/ws',
      selectWorkspacePath: vi.fn(async () => {
        abortCtrl.abort();
        return { ok: true };
      }),
      onClearRemoteTarget: clearRemote,
      onClose: closeMenu,
      signal: abortCtrl.signal,
    });
    expect(aborted.ok).toBe(false);
    expect(clearRemote).not.toHaveBeenCalled();
    expect(closeMenu).not.toHaveBeenCalled();

    const succeeded = await confirmWorkspaceSelection({
      path: '/tmp/valid',
      selectWorkspacePath: vi.fn(async () => ({ ok: true })),
      onClearRemoteTarget: clearRemote,
      onClose: closeMenu,
    });
    expect(succeeded).toEqual({ ok: true });
    expect(clearRemote).toHaveBeenCalledTimes(1);
    expect(closeMenu).toHaveBeenCalledTimes(1);
  });

  it('guards CJK IME composition Enter from prematurely submitting mkdir', () => {
    const guard = createImeCompositionGuard({ now: () => 1000 });
    guard.onCompositionStart();
    expect(guard.isComposingKeyEvent({ key: 'Enter', nativeEvent: { isComposing: true, keyCode: 229 } })).toBe(true);
    guard.onCompositionEnd();
    expect(guard.isComposingKeyEvent({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(true);
    expect(guard.isComposingKeyEvent({ key: 'Enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  it('forwards AbortSignal in browseProductDirectory and browseWorkspaceDir and returns offline message in browser-local mode', async () => {
    let observedSignal: AbortSignal | null | undefined;
    await connectServerHub(async (_url, init) => {
      observedSignal = init?.signal;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });

    const directCtrl = new AbortController();
    const directPending = browseProductDirectory('/tmp/slow', directCtrl.signal);
    directCtrl.abort();
    const directRes = await directPending;
    expect(directRes.ok).toBe(false);
    expect(observedSignal?.aborted).toBe(true);

    let aux!: ReturnType<typeof useProductStoreAux>;
    function Probe() {
      aux = useProductStoreAux({
        activeSessionIdRef: { current: 's1' },
        selectedWorkspacePath: '',
        setSelectedWorkspacePathState: vi.fn(),
        setSessions: vi.fn(),
        pushToast: vi.fn(),
        addQuote: vi.fn(),
        setHostCapabilities: vi.fn(),
      });
      return null;
    }
    renderToStaticMarkup(createElement(Probe));

    observedSignal = null;
    const auxCtrl = new AbortController();
    const auxPending = aux.browseWorkspaceDir('/tmp/slow-aux', auxCtrl.signal);
    auxCtrl.abort();
    const auxRes = await auxPending;
    expect(auxRes.ok).toBe(false);
    expect(observedSignal?.aborted).toBe(true);

    // Switch connection mode to browser-local by failing bootstrap probe
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    await fetchProductBootstrap();
    const offlineRes = await browseProductDirectory('/tmp/offline');
    expect(offlineRes).toEqual({
      ok: false,
      currentPath: '/tmp/offline',
      parentPath: null,
      roots: [],
      entries: [],
      message: '本机服务未连接，无法浏览本地目录',
    });
  });

  it('aborts superseded browse requests, shows loading state, preserves entries on error, retries same path, and renders parentDir with empty roots', async () => {
    const calls: Array<{
      path?: string;
      signal?: AbortSignal;
      resolve: (res: WorkspaceBrowseResult) => void;
    }> = [];
    const browseWorkspaceDir = vi.fn((path?: string, signal?: AbortSignal) =>
      new Promise<WorkspaceBrowseResult>((resolve) => {
        calls.push({ path, signal, resolve });
      }),
    );
    const selectWorkspacePath = vi.fn(async () => ({ ok: true }));
    const onBack = vi.fn();
    const onClose = vi.fn();

    const h = createHookHarness();
    const render = () => {
      const tree = renderWithHarness(h, () =>
        ComposerWorkspaceBrowser({
          initialPath: '/Users/example',
          activeSessionId: 's1',
          browseWorkspaceDir,
          selectWorkspacePath,
          onBack,
          onClose,
        }),
      );
      flushEffects(h);
      return tree;
    };

    try {
      // 1. Initial mount: loading state active, aria-busy="true"
      let tree = render();
      const dirsInitial = collectElements(tree).find((el) => String(el.props.className ?? '').includes('composer-ws-dirs'));
      expect(dirsInitial?.props['aria-busy']).toBe(true);
      expect(extractText(tree)).toContain('正在读取目录');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.path).toBe('/Users/example');
      expect(calls[0]!.signal?.aborted).toBe(false);

      // 2. Resolve initial listing with entries and roots
      calls[0]!.resolve({
        ok: true,
        currentPath: '/Users/example',
        parentPath: '/Users',
        roots: ['/Users/example', '/'],
        entries: [
          { name: 'alpha', path: '/Users/example/alpha', isGitRepo: true },
          { name: 'restricted', path: '/Users/example/restricted', isGitRepo: false },
        ],
      });
      await flushMicrotasks();
      tree = render();
      const dirsLoaded = collectElements(tree).find((el) => String(el.props.className ?? '').includes('composer-ws-dirs'));
      expect(dirsLoaded?.props['aria-busy']).toBe(false);
      expect(extractText(tree)).toContain('alpha');
      expect(extractText(tree)).toContain('restricted');

      // 3. Rapid navigation: click alpha then immediately click restricted -> alpha request aborted
      const alphaBtn = collectElements(tree).find((el) => el.type === 'button' && extractText(el).includes('alpha'))!;
      (alphaBtn.props.onClick as () => void)();
      tree = render();
      expect(calls).toHaveLength(2);
      expect(calls[1]!.path).toBe('/Users/example/alpha');
      expect(calls[1]!.signal?.aborted).toBe(false);

      const restrictedBtn = collectElements(tree).find((el) => el.type === 'button' && extractText(el).includes('restricted'))!;
      (restrictedBtn.props.onClick as () => void)();
      tree = render();
      expect(calls).toHaveLength(3);
      expect(calls[1]!.signal?.aborted).toBe(true);
      expect(calls[2]!.path).toBe('/Users/example/restricted');

      // Stale aborted response from alpha must be ignored
      calls[1]!.resolve({
        ok: false,
        currentPath: '/Users/example/alpha',
        parentPath: '/Users/example',
        roots: [],
        entries: [],
        message: 'stale error should be ignored',
      });
      await flushMicrotasks();
      tree = render();
      expect(extractText(tree)).not.toContain('stale error should be ignored');

      // 4. Restricted folder fails -> preserves prior entries & roots, updates parentPath, shows role="alert" + Retry
      calls[2]!.resolve({
        ok: false,
        error: 'permission_denied',
        currentPath: '/Users/example/restricted',
        parentPath: '/Users/example',
        roots: [],
        entries: [],
        message: '无权读取该目录',
      });
      await flushMicrotasks();
      tree = render();
      const alertEl = collectElements(tree).find((el) => el.props.role === 'alert');
      expect(alertEl).toBeDefined();
      expect(extractText(alertEl)).toContain('无权读取该目录');
      expect(extractText(tree)).toContain('alpha');
      expect(extractText(tree)).toContain('上一级');

      // 5. Click Retry -> re-fetches exact same browsePath (/Users/example/restricted)
      const retryBtn = collectElements(alertEl).find((el) => el.type === 'button' && extractText(el).includes('重试'))!;
      expect(retryBtn).toBeDefined();
      (retryBtn.props.onClick as () => void)();
      tree = render();
      expect(calls).toHaveLength(4);
      expect(calls[3]!.path).toBe('/Users/example/restricted');
      expect(calls[3]!.signal?.aborted).toBe(false);

      // 6. Unmount aborts in-flight browse request cleanly
      unmountHarness(h);
      expect(calls[3]!.signal?.aborted).toBe(true);
    } finally {
      unmountHarness(h);
    }
  });

  it('renders parentDir button whenever parentPath is non-null even when roots is empty', async () => {
    const browseWorkspaceDir = vi.fn(async (): Promise<WorkspaceBrowseResult> => ({
      ok: false,
      error: 'permission_denied',
      currentPath: '/Users/example/restricted',
      parentPath: '/Users/example',
      roots: [],
      entries: [],
      message: '无法读取目录。',
    }));

    const h = createHookHarness();
    try {
      let tree = renderWithHarness(h, () =>
        ComposerWorkspaceBrowser({
          initialPath: '/Users/example/restricted',
          browseWorkspaceDir,
          selectWorkspacePath: vi.fn(async () => ({ ok: true })),
          onBack: vi.fn(),
          onClose: vi.fn(),
        }),
      );
      flushEffects(h);
      await flushMicrotasks();
      tree = renderWithHarness(h, () =>
        ComposerWorkspaceBrowser({
          initialPath: '/Users/example/restricted',
          browseWorkspaceDir,
          selectWorkspacePath: vi.fn(async () => ({ ok: true })),
          onBack: vi.fn(),
          onClose: vi.fn(),
        }),
      );
      flushEffects(h);
      const parentBtn = collectElements(tree).find((el) => el.type === 'button' && extractText(el).trim() === '上一级');
      expect(parentBtn).toBeDefined();
      const alertEl = collectElements(tree).find((el) => el.props.role === 'alert');
      expect(extractText(alertEl)).toContain('无法读取目录。');
    } finally {
      unmountHarness(h);
    }
  });
});
