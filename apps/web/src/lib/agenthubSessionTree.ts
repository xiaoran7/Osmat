/**
 * Osmat v2.6.3 — AgentHub Latest Session Tree, Title Sanitization & Live Status Helpers (`agenthubSessionTree.ts`).
 * Mirrors AgentHub Web v2.8.67 (`session-tree.ts` / `session-tree-helpers.ts`):
 * - Merges `/hello` discovery candidates (`title`, `model`, `totalTokens`, `lastActivityAtMs`, `desktopActive`, `subagents`)
 *   into bound sessions so real Chinese/English titles replace workspace-path placeholders immediately.
 * - Sanitizes prompt XML wrappers / markdown heading noise from session titles.
 * - Maps execution states cleanly to live dots + Text Shimmer (`正在工作` / `桌面端运行中`) + waiting badges,
 *   never displaying raw `"unknown"`.
 * Author: Tanner
 */
import { cleanAttachmentTitle, firstPromptTitle } from './codexTranscript';
import { publicAssetUrl } from './platformGateway';
import type {
  RemoteDiscoveryCandidate,
  RemoteRunnerInfo,
  RemoteSessionInfo,
  RemoteSubagentInfo,
} from './agenthubRemoteFold';
import {
  extractWorkspaceBasename,
  isOpaqueWorkspaceId,
  normalizeReadableWorkspacePath,
} from './agenthubWorkspaceFormat';
import { indexSessionCandidates, mergeSubagentLists } from './agenthubSubagentHelpers';
import {
  nestSubagentSidebarItems,
  sidebarItemMatchesQuery,
  type AgentHubSidebarSubItem,
} from './agenthubSubagentTree';
export type { AgentHubSidebarSubItem };

export interface AgentBrandMeta {
  id: string;
  label: string;
  iconSrc: string | null;
  mono: boolean;
}

export interface SessionLiveStatus {
  dotClass: 'running' | 'waiting' | 'reconnecting' | 'idle';
  badgeLabel: string;
  badgeKind: 'shimmer' | 'waiting' | 'reconnecting' | 'none';
}

export interface AgentHubSidebarItem {
  key: string;
  kind: 'bound' | 'candidate';
  runnerId: string;
  runnerLabel: string;
  runnerOnline: boolean;
  hubSessionId?: string;
  providerSessionId?: string;
  parentProviderSessionId?: string;
  title: string;
  agent: string;
  normalizedAgent: string;
  workspacePath: string;
  workspaceLeaf: string;
  model?: string;
  totalTokens?: number;
  lastActivityAtMs?: number;
  executionState: string;
  controlConnected: boolean;
  desktopActive: boolean;
  canOpen: boolean;
  pendingCount: number;
  status: SessionLiveStatus;
  ownActivity?: { status: SessionLiveStatus; pendingCount: number };
  subagents: RemoteSubagentInfo[];
  childItems?: AgentHubSidebarSubItem[];
  boundSession?: RemoteSessionInfo;
  candidate?: RemoteDiscoveryCandidate;
}

export interface AgentHubAgentOption {
  id: string;
  label: string;
  iconSrc: string | null;
  mono: boolean;
  count: number;
}

const UUID_OR_HEX_RE = /^[0-9a-f]{6,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACEHOLDER_TITLE_RE = /^.+\s[·•-]\s[0-9a-f]{5,8}$/i;
const LIVE_RUNNING_STATE_RE = /^(?:running|active|streaming|executing|thinking|working|busy|in_progress)$/i;
const LIVE_WAITING_STATE_RE = /^(?:awaiting_permission|waiting_approval|awaiting_input|waiting_input)$/i;

export function isLiveRunningExecutionState(raw: string | undefined): boolean {
  return LIVE_RUNNING_STATE_RE.test((raw ?? '').trim());
}

export function isLiveWaitingExecutionState(raw: string | undefined): boolean {
  return LIVE_WAITING_STATE_RE.test((raw ?? '').trim());
}

export function isAnyLiveExecutionState(raw: string | undefined): boolean {
  return isLiveRunningExecutionState(raw) || isLiveWaitingExecutionState(raw);
}

const TERMINAL_EXECUTION_STATE_RE = /^(?:completed|done|failed|error|interrupted|stopped|cancelled|canceled|exited|terminated)$/iu;

export function isTerminalExecutionState(state: string | undefined): boolean {
  return TERMINAL_EXECUTION_STATE_RE.test((state ?? '').trim());
}

export function sameProviderSessionId(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a?.trim().toLowerCase() ?? '') === (b?.trim().toLowerCase() ?? '');
}

export function preserveFinishedCodexTurn(previous: RemoteSessionInfo | undefined, incoming: RemoteSessionInfo) {
  if (!previous || previous.hostGeneration !== incoming.hostGeneration ||
      !sameProviderSessionId(previous.providerSessionId, incoming.providerSessionId)) return incoming;
  const failedTurnId = previous.failedTurnId;
  if (failedTurnId && (!incoming.currentTurnId || incoming.currentTurnId === failedTurnId)) {
    if (incoming.currentTurnId === failedTurnId) return { ...incoming, executionState: 'failed', currentTurnId: null, desktopActive: false, failedTurnId };
    if (!incoming.desktopActive) incoming = { ...incoming, failedTurnId };
  }
  if (!previous.controlConnected || !incoming.controlConnected ||
      (previous.currentTurnId ?? null) !== null || (incoming.currentTurnId ?? null) !== null ||
      !isTerminalExecutionState(previous.executionState) || !isLiveRunningExecutionState(incoming.executionState)) return incoming;
  return { ...incoming, executionState: previous.executionState, bindingStateAtMs: previous.bindingStateAtMs };
}

export function isRemoteSessionRunning(session: {
  online: boolean;
  executionState: string;
  desktopActive?: boolean;
  controlConnected?: boolean;
} | null | undefined): boolean {
  if (!session?.online) return false;
  const state = session.executionState.trim().toLowerCase();
  return isLiveRunningExecutionState(state) ||
    (state === 'unknown' && !!session.desktopActive && !session.controlConnected);
}

export function isCodexNativeThreadId(providerSessionId: string | undefined, provider?: string): boolean {
  const pid = (providerSessionId ?? '').trim();
  if (!pid) return false;
  if (/^(?:claude|antigravity|acp|osmat|gemini|opencode|cursor|deepseek|qwen)[_:]/i.test(pid)) {
    return false;
  }
  if (provider && normalizeAgentProviderId(provider) !== 'codex') return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pid);
}

export const REMOTE_WORKSPACE_ID_RE = /^ws-[A-Za-z0-9_-]{1,24}-[0-9a-f]{16}$/u;

export function isValidRemoteWorkspaceId(raw: string | undefined): boolean {
  return Boolean(raw && REMOTE_WORKSPACE_ID_RE.test(raw.trim()));
}

/**
 * Resolves a wire-safe `workspace_path` for `connect` commands:
 * 1) Preserves valid opaque `ws-*` IDs directly (required by Cloud Gateway `parseRemoteCommand`).
 * 2) Reverse-maps readable paths (e.g. `D:/Workspace`) back to their `ws-*` ID via `runner.workspaceLabels`.
 * 3) Falls back to the first advertised `ws-*` workspace ID instead of sending invalid `"."`.
 */
export function resolveWireWorkspaceId(
  rawPath: string | undefined,
  runner?: Pick<RemoteRunnerInfo, 'workspaces' | 'workspaceLabels'> | null,
): string {
  const clean = (rawPath ?? '').trim();
  if (isValidRemoteWorkspaceId(clean)) return clean;
  if (runner && clean && clean !== '.') {
    const targetNorm = normalizeReadableWorkspacePath(clean).toLowerCase();
    if (targetNorm) {
      for (const [wsId, label] of Object.entries(runner.workspaceLabels ?? {})) {
        if (!isValidRemoteWorkspaceId(wsId)) continue;
        if (normalizeReadableWorkspacePath(label).toLowerCase() === targetNorm) {
          return wsId.trim();
        }
      }
    }
  }
  if (!clean || clean === '.') {
    const firstValid = (runner?.workspaces ?? []).find((w) => isValidRemoteWorkspaceId(w));
    if (firstValid) return firstValid.trim();
  }
  return clean || '.';
}

export interface CandidateConnectPlan {
  kind: 'existing' | 'connect';
  hubSessionId: string;
  mode?: 'preview' | 'resume';
  command?: Record<string, unknown>;
}

export function hostGenerationRank(
  runnerGen: string | undefined,
  sessionGen: string | undefined,
): number {
  const r = (runnerGen ?? '').trim();
  const s = (sessionGen ?? '').trim();
  if (!r || !s) return 1;
  return s === r ? 2 : 0;
}

function scoreExistingCandidateSibling(runner: RemoteRunnerInfo, session: RemoteSessionInfo): [number, number, number, number, number] {
  const genRank = hostGenerationRank(runner.hostGeneration, session.hostGeneration);
  const staleGen = genRank === 0;
  const activeControlRank = !staleGen && session.controlConnected ? 1 : 0;
  const onlineRank = !staleGen && session.online ? 1 : 0;
  const state = session.executionState.trim().toLowerCase();
  const stateRank = staleGen || !state || state === 'unknown' || state === 'releasing_control'
    ? 0
    : isAnyLiveExecutionState(state)
      ? 2
      : 1;
  const activityAt = Math.max(session.lastActivityAtMs ?? 0, session.bindingStateAtMs ?? 0);
  return [genRank, activeControlRank, onlineRank, stateRank, activityAt];
}

function selectBestExistingCandidateSession(
  runner: RemoteRunnerInfo,
  sessions: ReadonlyArray<RemoteSessionInfo>,
  pidLower: string,
): RemoteSessionInfo | undefined {
  if (!pidLower) return undefined;
  let best: RemoteSessionInfo | undefined;
  let bestScore: [number, number, number, number, number] | undefined;
  for (const session of sessions) {
    if (session.runnerId !== runner.id || session.providerSessionId?.trim().toLowerCase() !== pidLower) continue;
    const score = scoreExistingCandidateSibling(runner, session);
    if (!bestScore) {
      best = session;
      bestScore = score;
      continue;
    }
    for (let i = 0; i < score.length; i++) {
      if (score[i]! !== bestScore[i]!) {
        if (score[i]! > bestScore[i]!) {
          best = session;
          bestScore = score;
        }
        break;
      }
    }
  }
  return best;
}

/**
 * Aligns candidate click routing with AgentHub Web (`useRemoteLaunch.ts`):
 * - Reuses the highest-ranked already-bound session for `(runner.id, cand.providerSessionId)` (avoids `native_session_already_bound`).
 * - Prefers `preview` when `runner.universalPreview`, `codex_session_control` on Codex threads, or `cand.resumable === false`.
 * - Omits `agent_type` on preview/resume and preserves Codex UUID as `hub_session_id`.
 */
export function resolveCandidateConnectPlan(params: {
  runner: RemoteRunnerInfo;
  candidate: RemoteDiscoveryCandidate;
  sessions: ReadonlyArray<RemoteSessionInfo>;
  makeFallbackHubId: () => string;
}): CandidateConnectPlan {
  const { runner, candidate, sessions, makeFallbackHubId } = params;
  const pidLower = candidate.providerSessionId.trim().toLowerCase();
  const existing = selectBestExistingCandidateSession(runner, sessions, pidLower);
  if (existing) {
    return { kind: 'existing', hubSessionId: existing.hubSessionId };
  }
  const codexId = isCodexNativeThreadId(candidate.providerSessionId, candidate.provider);
  const preferPreview = Boolean(
    runner.universalPreview === true ||
      (runner.codexSessionControl === true && codexId) ||
      candidate.parentProviderSessionId ||
      candidate.resumable === false ||
      candidate.desktopActive ||
      isAnyLiveExecutionState(candidate.executionState),
  );
  const mode: 'preview' | 'resume' = preferPreview ? 'preview' : 'resume';
  const hubSessionId = codexId ? candidate.providerSessionId.trim() : makeFallbackHubId();
  const wireWs = resolveWireWorkspaceId(candidate.workspacePath, runner);
  return {
    kind: 'connect',
    hubSessionId,
    mode,
    command: {
      action: 'connect',
      mode,
      workspace_path: wireWs,
      provider_session_id: candidate.providerSessionId,
      sandbox: 'read-only',
      approval_policy: 'untrusted',
    },
  };
}

/**
 * Builds a runner-compatible "Take Control" connect command:
 * - Codex uses `mode: "take_control"`; non-Codex providers (Claude/Antigravity/etc.) use `mode: "resume"`.
 * - Always includes `provider_session_id` when known to prevent `native_id_required`.
 */
export function buildTakeControlCommand(
  session: Pick<RemoteSessionInfo, 'agent' | 'workspacePath' | 'providerSessionId'>,
  runner?: Pick<RemoteRunnerInfo, 'workspaces' | 'workspaceLabels'> | null,
): Record<string, unknown> {
  const isCodex =
    normalizeAgentProviderId(session.agent) === 'codex' ||
    isCodexNativeThreadId(session.providerSessionId, session.agent);
  const wireWs = resolveWireWorkspaceId(session.workspacePath, runner);
  return {
    action: 'connect',
    mode: isCodex ? 'take_control' : 'resume',
    workspace_path: wireWs,
    ...(session.providerSessionId ? { provider_session_id: session.providerSessionId } : {}),
  };
}

export function normalizeAgentProviderId(raw: string | undefined): string {
  const s = (raw ?? '').trim().toLowerCase();
  if (!s || s === 'agent' || s === 'unknown') return 'codex';
  if (s.includes('claude')) return 'claude';
  if (s.includes('codex')) return 'codex';
  if (s.includes('antigravity') || s === 'agy') return 'antigravity';
  if (s.includes('gemini')) return 'gemini';
  if (s.includes('opencode')) return 'opencode';
  if (s.includes('deepseek')) return 'deepseek';
  if (s.includes('qwen')) return 'qwen';
  if (s.includes('kimi')) return 'kimi';
  if (s.includes('grok')) return 'grok';
  if (s.includes('cursor')) return 'cursor';
  return s;
}

export function getAgentBrandMeta(rawAgent: string | undefined): AgentBrandMeta {
  const id = normalizeAgentProviderId(rawAgent);
  switch (id) {
    case 'claude':
      return { id: 'claude', label: 'Claude Code', iconSrc: publicAssetUrl('icons/models/claude-color.svg'), mono: false };
    case 'codex':
      return { id: 'codex', label: 'Codex', iconSrc: publicAssetUrl('icons/models/codex-color.svg'), mono: false };
    case 'antigravity':
      return { id: 'antigravity', label: 'Antigravity', iconSrc: publicAssetUrl('icons/models/antigravity-color.svg'), mono: false };
    case 'gemini':
      return { id: 'gemini', label: 'Gemini CLI', iconSrc: publicAssetUrl('icons/models/gemini-color.svg'), mono: false };
    case 'deepseek':
      return { id: 'deepseek', label: 'DeepSeek', iconSrc: publicAssetUrl('icons/models/deepseek-color.svg'), mono: false };
    case 'qwen':
      return { id: 'qwen', label: 'Qwen Code', iconSrc: publicAssetUrl('icons/models/qwen-color.svg'), mono: false };
    case 'kimi':
      return { id: 'kimi', label: 'Kimi', iconSrc: publicAssetUrl('icons/models/kimi.svg'), mono: true };
    case 'grok':
      return { id: 'grok', label: 'Grok', iconSrc: publicAssetUrl('icons/models/grok.svg'), mono: true };
    case 'osmat':
      return { id: 'osmat', label: 'Osmat', iconSrc: publicAssetUrl('icons/osma-icon-128.png'), mono: false };
    case 'opencode':
      return { id: 'opencode', label: 'OpenCode', iconSrc: null, mono: true };
    default:
      return { id, label: rawAgent?.trim() || 'Agent', iconSrc: null, mono: true };
  }
}

export function workspaceLeafLabel(rawPath: string | undefined, labels?: Record<string, string>): string {
  const path = (rawPath ?? '').trim();
  if (!path || path === '.') return '默认目录';
  const mapped = labels && labels[path] ? labels[path]! : path;
  const normalized = normalizeReadableWorkspacePath(mapped);
  if (!normalized || isOpaqueWorkspaceId(normalized)) return '默认目录';
  const base = extractWorkspaceBasename(normalized);
  return base && !isOpaqueWorkspaceId(base) ? base : '默认目录';
}

export function isPlaceholderSessionTitle(raw: string | undefined): boolean {
  const clean = (raw ?? '').trim();
  if (!clean) return true;
  if (UUID_OR_HEX_RE.test(clean)) return true;
  if (PLACEHOLDER_TITLE_RE.test(clean)) return true;
  if (/^ws-[a-z0-9-]+/i.test(clean)) return true;
  if (/^[A-Za-z]:[/\\\s]/.test(clean) && clean.length < 48) return true;
  return false;
}

/**
 * Strips system/prompt XML tags and boilerplate instructions to recover a readable Chinese/English title.
 */
export function sanitizeSessionTitle(raw: string | undefined, fallback: string): string {
  let text = cleanAttachmentTitle((raw ?? '').trim());
  if (!text) return fallback;
  // Extract inner text if wrapped in <user_request>...</user_request>
  const userReqMatch = /<user_request>([\s\S]*?)<\/user_request>/i.exec(text);
  if (userReqMatch?.[1]?.trim()) {
    text = userReqMatch[1].trim();
  }
  // Remove leading XML blocks such as <environment_context>...</environment_context> or <local-command-caveat>...
  text = text
    .replace(/<(?:environment_context|system_instruction|local-command-caveat|command-name|command-message|context_summary)[^>]*>[\s\S]*?<\/(?:environment_context|system_instruction|local-command-caveat|command-name|command-message|context_summary)>/gi, ' ')
    .replace(/<\/?[a-z_][a-z0-9_-]*[^>]*>/gi, ' ')
    .replace(/^\s*#+\s*/gm, '')
    .replace(/^\s*AGENTS\.md instructions[^\n]*\n?/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || UUID_OR_HEX_RE.test(text)) return fallback;
  return text.length > 84 ? `${text.slice(0, 83)}…` : text;
}

export function formatShortModelLabel(model: string | undefined): string {
  const clean = (model ?? '').trim();
  if (!clean) return '';
  const tail = clean.includes('/') ? clean.slice(clean.lastIndexOf('/') + 1) : clean;
  return tail
    .replace(/^claude-/, '')
    .replace(/^models-/, '')
    .replace(/-202\d{5}$/, '')
    .slice(0, 22);
}

export function deriveAgentHubSessionStatus(params: {
  executionState?: string;
  controlConnected?: boolean;
  desktopActive?: boolean;
  online?: boolean;
  pendingCount?: number;
  isEn?: boolean;
}): SessionLiveStatus {
  const { executionState = '', controlConnected = false, desktopActive = false, online = true, pendingCount = 0, isEn = false } = params;
  const st = executionState.trim().toLowerCase();

  if (pendingCount > 0 || (online && (st === 'awaiting_permission' || st === 'waiting_approval'))) {
    return { dotClass: 'waiting', badgeLabel: isEn ? 'Approval' : '待审批', badgeKind: 'waiting' };
  }
  if (online && (st === 'awaiting_input' || st === 'waiting_input')) {
    return { dotClass: 'waiting', badgeLabel: isEn ? 'Input' : '待输入', badgeKind: 'waiting' };
  }
  if (isRemoteSessionRunning({ online, executionState: st, desktopActive, controlConnected })) {
    if (desktopActive && !controlConnected) {
      return { dotClass: 'running', badgeLabel: isEn ? 'Running on PC' : '桌面端运行中', badgeKind: 'shimmer' };
    }
    return { dotClass: 'running', badgeLabel: isEn ? 'Working' : '正在工作', badgeKind: 'shimmer' };
  }
  if (st === 'releasing_control') {
    return { dotClass: 'reconnecting', badgeLabel: isEn ? 'Releasing' : '正在归还', badgeKind: 'reconnecting' };
  }
  if (online && (st === 'reconnecting' || st === 'connecting')) {
    return { dotClass: 'reconnecting', badgeLabel: isEn ? 'Syncing' : '连接中', badgeKind: 'reconnecting' };
  }
  return { dotClass: 'idle', badgeLabel: '', badgeKind: 'none' };
}

/**
 * Hydrates bound `RemoteSessionInfo` entries with discovery metadata (`title`, `model`, `totalTokens`,
 * `lastActivityAtMs`, `provider`, `desktopActive`, `subagents`) from each runner's `/hello` payload.
 */
export function enrichSessionsWithRunners(
  sessions: ReadonlyArray<RemoteSessionInfo>,
  runners: ReadonlyArray<RemoteRunnerInfo>,
  promptTitle?: (session: RemoteSessionInfo) => string | undefined,
): RemoteSessionInfo[] {
  if (sessions.length === 0) return [];
  const runnerById = new Map(runners.map(runner => [runner.id, runner]));
  const candByKey = indexSessionCandidates(runners, sessions);

  const controlledKeys = new Set<string>();
  for (const s of sessions) {
    const pid = s.providerSessionId?.trim().toLowerCase();
    if (!pid || !s.controlConnected) continue;
    const r = runnerById.get(s.runnerId);
    if (r?.hostGeneration && s.hostGeneration && r.hostGeneration !== s.hostGeneration) continue;
    controlledKeys.add(`${s.runnerId}/${pid}`);
  }

  return sessions.map((sess) => {
    const runner = runnerById.get(sess.runnerId);
    const pid = sess.providerSessionId;
    const cand = pid
      ? candByKey.get(`${sess.runnerId}/${pid.toLowerCase()}`)
      : undefined;
    const fallbackWs = workspaceLeafLabel(sess.workspacePath, runner?.workspaceLabels);
    const fallbackTitle = `${fallbackWs} · ${sess.hubSessionId.slice(-6)}`;

    const existing = sanitizeSessionTitle(sess.title, '');
    const named = sess.hasExplicitTitle && existing && !isPlaceholderSessionTitle(existing);
    const candidate = cand && sanitizeSessionTitle(firstPromptTitle(cand.title), '');
    const resolvedTitle = named ? existing : ((!isPlaceholderSessionTitle(candidate) && candidate) || promptTitle?.(sess) ||
      (isPlaceholderSessionTitle(existing) ? '' : firstPromptTitle(existing)) || fallbackTitle);

    const staleBinding = runner?.hostGeneration && sess.hostGeneration && runner.hostGeneration !== sess.hostGeneration;
    const controlConnected = !staleBinding && sess.controlConnected;
    const currentTurnId = staleBinding ? null : (sess.currentTurnId ?? null);
    const rawState = staleBinding ? 'unknown' : sess.executionState.trim().toLowerCase();
    const candState = (cand?.executionState || '').trim().toLowerCase();
    const candidateAt = cand?.lastActivityAtMs;
    const codexTurnKnown = cand?.provider === 'codex' && typeof cand.desktopActive === 'boolean';
    const sessionActivityAt = staleBinding ? undefined : sess.lastActivityAtMs;
    const hasBindingFence = !staleBinding && sess.bindingStateAtMs !== undefined;
    const hasControlledSibling = Boolean(pid && !controlConnected && controlledKeys.has(`${sess.runnerId}/${pid.trim().toLowerCase()}`));
    const candCanDriveStatus = !controlConnected && !hasControlledSibling && !currentTurnId && rawState !== 'releasing_control';
    const candIsNewer = sessionActivityAt === undefined
      ? hasBindingFence
        ? candidateAt !== undefined && candidateAt > (sess.bindingStateAtMs ?? 0)
        : !isTerminalExecutionState(rawState) && !(codexTurnKnown && isAnyLiveExecutionState(rawState))
      : candidateAt !== undefined && (candidateAt > sessionActivityAt ||
        (codexTurnKnown && !hasBindingFence && candidateAt === sessionActivityAt && !isTerminalExecutionState(rawState)));
    const candIsTerminal = isTerminalExecutionState(candState);
    const candExplicitlySettled = candIsTerminal || cand?.desktopActive === false
      || (candState === 'idle' && cand?.desktopActive !== true && cand?.provider === 'antigravity');
    const candIsLive = !candExplicitlySettled && (isAnyLiveExecutionState(candState) || Boolean(cand?.desktopActive));
    const livePreview = candCanDriveStatus && candIsNewer && candIsLive;
    const runnerOffline = runner ? !runner.online || (sess.gatewayHistory && !sess.online) : !sess.online;

    let resolvedState = staleBinding ? 'idle' : rawState || 'unknown';
    const finishedControlledTurn = controlConnected && !currentTurnId && rawState === 'running' &&
      codexTurnKnown && candState === 'idle' && cand?.desktopActive === false &&
      (candidateAt ?? 0) >= (sess.lastActivityAtMs ?? 0);
    // Codex reports unknown after closing a thread. Its catalog timestamp may predate the release.
    const idlePreview = rawState === 'unknown' && !controlConnected && !currentTurnId && !sess.desktopActive &&
      cand?.provider === 'codex' && cand.desktopActive === false &&
      (candState === '' || candState === 'idle' || candIsTerminal);
    if (finishedControlledTurn || idlePreview) {
      resolvedState = 'idle';
    } else if (candCanDriveStatus && candExplicitlySettled
        && (candIsNewer || (!codexTurnKnown && isAnyLiveExecutionState(rawState) && (candidateAt ?? 0) >= (sess.lastActivityAtMs ?? 0)))) {
      resolvedState = candIsTerminal ? candState : 'idle';
    } else if (livePreview) {
      resolvedState = isAnyLiveExecutionState(candState) ? candState : 'running';
    }
    const resolvedDesktopActive = !runnerOffline && !controlConnected &&
      (isAnyLiveExecutionState(resolvedState) || (!staleBinding && !candExplicitlySettled && rawState === 'unknown' && sess.desktopActive === true));

    const resolvedAgent =
      (!sess.agent || sess.agent === 'agent' || sess.agent === 'unknown') && cand?.provider
        ? cand.provider
        : sess.agent;

    const codexPreview = resolvedDesktopActive && !currentTurnId && resolvedAgent === 'codex';
    const resolvedLastActivityAtMs =
      typeof sess.lastActivityAtMs === 'number' && typeof cand?.lastActivityAtMs === 'number'
        ? Math.max(sess.lastActivityAtMs, cand.lastActivityAtMs)
        : (sess.lastActivityAtMs ?? cand?.lastActivityAtMs);

    return {
      ...sess,
      title: resolvedTitle,
      agent: resolvedAgent,
      online: !runnerOffline,
      controlConnected,
      currentTurnId,
      executionState: resolvedState,
      model: sess.model ?? cand?.model,
      totalTokens: sess.totalTokens ?? cand?.totalTokens,
      lastActivityAtMs: codexPreview && cand?.desktopActive && candidateAt ? candidateAt : resolvedLastActivityAtMs,
      desktopActive: resolvedDesktopActive,
      desktopSessionId: livePreview || codexPreview ? pid : undefined,
      parentProviderSessionId: sess.parentProviderSessionId ?? cand?.parentProviderSessionId,
      subagents: mergeSubagentLists(sess.runnerId, resolvedAgent, sess.subagents, cand?.subagents),
      hasExplicitTitle: Boolean(named),
    };
  });
}

function statusPriority(item: AgentHubSidebarItem): number {
  if (item.status.dotClass === 'waiting') return 4;
  if (item.status.dotClass === 'running') return 3;
  if (item.controlConnected) return 2;
  if (item.status.dotClass === 'reconnecting') return 1;
  return 0;
}

export function buildAgentHubSidebarModel(params: {
  runners: ReadonlyArray<RemoteRunnerInfo>;
  sessions: ReadonlyArray<RemoteSessionInfo>;
  selectedRunnerId: string;
  selectedAgentId: string;
  searchQuery: string;
  pendingCountForSession: (runnerId: string, hubSessionId: string) => number;
  isEn?: boolean;
}): {
  effectiveRunnerId: string;
  activeRunner: RemoteRunnerInfo | null;
  agentOptions: AgentHubAgentOption[];
  items: AgentHubSidebarItem[];
  activeCount: number;
  totalUnfilteredCount: number;
} {
  const {
    runners,
    sessions,
    selectedRunnerId,
    selectedAgentId,
    searchQuery,
    pendingCountForSession,
    isEn = false,
  } = params;
  const onlineRunners = runners.filter((r) => r.online);
  const runnerById = new Map(runners.map((r) => [r.id, r]));

  const effectiveRunnerId =
    selectedRunnerId === 'all'
      ? 'all'
      : selectedRunnerId && runnerById.has(selectedRunnerId)
        ? selectedRunnerId
        : runners.length > 1
          ? 'all'
          : (onlineRunners[0]?.id ?? runners[0]?.id ?? 'all');

  const activeRunner = effectiveRunnerId !== 'all' ? (runnerById.get(effectiveRunnerId) ?? null) : null;

  const combined: AgentHubSidebarItem[] = [];
  const boundProviderKeys = new Set<string>();
  const boundIdxByDedupKey = new Map<string, number>();
  const archivedProviders = new Set<string>();
  for (const runner of runners) {
    for (const candidate of runner.candidates ?? []) {
      if (candidate.archived && !candidate.desktopActive && !isAnyLiveExecutionState(candidate.executionState)) {
        archivedProviders.add(`${runner.id}/${candidate.providerSessionId.trim().toLowerCase()}`);
      }
    }
  }

  const isBetterBoundItem = (candidateItem: AgentHubSidebarItem, existingItem: AgentHubSidebarItem): boolean => {
    const runnerGen = runnerById.get(candidateItem.runnerId)?.hostGeneration;
    const genDiff =
      hostGenerationRank(runnerGen, candidateItem.boundSession?.hostGeneration) -
      hostGenerationRank(runnerGen, existingItem.boundSession?.hostGeneration);
    if (genDiff !== 0) return genDiff > 0;
    if (candidateItem.controlConnected !== existingItem.controlConnected) return candidateItem.controlConnected;
    const priDiff = statusPriority(candidateItem) - statusPriority(existingItem);
    if (priDiff !== 0) return priDiff > 0;
    const pendingDiff = candidateItem.pendingCount - existingItem.pendingCount;
    if (pendingDiff !== 0) return pendingDiff > 0;
    const activityDiff = (candidateItem.lastActivityAtMs ?? 0) - (existingItem.lastActivityAtMs ?? 0);
    if (activityDiff !== 0) return activityDiff > 0;
    return candidateItem.key < existingItem.key;
  };

  for (const sess of sessions) {
    if (effectiveRunnerId !== 'all' && sess.runnerId !== effectiveRunnerId) continue;
    const runner = runnerById.get(sess.runnerId);
    const normPid = sess.providerSessionId?.trim().toLowerCase() ?? '';
    const providerKey = normPid ? `${sess.runnerId}/${normPid}` : '';
    const hubKey = `${sess.runnerId}::${sess.hubSessionId}`;
    const pendingCount = pendingCountForSession(sess.runnerId, sess.hubSessionId);
    // The desktop journal lists bindings by ID and has no archive flag or activity timestamp.
    // Wait for the first local catalog before sorting untitled, idle bindings into the sidebar.
    if (runner?.discoveryPending && !sess.hasExplicitTitle && !sess.lastActivityAtMs &&
        !pendingCount && !sess.desktopActive && !isAnyLiveExecutionState(sess.executionState)) continue;
    if (archivedProviders.has(providerKey) && !pendingCount && !sess.desktopActive &&
        !isAnyLiveExecutionState(sess.executionState) && !sess.currentTurnId) continue;
    if (providerKey) {
      boundProviderKeys.add(providerKey);
    }
    const normalizedAgent = normalizeAgentProviderId(sess.agent);
    const status = deriveAgentHubSessionStatus({
      executionState: sess.executionState,
      controlConnected: sess.controlConnected,
      desktopActive: sess.desktopActive,
      online: sess.online,
      pendingCount,
      isEn,
    });
    const displayPath = normalizeReadableWorkspacePath(
      (runner?.workspaceLabels?.[sess.workspacePath] || sess.workspacePath) ?? '',
    );
    const nextItem: AgentHubSidebarItem = {
      key: `bound:${sess.runnerId}:${sess.hubSessionId}`,
      kind: 'bound',
      runnerId: sess.runnerId,
      runnerLabel: runner?.deviceName || sess.runnerId,
      runnerOnline: Boolean(runner?.online ?? sess.online),
      hubSessionId: sess.hubSessionId,
      providerSessionId: sess.providerSessionId,
      parentProviderSessionId: sess.parentProviderSessionId,
      title: sess.title,
      agent: sess.agent,
      normalizedAgent,
      workspacePath: displayPath || sess.workspacePath,
      workspaceLeaf: workspaceLeafLabel(sess.workspacePath, runner?.workspaceLabels),
      model: sess.model,
      totalTokens: sess.totalTokens,
      lastActivityAtMs: sess.lastActivityAtMs,
      executionState: sess.executionState,
      controlConnected: sess.controlConnected,
      desktopActive: Boolean(sess.desktopActive),
      canOpen: true,
      pendingCount,
      status,
      subagents: sess.subagents ?? [],
      boundSession: sess,
    };
    const existingIdx =
      boundIdxByDedupKey.get(hubKey) ??
      (providerKey ? boundIdxByDedupKey.get(providerKey) : undefined);
    if (existingIdx !== undefined) {
      if (isBetterBoundItem(nextItem, combined[existingIdx]!)) {
        combined[existingIdx] = nextItem;
      }
      boundIdxByDedupKey.set(hubKey, existingIdx);
      if (providerKey) boundIdxByDedupKey.set(providerKey, existingIdx);
      continue;
    }
    const nextIdx = combined.length;
    combined.push(nextItem);
    boundIdxByDedupKey.set(hubKey, nextIdx);
    if (providerKey) boundIdxByDedupKey.set(providerKey, nextIdx);
  }

  for (const runner of runners) {
    if (effectiveRunnerId !== 'all' && runner.id !== effectiveRunnerId) continue;
    for (const cand of runner.candidates ?? []) {
      const candIsLive = isAnyLiveExecutionState(cand.executionState) || Boolean(cand.desktopActive);
      if (cand.archived === true && !candIsLive) continue;
      const providerKey = `${runner.id}/${cand.providerSessionId.trim().toLowerCase()}`;
      if (boundProviderKeys.has(providerKey)) continue;
      const canPreview = Boolean(
        runner.universalPreview ||
          (runner.codexSessionControl && isCodexNativeThreadId(cand.providerSessionId, cand.provider)),
      );
      const canOpen = Boolean(canPreview || cand.resumable !== false);
      // Never hide live/running desktop sessions (they often report `resumable: false` and open via preview)
      if (!canOpen && !candIsLive) continue;
      boundProviderKeys.add(providerKey);
      const wsLeaf = workspaceLeafLabel(cand.workspacePath, runner.workspaceLabels);
      const fallback = `${wsLeaf} · ${cand.providerSessionId.slice(-6)}`;
      const normalizedAgent = normalizeAgentProviderId(cand.provider);
      const desktopRunning = Boolean(cand.desktopActive || isAnyLiveExecutionState(cand.executionState));
      const status = deriveAgentHubSessionStatus({
        executionState: cand.executionState,
        controlConnected: false,
        desktopActive: desktopRunning,
        online: runner.online,
        pendingCount: 0,
        isEn,
      });
      const displayPath = normalizeReadableWorkspacePath(
        (runner.workspaceLabels?.[cand.workspacePath] || cand.workspacePath) ?? '',
      );
      combined.push({
        key: `cand:${runner.id}:${cand.providerSessionId}`,
        kind: 'candidate',
        runnerId: runner.id,
        runnerLabel: runner.deviceName || runner.id,
        runnerOnline: runner.online,
        providerSessionId: cand.providerSessionId,
        parentProviderSessionId: cand.parentProviderSessionId,
        title: sanitizeSessionTitle(firstPromptTitle(cand.title), fallback),
        agent: cand.provider,
        normalizedAgent,
        workspacePath: displayPath || cand.workspacePath,
        workspaceLeaf: wsLeaf,
        model: cand.model,
        totalTokens: cand.totalTokens,
        lastActivityAtMs: cand.lastActivityAtMs,
        executionState: cand.executionState && cand.executionState !== 'unknown' ? cand.executionState : 'idle',
        controlConnected: false,
        desktopActive: desktopRunning,
        canOpen,
        pendingCount: 0,
        status,
        subagents: cand.subagents ?? [],
        candidate: cand,
      });
    }
  }

  const nested = nestSubagentSidebarItems(combined, runners, isEn);

  // Sort: live waiting/running sessions pinned strictly at top, then newest activity descending
  nested.sort((a, b) => {
    const priDiff = statusPriority(b) - statusPriority(a);
    if (priDiff !== 0) return priDiff;
    const actDiff = (b.lastActivityAtMs ?? 0) - (a.lastActivityAtMs ?? 0);
    if (actDiff !== 0) return actDiff;
    if (a.kind !== b.kind) return a.kind === 'bound' ? -1 : 1;
    return (a.title ?? '').localeCompare(b.title ?? '') || a.key.localeCompare(b.key);
  });

  // Build available Agent dropdown options with counts
  const agentCounts = new Map<string, number>();
  for (const item of nested) {
    agentCounts.set(item.normalizedAgent, (agentCounts.get(item.normalizedAgent) ?? 0) + 1);
  }
  const agentOptions: AgentHubAgentOption[] = [
    { id: 'all', label: isEn ? 'All Agents' : '全部 Agent', iconSrc: null, mono: false, count: nested.length },
    ...Array.from(agentCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([id, count]) => {
        const meta = getAgentBrandMeta(id);
        return { id, label: meta.label, iconSrc: meta.iconSrc, mono: meta.mono, count };
      }),
  ];

  const q = searchQuery.trim().toLowerCase();
  const filtered = nested.filter((item) => {
    if (selectedAgentId !== 'all' && item.normalizedAgent !== selectedAgentId) return false;
    return sidebarItemMatchesQuery(item, q);
  });

  const activeCount = filtered.filter(
    (it) => it.status.dotClass === 'running' || it.status.dotClass === 'waiting',
  ).length;

  return {
    effectiveRunnerId,
    activeRunner,
    agentOptions,
    items: filtered,
    activeCount,
    totalUnfilteredCount: nested.length,
  };
}
