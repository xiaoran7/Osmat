/**
 * Osmat — Cross-Device PC Control Action Helpers (`cross-device-pc-actions.ts`).
 * - Handles `read_session`, `system_status`, `remote_control_info`, `dispatch_session`, and `cancel_session`/`interrupt`.
 * - Preserves `commandId` on indeterminate gateway outcomes (`408`, `429`, `499`, `>= 500`),
 *   accepts synchronous `200 { status: "accepted" }` receipts, preserves non-2xx `/replies` errors,
 *   and forwards `AbortSignal` into `AgentHubGatewayClient.proxyJson`.
 * Author: Tanner
 */
import type { AgentHubGatewayClient } from './agenthub-client.js';
import type { LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import type { RemoteControlSessionPlan } from './cross-device-bridge.js';

export interface CrossDeviceToolResult {
  ok: boolean;
  data?: unknown;
  code?: string;
  error?: string;
  status?: number;
  message?: string;
}

export interface RunnerMeta {
  id: string;
  name: string;
  online: boolean;
  hostGeneration: string;
  workspaces: string[];
  workspaceLabels: Record<string, string>;
  availableAgents: string[];
}

const REMOTE_WORKSPACE_ID_RE = /^ws-[A-Za-z0-9_-]{1,24}-[0-9a-f]{16}$/u;

export function asObject(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

export function isIndeterminateCommandStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429 || status === 499;
}

function isEphemeralRemoteWorkspace(wsId: string, label?: string): boolean {
  const idLower = wsId.toLowerCase();
  if (
    idLower.startsWith('ws-_tmp') ||
    idLower.startsWith('ws-.tmp') ||
    idLower.startsWith('ws-agenthub-native-') ||
    idLower.startsWith('ws-temp-') ||
    idLower.startsWith('ws-probe-workspace-') ||
    idLower.startsWith('ws-outputs-')
  ) {
    return true;
  }
  const lbl = (label ?? '').replace(/\\/g, '/').toLowerCase();
  return (
    lbl.includes('/appdata/local/temp') ||
    lbl.includes('/.claude/worktrees/') ||
    lbl.includes('/_scratch/') ||
    lbl.includes('/e2e-data/')
  );
}

export function normalizeRemoteAgentType(raw: unknown, available: string[]): string {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (!clean || clean === 'auto') {
    const normalizedAvailable = available.map((a) => a.trim().toLowerCase()).filter(Boolean);
    if (normalizedAvailable.includes('osmat')) return 'osmat';
    return normalizedAvailable[0] ?? 'codex';
  }
  if (clean === 'claude' || clean === 'claude-code' || clean === 'claude_code') return 'claude_code';
  if (clean === 'antigravity' || clean === 'agy') return 'antigravity';
  return clean;
}

export function extractRunnerMeta(rawRunner: Record<string, unknown>): RunnerMeta {
  const hello = asObject(rawRunner.hello);
  const id = String(rawRunner.runner_id ?? rawRunner.id ?? '').trim();
  const name = String(
    hello?.device_name ?? rawRunner.device_name ?? rawRunner.deviceName ?? id,
  ).trim() || id;
  const hostGeneration = String(
    hello?.host_generation ?? rawRunner.host_generation ?? rawRunner.hostGeneration ?? '',
  ).trim();
  const rawWs = Array.isArray(hello?.workspaces)
    ? hello.workspaces
    : Array.isArray(rawRunner.workspaces)
      ? rawRunner.workspaces
      : [];
  const workspaces = rawWs.filter((w): w is string => typeof w === 'string' && w.trim().length > 0);
  const workspaceLabels: Record<string, string> = {};
  const rawLabels = asObject(hello?.workspace_labels ?? rawRunner.workspace_labels);
  if (rawLabels) {
    for (const [k, v] of Object.entries(rawLabels)) {
      if (typeof v === 'string' && v.trim()) workspaceLabels[k] = v.trim();
    }
  }
  const rawAgents = Array.isArray(hello?.available_agents) ? hello.available_agents : [];
  const availableAgents = rawAgents
    .map((item) => asObject(item))
    .filter((a): a is Record<string, unknown> => Boolean(a && a.available !== false && a.launchable !== false))
    .map((a) => String(a.id ?? '').trim())
    .filter(Boolean);
  return { id, name, online: Boolean(rawRunner.online), hostGeneration, workspaces, workspaceLabels, availableAgents };
}

async function resolveOnlineRunnerTarget(params: {
  agentHubClient: AgentHubGatewayClient;
  localRunnerDirect?: LocalOsmatRunnerDirectClient;
  runnerId: string;
  signal?: AbortSignal;
}): Promise<
  | { ok: true; target: RunnerMeta; cursor: number }
  | { ok: false; result: CrossDeviceToolResult }
> {
  const { agentHubClient, localRunnerDirect, runnerId, signal } = params;
  const sessionsProxy = await agentHubClient.proxyJson('GET', '/v3/remote/sessions', undefined, signal ? { signal } : {});
  if (!sessionsProxy.ok && sessionsProxy.status === 499) {
    return {
      ok: false,
      result: {
        ok: false,
        code: sessionsProxy.code ?? 'CLIENT_ABORTED',
        status: 499,
        message: String(sessionsProxy.body.message ?? 'Client disconnected.'),
      },
    };
  }
  const sessionsSnap = localRunnerDirect
    ? await localRunnerDirect.enrichRemoteSessionsResponse(sessionsProxy.status, sessionsProxy.body)
    : sessionsProxy;
  const runners = Array.isArray(sessionsSnap.body.runners) ? (sessionsSnap.body.runners as Array<Record<string, unknown>>) : [];
  const targetRaw = runners.find((r) => String(r.runner_id ?? r.id ?? '') === runnerId);
  const target = targetRaw ? extractRunnerMeta(targetRaw) : null;
  if (!target || !target.online) {
    return {
      ok: false,
      result: { ok: false, code: 'RUNNER_OFFLINE', message: `Target PC "${runnerId}" is offline or unreachable.` },
    };
  }
  if (!target.hostGeneration) {
    return {
      ok: false,
      result: { ok: false, code: 'MISSING_HOST_GENERATION', message: `Target PC "${runnerId}" has not reported host_generation yet.` },
    };
  }
  const cursor = sessionsProxy.ok ? Number(sessionsProxy.body.cursor ?? 0) : 0;
  return { ok: true, target, cursor };
}

async function submitRunnerCommand(params: {
  agentHubClient: AgentHubGatewayClient;
  localRunnerDirect?: LocalOsmatRunnerDirectClient;
  runnerId: string;
  hubSessionId: string;
  hostGeneration: string;
  clientCmdId: string;
  cursor: number;
  command: Record<string, unknown>;
  workspaceId?: string;
  signal?: AbortSignal;
}): Promise<CrossDeviceToolResult> {
  const {
    agentHubClient, localRunnerDirect, runnerId, hubSessionId,
    hostGeneration, clientCmdId, cursor, command, workspaceId, signal,
  } = params;
  const payload = {
    client_cmd_id: clientCmdId,
    hub_session_id: hubSessionId,
    host_generation: hostGeneration,
    command,
  };
  const session = {
    runnerId,
    hubSessionId,
    ...(workspaceId ? { workspaceId } : {}),
    cursor,
    commandId: clientCmdId,
  };

  if (localRunnerDirect) {
    const direct = await localRunnerDirect.executeCommandDirect(runnerId, payload);
    if (direct.handled) {
      if (direct.body.ok !== true) {
        if (isIndeterminateCommandStatus(direct.status) || direct.body.error === 'command_outcome_unknown') {
          return {
            ok: false,
            code: 'COMMAND_OUTCOME_UNKNOWN',
            data: { ...session, status: 'indeterminate' },
            message: 'Use read_session with this commandId before retrying.',
          };
        }
        return {
          ok: false,
          code: String(direct.body.error ?? 'command_rejected'),
          message: String(direct.body.message ?? 'Local command rejected.'),
        };
      }
      return { ok: true, data: { ...session, status: 'accepted', accepted: true, local: true } };
    }
  }

  const res = await agentHubClient.proxyJson(
    'POST',
    `/v3/remote/runners/${encodeURIComponent(runnerId)}/commands`,
    payload,
    signal ? { signal } : {},
  );
  if (!res.ok && !isIndeterminateCommandStatus(res.status)) {
    return {
      ok: false,
      code: res.code ?? `HTTP_${res.status}`,
      status: res.status,
      message: String(res.body.message ?? 'Remote PC command rejected.'),
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      code: 'COMMAND_OUTCOME_UNKNOWN',
      status: res.status,
      data: { ...session, status: 'indeterminate' },
      message: 'Use read_session with this commandId before retrying.',
    };
  }
  const reportedStatus = typeof res.body.status === 'string' ? res.body.status.trim() : '';
  const returnedCmdId = typeof res.body.client_cmd_id === 'string' ? res.body.client_cmd_id.trim() : '';
  const validQueued = reportedStatus === 'queued' && returnedCmdId === clientCmdId;
  const validAccepted = reportedStatus === 'accepted' && (!returnedCmdId || returnedCmdId === clientCmdId);
  if (!validQueued && !validAccepted) {
    return {
      ok: false,
      code: 'COMMAND_OUTCOME_UNKNOWN',
      data: { ...session, status: 'indeterminate' },
      message: 'Use read_session with this commandId before retrying.',
    };
  }
  return { ok: true, data: { ...session, status: reportedStatus } };
}

export async function executePcControlAction(params: {
  agentHubClient: AgentHubGatewayClient;
  localRunnerDirect?: LocalOsmatRunnerDirectClient;
  resolveRemoteControl: (runnerId: string, signal?: AbortSignal) => Promise<RemoteControlSessionPlan>;
  input: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<CrossDeviceToolResult> {
  const { agentHubClient, localRunnerDirect, resolveRemoteControl, input, signal } = params;
  const action = String(input.action ?? 'system_status').trim();
  const runnerId = String(input.runnerId ?? input.runner_id ?? '').trim();
  if (!runnerId) {
    return { ok: false, code: 'MISSING_RUNNER_ID', message: 'runnerId is required. Call pc_list_devices first.' };
  }

  if (action === 'read_session') {
    const hub = String(input.hubSessionId ?? input.hub_session_id ?? '').trim();
    const after = input.after ?? 0;
    if (!hub || !Number.isSafeInteger(after) || Number(after) < 0) {
      return { ok: false, code: 'INVALID_SESSION_CURSOR', message: 'Provide hubSessionId and a non-negative cursor.' };
    }
    const path = `/v3/remote/sessions/${encodeURIComponent(runnerId)}/${encodeURIComponent(hub)}`;
    const commandId = String(input.commandId ?? '').trim();
    const query = new URLSearchParams({ after: String(after) });
    if (commandId) query.set('commandId', commandId);
    const page = await agentHubClient.proxyJson('GET', `${path}/replies?${query}`, undefined, signal ? { signal } : {});
    if (!page.ok) {
      const upstreamCode = typeof page.body.code === 'string' && page.body.code.trim()
        ? page.body.code.trim()
        : typeof page.body.error === 'string' && page.body.error.trim()
          ? page.body.error.trim()
          : (page.code ?? `HTTP_${page.status}`);
      const upstreamError = typeof page.body.error === 'string' && page.body.error.trim()
        ? page.body.error.trim()
        : upstreamCode;
      const upstreamMessage = typeof page.body.message === 'string' && page.body.message.trim()
        ? page.body.message.trim()
        : 'Cannot read the delegated session.';
      return {
        ok: false,
        code: upstreamCode,
        error: upstreamError,
        status: page.status,
        message: upstreamMessage,
        data: { status: page.status, code: upstreamCode, error: upstreamError, message: upstreamMessage },
      };
    }
    if (commandId && (page.body.commandId !== commandId || !page.body.status)) {
      return { ok: false, code: 'COMMAND_STATUS_UNAVAILABLE', message: 'Gateway did not return the requested command status.' };
    }
    return { ok: true, data: page.body };
  }

  if (action === 'system_status') {
    const res = await agentHubClient.proxyJson(
      'GET',
      `/v3/remote/runners/${encodeURIComponent(runnerId)}/system`,
      undefined,
      signal ? { signal } : {},
    );
    if (res.ok) return { ok: true, data: res.body.system ?? res.body };
    if (res.status === 404 || res.status === 501) {
      return {
        ok: false,
        code: 'UNSUPPORTED_GATEWAY_FEATURE',
        message: 'Gateway or target runner does not expose /v3/remote/runners/:id/system yet.',
      };
    }
    return { ok: false, code: res.code ?? `HTTP_${res.status}`, status: res.status, message: String(res.body.message ?? 'Unable to read remote PC telemetry.') };
  }

  if (action === 'remote_control_info') {
    const plan = await resolveRemoteControl(runnerId, signal);
    return { ok: plan.ok, data: plan, message: plan.message };
  }

  if (action === 'cancel_session' || action === 'interrupt') {
    const hubSessionId = String(input.hubSessionId ?? input.hub_session_id ?? '').trim();
    if (!hubSessionId) {
      return { ok: false, code: 'HUB_SESSION_ID_REQUIRED', message: 'hubSessionId is required for pc_control(action="cancel_session").' };
    }
    const resolved = await resolveOnlineRunnerTarget({ agentHubClient, localRunnerDirect, runnerId, signal });
    if (!resolved.ok) return resolved.result;
    const clientCmdId = `xdev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return submitRunnerCommand({
      agentHubClient,
      localRunnerDirect,
      runnerId,
      hubSessionId,
      hostGeneration: resolved.target.hostGeneration,
      clientCmdId,
      cursor: resolved.cursor,
      command: { action: 'interrupt' },
      signal,
    });
  }

  if (action === 'dispatch_session') {
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt) {
      return { ok: false, code: 'PROMPT_REQUIRED', message: 'prompt is required for pc_control(action="dispatch_session").' };
    }
    const resolved = await resolveOnlineRunnerTarget({ agentHubClient, localRunnerDirect, runnerId, signal });
    if (!resolved.ok) return resolved.result;
    const { target, cursor } = resolved;
    const explicitSessionId = String(input.hubSessionId ?? input.hub_session_id ?? '').trim();
    const clientCmdId = `xdev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const hubSessionId = explicitSessionId || `osmat-${clientCmdId}`;

    if (explicitSessionId) {
      return submitRunnerCommand({
        agentHubClient,
        localRunnerDirect,
        runnerId,
        hubSessionId,
        hostGeneration: target.hostGeneration,
        clientCmdId,
        cursor,
        command: { action: 'send_prompt', text: prompt, acquire_control: true },
        signal,
      });
    }

    const requestedWs = String(input.workspacePath ?? input.workspace_path ?? '').trim();
    const validWorkspaces = target.workspaces.filter((w) => REMOTE_WORKSPACE_ID_RE.test(w));
    const resolvedWs = requestedWs && requestedWs !== '.'
      ? validWorkspaces.find((id) => id === requestedWs || target.workspaceLabels[id] === requestedWs)
      : validWorkspaces.find((id) => !isEphemeralRemoteWorkspace(id, target.workspaceLabels[id])) ?? validWorkspaces[0];
    if (!resolvedWs) {
      return {
        ok: false,
        code: 'INVALID_WORKSPACE_ID',
        message: 'A valid remote workspace ID (ws-*) is required to create a new PC session; call pc_list_devices to inspect workspaces.',
      };
    }
    return submitRunnerCommand({
      agentHubClient,
      localRunnerDirect,
      runnerId,
      hubSessionId,
      hostGeneration: target.hostGeneration,
      clientCmdId,
      cursor,
      workspaceId: resolvedWs,
      command: {
        action: 'connect',
        mode: 'create',
        workspace_path: resolvedWs,
        agent_type: normalizeRemoteAgentType(input.agent, target.availableAgents),
        initial_prompt: { text: prompt },
      },
      signal,
    });
  }

  return { ok: false, code: 'UNSUPPORTED_ACTION', message: `Unsupported pc_control action: "${action}".` };
}
