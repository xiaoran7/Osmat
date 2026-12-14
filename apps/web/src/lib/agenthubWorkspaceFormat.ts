/**
 * Osmat — AgentHub Workspace Normalization, Error Banner Formatting & Explicit Remote Agent Helpers.
 * - Transforms opaque runner workspace IDs (`ws-Example-App-...`) + `workspace_labels` into clean,
 *   deduplicated, human-readable folder names and paths while retaining wire IDs for command dispatch.
 * - Filters out synthetic temporary / empty `ws-*` workspaces lacking readable paths.
 * - Resolves concrete launchable Agents per runner (never `auto`) with persistent user memory.
 * - Formats Gateway error strings into concise summaries with safe expandable details.
 * Author: Tanner
 */
import { REASONING_EFFORTS } from '@osmat/protocol';
import type { RemoteRunnerInfo } from './agenthubRemoteFold';
import { getAgentBrandMeta, normalizeAgentProviderId } from './agenthubSessionTree';

export interface CleanRunnerWorkspace {
  /** Exact wire workspace ID or path expected by runner `fs_guard` / `connect` command. */
  wireWorkspaceId: string;
  /** Human-readable folder basename (e.g. `Example-App`). Never an opaque `ws-*` ID. */
  name: string;
  /** Human-readable normalized directory path (e.g. `D:/DemoSpace/Project/Example-App`). */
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
}

export interface RemoteAgentModelChoice {
  /** Exact wire model ID (empty string means use Runner/Agent default model). */
  id: string;
  displayName: string;
  isDefault?: boolean;
  source?: 'runner' | 'candidate' | 'osmat';
  reasoningEfforts?: ReadonlyArray<string>;
}

export function resolveRemoteEffortChoices(agentId: string, model?: RemoteAgentModelChoice) {
  const brand = normalizeAgentProviderId(agentId);
  const values = model?.reasoningEfforts
    ?? (brand === 'codex' ? ['low', 'medium', 'high', 'xhigh']
      : brand === 'claude' ? ['low', 'medium', 'high', 'max'] : []);
  const supported = REASONING_EFFORTS.filter((effort) => values.includes(effort) || (effort === 'xhigh' && values.includes('max')));
  return { supported, highest: values.includes('xhigh') ? 'xhigh' : 'max' };
}

export interface FormattedBannerError {
  summary: string;
  detail: string;
}

const LS_REMOTE_AGENT_KEY = 'osmat.v26.remote-launch-agent';
const OPAQUE_WS_ID_RE = /^ws-(?:[a-z0-9_.-]+-[0-9a-f]{8,}|\d{4}-\d{2}-\d{2}-[a-z0-9_-]+|[0-9a-f]{8,})$/i;
const SYNTHETIC_WS_ID_RE = /^ws-(?:\d{4}-\d{2}-\d{2}-new-chat|_?tmp|temp|agenthub-native|outputs-)/i;
const SYNTHETIC_TEMP_PATH_RE = /(?:^|\/)(?:appdata\/local\/temp|tmp|var\/folders|\.osmat-tmp)(?:\/|$)/i;

export const DEFAULT_REMOTE_AGENT_CHOICES: ReadonlyArray<RemoteAgentChoice> = [
  { id: 'claude_code', brandId: 'claude', label: 'Claude Code', shortLabel: 'Claude', available: true, launchable: true },
  { id: 'codex', brandId: 'codex', label: 'Codex', shortLabel: 'Codex', available: true, launchable: true },
  { id: 'antigravity', brandId: 'antigravity', label: 'Antigravity', shortLabel: 'Antigravity', available: true, launchable: true },
  { id: 'osmat', brandId: 'osmat', label: 'Osmat', shortLabel: 'Osmat', available: true, launchable: true },
];

const AGENT_SORT_ORDER: ReadonlyArray<string> = ['claude', 'codex', 'antigravity', 'osmat', 'gemini', 'opencode'];

export function isOpaqueWorkspaceId(raw: string | undefined): boolean {
  const s = (raw ?? '').trim();
  if (!s) return false;
  return OPAQUE_WS_ID_RE.test(s);
}

/**
 * Normalizes Windows/POSIX paths and fixes runner redacted drive syntax (`D: Demospace/...` -> `D:/Demospace/...`).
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
    // Prefer paths with mixed-case segments (e.g. `D:/DemoSpace`) over all-lowercase redacted labels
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

/**
 * Resolves the concrete launchable remote Agents for a runner. Never includes `auto`.
 * Pass `excludeOsmat: true` on desktop when targeting THIS local PC (where top tab "本机 Osmat"
 * already launches local Osmat directly without an ACP round-trip).
 */
export function resolveRunnerRemoteAgents(
  runner: RemoteRunnerInfo | null | undefined,
  opts?: { excludeOsmat?: boolean },
): RemoteAgentChoice[] {
  const excludeOsmat = opts?.excludeOsmat === true;
  const fallbackChoices = () =>
    excludeOsmat
      ? DEFAULT_REMOTE_AGENT_CHOICES.filter((c) => c.brandId !== 'osmat')
      : [...DEFAULT_REMOTE_AGENT_CHOICES];

  const reported = runner?.availableAgents;
  if (!reported || reported.length === 0) {
    return fallbackChoices();
  }

  const seenBrands = new Set<string>();
  const choices: RemoteAgentChoice[] = [];
  for (const agent of reported) {
    const id = (agent.id ?? '').trim();
    if (!id || id.toLowerCase() === 'auto') continue;
    if (!agent.available || !agent.launchable) continue;
    const brandId = normalizeAgentProviderId(id);
    if (excludeOsmat && brandId === 'osmat') continue;
    if (seenBrands.has(brandId)) continue;
    seenBrands.add(brandId);
    const meta = getAgentBrandMeta(id);
    const shortLabel = brandId === 'claude' ? 'Claude' : (agent.label?.trim() || meta.label);
    choices.push({
      id,
      brandId,
      label: agent.label?.trim() || meta.label,
      shortLabel,
      available: true,
      launchable: true,
    });
  }

  if (choices.length === 0) {
    return fallbackChoices();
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
  if (!raw || raw.toLowerCase() === 'auto') return 'Claude';
  const choices = resolveRunnerRemoteAgents(runner);
  const direct = choices.find((c) => c.id === raw || c.brandId === normalizeAgentProviderId(raw));
  if (direct) return direct.shortLabel;
  const brand = normalizeAgentProviderId(raw);
  if (brand === 'claude') return 'Claude';
  if (brand === 'osmat') return 'Osmat';
  return getAgentBrandMeta(raw).label;
}

export function readRememberedRemoteAgent(): string {
  if (typeof window === 'undefined') return '';
  try {
    const val = (window.localStorage.getItem(LS_REMOTE_AGENT_KEY) ?? '').trim();
    return val && val.toLowerCase() !== 'auto' ? val : '';
  } catch {
    return '';
  }
}

export function writeRememberedRemoteAgent(agentId: string): void {
  const clean = agentId.trim();
  if (!clean || clean.toLowerCase() === 'auto' || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LS_REMOTE_AGENT_KEY, clean);
  } catch {
    /* ignore quota errors */
  }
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
  const candidates = [preferred, readRememberedRemoteAgent()];
  for (const raw of candidates) {
    const clean = (raw ?? '').trim();
    if (!clean || clean.toLowerCase() === 'auto') continue;
    const exact = choices.find((c) => c.id === clean);
    if (exact) return exact.id;
    const byBrand = choices.find((c) => c.brandId === normalizeAgentProviderId(clean));
    if (byBrand) return byBrand.id;
  }
  return choices[0]?.id ?? 'claude_code';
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
  const isEn = opts?.isEn === true;
  const defaultLabel = isEn ? 'Default model' : '默认模型';
  const rawAgent = (agentType ?? '').trim();
  const brand = normalizeAgentProviderId(rawAgent);
  const seen = new Set<string>();
  const list: RemoteAgentModelChoice[] = [];

  const pushModel = (id?: string | null, displayName?: string | null, source: RemoteAgentModelChoice['source'] = 'runner', reasoningEfforts?: ReadonlyArray<string>) => {
    const clean = id?.trim();
    if (!clean || clean === '<synthetic>') return;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    list.push({
      id: clean,
      displayName: displayName?.trim() || clean.replace(/^models\//u, ''),
      source,
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
    });
  };

  const catalog = runner?.models;
  const candidateKeys: string[] = [];
  if (rawAgent) candidateKeys.push(rawAgent);
  if (brand === 'claude') {
    if (!candidateKeys.includes('claude_code')) candidateKeys.push('claude_code');
    if (!candidateKeys.includes('claude')) candidateKeys.push('claude');
  } else if (brand && !candidateKeys.includes(brand)) {
    candidateKeys.push(brand);
  }

  for (const key of candidateKeys) {
    const entries = catalog?.agents?.[key];
    if (entries && entries.length > 0) {
      for (const item of entries) pushModel(item.id, item.displayName, 'runner', item.reasoningEfforts);
    }
  }

  if (list.length === 0 && brand === 'codex') {
    for (const item of catalog?.data ?? []) {
      pushModel(item.id, item.displayName, 'runner', item.reasoningEfforts);
    }
  }

  if (brand === 'osmat' && opts?.fallbackOsmatModels && opts.fallbackOsmatModels.length > 0) {
    for (const item of opts.fallbackOsmatModels) {
      pushModel(item.id, item.displayName ?? item.id, 'osmat', item.supportedEfforts);
    }
  }

  if (runner?.candidates && runner.candidates.length > 0 && brand) {
    for (const cand of runner.candidates) {
      if (!cand.model) continue;
      if (normalizeAgentProviderId(cand.provider) === brand) {
        pushModel(cand.model, cand.model, 'candidate');
      }
    }
  }

  const currentClean = opts?.currentModelId?.trim() ?? '';
  if (currentClean) {
    pushModel(currentClean, currentClean, 'candidate');
  }

  return [{ id: '', displayName: defaultLabel, isDefault: true }, ...list];
}

export function formatRemoteModelTriggerLabel(
  selectedModelId: string,
  options: ReadonlyArray<RemoteAgentModelChoice>,
  fallbackModelId?: string,
  isEn = false,
): string {
  const clean = selectedModelId.trim();
  if (clean) {
    const found = options.find((opt) => opt.id === clean);
    return found?.displayName || clean.replace(/^models\//u, '');
  }
  const active = (fallbackModelId ?? '').trim();
  if (active) {
    const found = options.find((opt) => opt.id === active);
    return found?.displayName || active.replace(/^models\//u, '');
  }
  return isEn ? 'Default model' : '默认模型';
}

/**
 * Converts verbose Gateway / network error strings (including long URLs) into a concise
 * single-line summary plus an optional expandable detail so sidebar banners never clip.
 */
export function formatAgentHubBannerError(rawError: string, isEn = false): FormattedBannerError {
  const detail = rawError.trim().replace(/\s+/g, ' ');
  if (!detail) return { summary: '', detail: '' };
  const lower = detail.toLowerCase();

  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized') || lower.includes('auth')) {
    return {
      summary: isEn ? 'AgentHub sign-in expired' : 'AgentHub 登录已失效，请重新登录',
      detail,
    };
  }
  if (
    lower.includes('unreachable') ||
    lower.includes('fetch failed') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('network')
  ) {
    return {
      summary: isEn ? 'AgentHub Gateway unreachable · retrying…' : 'AgentHub 网关暂时不可达，正在后台重试',
      detail,
    };
  }
  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('abort')) {
    return {
      summary: isEn ? 'AgentHub Gateway timed out · retrying…' : 'AgentHub 网关连接超时，正在后台重试',
      detail,
    };
  }
  if (lower.includes('http 5') || lower.includes('http_5') || lower.includes('502') || lower.includes('503') || lower.includes('504')) {
    return {
      summary: isEn ? 'AgentHub Gateway temporarily unavailable' : 'AgentHub 网关暂时异常，正在后台重试',
      detail,
    };
  }
  const strippedUrl = detail.replace(/\s*\(https?:\/\/[^)]+\)\s*/gi, ' ').replace(/\s+/g, ' ').trim();
  const summary = strippedUrl.length > 48 ? `${strippedUrl.slice(0, 47)}…` : strippedUrl || detail.slice(0, 48);
  return { summary, detail };
}
