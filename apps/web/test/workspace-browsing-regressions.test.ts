import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, MESSAGES } from '../src/i18n/messages';
import { fetchSessionFiles } from '../src/lib/agenthubRemoteClient';
import {
  browseProductDirectory,
  fetchProductBootstrap,
  fetchProductWorkspaceFiles,
  readProductWorkspaceFile,
} from '../src/state/productApiClient';
import { useProductStoreAux } from '../src/state/useProductStoreAux';
import { createWorkspaceFilesCacheController } from '../src/components/ComposerSlashAndFileMenu';
import { confirmWorkspaceSelection } from '../src/components/composerWorkspaceSelection';
import { ContextWorkspaceFilesPanel } from '../src/components/ContextWorkspaceFilesPanel';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { createImeCompositionGuard } from '../src/utils/useImeCompositionGuard';
import type { OsmatProductStore } from '../src/types/product';

afterEach(() => {
  vi.doUnmock('react');
  vi.doUnmock('../src/i18n/messages');
  vi.doUnmock('../src/components/ScrollableCodeRegion');
  vi.resetModules();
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

  it('surfaces offline browser-local error alert with retry instead of empty directory in ContextWorkspaceFilesPanel', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    await fetchProductBootstrap();

    const listCalls: Array<{ subPath?: string; throwOnError?: boolean }> = [];
    const listWorkspaceTree: OsmatProductStore['listWorkspaceTree'] = vi.fn(async (subPath, opts) => {
      listCalls.push({ subPath, throwOnError: opts?.throwOnError });
      return fetchProductWorkspaceFiles('/tmp/offline-ws', subPath, opts?.recursive, opts?.onTruncated, opts?.signal, opts?.throwOnError);
    });
    const store = makeMinimalStore({
      connectionMode: 'browser-local',
      selectedWorkspacePath: '/tmp/offline-ws',
      listWorkspaceTree,
    });

    const panel = await mountFilesPanel();
    panel.render({ store, refresh: 0 });
    await flushMicrotasks();
    const tree = panel.render({ store, refresh: 0 });

    expect(listCalls).toEqual([{ subPath: undefined, throwOnError: true }]);
    const alerts = findAlerts(tree);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('无法读取目录');
    expect(alerts[0]).toContain('本机服务未连接，无法读取工作区目录');
    expect(extractText(tree)).not.toContain('当前目录为空');

    const retryBtn = findButtonContaining(tree, '重试');
    expect(retryBtn).toBeDefined();
    (retryBtn!.props.onClick as () => void)();
    panel.render({ store, refresh: 0 });
    await flushMicrotasks();
    expect(listCalls).toHaveLength(2);
    expect(listCalls[1]).toEqual({ subPath: undefined, throwOnError: true });
    panel.unmount();
  });

  it('keeps and reloads open file preview in place on refresh while subPath, workspace switches, and unmount abort and clear it', async () => {
    const dirItems = [
      { path: 'src', name: 'src', isDir: true, sizeBytes: 0, updatedAt: '' },
      { path: 'README.md', name: 'README.md', isDir: false, sizeBytes: 256, updatedAt: '' },
    ];
    const subDirItems = [
      { path: 'src/index.ts', name: 'index.ts', isDir: false, sizeBytes: 128, updatedAt: '' },
    ];
    const listWorkspaceTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(async (subPath) =>
      subPath === 'src' ? subDirItems : dirItems,
    );

    type ReadResult = { ok: boolean; path: string; content: string; truncated: boolean };
    const readSignals: AbortSignal[] = [];
    const pendingReads: Array<{ resolve: (value: ReadResult) => void; signal?: AbortSignal }> = [];
    let readCallIdx = 0;
    const readWorkspaceFile = vi.fn<OsmatProductStore['readWorkspaceFile']>((path, signal) => {
      if (signal) readSignals.push(signal);
      readCallIdx += 1;
      if (readCallIdx === 1) {
        return Promise.resolve({ ok: true, path, content: 'v1 content', truncated: false });
      }
      if (readCallIdx === 2) {
        return new Promise<ReadResult>((resolve) => { pendingReads.push({ resolve, signal }); });
      }
      if (readCallIdx === 3) {
        return Promise.resolve({ ok: false, path, content: '预览重载失败', truncated: false });
      }
      return new Promise<ReadResult>((resolve) => { pendingReads.push({ resolve, signal }); });
    });

    const pushToast = vi.fn();
    let store = makeMinimalStore({
      selectedWorkspacePath: '/tmp/ws-a',
      listWorkspaceTree,
      readWorkspaceFile,
      pushToast,
    });

    const panel = await mountFilesPanel();
    panel.render({ store, refresh: 0 });
    await flushMicrotasks();
    let tree = panel.render({ store, refresh: 0 });

    // Open README.md
    const readmeBtn = findButtonContaining(tree, 'README.md');
    expect(readmeBtn).toBeDefined();
    (readmeBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 0 });
    expect(extractText(tree)).toContain('v1 content');

    // Refresh = 1: reload directory & reload README.md in place without clearing existing preview while pending
    panel.render({ store, refresh: 1 });
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 1 });
    expect(listWorkspaceTree).toHaveBeenCalledTimes(2);
    expect(readWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(extractText(tree)).toContain('v1 content');
    expect(extractText(tree)).not.toContain('正在读取文件内容');

    // Resolve in-place reload -> preview updates to v2 content
    pendingReads.shift()!.resolve({ ok: true, path: 'README.md', content: 'v2 content', truncated: false });
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 1 });
    expect(extractText(tree)).toContain('v2 content');

    // Refresh = 2: reload fails -> pushToast fires and existing preview is preserved
    panel.render({ store, refresh: 2 });
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 2 });
    expect(pushToast).toHaveBeenCalledWith('预览重载失败');
    expect(extractText(tree)).toContain('v2 content');

    // Refresh = 3 starts an in-flight preview reload, then entering subdirectory aborts and clears it
    panel.render({ store, refresh: 3 });
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 3 });
    const subDirAbortSignal = readSignals[readSignals.length - 1]!;
    expect(subDirAbortSignal.aborted).toBe(false);

    const srcDirBtn = findButtonContaining(tree, 'src');
    expect(srcDirBtn).toBeDefined();
    (srcDirBtn!.props.onClick as () => void)();
    panel.render({ store, refresh: 3 });
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 3 });
    expect(subDirAbortSignal.aborted).toBe(true);
    expect(extractText(tree)).not.toContain('v2 content');

    // Open src/index.ts (pending), then switch workspace -> aborts and clears preview
    const indexBtn = findButtonContaining(tree, 'index.ts');
    expect(indexBtn).toBeDefined();
    (indexBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 3 });
    const workspaceSwitchSignal = readSignals[readSignals.length - 1]!;
    expect(workspaceSwitchSignal.aborted).toBe(false);
    expect(extractText(tree)).toContain('src/index.ts');

    store = makeMinimalStore({
      selectedWorkspacePath: '/tmp/ws-b',
      listWorkspaceTree,
      readWorkspaceFile,
      pushToast,
    });
    panel.render({ store, refresh: 3 });
    await flushMicrotasks();
    tree = panel.render({ store, refresh: 3 });
    expect(workspaceSwitchSignal.aborted).toBe(true);
    expect(extractText(tree)).not.toContain('src/index.ts');

    // Open a file in ws-b (pending), then unmount -> aborts in-flight preview request
    const wsBFileBtn = findButtonContaining(tree, 'index.ts');
    expect(wsBFileBtn).toBeDefined();
    (wsBFileBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    const unmountSignal = readSignals[readSignals.length - 1]!;
    expect(unmountSignal.aborted).toBe(false);

    panel.unmount();
    expect(unmountSignal.aborted).toBe(true);
  });
});

type AnyEl = ReactElement<Record<string, unknown>>;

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

function findButtonContaining(tree: ReactNode, text: string): AnyEl | undefined {
  return collectElements(tree).find(
    (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes(text),
  );
}

function findAlerts(tree: ReactNode): string[] {
  return collectElements(tree)
    .filter((el) => el.props.role === 'alert')
    .map((el) => extractText(el.props.children as ReactNode).trim());
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

async function mountFilesPanel() {
  vi.resetModules();
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const callbacks: Array<{ deps?: unknown[]; fn: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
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
      useCallback: <T,>(fn: T, deps?: unknown[]) => {
        const idx = cbIdx++;
        if (!callbacks[idx] || depsChanged(callbacks[idx]!.deps, deps)) {
          callbacks[idx] = { deps, fn };
        }
        return callbacks[idx]!.fn as T;
      },
      useEffect: (effect: () => (() => void) | void, deps?: unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push(() => {
            if (typeof prev?.cleanup === 'function') prev.cleanup();
            effects[idx] = { deps, cleanup: effect() };
          });
        }
      },
    };
  });
  vi.doMock('../src/i18n/messages', () => ({
    useI18n: () => ({ t: MESSAGES.zh }),
  }));
  vi.doMock('../src/components/ScrollableCodeRegion', () => ({
    ScrollableCodeRegion: ({ children, ...rest }: Record<string, unknown>) => ({
      type: 'pre',
      props: { ...rest, children },
    }),
  }));

  const mod = await import('../src/components/ContextWorkspaceFilesPanel');
  return {
    render: (props: Parameters<typeof mod.ContextWorkspaceFilesPanel>[0]) => {
      refIdx = 0;
      stateIdx = 0;
      cbIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      const tree = mod.ContextWorkspaceFilesPanel(props);
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const run of toRun) run();
      return tree;
    },
    unmount: () => {
      for (const eff of effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
    },
  };
}
