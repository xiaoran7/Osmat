/**
 * Behavioral regression tests for `@file` workspace autocomplete cache sequences,
 * merge-by-path retention, offline error propagation, and connectionMode cacheKey invalidation.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceTreeFileItem } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: void | (() => void) }>;
  pendingEffects: Array<() => void>;
}

let activeHarness: HookHarness | null = null;

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = activeHarness;
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects.length = 0;
  try {
    const out = fn();
    for (const run of h.pendingEffects.splice(0)) run();
    return out;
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
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = create();
          h.effects[idx] = { deps, cleanup };
        });
      }
    },
  };
});

import {
  createWorkspaceFilesCacheController,
  useComposerAutocompleteController,
  type WorkspaceFilesState,
} from '../src/components/ComposerSlashAndFileMenu';
import { fetchProductBootstrap, fetchProductWorkspaceFiles } from '../src/state/productApiClient';

const mkFile = (path: string, isDir = false): WorkspaceTreeFileItem => ({
  path,
  name: path.split('/').pop() ?? path,
  isDir,
  sizeBytes: isDir ? 0 : 42,
  updatedAt: '',
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('workspace file autocomplete cache sequences and error propagation', () => {
  it('preserves root and subdirectory entries without duplicate root scans during concurrent @src/ typing', async () => {
    let latestState: WorkspaceFilesState = { path: '/ws', files: [] };
    const cache = createWorkspaceFilesCacheController('/ws', (next) => { latestState = next; });

    let resolveRoot!: (items: WorkspaceTreeFileItem[]) => void;
    let resolveSub!: (items: WorkspaceTreeFileItem[]) => void;
    const listTree = vi.fn<OsmatProductStore['listWorkspaceTree']>((subPath) => {
      if (!subPath) return new Promise((resolve) => { resolveRoot = resolve; });
      return new Promise((resolve) => { resolveSub = resolve; });
    });

    const rootReq = cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|0',
      activeAtQuery: '',
      listWorkspaceTree: listTree,
    });
    const subReq = cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|0',
      activeAtQuery: 'src/',
      listWorkspaceTree: listTree,
    });
    // Another keystroke while root is still in flight must not duplicate root scan
    const dupReq = cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|0',
      activeAtQuery: 'src/a',
      listWorkspaceTree: listTree,
    });

    expect(listTree).toHaveBeenCalledTimes(2);
    expect(listTree).toHaveBeenNthCalledWith(1, '', { recursive: true, workspacePath: '/ws', throwOnError: true });
    expect(listTree).toHaveBeenNthCalledWith(2, 'src', { recursive: false, workspacePath: '/ws', throwOnError: true });

    // Subdirectory resolves first, then root scan resolves later
    resolveSub([mkFile('src/app.ts')]);
    await Promise.all([subReq, dupReq]);
    expect(latestState.files.map((f) => f.path)).toEqual(['src/app.ts']);

    resolveRoot([mkFile('README.md'), mkFile('docs/index.md'), mkFile('src/app.ts')]);
    await rootReq;
    expect(latestState.files.map((f) => f.path)).toEqual(['README.md', 'docs/index.md', 'src/app.ts']);
  });

  it('rejects offline fetchProductWorkspaceFiles only when throwOnError is true and retries on reconnect', async () => {
    // Force browser-local mode via failed bootstrap
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    await fetchProductBootstrap();

    // Backward-compatible default returns [] without throwing
    await expect(fetchProductWorkspaceFiles('/ws')).resolves.toEqual([]);
    // Opt-in throwOnError rejects so autocomplete cache does not poison loadedCacheKey
    await expect(
      fetchProductWorkspaceFiles('/ws', undefined, true, undefined, undefined, true),
    ).rejects.toThrow('本机服务未连接');

    let latestState: WorkspaceFilesState = { path: '/ws', files: [] };
    const cache = createWorkspaceFilesCacheController('/ws', (next) => { latestState = next; });
    const listTree = vi.fn<OsmatProductStore['listWorkspaceTree']>((subPath, opts) =>
      fetchProductWorkspaceFiles(
        opts?.workspacePath ?? '/ws',
        subPath,
        opts?.recursive,
        opts?.onTruncated,
        opts?.signal,
        opts?.throwOnError,
      ),
    );

    // Offline attempt fails internally and leaves loadedCacheKey unset
    await cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|browser-local|0',
      activeAtQuery: '',
      listWorkspaceTree: listTree,
    });
    expect(latestState.files).toEqual([]);
    expect(listTree).toHaveBeenCalledTimes(1);

    // Reconnect to server-hub
    const headers = new Headers({ 'content-type': 'application/json' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/v1/product/bootstrap')) {
        return {
          ok: true,
          status: 200,
          headers,
          json: async () => ({ ok: true, serverVersion: '2.10.7', sessions: [], checkpoints: [], workspaces: [] }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers,
        json: async () => ({ ok: true, files: [mkFile('README.md'), mkFile('src/app.ts')], truncated: false }),
      };
    }));
    await fetchProductBootstrap();

    // Even with the same cacheKey, retry succeeds because loadedCacheKey was never poisoned
    await cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|browser-local|0',
      activeAtQuery: '',
      listWorkspaceTree: listTree,
    });
    expect(listTree).toHaveBeenCalledTimes(2);
    expect(latestState.files.map((f) => f.path)).toEqual(['README.md', 'src/app.ts']);
  });

  it('invalidates cacheKey and triggers a fresh root fetch when store.connectionMode changes to server-hub', async () => {
    const h = createHarness();
    const listWorkspaceTree = vi.fn<OsmatProductStore['listWorkspaceTree']>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([mkFile('README.md')]);

    const makeStore = (connectionMode: OsmatProductStore['connectionMode']) => ({
      connectionMode,
      skills: [],
      checkpoints: [],
      listWorkspaceTree,
      setComposerText: vi.fn(),
      openWelcome: vi.fn(),
      openContextSidebar: vi.fn(),
      pushToast: vi.fn(),
      sendPrompt: vi.fn(async () => true),
    });

    const baseParams = {
      composerText: '@',
      composerTextRef: { current: '@' },
      textareaRef: { current: null },
      draftScopeKey: 'scope-1',
      currentWsPath: '/ws',
      disabled: false,
      isCurrentSessionRunning: false,
      isEn: true,
      writeDraft: vi.fn(),
    };

    renderWithHarness(h, () => useComposerAutocompleteController({
      ...baseParams,
      store: makeStore('browser-local'),
    }));
    await Promise.resolve();
    expect(listWorkspaceTree).toHaveBeenCalledTimes(1);

    // Same connectionMode should not re-fetch
    renderWithHarness(h, () => useComposerAutocompleteController({
      ...baseParams,
      store: makeStore('browser-local'),
    }));
    await Promise.resolve();
    expect(listWorkspaceTree).toHaveBeenCalledTimes(1);

    // Transitioning browser-local -> server-hub changes cacheKey and triggers a fresh root fetch
    renderWithHarness(h, () => useComposerAutocompleteController({
      ...baseParams,
      store: makeStore('server-hub'),
    }));
    await Promise.resolve();
    expect(listWorkspaceTree).toHaveBeenCalledTimes(2);
    expect(listWorkspaceTree).toHaveBeenLastCalledWith('', {
      recursive: true,
      workspacePath: '/ws',
      throwOnError: true,
    });
  });

  it('caches genuinely empty workspaces cleanly without looping requests', async () => {
    let latestState: WorkspaceFilesState = { path: '/empty-ws', files: [] };
    const cache = createWorkspaceFilesCacheController('/empty-ws', (next) => { latestState = next; });
    const listTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(async () => []);

    await cache.ensureLoaded({
      workspacePath: '/empty-ws',
      cacheKey: '/empty-ws|server-hub|0',
      activeAtQuery: '',
      listWorkspaceTree: listTree,
    });
    await cache.ensureLoaded({
      workspacePath: '/empty-ws',
      cacheKey: '/empty-ws|server-hub|0',
      activeAtQuery: 'a',
      listWorkspaceTree: listTree,
    });

    expect(listTree).toHaveBeenCalledTimes(1);
    expect(latestState.files).toEqual([]);
  });

  it('discards both late root and late subdirectory responses after resetForWorkspace', async () => {
    let latestState: WorkspaceFilesState = { path: '/ws-a', files: [] };
    const cache = createWorkspaceFilesCacheController('/ws-a', (next) => { latestState = next; });

    let resolveRootA!: (items: WorkspaceTreeFileItem[]) => void;
    let resolveSubA!: (items: WorkspaceTreeFileItem[]) => void;
    const listTreeA = vi.fn<OsmatProductStore['listWorkspaceTree']>((subPath) => {
      if (!subPath) return new Promise((resolve) => { resolveRootA = resolve; });
      return new Promise((resolve) => { resolveSubA = resolve; });
    });

    const rootA = cache.ensureLoaded({
      workspacePath: '/ws-a',
      cacheKey: '/ws-a|server-hub|0',
      activeAtQuery: '',
      listWorkspaceTree: listTreeA,
    });
    const subA = cache.ensureLoaded({
      workspacePath: '/ws-a',
      cacheKey: '/ws-a|server-hub|0',
      activeAtQuery: 'src/',
      listWorkspaceTree: listTreeA,
    });

    cache.resetForWorkspace('/ws-b');
    expect(latestState).toEqual({ path: '/ws-b', files: [] });

    resolveSubA([mkFile('src/stale.ts')]);
    resolveRootA([mkFile('stale-root.md')]);
    await Promise.all([rootA, subA]);

    expect(latestState).toEqual({ path: '/ws-b', files: [] });
    expect(cache.getFiles('/ws-b')).toEqual([]);
  });

  it('replaces root snapshot on new cacheKey refresh so deleted files disappear while preserving same-cacheKey subdir merges', async () => {
    let latestState: WorkspaceFilesState = { path: '/ws', files: [] };
    const cache = createWorkspaceFilesCacheController('/ws', (next) => { latestState = next; });

    const initialTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(async (subPath) => {
      if (!subPath) return [mkFile('keep.ts'), mkFile('deleted.ts'), mkFile('src', true)];
      return [mkFile('src/lazy.ts')];
    });

    await cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|0',
      activeAtQuery: '',
      listWorkspaceTree: initialTree,
    });
    expect(latestState.files.map((f) => f.path)).toEqual(['keep.ts', 'deleted.ts', 'src']);

    // Lazy subdirectory load within the same cacheKey still merges into state.files
    await cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|0',
      activeAtQuery: 'src/',
      listWorkspaceTree: initialTree,
    });
    expect(latestState.files.map((f) => f.path)).toEqual(['keep.ts', 'deleted.ts', 'src', 'src/lazy.ts']);

    // New cacheKey (e.g. checkpoint updated after deleting `deleted.ts`) replaces state.files cleanly
    const refreshedTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(async () => [
      mkFile('keep.ts'),
      mkFile('added.ts'),
    ]);
    await cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|1',
      activeAtQuery: '',
      listWorkspaceTree: refreshedTree,
    });
    expect(latestState.files.map((f) => f.path)).toEqual(['keep.ts', 'added.ts']);
    expect(cache.getFiles('/ws').some((f) => f.path === 'deleted.ts')).toBe(false);
  });

  it('retains concurrent lazy subdirectory entries when a truncated root scan resolves later under the same cacheKey', async () => {
    let latestState: WorkspaceFilesState = { path: '/ws', files: [] };
    const cache = createWorkspaceFilesCacheController('/ws', (next) => { latestState = next; });

    let resolveRoot!: (items: WorkspaceTreeFileItem[]) => void;
    let resolveSub!: (items: WorkspaceTreeFileItem[]) => void;
    const listTree = vi.fn<OsmatProductStore['listWorkspaceTree']>((subPath) => {
      if (!subPath) return new Promise((resolve) => { resolveRoot = resolve; });
      return new Promise((resolve) => { resolveSub = resolve; });
    });

    // Root scan and lazy subdirectory load run concurrently under the same cacheKey
    const req = cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|0',
      activeAtQuery: 'deep/foo',
      listWorkspaceTree: listTree,
    });

    expect(listTree).toHaveBeenCalledTimes(2);
    expect(listTree).toHaveBeenNthCalledWith(1, '', { recursive: true, workspacePath: '/ws', throwOnError: true });
    expect(listTree).toHaveBeenNthCalledWith(2, 'deep', { recursive: false, workspacePath: '/ws', throwOnError: true });

    // Subdirectory resolves first
    resolveSub([mkFile('deep/foo.ts'), mkFile('deep/bar.ts')]);
    await Promise.resolve();
    await Promise.resolve();
    expect(latestState.files.map((f) => f.path)).toEqual(['deep/foo.ts', 'deep/bar.ts']);

    // Truncated root scan resolves later without deep/* entries — must preserve same-generation subdir entries
    resolveRoot([mkFile('README.md'), mkFile('deep', true)]);
    await req;
    expect(latestState.files.map((f) => f.path)).toEqual(['README.md', 'deep', 'deep/foo.ts', 'deep/bar.ts']);

    // Subsequent cacheKey refresh clears previous generation's subDirEntries so stale entries do not leak
    const nextTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(async () => [mkFile('README.md')]);
    await cache.ensureLoaded({
      workspacePath: '/ws',
      cacheKey: '/ws|server-hub|1',
      activeAtQuery: '',
      listWorkspaceTree: nextTree,
    });
    expect(latestState.files.map((f) => f.path)).toEqual(['README.md']);
  });
  it('discards a late root response when the requested cache key returns to a previous value', async () => {
    const cache = createWorkspaceFilesCacheController('/ws', () => {});
    const params = { workspacePath: '/ws', cacheKey: 'K0', activeAtQuery: '' };
    const first = vi.fn<OsmatProductStore['listWorkspaceTree']>(async () => [mkFile('old.md')]);
    await cache.ensureLoaded({ ...params, listWorkspaceTree: first });
    let resolveStale!: (items: WorkspaceTreeFileItem[]) => void;
    const pending = cache.ensureLoaded({
      ...params,
      cacheKey: 'K1',
      listWorkspaceTree: () => new Promise((resolve) => { resolveStale = resolve; }),
    });
    const current = vi.fn<OsmatProductStore['listWorkspaceTree']>(async () => [mkFile('current.md')]);
    await cache.ensureLoaded({ ...params, listWorkspaceTree: current });
    expect(current).toHaveBeenCalledTimes(1);
    resolveStale([mkFile('stale.md')]);
    await pending;
    expect(cache.getFiles('/ws').map((f) => f.path)).toEqual(['current.md']);
  });

  it('does not use a stale directory entry to suppress the existing lazy lookup after refresh', async () => {
    const cache = createWorkspaceFilesCacheController('/ws', () => {});
    const params = { workspacePath: '/ws', cacheKey: 'K0', activeAtQuery: '' };
    await cache.ensureLoaded({ ...params, listWorkspaceTree: async () => [mkFile('src/old.ts')] });
    const current = vi.fn<OsmatProductStore['listWorkspaceTree']>(async (path) =>
      path ? [mkFile('src/new.ts')] : [mkFile('root.md')],
    );
    await cache.ensureLoaded({ ...params, cacheKey: 'K1', activeAtQuery: 'src/', listWorkspaceTree: current });
    expect(current).toHaveBeenNthCalledWith(1, '', { recursive: true, workspacePath: '/ws', throwOnError: true });
    expect(current).toHaveBeenNthCalledWith(2, 'src', { recursive: false, workspacePath: '/ws', throwOnError: true });
    expect(cache.getFiles('/ws').map((f) => f.path)).toEqual(['root.md', 'src/new.ts']);
  });

  it('triggers lazy subdirectory loading for quoted spaced @dir/ queries in useComposerAutocompleteController', async () => {
    const h = createHarness();
    const listWorkspaceTree = vi.fn<OsmatProductStore['listWorkspaceTree']>(async (subPath) => {
      if (!subPath) return [mkFile('My Docs', true)];
      if (subPath === 'My Docs') return [mkFile('My Docs/spec v1.md')];
      return [];
    });

    const store = {
      connectionMode: 'server-hub' as const,
      skills: [],
      checkpoints: [],
      listWorkspaceTree,
      setComposerText: vi.fn(),
      openWelcome: vi.fn(),
      openContextSidebar: vi.fn(),
      pushToast: vi.fn(),
      sendPrompt: vi.fn(async () => true),
    };

    const draft = 'Check @"My Docs/';
    const controller = renderWithHarness(h, () => useComposerAutocompleteController({
      composerText: draft,
      composerTextRef: { current: draft },
      textareaRef: { current: null },
      draftScopeKey: 'scope-spaced',
      currentWsPath: '/ws',
      disabled: false,
      isCurrentSessionRunning: false,
      isEn: true,
      writeDraft: vi.fn(),
      store,
    }));
    await Promise.resolve();
    expect(listWorkspaceTree).toHaveBeenCalledWith('', { recursive: true, workspacePath: '/ws', throwOnError: true });
    expect(listWorkspaceTree).toHaveBeenCalledWith('My Docs', { recursive: false, workspacePath: '/ws', throwOnError: true });

    const atDraft = 'Check @"My Docs/Meeting @Notes/';
    controller.syncCursorFromTextarea({ selectionStart: atDraft.length, value: atDraft } as HTMLTextAreaElement);
    renderWithHarness(h, () => useComposerAutocompleteController({
      composerText: atDraft,
      composerTextRef: { current: atDraft },
      textareaRef: { current: null },
      draftScopeKey: 'scope-spaced',
      currentWsPath: '/ws',
      disabled: false,
      isCurrentSessionRunning: false,
      isEn: true,
      writeDraft: vi.fn(),
      store,
    }));
    await Promise.resolve();
    expect(listWorkspaceTree).toHaveBeenCalledWith('My Docs/Meeting @Notes', { recursive: false, workspacePath: '/ws', throwOnError: true });
  });
});
