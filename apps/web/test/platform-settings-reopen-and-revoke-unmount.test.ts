/**
 * Behavioral regression tests for cached-hidden gateway Settings reopen refresh
 * (no double-fetch on mount) and mid-revoke unmount workstation cleanup
 * (`platform-settings-reopen-and-revoke-unmount.test.ts`).
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  PlatformAccountView,
  PlatformAuditPage,
  PlatformAuditScope,
  PlatformDeviceRecord,
  PlatformWebSession,
} from '../src/lib/platformGateway';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../src/types/product';

type EffectEntry = { deps?: readonly unknown[]; cleanup?: (() => void) | void };
type PendingEffect = { index: number; create: () => void | (() => void); deps?: readonly unknown[] };

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: readonly unknown[] }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: PendingEffect[];
};

const harnessState = vi.hoisted(() => ({
  active: null as HookHarness | null,
}));

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function renderWithHarness<T>(h: HookHarness, renderFn: () => T): T {
  harnessState.active = h;
  h.cursor = 0;
  try {
    return renderFn();
  } finally {
    harnessState.active = null;
  }
}

function flushEffects(h: HookHarness): void {
  const items = h.pendingEffects.splice(0, h.pendingEffects.length);
  for (const item of items) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      prev?.cleanup?.();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessState.active;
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
      const h = harnessState.active;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useMemo(factory, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useId() {
      const h = harnessState.active;
      if (!h) return actual.useId();
      const idx = h.cursor++;
      return `:r${idx}:`;
    },
  };
});

const mocks = vi.hoisted(() => ({
  account: null as PlatformAccountView | null,
  setAccount: vi.fn(),
  refreshAccount: vi.fn(async () => null),
  signOut: vi.fn(async () => undefined),
  fetchPlatformDevices: vi.fn(async (): Promise<PlatformDeviceRecord[]> => []),
  revokePlatformDevice: vi.fn(async () => undefined),
  fetchPlatformAudit: vi.fn(async (_scope: PlatformAuditScope): Promise<PlatformAuditPage> => ({ events: [] })),
  fetchPlatformWebSessions: vi.fn(async (): Promise<PlatformWebSession[]> => []),
}));

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({
    locale: 'en',
    t: {
      rowResetBg: 'Reset appearance',
      rowResetBgDetail: 'Restore default theme and wallpaper',
    },
  }),
}));

vi.mock('../src/utils/useNativeModalDialog', () => ({
  useNativeModalDialog: () => undefined,
}));

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    usePlatformGateway: () => ({
      account: mocks.account,
      setAccount: mocks.setAccount,
      refreshAccount: mocks.refreshAccount,
      signOut: mocks.signOut,
    }),
    fetchPlatformDevices: mocks.fetchPlatformDevices,
    revokePlatformDevice: mocks.revokePlatformDevice,
    createPlatformDeviceBinding: vi.fn(),
    fetchPlatformAudit: mocks.fetchPlatformAudit,
    fetchPlatformWebSessions: mocks.fetchPlatformWebSessions,
    revokePlatformWebSession: vi.fn(),
    revokeOtherPlatformWebSessions: vi.fn(),
    changePlatformPassword: vi.fn(),
    requestPlatformEmailVerification: vi.fn(),
    switchPlatformWorkspace: vi.fn(),
    updatePlatformAvatar: vi.fn(),
    platformAccountErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

import { PlatformAccountPanel } from '../src/components/PlatformAccountPanel';
import {
  PlatformDevicesPanel,
  PlatformSystemAuditPanel,
} from '../src/components/PlatformDevicesAndAuditPanels';
import { SegmentedControl } from '../src/components/Primitives';

type ElementNode = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, out: ElementNode[] = []): ElementNode[] {
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, out);
  } else if (node && typeof node === 'object' && 'type' in node) {
    const el = node as ElementNode;
    out.push(el);
    if (el.props?.children !== undefined) {
      collectElements(el.props.children as ReactNode, out);
    }
  }
  return out;
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return textOf((node as ElementNode).props?.children as ReactNode);
  }
  return '';
}

function findButtons(root: ReactNode) {
  return collectElements(root).filter((el) => el.type === 'button') as Array<
    ReactElement<{ disabled?: boolean; onClick?: () => void; children?: ReactNode }>
  >;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function makeStore() {
  const pushToast = vi.fn();
  return { store: { pushToast } as unknown as OsmatProductStore, pushToast };
}

function makeAccount(userId = 'u-1'): PlatformAccountView {
  return {
    user: {
      user_id: userId,
      email: 'alice@example.com',
      display_name: 'Alice',
      email_verified: true,
    },
    workspace: { workspace_owner_id: 'ws-1', role: 'owner', current: true },
    workspaces: [{ workspace_owner_id: 'ws-1', role: 'owner', current: true }],
  };
}

function makeDevice(id: string, name: string): PlatformDeviceRecord {
  return {
    device_id: id,
    display_name: name,
    os: 'Windows 11',
    runner_version: '2.8.81',
    online: true,
    revoked: false,
  };
}

function makeTarget(deviceKey: string, label: string, runnerId?: string): ActiveDeviceDetailTarget {
  return { deviceKey, label, isRemote: true, ...(runnerId ? { runnerId } : {}) };
}

describe('gateway Settings reopen refresh and mid-revoke unmount cleanup', () => {
  const activeHarnesses: HookHarness[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.account = makeAccount();
    mocks.fetchPlatformDevices.mockResolvedValue([makeDevice('dev-1', 'Workstation A')]);
    mocks.fetchPlatformAudit.mockResolvedValue({ events: [] });
    mocks.fetchPlatformWebSessions.mockResolvedValue([]);
  });

  afterEach(() => {
    for (const h of activeHarnesses.splice(0, activeHarnesses.length)) {
      unmountHarness(h);
    }
  });

  it('PlatformDevicesPanel refreshes on closed-to-open transition without double-fetching on mount', async () => {
    const { store } = makeStore();
    const h = createHookHarness();
    activeHarnesses.push(h);

    const renderPanel = (settingsOpen?: boolean) => {
      const tree = renderWithHarness(h, () => PlatformDevicesPanel({ store, settingsOpen }));
      flushEffects(h);
      return tree;
    };

    renderPanel(true);
    await flushMicrotasks();
    expect(mocks.fetchPlatformDevices).toHaveBeenCalledTimes(1);

    // Re-rendering while still open does not re-fetch.
    renderPanel(true);
    await flushMicrotasks();
    expect(mocks.fetchPlatformDevices).toHaveBeenCalledTimes(1);

    // Closing Settings does not fetch.
    renderPanel(false);
    await flushMicrotasks();
    expect(mocks.fetchPlatformDevices).toHaveBeenCalledTimes(1);

    // Reopening cached-hidden Settings triggers a fresh fetch.
    renderPanel(true);
    await flushMicrotasks();
    expect(mocks.fetchPlatformDevices).toHaveBeenCalledTimes(2);
  });

  it('PlatformSystemAuditPanel refreshes active scope on reopen without double-fetching on mount', async () => {
    const { store } = makeStore();
    const h = createHookHarness();
    activeHarnesses.push(h);

    const renderPanel = (settingsOpen?: boolean) => {
      const tree = renderWithHarness(h, () =>
        PlatformSystemAuditPanel({ store, resetAppearance: async () => undefined, settingsOpen }),
      );
      flushEffects(h);
      return tree;
    };

    const initialTree = renderPanel(true);
    await flushMicrotasks();
    expect(mocks.fetchPlatformAudit).toHaveBeenCalledTimes(1);
    expect(mocks.fetchPlatformAudit).toHaveBeenLastCalledWith('account', undefined, expect.any(AbortSignal));

    // Switch scope to workspace.
    const seg = collectElements(initialTree).find((el) => el.type === SegmentedControl);
    expect(seg).toBeDefined();
    (seg!.props.onChange as (next: PlatformAuditScope) => void)('workspace');
    renderPanel(true);
    await flushMicrotasks();
    expect(mocks.fetchPlatformAudit).toHaveBeenCalledTimes(2);
    expect(mocks.fetchPlatformAudit).toHaveBeenLastCalledWith('workspace', undefined, expect.any(AbortSignal));

    // Close Settings -> no fetch.
    renderPanel(false);
    await flushMicrotasks();
    expect(mocks.fetchPlatformAudit).toHaveBeenCalledTimes(2);

    // Reopen Settings -> refetches active 'workspace' scope.
    renderPanel(true);
    await flushMicrotasks();
    expect(mocks.fetchPlatformAudit).toHaveBeenCalledTimes(3);
    expect(mocks.fetchPlatformAudit).toHaveBeenLastCalledWith('workspace', undefined, expect.any(AbortSignal));
  });

  it('PlatformAccountPanel refreshes web sessions on reopen only when signed in and without mount double-fetch', async () => {
    const { store } = makeStore();
    const h = createHookHarness();
    activeHarnesses.push(h);

    const renderPanel = (settingsOpen?: boolean) => {
      const tree = renderWithHarness(h, () => PlatformAccountPanel({ store, settingsOpen }));
      flushEffects(h);
      return tree;
    };

    renderPanel(true);
    await flushMicrotasks();
    expect(mocks.fetchPlatformWebSessions).toHaveBeenCalledTimes(1);

    // Closing Settings does not fetch.
    renderPanel(false);
    await flushMicrotasks();
    expect(mocks.fetchPlatformWebSessions).toHaveBeenCalledTimes(1);

    // Reopening while signed in refetches sessions.
    renderPanel(true);
    await flushMicrotasks();
    expect(mocks.fetchPlatformWebSessions).toHaveBeenCalledTimes(2);

    // Sign out, close, then reopen -> skips fetch when userId is absent.
    mocks.account = null;
    renderPanel(false);
    await flushMicrotasks();
    renderPanel(true);
    await flushMicrotasks();
    expect(mocks.fetchPlatformWebSessions).toHaveBeenCalledTimes(2);
  });

  it('PlatformDevicesPanel runs workstation cleanup and confirmation toast even when unmounted mid-revoke', async () => {
    const { store, pushToast } = makeStore();
    const h = createHookHarness();
    activeHarnesses.push(h);

    const clearRemoteTarget = vi.fn();
    const refreshSnapshot = vi.fn(async () => undefined);
    const agentHub = {
      activeTarget: { runnerId: 'dev-1', hubSessionId: 's-1' },
      clearRemoteTarget,
      refreshSnapshot,
    } as unknown as AgentHubGlobalStore;

    const closeDeviceDetail = vi.fn();
    const closeRemoteDesktop = vi.fn();
    const remoteDesktop = {
      detailTarget: makeTarget('dev-1', 'Workstation A', 'dev-1'),
      activeDesktopTarget: makeTarget('dev-1', 'Workstation A', 'dev-1'),
      closeDeviceDetail,
      closeRemoteDesktop,
    } as unknown as RemoteDesktopStore;

    const pending = deferred<void>();
    mocks.revokePlatformDevice.mockImplementationOnce(() => pending.promise);

    const renderPanel = () => {
      const tree = renderWithHarness(h, () =>
        PlatformDevicesPanel({ store, agentHub, remoteDesktop, settingsOpen: true }),
      );
      flushEffects(h);
      return tree;
    };

    renderPanel();
    await flushMicrotasks();
    const fetchBefore = mocks.fetchPlatformDevices.mock.calls.length;

    const openRevokeBtn = findButtons(renderPanel()).find((b) => textOf(b.props.children).trim() === 'Revoke');
    expect(openRevokeBtn).toBeDefined();
    openRevokeBtn!.props.onClick?.();

    const confirmBtn = findButtons(renderPanel()).find((b) => textOf(b.props.children).trim() === 'Revoke device');
    expect(confirmBtn).toBeDefined();
    confirmBtn!.props.onClick?.();

    // User switches Settings tab and unmounts PlatformDevicesPanel before revoke resolves.
    unmountHarness(h);
    pending.resolve();
    await flushMicrotasks();

    expect(clearRemoteTarget).toHaveBeenCalledTimes(1);
    expect(closeDeviceDetail).toHaveBeenCalledTimes(1);
    expect(closeRemoteDesktop).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith('Device revoked');
    expect(refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
    expect(mocks.fetchPlatformDevices).toHaveBeenCalledTimes(fetchBefore);
  });

  it('PlatformDevicesPanel leaves non-matching targets untouched on mid-revoke unmount', async () => {
    const { store, pushToast } = makeStore();
    const h = createHookHarness();
    activeHarnesses.push(h);

    const clearRemoteTarget = vi.fn();
    const refreshSnapshot = vi.fn(async () => undefined);
    const agentHub = {
      activeTarget: { runnerId: 'dev-2', hubSessionId: 's-2' },
      clearRemoteTarget,
      refreshSnapshot,
    } as unknown as AgentHubGlobalStore;

    const closeDeviceDetail = vi.fn();
    const closeRemoteDesktop = vi.fn();
    const remoteDesktop = {
      detailTarget: makeTarget('dev-2', 'Workstation B', 'dev-2'),
      activeDesktopTarget: makeTarget('dev-2', 'Workstation B', 'dev-2'),
      closeDeviceDetail,
      closeRemoteDesktop,
    } as unknown as RemoteDesktopStore;

    const pending = deferred<void>();
    mocks.revokePlatformDevice.mockImplementationOnce(() => pending.promise);

    const renderPanel = () => {
      const tree = renderWithHarness(h, () =>
        PlatformDevicesPanel({ store, agentHub, remoteDesktop, settingsOpen: true }),
      );
      flushEffects(h);
      return tree;
    };

    renderPanel();
    await flushMicrotasks();

    const openRevokeBtn = findButtons(renderPanel()).find((b) => textOf(b.props.children).trim() === 'Revoke');
    openRevokeBtn!.props.onClick?.();
    const confirmBtn = findButtons(renderPanel()).find((b) => textOf(b.props.children).trim() === 'Revoke device');
    confirmBtn!.props.onClick?.();

    unmountHarness(h);
    pending.resolve();
    await flushMicrotasks();

    expect(clearRemoteTarget).not.toHaveBeenCalled();
    expect(closeDeviceDetail).not.toHaveBeenCalled();
    expect(closeRemoteDesktop).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledWith('Device revoked');
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
  });
});
