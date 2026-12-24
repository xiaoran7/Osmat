/**
 * Osmat — Web Terminal Cancellation, Workspace CWD Reset & Scroll-Up Anchor Regression Suite.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalExecResult } from '@osmat/protocol';
import {
  TerminalAndPrivilegePage,
  reconcileTerminalScroll,
  type TerminalScrollState,
} from '../src/components/TerminalAndPrivilegePage';
import { runProductTerminalExec } from '../src/state/productAndroidBridge';
import * as api from '../src/state/productApiClient';
import { useProductStoreAux } from '../src/state/useProductStoreAux';
import type { OsmatProductStore } from '../src/types/product';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createFakeStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'linux', workspaceRoot: '/ws' },
    androidStatus: null,
    terminalEngine: 'host-shell',
    setTerminalEngine: vi.fn(),
    terminalCwd: '/ws',
    terminalBusy: false,
    terminalHistory: [],
    commandHistoryRing: [],
    execTerminalCommand: vi.fn(),
    cancelTerminalCommand: vi.fn(),
    clearTerminalHistory: vi.fn(),
    sendTerminalToChat: vi.fn(),
    refreshAndroidStatus: vi.fn(),
    invokeShizukuAction: vi.fn(),
    invokeTermuxAction: vi.fn(),
    invokeMediaAction: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function findElementByProp(node: ReactNode, predicate: (props: Record<string, unknown>) => boolean): Record<string, unknown> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElementByProp(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (predicate(props)) return props;
  return findElementByProp(props.children as ReactNode, predicate);
}

describe('@osmat/web terminal abort, workspace CWD reset & scroll anchor', () => {
  it('returns exitCode 130 immediately when AbortSignal fires without falling back to Android or offline', async () => {
    const ac = new AbortController();
    const fetchJson = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBe(ac.signal);
      ac.abort();
      return { ok: false, status: 0, data: null };
    });
    const resolveAndroidNativeUrl = vi.fn(() => 'http://127.0.0.1:4391/v1/android/terminal/exec');

    const res = await runProductTerminalExec(
      { engine: 'host-shell', command: 'sleep 30', cwd: '/ws', signal: ac.signal },
      {
        mode: 'server-hub',
        resolveHubApiUrl: (p) => `http://127.0.0.1:4390${p}`,
        resolveAndroidNativeUrl,
        fetchJson,
        jsonPost: (method, body) => ({ method, body: JSON.stringify(body) }),
      },
    );

    expect(res).toMatchObject({ ok: false, exitCode: 130, timedOut: false, cwd: '/ws' });
    expect(res.stderr).toContain('取消');
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(resolveAndroidNativeUrl).not.toHaveBeenCalled();
  });

  it('aborts in-flight command via cancelTerminalCommand and resets terminalCwd on selectWorkspacePath("")', async () => {
    const activeSessionIdRef = { current: 's1' };
    const setWorkspace = vi.fn();
    const setSessions = vi.fn();
    const capturedSignals: AbortSignal[] = [];
    const resolvers: Array<(res: TerminalExecResult) => void> = [];

    vi.spyOn(api, 'execProductTerminal').mockImplementation((params) => {
      if (params.signal) capturedSignals.push(params.signal);
      return new Promise<TerminalExecResult>((resolve) => {
        resolvers.push(resolve);
      });
    });

    let hook!: ReturnType<typeof useProductStoreAux>;
    function Probe() {
      hook = useProductStoreAux({
        activeSessionIdRef,
        selectedWorkspacePath: '/ws/demo',
        setSelectedWorkspacePathState: setWorkspace,
        setSessions,
        pushToast: vi.fn(),
        addQuote: vi.fn(),
        setHostCapabilities: vi.fn(),
      });
      return null;
    }
    renderToStaticMarkup(createElement(Probe));

    const firstExec = hook.execTerminalCommand('sleep 20');
    expect(capturedSignals).toHaveLength(1);
    expect(capturedSignals[0]!.aborted).toBe(false);

    hook.cancelTerminalCommand();
    expect(capturedSignals[0]!.aborted).toBe(true);

    resolvers[0]!({
      ok: false,
      engine: 'host-shell',
      cwd: '/ws/demo',
      exitCode: 130,
      stdout: '',
      stderr: '命令已取消。',
      durationMs: 12,
      timedOut: false,
    });
    const canceled = await firstExec;
    expect(canceled.exitCode).toBe(130);

    // Clearing workspace must cancel active command and reset terminalCwd
    const secondExec = hook.execTerminalCommand('sleep 30');
    expect(capturedSignals).toHaveLength(2);
    expect(capturedSignals[1]!.aborted).toBe(false);

    const clearRes = await hook.selectWorkspacePath('');
    expect(clearRes.ok).toBe(true);
    expect(capturedSignals[1]!.aborted).toBe(true);
    expect(setWorkspace).toHaveBeenCalledWith('');

    resolvers[1]!({
      ok: false,
      engine: 'host-shell',
      cwd: '/ws/demo',
      exitCode: 130,
      stdout: '',
      stderr: '命令已取消。',
      durationMs: 15,
      timedOut: false,
    });
    await secondExec;
  });

  it('renders Stop button when terminalBusy is true and wires onClick to cancelTerminalCommand', () => {
    const cancelTerminalCommand = vi.fn();
    const busyStore = createFakeStore({ terminalBusy: true, cancelTerminalCommand });
    const idleStore = createFakeStore({ terminalBusy: false, cancelTerminalCommand });

    const busyHtml = renderToStaticMarkup(createElement(TerminalAndPrivilegePage, { store: busyStore }));
    expect(busyHtml).toContain('停止当前命令');
    expect(busyHtml).toContain('停止');
    expect(busyHtml).not.toContain('运行中…');

    const idleHtml = renderToStaticMarkup(createElement(TerminalAndPrivilegePage, { store: idleStore }));
    expect(idleHtml).toContain('运行');
    expect(idleHtml).not.toContain('停止当前命令');

    // Verify rendered button props wire onClick directly to cancelTerminalCommand
    let capturedTree: ReactNode = null;
    function Capture() {
      capturedTree = TerminalAndPrivilegePage({ store: busyStore });
      return null;
    }
    renderToStaticMarkup(createElement(Capture));
    const stopProps = findElementByProp(capturedTree, (p) => p['aria-label'] === '停止当前命令');
    expect(stopProps).not.toBeNull();
    expect(stopProps?.onClick).toBe(cancelTerminalCommand);
    (stopProps?.onClick as () => void)();
    expect(cancelTerminalCommand).toHaveBeenCalledTimes(1);
  });

  it('preserves scroll-up anchor when terminalHistory trims oldest entry at 100-item cap', () => {
    const state: TerminalScrollState = {
      followOutput: false,
      prevScrollHeight: 2000,
      prevFirstId: 'term-0',
      anchor: { id: 'term-40', offsetTop: 800 },
    };
    const makeChild = (id: string, offsetTop: number, offsetHeight = 20) => ({
      getAttribute: (name: string) => (name === 'data-term-id' ? id : null),
      offsetTop,
      offsetHeight,
    });

    // Simulate item term-0 (height 60px) pruned from top and term-100 (height 140px) added at bottom
    const el = {
      scrollTop: 810,
      scrollHeight: 2080,
      children: [
        makeChild('term-1', 0, 20),
        makeChild('term-40', 740, 20),
        makeChild('term-100', 1940, 140),
      ] as unknown as HTMLCollection,
    };

    const nextIds = Array.from({ length: 100 }, (_, i) => `term-${i + 1}`);
    reconcileTerminalScroll(el, nextIds, state);

    // Anchor shifted by -60px (740 - 800), so scrollTop shifts from 810 -> 750
    expect(el.scrollTop).toBe(750);
    expect(state.prevFirstId).toBe('term-1');

    // Fallback when DOM offsetTop is unavailable (all 0) uses scrollHeight delta
    const fallbackState: TerminalScrollState = {
      followOutput: false,
      prevScrollHeight: 1000,
      prevFirstId: 'term-1',
      anchor: { id: 'term-40', offsetTop: 0 },
    };
    const fallbackEl = {
      scrollTop: 400,
      scrollHeight: 940,
      children: [makeChild('term-2', 0, 0), makeChild('term-40', 0, 0)] as unknown as HTMLCollection,
    };
    reconcileTerminalScroll(fallbackEl, ['term-2', 'term-40'], fallbackState);
    expect(fallbackEl.scrollTop).toBe(340);
  });
});
