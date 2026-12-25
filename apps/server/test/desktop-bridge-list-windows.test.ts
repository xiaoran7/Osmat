import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { WorkspaceOperations } from '@osmat/protocol';
import { DesktopNativeBridge, DRIVER_NOT_FOUND_CODE } from '../src/desktop-bridge.js';
import { createDesktopHandlers } from '../src/production-executors.js';
import { handleOsmatM2Route } from '../src/routes-m2.js';
import type { OsmatHubStore } from '../src/store.js';

const LOCKED_ERROR = 'DESKTOP_LOCKED: 请在电脑上解锁 Windows 后重试。';
const DISCONNECTED_ERROR = 'DESKTOP_DISCONNECTED: 请重新连接 Windows 会话后重试。';

function makeBridge(stdout: string, exitCode = 1, stderr = ''): DesktopNativeBridge {
  return new DesktopNativeBridge({
    driverBinPath: process.execPath,
    runnerOverride: async () => ({ stdout, stderr, exitCode }),
  });
}

describe('DesktopNativeBridge.listWindows & desktopInspect(list_windows)', () => {
  it('preserves DESKTOP_LOCKED error and driverAvailable:true from WindowListEnvelope', async () => {
    const bridge = makeBridge(
      JSON.stringify({ ok: false, count: 0, windows: [], error: LOCKED_ERROR }),
      1,
    );
    const listed = await bridge.listWindows();
    expect(listed).toEqual({
      ok: false,
      driverAvailable: true,
      windows: [],
      error: LOCKED_ERROR,
    });

    const handlers = createDesktopHandlers(bridge);
    const inspected = await handlers.desktopInspect!({ action: 'list_windows' });
    expect(inspected).toEqual({
      action: 'list_windows',
      ok: false,
      driverAvailable: true,
      windows: [],
      error: LOCKED_ERROR,
    });
  });

  it('preserves DESKTOP_DISCONNECTED error and driverAvailable:true from WindowListEnvelope', async () => {
    const bridge = makeBridge(
      JSON.stringify({ ok: false, count: 0, windows: [], error: DISCONNECTED_ERROR }),
      1,
    );
    const listed = await bridge.listWindows();
    expect(listed).toEqual({
      ok: false,
      driverAvailable: true,
      windows: [],
      error: DISCONNECTED_ERROR,
    });

    const handlers = createDesktopHandlers(bridge);
    const inspected = await handlers.desktopInspect!({ action: 'list_windows' });
    expect(inspected).toEqual({
      action: 'list_windows',
      ok: false,
      driverAvailable: true,
      windows: [],
      error: DISCONNECTED_ERROR,
    });
  });

  it('preserves error and driverAvailable:true from CliErrorEnvelope without windows array', async () => {
    const bridge = makeBridge(
      JSON.stringify({ ok: false, error: LOCKED_ERROR }),
      1,
    );
    const listed = await bridge.listWindows();
    expect(listed).toEqual({
      ok: false,
      driverAvailable: true,
      windows: [],
      error: LOCKED_ERROR,
    });

    const handlers = createDesktopHandlers(bridge);
    const inspected = await handlers.desktopInspect!({ action: 'list_windows' });
    expect(inspected).toEqual({
      action: 'list_windows',
      ok: false,
      driverAvailable: true,
      windows: [],
      error: LOCKED_ERROR,
    });
  });

  it('returns driverAvailable:false on malformed non-JSON stdout', async () => {
    const bridge = makeBridge('not-valid-json-output', 1, 'driver crashed');
    const listed = await bridge.listWindows();
    expect(listed).toEqual({
      ok: false,
      driverAvailable: false,
      windows: [],
      error: 'driver crashed',
    });

    const handlers = createDesktopHandlers(bridge);
    const inspected = await handlers.desktopInspect!({ action: 'list_windows' });
    expect(inspected).toEqual({
      action: 'list_windows',
      ok: false,
      driverAvailable: false,
      windows: [],
      error: 'driver crashed',
    });
  });

  it('returns driverAvailable:false with DRIVER_BINARY_NOT_FOUND when driver binary is missing', async () => {
    const bridge = new DesktopNativeBridge({
      driverBinPath: '/nonexistent/path/osmat-win-driver.exe',
    });
    const listed = await bridge.listWindows();
    expect(listed.ok).toBe(false);
    expect(listed.driverAvailable).toBe(false);
    expect(listed.windows).toEqual([]);
    expect(listed.error).toContain(DRIVER_NOT_FOUND_CODE);

    const handlers = createDesktopHandlers(bridge);
    const inspected = await handlers.desktopInspect!({ action: 'list_windows' });
    expect(inspected.ok).toBe(false);
    expect(inspected.driverAvailable).toBe(false);
    expect(inspected.action).toBe('list_windows');
    expect(inspected.error).toContain(DRIVER_NOT_FOUND_CODE);
  });

  it('returns ok:true and windows list on valid WindowListEnvelope', async () => {
    const sampleWindow = {
      hwnd: 1001,
      pid: 4242,
      title: '记事本',
      exeName: 'notepad.exe',
      className: 'Notepad',
    };
    const bridge = makeBridge(
      JSON.stringify({ ok: true, count: 1, windows: [sampleWindow] }),
      0,
    );
    const listed = await bridge.listWindows();
    expect(listed).toEqual({
      ok: true,
      driverAvailable: true,
      windows: [sampleWindow],
    });
    expect('error' in listed).toBe(false);
  });

  it('propagates DESKTOP_LOCKED on GET /v1/desktop/windows with HTTP 200 and driverAvailable:true', async () => {
    const bridge = makeBridge(
      JSON.stringify({ ok: false, count: 0, windows: [], error: LOCKED_ERROR }),
      1,
    );
    let statusCode = 0;
    let body = '';
    const res = {
      writeHead(code: number) {
        statusCode = code;
        return this;
      },
      end(chunk?: string | Buffer) {
        body = chunk ? String(chunk) : '';
      },
    } as unknown as ServerResponse;

    const handled = await handleOsmatM2Route(
      { method: 'GET' } as IncomingMessage,
      res,
      new URL('http://127.0.0.1/v1/desktop/windows'),
      {} as OsmatHubStore,
      {
        desktopBridge: bridge,
        workspace: {} as WorkspaceOperations,
        localRunnerDirect: { codexControlStatus: async () => ({ state: 'remote' }) },
      },
    );
    expect(handled).toBe(true);
    expect(statusCode).toBe(200);
    expect(JSON.parse(body)).toEqual({
      ok: false,
      driverAvailable: true,
      windows: [],
      error: LOCKED_ERROR,
    });
  });
});
