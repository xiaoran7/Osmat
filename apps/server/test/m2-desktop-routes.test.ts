/**
 * Osmat v0.5.0 (Milestone M2) Desktop Bridge & Control Plane Route Tests:
 * - Honest 503 DRIVER_BINARY_NOT_FOUND across all 5 `/v1/desktop/*` endpoints
 * - Scripted native driver executable (`windowsHide: true`, timeout, 4 MiB buffer)
 * - Strict positive integer `hwnd` validation (`400`) & jailed `.osmat-workspace/captures/` output
 * - Binary discovery precedence (`driverBinPath` -> `OSMAT_WIN_DRIVER_BIN` -> `release` -> `debug`)
 * Author: Tanner
 */
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  DesktopHostDoctorReport,
  DesktopPrintWindowResult,
  DesktopUiaInspectionResult,
  FloorJobVerificationResult,
  LiveDesktopWindowInfo,
} from '@osmat/protocol';
import { DesktopNativeBridge, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const MOCK_DRIVER_MJS = [
  'import { mkdirSync, writeFileSync } from "node:fs";',
  'import { dirname } from "node:path";',
  'const [sub, ...rest] = process.argv.slice(2);',
  'const argAfter = (flag) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined; };',
  'if (sub === "doctor") {',
  '  process.stdout.write(JSON.stringify({',
  '    ok: true, platform: "win32", driverAvailable: true, dpiAwareness: "PerMonitorAwareV2",',
  '    pid: process.pid, integrityLevel: "Medium", integrityRid: 8192, selfSetPids: [process.pid],',
  '    floorJobKernelVerified: true, antiFlashCloakSupported: true, snapLayoutsSupported: true,',
  '    webviewLoaded: true, workingSetMb: 19.4, privateBytesMb: 11.2',
  '  }));',
  '} else if (sub === "list-windows") {',
  '  process.stdout.write(JSON.stringify({ ok: true, windows: [{',
  '    hwnd: 777001, pid: 4242, exeName: "Notepad.exe", className: "WinUIDesktopWin32WindowClass",',
  '    normalizedClass: "WinUIDesktopWin32WindowClass", title: "Live Mock Notepad",',
  '    rect: { left: 100, top: 100, right: 900, bottom: 700, width: 800, height: 600 },',
  '    integrityLevel: "Medium", inSelfSet: false, isProtectedBlacklisted: false,',
  '    gateAllowed: true, selectedRoute: "L1_UIA_InvokePattern_PrintWindow"',
  '  }]}));',
  '} else if (sub === "inspect-uia") {',
  '  const hwnd = Number(argAfter("--hwnd"));',
  '  const maxNodes = Number(argAfter("--max-nodes") || "10");',
  '  const nodes = [{',
  '    refId: "live_ref_1", epoch: 9, name: "Format Button", controlType: "Button",',
  '    automationId: "FmtBtn", rect: { left: 120, top: 130, width: 80, height: 28 },',
  '    supportsInvoke: true, supportsValue: false, isPassword: false',
  '  }].slice(0, maxNodes);',
  '  process.stdout.write(JSON.stringify({ ok: true, hwnd, epoch: 9, foregroundUnchanged: true, nodeCount: nodes.length, nodes }));',
  '} else if (sub === "capture-window") {',
  '  const hwnd = Number(argAfter("--hwnd"));',
  '  const outPath = argAfter("--out");',
  '  mkdirSync(dirname(outPath), { recursive: true });',
  '  const bmp = Buffer.alloc(70, 0); bmp.write("BM", 0, "ascii"); bmp.writeUInt32LE(70, 2); bmp.writeUInt32LE(54, 10);',
  '  writeFileSync(outPath, bmp);',
  '  process.stdout.write(JSON.stringify({ ok: true, hwnd, width: 4, height: 4, bytesWritten: bmp.length, outputPath: outPath, foregroundUnchanged: true }));',
  '} else if (sub === "verify-floor-job") {',
  '  process.stdout.write(JSON.stringify({',
  '    ok: true, jobKillOnCloseArmed: true, breakawayAllowed: false, windowsHideApplied: true,',
  '    spawnedChildPid: 8801, spawnedGrandchildPid: 8802, survivingProcessesAfterClose: 0, durationMs: 14,',
  '    detail: "Kernel JobObject closed cleanly; 0 surviving descendants."',
  '  }));',
  '} else { process.exit(2); }',
].join('\n');

describe('@osmat/server v0.5.0 M2 desktop bridge & routes', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];
  const savedEnvBin = process.env.OSMAT_WIN_DRIVER_BIN;

  afterEach(async () => {
    if (savedEnvBin === undefined) delete process.env.OSMAT_WIN_DRIVER_BIN;
    else process.env.OSMAT_WIN_DRIVER_BIN = savedEnvBin;

    while (activeServers.length > 0) {
      const srv = activeServers.pop()!;
      await srv.shutdown();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function createTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('returns honest 503 DRIVER_BINARY_NOT_FOUND across all 5 M2 endpoints when binary is absent, validates hwnd (400), and writes zero fake BMPs', async () => {
    const wsDir = await createTempDir('osmat-m2-missing-ws-');
    const missingBin = join(wsDir, 'nonexistent-osmat-win-driver.exe');
    const server = createOsmatServer({ port: 0, workspaceDir: wsDir, winDriverBin: missingBin, skipAdbProbe: true });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    // 1) GET /v1/desktop/host-status -> 503 driverAvailable: false
    const statusRes = await fetch(`${url}/v1/desktop/host-status`);
    expect(statusRes.status).toBe(503);
    const statusBody = (await statusRes.json()) as DesktopHostDoctorReport & { report: DesktopHostDoctorReport };
    expect(statusBody.ok).toBe(false);
    expect(statusBody.driverAvailable).toBe(false);
    expect(statusBody.dpiAwareness).toBe('Unavailable');
    expect(statusBody.error).toContain('DRIVER_BINARY_NOT_FOUND');

    // 2) GET /v1/desktop/windows -> 503 with ZERO simulated windows
    const winRes = await fetch(`${url}/v1/desktop/windows`);
    expect(winRes.status).toBe(503);
    const winBody = (await winRes.json()) as {
      ok: boolean;
      driverAvailable: boolean;
      windows: LiveDesktopWindowInfo[];
      error?: string;
    };
    expect(winBody.ok).toBe(false);
    expect(winBody.driverAvailable).toBe(false);
    expect(winBody.windows).toEqual([]);
    expect(winBody.error).toContain('DRIVER_BINARY_NOT_FOUND');

    // 3) POST /v1/desktop/inspect-uia (400 validation + 503 when driver missing)
    for (const badPayload of [{}, { hwnd: 0 }, { hwnd: -9 }, { hwnd: 3.14 }, { hwnd: '131344' }]) {
      const badRes = await fetch(`${url}/v1/desktop/inspect-uia`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badPayload),
      });
      expect(badRes.status).toBe(400);
    }

    const uiaRes = await fetch(`${url}/v1/desktop/inspect-uia`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hwnd: 131344, maxNodes: 3 }),
    });
    expect(uiaRes.status).toBe(503);
    const uiaBody = (await uiaRes.json()) as DesktopUiaInspectionResult;
    expect(uiaBody.ok).toBe(false);
    expect(uiaBody.nodes).toEqual([]);
    expect(uiaBody.error).toContain('DRIVER_BINARY_NOT_FOUND');

    // 4) POST /v1/desktop/capture-window -> 400 invalid hwnd + 503 without writing fake BMP
    const badCapRes = await fetch(`${url}/v1/desktop/capture-window`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hwnd: -1 }),
    });
    expect(badCapRes.status).toBe(400);

    const capRes = await fetch(`${url}/v1/desktop/capture-window`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hwnd: 131344 }),
    });
    expect(capRes.status).toBe(503);
    const capBody = (await capRes.json()) as DesktopPrintWindowResult;
    expect(capBody.ok).toBe(false);
    expect(capBody.bytesWritten).toBe(0);
    expect(existsSync(capBody.outputPath)).toBe(false);

    // 5) POST /v1/desktop/floor-job-verify -> 503 DRIVER_BINARY_NOT_FOUND
    const floorRes = await fetch(`${url}/v1/desktop/floor-job-verify`, { method: 'POST' });
    expect(floorRes.status).toBe(503);
    const floorBody = (await floorRes.json()) as FloorJobVerificationResult;
    expect(floorBody.ok).toBe(false);
    expect(floorBody.detail).toContain('DRIVER_BINARY_NOT_FOUND');
  });

  it('executes a scripted driver wrapper (.cmd / .mjs) via execFile with windowsHide: true and verifies binary precedence', async () => {
    const dir = await createTempDir('osmat-m2-driver-');
    const wsDir = join(dir, 'workspace');
    mkdirSync(wsDir, { recursive: true });

    const mjsPath = join(dir, 'mock-win-driver.mjs');
    await writeFile(mjsPath, MOCK_DRIVER_MJS, 'utf8');

    let driverEntryPath = mjsPath;
    if (process.platform === 'win32') {
      const cmdPath = join(dir, 'mock-win-driver.cmd');
      const cmdLines = ['@echo off', `"${process.execPath}" "${mjsPath}" %*`, ''].join('\r\n');
      await writeFile(cmdPath, cmdLines, 'ascii');
      driverEntryPath = cmdPath;
    }

    const server = createOsmatServer({ port: 0, workspaceDir: wsDir, winDriverBin: driverEntryPath, skipAdbProbe: true });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const statusRes = await fetch(`${url}/v1/desktop/host-status`);
    const statusBody = (await statusRes.json()) as DesktopHostDoctorReport;
    expect(statusBody.driverAvailable).toBe(true);
    expect(statusBody.dpiAwareness).toBe('PerMonitorAwareV2');
    expect(statusBody.floorJobKernelVerified).toBe(true);

    const winRes = await fetch(`${url}/v1/desktop/windows`);
    const winBody = (await winRes.json()) as { driverAvailable: boolean; windows: LiveDesktopWindowInfo[] };
    expect(winBody.driverAvailable).toBe(true);
    expect(winBody.windows[0]?.hwnd).toBe(777001);

    const uiaRes = await fetch(`${url}/v1/desktop/inspect-uia`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hwnd: 777001, maxNodes: 5 }),
    });
    const uiaBody = (await uiaRes.json()) as DesktopUiaInspectionResult;
    expect(uiaBody.ok).toBe(true);
    expect(uiaBody.epoch).toBe(9);
    expect(uiaBody.nodes[0]?.refId).toBe('live_ref_1');

    const capRes = await fetch(`${url}/v1/desktop/capture-window`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hwnd: 777001 }),
    });
    const capBody = (await capRes.json()) as DesktopPrintWindowResult & { relativeWorkspacePath: string };
    expect(capBody.ok).toBe(true);
    expect(capBody.bytesWritten).toBe(70);
    expect(capBody.relativeWorkspacePath).toBe('captures/window-777001.bmp');
    expect(existsSync(join(server.workspace.rootDir, 'captures', 'window-777001.bmp'))).toBe(true);

    const floorRes = await fetch(`${url}/v1/desktop/floor-job-verify`, { method: 'POST' });
    const floorBody = (await floorRes.json()) as FloorJobVerificationResult;
    expect(floorBody.ok).toBe(true);
    expect(floorBody.spawnedChildPid).toBe(8801);
    expect(floorBody.survivingProcessesAfterClose).toBe(0);

    const invocations = server.desktopBridge.getRecentInvocations();
    expect(invocations).toHaveLength(5);
    expect(invocations.every((inv) => inv.windowsHide === true)).toBe(true);
    expect(invocations.every((inv) => inv.timeoutMs === 10_000 && inv.maxBufferBytes === 4 * 1024 * 1024)).toBe(true);
    expect(invocations.map((inv) => inv.subcommand)).toEqual([
      'doctor',
      'list-windows',
      'inspect-uia',
      'capture-window',
      'verify-floor-job',
    ]);

    // Verify 4-step binary resolution precedence
    const fakeRepo = join(dir, 'fake-repo');
    const relBin = join(fakeRepo, 'apps/desktop-win/target/release/osmat-win-driver.exe');
    const dbgBin = join(fakeRepo, 'apps/desktop-win/target/debug/osmat-win-driver.exe');
    const envBin = join(dir, 'env-driver.exe');
    mkdirSync(join(fakeRepo, 'apps/desktop-win/target/release'), { recursive: true });
    mkdirSync(join(fakeRepo, 'apps/desktop-win/target/debug'), { recursive: true });
    await writeFile(dbgBin, 'stub', 'utf8');
    if (process.platform === 'win32') {
      expect(new DesktopNativeBridge({ repoRoot: fakeRepo }).resolveDriverBinaryPath()).toBe(dbgBin);
      await writeFile(relBin, 'stub', 'utf8');
      expect(new DesktopNativeBridge({ repoRoot: fakeRepo }).resolveDriverBinaryPath()).toBe(relBin);
    }
    await writeFile(envBin, 'stub', 'utf8');
    process.env.OSMAT_WIN_DRIVER_BIN = envBin;
    expect(new DesktopNativeBridge({ repoRoot: fakeRepo }).resolveDriverBinaryPath()).toBe(envBin);
    expect(new DesktopNativeBridge({ repoRoot: fakeRepo, driverBinPath: mjsPath }).resolveDriverBinaryPath()).toBe(mjsPath);
  });

  it('clears desktop UI presence and shouldSuppressMobilePush immediately when POST /v1/desktop/presence reports active: false', async () => {
    const wsDir = await createTempDir('osmat-m2-presence-');
    const missingBin = join(wsDir, 'nonexistent-osmat-win-driver.exe');
    const server = createOsmatServer({ port: 0, workspaceDir: wsDir, winDriverBin: missingBin, skipAdbProbe: true });
    activeServers.push(server);
    const { url } = await server.start(0, '127.0.0.1');

    const activeRes = await fetch(`${url}/v1/desktop/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        active: true,
        clientId: 'desktop-tray-test',
        platform: 'tauri-desktop',
        focused: true,
        visible: true,
      }),
    });
    expect(activeRes.status).toBe(200);

    const duringActive = (await (await fetch(`${url}/v1/desktop/presence`)).json()) as {
      activityState: string;
      activitySource: string;
      shouldSuppressMobilePush: boolean;
    };
    expect(duringActive.activityState).toBe('active');
    expect(duringActive.activitySource).toBe('desktop-ui');
    expect(duringActive.shouldSuppressMobilePush).toBe(true);

    const inactiveRes = await fetch(`${url}/v1/desktop/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        active: false,
        clientId: 'desktop-tray-test',
        platform: 'tauri-desktop',
        focused: false,
        visible: true,
      }),
    });
    expect(inactiveRes.status).toBe(200);

    const afterInactive = (await (await fetch(`${url}/v1/desktop/presence`)).json()) as {
      activityState: string;
      activitySource: string;
      shouldSuppressMobilePush: boolean;
    };
    expect(afterInactive.activityState).toBe('unknown');
    expect(afterInactive.activitySource).toBe('none');
    expect(afterInactive.shouldSuppressMobilePush).toBe(false);
  });
});
