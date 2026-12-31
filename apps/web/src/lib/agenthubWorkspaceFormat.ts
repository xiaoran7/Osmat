/**
 * Osmat — AgentHub Workspace Normalization, Error Banner Formatting & Explicit Remote Agent Helpers.
 * - Transforms opaque runner workspace IDs (`ws-Agent-Nexus-...`) + `workspace_labels` into clean,
 *   deduplicated, human-readable folder names and paths while retaining wire IDs for command dispatch.
 * - Filters out synthetic temporary / empty `ws-*` workspaces lacking readable paths.
 * - Resolves concrete launchable Agents per runner (never `auto`) with persistent user memory.
 * - Formats Gateway error strings into concise summaries with safe expandable details.
 * Author: Tanner
 */
import { supportedReasoningEffort } from '@osmat/protocol';
import { MESSAGES } from '../i18n/messages';
import { getRemotePreferenceScope, hasExplicitRemotePreferenceAccount } from '../state/remoteSessionPreferences';
import { safeGetStorage, safeSetStorage } from '../utils/experienceContinuity';
import type { RemoteRunnerInfo } from './agenthubRemoteFold';
import { getAgentBrandMeta, normalizeAgentProviderId } from './agenthubSessionTree';
import { isPlatformGatewayBuild } from './platformGateway';

export interface CleanRunnerWorkspace {
  /** Exact wire workspace ID or path expected by runner `fs_guard` / `connect` command. */
  wireWorkspaceId: string;
  /** Human-readable folder basename (e.g. `Agent-Nexus`). Never an opaque `ws-*` ID. */
  name: string;
  /** Human-readable normalized directory path (e.g. `D:/Workspace/Project/Example-App`). */
  displayPath: string;
}

export interface RemoteAgentChoice {
  /** Exact wire `agent_type` ID sent to runner (e.g. `claude_code`, `codex`, `antigravity`, `osmat`). */
  id: string;
  /** Normalized brand ID for icon lookup (`claude`, `codex`, `antigravity`, `osmat`, ...). */
  brandId: string;
  label: string;
  shortLabel: string;
  available: boolean;
  launchable: boolean;
  reason?: string;
}

export interface RemoteAgentModelChoice {
  /** Exact wire model ID (empty string means use Runner/Agent default model). */
  id: string;
  displayName: string;
  isDefault?: boolean;
  source?: 'runner' | 'candidate' | 'osmat';
  reasoningEfforts?: ReadonlyArray<string>;
}

export function findRemoteModel(options: readonly RemoteAgentModelChoice[], modelId?: string) {
  const key = modelId?.trim().toLowerCase() ?? '';
  if (!key) return options.find(model => model.isDefault);
  return options.find(model => model.id.toLowerCase() === key);
}

export function resolveRemoteEffort(
  runner: RemoteRunnerInfo | null | undefined,
  agent: string | undefined,
  modelId: string | undefined,
  effort: string | undefined,
  fallbackOsmatModels?: ReadonlyArray<{ id: string; displayName?: string; supportedEfforts?: ReadonlyArray<string> }>,
) {
  if (!effort || !agent) return '';
  const model = findRemoteModel(resolveRemoteAgentModelOptions(runner, agent, { fallbackOsmatModels }), modelId);
  return supportedReasoningEffort(effort, model?.reasoningEfforts);
}

export interface FormattedBannerError {
  summary: string;
  detail: string;
}

const LS_REMOTE_AGENT_KEY = 'osmat.v26.remote-launch-agent';
const OPAQUE_WS_ID_RE = /^ws-(?:[a-z0-9_.-]+-[0-9a-f]{8,}|\d{4}-\d{2}-\d{2}-[a-z0-9_-]+|[0-9a-f]{8,})$/i;
const SYNTHETIC_WS_ID_RE = /^ws-(?:\d{4}-\d{2}-\d{2}-new-chat|(?:_?tmp|temp)(?=-|$)|agenthub-native|outputs-)/i;
const SYNTHETIC_TEMP_PATH_RE = /(?:^|\/)(?:appdata\/local\/temp|tmp|var\/folders|\.osmat-tmp)(?:\/|$)/i;

const AGENT_SORT_ORDER: ReadonlyArray<string> = ['claude', 'codex', 'antigravity', 'osmat', 'gemini', 'opencode'];

export function isOpaqueWorkspaceId(raw: string | undefined): boolean {
  const s = (raw ?? '').trim();
  if (!s) return false;
  return OPAQUE_WS_ID_RE.test(s);
}

/**
 * Normalizes Windows/POSIX paths and fixes runner redacted drive syntax (`D: Workspace/...` -> `D:/Workspace/...`).
 */
export function normalizeReadableWorkspacePath(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  let out = trimmed.replace(/\\/g, '/');
  out = out.replace(/^([A-Za-z]):\s+/, '$1:/');
  out = out.replace(/^([A-Za-z]):\/+/, '$1:/');
  out = out.replace(/\/{2,}/g, '/');
  if (out.length > 1 && !/^[A-Za-z]:\/$/.test(out)) {
    out = out.replace(/\/+$/, '');
  }
  return out;
}

export function extractWorkspaceBasename(rawPath: string | undefined): string {
  const clean = normalizeReadableWorkspacePath(rawPath);
  if (!clean || clean === '.') return '';
  if (clean === '~' || clean === '/' || /^[A-Za-z]:\/?$/.test(clean)) return clean;
  const parts = clean.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

export function isSyntheticTempWorkspace(wireId: string, readablePath: string): boolean {
  const trimmedId = wireId.trim();
  const normalizedPath = normalizeReadableWorkspacePath(readablePath);
  if (SYNTHETIC_WS_ID_RE.test(trimmedId)) return true;
  if (!normalizedPath || isOpaqueWorkspaceId(normalizedPath)) return true;
  if (SYNTHETIC_TEMP_PATH_RE.test(normalizedPath)) return true;
  return false;
}

function canonicalPathKey(normalizedPath: string): string {
  if (/^[A-Za-z]:\//.test(normalizedPath) || normalizedPath.startsWith('~/')) {
    return normalizedPath.toLowerCase();
  }
  return normalizedPath;
}

/**
 * Builds a clean, deduplicated, human-readable list of workspaces for a runner.
 * - Never exposes raw `ws-...` internal IDs as labels or subtitles.
 * - Filters synthetic temp / empty `ws-*` workspaces lacking readable paths.
 * - Recovers exact directory casing from `runner.candidates` when available.
 * - Deduplicates identical directory paths while preserving `currentWireId` if selected.
 */
export function buildCleanRunnerWorkspaces(
  runner: RemoteRunnerInfo | null | undefined,
  currentWireId?: string,
): CleanRunnerWorkspace[] {
  if (!runner) return [];

  // Build real-casing & recency map from discovery candidates
  const candidateCasing = new Map<string, string>();
  const pathRecency = new Map<string, number>();
  for (const cand of runner.candidates ?? []) {
    const rawCandPath = runner.workspaceLabels?.[cand.workspacePath] || cand.workspacePath;
    const norm = normalizeReadableWorkspacePath(rawCandPath);
    if (!norm || isOpaqueWorkspaceId(norm)) continue;
    const key = canonicalPathKey(norm);
    // Prefer paths with mixed-case segments (e.g. `D:/Workspace`) over all-lowercase redacted labels
    const prev = candidateCasing.get(key);
    if (!prev || (/[A-Z]/.test(norm.slice(2)) && !/[A-Z]/.test(prev.slice(2)))) {
      candidateCasing.set(key, norm);
    }
    if (typeof cand.lastActivityAtMs === 'number' && cand.lastActivityAtMs > (pathRecency.get(key) ?? 0)) {
      pathRecency.set(key, cand.lastActivityAtMs);
    }
  }

  const byCanonicalPath = new Map<string, { item: CleanRunnerWorkspace; index: number; score: number }>();

  (runner.workspaces ?? []).forEach((rawId, idx) => {
    const wireId = rawId.trim();
    if (!wireId) return;
    const mappedLabel = runner.workspaceLabels?.[wireId]?.trim() ?? '';
    const candidatePath = mappedLabel || (isOpaqueWorkspaceId(wireId) ? '' : wireId);
    const normalized = normalizeReadableWorkspacePath(candidatePath);

    if (isSyntheticTempWorkspace(wireId, normalized)) return;

    const key = canonicalPathKey(normalized);
    const displayPath = candidateCasing.get(key) ?? normalized;
    const name = extractWorkspaceBasename(displayPath);
    if (!name || isOpaqueWorkspaceId(name)) return;

    // Prefer keeping the currently selected wire ID or cleaner non-suffixed wire ID on duplicate paths
    let score = 0;
    if (currentWireId && wireId === currentWireId) score += 1000;
    if (!wireId.includes('_-')) score += 10;
    if (mappedLabel) score += 5;

    const existing = byCanonicalPath.get(key);
    if (!existing || score > existing.score) {
      byCanonicalPath.set(key, {
        item: {
          wireWorkspaceId: wireId,
          name,
          displayPath,
        },
        index: existing ? existing.index : idx,
        score,
      });
    }
  });

  return Array.from(byCanonicalPath.entries())
    .sort(([keyA, a], [keyB, b]) => {
      const recDiff = (pathRecency.get(keyB) ?? 0) - (pathRecency.get(keyA) ?? 0);
      if (recDiff !== 0) return recDiff;
      return a.index - b.index;
    })
    .map(([, entry]) => entry.item);
}

export function resolveRunnerRemoteAgents(
  runner: RemoteRunnerInfo | null | undefined,
  opts?: { excludeOsmat?: boolean; includeUnavailable?: boolean },
): RemoteAgentChoice[] {
  const excludeOsmat = opts?.excludeOsmat === true;
  const seenIds = new Set<string>();
  const choices: RemoteAgentChoice[] = [];
  for (const agent of runner?.availableAgents ?? []) {
    const id = (agent.id ?? '').trim();
    if (!id || id.toLowerCase() === 'auto' || seenIds.has(id)) continue;
    if (!opts?.includeUnavailable && (!agent.available || !agent.launchable)) continue;
    const brandId = normalizeAgentProviderId(id);
    if (excludeOsmat && brandId === 'osmat') continue;
    seenIds.add(id);
    const meta = getAgentBrandMeta(id);
    const shortLabel = brandId === 'claude' ? 'Claude' : (agent.label?.trim() || meta.label);
    choices.push({
      id,
      brandId,
      label: agent.label?.trim() || meta.label,
      shortLabel,
      available: agent.available,
      launchable: agent.available && agent.launchable,
      reason: agent.reason,
    });
  }

  choices.sort((a, b) => {
    const idxA = AGENT_SORT_ORDER.indexOf(a.brandId);
    const idxB = AGENT_SORT_ORDER.indexOf(b.brandId);
    const rankA = idxA >= 0 ? idxA : 99;
    const rankB = idxB >= 0 ? idxB : 99;
    if (rankA !== rankB) return rankA - rankB;
    return a.label.localeCompare(b.label);
  });

  return choices;
}

export function formatRemoteAgentDisplayName(agentId: string | undefined, runner?: RemoteRunnerInfo | null): string {
  const raw = (agentId ?? '').trim();
  if (!raw || raw.toLowerCase() === 'auto') return 'Agent';
  const choices = resolveRunnerRemoteAgents(runner);
  const direct = choices.find((c) => c.id === raw || c.brandId === normalizeAgentProviderId(raw));
  if (direct) return direct.shortLabel;
  const brand = normalizeAgentProviderId(raw);
  if (brand === 'claude') return 'Claude';
  if (brand === 'osmat') return 'Osmat';
  return getAgentBrandMeta(raw).label;
}

const scopedRemoteAgentKey = (runnerId: string) =>
  `${LS_REMOTE_AGENT_KEY}.${JSON.stringify([getRemotePreferenceScope(), runnerId])}`;

export function readRememberedRemoteAgent(runnerId: string): string {
  const scoped = safeGetStorage('local', scopedRemoteAgentKey(runnerId))?.trim();
  if (scoped && scoped.toLowerCase() !== 'auto') return scoped;
  if (hasExplicitRemotePreferenceAccount()) return '';
  const legacy = safeGetStorage('local', `${LS_REMOTE_AGENT_KEY}.${runnerId}`)?.trim();
  return legacy && legacy.toLowerCase() !== 'auto' ? legacy : '';
}

export function writeRememberedRemoteAgent(runnerId: string, agentId: string): void {
  const clean = agentId.trim();
  if (!clean || clean.toLowerCase() === 'auto') return;
  safeSetStorage('local', scopedRemoteAgentKey(runnerId), clean);
}

/**
 * Resolves a concrete, explicit Agent ID for a runner — never returns `auto`.
 */
export function resolveEffectiveRemoteAgent(
  preferred: string | undefined,
  runner: RemoteRunnerInfo | null | undefined,
  opts?: { excludeOsmat?: boolean },
): string {
  const choices = resolveRunnerRemoteAgents(runner, opts);
  const candidates = [preferred, runner && readRememberedRemoteAgent(runner.id)];
  for (const raw of candidates) {
    const clean = (raw ?? '').trim();
    if (!clean || clean.toLowerCase() === 'auto') continue;
    const exact = choices.find((c) => c.id === clean);
    if (exact) return exact.id;
    const byBrand = choices.find((c) => c.brandId === normalizeAgentProviderId(clean));
    if (byBrand) return byBrand.id;
  }
  return choices[0]?.id ?? '';
}

/**
 * Resolves selectable models for a concrete remote Agent on a runner.
 * Mirrors upstream AgentHub `buildLaunchModelOptions` / `buildSessionModelOptions`, plus
 * falls back to observed candidate models or Osmat's own discovered catalog (for `osmat` agent).
 */
export function resolveRemoteAgentModelOptions(
  runner: RemoteRunnerInfo | null | undefined,
  agentType: string | undefined,
  opts?: {
    isEn?: boolean;
    currentModelId?: string;
    fallbackOsmatModels?: ReadonlyArray<{ id: string; displayName?: string; supportedEfforts?: ReadonlyArray<string> }>;
  },
): RemoteAgentModelChoice[] {
  const defaultLabel = MESSAGES[opts?.isEn ? 'en' : 'zh'].defaultModel;
  const rawAgent = (agentType ?? '').trim();
  const brand = normalizeAgentProviderId(rawAgent);
  const models = new Map<string, RemoteAgentModelChoice>();
  const pushModel = (item: RemoteAgentModelChoice) => {
    const clean = item.id.trim();
    if (!clean || clean === '<synthetic>') return;
    const lower = clean.toLowerCase();
    if (models.has(lower)) return;
    models.set(lower, { ...item, id: clean, displayName: item.displayName?.trim() || clean.replace(/^models\//u, '') });
  };

  const catalog = runner?.models;
  const entries = catalog?.agents?.[rawAgent]
    ?? (rawAgent === 'claude' ? catalog?.agents?.claude_code : undefined)
    ?? (rawAgent === 'claude_code' ? catalog?.agents?.claude : undefined)
    ?? (rawAgent === 'codex' && !catalog?.agents ? catalog?.data : undefined);
  for (const item of entries ?? []) pushModel({ ...item, source: 'runner' });

  if (brand === 'osmat') {
    for (const item of opts?.fallbackOsmatModels ?? []) {
      pushModel({
        id: item.id,
        displayName: item.displayName ?? item.id,
        source: 'osmat',
        ...(item.supportedEfforts?.length ? { reasoningEfforts: [...item.supportedEfforts] } : {}),
      });
    }
  }

  for (const cand of runner?.candidates ?? []) {
    if (cand.model && normalizeAgentProviderId(cand.provider) === brand) {
      pushModel({ id: cand.model, displayName: cand.model, source: 'candidate' });
    }
  }

  const currentClean = opts?.currentModelId?.trim() ?? '';
  if (currentClean) pushModel({ id: currentClean, displayName: currentClean, source: 'candidate' });
  return [{ id: '', displayName: defaultLabel }, ...models.values()];
}

export function formatRemoteModelTriggerLabel(
  selectedModelId: string,
  options: ReadonlyArray<RemoteAgentModelChoice>,
  fallbackModelId?: string,
  isEn = false,
): string {
  const active = selectedModelId.trim() || fallbackModelId?.trim() || '';
  return findRemoteModel(options, active)?.displayName || active.replace(/^models\//u, '') || MESSAGES[isEn ? 'en' : 'zh'].defaultModel;
}

/**
 * Converts verbose Gateway / network error strings (including long URLs) into a concise
 * single-line summary plus an optional expandable detail so sidebar banners never clip.
 */
export function formatAgentHubBannerError(rawError: string, isEn = false): FormattedBannerError {
  const detail = rawError.trim().replace(/\s+/g, ' ');
  if (!detail) return { summary: '', detail: '' };
  const lower = detail.toLowerCase();
  const brand = isPlatformGatewayBuild() ? 'Osmat' : 'AgentHub';

  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized') || lower.includes('auth')) {
    return {
      summary: isEn ? `${brand} sign-in expired` : `${brand} 登录已失效，请重新登录`,
      detail,
    };
  }
  if (lower.includes('429') || lower.includes('rate_limit') || lower.includes('rate limit') || lower.includes('too many requests')) {
    return {
      summary: isEn ? `${brand} Gateway rate-limited · retrying…` : `${brand} 网关请求过于频繁，正在退避重试`,
      detail,
    };
  }
  if (
    /(?:^|\D)408(?:\D|$)/.test(lower) ||
    lower.includes('request_timeout') ||
    detail.includes('请求超时') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('abort')
  ) {
    return {
      summary: isEn ? `${brand} Gateway timed out · retrying…` : `${brand} 网关连接超时，正在后台重试`,
      detail,
    };
  }
  if (lower.includes('http 5') || lower.includes('http_5') || lower.includes('502') || lower.includes('503') || lower.includes('504')) {
    return {
      summary: isEn ? `${brand} Gateway temporarily unavailable` : `${brand} 网关暂时异常，正在后台重试`,
      detail,
    };
  }
  if (
    lower.includes('unreachable') ||
    lower.includes('fetch failed') ||
    lower.includes('failed to fetch') ||
    lower.includes('load failed') ||
    lower.includes('networkerror') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('network') ||
    detail.includes('网络连接失败') ||
    detail.includes('网关离线')
  ) {
    return {
      summary: isEn ? `${brand} Gateway unreachable · retrying…` : `${brand} 网关暂时不可达，正在后台重试`,
      detail,
    };
  }
  const strippedUrl = detail.replace(/\s*\(https?:\/\/[^)]+\)\s*/gi, ' ').replace(/\s+/g, ' ').trim();
  const summary = strippedUrl.length > 48 ? `${strippedUrl.slice(0, 47)}…` : strippedUrl || detail.slice(0, 48);
  return { summary, detail };
}
