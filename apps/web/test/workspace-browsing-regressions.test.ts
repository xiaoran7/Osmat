import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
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
});
