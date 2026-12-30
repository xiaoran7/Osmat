/**
 * Behavioral regression tests for PlatformAccountPanel & PlatformDevicesPanel
 * per-key busy isolation, functional setAccount avatar updates, and email
 * verification refresh (`platform-panels-concurrency-and-verify.test.ts`).
 * Author: Tanner
 */
import type { ChangeEvent, ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  PlatformAccountView,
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
      return harnessState.active ? ':r0:' : actual.useId();
    },
  };
});

type AccountUpdater = PlatformAccountView | null | ((prev: PlatformAccountView | null) => PlatformAccountView | null);

const mocks = vi.hoisted(() => ({
  locale: 'en' as 'en' | 'zh',
  account: null as PlatformAccountView | null,
  setAccountSpy: vi.fn<(next: AccountUpdater) => void>(),
  refreshAccount: vi.fn<() => Promise<PlatformAccountView | null>>(),
  signOut: vi.fn<() => Promise<void>>(async () => undefined),
  fetchPlatformWebSessions: vi.fn<() => Promise<PlatformWebSession[]>>(),
  updatePlatformAvatar: vi.fn<(dataUrl: string | null) => Promise<string | undefined>>(),
  requestPlatformEmailVerification: vi.fn<() => Promise<{ accepted: boolean; verified?: boolean }>>(),
  switchPlatformWorkspace: vi.fn<(ownerId: string) => Promise<void>>(),
  revokePlatformWebSession: vi.fn<(sessionId: string) => Promise<void>>(),
  fetchPlatformDevices: vi.fn<(signal?: AbortSignal) => Promise<PlatformDeviceRecord[]>>(),
  createPlatformDeviceBinding: vi.fn<() => Promise<{ binding_code: string; expires_at: string; ttlMs: number | null }>>(),
  revokePlatformDevice: vi.fn<(deviceId: string) => Promise<void>>(),
}));

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: mocks.locale }),
}));

vi.mock('../src/lib/platformCacheReset', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/lib/platformCacheReset')>(),
  clearPlatformTenantCaches: vi.fn(),
}));

vi.mock('../src/utils/useNativeModalDialog', () => ({
  useNativeModalDialog: vi.fn(),
}));

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    fetchPlatformWebSessions: mocks.fetchPlatformWebSessions,
    updatePlatformAvatar: mocks.updatePlatformAvatar,
    requestPlatformEmailVerification: mocks.requestPlatformEmailVerification,
    switchPlatformWorkspace: mocks.switchPlatformWorkspace,
    revokePlatformWebSession: mocks.revokePlatformWebSession,
    fetchPlatformDevices: mocks.fetchPlatformDevices,
    createPlatformDeviceBinding: mocks.createPlatformDeviceBinding,
    revokePlatformDevice: mocks.revokePlatformDevice,
    usePlatformGateway: () => ({
      enabled: true,
      account: mocks.account,
      setAccount: (next: AccountUpdater) => {
        mocks.setAccountSpy(next);
        mocks.account = typeof next === 'function' ? next(mocks.account) : next;
      },
      refreshAccount: mocks.refreshAccount,
      signOut: mocks.signOut,
      notifyAuthExpired: () => undefined,
    }),
  };
});

import { PlatformAccountPanel, useBusyKeys } from '../src/components/PlatformAccountPanel';
import { PlatformDevicesPanel } from '../src/components/PlatformDevicesAndAuditPanels';
import { buildConnectingSessionPlaceholder } from '../src/state/agentHubDiff';

function deferred<T>() {
  let resolve!: (value: T) => void;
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

function makeAccount(overrides: {
  userId?: string;
  emailVerifiedAt?: string;
  avatarDataUrl?: string;
  workspaceOwnerId?: string;
  workspaceName?: string;
} = {}): PlatformAccountView {
  const wsId = overrides.workspaceOwnerId ?? 'ws-1';
  const wsName = overrides.workspaceName ?? 'Alpha';
  return {
    user: {
      user_id: overrides.userId ?? 'u_1',
      email: 'tanner@example.com',
      display_name: 'Tanner',
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
      ...(overrides.emailVerifiedAt ? { email_verified_at: overrides.emailVerifiedAt } : {}),
      ...(overrides.avatarDataUrl ? { avatar_data_url: overrides.avatarDataUrl } : {}),
    },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: {
      max_devices: 5,
      max_concurrent_tasks: 5,
      history_days: 90,
      remote_tasks: true,
      team_members: 5,
    },
    workspace: { workspace_owner_id: wsId, name: wsName, role: 'owner' },
    workspaces: [
      { workspace_owner_id: 'ws-1', name: 'Alpha', role: 'owner', current: wsId === 'ws-1' },
      { workspace_owner_id: 'ws-2', name: 'Beta', role: 'member', current: wsId === 'ws-2' },
    ],
  };
}

function extractText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object') {
    const el = node as ReactElement<{ children?: ReactNode }>;
    return extractText(el.props?.children);
  }
  return '';
}

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.props?.children !== undefined) {
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function findButtons(tree: ReactNode): Array<ReactElement<{ disabled?: boolean; onClick?: () => void; children?: ReactNode }>> {
  return collectElements(tree, (el) => el.type === 'button') as Array<
    ReactElement<{ disabled?: boolean; onClick?: () => void; children?: ReactNode }>
  >;
}

function makeStore() {
  const pushToast = vi.fn();
  return {
    pushToast,
    store: { pushToast } as unknown as OsmatProductStore,
  };
}

describe('useBusyKeys, PlatformDevicesPanel & PlatformAccountPanel concurrency and verify', () => {
  let activeHarnesses: HookHarness[] = [];

  beforeEach(() => {
    activeHarnesses = [];
    mocks.locale = 'en';
    mocks.account = makeAccount();
    mocks.setAccountSpy.mockReset();
    mocks.refreshAccount.mockReset();
    mocks.signOut.mockReset();
    mocks.fetchPlatformWebSessions.mockReset().mockResolvedValue([]);
    mocks.updatePlatformAvatar.mockReset();
    mocks.requestPlatformEmailVerification.mockReset();
    mocks.switchPlatformWorkspace.mockReset();
    mocks.revokePlatformWebSession.mockReset();
    mocks.fetchPlatformDevices.mockReset().mockResolvedValue([]);
    mocks.createPlatformDeviceBinding.mockReset();
    mocks.revokePlatformDevice.mockReset();
  });

  afterEach(() => {
    for (const h of activeHarnesses) unmountHarness(h);
    vi.unstubAllGlobals();
  });

  it('useBusyKeys tracks overlapping keys, reference counts same-key runs, and matches prefixes', async () => {
    const h = createHookHarness();
    activeHarnesses.push(h);
    const read = () => renderWithHarness(h, () => useBusyKeys());

    const d1 = deferred<void>();
    const d2 = deferred<void>();
    const dWs = deferred<void>();

    const first = read();
    const p1 = first.runWithBusyKey('dev-1', () => d1.promise);
    const p2 = first.runWithBusyKey('dev-1', () => d2.promise);
    const pWs = first.runWithBusyKey('ws:owner-2', () => dWs.promise);

    let state = read();
    expect(state.isBusy('dev-1')).toBe(true);
    expect(state.hasBusyPrefix('ws:')).toBe(true);
    expect(state.isBusy('bind')).toBe(false);

    d1.resolve();
    await p1;
    state = read();
    // Second overlapping run on 'dev-1' is still in flight.
    expect(state.isBusy('dev-1')).toBe(true);
    expect(state.hasBusyPrefix('ws:')).toBe(true);

    d2.reject(new Error('boom'));
    await expect(p2).rejects.toThrow('boom');
    state = read();
    expect(state.isBusy('dev-1')).toBe(false);
    expect(state.hasBusyPrefix('ws:')).toBe(true);

    dWs.resolve();
    await pWs;
    state = read();
    expect(state.hasBusyPrefix('ws:')).toBe(false);
  });

  it('PlatformDevicesPanel isolates busy states across concurrent device revocations and binding generation', async () => {
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    const devices: PlatformDeviceRecord[] = [
      { device_id: 'dev-1', display_name: 'Workstation A', online: true, revoked: false, os: 'linux' },
      { device_id: 'dev-2', display_name: 'Workstation B', online: true, revoked: false, os: 'win32' },
    ];
    mocks.fetchPlatformDevices.mockResolvedValue(devices);

    const revoke1 = deferred<void>();
    const revoke2 = deferred<void>();
    const bindReq = deferred<{ binding_code: string; expires_at: string; ttlMs: number | null }>();
    mocks.revokePlatformDevice.mockImplementation((id) => (id === 'dev-1' ? revoke1.promise : revoke2.promise));
    mocks.createPlatformDeviceBinding.mockImplementation(() => bindReq.promise);

    const h = createHookHarness();
    activeHarnesses.push(h);
    const { store } = makeStore();
    const renderPanel = () => {
      const tree = renderWithHarness(h, () => PlatformDevicesPanel({ store }));
      flushEffects(h);
      return tree;
    };

    renderPanel();
    await flushMicrotasks();
    let tree = renderPanel();

    // Open confirm dialog and start revoking dev-1.
    const revokeBtnsInitial = findButtons(tree).filter((b) => extractText(b) === 'Revoke');
    expect(revokeBtnsInitial).toHaveLength(2);
    revokeBtnsInitial[0].props.onClick?.();
    tree = renderPanel();
    findButtons(tree).find((b) => extractText(b) === 'Revoke device')!.props.onClick?.();
    tree = renderPanel();

    // Start revoking dev-2 while dev-1 is still in flight.
    findButtons(tree).find((b) => extractText(b) === 'Revoke')!.props.onClick?.();
    tree = renderPanel();
    findButtons(tree).find((b) => extractText(b) === 'Revoke device')!.props.onClick?.();
    tree = renderPanel();

    // Start generating a binding code while both revocations are in flight.
    findButtons(tree).find((b) => extractText(b) === 'Generate code')!.props.onClick?.();
    tree = renderPanel();

    const genBtnBusy = findButtons(tree).find((b) => extractText(b) === 'Generating…');
    const revokingBoth = findButtons(tree).filter((b) => extractText(b) === 'Revoking…');
    expect(genBtnBusy?.props.disabled).toBe(true);
    expect(revokingBoth).toHaveLength(2);
    expect(revokingBoth.every((b) => b.props.disabled === true)).toBe(true);

    // Completing binding generation must NOT clear either device revocation busy state.
    bindReq.resolve({ binding_code: 'CODE-123', expires_at: '2027-01-01T00:00:00Z', ttlMs: 600_000 });
    await flushMicrotasks();
    tree = renderPanel();
    expect(findButtons(tree).find((b) => extractText(b) === 'Generate code')?.props.disabled).toBe(false);
    expect(findButtons(tree).filter((b) => extractText(b) === 'Revoking…')).toHaveLength(2);

    // Completing dev-1 must leave dev-2 busy until dev-2 resolves.
    revoke1.resolve();
    await flushMicrotasks();
    tree = renderPanel();
    expect(findButtons(tree).filter((b) => extractText(b) === 'Revoking…')).toHaveLength(1);

    revoke2.resolve();
    await flushMicrotasks();
    tree = renderPanel();
    expect(findButtons(tree).filter((b) => extractText(b) === 'Revoking…')).toHaveLength(0);
  });

  it('PlatformAccountPanel isolates concurrent verify, session revoke, and workspace switch busy states', async () => {
    mocks.fetchPlatformWebSessions.mockResolvedValue([
      { session_id: 'sess-current', current: true, last_seen_at: '2026-12-25T10:00:00Z', created_at: '2026-12-25T09:00:00Z' },
      { session_id: 'sess-other-1', current: false, last_seen_at: '2026-12-25T10:00:00Z', created_at: '2026-12-25T09:00:00Z' },
    ]);

    const verifyReq = deferred<{ accepted: boolean; verified?: boolean }>();
    const revokeSessReq = deferred<void>();
    const switchWsReq = deferred<void>();
    mocks.requestPlatformEmailVerification.mockImplementation(() => verifyReq.promise);
    mocks.revokePlatformWebSession.mockImplementation(() => revokeSessReq.promise);
    mocks.switchPlatformWorkspace.mockImplementation(() => switchWsReq.promise);
    mocks.refreshAccount.mockResolvedValue(makeAccount({ workspaceOwnerId: 'ws-2', workspaceName: 'Beta' }));

    const h = createHookHarness();
    activeHarnesses.push(h);
    const { store } = makeStore();
    const renderPanel = () => {
      const tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
      flushEffects(h);
      return tree;
    };

    renderPanel();
    await flushMicrotasks();
    let tree = renderPanel();

    findButtons(tree).find((b) => extractText(b) === 'Send verification')!.props.onClick?.();
    findButtons(tree).find((b) => extractText(b) === 'Revoke')!.props.onClick?.();
    findButtons(tree).find((b) => extractText(b) === 'Switch')!.props.onClick?.();
    tree = renderPanel();

    expect(findButtons(tree).find((b) => extractText(b) === 'Sending…')?.props.disabled).toBe(true);
    expect(findButtons(tree).find((b) => extractText(b) === 'Revoke')?.props.disabled).toBe(true);
    expect(findButtons(tree).find((b) => extractText(b) === 'Switch')?.props.disabled).toBe(true);

    // Resolving verify must NOT clear session revoke or workspace switch busy states.
    verifyReq.resolve({ accepted: true, verified: false });
    await flushMicrotasks();
    tree = renderPanel();

    expect(findButtons(tree).find((b) => extractText(b) === 'Send verification')?.props.disabled).toBe(false);
    expect(findButtons(tree).find((b) => extractText(b) === 'Revoke')?.props.disabled).toBe(true);
    expect(findButtons(tree).find((b) => extractText(b) === 'Switch')?.props.disabled).toBe(true);

    revokeSessReq.resolve();
    switchWsReq.resolve();
    await flushMicrotasks();
    tree = renderPanel();
    expect(findButtons(tree).find((b) => extractText(b) === 'Switch')?.props.disabled).toBe(false);
  });

  it('handleAvatarFile and handleClearAvatar merge against latest workspace and skip stale session on sign-out or user switch', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 128, height: 128, close: vi.fn() })));
    vi.stubGlobal('document', {
      createElement: vi.fn(() => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: vi.fn() }),
        toDataURL: () => 'data:image/webp;base64,NEWIMG',
      })),
    });

    const uploadReq = deferred<string | undefined>();
    mocks.updatePlatformAvatar.mockImplementationOnce(() => uploadReq.promise);

    const h = createHookHarness();
    activeHarnesses.push(h);
    const { store } = makeStore();
    const renderPanel = () => {
      const tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
      flushEffects(h);
      return tree;
    };

    const tree = renderPanel();
    const fileInput = collectElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0];
    const onChange = fileInput.props.onChange as (e: ChangeEvent<HTMLInputElement>) => void;
    onChange({
      target: { files: [{ name: 'a.png', type: 'image/png', size: 128 }], value: 'a.png' },
    } as unknown as ChangeEvent<HTMLInputElement>);
    await flushMicrotasks();

    // Workspace switches to ws-2 while avatar upload is still in flight.
    mocks.account = makeAccount({ workspaceOwnerId: 'ws-2', workspaceName: 'Beta' });

    uploadReq.resolve('data:image/webp;base64,SAVED');
    await flushMicrotasks();

    expect(mocks.account?.workspace?.workspace_owner_id).toBe('ws-2');
    expect(mocks.account?.user.avatar_data_url).toBe('data:image/webp;base64,SAVED');

    // Now test handleClearAvatar completing after another workspace switch back to ws-1.
    const clearReq = deferred<string | undefined>();
    mocks.updatePlatformAvatar.mockImplementationOnce(() => clearReq.promise);
    const treeWithAvatar = renderPanel();
    findButtons(treeWithAvatar).find((b) => extractText(b) === 'Remove')!.props.onClick?.();
    await flushMicrotasks();

    mocks.account = makeAccount({
      workspaceOwnerId: 'ws-1',
      workspaceName: 'Alpha',
      avatarDataUrl: 'data:image/webp;base64,SAVED',
    });
    clearReq.resolve(undefined);
    await flushMicrotasks();

    expect(mocks.account?.workspace?.workspace_owner_id).toBe('ws-1');
    expect(mocks.account?.user.avatar_data_url).toBeUndefined();

    // Test sign-out while avatar upload is in flight: must NOT revive session.
    const uploadAfterSignOut = deferred<string | undefined>();
    mocks.updatePlatformAvatar.mockImplementationOnce(() => uploadAfterSignOut.promise);
    const treeBeforeSignOut = renderPanel();
    const fileInput2 = collectElements(treeBeforeSignOut, (el) => el.type === 'input' && el.props.type === 'file')[0];
    (fileInput2.props.onChange as (e: ChangeEvent<HTMLInputElement>) => void)({
      target: { files: [{ name: 'b.png', type: 'image/png', size: 128 }], value: 'b.png' },
    } as unknown as ChangeEvent<HTMLInputElement>);
    await flushMicrotasks();

    mocks.account = null;
    uploadAfterSignOut.resolve('data:image/webp;base64,STALE');
    await flushMicrotasks();
    expect(mocks.account).toBeNull();

    // Test switching to a different user while avatar clear is in flight: must NOT touch u_2.
    mocks.account = makeAccount({ userId: 'u_1', avatarDataUrl: 'data:image/webp;base64,U1' });
    const clearAfterUserSwitch = deferred<string | undefined>();
    mocks.updatePlatformAvatar.mockImplementationOnce(() => clearAfterUserSwitch.promise);
    const treeBeforeUserSwitch = renderPanel();
    findButtons(treeBeforeUserSwitch).find((b) => extractText(b) === 'Remove')!.props.onClick?.();
    await flushMicrotasks();

    mocks.account = makeAccount({ userId: 'u_2', avatarDataUrl: 'data:image/webp;base64,U2' });
    clearAfterUserSwitch.resolve(undefined);
    await flushMicrotasks();
    expect(mocks.account?.user.user_id).toBe('u_2');
    expect(mocks.account?.user.avatar_data_url).toBe('data:image/webp;base64,U2');
  });

  it('handleResendVerify refreshes account on res.verified === true and handles refresh failures cleanly', async () => {
    const h = createHookHarness();
    activeHarnesses.push(h);
    const { store, pushToast } = makeStore();
    const renderPanel = () => {
      const tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
      flushEffects(h);
      return tree;
    };

    // Case 1: res.verified === true -> calls refreshAccount(), updates UI, preserves toast.
    mocks.requestPlatformEmailVerification.mockResolvedValueOnce({ accepted: false, verified: true });
    mocks.refreshAccount.mockImplementationOnce(async () => {
      mocks.account = makeAccount({ emailVerifiedAt: '2026-12-25T12:00:00Z' });
      return mocks.account;
    });

    let tree = renderPanel();
    findButtons(tree).find((b) => extractText(b) === 'Send verification')!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel();

    expect(mocks.refreshAccount).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith('Email is already verified');
    expect(findButtons(tree).find((b) => extractText(b) === 'Send verification')).toBeUndefined();

    // Case 2: res.verified === true and refreshAccount() rejects -> keeps toast and clears busy key.
    pushToast.mockClear();
    mocks.refreshAccount.mockReset();
    mocks.account = makeAccount();
    mocks.requestPlatformEmailVerification.mockResolvedValueOnce({ accepted: false, verified: true });
    mocks.refreshAccount.mockRejectedValueOnce(new Error('network blip'));

    tree = renderPanel();
    findButtons(tree).find((b) => extractText(b) === 'Send verification')!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel();

    expect(mocks.refreshAccount).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledTimes(1);
    expect(pushToast).toHaveBeenCalledWith('Email is already verified');
    expect(findButtons(tree).find((b) => extractText(b) === 'Send verification')?.props.disabled).toBe(false);

    // Case 3: res.verified === false -> does not call refreshAccount().
    pushToast.mockClear();
    mocks.refreshAccount.mockReset();
    mocks.requestPlatformEmailVerification.mockResolvedValueOnce({ accepted: true, verified: false });

    findButtons(tree).find((b) => extractText(b) === 'Send verification')!.props.onClick?.();
    await flushMicrotasks();

    expect(mocks.refreshAccount).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledWith('Verification email sent');
  });

  it('PlatformDevicesPanel clears matching activeTarget & overlays on revoke, preserves non-matching or failed revokes, and reads live refs post-await', async () => {
    const devices: PlatformDeviceRecord[] = [
      { device_id: 'dev-1', display_name: 'Workstation A', online: true, revoked: false, os: 'linux' },
      { device_id: 'dev-2', display_name: 'Workstation B', online: true, revoked: false, os: 'win32' },
    ];
    mocks.fetchPlatformDevices.mockResolvedValue(devices);

    const makeHub = (runnerId: string | null) => {
      const clearRemoteTarget = vi.fn();
      const refreshSnapshot = vi.fn(async () => undefined);
      const hub = {
        activeTarget: runnerId ? { runnerId, hubSessionId: 'hub-1' } : null,
        clearRemoteTarget,
        refreshSnapshot,
      } as unknown as AgentHubGlobalStore;
      return { clearRemoteTarget, refreshSnapshot, hub };
    };

    const makeDesktop = (detailTarget: ActiveDeviceDetailTarget | null, activeDesktopTarget: ActiveDeviceDetailTarget | null) => {
      const closeDeviceDetail = vi.fn();
      const closeRemoteDesktop = vi.fn();
      const desktop = { detailTarget, activeDesktopTarget, closeDeviceDetail, closeRemoteDesktop } as unknown as RemoteDesktopStore;
      return { closeDeviceDetail, closeRemoteDesktop, desktop };
    };

    const makeTarget = (deviceKey: string, deviceName: string, runnerId?: string, runningTaskCount = 0): ActiveDeviceDetailTarget => ({
      deviceKey,
      ...(runnerId ? { runnerId } : {}),
      deviceName,
      online: true,
      runningTaskCount,
    });

    const clickRevokeConfirm = (renderFn: () => ReactNode) => {
      let t = renderFn();
      findButtons(t).filter((b) => extractText(b) === 'Revoke')[0].props.onClick?.();
      t = renderFn();
      findButtons(t).find((b) => extractText(b) === 'Revoke device')!.props.onClick?.();
    };

    // Case 1: Matching activeTarget + detailTarget (by deviceKey) + activeDesktopTarget (by runnerId) are all cleared on confirmed revoke.
    const h1 = createHookHarness();
    activeHarnesses.push(h1);
    const { store: store1 } = makeStore();
    let currentHub = makeHub('dev-1');
    let currentDesktop = makeDesktop(makeTarget('dev-1', 'Workstation A'), makeTarget('local-key', 'Workstation A', 'dev-1', 1));
    mocks.revokePlatformDevice.mockResolvedValueOnce(undefined);
    const render1 = () => {
      const t = renderWithHarness(h1, () => PlatformDevicesPanel({ store: store1, agentHub: currentHub.hub, remoteDesktop: currentDesktop.desktop }));
      flushEffects(h1);
      return t;
    };
    render1();
    await flushMicrotasks();
    clickRevokeConfirm(render1);
    await flushMicrotasks();

    expect(currentHub.clearRemoteTarget).toHaveBeenCalledTimes(1);
    expect(currentDesktop.closeDeviceDetail).toHaveBeenCalledTimes(1);
    expect(currentDesktop.closeRemoteDesktop).toHaveBeenCalledTimes(1);
    expect(currentHub.refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });

    // Case 2: Non-matching target/overlays remain untouched when another device is revoked, AND live refs are read post-await.
    const revokeInFlight = deferred<void>();
    mocks.revokePlatformDevice.mockImplementationOnce(() => revokeInFlight.promise);
    const hubStart = makeHub('dev-1');
    const hubSwitched = makeHub('dev-2');
    const desktopStart = makeDesktop(makeTarget('dev-1', 'Workstation A', 'dev-1'), makeTarget('dev-2', 'Workstation B', 'dev-2'));
    const desktopSwitched = makeDesktop(makeTarget('dev-2', 'Workstation B', 'dev-2'), makeTarget('dev-1', 'Workstation A'));
    currentHub = hubStart;
    currentDesktop = desktopStart;
    clickRevokeConfirm(render1);

    // User switches active target & overlays while dev-1 revocation is in flight.
    currentHub = hubSwitched;
    currentDesktop = desktopSwitched;
    render1();

    revokeInFlight.resolve();
    await flushMicrotasks();

    expect(hubStart.clearRemoteTarget).not.toHaveBeenCalled();
    expect(hubSwitched.clearRemoteTarget).not.toHaveBeenCalled();
    expect(desktopSwitched.closeDeviceDetail).not.toHaveBeenCalled();
    expect(desktopSwitched.closeRemoteDesktop).toHaveBeenCalledTimes(1);
    expect(hubSwitched.refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });

    // Case 3: Failed revoke leaves matching target & overlays untouched and displays error toast.
    const { store: storeErr, pushToast: pushErrToast } = makeStore();
    const hErr = createHookHarness();
    activeHarnesses.push(hErr);
    const hubErr = makeHub('dev-1');
    const desktopErr = makeDesktop(makeTarget('dev-1', 'Workstation A', 'dev-1'), makeTarget('dev-1', 'Workstation A', 'dev-1'));
    mocks.revokePlatformDevice.mockRejectedValueOnce(new Error('revoke failed'));
    const renderErr = () => {
      const t = renderWithHarness(hErr, () => PlatformDevicesPanel({ store: storeErr, agentHub: hubErr.hub, remoteDesktop: desktopErr.desktop }));
      flushEffects(hErr);
      return t;
    };
    renderErr();
    await flushMicrotasks();
    clickRevokeConfirm(renderErr);
    await flushMicrotasks();

    expect(hubErr.clearRemoteTarget).not.toHaveBeenCalled();
    expect(desktopErr.closeDeviceDetail).not.toHaveBeenCalled();
    expect(desktopErr.closeRemoteDesktop).not.toHaveBeenCalled();
    expect(pushErrToast).toHaveBeenCalled();

    // Case 4: Unmounted panel still clears matching targets, emits toast, and refreshes snapshot on resolve while skipping loadDevices; reject stays silent.
    for (const outcome of ['resolve', 'reject'] as const) {
      const { store: storeU, pushToast: pushUToast } = makeStore();
      const hU = createHookHarness();
      activeHarnesses.push(hU);
      const hubU = makeHub('dev-1');
      const desktopU = makeDesktop(makeTarget('dev-1', 'Workstation A', 'dev-1'), makeTarget('dev-1', 'Workstation A', 'dev-1'));
      const pending = deferred<void>();
      mocks.revokePlatformDevice.mockImplementationOnce(() => pending.promise);
      const renderU = () => {
        const t = renderWithHarness(hU, () => PlatformDevicesPanel({ store: storeU, agentHub: hubU.hub, remoteDesktop: desktopU.desktop }));
        flushEffects(hU);
        return t;
      };
      renderU();
      await flushMicrotasks();
      const fetchBefore = mocks.fetchPlatformDevices.mock.calls.length;
      clickRevokeConfirm(renderU);
      unmountHarness(hU);
      if (outcome === 'resolve') pending.resolve();
      else pending.reject(new Error('late unmount error'));
      await flushMicrotasks();

      const expectedCalls = outcome === 'resolve' ? 1 : 0;
      expect(hubU.clearRemoteTarget).toHaveBeenCalledTimes(expectedCalls);
      expect(desktopU.closeDeviceDetail).toHaveBeenCalledTimes(expectedCalls);
      expect(desktopU.closeRemoteDesktop).toHaveBeenCalledTimes(expectedCalls);
      expect(pushUToast).toHaveBeenCalledTimes(expectedCalls);
      if (outcome === 'resolve') expect(pushUToast).toHaveBeenCalledWith('Device revoked');
      expect(mocks.fetchPlatformDevices.mock.calls.length).toBe(fetchBefore);
      expect(hubU.refreshSnapshot).toHaveBeenCalledTimes(expectedCalls);
    }
  });

  it('PlatformDevicesPanel Refresh devices button refreshes both /v1/devices and agentHub snapshot', async () => {
    mocks.fetchPlatformDevices.mockResolvedValue([]);
    const refreshSnapshot = vi.fn(async () => undefined);
    const agentHub = { refreshSnapshot } as unknown as AgentHubGlobalStore;
    const h = createHookHarness();
    activeHarnesses.push(h);
    const { store } = makeStore();
    const renderPanel = () => {
      const tree = renderWithHarness(h, () => PlatformDevicesPanel({ store, agentHub }));
      flushEffects(h);
      return tree;
    };

    const tree = renderPanel();
    await flushMicrotasks();
    expect(mocks.fetchPlatformDevices).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).not.toHaveBeenCalled();

    const refreshBtn = findButtons(tree).find((b) => (b.props as { 'aria-label'?: string })['aria-label'] === 'Refresh devices');
    expect(refreshBtn).toBeDefined();
    refreshBtn!.props.onClick?.();
    await flushMicrotasks();

    expect(mocks.fetchPlatformDevices).toHaveBeenCalledTimes(2);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
  });

  it('buildConnectingSessionPlaceholder localizes fallback title for English and Chinese locales', () => {
    const target = { runnerId: 'pc-revoked', hubSessionId: 'hub-9' };
    expect(buildConnectingSessionPlaceholder(target, [], true).title).toBe('Connecting to remote session…');
    expect(buildConnectingSessionPlaceholder(target, [], false).title).toBe('正在连接远端会话…');
    expect(buildConnectingSessionPlaceholder(target, []).title).toBe('正在连接远端会话…');
  });
});
