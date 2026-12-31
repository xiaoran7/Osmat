/**
 * Behavioral regression tests for:
 * 1. AgentHub logout HTTP/network error handling in SettingsConnectionPanel.
 * 2. Auto Discover busy guard & busyRef serialization in SettingsConnectionPanel.
 * 3. Optional `id` forwarding on CdsSelect and Default Model label binding in SettingsModelConfigSubView.
 * Author: Tanner
 */
import { createElement, type Context, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OsmatProductStore } from '../src/types/product';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects?: Array<{ deps?: unknown[]; cleanup?: void | (() => void) }>;
  pendingEffects?: Array<() => void>;
};

function flushEffects(h: HookHarness): void {
  const queue = h.pendingEffects?.splice(0) ?? [];
  for (const run of queue) run();
}

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessRef.current;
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
      const h = harnessRef.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = harnessRef.current;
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
      const h = harnessRef.current;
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
      const h = harnessRef.current;
      if (!h) return actual.useEffect(create, deps);
      if (!h.effects) return;
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        (h.pendingEffects ??= []).push(() => {
          if (typeof prev?.cleanup === 'function') prev.cleanup();
          h.effects![idx] = { deps, cleanup: create() };
        });
      }
    },
    useId() {
      if (!harnessRef.current) return actual.useId();
      return ':conn-test:';
    },
    useContext<T>(ctx: Context<T>) {
      if (!harnessRef.current) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { CdsSelect } from '../src/components/CdsSelect';
import { SettingsConnectionPanel } from '../src/components/SettingsConnectionPanel';
import { SettingsModelConfigSubView } from '../src/components/SettingsModelConfigSubView';

function collectElements(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function getText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(getText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return getText((node as ReactElement<{ children?: ReactNode }>).props.children);
  }
  return '';
}

function createMockStore(overrides: Partial<OsmatProductStore> = {}): {
  store: OsmatProductStore;
  toasts: string[];
  refreshBootstrap: ReturnType<typeof vi.fn>;
  saveGatewayBaseUrl: ReturnType<typeof vi.fn>;
} {
  const toasts: string[] = [];
  const refreshBootstrap = vi.fn().mockResolvedValue(undefined);
  const saveGatewayBaseUrl = vi.fn().mockResolvedValue(undefined);
  const baseStore = {
    connectionMode: 'server-hub',
    gatewayBaseUrl: 'http://127.0.0.1:4391',
    magpieConnected: false,
    models: [],
    toasts: [],
    hostCapabilities: { platform: 'linux' },
    settings: {
      upstreamBaseUrl: 'https://api.example.com/v1',
      upstreamApiKey: '',
      defaultModelId: 'gpt-4.1',
      hasUpstreamApiKey: false,
      agentHubBaseUrl: 'https://hub.example.com',
      hasAgentHubAuth: true,
      agentHubTokenMasked: '••••',
      modelProfiles: [],
      activeModelProfileId: '',
    },
    pushToast: (msg: string) => {
      toasts.push(msg);
    },
    dismissToast: vi.fn(),
    refreshBootstrap,
    saveGatewayBaseUrl,
    updateSettings: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as OsmatProductStore;
  return { store: baseStore, toasts, refreshBootstrap, saveGatewayBaseUrl };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  for (const eff of harnessRef.current?.effects ?? []) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  harnessRef.current = null;
  vi.restoreAllMocks();
});

describe('SettingsConnectionPanel AgentHub logout error handling', () => {
  it('shows a localized failure toast and skips refreshBootstrap on non-OK HTTP response', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: false }), { status: 503 }),
    );
    const { store, toasts, refreshBootstrap } = createMockStore();
    const h: HookHarness = { cursor: 0, states: [], refs: [], memos: [] };
    harnessRef.current = h;

    const renderPanel = () => {
      h.cursor = 0;
      return SettingsConnectionPanel({ store, settingsOpen: true, initialSubView: 'agenthub' });
    };

    const tree = renderPanel();
    const buttons = collectElements(tree).filter((el) => el.type === 'button');
    const logoutBtn = buttons.find((el) => /退出登录|Sign Out/.test(getText(el)));
    expect(logoutBtn).toBeDefined();

    await (logoutBtn!.props.onClick as () => Promise<void>)();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(refreshBootstrap).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain('HTTP 503');
    expect(toasts[0]).not.toMatch(/已退出|Signed out/i);

    const afterTree = renderPanel();
    const afterLogoutBtn = collectElements(afterTree).find(
      (el) => el.type === 'button' && /退出登录|Sign Out/.test(getText(el)),
    );
    expect(afterLogoutBtn?.props.disabled).toBe(false);
  });

  it('catches network errors without exposing raw "Failed to fetch" and recovers busy state', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const { store, toasts, refreshBootstrap } = createMockStore();
    const h: HookHarness = { cursor: 0, states: [], refs: [], memos: [] };
    harnessRef.current = h;

    const renderPanel = () => {
      h.cursor = 0;
      return SettingsConnectionPanel({ store, settingsOpen: true, initialSubView: 'agenthub' });
    };

    const tree = renderPanel();
    const logoutBtn = collectElements(tree).find(
      (el) => el.type === 'button' && /退出登录|Sign Out/.test(getText(el)),
    );
    expect(logoutBtn).toBeDefined();

    await (logoutBtn!.props.onClick as () => Promise<void>)();

    expect(refreshBootstrap).not.toHaveBeenCalled();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).not.toContain('Failed to fetch');
    expect(toasts[0]).not.toMatch(/已退出|Signed out/i);

    const afterTree = renderPanel();
    const afterLogoutBtn = collectElements(afterTree).find(
      (el) => el.type === 'button' && /退出登录|Sign Out/.test(getText(el)),
    );
    expect(afterLogoutBtn?.props.disabled).toBe(false);
  });

  it('toasts sign-out success and calls refreshBootstrap when HTTP response is OK', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, authenticated: false }), { status: 200 }),
    );
    const { store, toasts, refreshBootstrap } = createMockStore();
    const h: HookHarness = { cursor: 0, states: [], refs: [], memos: [] };
    harnessRef.current = h;

    const renderPanel = () => {
      h.cursor = 0;
      return SettingsConnectionPanel({ store, settingsOpen: true, initialSubView: 'agenthub' });
    };

    const tree = renderPanel();
    const logoutBtn = collectElements(tree).find(
      (el) => el.type === 'button' && /退出登录|Sign Out/.test(getText(el)),
    );
    expect(logoutBtn).toBeDefined();

    await (logoutBtn!.props.onClick as () => Promise<void>)();

    expect(refreshBootstrap).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatch(/已退出|Signed out/i);
  });
});

describe('SettingsConnectionPanel Auto Discover busy guard', () => {
  it('disables Auto Discover while busy and serializes concurrent clicks and Save Gateway submits', async () => {
    const deferred = createDeferred<void>();
    const { store, saveGatewayBaseUrl } = createMockStore();
    saveGatewayBaseUrl.mockReturnValue(deferred.promise);
    const h: HookHarness = { cursor: 0, states: [], refs: [], memos: [] };
    harnessRef.current = h;

    const renderPanel = () => {
      h.cursor = 0;
      return SettingsConnectionPanel({ store, settingsOpen: true, initialSubView: 'gateway' });
    };

    const initialTree = renderPanel();
    const autoBtn = collectElements(initialTree).find(
      (el) => el.type === 'button' && /恢复自动连接|Auto Discover/.test(getText(el)),
    );
    expect(autoBtn).toBeDefined();
    expect(autoBtn!.props.disabled).toBe(false);

    const firstClick = (autoBtn!.props.onClick as () => Promise<void>)();

    const busyTree = renderPanel();
    const busyAutoBtn = collectElements(busyTree).find(
      (el) => el.type === 'button' && /恢复自动连接|Auto Discover/.test(getText(el)),
    );
    const busyForm = collectElements(busyTree).find((el) => el.type === 'form');
    expect(busyAutoBtn?.props.disabled).toBe(true);

    // Concurrent second Auto Discover click and Save Gateway submit must be ignored by busyRef.
    await (busyAutoBtn!.props.onClick as () => Promise<void>)();
    await (busyForm!.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(saveGatewayBaseUrl).toHaveBeenCalledTimes(1);
    expect(saveGatewayBaseUrl).toHaveBeenCalledWith('');

    deferred.resolve();
    await firstClick;

    const doneTree = renderPanel();
    const doneAutoBtn = collectElements(doneTree).find(
      (el) => el.type === 'button' && /恢复自动连接|Auto Discover/.test(getText(el)),
    );
    const doneSubmitBtn = collectElements(doneTree).find(
      (el) => el.type === 'button' && el.props.type === 'submit',
    );
    // Draft cleared after saveGatewayBaseUrl('') resolved, so Auto Discover hides and submit recovers.
    expect(doneAutoBtn).toBeUndefined();
    expect(doneSubmitBtn?.props.disabled).toBe(false);
  });

  it('releases busy state and keeps gateway draft when saveGatewayBaseUrl rejects', async () => {
    const { store, toasts, saveGatewayBaseUrl } = createMockStore();
    saveGatewayBaseUrl.mockRejectedValueOnce(new Error('gateway unreachable'));
    const h: HookHarness = { cursor: 0, states: [], refs: [], memos: [] };
    harnessRef.current = h;

    const renderPanel = () => {
      h.cursor = 0;
      return SettingsConnectionPanel({ store, settingsOpen: true, initialSubView: 'gateway' });
    };

    const initialTree = renderPanel();
    const autoBtn = collectElements(initialTree).find(
      (el) => el.type === 'button' && /恢复自动连接|Auto Discover/.test(getText(el)),
    );
    expect(autoBtn).toBeDefined();

    (autoBtn!.props.onClick as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatch(/恢复自动连接失败|Failed to reset/i);

    const recoveredTree = renderPanel();
    const recoveredAutoBtn = collectElements(recoveredTree).find(
      (el) => el.type === 'button' && /恢复自动连接|Auto Discover/.test(getText(el)),
    );
    expect(recoveredAutoBtn).toBeDefined();
    expect(recoveredAutoBtn?.props.disabled).toBe(false);
  });

  it('preserves a newly edited gateway URL when Auto Discover resolves after a delay', async () => {
    const deferred = createDeferred<void>();
    const { store, saveGatewayBaseUrl } = createMockStore();
    saveGatewayBaseUrl.mockReturnValueOnce(deferred.promise).mockResolvedValueOnce(undefined);
    const h: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
    harnessRef.current = h;

    const renderPanel = () => {
      h.cursor = 0;
      const tree = SettingsConnectionPanel({ store, settingsOpen: true, initialSubView: 'gateway' });
      flushEffects(h);
      return tree;
    };

    const initialTree = renderPanel();
    const autoBtn = collectElements(initialTree).find(
      (el) => el.type === 'button' && /恢复自动连接|Auto Discover/.test(getText(el)),
    );
    expect(autoBtn).toBeDefined();

    const resetPromise = (autoBtn!.props.onClick as () => Promise<void>)();

    // While saveGatewayBaseUrl('') is still pending, user types a new URL into the input.
    const busyTree = renderPanel();
    const urlInput = collectElements(busyTree).find((el) => el.type === 'input' && el.props.type === 'url');
    expect(urlInput).toBeDefined();
    (urlInput!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'https://hub-next.example.com' },
    });
    renderPanel();

    // Delayed reset succeeds and store clears gatewayBaseUrl.
    store.gatewayBaseUrl = '';
    deferred.resolve();
    await resetPromise;

    // Render twice so any useEffect syncing store.gatewayBaseUrl when !gatewayDirty would run.
    renderPanel();
    const doneTree = renderPanel();
    const doneInput = collectElements(doneTree).find((el) => el.type === 'input' && el.props.type === 'url');
    const doneAutoBtn = collectElements(doneTree).find(
      (el) => el.type === 'button' && /恢复自动连接|Auto Discover/.test(getText(el)),
    );
    const doneSubmitBtn = collectElements(doneTree).find(
      (el) => el.type === 'button' && el.props.type === 'submit',
    );
    const doneForm = collectElements(doneTree).find((el) => el.type === 'form');

    expect(doneInput?.props.value).toBe('https://hub-next.example.com');
    expect(doneAutoBtn).toBeDefined();
    expect(doneAutoBtn?.props.disabled).toBe(false);
    expect(doneSubmitBtn?.props.disabled).toBe(false);

    // User can immediately submit the preserved new URL.
    await (doneForm!.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
      preventDefault: () => {},
    });
    expect(saveGatewayBaseUrl).toHaveBeenCalledTimes(2);
    expect(saveGatewayBaseUrl).toHaveBeenNthCalledWith(1, '');
    expect(saveGatewayBaseUrl).toHaveBeenNthCalledWith(2, 'https://hub-next.example.com');
  });
});

describe('CdsSelect id forwarding and SettingsModelConfigSubView label association', () => {
  it('forwards optional id to the combobox trigger button and omits it when not provided', () => {
    const withIdHtml = renderToStaticMarkup(
      createElement(CdsSelect, {
        id: 'sample-select-id',
        label: 'Default Model',
        value: 'gpt-4.1',
        options: [{ value: 'gpt-4.1', label: 'GPT-4.1' }],
        onChange: () => {},
      }),
    );
    expect(withIdHtml).toMatch(/<button[^>]*id="sample-select-id"[^>]*role="combobox"/);

    const withoutIdHtml = renderToStaticMarkup(
      createElement(CdsSelect, {
        label: 'Default Model',
        value: 'gpt-4.1',
        options: [{ value: 'gpt-4.1', label: 'GPT-4.1' }],
        onChange: () => {},
      }),
    );
    expect(withoutIdHtml).toContain('role="combobox"');
    expect(withoutIdHtml).not.toMatch(/<button[^>]*\sid="/);
  });

  it.each([
    ['gpt-4.1', 'GPT-4.1'],
    ['private-alias', 'private-alias'],
  ])('shows the saved default model %s on its labelled select', (defaultModelId, label) => {
    const { store } = createMockStore({
      models: [
        {
          id: 'gpt-4.1',
          displayName: 'GPT-4.1',
          provider: 'openai',
          tier: 'flagship',
        },
      ],
      settings: {
        upstreamBaseUrl: 'https://api.example.com/v1',
        upstreamApiKey: '',
        defaultModelId,
        hasUpstreamApiKey: false,
        agentHubBaseUrl: 'https://hub.example.com',
        hasAgentHubAuth: true,
        agentHubTokenMasked: '••••',
        activeModelProfileId: 'prof-1',
        modelProfiles: [
          {
            id: 'prof-1',
            name: 'OpenAI',
            presetId: 'openai',
            baseUrl: 'https://api.example.com/v1',
            defaultModelId,
            hasApiKey: false,
          },
        ],
      } as unknown as OsmatProductStore['settings'],
    });

    const html = renderToStaticMarkup(
      createElement(SettingsModelConfigSubView, {
        store,
        settingsOpen: true,
        isEn: true,
        baseId: 'modelcfg',
        busy: false,
        busyRef: { current: false },
        setBusy: () => {},
        pushUniqueToast: () => {},
        onBack: () => {},
      }),
    );

    expect(html).toContain('title="Default Model：' + label + '"');
    expect(html).toContain('for="modelcfg-def-model"');
    expect(html).toMatch(/<button[^>]*id="modelcfg-def-model"[^>]*role="combobox"/);
  });
});
