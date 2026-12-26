/**
 * Shared client-abort, proxy header, cross-device/remote-control, and system telemetry route helpers
 * extracted from `routes-agenthub-v3.ts` for strict single-file hygiene (<= 800 lines).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { crossDeviceToolErrorStatus } from './cross-device-session-helpers.js';
import { isSyntheticLocalRunnerId, syntheticRunnerUnavailableResult } from './local-runner-protocol.js';
import type { AgentHubRouteContext } from './routes-agenthub-v3.js';
import { readJsonBody, sendJson } from './routes-v2.js';

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function extractRemoteV3RunnerId(safePath: string, reqUrl: URL): string | null {
  const pathMatch = /^\/v3\/remote\/(?:runners|sessions)\/([^/]+)(?:\/|$)/.exec(safePath);
  if (pathMatch?.[1]) {
    const decoded = decodePathSegment(pathMatch[1]).trim();
    if (decoded) return decoded;
  }
  const queryRunner = reqUrl.searchParams.get('runner')?.trim() || reqUrl.searchParams.get('runner_id')?.trim() || '';
  return queryRunner || null;
}

export function mergeProxyHeaders(
  proxied: { retryAfter?: string },
  extraHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  if (!proxied.retryAfter) return extraHeaders;
  return { ...(extraHeaders ?? {}), 'Retry-After': proxied.retryAfter };
}

export function createClientAbort(res: ServerResponse): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) controller.abort();
  };
  if (res.destroyed || res.writableEnded) controller.abort();
  else res.once('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => { res.off('close', onClose); },
  };
}

export async function withClientAbort<T>(res: ServerResponse, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const clientAbort = createClientAbort(res);
  try {
    return await run(clientAbort.signal);
  } finally {
    clientAbort.cleanup();
  }
}

export async function handleDesktopSystemStatusRoute(
  res: ServerResponse,
  reqUrl: URL,
  ctx: AgentHubRouteContext,
): Promise<boolean> {
  if (!ctx.systemTelemetry) {
    sendJson(res, 501, { ok: false, error: 'NOT_IMPLEMENTED', message: 'Host telemetry service is unavailable.' });
    return true;
  }
  return withClientAbort(res, async (signal) => {
    if (signal.aborted) return true;
    const force = reqUrl.searchParams.get('force') === '1' || reqUrl.searchParams.get('force') === 'true';
    const snapshot = await ctx.systemTelemetry!.getSnapshot(force);
    if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, 200, snapshot);
    return true;
  });
}

export async function handleCrossDeviceRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  ctx: AgentHubRouteContext,
): Promise<boolean> {
  if (method === 'GET' && pathname === '/v1/cross-device/config') {
    const cfg = ctx.crossDeviceBridge?.getConfig() ?? {
      enablePcControlTools: true,
      enablePhoneControlTools: true,
      allowRemoteDeviceControl: true,
      reuseRunnerForRemoteControl: true,
    };
    sendJson(res, 200, { ok: true, config: cfg });
    return true;
  }

  if (method === 'PUT' && pathname === '/v1/cross-device/config') {
    const body = await readJsonBody(req);
    if (!ctx.crossDeviceBridge) {
      sendJson(res, 501, { ok: false, error: 'NOT_IMPLEMENTED', message: 'Cross-device bridge is unavailable.' });
      return true;
    }
    const updated = ctx.crossDeviceBridge.updateConfig({
      ...(typeof body.enablePcControlTools === 'boolean' ? { enablePcControlTools: body.enablePcControlTools } : {}),
      ...(typeof body.enablePhoneControlTools === 'boolean' ? { enablePhoneControlTools: body.enablePhoneControlTools } : {}),
      ...(typeof body.allowRemoteDeviceControl === 'boolean' ? { allowRemoteDeviceControl: body.allowRemoteDeviceControl } : {}),
      ...(typeof body.reuseRunnerForRemoteControl === 'boolean' ? { reuseRunnerForRemoteControl: body.reuseRunnerForRemoteControl } : {}),
    });
    sendJson(res, 200, { ok: true, config: updated });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/cross-device/peers') {
    if (!ctx.crossDeviceBridge) {
      sendJson(res, 200, { ok: true, pcs: [], phones: [] });
      return true;
    }
    return withClientAbort(res, async (signal) => {
      if (signal.aborted) return true;
      const peers = await ctx.crossDeviceBridge!.listPeers({ signal });
      if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, 200, peers);
      return true;
    });
  }

  if (method === 'POST' && pathname === '/v1/cross-device/invoke') {
    const body = await readJsonBody(req);
    if (!ctx.crossDeviceBridge) {
      sendJson(res, 501, { ok: false, error: 'NOT_IMPLEMENTED', message: 'Cross-device bridge is unavailable.' });
      return true;
    }
    const toolName = typeof body.tool === 'string' ? body.tool.trim() : '';
    const input = body.input && typeof body.input === 'object' && !Array.isArray(body.input)
      ? (body.input as Record<string, unknown>)
      : {};
    if (!toolName) {
      sendJson(res, 400, { ok: false, error: 'TOOL_REQUIRED', message: 'tool name is required.' });
      return true;
    }
    return withClientAbort(res, async (signal) => {
      if (signal.aborted) return true;
      const result = await ctx.crossDeviceBridge!.executeTool(toolName, input, { signal });
      if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, crossDeviceToolErrorStatus(result), result);
      return true;
    });
  }

  if (method === 'POST' && pathname === '/v1/remote-control/session') {
    const body = await readJsonBody(req);
    if (!ctx.crossDeviceBridge) {
      sendJson(res, 501, { ok: false, error: 'NOT_IMPLEMENTED', message: 'Remote control session resolver unavailable.' });
      return true;
    }
    return withClientAbort(res, async (signal) => {
      if (signal.aborted) return true;
      const plan = await ctx.crossDeviceBridge!.resolveRunnerRemoteControlSession({
        runnerId: typeof body.runnerId === 'string' ? body.runnerId : undefined,
        deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
        isLocalHost: body.isLocalHost === true,
        signal,
      });
      if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, 200, plan);
      return true;
    });
  }

  return false;
}

export async function handleRemoteRunnerSystemRoute(
  res: ServerResponse,
  reqUrl: URL,
  safePath: string,
  forwardSearch: string,
  targetRunnerId: string,
  ctx: AgentHubRouteContext,
): Promise<boolean> {
  const localDirect = ctx.localRunnerDirect;
  return withClientAbort(res, async (signal) => {
    if (signal.aborted) return true;
    if (localDirect && ctx.systemTelemetry && await localDirect.matchesLocalRunnerId(targetRunnerId)) {
      const force = reqUrl.searchParams.get('force') === '1' || reqUrl.searchParams.get('force') === 'true';
      const snapshot = await ctx.systemTelemetry.getSnapshot(force);
      if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, 200, snapshot);
      return true;
    }
    if (signal.aborted) return true;
    if (isSyntheticLocalRunnerId(targetRunnerId)) {
      const unavailable = syntheticRunnerUnavailableResult();
      if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, unavailable.status, unavailable.body);
      return true;
    }
    const proxied = await ctx.agentHubClient.proxyJson('GET', `${safePath}${forwardSearch}`, undefined, { signal });
    if (!res.writableEnded && !res.destroyed && !signal.aborted) {
      sendJson(res, proxied.status, proxied.body, mergeProxyHeaders(proxied));
    }
    return true;
  });
}
