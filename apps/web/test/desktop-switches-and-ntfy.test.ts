/**
 * Regression suite for desktop startup switches:
 * - Typed IPC result objects from `setDesktopRunnerAutoStart` and `setDesktopLaunchAtLogin`
 * - `SettingsSystemPanel` pending locks, monotonic sequence guards (slow status load + rapid clicks), and IPC failure rollback + error toast
 * - `AgentHubRunnerSidecarCard` IPC failure rollback (no false disable/success toast)
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';

// Minimal deterministic React hook harness for behavioral component tests under Vitest node env
const hookSlots: unknown[] = [];
let hookCursor = 0;
let effectCleanups: Array<() => void> = [];
let activeEffects: Array<{ fn: () => void | (() => void); deps?: unknown[]; prevDeps?: unknown[]; cleanup?: () => void }> = [];

function resetHooks(): void {
  for (const fn of effectCleanups) fn();
  effectCleanups = [];
  activeEffects = [];
  hookSlots.length = 0;
  hookCursor = 0;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookCursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const cur = hookSlots[idx] as T;
        hookSlots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(cur) : next;
      };
      return [hookSlots[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookCursor++;
      if (!(idx in hookSlots)) {
        hookSlots[idx] = { current: initial };
      }
      return hookSlots[idx] as { current: T };
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const idx = hookCursor++;
      const prev = activeEffects[idx];
      const changed = !prev || !deps || !prev.prevDeps || deps.some((d, i) => !Object.is(d, prev.prevDeps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn();
        activeEffects[idx] = { fn, deps, prevDeps: deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        if (typeof cleanup === 'function') effectCleanups.push(cleanup);
      }
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useContext: <T,>(ctx: { _currentValue?: T }) => ctx._currentValue as T,
  };
});

import {
  setDesktopLaunchAtLogin,
  setDesktopRunnerAutoStart,
  type DesktopOsmatRunnerStatus,
} from '../src/utils/tauriHostBridge';
import { SettingsSystemPanel } from '../src/components/SettingsPluginsAndSystemPanels';
import { AgentHubRunnerSidecarCard } from '../src/components/AgentHubRunnerSidecarCard';
import { SettingsSwitchRow } from '../src/components/Primitives';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';

const origWindow = globalThis.window;

function makeRunnerStatus(overrides: Partial<DesktopOsmatRunnerStatus> = {}): DesktopOsmatRunnerStatus {
  return {
    state: 'managed_running',
    running: true,
    managedByOsmat: true,
    supervisedBy: 'tauri-host',
    binaryFound: true,
    binaryName: 'osmat-runner.exe',
    binaryPath: 'C:\\Osmat\\runner\\osmat-runner.exe',
    port: 4200,
    consoleUrl: 'http://127.0.0.1:4200',
    deviceId: 'dev-123',
    deviceName: 'PC-1',
    boundGateway: 'https://hub.example.test',
    configDir: '~/.Osmat/runner',
    configSource: 'osmat-home',
    legacyMigrationAvailable: false,
    autoStartWithOsmat: true,
    launchAtLogin: false,
    pid: 1234,
    lastError: null,
    ...overrides,
  };
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if ('type' in cur && 'props' in cur) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      if (el.props && 'children' in el.props) visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

function makeFakeStore(toasts: string[]): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows' },
    settings: { smartPcActiveMute: true, fcmEnabled: true, notificationsEnabled: true },
    androidStatus: null,
    pushToast: (msg: string) => { toasts.push(msg); },
    updateSettings: vi.fn(async () => true),
  } as unknown as OsmatProductStore;
}

describe('Desktop startup switches IPC outcomes, rollback, and race protection', () => {
  beforeEach(() => {
    resetHooks();
  });

  afterEach(() => {
    resetHooks();
    (globalThis as unknown as { window?: unknown }).window = origWindow;
    vi.restoreAllMocks();
  });

  it('returns typed IPC outcomes from setDesktopRunnerAutoStart and setDesktopLaunchAtLogin', async () => {
    // Non-Tauri host
    (globalThis as unknown as { window?: unknown }).window = {};
    expect(await setDesktopRunnerAutoStart(true)).toEqual({
      ok: false,
      status: null,
      error: 'Desktop host unavailable',
    });
    expect(await setDesktopLaunchAtLogin(true)).toEqual({
      ok: false,
      enabled: false,
      error: 'Desktop host unavailable',
    });

    // Tauri host success & failure
    let shouldFail = false;
    const invoke = vi.fn(async (cmd: string, args?: { enabled?: boolean }) => {
      if (shouldFail) throw new Error(`${cmd} failed`);
      if (cmd === 'osmat_runner_set_auto_start') return makeRunnerStatus({ autoStartWithOsmat: Boolean(args?.enabled) });
      if (cmd === 'osmat_set_launch_at_login') return Boolean(args?.enabled);
      return null;
    });
    (globalThis as unknown as { window?: unknown }).window = { __TAURI_INTERNALS__: { invoke } };

    const okRunner = await setDesktopRunnerAutoStart(false);
    expect(okRunner.ok).toBe(true);
    expect(okRunner.status?.autoStartWithOsmat).toBe(false);

    const okLogin = await setDesktopLaunchAtLogin(true);
    expect(okLogin).toEqual({ ok: true, enabled: true });

    shouldFail = true;
    const failRunner = await setDesktopRunnerAutoStart(true);
    expect(failRunner).toEqual({ ok: false, status: null, error: 'osmat_runner_set_auto_start failed' });

    const failLogin = await setDesktopLaunchAtLogin(true);
    expect(failLogin).toEqual({ ok: false, enabled: false, error: 'osmat_set_launch_at_login failed' });
  });

  it('rolls back state, shows error toasts on IPC failure, blocks overlapping clicks, and ignores stale status loads', async () => {
    let resolveInitialStatus!: (val: DesktopOsmatRunnerStatus) => void;
    let resolveAutoStart!: (val: DesktopOsmatRunnerStatus) => void;
    let rejectLogin!: (err: Error) => void;
    let autoStartCalls = 0;

    const invoke = vi.fn((cmd: string) => {
      if (cmd === 'osmat_runner_status') {
        return new Promise<DesktopOsmatRunnerStatus>((r) => { resolveInitialStatus = r; });
      }
      if (cmd === 'osmat_runner_set_auto_start') {
        autoStartCalls += 1;
        return new Promise<DesktopOsmatRunnerStatus>((r) => { resolveAutoStart = r; });
      }
      if (cmd === 'osmat_set_launch_at_login') {
        return new Promise<boolean>((_r, rej) => { rejectLogin = rej; });
      }
      return Promise.resolve(null);
    });
    (globalThis as unknown as { window?: unknown }).window = { __TAURI_INTERNALS__: { invoke } };

    const toasts: string[] = [];
    const store = makeFakeStore(toasts);
    const render = () => {
      hookCursor = 0;
      return SettingsSystemPanel({
        store,
        inTauriHost: true,
        isMobile: false,
        prefs: DEFAULT_UI_PREFS,
        updateUiPrefs: () => {},
        resetAppearance: async () => {},
      });
    };

    const getSwitches = (tree: ReactNode) =>
      findElements(tree, (el) => el.type === SettingsSwitchRow);

    // Initial render: runnerAutoStart = true, launchAtLogin = false
    let switches = getSwitches(render());
    const runnerSwitch = switches[1]!;
    const loginSwitch = switches[2]!;
    expect(runnerSwitch.props.checked).toBe(true);
    expect(loginSwitch.props.checked).toBe(false);

    // Click runnerAutoStart -> false while initial status load is still pending
    (runnerSwitch.props.onChange as (v: boolean) => void)(false);
    // Re-render while pending: switch should be optimistically false and disabled
    switches = getSwitches(render());
    expect(switches[1]!.props.checked).toBe(false);
    expect(switches[1]!.props.disabled).toBe(true);

    // Overlapping second click while pending must be ignored
    (switches[1]!.props.onChange as (v: boolean) => void)(true);
    expect(autoStartCalls).toBe(1);

    // Slow initial status arrives with stale autoStartWithOsmat: true — must NOT overwrite user's toggle!
    resolveInitialStatus(makeRunnerStatus({ autoStartWithOsmat: true, launchAtLogin: true }));
    await new Promise((r) => setTimeout(r, 0));
    switches = getSwitches(render());
    expect(switches[1]!.props.checked).toBe(false);
    expect(switches[2]!.props.checked).toBe(true); // launchAtLogin wasn't touched yet, so it accepts initial load

    // Resolve runnerAutoStart IPC -> confirmed false, pending clears
    resolveAutoStart(makeRunnerStatus({ autoStartWithOsmat: false }));
    await new Promise((r) => setTimeout(r, 0));
    switches = getSwitches(render());
    expect(switches[1]!.props.checked).toBe(false);
    expect(switches[1]!.props.disabled).toBe(false);

    // Toggle launchAtLogin -> false, then simulate IPC failure: must roll back to true and show error toast
    (switches[2]!.props.onChange as (v: boolean) => void)(false);
    switches = getSwitches(render());
    expect(switches[2]!.props.checked).toBe(false);
    expect(switches[2]!.props.disabled).toBe(true);

    rejectLogin(new Error('registry denied'));
    await new Promise((r) => setTimeout(r, 0));
    switches = getSwitches(render());
    expect(switches[2]!.props.checked).toBe(true);
    expect(switches[2]!.props.disabled).toBe(false);
    expect(toasts.some((m) => m.includes('registry denied'))).toBe(true);
  });

  it('preserves status and shows error toast in AgentHubRunnerSidecarCard on IPC failure instead of false disable toast', async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'osmat_runner_status') {
        return makeRunnerStatus({ autoStartWithOsmat: true, launchAtLogin: true });
      }
      if (cmd === 'osmat_runner_set_auto_start') {
        throw new Error('runner ipc failed');
      }
      if (cmd === 'osmat_set_launch_at_login') {
        throw new Error('login ipc failed');
      }
      return null;
    });
    (globalThis as unknown as { window?: unknown }).window = { __TAURI_INTERNALS__: { invoke } };

    const toasts: string[] = [];
    const store = makeFakeStore(toasts);
    const renderCard = () => {
      hookCursor = 0;
      return AgentHubRunnerSidecarCard({ store });
    };

    // Initial render kicks off getDesktopOsmatRunnerStatus()
    renderCard();
    await new Promise((r) => setTimeout(r, 0));
    let tree = renderCard();
    let checkboxes = findElements(tree, (el) => el.type === 'input' && el.props.type === 'checkbox');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.props.checked).toBe(true);
    expect(checkboxes[1]!.props.checked).toBe(true);

    // Fail auto-start toggle -> stays true and pushes error toast
    (checkboxes[0]!.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: false },
    });
    await new Promise((r) => setTimeout(r, 0));
    tree = renderCard();
    checkboxes = findElements(tree, (el) => el.type === 'input' && el.props.type === 'checkbox');
    expect(checkboxes[0]!.props.checked).toBe(true);
    expect(toasts.at(-1)).toContain('runner ipc failed');

    // Fail launch-at-login toggle -> stays true (NOT flipped to false) and pushes error toast (NOT "已取消开机自启")
    (checkboxes[1]!.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: false },
    });
    await new Promise((r) => setTimeout(r, 0));
    tree = renderCard();
    checkboxes = findElements(tree, (el) => el.type === 'input' && el.props.type === 'checkbox');
    expect(checkboxes[1]!.props.checked).toBe(true);
    expect(toasts.at(-1)).toContain('login ipc failed');
    expect(toasts.at(-1)).not.toContain('已取消开机自启');
  });
});
