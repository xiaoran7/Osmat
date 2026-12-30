/**
 * Regression tests for account binding mismatch helpers and AgentHubRunnerSidecarCard UI.
 * Kept in a dedicated test file because `runner-sidecar-card.test.ts` is at the 800-line gate.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const hookHarness = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectPrevDeps: unknown[] | undefined;
  let pendingEffect: (() => void | (() => void)) | null = null;
  let effectCleanup: (() => void) | null = null;
  return {
    reset() {
      effectCleanup?.();
      effectCleanup = null;
      states.length = 0;
      refs.length = 0;
      stateCursor = 0;
      refCursor = 0;
      effectPrevDeps = undefined;
      pendingEffect = null;
    },
    beginRender() {
      stateCursor = 0;
      refCursor = 0;
      pendingEffect = null;
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setter];
    },
    useRef<T>(initial: T): { current: T } {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T {
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const changed =
        !deps ||
        !effectPrevDeps ||
        deps.length !== effectPrevDeps.length ||
        deps.some((d, i) => !Object.is(d, effectPrevDeps![i]));
      if (changed) {
        effectPrevDeps = deps ? [...deps] : undefined;
        pendingEffect = fn;
      }
    },
    flushEffect() {
      const fn = pendingEffect;
      pendingEffect = null;
      if (fn) {
        effectCleanup?.();
        const cleanup = fn();
        effectCleanup = typeof cleanup === 'function' ? cleanup : null;
      }
    },
  };
});

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: hookHarness.useState,
    useRef: hookHarness.useRef,
    useCallback: hookHarness.useCallback,
    useEffect: hookHarness.useEffect,
  };
});

import { AgentHubRunnerSidecarCard } from '../src/components/AgentHubRunnerSidecarCard';
import { SettingsSwitchRow } from '../src/components/Primitives';
import {
  mergeHubAccountBindingStatus,
  resolveRunnerBindAction,
} from '../src/components/runnerSidecarHelpers';
import type { OsmatProductStore } from '../src/types/product';
import { findButtons, findElements, getText, makeStatus } from './helpers/runnerSidecarTestHelpers';

afterEach(() => {
  vi.unstubAllGlobals();
  hookHarness.reset();
});

describe('resolveRunnerBindAction & mergeHubAccountBindingStatus on account mismatch', () => {
  it('returns forceRebind: true when boundGateway matches but accountBindingMismatch is true or accountBindingConfirmed is false', () => {
    const mismatchZh = resolveRunnerBindAction(
      makeStatus({
        boundGateway: 'https://hub.example.test',
        remoteConnected: true,
        accountBindingConfirmed: false,
        accountBindingMismatch: true,
      }),
      true,
      'https://hub.example.test/',
      'zh',
    );
    expect(mismatchZh).toEqual({
      forceRebind: true,
      idleLabel: '重新绑定当前网关',
      busyLabel: '重新绑定中…',
    });

    const unconfirmedEn = resolveRunnerBindAction(
      makeStatus({
        boundGateway: 'https://hub.example.test',
        remoteConnected: true,
        accountBindingConfirmed: false,
      }),
      true,
      'https://hub.example.test',
      'en',
    );
    expect(unconfirmedEn).toEqual({
      forceRebind: true,
      idleLabel: 'Rebind Current Gateway',
      busyLabel: 'Rebinding…',
    });

    const confirmed = resolveRunnerBindAction(
      makeStatus({
        boundGateway: 'https://hub.example.test',
        remoteConnected: true,
        accountBindingConfirmed: true,
        accountBindingMismatch: false,
      }),
      true,
      'https://hub.example.test',
      'zh',
    );
    expect(confirmed).toBeNull();

    const unbound = resolveRunnerBindAction(
      makeStatus({
        boundGateway: null,
        accountBindingConfirmed: false,
        accountBindingMismatch: false,
      }),
      true,
      'https://hub.example.test',
      'zh',
    );
    expect(unbound?.forceRebind).toBe(false);
  });

  it('merges boolean account binding status fields from local hub onto native Tauri status', () => {
    const native = makeStatus({ boundGateway: 'https://hub.example.test', pid: 9999 });
    const merged = mergeHubAccountBindingStatus(native, {
      accountBindingConfirmed: false,
      accountBindingMismatch: true,
    });
    expect(merged.pid).toBe(9999);
    expect(merged.accountBindingConfirmed).toBe(false);
    expect(merged.accountBindingMismatch).toBe(true);
    expect(mergeHubAccountBindingStatus(native, null)).toBe(native);
  });
});

describe('AgentHubRunnerSidecarCard account mismatch rendering', () => {
  it('renders account mismatch warning and primary Rebind button in browser HTTP mode', async () => {
    const statusPayload = makeStatus({
      boundGateway: 'https://hub.example.test',
      remoteConnected: true,
      accountBindingConfirmed: false,
      accountBindingMismatch: true,
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/desktop/osmat-runner/status')) {
        return new Response(JSON.stringify({ ok: true, runner: statusPayload }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/desktop/osmat-runner/auto-bind')) {
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body ?? '{}'))).toEqual({ forceRebind: true });
        return new Response(
          JSON.stringify({
            ok: true,
            status: { ...statusPayload, accountBindingConfirmed: true, accountBindingMismatch: false },
            message: '已重新绑定',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const pushToast = vi.fn();
    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'windows' },
      selectedWorkspacePath: 'C:\\repo',
      pushToast,
      settings: {
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-account-2',
        agentHubBaseUrl: 'https://hub.example.test',
      },
    } as unknown as OsmatProductStore;

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));

    hookHarness.beginRender();
    const tree = AgentHubRunnerSidecarCard({ store });
    const warning = findElements(tree, (el) => el.props?.role === 'status')[0];
    expect(warning).toBeDefined();
    expect(getText(warning.props.children)).toContain('当前登录账号与本机执行器已绑定账号不一致');

    const rebindBtn = findElements(
      tree,
      (el) => el.type === 'button' && getText(el.props?.children).includes('重新绑定当前网关'),
    )[0];
    expect(rebindBtn).toBeDefined();
    expect(String(rebindBtn.props.className)).toContain('btn-primary');

    (rebindBtn.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/v1/desktop/osmat-runner/auto-bind'))).toBe(true);
  });

  it('merges local hub account mismatch state in Tauri desktop mode (inTauri === true)', async () => {
    const nativeStatus = makeStatus({
      running: true,
      boundGateway: 'https://hub.example.test',
      remoteConnected: true,
    });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async (cmd: string) => {
          if (cmd === 'osmat_runner_status') return nativeStatus;
          throw new Error(`Unexpected IPC cmd: ${cmd}`);
        }),
      },
      location: { origin: 'http://127.0.0.1:4390', protocol: 'http:', hostname: '127.0.0.1', port: '4390', pathname: '/' },
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/osmat-runner/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            runner: { ...nativeStatus, accountBindingConfirmed: false, accountBindingMismatch: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'windows' },
      selectedWorkspacePath: 'C:\\repo',
      pushToast: vi.fn(),
      settings: {
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-account-2',
        agentHubBaseUrl: 'https://hub.example.test',
      },
    } as unknown as OsmatProductStore;

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 15));

    hookHarness.beginRender();
    const tree = AgentHubRunnerSidecarCard({ store });
    const warning = findElements(tree, (el) => el.props?.role === 'status')[0];
    expect(warning).toBeDefined();
    expect(getText(warning.props.children)).toContain('当前登录账号与本机执行器已绑定账号不一致');

    const rebindBtn = findElements(
      tree,
      (el) => el.type === 'button' && getText(el.props?.children).includes('重新绑定当前网关'),
    )[0];
    expect(rebindBtn).toBeDefined();
  });

  it('merges hub account mismatch when Tauri runner is stopped (running === false)', async () => {
    const stoppedNative = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: false,
      boundGateway: 'https://hub.example.test',
      remoteConnected: null,
      pid: null,
    });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async (cmd: string) => {
          if (cmd === 'osmat_runner_status') return stoppedNative;
          throw new Error(`Unexpected IPC cmd: ${cmd}`);
        }),
      },
      location: { origin: 'http://127.0.0.1:4390', protocol: 'http:', hostname: '127.0.0.1', port: '4390', pathname: '/' },
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/osmat-runner/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            runner: { ...stoppedNative, accountBindingConfirmed: false, accountBindingMismatch: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'windows' },
      selectedWorkspacePath: 'C:\\repo',
      pushToast: vi.fn(),
      settings: {
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-account-2',
        agentHubBaseUrl: 'https://hub.example.test',
      },
    } as unknown as OsmatProductStore;

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 15));

    hookHarness.beginRender();
    const tree = AgentHubRunnerSidecarCard({ store });
    const warning = findElements(tree, (el) => el.props?.role === 'status')[0];
    expect(warning).toBeDefined();
    expect(getText(warning.props.children)).toContain('当前登录账号与本机执行器已绑定账号不一致');
    const rebindBtn = findButtons(tree).find((b) => getText(b.props.children).includes('重新绑定当前网关'));
    expect(rebindBtn).toBeDefined();
  });

  it('preserves account mismatch banner and Rebind CTA after Tauri start, stop, migrate, autoStart, and takeover actions', async () => {
    const baseStopped = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      boundGateway: 'https://hub.example.test',
      legacyMigrationAvailable: true,
      autoStartWithOsmat: true,
      remoteConnected: true,
    });
    const baseRunning = makeStatus({
      state: 'managed_running',
      running: true,
      managedByOsmat: true,
      boundGateway: 'https://hub.example.test',
      legacyMigrationAvailable: true,
      autoStartWithOsmat: true,
      remoteConnected: true,
    });
    const baseExternalLegacy = makeStatus({
      state: 'external_running',
      running: true,
      managedByOsmat: false,
      runningBinaryKind: 'legacy-agenthub-runner',
      boundGateway: 'https://hub.example.test',
      remoteConnected: true,
    });

    let initialStatus = baseStopped;
    const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'osmat_runner_status') return initialStatus;
      if (cmd === 'osmat_runner_start') return { ok: true, status: baseRunning, message: 'started' };
      if (cmd === 'osmat_runner_stop') return { ok: true, status: baseStopped, message: 'stopped' };
      if (cmd === 'osmat_runner_migrate_legacy_config') {
        return { ok: true, status: { ...baseStopped, legacyMigrationAvailable: false }, message: 'migrated' };
      }
      if (cmd === 'osmat_runner_set_auto_start') {
        return { ...baseStopped, autoStartWithOsmat: Boolean(args?.enabled) };
      }
      if (cmd === 'osmat_runner_takeover_legacy') {
        return { ok: true, status: baseRunning, message: 'taken over' };
      }
      throw new Error(`Unexpected IPC cmd: ${cmd}`);
    });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: { invoke: invokeMock },
      location: { origin: 'http://127.0.0.1:4390', protocol: 'http:', hostname: '127.0.0.1', port: '4390', pathname: '/' },
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/osmat-runner/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            runner: { ...baseStopped, accountBindingConfirmed: false, accountBindingMismatch: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'windows' },
      selectedWorkspacePath: 'C:\\repo',
      pushToast: vi.fn(),
      settings: {
        hasAgentHubAuth: true,
        agentHubAuthFingerprint: 'fp-account-2',
        agentHubBaseUrl: 'https://hub.example.test',
      },
    } as unknown as OsmatProductStore;

    const assertMismatchVisible = () => {
      hookHarness.beginRender();
      const tree = AgentHubRunnerSidecarCard({ store });
      const warning = findElements(tree, (el) => el.props?.role === 'status')[0];
      expect(warning).toBeDefined();
      expect(getText(warning.props.children)).toContain('当前登录账号与本机执行器已绑定账号不一致');
      expect(findButtons(tree).find((b) => getText(b.props.children).includes('重新绑定当前网关'))).toBeDefined();
      return tree;
    };

    // Initial stopped mount
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 15));
    let tree = assertMismatchVisible();

    // 1) Start
    const startBtn = findButtons(tree).find((b) => getText(b.props.children).includes('启动 osmat-runner'))!;
    await (startBtn.props.onClick as () => Promise<void>)();
    tree = assertMismatchVisible();

    // 2) Stop
    const stopBtn = findButtons(tree).find((b) => getText(b.props.children).includes('停止托管 Runner'))!;
    await (stopBtn.props.onClick as () => Promise<void>)();
    tree = assertMismatchVisible();

    // 3) Toggle autoStart
    const autoStartSwitch = findElements(tree, (el) => el.type === SettingsSwitchRow)[0]!;
    await (autoStartSwitch.props.onChange as (next: boolean) => Promise<void>)(false);
    tree = assertMismatchVisible();

    // 4) Migrate legacy
    const migrateBtn = findButtons(tree).find((b) => getText(b.props.children).includes('无损迁移'))!;
    await (migrateBtn.props.onClick as () => Promise<void>)();
    assertMismatchVisible();

    // 5) Takeover legacy
    hookHarness.reset();
    initialStatus = baseExternalLegacy;
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 15));
    tree = assertMismatchVisible();
    const takeoverBtn = findButtons(tree).find((b) => getText(b.props.children).includes('切换为 Osmat 内置执行器'))!;
    await (takeoverBtn.props.onClick as () => Promise<void>)();
    assertMismatchVisible();
  });
});
