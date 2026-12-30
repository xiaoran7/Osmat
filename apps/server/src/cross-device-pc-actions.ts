/**
 * Osmat — Cross-Device PC Control Action Helpers (`cross-device-pc-actions.ts`).
 * - Handles `read_session`, `system_status`, `remote_control_info`, `dispatch_session`, and `cancel_session`/`interrupt`.
 * - Preserves `commandId` on indeterminate gateway or local-direct outcomes (`408`, `429`, `499`, `>= 500`),
 *   accepts synchronous `200 { status: "accepted" }` receipts, validates monotonic `read_session` cursors
 *   with `runnerId`/`hubSessionId` enrichment, preserves non-2xx `/replies` errors,
 *   keeps `2.10.7` local catalog enrichment + `canonicalWorkspacePathKey` matching, and forwards `AbortSignal`.
 * Author: Tanner
 */
import type { AgentHubGatewayClient } from './agenthub-client.js';
import type { RemoteControlSessionPlan } from './cross-device-bridge.js';
import { parseReadSessionCursor, validateAndEnrichReadSessionPage } from './cross-device-session-helpers.js';
import type { LocalOsmatRunnerDirectClient } from './local-runner-direct.js';
import { canonicalWorkspacePathKey, REMOTE_WORKSPACE_ID_RE } from './local-runner-merge.js';
import {
  isIndeterminateHttpStatus,
  isSyntheticLocalRunnerId,
  normalizeCommandReceiptResponse,
  normalizeReceiptStatus,
  type LocalDirectHttpResult,
} from './local-runner-protocol.js';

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

export function asObject(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

const FALLBACK_CURSOR_TIMEOUT_MS = 3_000;

export function isIndeterminateCommandStatus(status: number): boolean {
  return isIndeterminateHttpStatus(status);
}

function parseValidCursor(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function syntheticLocalRunnerOfflineResult(includeData = false): CrossDeviceToolResult {
  const message = 'Local osmat-runner is offline.';
  return {
    ok: false,
    code: 'runner_offline',
    error: 'runner_offline',
    status: 503,
    message,
    ...(includeData ? { data: { status: 503, code: 'runner_offline', error: 'runner_offline', message } } : {}),
  };
}

function indeterminateCommandResult(
  session: Record<string, unknown>,
  status?: number,
): CrossDeviceToolResult {
  return {
    ok: false,
    code: 'COMMAND_OUTCOME_UNKNOWN',
    ...(typeof status === 'number' && status >= 400 ? { status } : {}),
    data: { ...session, status: 'indeterminate' },
    message: 'Use read_session with this commandId before retrying.',
  };
}

function normalizeLocalDirectCommandResult(
  direct: LocalDirectHttpResult,
  localSession: Record<string, unknown>,
  runnerId: string,
  hubSessionId: string,
  clientCmdId: string,
): CrossDeviceToolResult {
  if (direct.status === 499 && direct.body.pre_send_abort === true) {
    return {
      ok: false,
      code: String(direct.body.code ?? 'CLIENT_ABORTED'),
      status: 499,
      message: String(direct.body.message ?? 'Client disconnected.'),
    };
  }
  if (direct.status === 503 && direct.body.pre_delivery === true) {
    return {
      ok: false,
      code: String(direct.body.error ?? 'command_rejected'),
      status: direct.status,
      data: { ...localSession, status: 'rejected', local: true },
      message: String(direct.body.message ?? 'Local command rejected.'),
    };
  }
  if (
    isIndeterminateCommandStatus(direct.status) ||
    direct.body.error === 'command_outcome_unknown' ||
    direct.body.error === 'indeterminate' ||
    direct.body.indeterminate === true
  ) {
    return indeterminateCommandResult(localSession, direct.status);
  }
  const hasReceipt = asObject(direct.body.receipt) !== null;
  const normalized = hasReceipt
    ? normalizeCommandReceiptResponse(direct.status, direct.body, {
        runnerId,
        fallbackHubSessionId: hubSessionId,
        fallbackCommandId: clientCmdId,
        localDirect: true,
      })
    : { status: direct.status, body: direct.body };

  if (normalized.body.ok !== true) {
    if (normalized.body.indeterminate === true || normalized.body.error === 'indeterminate') {
      return indeterminateCommandResult(localSession, normalized.status);
    }
    const receipt = asObject(normalized.body.receipt);
    const normalizedReceiptStatus = normalizeReceiptStatus(receipt?.status);
    const receiptStatus =
      normalizedReceiptStatus === 'cancelled' ||
      normalizedReceiptStatus === 'failed' ||
      normalizedReceiptStatus === 'rejected'
        ? normalizedReceiptStatus
        : 'rejected';
    const code =
      typeof normalized.body.error === 'string' && normalized.body.error.trim()
        ? normalized.body.error.trim()
        : 'command_rejected';
    const message =
      typeof normalized.body.message === 'string' && normalized.body.message.trim()
        ? normalized.body.message.trim()
        : 'Local command rejected.';
    return {
      ok: false,
      code,
      ...(normalized.status >= 400 ? { status: normalized.status } : {}),
      data: { ...localSession, status: receiptStatus, local: true },
      message,
    };
  }

  const receipt = asObject(normalized.body.receipt);
  const receiptStatus = normalizeReceiptStatus(receipt?.status);
  const okStatus =
    receiptStatus === 'running' || receiptStatus === 'succeeded' || receiptStatus === 'accepted'
      ? receiptStatus
      : 'accepted';
  return {
    ok: true,
    data: { ...localSession, status: okStatus, accepted: true, local: true },
  };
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
  | { ok: true; target: RunnerMeta; cursor: number; localCursor?: number }
  | { ok: false; result: CrossDeviceToolResult }
> {
  const { agentHubClient, localRunnerDirect, runnerId, signal } = params;
  if (signal?.aborted) {
    return {
      ok: false,
      result: { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' },
    };
  }
  const isLocalRunner = Boolean(
    localRunnerDirect &&
    typeof localRunnerDirect.matchesLocalRunnerId === 'function' &&
    (await localRunnerDirect.matchesLocalRunnerId(runnerId)),
  );
  if (signal?.aborted) {
    return {
      ok: false,
      result: { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' },
    };
  }

  let sessionsSnap: { status: number; body: Record<string, unknown> };
  let rawCursor = 0;
  if (isLocalRunner) {
    sessionsSnap = await localRunnerDirect!.enrichRemoteSessionsResponse(503, {}, 'catalog');
  } else {
    if (isSyntheticLocalRunnerId(runnerId)) {
      return { ok: false, result: syntheticLocalRunnerOfflineResult() };
    }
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
    sessionsSnap = localRunnerDirect
      ? await localRunnerDirect.enrichRemoteSessionsResponse(sessionsProxy.status, sessionsProxy.body, 'catalog')
      : sessionsProxy;
    rawCursor = sessionsProxy.ok ? Number(sessionsProxy.body.cursor ?? 0) : 0;
  }
  if (signal?.aborted) {
    return {
      ok: false,
      result: { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' },
    };
  }

  const runners =
    sessionsSnap.status >= 200 && sessionsSnap.status < 300 && Array.isArray(sessionsSnap.body.runners)
      ? (sessionsSnap.body.runners as Array<Record<string, unknown>>)
      : [];
  const targetRaw = runners.find((r) => String(r.runner_id ?? r.id ?? '') === runnerId);
  const target = targetRaw ? extractRunnerMeta(targetRaw) : null;
  if (!target || !target.online) {
    if (isSyntheticLocalRunnerId(runnerId)) {
      return { ok: false, result: syntheticLocalRunnerOfflineResult() };
    }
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
  const cursor = Number.isSafeInteger(rawCursor) && rawCursor >= 0 ? rawCursor : 0;
  const rawLocalCursor = sessionsSnap.body.local_cursor;
  const localCursor =
    typeof rawLocalCursor === 'number' && Number.isSafeInteger(rawLocalCursor) && rawLocalCursor >= 0
      ? rawLocalCursor
      : undefined;
  return { ok: true, target, cursor, ...(localCursor !== undefined ? { localCursor } : {}) };
}

async function submitRunnerCommand(params: {
  agentHubClient: AgentHubGatewayClient;
  localRunnerDirect?: LocalOsmatRunnerDirectClient;
  runnerId: string;
  hubSessionId: string;
  hostGeneration: string;
  clientCmdId: string;
  cursor: number;
  localCursor?: number;
  command: Record<string, unknown>;
  workspaceId?: string;
  signal?: AbortSignal;
}): Promise<CrossDeviceToolResult> {
  const {
    agentHubClient, localRunnerDirect, runnerId, hubSessionId,
    hostGeneration, clientCmdId, cursor, localCursor, command, workspaceId, signal,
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
  const localSession = localCursor !== undefined ? { ...session, cursor: localCursor } : session;

  let fellBackFromLocal = false;
  if (localRunnerDirect) {
    const direct = await localRunnerDirect.executeCommandDirect(runnerId, payload, signal);
    if (direct.handled) {
      return normalizeLocalDirectCommandResult(direct, localSession, runnerId, hubSessionId, clientCmdId);
    }
    fellBackFromLocal = true;
  }

  if (signal?.aborted) {
    return {
      ok: false,
      code: 'CLIENT_ABORTED',
      status: 499,
      message: 'Client disconnected.',
    };
  }
  if (isSyntheticLocalRunnerId(runnerId)) {
    return syntheticLocalRunnerOfflineResult();
  }

  const targetsExistingSession = command.action !== 'connect' || command.mode !== 'create';
  const needsFallbackCursorHydration =
    fellBackFromLocal && cursor === 0 && (localCursor !== undefined || targetsExistingSession);

  let resolvedCloudCursor = cursor;
  if (needsFallbackCursorHydration) {
    try {
      const sessionsProxy = await agentHubClient.proxyJson('GET', '/v3/remote/sessions', undefined, {
        timeoutMs: FALLBACK_CURSOR_TIMEOUT_MS,
        maxRetries: 0,
        ...(signal ? { signal } : {}),
      });
      if (sessionsProxy.ok) {
        const cloudCursor = parseValidCursor(sessionsProxy.body.cursor);
        if (cloudCursor !== null) resolvedCloudCursor = cloudCursor;
      }
    } catch {
      // Non-fatal: proceed to Cloud command dispatch with cursor 0 if watermark lookup fails.
    }
    if (signal?.aborted) {
      return {
        ok: false,
        code: 'CLIENT_ABORTED',
        status: 499,
        message: 'Client disconnected.',
      };
    }
  }

  const cloudSession =
    resolvedCloudCursor === session.cursor ? session : { ...session, cursor: resolvedCloudCursor };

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
      data: { ...cloudSession, status: 'indeterminate' },
      message: 'Use read_session with this commandId before retrying.',
    };
  }
  const normalized = normalizeCommandReceiptResponse(res.status, res.body, {
    runnerId,
    fallbackHubSessionId: hubSessionId,
    fallbackCommandId: clientCmdId,
  });
  if (normalized.body.ok === false) {
    if (normalized.body.indeterminate === true || normalized.body.error === 'indeterminate') {
      return {
        ok: false,
        code: 'COMMAND_OUTCOME_UNKNOWN',
        data: { ...cloudSession, status: 'indeterminate' },
        message: 'Use read_session with this commandId before retrying.',
      };
    }
    const normalizedReceipt = asObject(normalized.body.receipt);
    const receiptStatus =
      typeof normalizedReceipt?.status === 'string' && normalizedReceipt.status.trim()
        ? normalizedReceipt.status.trim()
        : 'rejected';
    const code =
      typeof normalized.body.error === 'string' && normalized.body.error.trim()
        ? normalized.body.error.trim()
        : 'command_rejected';
    const message =
      typeof normalized.body.message === 'string' && normalized.body.message.trim()
        ? normalized.body.message.trim()
        : 'Remote PC command rejected.';
    return {
      ok: false,
      code,
      status: normalized.status >= 400 ? normalized.status : 400,
      data: { ...cloudSession, status: receiptStatus },
      message,
    };
  }
  const receipt = asObject(normalized.body.receipt) ?? normalized.body;
  const reportedStatus = typeof receipt.status === 'string' ? receipt.status.trim() : '';
  const returnedCmdId =
    typeof receipt.client_cmd_id === 'string' && receipt.client_cmd_id.trim()
      ? receipt.client_cmd_id.trim()
      : typeof normalized.body.client_cmd_id === 'string'
        ? normalized.body.client_cmd_id.trim()
        : '';
  const validQueued = reportedStatus === 'queued' && returnedCmdId === clientCmdId;
  const validAccepted =
    (reportedStatus === 'accepted' || reportedStatus === 'running' || reportedStatus === 'succeeded') &&
    (!returnedCmdId || returnedCmdId === clientCmdId);
  if (!validQueued && !validAccepted) {
    return {
      ok: false,
      code: 'COMMAND_OUTCOME_UNKNOWN',
      data: { ...cloudSession, status: 'indeterminate' },
      message: 'Use read_session with this commandId before retrying.',
    };
  }
  return { ok: true, data: { ...cloudSession, status: reportedStatus } };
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
    const after = parseReadSessionCursor(input.after);
    if (!hub || after === null) {
      return { ok: false, code: 'INVALID_SESSION_CURSOR', message: 'Provide hubSessionId and a non-negative cursor.' };
    }
    if (signal?.aborted) {
      return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
    }
    const commandId = String(input.commandId ?? '').trim();
    if (
      localRunnerDirect &&
      typeof localRunnerDirect.matchesLocalRunnerId === 'function' &&
      typeof localRunnerDirect.readSessionDirect === 'function' &&
      (await localRunnerDirect.matchesLocalRunnerId(runnerId))
    ) {
      const localPage = await localRunnerDirect.readSessionDirect(runnerId, hub, after, commandId || undefined, signal);
      if (localPage.handled) {
        if (localPage.status < 200 || localPage.status >= 300) {
          const code = typeof localPage.body.code === 'string' && localPage.body.code.trim()
            ? localPage.body.code.trim()
            : typeof localPage.body.error === 'string' && localPage.body.error.trim()
              ? localPage.body.error.trim()
              : `HTTP_${localPage.status}`;
          const error = typeof localPage.body.error === 'string' && localPage.body.error.trim()
            ? localPage.body.error.trim()
            : code;
          const message = typeof localPage.body.message === 'string' && localPage.body.message.trim()
            ? localPage.body.message.trim()
            : 'Cannot read the delegated local session.';
          return {
            ok: false,
            code,
            error,
            status: localPage.status,
            message,
            data: { status: localPage.status, code, error, message },
          };
        }
        return validateAndEnrichReadSessionPage({ runnerId, hubSessionId: hub, after, commandId, body: localPage.body });
      }
    }
    if (signal?.aborted) {
      return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
    }
    if (isSyntheticLocalRunnerId(runnerId)) {
      return syntheticLocalRunnerOfflineResult(true);
    }
    const path = `/v3/remote/sessions/${encodeURIComponent(runnerId)}/${encodeURIComponent(hub)}`;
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
    return validateAndEnrichReadSessionPage({ runnerId, hubSessionId: hub, after, commandId, body: page.body });
  }

  if (action === 'system_status') {
    if (signal?.aborted) {
      return { ok: false, code: 'CLIENT_ABORTED', status: 499, message: 'Client disconnected.' };
    }
    if (
      localRunnerDirect &&
      typeof localRunnerDirect.matchesLocalRunnerId === 'function' &&
      typeof localRunnerDirect.systemStatusDirect === 'function' &&
      (await localRunnerDirect.matchesLocalRunnerId(runnerId))
    ) {
      const localSys = await localRunnerDirect.systemStatusDirect(runnerId, signal);
      if (localSys.handled) {
        if (localSys.status >= 200 && localSys.status < 300) {
          return { ok: true, data: localSys.body.system ?? localSys.body };
        }
        if (localSys.status === 499) {
          return {
            ok: false,
            code: String(localSys.body.code ?? 'CLIENT_ABORTED'),
            status: 499,
            message: String(localSys.body.message ?? 'Client disconnected.'),
          };
        }
        if (localSys.status === 404 || localSys.status === 501) {
          return {
            ok: false,
            code: 'UNSUPPORTED_GATEWAY_FEATURE',
            status: 501,
            message: String(localSys.body.message ?? 'Local osmat-runner does not expose system telemetry.'),
          };
        }
        const localError =
          typeof localSys.body.error === 'string' && localSys.body.error.trim()
            ? localSys.body.error.trim()
            : undefined;
        return {
          ok: false,
          code: String(localSys.body.code ?? localError ?? `HTTP_${localSys.status}`),
          ...(localError ? { error: localError } : {}),
          status: localSys.status,
          message: String(localSys.body.message ?? 'Unable to read local runner telemetry.'),
        };
      }
    }
    if (isSyntheticLocalRunnerId(runnerId)) {
      return syntheticLocalRunnerOfflineResult();
    }
    const res = await agentHubClient.proxyJson(
      'GET',
      `/v3/remote/runners/${encodeURIComponent(runnerId)}/system`,
      undefined,
      signal ? { signal } : {},
    );
    if (res.ok) return { ok: true, data: res.body.system ?? res.body };
    if (res.status === 501) {
      return {
        ok: false,
        code: 'UNSUPPORTED_GATEWAY_FEATURE',
        status: 501,
        message: String(res.body.message ?? 'Gateway or target runner does not expose /v3/remote/runners/:id/system yet.'),
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        code: res.code ?? 'RUNNER_NOT_FOUND',
        status: 404,
        message: String(res.body.message ?? `Target runner "${runnerId}" was not found.`),
      };
    }
    return {
      ok: false,
      code: res.code ?? `HTTP_${res.status}`,
      status: res.status,
      message: String(res.body.message ?? 'Unable to read remote PC telemetry.'),
    };
  }

  if (action === 'remote_control_info') {
    const plan = await resolveRemoteControl(runnerId, signal);
    return {
      ok: plan.ok,
      data: plan,
      ...(plan.code ? { code: plan.code } : {}),
      ...(typeof plan.status === 'number' ? { status: plan.status } : {}),
      message: plan.message,
    };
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
      localCursor: resolved.localCursor,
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
    const { target, cursor, localCursor } = resolved;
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
        localCursor,
        command: { action: 'send_prompt', text: prompt, acquire_control: true },
        signal,
      });
    }

    const requestedWs = String(input.workspacePath ?? input.workspace_path ?? '').trim();
    const validWorkspaces = target.workspaces.filter((w) => REMOTE_WORKSPACE_ID_RE.test(w));
    const requestedKey = canonicalWorkspacePathKey(requestedWs);
    const resolvedWs = requestedWs && requestedWs !== '.'
      ? validWorkspaces.find((id) => id === requestedWs ||
        (requestedKey && canonicalWorkspacePathKey(target.workspaceLabels[id] ?? '') === requestedKey))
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
      localCursor,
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
