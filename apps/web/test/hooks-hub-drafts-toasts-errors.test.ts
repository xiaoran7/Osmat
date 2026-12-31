/**
 * Behavioral tests for Lifecycle Hooks Hub draft preservation, localized mutation toasts,
 * structured load-error retry banner, stale-scope guarding, and non-server mode notice.
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HooksSummary } from '@osmat/protocol';
import { EMPTY_HOOKS_SUMMARY } from '../src/state/productHooksApi';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function shouldSkipExpand(fn: (...args: never[]) => unknown): boolean {
  return fn.name === 'HelpTip' || fn.name === 'ModernSwitch' || fn.name === 'DetailTitle';
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object') {
    const el = node as AnyEl;
    if (typeof el.type === 'function') {
      if (shouldSkipExpand(el.type as (...args: never[]) => unknown)) return '';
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
    if (shouldSkipExpand(el.type as (...args: never[]) => unknown)) return out;
    const rendered = (el.type as (props: Record<string, unknown>) => ReactNode)(el.props);
    collectElements(rendered, out);
    return out;
  }
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function findButton(tree: ReactNode, label: string): AnyEl | undefined {
  return collectElements(tree).find(
    (el) => el.type === 'button' && (el.props['aria-label'] === label || extractText(el.props.children as ReactNode).trim() === label),
  );
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

function createHookRuntime() {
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
  let idIdx = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

  return {
    mockReact: async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useContext: (context: { _currentValue?: unknown }) => context._currentValue,
        useId: () => `:hooks-hub-test-${idIdx++}:`,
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
    },
    render<T>(fn: () => T): T {
      refIdx = 0;
      stateIdx = 0;
      memoIdx = 0;
      cbIdx = 0;
      effectIdx = 0;
      idIdx = 0;
      pendingEffects = [];
      const out = fn();
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const run of toRun) run();
      return out;
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function makeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/workspace/demo',
    gatewayBaseUrl: 'http://127.0.0.1:3430',
    hooksSummary: EMPTY_HOOKS_SUMMARY,
    refreshHooks: vi.fn(async () => ({ ok: true })),
    createHook: vi.fn(async () => ({ ok: true })),
    patchHook: vi.fn(async () => ({ ok: true })),
    deleteHook: vi.fn(async () => ({ ok: true })),
    trustHook: vi.fn(async () => ({ ok: true })),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  vi.resetModules();
  vi.doUnmock('react');
  vi.doUnmock('../src/state/productApiClient');
  delete (globalThis as { document?: unknown }).document;
});

describe('HooksHubTab draft preservation on event switch', () => {
  it('updates untouched defaults on event change and preserves custom filename and script', async () => {
    const rt = createHookRuntime();
    vi.doMock('react', rt.mockReact);
    const { HooksHubTab } = await import('../src/components/HooksHubTab');

    const store = makeStore();
    let tree = rt.render(() => HooksHubTab({ store, isEn: true }));
    await flushMicrotasks();
    tree = rt.render(() => HooksHubTab({ store, isEn: true }));

    const newBtn = findButton(tree, 'New Hook');
    expect(newBtn).toBeDefined();
    (newBtn!.props.onClick as () => void)();
    tree = rt.render(() => HooksHubTab({ store, isEn: true }));

    const getFormControls = (t: ReactNode) => {
      const els = collectElements(t);
      const eventSelect = els.find((el) => el.type === 'select' && typeof el.props.id === 'string' && el.props.id.endsWith('-event'))!;
      const nameInput = els.find((el) => el.type === 'input' && typeof el.props.id === 'string' && el.props.id.endsWith('-name'))!;
      const bodyTextarea = els.find((el) => el.type === 'textarea' && typeof el.props.id === 'string' && el.props.id.endsWith('-body'))!;
      return { eventSelect, nameInput, bodyTextarea };
    };

    // 1. Untouched defaults update when switching PreToolUse -> PostToolUse.
    let controls = getFormControls(tree);
    expect(controls.nameInput.props.value).toBe('PreToolUse.mjs');
    expect(String(controls.bodyTextarea.props.value)).toContain('block a tool call');

    (controls.eventSelect.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'PostToolUse' } });
    tree = rt.render(() => HooksHubTab({ store, isEn: true }));
    controls = getFormControls(tree);
    expect(controls.nameInput.props.value).toBe('PostToolUse.mjs');
    expect(String(controls.bodyTextarea.props.value)).toContain('contextModification');

    // 2. User customizes both filename and script; switching to TaskStart preserves both.
    const customScript = '#!/usr/bin/env node\nconsole.log(JSON.stringify({ ok: true }));\n';
    (controls.nameInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'audit-guard.mjs' } });
    (controls.bodyTextarea.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: customScript } });
    tree = rt.render(() => HooksHubTab({ store, isEn: true }));
    controls = getFormControls(tree);

    (controls.eventSelect.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'TaskStart' } });
    tree = rt.render(() => HooksHubTab({ store, isEn: true }));
    controls = getFormControls(tree);
    expect(controls.nameInput.props.value).toBe('audit-guard.mjs');
    expect(controls.bodyTextarea.props.value).toBe(customScript);

    // 3. Clearing script and switching event repopulates template while keeping custom filename.
    (controls.bodyTextarea.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '   ' } });
    tree = rt.render(() => HooksHubTab({ store, isEn: true }));
    controls = getFormControls(tree);
    (controls.eventSelect.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'PreToolUse' } });
    tree = rt.render(() => HooksHubTab({ store, isEn: true }));
    controls = getFormControls(tree);
    expect(controls.nameInput.props.value).toBe('audit-guard.mjs');
    expect(String(controls.bodyTextarea.props.value)).toContain('block a tool call');
  });
});

describe('HooksHubTab load errors, retry recovery, stale scope, and non-server notice', () => {
  it('shows InlineErrorBanner on load failure and recovers on Retry click', async () => {
    const rt = createHookRuntime();
    vi.doMock('react', rt.mockReact);
    const { HooksHubTab } = await import('../src/components/HooksHubTab');

    let attempt = 0;
    const refreshHooks = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, error: 'Gateway unavailable (502)' };
      return { ok: true };
    });
    const store = makeStore({ refreshHooks });

    rt.render(() => HooksHubTab({ store, isEn: true }));
    await flushMicrotasks();
    let tree = rt.render(() => HooksHubTab({ store, isEn: true }));

    const alerts = collectElements(tree)
      .filter((el) => el.props.role === 'alert')
      .map((el) => extractText(el.props.children as ReactNode));
    expect(alerts.some((text) => text.includes('Gateway unavailable (502)'))).toBe(true);
    expect(extractText(tree)).not.toContain('No lifecycle hooks configured');

    const retryBtn = findButton(tree, 'Retry');
    expect(retryBtn).toBeDefined();
    (retryBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = rt.render(() => HooksHubTab({ store, isEn: true }));

    expect(refreshHooks).toHaveBeenCalledTimes(2);
    expect(collectElements(tree).filter((el) => el.props.role === 'alert')).toHaveLength(0);
    expect(extractText(tree)).toContain('No lifecycle hooks configured');
  });

  it('ignores stale load failures from an earlier workspace scope', async () => {
    const rt = createHookRuntime();
    vi.doMock('react', rt.mockReact);
    const { HooksHubTab } = await import('../src/components/HooksHubTab');

    const first = createDeferred<{ ok: boolean; error?: string }>();
    const second = createDeferred<{ ok: boolean; error?: string }>();
    let call = 0;
    const refreshHooks = vi.fn(() => {
      call += 1;
      return call === 1 ? first.promise : second.promise;
    });

    const storeA = makeStore({ selectedWorkspacePath: '/workspace/a', refreshHooks });
    rt.render(() => HooksHubTab({ store: storeA, isEn: true }));

    const storeB = makeStore({ selectedWorkspacePath: '/workspace/b', refreshHooks });
    rt.render(() => HooksHubTab({ store: storeB, isEn: true }));

    second.resolve({ ok: true });
    await flushMicrotasks();
    first.resolve({ ok: false, error: 'Stale error from workspace A' });
    await flushMicrotasks();

    const tree = rt.render(() => HooksHubTab({ store: storeB, isEn: true }));
    expect(collectElements(tree).filter((el) => el.props.role === 'alert')).toHaveLength(0);
    expect(extractText(tree)).toContain('No lifecycle hooks configured');
  });

  it('renders a localized server requirement notice outside server-hub mode', async () => {
    const rt = createHookRuntime();
    vi.doMock('react', rt.mockReact);
    const { HooksHubTab } = await import('../src/components/HooksHubTab');

    const store = makeStore({ connectionMode: 'direct-api' });
    const treeEn = rt.render(() => HooksHubTab({ store, isEn: true }));
    const textEn = extractText(treeEn);
    expect(textEn).toContain('Connect to Osmat server to manage lifecycle hooks');
    expect(textEn).not.toContain('No lifecycle hooks configured');

    const treeZh = rt.render(() => HooksHubTab({ store, isEn: false }));
    const textZh = extractText(treeZh);
    expect(textZh).toContain('连接本机 Osmat 服务以管理生命周期钩子');
    expect(textZh).not.toContain('尚未配置生命周期钩子');
  });
});

describe('useProductHooksState localized toasts and structured refreshHooks errors', () => {
  it('emits English and Chinese mutation toasts and returns structured refreshHooks errors', async () => {
    const rt = createHookRuntime();
    vi.doMock('react', rt.mockReact);

    const summary: HooksSummary = {
      hooks: [],
      enabledCount: 0,
      totalCount: 0,
      untrustedCount: 0,
    };
    const fetchProductJson = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/v1/hooks/trust')) {
        return { ok: true, status: 200, data: { ok: true, ...summary } };
      }
      if (init?.method === 'POST') {
        return { ok: true, status: 200, data: { ok: true, hook: { name: 'PreToolUse.mjs' }, ...summary } };
      }
      if (init?.method === 'DELETE') {
        return { ok: true, status: 200, data: { ok: true, ...summary } };
      }
      return { ok: false, status: 503, data: { error: 'Hooks service offline' }, error: 'HTTP 503' };
    });

    vi.doMock('../src/state/productApiClient', () => ({
      fetchProductJson,
      getActiveConnectionInfo: () => ({ mode: 'server-hub' as const }),
      getStoredGatewayBaseUrl: () => 'http://127.0.0.1:3430',
      resolveHubApiUrl: (path: string) => `http://127.0.0.1:3430${path}`,
    }));

    const { ensureStoreToastMessages } = await import('../src/i18n/storeToastMessages');
    await ensureStoreToastMessages('en');
    await ensureStoreToastMessages('zh');

    const { useProductHooksState } = await import('../src/state/productHooksApi');

    const toasts: string[] = [];
    const hookState = rt.render(() =>
      useProductHooksState({
        connectionMode: 'server-hub',
        selectedWorkspacePath: '/workspace/demo',
        bootstrapSeq: 1,
        pushToast: (msg) => toasts.push(msg),
      }),
    );
    await flushMicrotasks();

    // Structured error from refreshHooks when GET /v1/hooks fails.
    const refreshRes = await hookState.refreshHooks();
    expect(refreshRes).toEqual({ ok: false, error: 'Hooks service offline' });

    // English locale toasts.
    (globalThis as { document?: unknown }).document = { documentElement: { lang: 'en-US' } };
    await hookState.createHook({ scope: 'workspace', eventName: 'PreToolUse', name: 'PreToolUse.mjs', content: 'echo ok' });
    await hookState.trustHook({ id: 'h1', approved: true });
    await hookState.trustHook({ id: 'h1', approved: false });
    await hookState.deleteHook('h1');

    expect(toasts).toEqual([
      'Created hook PreToolUse.mjs',
      'Workspace hook script trusted',
      'Workspace hook trust revoked',
      'Hook deleted',
    ]);

    // Chinese locale toasts.
    toasts.length = 0;
    (globalThis as { document?: unknown }).document = { documentElement: { lang: 'zh-CN' } };
    await hookState.createHook({ scope: 'workspace', eventName: 'PreToolUse', name: 'PreToolUse.mjs', content: 'echo ok' });
    await hookState.trustHook({ id: 'h1', approved: true });
    await hookState.trustHook({ id: 'h1', approved: false });
    await hookState.deleteHook('h1');

    expect(toasts).toEqual([
      '已创建钩子 PreToolUse.mjs',
      '已信任该工作区钩子脚本',
      '已撤销该工作区钩子信任',
      '已删除钩子',
    ]);
  });
});
