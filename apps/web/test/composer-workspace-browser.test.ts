import { type ReactElement, type ReactNode } from 'react';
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

import { ComposerWorkspaceBrowser } from '../src/components/ComposerWorkspaceBrowser';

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

describe('ComposerWorkspaceBrowser', () => {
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
