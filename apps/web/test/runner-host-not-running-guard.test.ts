/**
 * Regression tests for `hostNotRunning` badge and button gating in AgentHubRunnerSidecarCard:
 * - `resolveRunnerStateBadge` returns `pill-warn` with localized zh/en labels when `hostNotRunning` is true
 * - Start disables on `hostNotRunning && !managedByOsmat` while allowing restart of hung managed runners
 * - Bind/Rebind disables on `portOccupiedByOther` or `hostNotRunning`
 * - Refresh disables while `loading || actionBusy` to prevent concurrent polls from overwriting mutations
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

import {
  AgentHubRunnerSidecarCard,
  resolveRunnerStateBadge,
} from '../src/components/AgentHubRunnerSidecarCard';
import { IconAlertFence } from '../src/components/Icons';
import type { OsmatProductStore } from '../src/types/product';
import type { DesktopOsmatRunnerStatus } from '../src/utils/tauriHostBridge';
import { findButtons, findElements, getText, makeStatus } from './helpers/runnerSidecarTestHelpers';

function makeTauriStore(pushToast = vi.fn()): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows' },
    selectedWorkspacePath: 'C:\\Work\\repo',
    settings: {
      agentHubBaseUrl: 'https://hub.example.test',
      hasAgentHubAuth: true,
    },
    pushToast,
  } as unknown as OsmatProductStore;
}

function stubTauriWindow(invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
}

async function renderLoadedCard(
  status: DesktopOsmatRunnerStatus,
  invokeOverride?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
) {
  const invoke =
    invokeOverride ??
    vi.fn(async (cmd: string) => {
      if (cmd === 'osmat_runner_status') return status;
      throw new Error(`unexpected cmd: ${cmd}`);
    });
  stubTauriWindow(invoke);
  const store = makeTauriStore();
  hookHarness.beginRender();
  AgentHubRunnerSidecarCard({ store });
  hookHarness.flushEffect();
  await new Promise((r) => setTimeout(r, 0));

  hookHarness.beginRender();
  const tree = AgentHubRunnerSidecarCard({ store });
  hookHarness.flushEffect();
  return { tree, store, invoke };
}

describe('AgentHubRunnerSidecarCard hostNotRunning badge and button gating', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    hookHarness.reset();
  });

  it('returns pill-warn with localized zh/en labels when hostNotRunning is true while keeping portOccupiedByOther highest priority', () => {
    const hostUnresponsive = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: false,
      hostNotRunning: true,
    });
    expect(resolveRunnerStateBadge(hostUnresponsive, 'zh')).toEqual({
      cls: 'pill-warn',
      label: '主循环未响应',
    });
    expect(resolveRunnerStateBadge(hostUnresponsive, 'en')).toEqual({
      cls: 'pill-warn',
      label: 'Host Unresponsive',
    });

    const bothConflictAndHostDown = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: false,
      portOccupiedByOther: true,
      hostNotRunning: true,
    });
    expect(resolveRunnerStateBadge(bothConflictAndHostDown, 'zh')).toEqual({
      cls: 'pill-warn',
      label: '端口被其他进程占用',
    });
  });

  it('renders pill-warn with IconAlertFence and disables Start and Bind when external runner reports hostNotRunning', async () => {
    const status = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: false,
      hostNotRunning: true,
      binaryFound: true,
      boundGateway: null,
      pid: 9001,
      lastError: 'osmat-runner 主循环未响应，请等待恢复后重试。',
    });
    const { tree } = await renderLoadedCard(status);

    const pill = findElements(
      tree,
      (el) => el.type === 'span' && String(el.props?.className ?? '').includes('pill-warn'),
    )[0];
    expect(pill).toBeDefined();
    expect(getText(pill.props.children)).toContain('主循环未响应');
    expect(findElements(pill.props.children, (el) => el.type === IconAlertFence)).toHaveLength(1);

    const buttons = findButtons(tree);
    const startBtn = buttons.find((b) => getText(b.props.children).includes('启动 osmat-runner'));
    const bindBtn = buttons.find((b) => getText(b.props.children).includes('复用平台账号一键绑定'));
    expect(startBtn).toBeDefined();
    expect(startBtn?.props.disabled).toBe(true);
    expect(bindBtn).toBeDefined();
    expect(bindBtn?.props.disabled).toBe(true);
  });

  it('keeps Start enabled for managed hostNotRunning runner while still disabling Bind/Rebind', async () => {
    const status = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      hostNotRunning: true,
      binaryFound: true,
      boundGateway: 'https://old-gateway.example.test',
      remoteConnected: false,
      pid: 9002,
    });
    const { tree } = await renderLoadedCard(status);

    const buttons = findButtons(tree);
    const startBtn = buttons.find((b) => getText(b.props.children).includes('启动 osmat-runner'));
    const rebindBtn = buttons.find((b) => getText(b.props.children).includes('重新绑定当前网关'));
    expect(startBtn).toBeDefined();
    expect(startBtn?.props.disabled).toBe(false);
    expect(rebindBtn).toBeDefined();
    expect(rebindBtn?.props.disabled).toBe(true);
  });

  it('disables Bind/Rebind when portOccupiedByOther is true', async () => {
    const status = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: false,
      portOccupiedByOther: true,
      binaryFound: true,
      boundGateway: null,
      pid: null,
    });
    const { tree } = await renderLoadedCard(status);

    const buttons = findButtons(tree);
    const startBtn = buttons.find((b) => getText(b.props.children).includes('启动 osmat-runner'));
    const bindBtn = buttons.find((b) => getText(b.props.children).includes('复用平台账号一键绑定'));
    expect(startBtn?.props.disabled).toBe(true);
    expect(bindBtn?.props.disabled).toBe(true);
  });

  it('disables Refresh button while actionBusy is true and re-enables it after the action settles', async () => {
    const stoppedStatus = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: false,
      binaryFound: true,
      pid: null,
    });
    const runningStatus = makeStatus({
      state: 'managed_running',
      running: true,
      managedByOsmat: true,
    });

    let resolveStart: ((value: unknown) => void) | null = null;
    const invoke = vi.fn((cmd: string) => {
      if (cmd === 'osmat_runner_status') return Promise.resolve(stoppedStatus);
      if (cmd === 'osmat_runner_start') {
        return new Promise((resolve) => {
          resolveStart = resolve;
        });
      }
      return Promise.reject(new Error(`unexpected cmd: ${cmd}`));
    });

    const { tree, store } = await renderLoadedCard(stoppedStatus, invoke);
    const initialButtons = findButtons(tree);
    const refreshBefore = initialButtons.find((b) => getText(b.props.children).includes('刷新'));
    const startBtn = initialButtons.find((b) => getText(b.props.children).includes('启动 osmat-runner'));
    expect(refreshBefore?.props.disabled).toBe(false);
    expect(startBtn?.props.disabled).toBe(false);

    // Trigger Start and keep IPC pending -> actionBusy === true
    (startBtn?.props.onClick as () => void)();
    hookHarness.beginRender();
    const busyTree = AgentHubRunnerSidecarCard({ store });
    const refreshDuring = findButtons(busyTree).find((b) => getText(b.props.children).includes('刷新'));
    expect(refreshDuring).toBeDefined();
    expect(refreshDuring?.props.disabled).toBe(true);

    // Resolve Start -> actionBusy === false
    resolveStart?.({ ok: true, status: runningStatus, message: 'started' });
    await new Promise((r) => setTimeout(r, 0));
    hookHarness.beginRender();
    const settledTree = AgentHubRunnerSidecarCard({ store });
    const refreshAfter = findButtons(settledTree).find((b) => getText(b.props.children).includes('刷新'));
    expect(refreshAfter).toBeDefined();
    expect(refreshAfter?.props.disabled).toBe(false);
  });

  it('renders dedicated Starting badge and disables Start button while runnerStarting is true', async () => {
    const startingManaged = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      runnerStarting: true,
      binaryFound: true,
      pid: 4242,
    });
    expect(resolveRunnerStateBadge(startingManaged, 'zh')).toEqual({ cls: 'pill-warn', label: '启动中…' });
    expect(resolveRunnerStateBadge(startingManaged, 'en')).toEqual({ cls: 'pill-warn', label: 'Starting…' });

    const startingExternalOutsidePath = makeStatus({
      state: 'binary_missing',
      running: false,
      managedByOsmat: false,
      runnerStarting: true,
      binaryFound: false,
      pid: null,
    });
    expect(resolveRunnerStateBadge(startingExternalOutsidePath, 'zh')).toEqual({ cls: 'pill-warn', label: '启动中…' });

    // Higher-priority portOccupiedByOther and hostNotRunning still take precedence over runnerStarting.
    expect(
      resolveRunnerStateBadge(makeStatus({ ...startingManaged, portOccupiedByOther: true }), 'zh'),
    ).toEqual({ cls: 'pill-warn', label: '端口被其他进程占用' });
    expect(
      resolveRunnerStateBadge(makeStatus({ ...startingManaged, hostNotRunning: true }), 'zh'),
    ).toEqual({ cls: 'pill-warn', label: '主循环未响应' });

    const { tree } = await renderLoadedCard(startingManaged);
    const pills = findElements(
      tree,
      (el) => el.type === 'span' && typeof el.props.className === 'string' && el.props.className.includes('pill'),
    );
    expect(pills.some((p) => getText(p.props.children).includes('启动中…'))).toBe(true);

    const buttons = findButtons(tree);
    const startBtn = buttons.find((b) => getText(b.props.children).includes('启动中…'));
    expect(startBtn).toBeDefined();
    expect(startBtn?.props.disabled).toBe(true);
    expect(startBtn?.props['aria-busy']).toBe(true);
  });
});
