/**
 * Pure Merge, Workspace-ID Preservation & Candidate Helpers for `LocalOsmatRunnerDirectClient` (`local-runner-merge.ts`).
 * Guarantees that local `/api/discover` and `/api/snapshot` overlays never clobber Cloud Gateway's
 * opaque `ws-*` workspace IDs with raw OS paths (which Cloud `parseRemoteCommand` rejects with `400 invalid_field`).
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { readReasoningEfforts } from '@osmat/protocol';
import { resolveCrossIdSessionPrecedence } from './local-runner-protocol.js';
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

export function buildGatewayDegradationMeta(
  cloudStatus: number,
  cloudBody: Record<string, unknown>,
  localOnly = false,
  cloudRetryAfterMs?: number,
): Record<string, unknown> | null {
  const cloudOk = cloudStatus >= 200 && cloudStatus < 300;
  if (localOnly || cloudOk || cloudBody.error === 'AGENTHUB_NOT_CONFIGURED') {
    return null;
  }
  const gatewayMessage = typeof cloudBody.message === 'string' && cloudBody.message.trim()
    ? cloudBody.message.trim()
    : undefined;
  return {
    gateway_unavailable: true,
    gateway_status: cloudStatus,
    gateway_error: String(cloudBody.error ?? ''),
    ...(gatewayMessage ? { gateway_message: gatewayMessage } : {}),
    gateway_auth_error: cloudStatus === 401 || cloudStatus === 403,
    ...(typeof cloudRetryAfterMs === 'number' && Number.isFinite(cloudRetryAfterMs) && cloudRetryAfterMs >= 0
      ? { gateway_retry_after_ms: Math.round(cloudRetryAfterMs) }
      : {}),
  };
}

export function isRemoteWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && REMOTE_WORKSPACE_ID_RE.test(value.trim());
}

// Mirrors vendor/agenthub/crates/runner/src/privacy.rs (workspace_id_for_path).
function fingerprintPath(raw: string) {
  const path = raw.trim().replace(/[/\\]+$/, '').replace(/\\/g, '/').replace(/^\/\/\?\//, '');
  return process.platform === 'win32' || path[1] === ':' ? path.toLowerCase() : path;
}

export function runnerWorkspaceId(raw: string) {
  const path = fingerprintPath(raw);
  const home = process.env.USERPROFILE || process.env.HOME;
  const leaf = raw.trim().split(/[/\\]+/).filter(Boolean).at(-1) || 'unknown-project';
  const display = home && path === fingerprintPath(home) ? 'home' : leaf;
  const slug = Array.from(display).slice(0, 24).join('').replace(/[^a-zA-Z0-9_-]/gu, '_');
  const hash = createHash('sha256').update('agenthub_workspace_v1:' + path).digest('hex');
  return 'ws-' + slug + '-' + hash.slice(0, 16);
}

export function localWorkspaces(raw: unknown) {
  const ids = new Set<string>();
  const workspaceLabels: Record<string, string> = {};
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const value = item.trim();
    const id = isRemoteWorkspaceId(value) ? value : runnerWorkspaceId(value);
    ids.add(id);
    if (id !== value) workspaceLabels[id] = normalizePathSlashes(value);
  }
  return { workspaces: [...ids], workspaceLabels };
}

export function normalizePathSlashes(raw: string): string {
  let out = raw.trim().replace(/\\/g, '/').replace(/^\/\/\?\//, '');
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

export function mergeRunnerWorkspaces(
  cloudWorkspacesRaw: unknown,
  cloudLabelsRaw: Record<string, string> | null | undefined,
  localWorkspacesList: ReadonlyArray<string>,
  localLabels: Record<string, string>,
): { workspaces: string[]; workspaceLabels: Record<string, string> } {
  const workspaces: string[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const workspaceLabels: Record<string, string> = {};
  const cloudLabelById = new Map<string, string>();

  if (cloudLabelsRaw) {
    for (const [id, label] of Object.entries(cloudLabelsRaw)) {
      const cleanId = id.trim();
      if (!cleanId || typeof label !== 'string') continue;
      cloudLabelById.set(cleanId, label);
    }
  }
  for (const item of Array.isArray(cloudWorkspacesRaw) ? cloudWorkspacesRaw : []) {
    if (typeof item !== 'string') continue;
    const ws = item.trim();
    if (!ws || seenIds.has(ws)) continue;
    seenIds.add(ws);
    workspaces.push(ws);
    const cloudLabel = cloudLabelById.get(ws);
    if (cloudLabel) {
      workspaceLabels[ws] = cloudLabel;
      const key = canonicalWorkspacePathKey(cloudLabel);
      if (key) seenPaths.add(key);
    }
    if (!isRemoteWorkspaceId(ws)) {
      const key = canonicalWorkspacePathKey(ws);
      if (key) seenPaths.add(key);
    }
  }
  for (const item of localWorkspacesList) {
    const ws = item.trim();
    if (!ws) continue;
    const label = typeof localLabels[ws] === 'string' ? localLabels[ws] : '';
    if (seenIds.has(ws)) {
      if (!workspaceLabels[ws] && label) {
        workspaceLabels[ws] = label;
        const labelKey = canonicalWorkspacePathKey(label);
        if (labelKey) seenPaths.add(labelKey);
      }
      continue;
    }
    const pathKey = canonicalWorkspacePathKey(label || (isRemoteWorkspaceId(ws) ? '' : ws));
    if (pathKey && seenPaths.has(pathKey)) continue;
    seenIds.add(ws);
    workspaces.push(ws);
    if (pathKey) seenPaths.add(pathKey);
    if (label) workspaceLabels[ws] = label;
  }
  return { workspaces, workspaceLabels };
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

export function normalizeProviderSessionKey(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function readActivityAtMs(entry: Record<string, unknown> | null | undefined): number {
  if (!entry) return 0;
  const b = asObj(entry.binding);
  const nested = typeof b?.last_activity_at_ms === 'number' && Number.isFinite(b.last_activity_at_ms)
    ? b.last_activity_at_ms
    : 0;
  const top = typeof entry.last_activity_at_ms === 'number' && Number.isFinite(entry.last_activity_at_ms)
    ? entry.last_activity_at_ms
    : 0;
  return Math.max(nested, top);
}

function pickPreferredCandidateTitle(
  preferred: Record<string, unknown>,
  fallback: Record<string, unknown>,
): string | undefined {
  const prefTitle = typeof preferred.title === 'string' ? preferred.title : '';
  const fallTitle = typeof fallback.title === 'string' ? fallback.title : '';
  if (prefTitle.trim() && !prefTitle.trimStart().startsWith('[附件')) return prefTitle;
  if (fallTitle.trim() && !fallTitle.trimStart().startsWith('[附件')) return fallTitle;
  return prefTitle || fallTitle || undefined;
}

function mergeCandidateRecord(
  prev: Record<string, unknown> | undefined,
  item: Record<string, unknown>,
  pathToWsId: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const wsPath = resolvePreferredWorkspacePath(prev?.workspace_path, item.workspace_path, pathToWsId);
  if (!prev) {
    return wsPath ? { ...item, workspace_path: wsPath } : item;
  }
  const prevTs = readActivityAtMs(prev);
  const itemTs = readActivityAtMs(item);
  // Treat incoming as stale ONLY when both sides carry a valid timestamp and incoming is older.
  const incomingStale = prevTs > 0 && itemTs > 0 && itemTs < prevTs;
  const merged = incomingStale ? { ...item, ...prev } : { ...prev, ...item };
  const title = incomingStale
    ? pickPreferredCandidateTitle(prev, item)
    : pickPreferredCandidateTitle(item, prev);
  const maxTs = Math.max(prevTs, itemTs);
  const preferredSubs = incomingStale ? prev.subagents : item.subagents;
  const fallbackSubs = incomingStale ? item.subagents : prev.subagents;
  const subagents = Array.isArray(preferredSubs) && preferredSubs.length > 0
    ? preferredSubs
    : Array.isArray(fallbackSubs) && fallbackSubs.length > 0
      ? fallbackSubs
      : undefined;
  return {
    ...merged,
    ...(maxTs > 0 ? { last_activity_at_ms: maxTs } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(wsPath ? { workspace_path: wsPath } : {}),
    ...(subagents ? { subagents } : {}),
  };
}

export function mergeDiscoveryCandidates(
  cloudCandidates: Array<Record<string, unknown>>,
  localCandidates: Array<Record<string, unknown>>,
  osmatCandidates: Array<Record<string, unknown>>,
  pathToWsId: ReadonlyMap<string, string> = new Map(),
  localComplete = false,
): Array<Record<string, unknown>> {
  const survivingIds = localComplete
    ? new Set(
        [...localCandidates, ...osmatCandidates]
          .map((item) => normalizeProviderSessionKey(item.provider_session_id))
          .filter(Boolean),
      )
    : null;
  const effectiveCloud = survivingIds
    ? cloudCandidates.filter((item) => survivingIds.has(normalizeProviderSessionKey(item.provider_session_id)))
    : cloudCandidates;
  const byId = new Map<string, Record<string, unknown>>();
  for (const list of [effectiveCloud, localCandidates, osmatCandidates]) {
    for (const item of list) {
      const key = normalizeProviderSessionKey(item.provider_session_id);
      if (!key) continue;
      byId.set(key, mergeCandidateRecord(byId.get(key), item, pathToWsId));
    }
  }
  return Array.from(byId.values()).sort((a, b) => readActivityAtMs(b) - readActivityAtMs(a));
}

export function buildLocalDirectDiscovery(
  cloudDiscovery: Record<string, unknown> | null,
  live: { candidates: Array<Record<string, unknown>> | null; discoveryPartial: boolean; codexGoal?: boolean },
  mergedCandidates: Array<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const localComplete = live.candidates !== null && !live.discoveryPartial;
  return {
    ...(cloudDiscovery ?? {}),
    candidates: mergedCandidates,
    has_more: !localComplete,
    ...(localComplete ? { truncated: false } : {}),
    ...(typeof live.codexGoal === 'boolean' ? { codex_goal: live.codexGoal } : {}),
  };
}

const GENERIC_PROVIDER_HINTS = new Set(['agent', 'unknown', 'remote']);
const CODEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeProviderHint(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim();
  return clean && !GENERIC_PROVIDER_HINTS.has(clean.toLowerCase()) ? clean : '';
}

export function inferFallbackConversationAgent(provider: string, providerSessionId: string): string {
  const explicit = normalizeProviderHint(provider);
  if (explicit) return explicit.toLowerCase();
  const pid = providerSessionId.trim();
  if (pid.startsWith('claude_') || pid.startsWith('cl_')) return 'claude_code';
  if (pid.startsWith('ag_') || pid.startsWith('antigravity_')) return 'antigravity';
  if (pid.startsWith('osmat_')) return 'osmat';
  if (CODEX_UUID_RE.test(pid)) return 'codex';
  return 'antigravity';
}

export function projectLocalRunnerCapabilities(codexTurnSteer?: boolean): Record<string, unknown> {
  return {
    remote_fs: true,
    connect_initial_prompt: true,
    universal_preview: true,
    codex_session_control: true,
    session_release: true,
    attach_running: true,
    ...(typeof codexTurnSteer === 'boolean' ? { codex_turn_steer: codexTurnSteer } : {}),
  };
}

export function mergeLocalRunnerHelloCapabilities(
  prevHello: Record<string, unknown> | null,
  codexTurnSteer?: boolean,
): Record<string, unknown> {
  const caps = projectLocalRunnerCapabilities(codexTurnSteer);
  const prevCaps = asObj(prevHello?.capabilities);
  return {
    ...prevHello,
    ...caps,
    ...(prevCaps ? { capabilities: { ...prevCaps, ...caps } } : {}),
  };
}

export function inferProviderFromBinding(binding: Record<string, unknown>): string {
  const explicit = normalizeProviderHint(binding.provider) || normalizeProviderHint(binding.agent);
  if (explicit) return explicit;
  const pid = typeof binding.provider_session_id === 'string' ? binding.provider_session_id.trim() : '';
  if (pid.startsWith('claude_') || pid.startsWith('cl_')) return 'claude_code';
  if (pid.startsWith('ag_') || pid.startsWith('antigravity_')) return 'antigravity';
  if (pid.startsWith('osmat_')) return 'osmat';
  return 'codex';
}

function resolveMergedDesktopActive(
  prev: Record<string, unknown>,
  prevBinding: Record<string, unknown>,
  binding: Record<string, unknown>,
  controlConnected: unknown,
  incomingStale: boolean,
  incomingNewer = false,
): boolean | undefined {
  if (controlConnected === true) return false;
  if (!incomingStale && typeof binding.desktop_active === 'boolean') return binding.desktop_active;
  if (incomingNewer) return false;
  if (typeof prevBinding.desktop_active === 'boolean') return prevBinding.desktop_active;
  if (typeof prev.desktop_active === 'boolean') return prev.desktop_active;
  if (typeof binding.desktop_active === 'boolean') return binding.desktop_active;
  return undefined;
}

function remoteSessionPriorityScore(entry: Record<string, unknown>): number {
  const b = asObj(entry.binding);
  const state = String(b?.execution_state ?? entry.execution_state ?? '').trim().toLowerCase();
  const ctrl = Boolean(b?.control_connected ?? entry.control_connected);
  const running = state === 'running' || state === 'awaiting_permission' || state === 'awaiting_input';
  return (ctrl ? 4 : 0) + (running ? 2 : 0) + (entry.online === true ? 1 : 0);
}

const IDLE_OR_TERMINAL_EXECUTION_STATE_RE =
  /^(?:idle|completed|done|failed|error|interrupted|stopped|cancelled|canceled|exited|terminated)$/i;

function isIdleOrTerminalExecutionState(value: unknown): boolean {
  return typeof value === 'string' && IDLE_OR_TERMINAL_EXECUTION_STATE_RE.test(value.trim());
}

export function normalizeLocalSessionBinding(
  binding: Record<string, unknown>,
  hostGeneration: string,
  pathToWsId?: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const bindingHostGen = typeof binding.host_generation === 'string' ? binding.host_generation.trim() : '';
  const resolvedHostGen = bindingHostGen || hostGeneration.trim();
  const safeWsPath = pathToWsId
    ? (resolvePreferredWorkspacePath(undefined, binding.workspace_path, pathToWsId) ?? '')
    : '';
  const controlConnected = Boolean(binding.control_connected);
  const desktopActive = controlConnected
    ? false
    : typeof binding.desktop_active === 'boolean'
      ? binding.desktop_active
      : undefined;
  const activityAtMs = readActivityAtMs(binding);
  return {
    ...binding,
    ...(desktopActive !== undefined ? { desktop_active: desktopActive } : {}),
    ...(activityAtMs > 0 ? { last_activity_at_ms: activityAtMs } : {}),
    ...(resolvedHostGen ? { host_generation: resolvedHostGen } : {}),
    ...(safeWsPath ? { workspace_path: safeWsPath } : {}),
  };
}

export function buildLocalSessionEnvelope(
  runnerId: string,
  hostGeneration: string,
  binding: Record<string, unknown>,
  pathToWsId: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const normalizedBinding = normalizeLocalSessionBinding(binding, hostGeneration, pathToWsId);
  const trimmedRunnerId = runnerId.trim();
  const resolvedHostGen = typeof normalizedBinding.host_generation === 'string' ? normalizedBinding.host_generation : '';
  const hid = typeof normalizedBinding.hub_session_id === 'string' ? normalizedBinding.hub_session_id : '';
  const provider = inferProviderFromBinding(normalizedBinding);
  const safeWsPath = typeof normalizedBinding.workspace_path === 'string' ? normalizedBinding.workspace_path.trim() : '';
  const controlConnected = Boolean(normalizedBinding.control_connected);
  const desktopActive = typeof normalizedBinding.desktop_active === 'boolean' ? normalizedBinding.desktop_active : undefined;
  const activityAtMs = readActivityAtMs(normalizedBinding);
  return {
    runner_id: trimmedRunnerId,
    hub_session_id: hid,
    provider,
    online: true,
    local_direct: true,
    host_generation: resolvedHostGen,
    workspace_path: safeWsPath,
    execution_state: normalizedBinding.execution_state ?? 'idle',
    control_connected: controlConnected,
    ...(desktopActive !== undefined ? { desktop_active: desktopActive } : {}),
    ...(activityAtMs > 0 ? { last_activity_at_ms: activityAtMs } : {}),
    binding: normalizedBinding,
  };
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
  // Store local-only prepends separately with negative indices `-(idx + 1)` for O(N) dedup (same order as repeated unshift).
  const prepended: Array<Record<string, unknown>> = [];
  const getAt = (idx: number) => (idx < 0 ? prepended[-idx - 1]! : merged[idx]!);
  const setAt = (idx: number, val: Record<string, unknown>) => {
    if (idx < 0) prepended[-idx - 1] = val;
    else merged[idx] = val;
  };

  for (const s of baseSessions) {
    const b = asObj(s.binding);
    const rid = String(s.runner_id ?? s.runnerId ?? '');
    const hid = String(b?.hub_session_id ?? s.hub_session_id ?? s.hubSessionId ?? '');
    const pid = normalizeProviderSessionKey(b?.provider_session_id ?? s.provider_session_id);
    const hubKey = rid && hid ? `${rid}::${hid}` : '';
    const provKey = rid && pid ? `${rid}::${pid}` : '';

    const existingIdx =
      (hubKey ? sessionIdxByKey.get(hubKey) : undefined) ??
      (provKey ? sessionIdxByProviderKey.get(provKey) : undefined);

    if (existingIdx !== undefined) {
      const existing = merged[existingIdx]!;
      const nextScore = remoteSessionPriorityScore(s);
      const prevScore = remoteSessionPriorityScore(existing);
      if (
        nextScore > prevScore ||
        (nextScore === prevScore && readActivityAtMs(s) > readActivityAtMs(existing))
      ) {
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

  const trimmedRunnerId = liveRunnerId.trim();
  const liveHostGen = liveHostGeneration.trim();
  const matchedBaseIndices = new Set<number>();
  for (const binding of liveSessions) {
    const hid = typeof binding.hub_session_id === 'string' ? binding.hub_session_id : '';
    if (!hid) continue;
    const pid = normalizeProviderSessionKey(binding.provider_session_id);
    const hubKey = `${trimmedRunnerId}::${hid}`;
    const provKey = pid ? `${trimmedRunnerId}::${pid}` : '';
    const provider = inferProviderFromBinding(binding);
    const existingIdx =
      sessionIdxByKey.get(hubKey) ??
      (provKey ? sessionIdxByProviderKey.get(provKey) : undefined);
    if (existingIdx !== undefined) {
      if (existingIdx >= 0) matchedBaseIndices.add(existingIdx);
      const prev = getAt(existingIdx);
      const prevBinding = asObj(prev.binding) ?? {};
      const sameHubId = (prevBinding.hub_session_id ?? prev.hub_session_id) === hid;
      const safeWsPath = resolvePreferredWorkspacePath(
        prevBinding.workspace_path ?? prev.workspace_path,
        binding.workspace_path,
        pathToWsId,
      );
      const prevActivityMs = readActivityAtMs(prev);
      const incomingActivityMs = readActivityAtMs(binding);
      // Treat live local snapshot as stale ONLY when it carries an explicit older timestamp.
      const incomingStale = prevActivityMs > 0 && incomingActivityMs > 0 && incomingActivityMs < prevActivityMs;
      const incomingNewer = prevActivityMs > 0 && incomingActivityMs > prevActivityMs;
      const maxActivityMs = Math.max(prevActivityMs, incomingActivityMs);
      const rawPrevGen = prevBinding.host_generation ?? prev.host_generation;
      const prevHostGen = typeof rawPrevGen === 'string' ? rawPrevGen.trim() : '';
      const crossIdPrecedence = sameHubId
        ? null
        : resolveCrossIdSessionPrecedence({
            prevHostGen,
            liveHostGen,
            incomingStale,
            incomingNewer,
            prevPriorityScore: remoteSessionPriorityScore(prev),
            incomingPriorityScore: remoteSessionPriorityScore({ ...binding, online: true }),
          });
      if (crossIdPrecedence?.keepExisting) {
        const prevControlConnected = Boolean(prevBinding.control_connected ?? prev.control_connected);
        const clearPrevDesktopActive =
          prevControlConnected && (prev.desktop_active === true || prevBinding.desktop_active === true);
        setAt(existingIdx, {
          ...prev,
          provider: typeof prev.provider === 'string' && prev.provider ? prev.provider : provider,
          online: true,
          ...(clearPrevDesktopActive ? { desktop_active: false } : {}),
          ...(crossIdPrecedence.stampLiveHostGen ? { host_generation: liveHostGen } : {}),
          ...(maxActivityMs > 0 ? { last_activity_at_ms: maxActivityMs } : {}),
          ...(safeWsPath ? { workspace_path: safeWsPath } : {}),
          binding: {
            ...prevBinding,
            ...(clearPrevDesktopActive ? { desktop_active: false } : {}),
            ...(crossIdPrecedence.stampLiveHostGen ? { host_generation: liveHostGen } : {}),
            ...(maxActivityMs > 0 ? { last_activity_at_ms: maxActivityMs } : {}),
            ...(safeWsPath ? { workspace_path: safeWsPath } : {}),
          },
        });
        sessionIdxByKey.set(hubKey, existingIdx);
        if (provKey) sessionIdxByProviderKey.set(provKey, existingIdx);
        continue;
      }
      const effectiveIncomingStale = incomingStale && !crossIdPrecedence?.prevGenerationStale;
      const freshExecState = prevBinding.execution_state ?? prev.execution_state;
      const freshControl = prevBinding.control_connected ?? prev.control_connected;
      const freshTurnId = prevBinding.current_turn_id !== undefined ? prevBinding.current_turn_id : prev.current_turn_id;
      const resolvedControlConnected = effectiveIncomingStale
        ? (prev.control_connected ?? prevBinding.control_connected ?? binding.control_connected)
        : (binding.control_connected ?? prev.control_connected);
      const resolvedDesktopActive = resolveMergedDesktopActive(
        prev,
        prevBinding,
        binding,
        resolvedControlConnected,
        effectiveIncomingStale,
        incomingNewer,
      );
      const resolvedExecState = effectiveIncomingStale
        ? (prev.execution_state ?? prevBinding.execution_state ?? binding.execution_state)
        : (binding.execution_state ?? prev.execution_state);
      const clearStaleTurnId =
        !effectiveIncomingStale &&
        binding.current_turn_id === undefined &&
        (sameHubId
          ? isIdleOrTerminalExecutionState(resolvedExecState)
          : (prev.current_turn_id !== undefined || prevBinding.current_turn_id !== undefined));
      setAt(existingIdx, {
        ...prev,
        gateway_history: prev.gateway_history === true && sameHubId,
        hub_session_id: hid,
        provider: typeof prev.provider === 'string' && prev.provider ? prev.provider : provider,
        online: true,
        ...(liveHostGen ? { host_generation: liveHostGen } : {}),
        execution_state: resolvedExecState,
        control_connected: resolvedControlConnected,
        ...(resolvedDesktopActive !== undefined ? { desktop_active: resolvedDesktopActive } : {}),
        ...(effectiveIncomingStale && freshTurnId !== undefined
          ? { current_turn_id: freshTurnId }
          : !effectiveIncomingStale && binding.current_turn_id !== undefined
            ? { current_turn_id: binding.current_turn_id }
            : clearStaleTurnId
              ? { current_turn_id: null }
              : {}),
        ...(maxActivityMs > 0 ? { last_activity_at_ms: maxActivityMs } : {}),
        ...(safeWsPath ? { workspace_path: safeWsPath } : {}),
        binding: {
          ...prevBinding,
          ...binding,
          ...(liveHostGen ? { host_generation: liveHostGen } : {}),
          ...(effectiveIncomingStale && freshExecState !== undefined ? { execution_state: freshExecState } : {}),
          ...(effectiveIncomingStale && freshControl !== undefined ? { control_connected: freshControl } : {}),
          ...(resolvedDesktopActive !== undefined ? { desktop_active: resolvedDesktopActive } : {}),
          ...(effectiveIncomingStale && freshTurnId !== undefined
            ? { current_turn_id: freshTurnId }
            : clearStaleTurnId
              ? { current_turn_id: null }
              : {}),
          ...(maxActivityMs > 0 ? { last_activity_at_ms: maxActivityMs } : {}),
          ...(prevBinding.title ? { title: prevBinding.title } : {}),
          ...(safeWsPath ? { workspace_path: safeWsPath } : {}),
        },
      });
      sessionIdxByKey.set(hubKey, existingIdx);
      if (provKey) sessionIdxByProviderKey.set(provKey, existingIdx);
    } else {
      const negIdx = -(prepended.push(
        buildLocalSessionEnvelope(trimmedRunnerId, liveHostGeneration, binding, pathToWsId),
      ));
      sessionIdxByKey.set(hubKey, negIdx);
      if (provKey) sessionIdxByProviderKey.set(provKey, negIdx);
    }
  }

  if (trimmedRunnerId) {
    const reconciled = {
      execution_state: 'idle',
      control_connected: false,
      desktop_active: false,
      current_turn_id: null,
    };
    for (let i = 0; i < merged.length; i++) {
      if (matchedBaseIndices.has(i)) continue;
      const entry = merged[i]!;
      if (String(entry.runner_id ?? entry.runnerId ?? '') !== trimmedRunnerId) continue;
      const binding = asObj(entry.binding);
      merged[i] = {
        ...entry,
        ...reconciled,
        ...(binding ? { binding: { ...binding, ...reconciled } } : {}),
      };
    }
  }

  return prepended.length ? [...prepended.reverse(), ...merged] : merged;
}
