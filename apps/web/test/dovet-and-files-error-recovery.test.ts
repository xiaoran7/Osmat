/**
 * Focused unit tests for inline error recovery in `useDovetPluginStore`,
 * `DovetStage`, and `ContextWorkspaceFilesPanel` (`dovet-and-files-error-recovery.test.ts`).
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;
let mockLocale: 'en' | 'zh' = 'en';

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

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    activeHarness = null;
  }
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects = [];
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
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: mockLocale, t: { backToList: 'Back' }, setLocale: () => {} }),
}));

vi.mock('../src/utils/useChatViewportStage', () => ({
  useOsmatChatViewportStage: () => ({}),
}));

const dovetClientMocks = vi.hoisted(() => ({
  fetchDovetPluginConfig: vi.fn(),
  fetchDovetChannels: vi.fn(),
  fetchDovetMessages: vi.fn(),
  subscribeDovetLiveStream: vi.fn(),
  fetchSessionFiles: vi.fn(),
}));

vi.mock('../src/lib/dovetPluginClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/dovetPluginClient')>();
  return {
    ...actual,
    fetchDovetPluginConfig: dovetClientMocks.fetchDovetPluginConfig,
    fetchDovetChannels: dovetClientMocks.fetchDovetChannels,
    fetchDovetMessages: dovetClientMocks.fetchDovetMessages,
    subscribeDovetLiveStream: dovetClientMocks.subscribeDovetLiveStream,
  };
});

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    fetchSessionFiles: dovetClientMocks.fetchSessionFiles,
  };
});

import type { DovetLiveStreamEvent, DovetMessageItem } from '@osmat/protocol';
import { ContextWorkspaceFilesPanel } from '../src/components/ContextWorkspaceFilesPanel';
import { DovetStage, type DovetStageProps } from '../src/components/DovetStage';
import { DEFAULT_DOVET_PUBLIC_CONFIG } from '../src/lib/dovetPluginClient';
import { useDovetPluginStore, type DovetPluginStore } from '../src/state/useDovetPluginStore';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (typeof node === 'object' && 'type' in node && 'props' in node) {
    const el = node as AnyEl;
    if (predicate(el)) out.push(el);
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function collectText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object' && 'props' in node) {
    return collectText((node as AnyEl).props.children as ReactNode);
  }
  return '';
}

function makeDovetStore(overrides: Partial<DovetPluginStore> = {}): DovetPluginStore {
  return {
    config: { ...DEFAULT_DOVET_PUBLIC_CONFIG, enabled: true },
    configLoaded: true,
    channels: [
      { room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: 'Relay', accent: 'osmanthus', pinned: true, builtin: true },
    ],
    activeRoom: 'osmat',
    serviceRevision: 1,
    roomScopeKey: 'dovet:test:osmat',
    roomPages: new Map(),
    unreadByRoom: new Map(),
    totalUnread: 0,
    osmatUnread: 0,
    streamState: 'live',
    loadingRoom: false,
    loadingOlderRooms: new Set(),
    sending: false,
    sendingText: false,
    uploadingFiles: false,
    savingConfig: false,
    selectRoom: vi.fn(),
    reloadConfig: vi.fn(async () => {}),
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, reachable: true, authValid: true })),
    refreshRoom: vi.fn(async () => {}),
    refreshChannels: vi.fn(async () => {}),
    reconnectStream: vi.fn(),
    loadOlderMessages: vi.fn(async () => {}),
    sendText: vi.fn(async () => true),
    deliverFile: vi.fn(async () => true),
    uploadFiles: vi.fn(async () => ({ ok: true, deliveredCount: 0, failedCount: 0, totalCount: 0, succeeded: [], failed: [] })),
    pullMessageToWorkspace: vi.fn(async () => null),
    createChannel: vi.fn(async () => true),
    deleteChannel: vi.fn(async () => true),
    revokeMessage: vi.fn(async () => true),
    markRoomRead: vi.fn(),
    ...overrides,
  };
}

function makeProductStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    selectedWorkspacePath: '/tmp/osmat-demo-workspace',
    rightSidebarOpen: true,
    rightSidebarTab: 'files',
    settingsOpen: false,
    listWorkspaceTree: vi.fn(async () => []),
    readWorkspaceFile: vi.fn(async () => ({ ok: true, path: 'README.md', content: '# Demo', truncated: false })),
    addQuote: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

afterEach(() => {
  mockLocale = 'en';
  vi.clearAllMocks();
});

describe('DovetStage & useDovetPluginStore inline error recovery', () => {
  it('reconnectStream re-subscribes SSE, refreshes channels and active room, and recovers streamState', async () => {
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    const handlers: Array<(ev: DovetLiveStreamEvent) => void> = [];

    dovetClientMocks.fetchDovetPluginConfig.mockResolvedValue({
      ...DEFAULT_DOVET_PUBLIC_CONFIG,
      enabled: true,
      defaultRoom: 'osmat',
    });
    dovetClientMocks.fetchDovetChannels.mockResolvedValue({ ok: true, data: { channels: [] } });
    dovetClientMocks.fetchDovetMessages.mockResolvedValue({ ok: true, data: { items: [], hasMore: false } });
    dovetClientMocks.subscribeDovetLiveStream.mockImplementation((opts: { onEvent: (ev: DovetLiveStreamEvent) => void }) => {
      handlers.push(opts.onEvent);
      const unsub = vi.fn();
      unsubs.push(unsub);
      return unsub;
    });

    const h = createHookHarness();
    const renderStore = () => renderWithHarness(h, () => useDovetPluginStore({
      connectionMode: 'server-hub',
      isDovetStageActive: true,
      onToast: vi.fn(),
    }));

    let store = renderStore();
    flushEffects(h);
    await flushMicrotasks();

    store = renderStore();
    flushEffects(h);
    await flushMicrotasks();

    expect(dovetClientMocks.subscribeDovetLiveStream).toHaveBeenCalledTimes(1);
    dovetClientMocks.fetchDovetChannels.mockClear();
    dovetClientMocks.fetchDovetMessages.mockClear();

    // Simulate stream entering error state
    handlers[0]({ type: 'status', state: 'error' } as DovetLiveStreamEvent);
    store = renderStore();
    expect(store.streamState).toBe('error');

    // Trigger reconnectStream
    store.reconnectStream?.();
    store = renderStore();
    flushEffects(h);
    store = renderStore();

    expect(unsubs[0]).toHaveBeenCalledTimes(1);
    expect(dovetClientMocks.subscribeDovetLiveStream).toHaveBeenCalledTimes(2);
    expect(dovetClientMocks.fetchDovetChannels).toHaveBeenCalledTimes(1);
    expect(dovetClientMocks.fetchDovetMessages).toHaveBeenCalled();
    expect(store.streamState).toBe('reconnecting');

    // New stream connects
    handlers[1]({ type: 'connected', mode: 'ws' } as DovetLiveStreamEvent);
    store = renderStore();
    expect(store.streamState).toBe('live');

    unmountHarness(h);
  });

  it('reconnectStream is a no-op when Dovet plugin is disabled', async () => {
    dovetClientMocks.fetchDovetPluginConfig.mockResolvedValue({
      ...DEFAULT_DOVET_PUBLIC_CONFIG,
      enabled: false,
    });
    const h = createHookHarness();
    const renderStore = () => renderWithHarness(h, () => useDovetPluginStore({
      connectionMode: 'server-hub',
      isDovetStageActive: true,
      onToast: vi.fn(),
    }));

    let store = renderStore();
    flushEffects(h);
    await flushMicrotasks();
    store = renderStore();
    flushEffects(h);

    store.reconnectStream?.();
    store = renderStore();
    flushEffects(h);
    expect(dovetClientMocks.subscribeDovetLiveStream).not.toHaveBeenCalled();
    expect(store.streamState).toBe('idle');
    unmountHarness(h);
  });

  it('DovetStage renders localized role="alert" error card (EN & ZH) instead of ready empty state when streamState === error and no messages exist', () => {
    const DovetStageInner = (DovetStage as unknown as { type: (p: DovetStageProps) => ReactElement }).type;

    for (const locale of ['en', 'zh'] as const) {
      mockLocale = locale;
      const reconnectStream = vi.fn();
      const onOpenSettings = vi.fn();
      const h = createHookHarness();
      const tree = renderWithHarness(h, () => DovetStageInner({
        store: makeProductStore(),
        dovetPlugin: makeDovetStore({ streamState: 'error', roomPages: new Map(), reconnectStream }),
        isMobile: false,
        onOpenSettings,
        onBringToChat: vi.fn(),
      }));

      const fullText = collectText(tree);
      expect(fullText).not.toContain('Ready for Cross-Device Transfer');
      expect(fullText).not.toContain('随时开始跨端互传');

      const alerts = collectElements(tree, (el) => el.props.role === 'alert');
      expect(alerts).toHaveLength(1);
      expect(String(alerts[0].props.className)).toContain('dovet-empty');

      const buttons = collectElements(alerts[0], (el) => el.type === 'button');
      expect(buttons).toHaveLength(2);
      const reconnectBtn = buttons[0];
      const settingsBtn = buttons[1];
      expect(collectText(reconnectBtn)).toContain(locale === 'en' ? 'Reconnect' : '重新连接');
      expect(collectText(settingsBtn)).toContain(locale === 'en' ? 'Dovet Settings' : 'Dovet 设置');

      (reconnectBtn.props.onClick as () => void)();
      (settingsBtn.props.onClick as () => void)();
      expect(reconnectStream).toHaveBeenCalledTimes(1);
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
    }
  });

  it('DovetStage keeps loaded messages visible and renders a compact role="alert" recovery bar at top of .dovet-stream-body when streamState === error', () => {
    mockLocale = 'en';
    const DovetStageInner = (DovetStage as unknown as { type: (p: DovetStageProps) => ReactElement }).type;
    const reconnectStream = vi.fn();
    const onOpenSettings = vi.fn();
    const existingMsg: DovetMessageItem = {
      id: 42,
      room: 'osmat',
      type: 'text',
      text: 'Existing cached message',
      sender: 'phone',
      time: 1700000000,
    };

    const h = createHookHarness();
    const tree = renderWithHarness(h, () => DovetStageInner({
      store: makeProductStore(),
      dovetPlugin: makeDovetStore({
        streamState: 'error',
        roomPages: new Map([['osmat', { items: [existingMsg], hasMore: false }]]),
        reconnectStream,
      }),
      isMobile: false,
      onOpenSettings,
      onBringToChat: vi.fn(),
    }));

    const streamBody = collectElements(tree, (el) => el.props.className === 'dovet-stream-body')[0];
    expect(streamBody).toBeDefined();

    const bodyChildren = (Array.isArray(streamBody.props.children)
      ? streamBody.props.children
      : [streamBody.props.children]).filter(Boolean);
    const firstChild = bodyChildren[0] as AnyEl;
    expect(firstChild.props.role).toBe('alert');
    expect(String(firstChild.props.className)).toContain('dovet-stream-error-bar');

    const articles = collectElements(streamBody, (el) => el.type === 'article');
    expect(articles).toHaveLength(1);
    expect(collectText(articles[0])).toContain('Existing cached message');

    const buttons = collectElements(firstChild, (el) => el.type === 'button');
    expect(buttons).toHaveLength(2);
    (buttons[0].props.onClick as () => void)();
    (buttons[1].props.onClick as () => void)();
    expect(reconnectStream).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

describe('ContextWorkspaceFilesPanel inline error recovery', () => {
  it('renders role="alert" with heading, error detail, and Retry button on local workspace failure and recovers on Retry', async () => {
    const listWorkspaceTree = vi.fn()
      .mockRejectedValueOnce(new Error('Permission denied'))
      .mockResolvedValueOnce([{ name: 'README.md', path: 'README.md', isDir: false, sizeBytes: 512 }]);
    const store = makeProductStore({ listWorkspaceTree });
    const h = createHookHarness();
    const renderPanel = () => renderWithHarness(h, () => ContextWorkspaceFilesPanel({ store }));

    let tree = renderPanel();
    flushEffects(h);
    await flushMicrotasks();

    tree = renderPanel();
    const alerts = collectElements(tree, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    const alertText = collectText(alerts[0]);
    expect(alertText).toContain('无法读取目录');
    expect(alertText).toContain('Permission denied');

    const retryBtn = collectElements(alerts[0], (el) => el.type === 'button')[0];
    expect(retryBtn).toBeDefined();
    expect(collectText(retryBtn)).toContain('重试');
    expect(retryBtn.props.disabled).toBe(false);

    // Click Retry -> triggers second fetch and recovers
    (retryBtn.props.onClick as () => void)();
    tree = renderPanel();
    flushEffects(h);
    await flushMicrotasks();

    tree = renderPanel();
    expect(listWorkspaceTree).toHaveBeenCalledTimes(2);
    expect(collectElements(tree, (el) => el.props.role === 'alert')).toHaveLength(0);
    expect(collectText(tree)).toContain('README.md');

    unmountHarness(h);
  });

  it('retries remote session directory listing on Retry click', async () => {
    dovetClientMocks.fetchSessionFiles
      .mockRejectedValueOnce(new Error('Runner disconnected'))
      .mockResolvedValueOnce({
        entries: [{ name: 'src', path: 'src', isDir: true, sizeBytes: 0 }],
        truncated: false,
      });

    const store = makeProductStore({ selectedWorkspacePath: '' });
    const remote = { runnerId: 'runner-1', hubSessionId: 'hub-1' } as never;
    const h = createHookHarness();
    const renderPanel = () => renderWithHarness(h, () => ContextWorkspaceFilesPanel({
      store,
      remote,
      workspaceName: 'Remote Repo',
    }));

    let tree = renderPanel();
    flushEffects(h);
    await flushMicrotasks();

    tree = renderPanel();
    const alerts = collectElements(tree, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(collectText(alerts[0])).toContain('Runner disconnected');

    const retryBtn = collectElements(alerts[0], (el) => el.type === 'button')[0];
    (retryBtn.props.onClick as () => void)();
    tree = renderPanel();
    flushEffects(h);
    await flushMicrotasks();

    tree = renderPanel();
    expect(dovetClientMocks.fetchSessionFiles).toHaveBeenCalledTimes(2);
    expect(collectElements(tree, (el) => el.props.role === 'alert')).toHaveLength(0);
    expect(collectText(tree)).toContain('src');

    unmountHarness(h);
  });
});
