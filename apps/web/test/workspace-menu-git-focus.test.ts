/**
 * Regression tests for workspace menu host Git fallback isolation,
 * guarded Git refresh (abort, gateway scope, per-workspace sequence, inline retry),
 * and search-clear input focus restoration.
 * Author: Tanner
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceDirectoryEntry } from '@osmat/protocol';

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
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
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
    useId() {
      return activeHarness ? `:r${activeHarness.cursor++}:` : actual.useId();
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (children: unknown) => children };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return { ...actual, useI18n: () => ({ locale: 'en' as const, setLocale: () => {}, t: actual.MESSAGES.en }) };
});

import {
  isSameWorkspacePath,
  normalizeWorkspacePathKey,
} from '../src/components/composerWorkspaceSelection';
import { ComposerWorkspaceGitCard } from '../src/components/ComposerWorkspaceGitCard';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';
import { resolveComposerGitBadgeState, resolveComposerWorkspaceInfo } from '../src/lib/composerSubmitPreflight';
import { fetchProductBootstrap, fetchProductWorkspaceGit } from '../src/state/productApiClient';
import { useProductStoreAux } from '../src/state/useProductStoreAux';
import type { OsmatProductStore, WorkspaceGitRefreshResult } from '../src/types/product';

function findElements(node: unknown, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const item of n) walk(item);
      return;
    }
    const el = n as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    if (el.props && 'children' in el.props) walk(el.props.children);
  };
  walk(node);
  return out;
}

function extractText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  const el = node as ReactElement<{ children?: unknown }>;
  return el.props ? extractText(el.props.children) : '';
}

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: {
      platform: 'darwin',
      workspaceRoot: '/Users/dev/Osmat',
      gitBranch: 'main',
      gitDirtyCount: 7,
    },
    workspaces: [],
    selectedWorkspacePath: '',
    activeSession: null,
    browseWorkspaceDir: vi.fn(async () => ({ ok: true, currentPath: '/Users/dev/Osmat', parentPath: null, entries: [], roots: ['/'] })),
    selectWorkspacePath: vi.fn(async () => ({ ok: true })),
    refreshWorkspaceGit: vi.fn(async (): Promise<WorkspaceGitRefreshResult> => ({ ok: false, error: 'git failed', aborted: false })),
    refreshBootstrap: vi.fn(async () => {}),
    openContextSidebar: vi.fn(),
    setSettingsOpen: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('1. Normalized workspace path comparison', () => {
  it('normalizes trailing slashes, separators, and full path case on Windows', () => {
    expect(isSameWorkspacePath('/Users/dev/Osmat/', '/Users/dev/Osmat', 'linux')).toBe(true);
    expect(isSameWorkspacePath('C:\\Projects\\Repo', 'c:/projects/repo', 'windows')).toBe(true);
    expect(isSameWorkspacePath('C:\\Users\\dev\\Osmat\\', 'c:/users/dev/osmat')).toBe(true);
    expect(isSameWorkspacePath('D:\\\\Work\\\\Repo///', 'd:/work/repo', 'win32')).toBe(true);
    expect(isSameWorkspacePath('\\\\Server\\Share\\Repo\\', '//server/share/repo', 'windows')).toBe(true);
    expect(isSameWorkspacePath('/', '///', 'linux')).toBe(true);
    expect(isSameWorkspacePath('C:\\', 'c:/', 'windows')).toBe(true);
    expect(isSameWorkspacePath('/Users/dev/notes', '/Users/dev/Osmat', 'linux')).toBe(false);
    expect(isSameWorkspacePath('', '/Users/dev/Osmat', 'linux')).toBe(false);
    expect(normalizeWorkspacePathKey('  ')).toBe('');
  });

  it('preserves POSIX literal backslashes, case, and trailing/leading spaces', () => {
    expect(isSameWorkspacePath('/work/example\\folder', '/work/example/folder', 'linux')).toBe(false);
    expect(isSameWorkspacePath('/work/example\\folder', '/work/example/folder')).toBe(false);
    expect(isSameWorkspacePath('/work/example\\folder/', '/work/example\\folder', 'linux')).toBe(true);
    expect(isSameWorkspacePath('/work/repo ', '/work/repo', 'linux')).toBe(false);
    expect(isSameWorkspacePath('/work/repo /', '/work/repo ', 'linux')).toBe(true);
    expect(isSameWorkspacePath(' /work/repo', '/work/repo', 'linux')).toBe(false);
    expect(isSameWorkspacePath('/work/Repo', '/work/repo', 'linux')).toBe(false);
  });
});

describe('2. Host Git fallback isolation and non-Git/unavailable card rendering', () => {
  it('resolves the badge from the current path before passing the entry to the menu', () => {
    const { hostCapabilities } = makeStore();
    const host = { id: 'host', path: hostCapabilities.workspaceRoot, label: 'host', exists: true, gitBranch: 'main' };
    const other = { id: 'other', path: '/Users/dev/osmat', label: 'other', exists: true, gitBranch: 'other' };
    const params = { workspaces: [host, other], selectedWorkspacePath: host.path, currentWsPath: other.path, hostCapabilities };
    expect(resolveComposerGitBadgeState(params).activeGitBranch).toBe('other');
    expect(resolveComposerGitBadgeState({ ...params, currentWsPath: '' }).activeWorkspaceEntry).toBeNull();
    const nonGit = { ...host, gitBranch: undefined, isGitRepo: false };
    expect(resolveComposerGitBadgeState({ ...params, workspaces: [nonGit], currentWsPath: host.path }))
      .toMatchObject({ activeGitBranch: undefined, activeGitDirty: 0 });
  });

  it('preserves trailing spaces and double-slash roots before looking up Git metadata', () => {
    expect(resolveComposerWorkspaceInfo(null, '/work/repo ').currentWsPath).toBe('/work/repo ');
    expect(isSameWorkspacePath('//server/share', '/server/share', 'linux')).toBe(false);
    expect(isSameWorkspacePath('//server/share', '//server//share/', 'linux')).toBe(true);
  });

  it('does not leak hostCapabilities branch or dirtyCount into a non-Git workspace', () => {
    const notesWs: WorkspaceDirectoryEntry = {
      id: 'ws-notes',
      path: '/Users/dev/notes',
      label: 'notes',
      isGitRepo: false,
      exists: true,
    };
    const store = makeStore({
      selectedWorkspacePath: '/Users/dev/notes',
      workspaces: [notesWs],
    });

    const h = createHookHarness();
    try {
      const tree = renderWithHarness(h, () =>
        ComposerWorkspaceMenu({
          store,
          currentWsPath: '/Users/dev/notes',
          currentWsLabel: 'notes',
          activeWorkspace: notesWs,
          initialMode: 'git',
          onClose: vi.fn(),
        }),
      );
      const gitCardEl = findElements(tree, (el) => el.type === ComposerWorkspaceGitCard)[0]!;
      expect(gitCardEl.props.fallbackBranch).toBeNull();
      expect(gitCardEl.props.dirtyCount).toBeNull();

      const html = renderToStaticMarkup(createElement(ComposerWorkspaceGitCard, gitCardEl.props as never));
      expect(html).toContain('Not a Git repository');
      expect(html).not.toContain('main');
      expect(html).not.toContain('7 changed');
      expect(html).not.toContain('HEAD');
    } finally {
      unmountHarness(h);
    }
  });

  it('does not leak hostCapabilities into another workspace without Git metadata and renders unavailable state', () => {
    const otherWs: WorkspaceDirectoryEntry = {
      id: 'ws-other',
      path: '/Users/dev/other-project',
      label: 'other-project',
      exists: true,
    };
    const store = makeStore({
      selectedWorkspacePath: '/Users/dev/other-project',
      workspaces: [otherWs],
    });

    const h = createHookHarness();
    try {
      const tree = renderWithHarness(h, () =>
        ComposerWorkspaceMenu({
          store,
          currentWsPath: '/Users/dev/other-project',
          currentWsLabel: 'other-project',
          activeWorkspace: otherWs,
          initialMode: 'git',
          onClose: vi.fn(),
        }),
      );
      const gitCardEl = findElements(tree, (el) => el.type === ComposerWorkspaceGitCard)[0]!;
      expect(gitCardEl.props.fallbackBranch).toBeNull();
      expect(gitCardEl.props.dirtyCount).toBeNull();

      const html = renderToStaticMarkup(createElement(ComposerWorkspaceGitCard, gitCardEl.props as never));
      expect(html).toContain('Git status unavailable');
      expect(html).not.toContain('7 changed');
    } finally {
      unmountHarness(h);
    }
  });

  it('preserves hostCapabilities fallback when active workspace matches host workspaceRoot across Windows case and separators', () => {
    const hostWs: WorkspaceDirectoryEntry = {
      id: 'ws-host',
      path: 'c:/projects/repo',
      label: 'repo',
      exists: true,
    };
    const store = makeStore({
      hostCapabilities: {
        platform: 'windows',
        workspaceRoot: 'C:\\Projects\\Repo\\',
        gitBranch: 'main',
        gitDirtyCount: 7,
      },
      selectedWorkspacePath: 'c:/projects/repo',
      workspaces: [hostWs],
    });

    const h = createHookHarness();
    try {
      const tree = renderWithHarness(h, () =>
        ComposerWorkspaceMenu({
          store,
          currentWsPath: 'c:/projects/repo',
          currentWsLabel: 'repo',
          activeWorkspace: hostWs,
          initialMode: 'git',
          onClose: vi.fn(),
        }),
      );
      const gitCardEl = findElements(tree, (el) => el.type === ComposerWorkspaceGitCard)[0]!;
      expect(gitCardEl.props.fallbackBranch).toBe('main');
      expect(gitCardEl.props.dirtyCount).toBe(7);

      const html = renderToStaticMarkup(createElement(ComposerWorkspaceGitCard, gitCardEl.props as never));
      expect(html).toContain('main');
      expect(html).toContain('7 changed');
    } finally {
      unmountHarness(h);
    }
  });

  it('does not share hostCapabilities fallback on POSIX across literal backslash or trailing-space directories', () => {
    const cases = [
      { hostRoot: '/work/example/folder', activePath: '/work/example\\folder', label: 'example\\folder' },
      { hostRoot: '/work/repo', activePath: '/work/repo ', label: 'repo ' },
    ];
    for (const c of cases) {
      const ws: WorkspaceDirectoryEntry = {
        id: `ws-${c.label}`,
        path: c.activePath,
        label: c.label,
        exists: true,
      };
      const store = makeStore({
        hostCapabilities: {
          platform: 'linux',
          workspaceRoot: c.hostRoot,
          gitBranch: 'main',
          gitDirtyCount: 7,
        },
        selectedWorkspacePath: c.activePath,
        workspaces: [ws],
      });

      const h = createHookHarness();
      try {
        const tree = renderWithHarness(h, () =>
          ComposerWorkspaceMenu({
            store,
            currentWsPath: c.activePath,
            currentWsLabel: c.label,
            activeWorkspace: ws,
            initialMode: 'git',
            onClose: vi.fn(),
          }),
        );
        const gitCardEl = findElements(tree, (el) => el.type === ComposerWorkspaceGitCard)[0]!;
        expect(gitCardEl.props.fallbackBranch).toBeNull();
        expect(gitCardEl.props.dirtyCount).toBeNull();

        const html = renderToStaticMarkup(createElement(ComposerWorkspaceGitCard, gitCardEl.props as never));
        expect(html).toContain('Git status unavailable');
        expect(html).not.toContain('7 changed');
      } finally {
        unmountHarness(h);
      }
    }
  });
});

describe('3. Guarded fetchProductWorkspaceGit and useProductStoreAux.refreshWorkspaceGit', () => {
  it('propagates AbortSignal and distinguishes abort vs server error in fetchProductWorkspaceGit', async () => {
    const headers = new Headers({ 'content-type': 'application/json' });
    await connectServerHub(async (_url, init) => {
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return {
        ok: false,
        status: 500,
        headers,
        json: async () => ({ message: 'git binary unavailable' }),
      };
    });

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const abortedRes = await fetchProductWorkspaceGit('/Users/dev/Osmat', true, abortedCtrl.signal);
    expect(abortedRes).toEqual({ ok: false, error: '', aborted: true });

    const errRes = await fetchProductWorkspaceGit('/Users/dev/Osmat', true);
    expect(errRes).toEqual({ ok: false, error: 'git binary unavailable', aborted: false });
  });

  it('rejects stale out-of-order and cross-gateway Git refresh responses before mutating workspaces', async () => {
    const headers = new Headers({ 'content-type': 'application/json' });
    const pending: Array<(ws: WorkspaceDirectoryEntry) => void> = [];

    await connectServerHub(async (url) => {
      if (!url.includes('/v1/workspaces/git')) {
        return { ok: true, status: 200, headers, json: async () => ({ ok: true }) };
      }
      return new Promise((resolve) => {
        pending.push((workspace) =>
          resolve({
            ok: true,
            status: 200,
            headers,
            json: async () => ({ ok: true, workspace }),
          }),
        );
      });
    });

    const gatewayScopeSeqRef = { current: 1 };
    const h = createHookHarness();
    let aux!: ReturnType<typeof useProductStoreAux>;
    const renderAux = () => {
      aux = renderWithHarness(h, () =>
        useProductStoreAux({
          connectionMode: 'server-hub',
          selectedWorkspacePath: '/Users/dev/Osmat',
          setSelectedWorkspacePathState: vi.fn(),
          setSessions: vi.fn(),
          activeSessionIdRef: { current: 's1' },
          gatewayScopeSeqRef,
          setHostCapabilities: vi.fn(),
          addQuote: vi.fn(),
          pushToast: vi.fn(),
        }),
      );
      flushEffects(h);
    };

    try {
      renderAux();
      // Start two refreshes for the same workspace; second completes first, first must be dropped
      const p1 = aux.refreshWorkspaceGit('/Users/dev/Osmat');
      const p2 = aux.refreshWorkspaceGit('/Users/dev/Osmat/');
      expect(pending).toHaveLength(2);

      pending[1]!({
        id: 'ws-1',
        path: '/Users/dev/Osmat',
        label: 'Osmat',
        isGitRepo: true,
        gitBranch: 'feat/new',
        gitDirtyCount: 1,
        exists: true,
      });
      const r2 = await p2;
      expect(r2.ok).toBe(true);
      renderAux();
      expect(aux.workspaces[0]?.gitBranch).toBe('feat/new');

      pending[0]!({
        id: 'ws-1',
        path: '/Users/dev/Osmat',
        label: 'Osmat',
        isGitRepo: true,
        gitBranch: 'stale-branch',
        gitDirtyCount: 99,
        exists: true,
      });
      const r1 = await p1;
      expect(r1).toEqual({ ok: false, error: '', aborted: true });
      renderAux();
      expect(aux.workspaces[0]?.gitBranch).toBe('feat/new');

      // Now test gateway scope change mid-flight
      const p3 = aux.refreshWorkspaceGit('/Users/dev/Osmat');
      expect(pending).toHaveLength(3);
      gatewayScopeSeqRef.current = 2;
      pending[2]!({
        id: 'ws-1',
        path: '/Users/dev/Osmat',
        label: 'Osmat',
        isGitRepo: true,
        gitBranch: 'wrong-gateway',
        gitDirtyCount: 42,
        exists: true,
      });
      const r3 = await p3;
      expect(r3).toEqual({ ok: false, error: '', aborted: true });
      renderAux();
      expect(aux.workspaces[0]?.gitBranch).toBe('feat/new');
    } finally {
      unmountHarness(h);
    }
  });
});

describe('4. ComposerWorkspaceMenu inline Git error retry, unmount abort, and search-clear focus', () => {
  const stubMinimalWindow = () => {
    vi.stubGlobal('window', {
      innerWidth: 1440,
      innerHeight: 900,
      visualViewport: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      requestAnimationFrame: vi.fn((cb: () => void) => {
        cb();
        return 1;
      }),
      cancelAnimationFrame: vi.fn(),
      getComputedStyle: () => ({ getPropertyValue: () => '0' }),
    });
  };

  it('aborts in-flight Git refresh on unmount without flashing an error, and supports inline role="alert" retry', async () => {
    stubMinimalWindow();
    let capturedSignal: AbortSignal | undefined;
    let resolveDeferred!: (res: WorkspaceGitRefreshResult) => void;
    const refreshWorkspaceGit = vi
      .fn<(path?: string, signal?: AbortSignal) => Promise<WorkspaceGitRefreshResult>>()
      .mockImplementationOnce((_path, signal) => {
        capturedSignal = signal;
        return Promise.resolve({ ok: false, error: 'git status timed out', aborted: false });
      })
      .mockImplementationOnce((_path, signal) => {
        capturedSignal = signal;
        return new Promise((resolve) => {
          resolveDeferred = resolve;
        });
      });

    const hostWs: WorkspaceDirectoryEntry = {
      id: 'ws-host',
      path: '/Users/dev/Osmat',
      label: 'Osmat',
      isGitRepo: true,
      gitBranch: 'main',
      gitDirtyCount: 2,
      exists: true,
    };
    const store = makeStore({
      selectedWorkspacePath: '/Users/dev/Osmat',
      workspaces: [hostWs],
      refreshWorkspaceGit,
    });

    const h = createHookHarness();
    const renderMenu = () => {
      const tree = renderWithHarness(h, () =>
        ComposerWorkspaceMenu({
          store,
          currentWsPath: '/Users/dev/Osmat',
          currentWsLabel: 'Osmat',
          activeWorkspace: hostWs,
          initialMode: 'git',
          onClose: vi.fn(),
        }),
      );
      flushEffects(h);
      return tree;
    };

    let tree = renderMenu();
    let gitCardEl = findElements(tree, (el) => el.type === ComposerWorkspaceGitCard)[0]!;
    // Trigger refresh -> fails with inline error
    (gitCardEl.props.onRefresh as () => void)();
    await Promise.resolve();
    await Promise.resolve();

    tree = renderMenu();
    gitCardEl = findElements(tree, (el) => el.type === ComposerWorkspaceGitCard)[0]!;
    expect(gitCardEl.props.error).toBe('git status timed out');

    const cardTree = ComposerWorkspaceGitCard(gitCardEl.props as never);
    const alertEl = findElements(cardTree, (el) => el.props.role === 'alert')[0]!;
    expect(alertEl).toBeDefined();
    expect(alertEl.props.className).toBe('composer-ws-browse-error');
    expect(extractText(alertEl)).toContain('git status timed out');

    const retryBtn = findElements(alertEl, (el) => el.type === 'button')[0]!;
    expect(extractText(retryBtn)).toContain('Retry');

    // Click Retry -> starts second in-flight refresh, then unmount before it settles
    (retryBtn.props.onClick as () => void)();
    expect(refreshWorkspaceGit).toHaveBeenCalledTimes(2);
    expect(capturedSignal?.aborted).toBe(false);

    unmountHarness(h);
    expect(capturedSignal?.aborted).toBe(true);

    // Resolving after unmount/abort must not throw or crash
    resolveDeferred({ ok: false, error: 'late failure', aborted: false });
    await Promise.resolve();
  });

  it('restores focus to searchInputRef when clicking the clear-search button', () => {
    stubMinimalWindow();
    const store = makeStore({
      selectedWorkspacePath: '/Users/dev/Osmat',
      workspaces: [
        { id: 'ws-1', path: '/Users/dev/Osmat', label: 'Osmat', exists: true },
        { id: 'ws-2', path: '/Users/dev/notes', label: 'notes', exists: true },
      ],
    });

    const focusSpy = vi.fn();
    const h = createHookHarness();
    const renderMenu = () => {
      const tree = renderWithHarness(h, () =>
        ComposerWorkspaceMenu({
          store,
          currentWsPath: '/Users/dev/Osmat',
          currentWsLabel: 'Osmat',
          initialMode: 'workspaces',
          onClose: vi.fn(),
        }),
      );
      flushEffects(h);
      return tree;
    };

    try {
      let tree = renderMenu();
      const inputEl = findElements(tree, (el) => el.type === 'input' && el.props.type === 'search')[0]!;
      const inputRef = (inputEl as unknown as { ref?: { current: unknown } }).ref;
      expect(inputRef).toBeDefined();
      inputRef!.current = { focus: focusSpy };

      // Type a query so the clear button mounts
      (inputEl.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'note' } });
      tree = renderMenu();

      const clearBtn = findElements(tree, (el) => el.type === 'button' && el.props.className === 'remote-search-clear')[0]!;
      expect(clearBtn).toBeDefined();

      // Click clear button -> clears query and restores focus to searchInputRef with preventScroll
      (clearBtn.props.onClick as () => void)();
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

      tree = renderMenu();
      const updatedInput = findElements(tree, (el) => el.type === 'input' && el.props.type === 'search')[0]!;
      expect(updatedInput.props.value).toBe('');
      expect(findElements(tree, (el) => el.props.className === 'remote-search-clear')).toHaveLength(0);
    } finally {
      unmountHarness(h);
    }
  });
});
