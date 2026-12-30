/**
 * Shared client-abort, proxy header, cross-device/remote-control, and system telemetry route helpers
 * extracted from `routes-agenthub-v3.ts` for strict single-file hygiene (<= 800 lines).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentHubGatewayClient, AgentHubProxyResponse } from './agenthub-client.js';
import { DEFAULT_CROSS_DEVICE_CONFIG } from './cross-device-bridge.js';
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

export function buildAgentHubOverviewPayload(params: {
  status: { configured: boolean; baseUrl: string; hasAuth: boolean };
  remoteSnap: AgentHubProxyResponse | null;
  runner: unknown;
  workspaces: unknown;
}): Record<string, unknown> {
  const { status, remoteSnap, runner, workspaces } = params;
  return {
    ok: true,
    configured: status.configured,
    connected: Boolean(remoteSnap?.ok),
    agentHubBaseUrl: status.baseUrl,
    hasAuth: status.hasAuth,
    ...(remoteSnap ? { statusCode: remoteSnap.status } : {}),
    ...(!status.configured
      ? { code: 'AGENTHUB_NOT_CONFIGURED' }
      : remoteSnap && !remoteSnap.ok
        ? {
            ...(remoteSnap.code ? { code: remoteSnap.code } : {}),
            ...(remoteSnap.retryAfterMs !== undefined ? { retryAfterMs: remoteSnap.retryAfterMs } : {}),
            ...(typeof remoteSnap.body.causeCode === 'string' ? { causeCode: remoteSnap.body.causeCode } : {}),
            ...(typeof remoteSnap.body.message === 'string' ? { message: remoteSnap.body.message } : {}),
          }
        : {}),
    runners: remoteSnap?.ok && Array.isArray(remoteSnap.body.runners) ? remoteSnap.body.runners : [],
    sessions: remoteSnap?.ok && Array.isArray(remoteSnap.body.sessions) ? remoteSnap.body.sessions : [],
    runner,
    workspaces,
  };
}

export function sendAccountChangedUnauthenticated(
  res: ServerResponse,
  agentHubClient: AgentHubGatewayClient,
): true {
  if (res.writableEnded || res.destroyed) return true;
  const latest = agentHubClient.getStatusSummary();
  const code = latest.hasAuth ? 'AGENTHUB_ACCOUNT_SWITCHED' : 'AGENTHUB_UNAUTHENTICATED';
  sendJson(res, 401, {
    ok: false,
    error: code,
    message: latest.hasAuth ? 'Account session changed.' : 'Account session ended.',
  });
  return true;
}

export function sendFencedAgentHubStatusResponse(
  res: ServerResponse,
  agentHubClient: AgentHubGatewayClient,
): true {
  if (res.writableEnded || res.destroyed) return true;
  const latest = agentHubClient.getStatusSummary();
  if (!latest.configured) {
    sendJson(res, 200, {
      ok: true,
      configured: false,
      connected: false,
      baseUrl: '',
      hasAuth: false,
      code: 'AGENTHUB_NOT_CONFIGURED',
    });
    return true;
  }
  const code = latest.hasAuth ? 'AGENTHUB_ACCOUNT_SWITCHED' : 'AGENTHUB_UNAUTHENTICATED';
  sendJson(res, 401, {
    ok: false,
    configured: true,
    connected: false,
    baseUrl: latest.baseUrl,
    hasAuth: latest.hasAuth,
    statusCode: 401,
    code,
    error: code,
    message: latest.hasAuth ? 'Account session changed.' : 'Account session ended.',
    runnersCount: 0,
    sessionsCount: 0,
  });
  return true;
}

export function sendFencedAgentHubOverviewResponse(
  res: ServerResponse,
  agentHubClient: AgentHubGatewayClient,
  runner: unknown,
  workspaces: unknown,
): true {
  if (res.writableEnded || res.destroyed) return true;
  const latest = agentHubClient.getStatusSummary();
  if (!latest.configured) {
    sendJson(res, 200, buildAgentHubOverviewPayload({ status: latest, remoteSnap: null, runner, workspaces }));
    return true;
  }
  const code = latest.hasAuth ? 'AGENTHUB_ACCOUNT_SWITCHED' : 'AGENTHUB_UNAUTHENTICATED';
  const syntheticSnap: AgentHubProxyResponse = {
    ok: false,
    status: 401,
    code,
    body: {
      ok: false,
      error: code,
      message: latest.hasAuth ? 'Account session changed.' : 'Account session ended.',
    },
  };
  sendJson(res, 401, {
    ...buildAgentHubOverviewPayload({ status: latest, remoteSnap: syntheticSnap, runner, workspaces }),
    ok: false,
    error: code,
  });
  return true;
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
    const cfg = ctx.crossDeviceBridge?.getConfig() ?? { ...DEFAULT_CROSS_DEVICE_CONFIG };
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
      const httpStatus = !plan.ok && typeof plan.status === 'number' && plan.status >= 400 ? plan.status : 200;
      if (!res.writableEnded && !res.destroyed && !signal.aborted) sendJson(res, httpStatus, plan);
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
      if (!res.writableEnded && !res.destroyed && !signal.aborted) {
        sendJson(res, unavailable.status, unavailable.body);
      }
      return true;
    }
    const proxied = await ctx.agentHubClient.proxyJson('GET', `${safePath}${forwardSearch}`, undefined, { signal });
    if (!res.writableEnded && !res.destroyed && !signal.aborted) {
      sendJson(res, proxied.status, proxied.body, mergeProxyHeaders(proxied));
    }
    return true;
  });
}
