/**
 * Osmat — AgentHub Remote v3 SSOT Types, Error Mapping & Transcript Fold Adapter (`agenthubRemoteFold.ts`).
 * Re-exports protocol contracts from `@xiaoran7/agenthub-remote-core/protocol` and delegates
 * transcript folding, plan extraction, pending approvals/questions, and turn failures directly
 * to `@xiaoran7/agenthub-remote-core/fold` — zero hand-written protocol forks.
 * Author: Tanner
 */
import { readRemoteTimestamp, withHistoryIds } from './remoteHistoryIds';
import { readReasoningEfforts } from '@osmat/protocol';
import { readNativeSlashCommands } from './agentSlashCommands';
import { commandPrompt, commandsForTranscript, replayUserSlots, sameTranscriptImages } from './remoteFollowUps';
export { sameTranscriptImages } from './remoteFollowUps';
import { codexDisplayItem, isCodexInterruptContext } from './codexTranscript';
import { collectTurnRetries, transientFailure, type TurnRetries, type TurnRetry } from './remoteTurnRetry';
import {
  conversationItems,
  extractCommandAttachmentImages,
  extractEventTurnId,
  groupConversationItems,
  latestPlanStepsForScope,
  latestTurnFailure,
  pendingApprovals as extractCorePendingApprovals,
  pendingQuestions as extractCorePendingQuestions,
  remoteError,
  settledConversationItems,
  splitThinkingContent,
  trimSupersededEvents,
  type ConversationActivityEntry,
  type ConversationGroup,
  type ConversationItem,
  type DiscoveryCandidate,
  type MessageImage,
  type RemoteCommandRecord,
  type RemoteEvent,
  type RemoteRunnerHello,
  type RemoteRunnerHelloResponse,
  type RemoteSessionDetail,
} from '@xiaoran7/agenthub-remote-core/fold';
import type {
  RemoteAvailableAgent,
  RemoteBinding,
  RemotePendingApproval as CoreRemotePendingApproval,
  RemotePendingQuestion as CoreRemotePendingQuestion,
  RemoteRunnerCapabilitiesResponse,
  RemoteRunnerUsageResponse,
  RemoteUsageDayPoint,
  RemoteUsageDigest,
  RemoteUsageRankRow,
  RemoteUsageSeriesPoint,
  RemoteUsageSessionRow,
  RemoteUsageSummaryResponse,
  RemoteUsageSummaryRunnerItem,
  UsagePeriod,
} from '@xiaoran7/agenthub-remote-core/protocol';
import type { PlanStepEntry, PlanStepStatus } from './liveTurnProgress';

export {
  groupConversationItems,
  remoteError,
  splitThinkingContent,
  trimSupersededEvents,
  type ConversationActivityEntry,
  type ConversationGroup,
  type ConversationItem,
  type CoreRemotePendingApproval,
  type CoreRemotePendingQuestion,
  type DiscoveryCandidate,
  type MessageImage,
  type PlanStepEntry,
  type PlanStepStatus,
  type RemoteAvailableAgent,
  type RemoteBinding,
  type RemoteCommandRecord,
  type RemoteEvent,
  type RemoteRunnerHello,
  type RemoteRunnerHelloResponse,
  type RemoteRunnerUsageResponse,
  type RemoteSessionDetail,
  type RemoteUsageDayPoint,
  type RemoteUsageDigest,
  type RemoteUsageRankRow,
  type RemoteUsageSeriesPoint,
  type RemoteUsageSessionRow,
  type RemoteUsageSummaryResponse,
  type RemoteUsageSummaryRunnerItem,
  type UsagePeriod,
};

export type RemoteCapabilitiesResponse = RemoteRunnerCapabilitiesResponse;

const UNKNOWN_REMOTE_ERR = remoteError(new Error('__osmat_unknown_probe__'));

const OSMAT_EXTRA_REMOTE_ERROR_MAP: Readonly<Record<string, string>> = {
  slash_not_supported: '当前 Agent 会话未开放该斜杠命令',
  goal_requires_objective: '用 /goal 加上目标描述来创建新会话',
  invalid_goal_command: '/goal edit 后需填写新目标，暂停、恢复和清除无需附加内容',
  goal_attachments_unsupported: '图片请作为单独的消息发送',
  codex_command_stop_unconfirmed: '已中断回复，工作站尚未确认命令已停止，请检查执行结果',
  goal_objective_too_long: 'Codex 目标最多 4000 字符',
  payload_too_large: '远端单条消息的附件总量过大，请移除部分附件后重试',
  invalid_field: '远端指令参数校验未通过（请刷新工作站后重试）',
  invalid_request: '远端请求参数无效，请刷新后重试',
  workspace_not_authorized: '当前目录未授权给该工作站，请先选择已授权工作区或刷新工作站',
  workspace_path_forbidden: '出于安全限制，不允许操作该系统或受保护目录',
  csrf_required: '本机执行器鉴权令牌已过期，请重试',
  native_id_required: '该会话缺少原生会话标识，请重新打开会话',
  native_session_already_bound: '该会话已打开，正在同步最新状态',
  invalid_model: '所选模型参数无效，请切换模型后重试',
  stale_host_generation: '工作站刚刚重启，正在自动刷新状态，请重试',
  local_runner_error: '本机 osmat-runner 执行异常，请重试',
  command_rejected: '工作站拒绝执行该指令，请检查会话与工作区状态',
  steer_not_supported: '此会话暂不支持立即补充，可以加入队列',
  turn_changed: '原任务已结束，这条补充没有发送',
  indeterminate: '工作站未能确认执行结果，请先核对对话，避免重复发送。',
};

export function formatRemoteErrorCode(code?: string, fallbackMessage?: string): string {
  if (code) {
    const clean = code.trim();
    const mapped = remoteError(new Error(clean));
    if (mapped && mapped !== UNKNOWN_REMOTE_ERR) return mapped;
    const extra = OSMAT_EXTRA_REMOTE_ERROR_MAP[clean] ?? OSMAT_EXTRA_REMOTE_ERROR_MAP[clean.toLowerCase()];
    if (extra) return extra;
  }
  if (fallbackMessage) {
    const extraFallback = OSMAT_EXTRA_REMOTE_ERROR_MAP[fallbackMessage.trim().toLowerCase()];
    if (extraFallback) return extraFallback;
  }
  return fallbackMessage || code || UNKNOWN_REMOTE_ERR;
}

export interface RemoteModelOption {
  id: string;
  name?: string;
  displayName: string;
  description?: string;
  contextWindow?: number;
  isDefault?: boolean;
  reasoningEfforts?: string[];
}

export interface RemoteRunnerModelsCatalog {
  agents?: Record<string, RemoteModelOption[]>;
  data?: RemoteModelOption[];
}

export interface RemoteRunnerInfo {
  id: string;
  online: boolean;
  localDirect?: boolean;
  hostGeneration: string;
  deviceName?: string;
  workspaces: string[];
  workspaceLabels: Record<string, string>;
  remoteFsSupported: boolean;
  connectInitialPrompt?: boolean;
  universalPreview?: boolean;
  codexSessionControl?: boolean;
  codexTurnSteer?: boolean;
  codexGoal?: boolean;
  sessionRelease?: boolean;
  attachRunning?: boolean;
  availableAgents?: RemoteAvailableAgent[];
  models?: RemoteRunnerModelsCatalog;
  candidates: RemoteDiscoveryCandidate[];
  pendingApprovals?: RemotePendingApproval[];
  pendingQuestions?: RemotePendingQuestion[];
  hasFullDiscovery?: boolean;
  discoveryPending?: boolean;
}

export interface RemoteSubagentInfo {
  providerSessionId: string;
  title?: string;
  model?: string;
  totalTokens?: number;
  lastActivityAtMs?: number;
}

export interface RemoteDiscoveryCandidate {
  providerSessionId: string;
  workspacePath: string;
  title: string;
  provider: string;
  model?: string;
  totalTokens?: number;
  contextUsed?: number;
  contextWindow?: number;
  executionState?: string;
  lastActivityAtMs?: number;
  resumable?: boolean;
  desktopActive?: boolean;
  archived?: boolean;
  subagents?: RemoteSubagentInfo[];
}

export interface RemoteSessionInfo {
  hubSessionId: string;
  gatewayHistory?: boolean;
  composer?: import('./composerPermissions').SharedComposer | null;
  runnerId: string;
  title: string;
  agent: string;
  workspacePath: string;
  executionState: string;
  controlConnected: boolean;
  hostGeneration: string;
  online: boolean;
  providerSessionId?: string;
  currentTurnId?: string | null;
  bindingStateAtMs?: number;
  model?: string;
  totalTokens?: number;
  lastActivityAtMs?: number;
  hasExplicitTitle?: boolean;
  desktopActive?: boolean;
  desktopSessionId?: string;
  subagents?: RemoteSubagentInfo[];
}

export interface RemotePendingApproval {
  approvalId: string;
  hubSessionId: string;
  hostGeneration: string;
  turnId: string;
  canApprove?: boolean;
  canDecline?: boolean;
  toolName?: string;
  commandPreview?: string;
  path?: string;
  diff?: string;
  description?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  decision?: { approved: boolean; status: 'pending' | 'failed' };
}

export interface RemoteQuestionOption {
  label: string;
  description?: string;
}

export interface RemotePendingQuestion {
  questionId: string;
  hubSessionId: string;
  hostGeneration: string;
  turnId: string;
  prompt: string;
  header?: string;
  options: RemoteQuestionOption[];
  multiSelect: boolean;
}

export interface RemoteTranscriptItem {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  images?: MessageImage[];
  title?: string;
  command?: string;
  output?: string;
  description?: string;
  diff?: string;
  status?: 'running' | 'completed' | 'failed';
  background?: boolean;
  turnId?: string;
  phase?: 'commentary' | 'final_answer';
  durationMs?: number;
  timestamp?: string | number;
}

export interface RemotePluginItem {
  id: string;
  name?: string;
  label?: string;
  version?: string;
  enabled?: boolean;
  installed?: boolean;
  runner_id?: string;
  description?: string;
  capabilities?: Record<string, boolean>;
}

export interface RemotePluginsResponse {
  plugins: RemotePluginItem[];
  runners: Array<{ runner_id?: string; id?: string; online?: boolean; plugins?: RemotePluginItem[] }>;
}

export interface RemoteFsDirsResponse {
  ok: boolean;
  error?: string;
  current_path?: string;
  display_path?: string;
  parent_path?: string | null;
  home_path?: string | null;
  roots?: string[];
  entries?: Array<{ name: string; path: string; has_children?: boolean }>;
}

export interface RemoteEventEnvelope {
  cursor: number;
  runner_id: string;
  payload: Record<string, unknown>;
}

export interface RemoteSessionsSnapshot {
  archives?: import('../state/archivedSessionsStore').ArchiveSnapshot | null;
  configured: boolean;
  cursor: number;
  runners: RemoteRunnerInfo[];
  sessions: RemoteSessionInfo[];
  error?: string;
}

export function mapCoreApproval(
  raw: CoreRemotePendingApproval | Record<string, unknown>,
  fallbackHubId = '',
): RemotePendingApproval | null {
  const rec = raw as Record<string, unknown>;
  const id = String(rec.approval_id ?? rec.approvalId ?? '');
  if (!id) return null;
  const risk =
    rec.risk_level === 'high' || rec.risk_level === 'medium' || rec.risk_level === 'low'
      ? rec.risk_level
      : undefined;
  return {
    approvalId: id,
    hubSessionId: String(rec.hub_session_id ?? fallbackHubId),
    hostGeneration: String(rec.host_generation ?? ''),
    turnId: String(rec.turn_id ?? ''),
    ...(typeof rec.can_approve === 'boolean' ? { canApprove: rec.can_approve } : {}),
    ...(typeof rec.can_decline === 'boolean' ? { canDecline: rec.can_decline } : {}),
    toolName: typeof rec.tool_name === 'string' ? rec.tool_name : undefined,
    commandPreview: typeof rec.command_preview === 'string' ? rec.command_preview : undefined,
    path: typeof rec.path === 'string' ? rec.path : undefined,
    diff: typeof rec.diff === 'string' ? rec.diff : undefined,
    description: typeof rec.description === 'string' ? rec.description : undefined,
    riskLevel: risk,
  };
}

export function mapCoreQuestion(
  raw: CoreRemotePendingQuestion | Record<string, unknown>,
  fallbackHubId = '',
): RemotePendingQuestion | null {
  const rec = raw as Record<string, unknown>;
  const id = String(rec.question_id ?? rec.questionId ?? '');
  if (!id) return null;
  const rawOpts = Array.isArray(rec.options) ? (rec.options as Array<Record<string, unknown>>) : [];
  return {
    questionId: id,
    hubSessionId: String(rec.hub_session_id ?? fallbackHubId),
    hostGeneration: String(rec.host_generation ?? ''),
    turnId: String(rec.turn_id ?? ''),
    prompt: String(rec.prompt ?? '请回答远端 Agent 提问'),
    header: typeof rec.header === 'string' ? rec.header : undefined,
    options: rawOpts
      .filter((o) => typeof o.label === 'string')
      .map((o) => ({
        label: String(o.label),
        description: typeof o.description === 'string' ? o.description : undefined,
      })),
    multiSelect: Boolean(rec.multi_select),
  };
}

function normalizeModelOptionList(rawList: unknown): RemoteModelOption[] {
  if (!Array.isArray(rawList)) return [];
  const models = new Map<string, RemoteModelOption>();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawId =
      typeof rec.id === 'string'
        ? rec.id
        : typeof rec.name === 'string'
          ? rec.name
          : '';
    const id = rawId.trim();
    if (!id || id === '<synthetic>') continue;
    const lower = id.toLowerCase();
    const reasoningEfforts = readReasoningEfforts(rec);
    const isDefault = (rec.isDefault ?? rec.is_default) === true;
    const existing = models.get(lower);
    if (existing) {
      if (isDefault) existing.isDefault = true;
      if (reasoningEfforts) existing.reasoningEfforts ??= reasoningEfforts;
      continue;
    }
    const rawDisplay =
      typeof rec.display_name === 'string'
        ? rec.display_name
        : typeof rec.displayName === 'string'
          ? rec.displayName
          : typeof rec.name === 'string'
            ? rec.name
            : '';
    const displayName = rawDisplay.trim() || id.replace(/^models\//u, '');
    const contextWindow =
      typeof rec.context_window === 'number'
        ? rec.context_window
        : typeof rec.contextWindow === 'number'
          ? rec.contextWindow
          : undefined;
    models.set(lower, {
      id,
      ...(isDefault ? { isDefault } : {}),
      ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
      displayName,
      ...(typeof rec.description === 'string' && rec.description.trim()
        ? { description: rec.description.trim() }
        : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
    });
  }
  return [...models.values()];
}

function parseRunnerModelsCatalog(raw: unknown): RemoteRunnerModelsCatalog | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw)) {
    const data = normalizeModelOptionList(raw);
    return data.length > 0 ? { data } : undefined;
  }
  if (typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const agentsRaw = rec.agents && typeof rec.agents === 'object' && !Array.isArray(rec.agents)
    ? (rec.agents as Record<string, unknown>)
    : null;
  const agents: Record<string, RemoteModelOption[]> = {};
  if (agentsRaw) {
    for (const [key, value] of Object.entries(agentsRaw)) {
      const cleanKey = key.trim();
      if (!cleanKey) continue;
      const list = normalizeModelOptionList(value);
      if (list.length > 0) agents[cleanKey] = list;
    }
  }
  const data = normalizeModelOptionList(rec.data);
  const hasAgents = Object.keys(agents).length > 0;
  if (!hasAgents && data.length === 0) return undefined;
  return {
    ...(hasAgents ? { agents } : {}),
    ...(data.length > 0 ? { data } : {}),
  };
}

export function parseRunnerHelloData(hello: Record<string, unknown> | null): {
  hostGeneration: string;
  deviceName?: string;
  workspaces: string[];
  workspaceLabels: Record<string, string>;
  candidates: RemoteDiscoveryCandidate[];
  pendingApprovals: RemotePendingApproval[];
  pendingQuestions: RemotePendingQuestion[];
  hasFullDiscovery: boolean;
  connectInitialPrompt?: boolean;
  universalPreview?: boolean;
  codexSessionControl?: boolean;
  sessionRelease?: boolean;
  attachRunning?: boolean;
  availableAgents?: RemoteAvailableAgent[];
  models?: RemoteRunnerModelsCatalog;
} {
  const discovery =
    hello?.discovery && typeof hello.discovery === 'object'
      ? (hello.discovery as Record<string, unknown>)
      : null;
  const capabilities =
    hello?.capabilities && typeof hello.capabilities === 'object'
      ? (hello.capabilities as Record<string, unknown>)
      : null;
  const connectInitialPrompt =
    typeof capabilities?.connect_initial_prompt === 'boolean'
      ? capabilities.connect_initial_prompt
      : typeof hello?.connect_initial_prompt === 'boolean'
        ? hello.connect_initial_prompt
        : undefined;
  const universalPreview =
    typeof capabilities?.universal_preview === 'boolean'
      ? capabilities.universal_preview
      : typeof hello?.universal_preview === 'boolean'
        ? hello.universal_preview
        : undefined;
  const codexSessionControl =
    typeof capabilities?.codex_session_control === 'boolean'
      ? capabilities.codex_session_control
      : typeof hello?.codex_session_control === 'boolean'
        ? hello.codex_session_control
        : undefined;
  const sessionRelease =
    typeof capabilities?.session_release === 'boolean'
      ? capabilities.session_release
      : typeof hello?.session_release === 'boolean'
        ? hello.session_release
        : undefined;
  const attachRunning =
    typeof capabilities?.attach_running === 'boolean'
      ? capabilities.attach_running
      : typeof hello?.attach_running === 'boolean'
        ? hello.attach_running
        : undefined;
  const rawAgents = Array.isArray(hello?.available_agents)
    ? (hello!.available_agents as Array<Record<string, unknown>>)
    : [];
  const availableAgents: RemoteAvailableAgent[] = rawAgents
    .filter((a) => typeof a?.id === 'string' && a.id.trim().length > 0)
    .map((a) => ({
      id: String(a.id).trim(),
      label: typeof a.label === 'string' && a.label.trim() ? a.label.trim() : String(a.id).trim(),
      kind: a.kind === 'plugin' ? 'plugin' : 'native',
      available: a.available !== false,
      launchable: a.launchable !== false,
      ...(typeof a.reason === 'string' ? { reason: a.reason } : {}),
    }));
  const rawCandidates: Array<Record<string, unknown>> = Array.isArray(discovery?.candidates) ? discovery.candidates : [];
  const hasFullDiscovery = Array.isArray(discovery?.candidates) && discovery.has_more !== true && discovery.truncated !== true;
  const rawApprovals = Array.isArray(hello?.pending_approvals)
    ? (hello!.pending_approvals as Array<Record<string, unknown>>)
    : [];
  const models = parseRunnerModelsCatalog(hello?.models);
  const rawQuestions = Array.isArray(hello?.pending_questions)
    ? (hello!.pending_questions as Array<Record<string, unknown>>)
    : [];
  return {
    hostGeneration: String(hello?.host_generation ?? ''),
    deviceName: typeof hello?.device_name === 'string' ? hello.device_name : undefined,
    workspaces: Array.isArray(hello?.workspaces)
      ? (hello!.workspaces as unknown[]).filter((w): w is string => typeof w === 'string')
      : [],
    workspaceLabels:
      hello?.workspace_labels && typeof hello.workspace_labels === 'object'
        ? (hello.workspace_labels as Record<string, string>)
        : {},
    candidates: rawCandidates
      .filter((c) => typeof c.provider_session_id === 'string')
      .map((c) => {
        const rawSubs = Array.isArray(c.subagents) ? (c.subagents as Array<Record<string, unknown>>) : [];
        const subagents: RemoteSubagentInfo[] = rawSubs
          .filter((sub) => typeof sub.provider_session_id === 'string')
          .map((sub) => ({
            providerSessionId: String(sub.provider_session_id),
            title: typeof sub.title === 'string' ? sub.title : undefined,
            model: typeof sub.model === 'string' ? sub.model : undefined,
            totalTokens: typeof sub.total_tokens === 'number' ? sub.total_tokens : undefined,
            lastActivityAtMs: typeof sub.last_activity_at_ms === 'number' ? sub.last_activity_at_ms : undefined,
          }));
        return {
          providerSessionId: String(c.provider_session_id),
          workspacePath: String(c.workspace_path ?? ''),
          title: String(c.title || c.provider_session_id),
          provider: String(c.provider ?? 'codex'),
          model: typeof c.model === 'string' ? c.model : undefined,
          totalTokens: typeof c.total_tokens === 'number' ? c.total_tokens : undefined,
          contextUsed: typeof c.context_used_tokens === 'number' ? c.context_used_tokens : undefined,
          contextWindow: typeof c.context_window_tokens === 'number' ? c.context_window_tokens : undefined,
          executionState: typeof c.execution_state === 'string' ? c.execution_state : undefined,
          lastActivityAtMs: typeof c.last_activity_at_ms === 'number' ? c.last_activity_at_ms : undefined,
          resumable: typeof c.resumable === 'boolean' ? c.resumable : undefined,
          desktopActive: typeof c.desktop_active === 'boolean' ? c.desktop_active : undefined,
          ...(c.archived === true ? { archived: true } : {}),
          ...(subagents.length > 0 ? { subagents } : {}),
        };
      }),
    pendingApprovals: rawApprovals
      .map((a) => mapCoreApproval(a))
      .filter((a): a is RemotePendingApproval => a !== null),
    pendingQuestions: rawQuestions
      .map((q) => mapCoreQuestion(q))
      .filter((q): q is RemotePendingQuestion => q !== null),
    hasFullDiscovery,
    ...(connectInitialPrompt !== undefined ? { connectInitialPrompt } : {}),
    ...(universalPreview !== undefined ? { universalPreview } : {}),
    ...(codexSessionControl !== undefined ? { codexSessionControl } : {}),
    ...(sessionRelease !== undefined ? { sessionRelease } : {}),
    ...(attachRunning !== undefined ? { attachRunning } : {}),
    ...(availableAgents.length > 0 ? { availableAgents } : {}),
    ...(models ? { models } : {}),
  };
}

export function toCoreRemoteEvent(env: RemoteEventEnvelope): RemoteEvent {
  const rawPayload = (env.payload ?? {}) as Record<string, unknown>;
  if (typeof rawPayload.type === 'string' && rawPayload.type.length > 0) {
    return env as unknown as RemoteEvent;
  }
  const inferredType = rawPayload.event ? 'event' : rawPayload.receipt ? 'receipt' : '';
  return {
    cursor: env.cursor,
    runner_id: env.runner_id,
    payload: { ...rawPayload, type: inferredType } as RemoteEvent['payload'],
  };
}

function mapCoreConversationItem(item: ConversationItem): RemoteTranscriptItem {
  const isDiffCommand =
    item.kind === 'tool' &&
    typeof item.command === 'string' &&
    (item.command.startsWith('--- ') || item.command.startsWith('@@'));
  return {
    ...item,
    ...(isDiffCommand ? { diff: item.command } : {}),
  };
}

const normalizeUserCompareText = (raw: string) => raw.trim().replace(/\s+/g, ' ');

export function dedupeAdjacentReplayUserItems(
  items: ReadonlyArray<RemoteTranscriptItem>,
  commands: ReadonlyArray<RemoteCommandRecord> = [],
): RemoteTranscriptItem[] {
  const commandIds = new Map<string, Set<string>>();
  const commandTurns = new Map<string, string>();
  for (const cmd of commands) {
    if (cmd.receipt?.status === 'rejected' || cmd.receipt?.status === 'failed') continue;
    const turn = cmd.receipt?.result?.turn?.id;
    if (turn) commandTurns.set(cmd.command.client_cmd_id, turn);
    const norm = normalizeUserCompareText(commandPrompt(cmd)?.text ?? '');
    if (!norm) continue;
    const ids = commandIds.get(norm) ?? new Set<string>();
    ids.add(cmd.command.client_cmd_id);
    commandIds.set(norm, ids);
  }

  const out: RemoteTranscriptItem[] = [];
  const replaySlot = replayUserSlots(commands);
  let previousText = '';
  let adjacentCount = 0;
  for (const item of items) {
    if (item.kind !== 'user') {
      out.push(item);
      previousText = '';
      continue;
    }
    if (!item.images?.length && isCodexInterruptContext(item.text)) continue;
    const display = codexDisplayItem(item);
    const text = normalizeUserCompareText(display.text);
    const turnId = item.turnId || commandTurns.get(item.id);
    const matches = (slot: number) => {
      const prior = out[slot];
      if (prior?.kind !== 'user') return false;
      const previous = codexDisplayItem(prior);
      if (normalizeUserCompareText(previous.text) !== text) return false;
      if (previous.imageNames && display.imageNames && JSON.stringify(previous.imageNames) !== JSON.stringify(display.imageNames)) return false;
      return !prior.images?.length || !item.images?.length || sameTranscriptImages(prior.images, item.images) ||
        Boolean(turnId && turnId === prior.turnId && (commandTurns.has(prior.id) || commandTurns.has(item.id)));
    };
    const adjacent = (!turnId || !out.at(-1)?.turnId) && text && text === previousText &&
      adjacentCount >= (commandIds.get(text)?.size ?? 1) && matches(out.length - 1);
    const position = adjacent ? out.length - 1 : out.length;
    const slot = turnId ? replaySlot(item, turnId, position, matches) : position;
    const prior = out[slot];
    if (prior) {
      out[slot] = { ...prior, turnId: prior.turnId || turnId, timestamp: prior.timestamp ?? item.timestamp,
        images: (prior.images?.length ?? 0) >= (item.images?.length ?? 0) ? prior.images : item.images };
      continue;
    }
    out.push(turnId && !item.turnId ? { ...item, turnId } : item);
    adjacentCount = previousText === text ? adjacentCount + 1 : 1;
    previousText = text;
  }
  return out;
}

export function foldRemoteEvents(
  events: ReadonlyArray<RemoteEventEnvelope>,
  hubSessionId: string,
  commands: ReadonlyArray<RemoteCommandRecord> = [],
  activeTurnId: string | null = null,
  retries: TurnRetries = collectTurnRetries(events, hubSessionId),
): {
  retry?: TurnRetry;
  items: RemoteTranscriptItem[];
  pendingApprovals: RemotePendingApproval[];
  pendingQuestions: RemotePendingQuestion[];
  planSteps: PlanStepEntry[];
  nativeCommands?: ReturnType<typeof readNativeSlashCommands>;
} {
  const coreEvents: RemoteEvent[] = [];
  let rawNativeCommands: unknown;
  let planTurnId: string | undefined;
  let history: Array<Record<string, unknown> & { role?: string; kind?: string; id?: string; status?: string; duration_ms?: number; turn_id?: string; phase?: string }> = [];
  const messageMeta = new Map<string, Pick<RemoteTranscriptItem, 'turnId' | 'phase' | 'timestamp'>>();
  const lastAnswer = new Map<string, string>();
  const durations = new Map<string, number>();
  for (let i = 0; i < events.length; i += 1) {
    const core = withHistoryIds(toCoreRemoteEvent(events[i]!));
    const native = core.payload.event;
    if (native) {
      const targetHub = native.binding?.hub_session_id || ('hub_session_id' in native && native.hub_session_id);
      if (typeof targetHub === 'string' && targetHub && targetHub !== hubSessionId) continue;
      const params = native.raw?.params;
      const entries = params?.items;
      const turnId = params && extractEventTurnId(params);
      if (native.kind === 'turn/plan/updated') planTurnId = turnId;
      if (native.kind === 'history/snapshot' && Array.isArray(entries) && entries.length) {
        history = entries;
        messageMeta.clear();
        durations.clear();
        lastAnswer.clear();
      } else if (native.kind === 'item/started' || native.kind === 'item/completed') {
        const item = params?.item as { type?: string; id?: string; phase?: string } | undefined;
        if (item?.id && (item.type === 'userMessage' || item.type === 'agentMessage')) {
          const prevMeta = messageMeta.get(item.id);
          const phase = item.phase === 'commentary' || item.phase === 'final_answer' ? item.phase : prevMeta?.phase;
          const messageTurn = turnId || prevMeta?.turnId || native.binding?.current_turn_id || undefined;
          const timestamp = readRemoteTimestamp(item) ?? readRemoteTimestamp(params) ?? readRemoteTimestamp(native) ?? prevMeta?.timestamp;
          messageMeta.set(item.id, { turnId: messageTurn, phase, timestamp });
          if (messageTurn && native.kind === 'item/completed' && item.type === 'agentMessage' && phase !== 'commentary') lastAnswer.set(messageTurn, item.id);
        }
      } else if (native.kind === 'turn/completed') {
        const turn = params?.turn as { id?: string; durationMs?: number } | undefined;
        const answer = turn?.id && lastAnswer.get(turn.id);
        if (answer && typeof turn?.durationMs === 'number' && turn.durationMs >= 0) durations.set(answer, turn.durationMs);
      }
      if (native.kind === 'thread/availableCommands/updated') {
        rawNativeCommands = native.raw?.params?.commands;
        continue;
      }
    }
    coreEvents.push(core);
  }

  const runnerScope = coreEvents.find((e) => e.runner_id)?.runner_id ?? 'remote';
  const scope = `${runnerScope}::${hubSessionId}`;
  const notices = new Map<string, 'completed' | 'failed'>();
  history.forEach((entry, index) => {
    const id = scope + (entry.id || `history-${index}`);
    const timestamp = readRemoteTimestamp(entry);
    if (entry.kind === 'message' && (entry.turn_id || entry.phase || timestamp !== undefined || entry.id?.startsWith('user:'))) {
      const phase = entry.phase === 'commentary' || entry.phase === 'final_answer' ? entry.phase : undefined;
      messageMeta.set(id, { turnId: entry.turn_id || (entry.id?.startsWith('user:') ? entry.id.slice(5) : undefined), phase, timestamp });
    }
    if (entry.role === 'system' && entry.kind === 'status') notices.set(id, entry.status === 'failed' ? 'failed' : 'completed');
    else if (entry.role === 'assistant' && typeof entry.duration_ms === 'number' && entry.duration_ms >= 0) durations.set(id, entry.duration_ms);
  });
  const transcriptCommands = commandsForTranscript(coreEvents, commands);
  const rawItems = settledConversationItems(conversationItems(coreEvents, transcriptCommands, scope, activeTurnId),
    coreEvents, transcriptCommands, activeTurnId);
  const items: RemoteTranscriptItem[] = dedupeAdjacentReplayUserItems(
    rawItems.map(item => {
      if (notices.has(item.id)) return { id: item.id, kind: 'system', status: notices.get(item.id), text: item.text };
      const mapped = mapCoreConversationItem(item);
      const meta = messageMeta.get(item.id);
      if (meta?.turnId) mapped.turnId = meta.turnId;
      if (meta?.phase) mapped.phase = meta.phase;
      if (meta?.timestamp !== undefined) mapped.timestamp = meta.timestamp;
      const duration = durations.get(item.id);
      if (duration !== undefined) mapped.durationMs = Math.max(0, duration - (mapped.turnId && retries.get(mapped.turnId)?.pausedMs || 0));
      return mapped;
    }),
    commands,
  );

  if (activeTurnId && !items.some(item => item.kind === 'user')) {
    const accepted = commands.find(record => record.command.hub_session_id === hubSessionId &&
      record.receipt?.status === 'accepted' && record.receipt.result?.turn?.id === activeTurnId);
    const prompt = accepted && commandPrompt(accepted);
    if (accepted && prompt) {
      const { images, nonImageLabels } = extractCommandAttachmentImages(prompt.attachments);
      const text = [nonImageLabels.join(' '), prompt.text].filter(Boolean).join('\n');
      if (images || (text && !isCodexInterruptContext(text))) {
        items.unshift({ id: accepted.command.client_cmd_id, turnId: activeTurnId, kind: 'user', text, images });
      }
    }
  }
  const failure = latestTurnFailure(coreEvents, hubSessionId);
  if (failure?.message && !transientFailure(failure.message, failure.retrying, coreEvents)) {
    items.push({
      id: `err:${failure.turnId ?? 'latest'}`,
      kind: 'system',
      text: failure.message,
    });
  }

  const latest = commands.at(-1);
  if (latest?.command.hub_session_id === hubSessionId && latest.command.command.action === 'interrupt' &&
      latest.receipt?.code === 'codex_command_stop_unconfirmed') {
    items.push({ id: `stop:${latest.command.client_cmd_id}`, kind: 'system', text: formatRemoteErrorCode(latest.receipt.code) });
  }
  const approvals = extractCorePendingApprovals(coreEvents, hubSessionId)
    .map((a) => mapCoreApproval(a, hubSessionId))
    .filter((a): a is RemotePendingApproval => a !== null);

  const questions = extractCorePendingQuestions(coreEvents, hubSessionId)
    .map((q) => mapCoreQuestion(q, hubSessionId))
    .filter((q): q is RemotePendingQuestion => q !== null);

  return {
    items,
    retry: retries.get(activeTurnId ?? failure?.turnId ?? '') ?? retries.get(''),
    pendingApprovals: approvals,
    pendingQuestions: questions,
    planSteps: activeTurnId && planTurnId && activeTurnId !== planTurnId ? [] : latestPlanStepsForScope(scope),
    ...(rawNativeCommands ? { nativeCommands: readNativeSlashCommands(rawNativeCommands) } : {}),
  };
}
