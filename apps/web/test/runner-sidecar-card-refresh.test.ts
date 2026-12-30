/**
 * Behavioral regressions for `AgentHubRunnerSidecarCard` post-action `onRunnerMutated` refresh
 * and wiring from `AgentHubRemoteCard`.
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
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T {
      return fn;
    },
    useMemo<T>(fn: () => T): T {
      return fn();
    },
    useSyncExternalStore<T>(_subscribe: () => () => void, getSnapshot: () => T): T {
      return getSnapshot();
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
    useMemo: hookHarness.useMemo,
    useSyncExternalStore: hookHarness.useSyncExternalStore,
    useEffect: hookHarness.useEffect,
  };
});

import { AgentHubRunnerSidecarCard } from '../src/components/AgentHubRunnerSidecarCard';
import { AgentHubRemoteCard } from '../src/components/AgentHubRemoteCard';
import { SegmentedControl } from '../src/components/Primitives';
import type { AgentHubGlobalStore } from '../src/state/agentHubDiff';
import type { OsmatProductStore } from '../src/types/product';
import { findButtons, findElements, getText, makeStatus } from './helpers/runnerSidecarTestHelpers';

function makeStore(pushToast = vi.fn()): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'win32' },
    selectedWorkspacePath: '/tmp/ws',
    settings: {
      hasAgentHubAuth: true,
      agentHubBaseUrl: 'https://hub.example.com',
      agentHubAuthFingerprint: 'fp-1',
    },
    pushToast,
  } as unknown as OsmatProductStore;
}

function stubTauriWindow(invoke: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4390', href: 'http://127.0.0.1:4390/', pathname: '/' },
    __TAURI_INTERNALS__: { invoke },
  });
}

describe('AgentHubRunnerSidecarCard onRunnerMutated refresh callback', () => {
  afterEach(() => {
    hookHarness.reset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('invokes onRunnerMutated after successful start, stop, bind, migrate, and takeover in Tauri mode (never on render)', async () => {
    const stoppedStatus = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      binaryFound: true,
      boundGateway: null,
      legacyMigrationAvailable: true,
    });
    const externalStatus = makeStatus({
      state: 'external_running',
      running: true,
      managedByOsmat: false,
      binaryFound: true,
      boundGateway: null,
      runningBinaryKind: 'legacy-agenthub-runner',
    });
    let currentStatus = stoppedStatus;
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'osmat_runner_status') return currentStatus;
      if (cmd === 'osmat_runner_start') return { ok: true, status: makeStatus({ state: 'managed_running', running: true }), message: 'started' };
      if (cmd === 'osmat_runner_stop') return { ok: true, status: stoppedStatus, message: 'stopped' };
      if (cmd === 'osmat_runner_migrate_legacy_config') return { ok: true, status: { ...stoppedStatus, legacyMigrationAvailable: false }, message: 'migrated' };
      if (cmd === 'osmat_runner_takeover_legacy') return { ok: true, status: makeStatus({ state: 'managed_running', running: true }), message: 'taken over' };
      throw new Error(`unexpected ${cmd}`);
    });
    stubTauriWindow(invoke);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true, status: makeStatus({ boundGateway: 'https://hub.example.com' }), message: 'bound' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })),
    );

    const onRunnerMutated = vi.fn();
    const store = makeStore();

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store, onRunnerMutated });
    expect(onRunnerMutated).not.toHaveBeenCalled();
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));
    expect(onRunnerMutated).not.toHaveBeenCalled();

    hookHarness.beginRender();
    const tree = AgentHubRunnerSidecarCard({ store, onRunnerMutated });
    const buttons = findButtons(tree);
    const clickByText = async (list: ReturnType<typeof findButtons>, needle: string) => {
      const btn = list.find((b) => getText(b.props.children).includes(needle));
      expect(btn, `missing button containing "${needle}"`).toBeTruthy();
      await (btn!.props.onClick as () => Promise<void>)();
      await new Promise((r) => setTimeout(r, 0));
    };

    await clickByText(buttons, '启动 osmat-runner');
    await vi.waitFor(() => expect(onRunnerMutated).toHaveBeenCalledTimes(1));

    await clickByText(buttons, '停止托管 Runner');
    await vi.waitFor(() => expect(onRunnerMutated).toHaveBeenCalledTimes(2));

    await clickByText(buttons, '一键绑定');
    await vi.waitFor(() => expect(onRunnerMutated).toHaveBeenCalledTimes(3));

    await clickByText(buttons, '无损迁移');
    await vi.waitFor(() => expect(onRunnerMutated).toHaveBeenCalledTimes(4));

    // Switch status to external_running to exercise takeover action
    hookHarness.reset();
    currentStatus = externalStatus;
    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store, onRunnerMutated });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));
    hookHarness.beginRender();
    const takeoverTree = AgentHubRunnerSidecarCard({ store, onRunnerMutated });
    await clickByText(findButtons(takeoverTree), '切换为 Osmat 内置执行器');
    await vi.waitFor(() => expect(onRunnerMutated).toHaveBeenCalledTimes(5));
  });

  it('invokes onRunnerMutated on successful HTTP actions and skips it when an HTTP action fails', async () => {
    const baseStatus = makeStatus({
      state: 'stopped',
      running: false,
      managedByOsmat: true,
      binaryFound: true,
      boundGateway: null,
      legacyMigrationAvailable: true,
    });
    let failNextStart = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/v1/desktop/osmat-runner/status')) {
          return new Response(JSON.stringify({ ok: true, runner: baseStatus }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v1/desktop/osmat-runner/start')) {
          if (failNextStart) {
            failNextStart = false;
            return new Response(JSON.stringify({ ok: false, error: 'boom' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ ok: true, runner: makeStatus({ state: 'managed_running', running: true }), message: 'ok' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v1/desktop/osmat-runner/migrate-legacy')) {
          return new Response(JSON.stringify({ ok: true, runner: { ...baseStatus, legacyMigrationAvailable: false }, message: 'migrated' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      }),
    );

    const onRunnerMutated = vi.fn();
    const store = makeStore();

    hookHarness.beginRender();
    AgentHubRunnerSidecarCard({ store, onRunnerMutated });
    hookHarness.flushEffect();
    await new Promise((r) => setTimeout(r, 0));

    hookHarness.beginRender();
    const tree = AgentHubRunnerSidecarCard({ store, onRunnerMutated });
    const buttons = findButtons(tree);
    const startBtn = buttons.find((b) => getText(b.props.children).includes('启动 osmat-runner'))!;
    const migrateBtn = buttons.find((b) => getText(b.props.children).includes('无损迁移'))!;

    await (startBtn.props.onClick as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 0));
    expect(onRunnerMutated).not.toHaveBeenCalled();

    await (startBtn.props.onClick as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 0));
    expect(onRunnerMutated).toHaveBeenCalledTimes(1);

    await (migrateBtn.props.onClick as () => Promise<void>)();
    await new Promise((r) => setTimeout(r, 0));
    expect(onRunnerMutated).toHaveBeenCalledTimes(2);
  });

  it('wires AgentHubRemoteCard runner tab onRunnerMutated to refreshSnapshot({ silent: true, forceHello: true, forceLocalRefresh: true })', () => {
    const refreshSnapshot = vi.fn(async () => undefined);
    const agentHub = {
      configured: true,
      loading: false,
      error: '',
      streamState: 'connected',
      browserOnline: true,
      gatewayPhase: 'live',
      controlPhase: 'readonly',
      lastSyncedAt: Date.now(),
      fromCache: false,
      runners: [],
      onlineRunners: [],
      sessions: [],
      activeTarget: null,
      refreshSnapshot,
    } as unknown as AgentHubGlobalStore;

    hookHarness.beginRender();
    const initialTree = AgentHubRemoteCard({ store: makeStore(), agentHub });
    const tabs = findElements(initialTree, (el) => el.type === SegmentedControl)[0];
    expect(tabs).toBeTruthy();
    (tabs!.props.onChange as (v: string) => void)('runner');

    hookHarness.beginRender();
    const runnerTree = AgentHubRemoteCard({ store: makeStore(), agentHub });
    const sidecar = findElements(runnerTree, (el) => el.type === AgentHubRunnerSidecarCard)[0];
    expect(sidecar).toBeTruthy();
    const cb = sidecar!.props.onRunnerMutated as (() => Promise<void>) | undefined;
    expect(typeof cb).toBe('function');
    void cb!();
    expect(refreshSnapshot).toHaveBeenCalledWith({
      silent: true,
      forceHello: true,
      forceLocalRefresh: true,
    });
  });
});
