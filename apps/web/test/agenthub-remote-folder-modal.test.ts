import { type FormEvent, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteFsDirsResponse } from '../src/lib/agenthubRemoteClient';
import { AGENTHUB_PANEL_MESSAGES_EN, AGENTHUB_PANEL_MESSAGES_ZH } from '../src/i18n/agentHubPanelMessages';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;
let mockLocale: 'zh' | 'en' = 'zh';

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
  };
});

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => {
    const m = mockLocale === 'en' ? AGENTHUB_PANEL_MESSAGES_EN : AGENTHUB_PANEL_MESSAGES_ZH;
    return { locale: mockLocale, t: m, m, setLocale: () => {} };
  },
}));

type BrowseRes = { ok: boolean; status: number; data?: RemoteFsDirsResponse; errorCode?: string };
type MkdirRes = { ok: boolean; status: number; data?: { ok: boolean; created_path?: string; error?: string }; errorCode?: string };
type SelectRes = { ok: boolean; status: number; data?: { ok: boolean; workspace_id?: string; label?: string; display_path?: string; error?: string }; errorCode?: string };

const browseRemoteFsDirsMock = vi.fn<(runnerId: string, path?: string, signal?: AbortSignal) => Promise<BrowseRes>>();
const createRemoteFsDirMock = vi.fn<(runnerId: string, parentPath: string, name: string, signal?: AbortSignal) => Promise<MkdirRes>>();
const selectRemoteFsWorkspaceMock = vi.fn<(runnerId: string, path: string, signal?: AbortSignal) => Promise<SelectRes>>();

vi.mock('../src/lib/agenthubRemoteClient', () => ({
  browseRemoteFsDirs: (...args: [string, string?, AbortSignal?]) => browseRemoteFsDirsMock(...args),
  createRemoteFsDir: (...args: [string, string, string, AbortSignal?]) => createRemoteFsDirMock(...args),
  selectRemoteFsWorkspace: (...args: [string, string, AbortSignal?]) => selectRemoteFsWorkspaceMock(...args),
}));

import { AgentHubRemoteFolderModal, type AgentHubRemoteFolderModalProps } from '../src/components/AgentHubRemoteFolderModal';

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

beforeEach(() => {
  mockLocale = 'zh';
  browseRemoteFsDirsMock.mockReset();
  createRemoteFsDirMock.mockReset();
  selectRemoteFsWorkspaceMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AgentHubRemoteFolderModal', () => {
  it('supports inline Retry and header refresh on initial load error and subfolder error', async () => {
    const browseCalls: Array<{
      runnerId: string;
      path?: string;
      signal?: AbortSignal;
      resolve: (res: BrowseRes) => void;
    }> = [];
    browseRemoteFsDirsMock.mockImplementation((runnerId, path, signal) =>
      new Promise<BrowseRes>((resolve) => {
        browseCalls.push({ runnerId, path, signal, resolve });
      }),
    );

    const h = createHookHarness();
    const props: AgentHubRemoteFolderModalProps = {
      open: true,
      runnerId: 'runner-1',
      runnerLabel: 'Mac Studio',
      onClose: vi.fn(),
      onToast: vi.fn(),
      onSelected: vi.fn(),
    };
    const render = () => {
      const tree = renderWithHarness(h, () => AgentHubRemoteFolderModal(props));
      flushEffects(h);
      return tree;
    };

    try {
      // 1. Initial mount starts loading; re-render reflects loading state with role="status" and aria-busy
      render();
      let tree = render();
      expect(browseCalls).toHaveLength(1);
      expect(browseCalls[0]!.path).toBeUndefined();
      const listLoading = collectElements(tree).find((el) => el.props['aria-busy'] === true);
      expect(listLoading).toBeDefined();
      const emptyStatus = collectElements(tree).find((el) => el.props.role === 'status');
      expect(extractText(emptyStatus)).toContain(AGENTHUB_PANEL_MESSAGES_ZH.ahFolderReading);

      // 2. Initial load fails -> role="alert" shows inline Retry button
      browseCalls[0]!.resolve({ ok: false, status: 503, errorCode: 'runner_offline' });
      await flushMicrotasks();
      tree = render();
      const alertEl = collectElements(tree).find((el) => el.props.role === 'alert');
      expect(alertEl).toBeDefined();
      expect(extractText(alertEl)).toContain(AGENTHUB_PANEL_MESSAGES_ZH.ahFolderRunnerOffline);
      const retryBtn = collectElements(alertEl).find((el) => el.type === 'button' && extractText(el).includes(AGENTHUB_PANEL_MESSAGES_ZH.ahRetry));
      expect(retryBtn).toBeDefined();

      // 3. Click inline Retry -> re-fetches initial undefined path
      (retryBtn!.props.onClick as () => void)();
      tree = render();
      expect(browseCalls).toHaveLength(2);
      expect(browseCalls[1]!.path).toBeUndefined();

      // 4. Resolve root listing with entries including Chinese & space subfolder
      const failedSubfolder = '/Users/dev/受限 目录';
      browseCalls[1]!.resolve({
        ok: true,
        status: 200,
        data: {
          ok: true,
          current_path: '/Users/dev',
          display_path: '/Users/dev',
          parent_path: '/Users',
          roots: ['/Users/dev'],
          entries: [
            { name: 'alpha', path: '/Users/dev/alpha' },
            { name: '受限 目录', path: failedSubfolder },
          ],
        },
      });
      await flushMicrotasks();
      tree = render();
      const listLoaded = collectElements(tree).find((el) => el.props['aria-busy'] === false);
      expect(listLoaded).toBeDefined();

      // 5. Navigate into subfolder -> populated loading shows inline role="status" + spinning IconRefresh + aria-busy
      const subBtn = collectElements(tree).find((el) => el.type === 'button' && extractText(el).includes('受限 目录'))!;
      (subBtn.props.onClick as () => void)();
      tree = render();
      expect(browseCalls).toHaveLength(3);
      expect(browseCalls[2]!.path).toBe(failedSubfolder);
      const populatedListBusy = collectElements(tree).find((el) => el.props['aria-busy'] === true);
      expect(populatedListBusy).toBeDefined();
      const inlineStatus = collectElements(tree).find((el) => el.props.role === 'status');
      expect(inlineStatus).toBeDefined();
      expect(extractText(inlineStatus)).toContain(AGENTHUB_PANEL_MESSAGES_ZH.ahFolderLoadingShort);
      const spinningIcon = collectElements(inlineStatus).find((el) => String(el.props.className ?? '').includes('is-spinning'));
      expect(spinningIcon).toBeDefined();

      // 6. Subfolder fails -> preserves parent listing, inline Retry and header refresh both retry exact failedSubfolder
      browseCalls[2]!.resolve({
        ok: false,
        status: 403,
        data: { ok: false, error: 'permission_denied' } as unknown as RemoteFsDirsResponse,
      });
      await flushMicrotasks();
      tree = render();
      expect(extractText(tree)).toContain('alpha');
      const subAlert = collectElements(tree).find((el) => el.props.role === 'alert')!;
      expect(extractText(subAlert)).toContain(AGENTHUB_PANEL_MESSAGES_ZH.ahFolderForbidden);
      const subRetryBtn = collectElements(subAlert).find((el) => el.type === 'button' && extractText(el).includes(AGENTHUB_PANEL_MESSAGES_ZH.ahRetry))!;
      (subRetryBtn.props.onClick as () => void)();
      tree = render();
      expect(browseCalls).toHaveLength(4);
      expect(browseCalls[3]!.path).toBe(failedSubfolder);

      // Fail again, then click header refresh button -> also retries failedSubfolder instead of parent /Users/dev
      browseCalls[3]!.resolve({ ok: false, status: 403, errorCode: 'permission_denied' });
      await flushMicrotasks();
      tree = render();
      const refreshBtn = collectElements(tree).find((el) => el.type === 'button' && el.props['aria-label'] === AGENTHUB_PANEL_MESSAGES_ZH.ahFolderRefreshAria)!;
      (refreshBtn.props.onClick as () => void)();
      tree = render();
      expect(browseCalls).toHaveLength(5);
      expect(browseCalls[4]!.path).toBe(failedSubfolder);

      // Recover -> subsequent header refresh reloads current_path (/Users/dev/受限 目录)
      browseCalls[4]!.resolve({
        ok: true,
        status: 200,
        data: {
          ok: true,
          current_path: failedSubfolder,
          display_path: failedSubfolder,
          parent_path: '/Users/dev',
          roots: ['/Users/dev'],
          entries: [],
        },
      });
      await flushMicrotasks();
      tree = render();
      const refreshAfterRecover = collectElements(tree).find((el) => el.type === 'button' && el.props['aria-label'] === AGENTHUB_PANEL_MESSAGES_ZH.ahFolderRefreshAria)!;
      (refreshAfterRecover.props.onClick as () => void)();
      tree = render();
      expect(browseCalls).toHaveLength(6);
      expect(browseCalls[5]!.path).toBe(failedSubfolder);
    } finally {
      unmountHarness(h);
    }
  });

  it('completes handleMkdir without self-aborting runAction and reloads created Chinese/space path', async () => {
    let mkdirSignal: AbortSignal | undefined;
    browseRemoteFsDirsMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          ok: true,
          current_path: '/work/项目 目录',
          display_path: '/work/项目 目录',
          parent_path: '/work',
          roots: ['/work'],
          entries: [{ name: 'docs', path: '/work/项目 目录/docs' }],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          ok: true,
          current_path: '/work/项目 目录/新建 文件夹',
          display_path: '/work/项目 目录/新建 文件夹',
          parent_path: '/work/项目 目录',
          roots: ['/work'],
          entries: [],
        },
      });

    createRemoteFsDirMock.mockImplementation(async (_runnerId, _parent, _name, signal) => {
      mkdirSignal = signal;
      return {
        ok: true,
        status: 200,
        data: { ok: true, created_path: '/work/项目 目录/新建 文件夹' },
      };
    });

    const onToast = vi.fn();
    const h = createHookHarness();
    const render = () => {
      const tree = renderWithHarness(h, () =>
        AgentHubRemoteFolderModal({
          open: true,
          runnerId: 'runner-1',
          runnerLabel: 'Win Box',
          onClose: vi.fn(),
          onToast,
          onSelected: vi.fn(),
        }),
      );
      flushEffects(h);
      return tree;
    };

    try {
      render();
      await flushMicrotasks();
      let tree = render();

      const input = collectElements(tree).find((el) => el.type === 'input')!;
      (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '新建 文件夹' } });
      tree = render();

      const form = collectElements(tree).find((el) => el.type === 'form')!;
      const submitPromise = (form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => Promise<void>)({
        preventDefault: vi.fn(),
      } as unknown as FormEvent<HTMLFormElement>);
      await submitPromise;
      await flushMicrotasks();
      tree = render();

      // runAction's AbortController must NOT have been aborted by loadDir
      expect(mkdirSignal).toBeDefined();
      expect(mkdirSignal!.aborted).toBe(false);
      expect(createRemoteFsDirMock).toHaveBeenCalledWith('runner-1', '/work/项目 目录', '新建 文件夹', mkdirSignal);
      expect(browseRemoteFsDirsMock).toHaveBeenCalledTimes(2);
      expect(browseRemoteFsDirsMock).toHaveBeenLastCalledWith('runner-1', '/work/项目 目录/新建 文件夹', expect.any(AbortSignal));
      expect(onToast).toHaveBeenCalledWith(AGENTHUB_PANEL_MESSAGES_ZH.ahFolderCreated('新建 文件夹'));

      const inputAfter = collectElements(tree).find((el) => el.type === 'input')!;
      expect(inputAfter.props.value).toBe('');
    } finally {
      unmountHarness(h);
    }
  });

  it('preserves listing and newDirName across locale switches and updates error copy', async () => {
    browseRemoteFsDirsMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          ok: true,
          current_path: '/Users/dev',
          display_path: '/Users/dev',
          parent_path: '/Users',
          roots: ['/Users/dev'],
          entries: [{ name: 'repo', path: '/Users/dev/repo' }],
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        errorCode: 'permission_denied',
      });

    const h = createHookHarness();
    const render = () => {
      const tree = renderWithHarness(h, () =>
        AgentHubRemoteFolderModal({
          open: true,
          runnerId: 'runner-1',
          runnerLabel: 'Mac Studio',
          onClose: vi.fn(),
          onToast: vi.fn(),
          onSelected: vi.fn(),
        }),
      );
      flushEffects(h);
      return tree;
    };

    try {
      render();
      await flushMicrotasks();
      let tree = render();

      const input = collectElements(tree).find((el) => el.type === 'input')!;
      (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'draft-folder' } });
      tree = render();

      // Switch locale zh -> en: must NOT reset listing, newDirName, or trigger a second loadDir
      mockLocale = 'en';
      tree = render();
      expect(browseRemoteFsDirsMock).toHaveBeenCalledTimes(1);
      expect(extractText(tree)).toContain('repo');
      expect(collectElements(tree).find((el) => el.type === 'input')?.props.value).toBe('draft-folder');

      // Subsequent navigation error uses updated English copy via i18nRef
      const repoBtn = collectElements(tree).find((el) => el.type === 'button' && extractText(el).includes('repo'))!;
      (repoBtn.props.onClick as () => void)();
      await flushMicrotasks();
      tree = render();
      const alertEl = collectElements(tree).find((el) => el.props.role === 'alert');
      expect(extractText(alertEl)).toContain(AGENTHUB_PANEL_MESSAGES_EN.ahFolderForbidden);
      expect(extractText(alertEl)).toContain(AGENTHUB_PANEL_MESSAGES_EN.ahRetry);
    } finally {
      unmountHarness(h);
    }
  });

  it('aborts in-flight requests on close or runnerId switch and skips post-mkdir reload when switched', async () => {
    const browseCalls: Array<{ runnerId: string; path?: string; signal?: AbortSignal; resolve: (res: BrowseRes) => void }> = [];
    browseRemoteFsDirsMock.mockImplementation((runnerId, path, signal) =>
      new Promise<BrowseRes>((resolve) => {
        browseCalls.push({ runnerId, path, signal, resolve });
      }),
    );

    let resolveMkdir!: (res: MkdirRes) => void;
    let mkdirSignal: AbortSignal | undefined;
    createRemoteFsDirMock.mockImplementation((_runnerId, _parent, _name, signal) => {
      mkdirSignal = signal;
      return new Promise<MkdirRes>((resolve) => {
        resolveMkdir = resolve;
      });
    });

    const h = createHookHarness();
    let open = true;
    let runnerId = 'runner-a';
    const render = () => {
      const tree = renderWithHarness(h, () =>
        AgentHubRemoteFolderModal({
          open,
          runnerId,
          runnerLabel: runnerId,
          onClose: vi.fn(),
          onToast: vi.fn(),
          onSelected: vi.fn(),
        }),
      );
      flushEffects(h);
      return tree;
    };

    try {
      // Load runner-a initial listing
      render();
      expect(browseCalls).toHaveLength(1);
      browseCalls[0]!.resolve({
        ok: true,
        status: 200,
        data: {
          ok: true,
          current_path: '/a',
          display_path: '/a',
          parent_path: '/',
          roots: ['/a'],
          entries: [{ name: 'sub', path: '/a/sub' }],
        },
      });
      await flushMicrotasks();
      let tree = render();

      // Start mkdir on runner-a
      const input = collectElements(tree).find((el) => el.type === 'input')!;
      (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'newdir' } });
      tree = render();
      const form = collectElements(tree).find((el) => el.type === 'form')!;
      const mkdirPromise = (form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => Promise<void>)({
        preventDefault: vi.fn(),
      } as unknown as FormEvent<HTMLFormElement>);

      // Switch runnerId before mkdir completes -> aborts mkdir, starts fresh load for runner-b
      runnerId = 'runner-b';
      render();
      expect(mkdirSignal?.aborted).toBe(true);
      expect(browseCalls).toHaveLength(2);
      expect(browseCalls[1]!.runnerId).toBe('runner-b');
      expect(browseCalls[1]!.path).toBeUndefined();

      // Resolving stale mkdir must NOT call loadDir for runner-a's created path
      resolveMkdir({ ok: true, status: 200, data: { ok: true, created_path: '/a/newdir' } });
      await mkdirPromise;
      await flushMicrotasks();
      expect(browseCalls).toHaveLength(2);

      // Closing modal aborts in-flight runner-b load
      open = false;
      render();
      expect(browseCalls[1]!.signal?.aborted).toBe(true);
    } finally {
      unmountHarness(h);
    }
  });

  it.each([
    { locale: 'zh' as const, messages: AGENTHUB_PANEL_MESSAGES_ZH },
    { locale: 'en' as const, messages: AGENTHUB_PANEL_MESSAGES_EN },
  ])('localizes REQUEST_TIMEOUT and NETWORK_ERROR across browse, mkdir, and authorize in $locale', async ({ locale, messages }) => {
    mockLocale = locale;
    const onToast = vi.fn();
    const h = createHookHarness();
    const render = () => {
      const tree = renderWithHarness(h, () =>
        AgentHubRemoteFolderModal({
          open: true,
          runnerId: 'runner-1',
          runnerLabel: 'Studio',
          onClose: vi.fn(),
          onToast,
          onSelected: vi.fn(),
        }),
      );
      flushEffects(h);
      return tree;
    };

    const okListing: BrowseRes = {
      ok: true,
      status: 200,
      data: {
        ok: true,
        current_path: '/work/app',
        display_path: '/work/app',
        parent_path: '/work',
        roots: ['/work'],
        entries: [{ name: 'sub', path: '/work/app/sub' }],
      },
    };

    try {
      // Browse resolves REQUEST_TIMEOUT -> localized timeout copy, no raw code
      browseRemoteFsDirsMock
        .mockResolvedValueOnce({ ok: false, status: 408, errorCode: 'REQUEST_TIMEOUT' })
        .mockResolvedValueOnce({ ok: false, status: 0, errorCode: 'network_error' })
        .mockResolvedValueOnce(okListing);

      render();
      await flushMicrotasks();
      let tree = render();
      let alertText = extractText(collectElements(tree).find((el) => el.props.role === 'alert'));
      expect(alertText).toContain(messages.ahFolderTimeout);
      expect(alertText).not.toContain('REQUEST_TIMEOUT');

      // Retry browse resolves lowercase network_error -> localized network copy
      const retryBtn = collectElements(tree).find((el) => el.type === 'button' && extractText(el).includes(messages.ahRetry))!;
      (retryBtn.props.onClick as () => void)();
      await flushMicrotasks();
      tree = render();
      alertText = extractText(collectElements(tree).find((el) => el.props.role === 'alert'));
      expect(alertText).toContain(messages.ahFolderNetworkErr);
      expect(alertText).not.toContain('network_error');

      // Retry browse succeeds so mkdir and authorize actions are enabled
      const retryBtn2 = collectElements(tree).find((el) => el.type === 'button' && extractText(el).includes(messages.ahRetry))!;
      (retryBtn2.props.onClick as () => void)();
      await flushMicrotasks();
      tree = render();

      // Mkdir resolves NETWORK_ERROR and lowercase request_timeout
      createRemoteFsDirMock
        .mockResolvedValueOnce({ ok: false, status: 0, errorCode: 'NETWORK_ERROR' })
        .mockResolvedValueOnce({ ok: false, status: 408, data: { ok: false, error: 'request_timeout' } });

      const input = collectElements(tree).find((el) => el.type === 'input')!;
      (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'demo' } });
      tree = render();
      const form = collectElements(tree).find((el) => el.type === 'form')!;
      (form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
      await flushMicrotasks();
      expect(onToast).toHaveBeenLastCalledWith(messages.ahFolderNetworkErr);
      expect(String(onToast.mock.calls.at(-1)?.[0])).not.toContain('NETWORK_ERROR');

      tree = render();
      const form2 = collectElements(tree).find((el) => el.type === 'form')!;
      (form2.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
      await flushMicrotasks();
      expect(onToast).toHaveBeenLastCalledWith(messages.ahFolderTimeout);
      expect(String(onToast.mock.calls.at(-1)?.[0])).not.toContain('request_timeout');

      // Authorize resolves REQUEST_TIMEOUT and NETWORK_ERROR
      selectRemoteFsWorkspaceMock
        .mockResolvedValueOnce({ ok: false, status: 408, errorCode: 'REQUEST_TIMEOUT' })
        .mockResolvedValueOnce({ ok: false, status: 0, errorCode: 'NETWORK_ERROR' });

      tree = render();
      const selectBtn = collectElements(tree).find((el) => el.type === 'button' && extractText(el).includes(messages.ahFolderSelectAndStart))!;
      (selectBtn.props.onClick as () => void)();
      await flushMicrotasks();
      expect(onToast).toHaveBeenLastCalledWith(messages.ahFolderTimeout);
      expect(String(onToast.mock.calls.at(-1)?.[0])).not.toContain('REQUEST_TIMEOUT');

      tree = render();
      const selectBtn2 = collectElements(tree).find((el) => el.type === 'button' && extractText(el).includes(messages.ahFolderSelectAndStart))!;
      (selectBtn2.props.onClick as () => void)();
      await flushMicrotasks();
      expect(onToast).toHaveBeenLastCalledWith(messages.ahFolderNetworkErr);
      expect(String(onToast.mock.calls.at(-1)?.[0])).not.toContain('NETWORK_ERROR');
    } finally {
      unmountHarness(h);
    }
  });

  it('prevents and stops Escape during IME composition while preserving non-composing Escape', async () => {
    browseRemoteFsDirsMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        ok: true,
        current_path: '/work',
        display_path: '/work',
        parent_path: '/',
        roots: ['/work'],
        entries: [],
      },
    });

    const h = createHookHarness();
    const render = () => {
      const tree = renderWithHarness(h, () =>
        AgentHubRemoteFolderModal({
          open: true,
          runnerId: 'runner-1',
          runnerLabel: 'Studio',
          onClose: vi.fn(),
          onToast: vi.fn(),
          onSelected: vi.fn(),
        }),
      );
      flushEffects(h);
      return tree;
    };

    try {
      render();
      await flushMicrotasks();
      const tree = render();
      const input = collectElements(tree).find((el) => el.type === 'input')!;
      const onCompositionStart = input.props.onCompositionStart as () => void;
      const onCompositionEnd = input.props.onCompositionEnd as (e?: { timeStamp?: number }) => void;
      const onKeyDown = input.props.onKeyDown as (e: {
        key: string;
        timeStamp?: number;
        nativeEvent?: { isComposing?: boolean; keyCode?: number };
        preventDefault: () => void;
        stopPropagation: () => void;
      }) => void;

      // Active IME composition: Escape must preventDefault AND stopPropagation
      onCompositionStart();
      const composingEsc = {
        key: 'Escape',
        nativeEvent: { isComposing: true, keyCode: 229 },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };
      onKeyDown(composingEsc);
      expect(composingEsc.preventDefault).toHaveBeenCalledTimes(1);
      expect(composingEsc.stopPropagation).toHaveBeenCalledTimes(1);

      // Active IME composition: Enter still prevents default
      const composingEnter = {
        key: 'Enter',
        nativeEvent: { isComposing: true, keyCode: 229 },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };
      onKeyDown(composingEnter);
      expect(composingEnter.preventDefault).toHaveBeenCalledTimes(1);

      // Outside composition (after post-end window): Escape must NOT preventDefault or stopPropagation
      onCompositionEnd({ timeStamp: 100 });
      const plainEsc = {
        key: 'Escape',
        timeStamp: 500,
        nativeEvent: { isComposing: false, keyCode: 27 },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };
      onKeyDown(plainEsc);
      expect(plainEsc.preventDefault).not.toHaveBeenCalled();
      expect(plainEsc.stopPropagation).not.toHaveBeenCalled();
    } finally {
      unmountHarness(h);
    }
  });
});
