import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchDesktopTool } from '@osmat/harness';
import { ACTION_RECEIPT_INDETERMINATE_CODE, DesktopNativeBridge } from '../src/desktop-bridge.js';
import { createDesktopHandlers } from '../src/production-executors.js';

const tempDirs: string[] = [];

function makeTempScript(filename: string, code: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-desktop-timeout-'));
  tempDirs.push(dir);
  const scriptPath = join(dir, filename);
  writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('DesktopNativeBridge actuation timeout replay-guard', () => {
  it('classifies a real hanging child-process timeout with ACTION_RECEIPT_INDETERMINATE metadata', async () => {
    const script = makeTempScript('hang-driver.mjs', 'setTimeout(() => {}, 5000);\n');
    const bridge = new DesktopNativeBridge({ driverBinPath: script, timeoutMs: 250 });

    const res = await bridge.actuateWindow({ action: 'click_point', hwnd: 42, x: 10, y: 20 });

    expect(res).toEqual({
      ok: false,
      action: 'click_point',
      hwnd: 42,
      driverAvailable: true,
      code: ACTION_RECEIPT_INDETERMINATE_CODE,
      actionDispatched: true,
      doNotReplay: true,
      nextStep: 'desktop_inspect',
      error: expect.stringContaining(ACTION_RECEIPT_INDETERMINATE_CODE),
    });
  });

  it('forwards replay-guard metadata through dispatchDesktopTool with isError: true', async () => {
    const bridge = new DesktopNativeBridge({
      driverBinPath: process.execPath,
      timeoutMs: 250,
      runnerOverride: async () => ({ stdout: '', stderr: '', exitCode: 1, timedOut: true }),
    });
    vi.spyOn(bridge, 'desktopSession').mockResolvedValue({ ok: true, state: 'ready' });
    const handlers = createDesktopHandlers(bridge);

    const outcome = await dispatchDesktopTool(
      'desktop_act',
      { action: 'click_point', hwnd: '42', x: 12, y: 34 },
      handlers,
      false,
    );

    expect(outcome.isError).toBe(true);
    expect(outcome.toolStatus).toBe('failed');
    expect(JSON.parse(outcome.content)).toEqual({
      ok: false,
      action: 'click_point',
      hwnd: 42,
      driverAvailable: true,
      code: ACTION_RECEIPT_INDETERMINATE_CODE,
      actionDispatched: true,
      doNotReplay: true,
      nextStep: 'desktop_inspect',
      error: expect.stringContaining('desktop_inspect'),
    });
  });

  it('preserves a valid JSON receipt printed to stdout before exit or timeout', async () => {
    const script = makeTempScript(
      'receipt-then-hang.mjs',
      'process.stdout.write(JSON.stringify({ ok: true, action: "focus_window", hwnd: 77 }) + "\\n");\nsetTimeout(() => {}, 5000);\n',
    );
    const bridge = new DesktopNativeBridge({ driverBinPath: script, timeoutMs: 250 });

    const res = await bridge.actuateWindow({ action: 'focus_window', hwnd: 77 });

    expect(res).toEqual({
      ok: true,
      action: 'focus_window',
      hwnd: 77,
      driverAvailable: true,
    });
    expect(res).not.toHaveProperty('doNotReplay');
    expect(res).not.toHaveProperty('code');
  });

  it('does not attach replay-guard fields on non-timeout driver errors', async () => {
    const script = makeTempScript(
      'fail-fast.mjs',
      'process.stderr.write("UIA element not found\\n");\nprocess.exit(1);\n',
    );
    const bridge = new DesktopNativeBridge({ driverBinPath: script, timeoutMs: 2000 });

    const res = await bridge.actuateWindow({ action: 'focus_window', hwnd: 99 });

    expect(res).toEqual({
      ok: false,
      action: 'focus_window',
      hwnd: 99,
      driverAvailable: true,
      error: 'UIA element not found',
    });
    expect(res).not.toHaveProperty('code');
    expect(res).not.toHaveProperty('actionDispatched');
    expect(res).not.toHaveProperty('doNotReplay');
    expect(res).not.toHaveProperty('nextStep');
  });

  it('keeps existing error shapes for read-only subcommands on timeout', async () => {
    const bridge = new DesktopNativeBridge({
      driverBinPath: process.execPath,
      timeoutMs: 250,
      runnerOverride: async () => ({ stdout: '', stderr: 'timed out', exitCode: 1, timedOut: true }),
    });

    const listRes = await bridge.listWindows();
    expect(listRes).toEqual({
      ok: false,
      driverAvailable: false,
      windows: [],
      error: 'timed out',
    });
    expect(listRes).not.toHaveProperty('doNotReplay');

    const sessionRes = await bridge.desktopSession();
    expect(sessionRes).toEqual({
      ok: false,
      state: 'unavailable',
      error: '桌面驱动无响应或版本过旧，请检查驱动后重试。',
    });
    expect(sessionRes).not.toHaveProperty('doNotReplay');
  });
});
