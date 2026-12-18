/**
 * Pure Merge, Workspace-ID Preservation & Candidate Helpers for `LocalOsmatRunnerDirectClient` (`local-runner-merge.ts`).
 * Guarantees that local `/api/discover` and `/api/snapshot` overlays never clobber Cloud Gateway's
 * opaque `ws-*` workspace IDs with raw OS paths (which Cloud `parseRemoteCommand` rejects with `400 invalid_field`).
 * Author: Tanner
 */
import { readReasoningEfforts } from '@osmat/protocol';
import type { ProductStore } from './product-store.js';

export const REMOTE_WORKSPACE_ID_RE = /^ws-[A-Za-z0-9_-]{1,24}-[0-9a-f]{16}$/u;

export function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function unwrapDaemonResult(raw: unknown): Record<string, unknown> | null {
  const obj = asObj(raw);
  if (!obj) return null;
  const inner = asObj(obj.result);
  return inner ?? obj;
}

export function isRemoteWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && REMOTE_WORKSPACE_ID_RE.test(value.trim());
}

export function normalizePathSlashes(raw: string): string {
  let out = raw.trim().replace(/\\/g, '/');
  out = out.replace(/^([A-Za-z]):\s+/, '$1:/');
  out = out.replace(/^([A-Za-z]):\/+/, '$1:/');
  out = out.replace(/\/{2,}/g, '/');
  if (out.length > 1 && !/^[A-Za-z]:\/$/.test(out)) {
    out = out.replace(/\/+$/, '');
  }
  return out;
}

export function canonicalWorkspacePathKey(raw: string): string {
  const norm = normalizePathSlashes(raw);
  if (!norm || norm === '.') return '';
  if (/^[A-Za-z]:\//.test(norm) || norm.startsWith('~/')) {
    return norm.toLowerCase();
  }
  return norm;
}

export function buildWorkspacePathToIdMap(
  labels?: Record<string, string> | null,
  extraCandidates?: ReadonlyArray<Record<string, unknown>>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (labels) {
    for (const [wsId, labelPath] of Object.entries(labels)) {
      if (!isRemoteWorkspaceId(wsId) || typeof labelPath !== 'string') continue;
      const key = canonicalWorkspacePathKey(labelPath);
      if (key && !map.has(key)) map.set(key, wsId.trim());
    }
  }
  if (extraCandidates) {
    for (const cand of extraCandidates) {
      const ws = cand.workspace_path;
      if (!isRemoteWorkspaceId(ws)) continue;
      const label = labels?.[ws.trim()];
      if (typeof label === 'string') {
        const key = canonicalWorkspacePathKey(label);
        if (key && !map.has(key)) map.set(key, ws.trim());
      }
    }
  }
  return map;
}

export function resolvePreferredWorkspacePath(
  prevWorkspace: unknown,
  incomingWorkspace: unknown,
  pathToWsId: ReadonlyMap<string, string>,
): string | undefined {
  if (isRemoteWorkspaceId(prevWorkspace)) return prevWorkspace.trim();
  if (isRemoteWorkspaceId(incomingWorkspace)) return incomingWorkspace.trim();
  const rawIncoming = typeof incomingWorkspace === 'string' ? incomingWorkspace.trim() : '';
  if (rawIncoming) {
    const mapped = pathToWsId.get(canonicalWorkspacePathKey(rawIncoming));
    if (mapped) return mapped;
    return rawIncoming;
  }
  const rawPrev = typeof prevWorkspace === 'string' ? prevWorkspace.trim() : '';
  if (rawPrev) {
    const mapped = pathToWsId.get(canonicalWorkspacePathKey(rawPrev));
    if (mapped) return mapped;
    return rawPrev;
  }
  return undefined;
}

export function normalizeModelsPayload(raw: unknown): Record<string, unknown> | null {
  const unwrapped = unwrapDaemonResult(raw);
  if (!unwrapped) return null;
  const agents = asObj(unwrapped.agents);
  const data = Array.isArray(unwrapped.data) ? unwrapped.data : null;
  if (!agents && !data) return null;
  return {
    ...(agents ? { agents: { ...agents } } : {}),
    ...(data ? { data } : {}),
  };
}

export function withLocalClaudeEfforts(
  body: Record<string, unknown>,
  settings: Record<string, unknown> | null,
  upstreamBase: string,
  upstreamModels: readonly Record<string, unknown>[],
) {
  const hello = asObj(body.hello);
  const models = asObj(hello?.models);
  const agents = asObj(models?.agents);
  const entries = agents?.claude_code;
  const env = asObj(settings?.env);
  const capabilities = env?.CLAUDE_CODE_MODEL_CAPABILITIES;
  const base = env?.ANTHROPIC_BASE_URL;
  if (!Array.isArray(entries) || typeof capabilities !== 'string' || typeof base !== 'string'
    || !upstreamBase || base.trim().replace(/\/+$/, '') !== upstreamBase) return body;

  const flagsById = new Map<string, Set<string>>();
  for (const entry of capabilities.split(';')) {
    const [id, flags] = entry.split('=');
    if (id && flags) flagsById.set(id.trim(), new Set(flags.split(',').map(flag => flag.trim())));
  }
  const upstream = new Map(upstreamModels.map(model => [model.id, readReasoningEfforts(model)]));
  const hasDefault = entries.some(model => (model?.isDefault ?? model?.is_default) === true);
  const claude = entries.map(entry => {
    const model = asObj(entry);
    if (!model || typeof model.id !== 'string') return entry;
    const flags = flagsById.get(model.id);
    const levels = upstream.get(model.id);
    const marked = !hasDefault && settings?.model === model.id && model.isDefault == null && model.is_default == null
      ? { ...model, is_default: true } : model;
    if (readReasoningEfforts(model) || !flags?.has('effort') || !levels?.length) return marked;
    const efforts = levels.filter(level => level !== 'none' && (level !== 'xhigh' || flags.has('xhigh_effort')));
    if (efforts.length && flags.has('max_effort')) efforts.push('max');
    return { ...marked, supported_reasoning_levels: efforts };
  });
  return { ...body, hello: { ...hello, models: { ...models, agents: { ...agents, claude_code: claude } } } };
}

export function mergeModelCatalogs(
  base: Record<string, unknown> | null,
  overlay: Record<string, unknown> | null,
  osmatModels: Array<Record<string, unknown>>,
): Record<string, unknown> | null {
  const baseAgents = asObj(base?.agents) ?? {};
  const overlayAgents = asObj(overlay?.agents) ?? {};
  const mergedAgents: Record<string, unknown> = { ...baseAgents };
  for (const [key, val] of Object.entries(overlayAgents)) {
    if (Array.isArray(val) && val.length > 0) mergedAgents[key] = val;
  }
  if (osmatModels.length > 0 && (!Array.isArray(mergedAgents.osmat) || mergedAgents.osmat.length === 0)) {
    mergedAgents.osmat = osmatModels;
  }
  const mergedData = Array.isArray(overlay?.data) && overlay.data.length > 0
    ? overlay.data
    : Array.isArray(base?.data)
      ? base.data
      : undefined;
  const hasAgents = Object.keys(mergedAgents).length > 0;
  if (!hasAgents && !mergedData) return null;
  return {
    ...(hasAgents ? { agents: mergedAgents } : {}),
    ...(mergedData ? { data: mergedData } : {}),
  };
}

// The native archive flag drives Osmat's local row. Keep the mirror discoverable for remote restore.
export function listOsmatSessionCandidates(productStore: ProductStore) {
  const defaultModel = productStore.getSettings().defaultModelId || undefined;
  return productStore.listSessionSummaries(true).slice(0, 60).map(s => {
    const parsedTs = Date.parse(s.updatedAt);
    const activeRun = productStore.getActiveRun(s.sessionId);
    return {
      provider: 'osmat', providerSessionId: s.sessionId, archived: s.archived,
      title: s.title || 'Osmat 对话', workspacePath: s.workspacePath || '', model: s.modelId || defaultModel,
      lastActivityAtMs: Number.isFinite(parsedTs) ? parsedTs : Date.now(),
      executionState: activeRun ? (activeRun.status === 'awaiting_approval' ? 'awaiting_permission' : 'running') : 'idle',
      desktopActive: Boolean(activeRun), resumable: true, messageCount: s.entryCount ?? s.entries.length,
    };
  });
}

export function buildLiveOsmatCandidates(productStore: ProductStore): Array<Record<string, unknown>> {
  return listOsmatSessionCandidates(productStore).map(s => ({
    provider: s.provider,
    provider_session_id: s.providerSessionId.startsWith('osmat_') ? s.providerSessionId : 'osmat_' + s.providerSessionId,
    workspace_path: s.workspacePath || '.',
    title: s.title, model: s.model, execution_state: s.executionState,
    last_activity_at_ms: s.lastActivityAtMs, resumable: true, desktop_active: s.desktopActive,
  }));
}

export function mergeDiscoveryCandidates(
  cloudCandidates: Array<Record<string, unknown>>,
  localCandidates: Array<Record<string, unknown>>,
  osmatCandidates: Array<Record<string, unknown>>,
  pathToWsId: ReadonlyMap<string, string> = new Map(),
): Array<Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const item of cloudCandidates) {
    const pid = typeof item.provider_session_id === 'string' ? item.provider_session_id : '';
    if (pid) byId.set(pid, item);
  }
  for (const item of localCandidates) {
    const pid = typeof item.provider_session_id === 'string' ? item.provider_session_id : '';
    if (!pid) continue;
    const prev = byId.get(pid);
    const wsPath = resolvePreferredWorkspacePath(prev?.workspace_path, item.workspace_path, pathToWsId);
    byId.set(pid, {
      ...(prev ?? {}),
      ...item,
      ...(typeof prev?.title === 'string' && prev.title.trim() && !prev.title.trimStart().startsWith('[附件') &&
        (!item.title || String(item.title).trimStart().startsWith('[附件')) ? { title: prev.title } : {}),
      ...(wsPath ? { workspace_path: wsPath } : {}),
    });
  }
  for (const item of osmatCandidates) {
    const pid = typeof item.provider_session_id === 'string' ? item.provider_session_id : '';
    if (!pid) continue;
    const prev = byId.get(pid);
    const wsPath = resolvePreferredWorkspacePath(prev?.workspace_path, item.workspace_path, pathToWsId);
    byId.set(pid, {
      ...(prev ?? {}),
      ...item,
      ...(wsPath ? { workspace_path: wsPath } : {}),
    });
  }
  return Array.from(byId.values()).sort((a, b) => {
    const ta = typeof a.last_activity_at_ms === 'number' ? a.last_activity_at_ms : 0;
    const tb = typeof b.last_activity_at_ms === 'number' ? b.last_activity_at_ms : 0;
    return tb - ta;
  });
}

export function inferProviderFromBinding(binding: Record<string, unknown>): string {
  const explicit = typeof binding.provider === 'string' && binding.provider.trim()
    ? binding.provider.trim()
    : typeof binding.agent === 'string' && binding.agent.trim()
      ? binding.agent.trim()
      : '';
  if (explicit) return explicit;
  const pid = typeof binding.provider_session_id === 'string' ? binding.provider_session_id : '';
  if (pid.startsWith('claude_') || pid.startsWith('cl_')) return 'claude_code';
  if (pid.startsWith('ag_') || pid.startsWith('antigravity_')) return 'antigravity';
  if (pid.startsWith('osmat_')) return 'osmat';
  return 'codex';
}

function remoteSessionPriorityScore(entry: Record<string, unknown>): number {
  const b = asObj(entry.binding);
  const state = String(b?.execution_state ?? entry.execution_state ?? '').trim().toLowerCase();
  const ctrl = Boolean(b?.control_connected ?? entry.control_connected);
  const running = state === 'running' || state === 'awaiting_permission' || state === 'awaiting_input';
  return (ctrl ? 4 : 0) + (running ? 2 : 0) + (entry.online === true ? 1 : 0);
}

/**
 * Deduplicates Cloud + Local bound remote sessions by BOTH `(runner_id, hub_session_id)` AND
 * `(runner_id, provider_session_id)` so a re-bound native session never produces two duplicate sidebar rows.
 */
export function mergeDedupedRemoteSessions(
  baseSessions: ReadonlyArray<Record<string, unknown>>,
  liveRunnerId: string,
  liveHostGeneration: string,
  liveSessions: ReadonlyArray<Record<string, unknown>>,
  pathToWsId: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> {
  const sessionIdxByKey = new Map<string, number>();
  const sessionIdxByProviderKey = new Map<string, number>();
  const merged: Array<Record<string, unknown>> = [];

  const reindex = () => {
    sessionIdxByKey.clear();
    sessionIdxByProviderKey.clear();
    merged.forEach((entry, idx) => {
      const eb = asObj(entry.binding);
      const erid = String(entry.runner_id ?? entry.runnerId ?? '');
      const ehid = String(eb?.hub_session_id ?? entry.hub_session_id ?? entry.hubSessionId ?? '');
      const epid = String(eb?.provider_session_id ?? entry.provider_session_id ?? '').trim().toLowerCase();
      if (erid && ehid) sessionIdxByKey.set(`${erid}::${ehid}`, idx);
      if (erid && epid) sessionIdxByProviderKey.set(`${erid}::${epid}`, idx);
    });
  };

  for (const s of baseSessions) {
    const b = asObj(s.binding);
    const rid = String(s.runner_id ?? s.runnerId ?? '');
    const hid = String(b?.hub_session_id ?? s.hub_session_id ?? s.hubSessionId ?? '');
    const pid = String(b?.provider_session_id ?? s.provider_session_id ?? '').trim().toLowerCase();
    const hubKey = rid && hid ? `${rid}::${hid}` : '';
    const provKey = rid && pid ? `${rid}::${pid}` : '';

    const existingIdx =
      (hubKey ? sessionIdxByKey.get(hubKey) : undefined) ??
      (provKey ? sessionIdxByProviderKey.get(provKey) : undefined);

    if (existingIdx !== undefined) {
      if (remoteSessionPriorityScore(s) > remoteSessionPriorityScore(merged[existingIdx]!)) {
        merged[existingIdx] = s;
        if (hubKey) sessionIdxByKey.set(hubKey, existingIdx);
        if (provKey) sessionIdxByProviderKey.set(provKey, existingIdx);
      }
      continue;
    }
    const nextIdx = merged.length;
    merged.push(s);
    if (hubKey) sessionIdxByKey.set(hubKey, nextIdx);
    if (provKey) sessionIdxByProviderKey.set(provKey, nextIdx);
  }

  for (const binding of liveSessions) {
    const hid = typeof binding.hub_session_id === 'string' ? binding.hub_session_id : '';
    if (!hid) continue;
    const pid = typeof binding.provider_session_id === 'string' ? binding.provider_session_id.trim().toLowerCase() : '';
    const hubKey = `${liveRunnerId}::${hid}`;
    const provKey = pid ? `${liveRunnerId}::${pid}` : '';
    const provider = inferProviderFromBinding(binding);
    const existingIdx =
      sessionIdxByKey.get(hubKey) ??
      (provKey ? sessionIdxByProviderKey.get(provKey) : undefined);
    if (existingIdx !== undefined) {
      const prev = merged[existingIdx]!;
      const prevBinding = asObj(prev.binding) ?? {};
      const safeWsPath = resolvePreferredWorkspacePath(
        prevBinding.workspace_path ?? prev.workspace_path,
        binding.workspace_path,
        pathToWsId,
      );
      merged[existingIdx] = {
        ...prev,
        gateway_history: prev.gateway_history === true && (prevBinding.hub_session_id ?? prev.hub_session_id) === hid,
        hub_session_id: hid,
        provider: typeof prev.provider === 'string' && prev.provider ? prev.provider : provider,
        online: true,
        host_generation: liveHostGeneration,
        execution_state: binding.execution_state ?? prev.execution_state,
        control_connected: binding.control_connected ?? prev.control_connected,
        ...(safeWsPath ? { workspace_path: safeWsPath } : {}),
        binding: {
          ...prevBinding,
          ...binding,
          ...(prevBinding.title ? { title: prevBinding.title } : {}),
          ...(safeWsPath ? { workspace_path: safeWsPath } : {}),
        },
      };
      sessionIdxByKey.set(hubKey, existingIdx);
      if (provKey) sessionIdxByProviderKey.set(provKey, existingIdx);
    } else {
      const safeWsPath = resolvePreferredWorkspacePath(undefined, binding.workspace_path, pathToWsId) ?? '';
      merged.unshift({
        runner_id: liveRunnerId,
        hub_session_id: hid,
        provider,
        online: true,
        local_direct: true,
        host_generation: liveHostGeneration,
        workspace_path: safeWsPath,
        execution_state: binding.execution_state ?? 'idle',
        control_connected: Boolean(binding.control_connected),
        binding: {
          ...binding,
          ...(safeWsPath ? { workspace_path: safeWsPath } : {}),
        },
      });
      reindex();
    }
  }

  return merged;
}
