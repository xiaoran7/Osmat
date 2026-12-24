/**
 * Osmat — Web Terminal Cancellation & Workspace CWD Reset Regression Suite.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalExecResult } from '@osmat/protocol';
import { runProductTerminalExec } from '../src/state/productAndroidBridge';
import * as api from '../src/state/productApiClient';
import { useProductStoreAux } from '../src/state/useProductStoreAux';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('@osmat/web terminal abort & workspace CWD reset', () => {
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
});
