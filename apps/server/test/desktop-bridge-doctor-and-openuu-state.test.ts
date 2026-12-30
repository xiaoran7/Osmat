/**
 * Regression tests for fail-closed host driver doctor/FloorJob handling and nullable OpenUU running state.
 * Covers DesktopNativeBridge.doctor(), verifyFloorJob(), systemStatus(), probeOpenUuConfigMetadata(),
 * cached getRemoteControlHostInfo(), CrossDeviceBridge remote-control session/announce,
 * GET /v1/desktop/host-status, and diagnostics-bundle hostDriver summary.
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopHostDoctorReport, WorkspaceOperations } from '@osmat/protocol';
import { CrossDeviceBridge } from '../src/cross-device-bridge.js';
import { DesktopNativeBridge } from '../src/desktop-bridge.js';
import {
  DesktopSystemTelemetryService,
  probeOpenUuConfigMetadata,
} from '../src/desktop-system-telemetry.js';
import { buildDiagnosticsBundle, REDACTED_IP_PLACEHOLDER } from '../src/diagnostics-bundle.js';
import { ProductStore } from '../src/product-store.js';
import { handleOsmatM2Route } from '../src/routes-m2.js';
import { OsmatHubStore } from '../src/store.js';

function makeBridge(stdout: string, exitCode = 1, stderr = ''): DesktopNativeBridge {
  return new DesktopNativeBridge({
    driverBinPath: process.execPath,
    runnerOverride: async () => ({ stdout, stderr, exitCode }),
  });
}

function makeMockRes() {
  let statusCode = 0;
  let bodyText = '';
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(chunk?: string) {
      bodyText = chunk ?? '';
    },
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => statusCode,
    getJson: () => JSON.parse(bodyText) as Record<string, unknown>,
  };
}

describe('DesktopNativeBridge fail-closed doctor/verifyFloorJob & nullable OpenUU state', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('doctor() fails closed on CliErrorEnvelope (ok: false, exit 1) without fabricating capabilities', async () => {
    const bridge = makeBridge(
      JSON.stringify({ ok: false, error: 'ACCESS_DENIED: OpenProcessToken failed' }),
      1,
    );

    const report = await bridge.doctor();
    expect(report).toMatchObject({
      ok: false,
      driverAvailable: false,
      dpiAwareness: 'Unavailable',
      integrityLevel: 'Unknown',
      integrityRid: 0,
      floorJobKernelVerified: false,
      antiFlashCloakSupported: false,
      snapLayoutsSupported: false,
      error: 'ACCESS_DENIED: OpenProcessToken failed',
    });
  });

  it('doctor() fails closed on empty json.error and on non-zero exit when ok is omitted', async () => {
    const emptyErrExit1 = makeBridge(JSON.stringify({ ok: false, error: '   ' }), 1, 'driver stderr boom');
    const r1 = await emptyErrExit1.doctor();
    expect(r1.ok).toBe(false);
    expect(r1.driverAvailable).toBe(false);
    expect(r1.error).toBe('driver stderr boom');

    const emptyErrExit0 = makeBridge(JSON.stringify({ ok: false, error: '' }), 0);
    const r2 = await emptyErrExit0.doctor();
    expect(r2.ok).toBe(false);
    expect(r2.driverAvailable).toBe(false);
    expect(r2.error).toBe('Native osmat-win-driver doctor failed.');

    const missingOkExit1 = makeBridge(JSON.stringify({ platform: 'win32' }), 1, 'unexpected exit 1');
    const r3 = await missingOkExit1.doctor();
    expect(r3.ok).toBe(false);
    expect(r3.driverAvailable).toBe(false);
    expect(r3.dpiAwareness).toBe('Unavailable');
    expect(r3.integrityLevel).toBe('Unknown');
    expect(r3.integrityRid).toBe(0);
    expect(r3.antiFlashCloakSupported).toBe(false);
    expect(r3.snapLayoutsSupported).toBe(false);
    expect(r3.error).toBe('unexpected exit 1');
  });

  it.each([
    [{}, 0],
    [{ ok: 'false', driverAvailable: true }, 0],
    [{ ok: true, driverAvailable: 'false' }, 0],
    [{ ok: true, driverAvailable: true }, 1],
  ] as const)('does not invent a healthy driver for %j and exit %i', async (body, exitCode) => {
    const bridge = makeBridge(JSON.stringify(body), exitCode);
    expect(await bridge.doctor()).toMatchObject({ ok: false, driverAvailable: false, integrityLevel: 'Unknown' });
  });

  it('requires a successful exit and explicit kernel evidence for FloorJob verification', async () => {
    const valid = { ok: true, jobKillOnCloseArmed: true, breakawayAllowed: false, survivingProcessesAfterClose: 0 };
    expect((await makeBridge(JSON.stringify(valid), 1).verifyFloorJob()).ok).toBe(false);
    expect((await makeBridge(JSON.stringify({ ok: true }), 0).verifyFloorJob()).ok).toBe(false);
    expect((await makeBridge(JSON.stringify({ ...valid, survivingProcessesAfterClose: 1 }), 0).verifyFloorJob()).ok).toBe(false);
  });

  it('doctor() preserves healthy capabilities when driver returns ok: true', async () => {
    const bridge = makeBridge(
      JSON.stringify({
        ok: true,
        platform: 'win32',
        driverAvailable: true,
        dpiAwareness: 'PerMonitorAwareV2',
        pid: 4242,
        integrityLevel: 'Medium',
        integrityRid: 0x2000,
        selfSetPids: [4242],
        floorJobKernelVerified: true,
        antiFlashCloakSupported: true,
        snapLayoutsSupported: true,
        webviewLoaded: true,
      }),
      0,
    );

    const report = await bridge.doctor();
    expect(report).toMatchObject({
      ok: true,
      platform: 'win32',
      driverAvailable: true,
      dpiAwareness: 'PerMonitorAwareV2',
      integrityLevel: 'Medium',
      integrityRid: 0x2000,
      floorJobKernelVerified: true,
      antiFlashCloakSupported: true,
      snapLayoutsSupported: true,
      webviewLoaded: true,
    });
    expect(report.error).toBeUndefined();
  });

  it('verifyFloorJob() preserves json.error and errorMessage in detail when ok !== true', async () => {
    const errEnvelopeBridge = makeBridge(
      JSON.stringify({ ok: false, error: 'JOB_OBJECT_ERROR: AssignProcessToJobObject failed' }),
      1,
    );
    const r1 = await errEnvelopeBridge.verifyFloorJob();
    expect(r1.ok).toBe(false);
    expect(r1.detail).toBe('JOB_OBJECT_ERROR: AssignProcessToJobObject failed');

    const stderrFallbackBridge = makeBridge(JSON.stringify({ ok: false }), 1, 'kernel probe failed');
    const r2 = await stderrFallbackBridge.verifyFloorJob();
    expect(r2.ok).toBe(false);
    expect(r2.detail).toBe('kernel probe failed');

    const defaultFallbackBridge = makeBridge(JSON.stringify({ ok: false, error: '' }), 0);
    const r3 = await defaultFallbackBridge.verifyFloorJob();
    expect(r3.ok).toBe(false);
    expect(r3.detail).toBe('Native FloorJob verification failed.');
  });

  it('systemStatus() preserves boolean openuu.running and maps non-boolean/missing running to null', async () => {
    const makeSysBridge = (openuu: Record<string, unknown>) =>
      makeBridge(
        JSON.stringify({
          ok: true,
          source: 'osmat-win-driver',
          hostname: 'WIN-HOST',
          osName: 'Windows',
          osVersion: '10.0.26100',
          arch: 'x86_64',
          activityState: 'active',
          idleSeconds: 2,
          power: { source: 'ac', batteryPct: null, charging: null },
          cpu: { model: 'Test CPU', logicalCores: 8, usagePct: 10 },
          memory: { totalBytes: 1024, availableBytes: 512, usedBytes: 512, usedPct: 50 },
          disk: { mount: 'C:\\', totalBytes: 1024, freeBytes: 512, usedBytes: 512, usedPct: 50 },
          version: { component: 'osmat-desktop', currentVersion: '2.11.7' },
          remoteDesktop: { openuu, sunshineDetected: false, rdpEnabled: false },
          sampledAt: '2026-12-28T00:00:00Z',
        }),
        0,
      );

    const omitted = await makeSysBridge({ installed: true, serviceInstalled: false, deviceCode: '123456789' }).systemStatus();
    expect(omitted?.remoteDesktop?.openuu.running).toBeNull();

    const explicitNull = await makeSysBridge({ installed: true, running: null, serviceInstalled: false }).systemStatus();
    expect(explicitNull?.remoteDesktop?.openuu.running).toBeNull();

    const explicitTrue = await makeSysBridge({ installed: true, running: true, serviceInstalled: false }).systemStatus();
    expect(explicitTrue?.remoteDesktop?.openuu.running).toBe(true);

    const explicitFalse = await makeSysBridge({ installed: true, running: false, serviceInstalled: false }).systemStatus();
    expect(explicitFalse?.remoteDesktop?.openuu.running).toBe(false);
  });

  it('keeps unknown OpenUU running as null across probe, cached getRemoteControlHostInfo, session plan, and announce', async () => {
    const dir = makeDir('osmat-openuu-null-');
    const cfgPath = join(dir, 'config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        device_code: '654321987',
        coord_url: 'http://100.64.0.12:8787/',
        relay_url: 'http://100.64.0.12:3340/',
      }),
      'utf8',
    );

    const probed = probeOpenUuConfigMetadata([cfgPath]);
    expect(probed.installed).toBe(true);
    expect(probed.running).toBeNull();

    const frozenCpu = [{ model: 'Node CPU', speed: 3000, times: { user: 100, nice: 0, sys: 20, idle: 880, irq: 0 } }];
    const telemetry = new DesktopSystemTelemetryService({
      serverVersion: '2.11.7',
      openUuConfigPaths: [cfgPath],
      probes: {
        cpus: () => frozenCpu,
        totalmem: () => 8 * 1024 * 1024 * 1024,
        freemem: () => 4 * 1024 * 1024 * 1024,
        statfsSync: () => ({ type: 0, bsize: 4096, blocks: 1000, bfree: 500, bavail: 500, files: 100, ffree: 50 }),
      },
    });

    // Cache miss returns running: null.
    expect(telemetry.getRemoteControlHostInfo().running).toBeNull();

    // Populate cache via getSnapshot() on osmat-node fallback path.
    const snapshot = await telemetry.getSnapshot(true);
    expect(snapshot.source).toBe('osmat-node');
    expect(snapshot.remoteDesktop?.openuu.running).toBeNull();

    // Cache hit after getSnapshot() MUST still return running: null (not false).
    expect(telemetry.getRemoteControlHostInfo().running).toBeNull();

    const announcePayloads: Array<Record<string, unknown>> = [];
    const agentHubClient = {
      getStatusSummary: () => ({ configured: true, hasAuth: true }),
      proxyJson: vi.fn(async (_method: string, _path: string, body?: Record<string, unknown>) => {
        if (body) announcePayloads.push(body);
        return { ok: true, status: 200, body: { ok: true } };
      }),
    };
    const bridge = new CrossDeviceBridge(agentHubClient as never, telemetry, undefined, null);
    bridge.updateConfig({
      allowRemoteDeviceControl: true,
      reuseRunnerForRemoteControl: true,
    });

    const plan = await bridge.resolveRunnerRemoteControlSession({
      runnerId: 'runner-local-1',
      isLocalHost: true,
    });
    expect(plan.ok).toBe(true);
    expect(plan.source).toBe('local-telemetry');
    expect(plan.hostRunning).toBeNull();

    const announced = await bridge.announceLocalRemoteControl('runner-local-1');
    expect(announced).toBe(true);
    expect(announcePayloads).toHaveLength(1);
    expect(announcePayloads[0]).not.toHaveProperty('host_running');
    expect(announcePayloads[0]?.device_code).toBe('654321987');
  });

  it('GET /v1/desktop/host-status returns HTTP 503 when doctor fails or report.ok is false', async () => {
    const store = new OsmatHubStore();
    const workspace = { rootDir: process.cwd() } as WorkspaceOperations;
    const localRunnerDirect = { codexControlStatus: async () => ({ state: 'ready' as const }) };

    // 1) Driver emits CliErrorEnvelope (ok: false, exit 1).
    const errorBridge = makeBridge(JSON.stringify({ ok: false, error: 'DRIVER_INIT_FAILED' }), 1);
    const mock1 = makeMockRes();
    await handleOsmatM2Route(
      { method: 'GET' } as IncomingMessage,
      mock1.res,
      new URL('http://127.0.0.1/v1/desktop/host-status'),
      store,
      { desktopBridge: errorBridge, workspace, localRunnerDirect },
    );
    expect(mock1.getStatus()).toBe(503);
    expect(mock1.getJson()).toMatchObject({
      ok: false,
      driverAvailable: false,
      error: 'DRIVER_INIT_FAILED',
    });

    // 2) Defense-in-depth: even if doctor() returned ok: false with driverAvailable: true, route returns 503.
    const inconsistentBridge = {
      doctor: async (): Promise<DesktopHostDoctorReport> => ({
        ok: false,
        platform: 'win32',
        driverAvailable: true,
        dpiAwareness: 'PerMonitorAwareV2',
        pid: 1234,
        integrityLevel: 'Medium',
        integrityRid: 0x2000,
        selfSetPids: [1234],
        floorJobKernelVerified: true,
        antiFlashCloakSupported: true,
        snapLayoutsSupported: true,
        error: 'HEALTH_CHECK_FAILED',
      }),
    } as unknown as DesktopNativeBridge;
    const mock2 = makeMockRes();
    await handleOsmatM2Route(
      { method: 'GET' } as IncomingMessage,
      mock2.res,
      new URL('http://127.0.0.1/v1/desktop/host-status'),
      store,
      { desktopBridge: inconsistentBridge, workspace, localRunnerDirect },
    );
    expect(mock2.getStatus()).toBe(503);
  });

  it('buildDiagnosticsBundle() reports hostDriver status unavailable with null capabilities and redacted error when !report.ok', async () => {
    const dataDir = makeDir('osmat-diag-doctor-data-');
    const wsDir = makeDir('osmat-diag-doctor-ws-');
    const store = new OsmatHubStore();
    const productStore = new ProductStore({ dataDir, workspaceRoot: wsDir });

    // 1) Through real DesktopNativeBridge failing closed on CliErrorEnvelope.
    const failingBridge = makeBridge(
      JSON.stringify({ ok: false, error: 'Driver probe failed against 100.64.0.99' }),
      1,
    );
    const bundle1 = await buildDiagnosticsBundle({
      store,
      productStore,
      desktopBridge: failingBridge,
      workspaceRoot: wsDir,
    });
    expect(bundle1.hostDriver).toMatchObject({
      status: 'unavailable',
      driverAvailable: false,
      dpiAwareness: null,
      integrityLevel: null,
      floorJobKernelVerified: null,
      antiFlashCloakSupported: null,
      snapLayoutsSupported: null,
      webviewLoaded: null,
      error: `Driver probe failed against ${REDACTED_IP_PLACEHOLDER}`,
    });

    // 2) Defense-in-depth when doctor() returns ok: false with driverAvailable: true.
    const inconsistentBridge = {
      doctor: async (): Promise<DesktopHostDoctorReport> => ({
        ok: false,
        platform: 'win32',
        driverAvailable: true,
        dpiAwareness: 'PerMonitorAwareV2',
        pid: 999,
        integrityLevel: 'Medium',
        integrityRid: 0x2000,
        selfSetPids: [999],
        floorJobKernelVerified: true,
        antiFlashCloakSupported: true,
        snapLayoutsSupported: true,
        webviewLoaded: true,
        error: 'Doctor failed on 192.168.1.50',
      }),
    } as unknown as DesktopNativeBridge;
    const bundle2 = await buildDiagnosticsBundle({
      store,
      productStore,
      desktopBridge: inconsistentBridge,
      workspaceRoot: wsDir,
    });
    expect(bundle2.hostDriver).toMatchObject({
      status: 'unavailable',
      driverAvailable: false,
      dpiAwareness: null,
      integrityLevel: null,
      floorJobKernelVerified: null,
      antiFlashCloakSupported: null,
      snapLayoutsSupported: null,
      webviewLoaded: null,
      error: `Doctor failed on ${REDACTED_IP_PLACEHOLDER}`,
    });
  });
});
