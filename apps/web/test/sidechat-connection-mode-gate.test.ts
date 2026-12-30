/**
 * Behavioral regression tests for Sidechat connectionMode gating in
 * OsmatRemoteHeader and SessionActionsMenu.
 * Author: Tanner
 */
import { isValidElement, type Context, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));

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

function flushEffects(h: HookHarness): void {
  const queue = h.pendingEffects.splice(0);
  for (const eff of queue) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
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
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useId() {
      if (!harnessRef.current) return actual.useId();
      return 'sidechat-gate-test';
    },
    useContext<T>(ctx: Context<T>) {
      if (!harnessRef.current) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) {
      if (!harnessRef.current) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      return getSnapshot();
    },
  };
});

import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { SessionActionsMenu } from '../src/components/SessionActionsMenu';
import type { ConnectionRuntimeMode, OsmatProductStore } from '../src/types/product';

const HeaderInner = (OsmatRemoteHeader as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const found: ReactElement<Record<string, unknown>>[] = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) {
      cur.forEach(visit);
      return;
    }
    if (isValidElement<Record<string, unknown>>(cur)) {
      if (predicate(cur)) found.push(cur);
      visit(cur.props.children as ReactNode);
    }
  };
  visit(node);
  return found;
}

function makeStore(connectionMode: ConnectionRuntimeMode): OsmatProductStore {
  return {
    drawerOpen: false,
    sidebarCollapsed: false,
    rightSidebarOpen: false,
    rightSidebarTab: 'review',
    findInChatOpen: false,
    checkpoints: [],
    pendingApproval: null,
    activeSession: {
      sessionId: 'session-1',
      title: 'Test Session',
      modelId: 'gpt-5',
      entries: [],
      todos: [],
    },
    streamingRun: null,
    connectionMode,
    gatewayBaseUrl: '',
    settings: { agentHubAuthFingerprint: '' },
    hostCapabilities: { platform: 'win32', workspaceRoot: '/workspace' },
    setDrawerOpen: vi.fn(),
    toggleSidebarCollapsed: vi.fn(),
    setFindInChatOpen: vi.fn(),
    setRightSidebarOpen: vi.fn(),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    selectSession: vi.fn(),
    renameSession: vi.fn(),
    exportSessionMarkdown: vi.fn(),
  } as unknown as OsmatProductStore;
}

function renderHeader(harness: HookHarness, store: OsmatProductStore): ReactNode {
  harness.cursor = 0;
  return HeaderInner({
    store,
    primaryStage: 'local',
    onSwitchStage: vi.fn(),
    onOpenRemoteSession: vi.fn(),
    onManageRemote: vi.fn(),
    isMobile: false,
    inTauriHost: false,
    themeMode: 'light',
    showInAppBanner: false,
    onToggleQuickTheme: vi.fn(),
  });
}

function hasText(el: ReactElement<Record<string, unknown>>, text: string): boolean {
  return renderToStaticMarkup(el).includes(text);
}

describe('Sidechat connectionMode gating', () => {
  afterEach(() => {
    harnessRef.current = null;
  });

  it.each<ConnectionRuntimeMode>(['server-hub', 'android-standalone'])(
    'opens the Sidechat sidebar from desktop and mobile in %s mode',
    (mode) => {
      const headerHarness = createHookHarness();
      harnessRef.current = headerHarness;
      const store = makeStore(mode);
      const tree = renderHeader(headerHarness, store);

      const sidechatButtons = collectElements(
        tree,
        (el) => el.type === 'button' && el.props.className === 'header-action-pill' && hasText(el, '侧聊'),
      );
      expect(sidechatButtons).toHaveLength(1);

      expect(sidechatButtons[0]!.props['aria-expanded']).toBe(false);
      (sidechatButtons[0]!.props.onClick as () => void)();
      expect(store.openContextSidebar).toHaveBeenCalledWith('sidechat');

      const menuEls = collectElements(tree, (el) => el.type === SessionActionsMenu);
      expect(menuEls).toHaveLength(1);
      const onSidechat = menuEls[0]!.props.onSidechat as (() => void) | undefined;
      expect(typeof onSidechat).toBe('function');
      onSidechat!();
      expect(store.openContextSidebar).toHaveBeenCalledTimes(2);

      // Verify mobile SessionActionsMenu renders Sidechat menuitem when onSidechat is passed
      const menuHarness = createHookHarness();
      harnessRef.current = menuHarness;
      const renderMenu = () => {
        menuHarness.cursor = 0;
        return SessionActionsMenu({
          store: makeStore(mode),
          hasActiveChat: true,
          dark: false,
          isMobile: true,
          onNew: vi.fn(),
          onTheme: vi.fn(),
          onFind: vi.fn(),
          onExport: vi.fn(),
          onSidechat,
          onManageRemote: vi.fn(),
        });
      };
      const trigger = collectElements(renderMenu(), (el) => el.props['aria-haspopup'] === 'menu')[0]!;
      (trigger.props.onClick as () => void)();
      const menuItems = collectElements(renderMenu(), (el) => el.props.role === 'menuitem');
      const sidechatItem = menuItems.find((el) => hasText(el, '侧聊'));
      expect(sidechatItem).toBeDefined();
    },
  );

  it.each<ConnectionRuntimeMode>(['platform-gateway', 'browser-local'])(
    'hides desktop Sidechat button and mobile menu item in %s mode',
    (mode) => {
      const headerHarness = createHookHarness();
      harnessRef.current = headerHarness;
      const tree = renderHeader(headerHarness, makeStore(mode));

      const sidechatButtons = collectElements(
        tree,
        (el) => el.type === 'button' && el.props.className === 'header-action-pill' && hasText(el, '侧聊'),
      );
      expect(sidechatButtons).toHaveLength(0);

      const menuEls = collectElements(tree, (el) => el.type === SessionActionsMenu);
      expect(menuEls).toHaveLength(1);
      expect(menuEls[0]!.props.onSidechat).toBeUndefined();

      // Verify mobile SessionActionsMenu omits Sidechat while keeping Find and Export
      const menuHarness = createHookHarness();
      harnessRef.current = menuHarness;
      const renderMenu = () => {
        menuHarness.cursor = 0;
        return SessionActionsMenu({
          store: makeStore(mode),
          hasActiveChat: true,
          dark: false,
          isMobile: true,
          onNew: vi.fn(),
          onTheme: vi.fn(),
          onFind: vi.fn(),
          onExport: vi.fn(),
          onSidechat: undefined,
          onManageRemote: vi.fn(),
        });
      };
      const trigger = collectElements(renderMenu(), (el) => el.props['aria-haspopup'] === 'menu')[0]!;
      (trigger.props.onClick as () => void)();
      const menuItems = collectElements(renderMenu(), (el) => el.props.role === 'menuitem');
      expect(menuItems.some((el) => hasText(el, '侧聊'))).toBe(false);
      expect(menuItems.some((el) => hasText(el, '在会话中查找'))).toBe(true);
    },
  );

  it.each<ConnectionRuntimeMode>(['platform-gateway', 'browser-local'])(
    'closes only the Sidechat sidebar when switching from server-hub to %s',
    (unsupportedMode) => {
      const harness = createHookHarness();
      harnessRef.current = harness;

      const store = makeStore('server-hub');
      const open = { ...store, rightSidebarOpen: true, rightSidebarTab: 'sidechat' as const };
      const tree = renderHeader(harness, open);
      flushEffects(harness);
      const button = collectElements(tree, element => element.type === 'button' && hasText(element, '侧聊'))[0]!;
      expect(button.props['aria-expanded']).toBe(true);
      expect(store.setRightSidebarOpen).not.toHaveBeenCalled();
      renderHeader(harness, { ...open, connectionMode: unsupportedMode });
      flushEffects(harness);
      expect(store.setRightSidebarOpen).toHaveBeenCalledWith(false);
      renderHeader(harness, { ...store, connectionMode: unsupportedMode, rightSidebarOpen: true });
      flushEffects(harness);
      expect(store.setRightSidebarOpen).toHaveBeenCalledTimes(1);
    },
  );
});
