/**
 * Osmat v0.5.0 (Milestone M2) Desktop Control Plane HTTP Routes:
 * - `GET  /v1/desktop/host-status`
 * - `POST /v1/desktop/control-status`
 * - `GET  /v1/desktop/windows`
 * - `POST /v1/desktop/inspect-uia`
 * - `POST /v1/desktop/capture-window`
 * - `POST /v1/desktop/floor-job-verify`
 * Author: Tanner
 */
import { mkdirSync, realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, relative, resolve } from 'node:path';
import type { WorkspaceOperations } from '@osmat/protocol';
import type { DesktopNativeBridge } from './desktop-bridge.js';
import { probeControl, type ControlProbeResult } from './control-entry.js';
import type { LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import type { OsmatHubStore } from './store.js';

export interface OsmatM2RouteOptions {
  desktopBridge: DesktopNativeBridge;
  workspace: WorkspaceOperations;
  localRunnerDirect: Pick<LocalOsmatRunnerDirectClient, 'codexControlStatus'>;
  probeControl?: () => Promise<ControlProbeResult>;
}

function parsePositiveHwnd(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return raw;
  }
  return null;
}

function parseMaxNodes(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    return Math.min(256, Math.floor(raw));
  }
  return 48;
}

function resolveJailedCapturePath(
  workspaceRoot: string,
  hwnd: number,
): { outputPath: string; relativeWorkspacePath: string } {
  const realWorkspaceRoot = realpathSync(workspaceRoot);
  const capturesDir = resolve(realWorkspaceRoot, 'captures');
  mkdirSync(capturesDir, { recursive: true });
  const realCapturesDir = realpathSync(capturesDir);
  const relDir = relative(realWorkspaceRoot, realCapturesDir);
  if (relDir.startsWith('..') || isAbsolute(relDir)) {
    throw new Error('WorkspaceBoundaryError: captures directory escapes workspace root.');
  }

  const fileName = `window-${hwnd}.bmp`;
  const outputPath = resolve(realCapturesDir, fileName);
  const relFile = relative(realWorkspaceRoot, outputPath);
  if (relFile.startsWith('..') || isAbsolute(relFile)) {
    throw new Error('WorkspaceBoundaryError: capture file escapes workspace root.');
  }
  return {
    outputPath,
    relativeWorkspacePath: `captures/${fileName}`,
  };
}

export async function handleOsmatM2Route(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  store: OsmatHubStore,
  options: OsmatM2RouteOptions,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const { desktopBridge, workspace } = options;

  if (req.method === 'POST' && pathname === '/v1/desktop/control-status') {
    const runProbeControl = options.probeControl ?? probeControl;
    const [components, session] = await Promise.all([
      runProbeControl().catch(() => ({ ok: false, error: '本机控制组件自检失败，请重试。' })),
      options.localRunnerDirect.codexControlStatus(
        reqUrl.searchParams.get('runnerId'), reqUrl.searchParams.get('hubSessionId'),
      ).catch(() => ({ state: 'unavailable' })),
    ]);
    const ok = components.ok && session.state === 'ready';
    sendJson(res, ok ? 200 : 503, { ...components, componentsOk: components.ok, session, ok });
    return true;
  }

  if (req.method === 'GET' && pathname === '/v1/desktop/host-status') {
    const report = await desktopBridge.doctor();
    sendJson(res, report.ok && report.driverAvailable ? 200 : 503, { ...report, report });
    return true;
  }

  if (req.method === 'GET' && pathname === '/v1/desktop/windows') {
    const listed = await desktopBridge.listWindows();
    sendJson(res, listed.driverAvailable ? 200 : 503, {
      ok: listed.ok,
      driverAvailable: listed.driverAvailable,
      windows: listed.windows,
      ...(listed.error ? { error: listed.error } : {}),
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/desktop/inspect-uia') {
    const body = await readJsonBody(req);
    const hwnd = parsePositiveHwnd(body.hwnd);
    if (hwnd === null) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_hwnd',
        message: 'Positive integer hwnd is required.',
      });
      return true;
    }
    const maxNodes = parseMaxNodes(body.maxNodes);
    const inspection = await desktopBridge.inspectUia(hwnd, maxNodes);
    const status = !inspection.ok && inspection.error?.startsWith('DRIVER_BINARY_NOT_FOUND') ? 503 : 200;
    sendJson(res, status, { ...inspection, inspection, result: inspection });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/desktop/capture-window') {
    const body = await readJsonBody(req);
    const hwnd = parsePositiveHwnd(body.hwnd);
    if (hwnd === null) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_hwnd',
        message: 'Positive integer hwnd is required.',
      });
      return true;
    }

    let target: { outputPath: string; relativeWorkspacePath: string };
    try {
      target = resolveJailedCapturePath(workspace.rootDir, hwnd);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 403, { ok: false, error: 'forbidden_path', message });
      return true;
    }

    const capture = await desktopBridge.captureWindow(hwnd, target.outputPath);
    if (capture.ok) {
      store.publishEvent('desktop.window_captured', {
        hwnd,
        relativeWorkspacePath: target.relativeWorkspacePath,
        bytesWritten: capture.bytesWritten,
      });
    }
    const status = !capture.ok && capture.error?.startsWith('DRIVER_BINARY_NOT_FOUND') ? 503 : 200;
    sendJson(res, status, {
      ...capture,
      relativeWorkspacePath: target.relativeWorkspacePath,
      capture,
      result: capture,
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/v1/desktop/floor-job-verify') {
    await readJsonBody(req);
    const result = await desktopBridge.verifyFloorJob();
    store.publishEvent('desktop.floor_job_verified', result);
    const status = !result.ok && result.detail.startsWith('DRIVER_BINARY_NOT_FOUND') ? 503 : 200;
    sendJson(res, status, { ...result, ok: result.ok, result });
    return true;
  }

  return false;
}
