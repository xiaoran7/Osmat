/**
 * Osmat — Unified Composer Submit Preflight, Remote 10 MiB Envelope Budget & Draft Helpers (`composerSubmitPreflight.ts`).
 * Single source of truth for remote command envelope sizing (`connect` and `send_prompt`),
 * reusing `exceedsUtf8Bytes` from `agenthubRemoteClient.ts` and O(1) base64 byte accounting.
 * Author: Tanner
 */
import type { MutableRefObject } from 'react';
import { expandSlashCommandPrompt } from '@osmat/harness';
import { MAX_IMAGE_FILE_BYTES, MAX_IMAGE_TOTAL_BYTES, MAX_REMOTE_ATTACHMENT_BYTES, MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import { DEFAULT_PERMISSION, isComposerPermission, remotePermissionSettings, type ComposerPermission } from './composerPermissions';
import { buildRemoteReservedSlashCommandIds, isCodexGoalCommand } from './agentSlashCommands';
import { resolveWireWorkspaceId } from './agenthubSessionTree';
import { resolveRunnerRemoteAgents } from './agenthubWorkspaceFormat';
import { exceedsUtf8Bytes, type RemoteRunnerInfo } from './agenthubRemoteClient';
import { runningSendIntent } from './sendIntent';
import { runWithDocumentSubmitPreflight, type DocumentSubmitModelLike } from './documentSubmitPreflight';
import type { DocumentExtractFetchFn } from './documentAttachmentIntake';
import { readSessionDraft, writeSessionDraft } from '../utils/experienceContinuity';
import type { RemoteLaunchTarget } from '../components/ComposerRemoteTargetPicker';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { RunningSendMode } from '../state/uiPreferences';
import type { ComposerImageAttachment, OsmatProductStore, QuotedSnippet } from '../types/product';

export const REMOTE_PAYLOAD_TOO_LARGE_ZH = '远端单条消息的附件总量过大，请移除部分附件后重试';
export const REMOTE_PAYLOAD_TOO_LARGE_EN =
  'Remote message payload exceeds the 10 MiB limit. Remove some attachments and try again.';
export const REMOTE_ATTACHMENT_TOO_LARGE_ZH = '远端单张图片不能超过 6 MiB，请移除超大图片后重试';
export const REMOTE_ATTACHMENT_TOO_LARGE_EN =
  'Remote images must be 6 MiB or smaller per file. Remove oversized images and try again.';

export function buildTargetScopeKey(
  draftScopeKey: string,
  runnerId: string,
  workspacePath: string,
  remoteAgentId: string,
  localAgentId: string,
): string {
  return JSON.stringify([draftScopeKey, runnerId, workspacePath, remoteAgentId, localAgentId || 'osmat']);
}

export function isWithinLocalImageBudget(images: ReadonlyArray<{ sizeBytes: number }>): boolean {
  return (
    images.every((img) => img.sizeBytes <= MAX_IMAGE_FILE_BYTES) &&
    images.reduce((sum, img) => sum + img.sizeBytes, 0) <= MAX_IMAGE_TOTAL_BYTES
  );
}

export function resolveComposerGitBadgeState(params: {
  workspaces: OsmatProductStore['workspaces'];
  selectedWorkspacePath: string;
  currentWsPath: string;
  hostCapabilities: OsmatProductStore['hostCapabilities'];
}) {
  const activeWorkspaceEntry =
    params.workspaces.find(
      (w) => w.path === params.selectedWorkspacePath || (params.currentWsPath && w.path.toLowerCase() === params.currentWsPath.toLowerCase()),
    ) ?? null;
  const matchesRoot = Boolean(params.currentWsPath && params.currentWsPath === params.hostCapabilities.workspaceRoot);
  return {
    activeWorkspaceEntry,
    activeGitBranch: activeWorkspaceEntry?.gitBranch || (matchesRoot ? params.hostCapabilities.gitBranch : undefined),
    activeGitDirty: activeWorkspaceEntry?.gitDirtyCount ?? (matchesRoot ? params.hostCapabilities.gitDirtyCount : undefined) ?? 0,
    activeGitAhead: activeWorkspaceEntry?.gitAhead ?? 0,
    activeGitBehind: activeWorkspaceEntry?.gitBehind ?? 0,
  };
}

export function buildStrengthItems(t: {
  tierAuto: string; tierAutoDesc: string;
  tierPi: string; tierPiDesc: string;
  tierOmo: string; tierOmoDesc: string;
}): ReadonlyArray<{ value: 'auto' | 'strong-pi' | 'weak-omo'; label: string; desc: string }> {
  return [
    { value: 'auto', label: t.tierAuto, desc: t.tierAutoDesc },
    { value: 'strong-pi', label: t.tierPi, desc: t.tierPiDesc },
    { value: 'weak-omo', label: t.tierOmo, desc: t.tierOmoDesc },
  ];
}

export interface RemoteAttachmentWireItem {
  name: string;
  media_type: string;
  encoding: 'base64' | 'utf8';
  data: string;
}

export interface RemoteWireAttachment extends RemoteAttachmentWireItem {
  encoding: 'base64';
}

export interface RemoteCommandEnvelopeParams {
  hubSessionId?: string;
  hostGeneration?: string | null;
  clientCmdId?: string;
  promptText?: string;
  quotes?: ReadonlyArray<Pick<QuotedSnippet, 'label' | 'text'>>;
  attachments?: ReadonlyArray<RemoteAttachmentWireItem>;
  workspacePath?: string;
  agentType?: string;
  model?: string;
  effort?: string;
  permissionMode?: ComposerPermission;
  commandExtra?: Record<string, unknown>;
  mode?: 'send_prompt' | 'connect';
}

export interface RemoteLaunchPayloadCheckInput {
  workspacePath: string;
  hostGeneration?: string | null;
  agentType?: string;
  initialPrompt?: string;
  attachments?: ReadonlyArray<RemoteWireAttachment>;
  images?: ReadonlyArray<Pick<ComposerImageAttachment, 'sizeBytes' | 'dataBase64' | 'name'>>;
  model?: string;
  effort?: string;
  permissionMode?: ComposerPermission;
  isEn?: boolean;
}

export interface RemoteLaunchPayloadCheckResult {
  ok: boolean;
  errorCode?: 'attachment_too_large' | 'payload_too_large';
  errorMessage?: string;
}

export interface RemoteEnvelopeBudgetTracker {
  canFitBase64Bytes(name: string, mediaType: string, rawBytes: number): boolean;
  tryAppend(attachment: RemoteAttachmentWireItem): boolean;
}

const PLACEHOLDER_CLIENT_CMD_ID = '00000000-0000-0000-0000-000000000000';
const PLACEHOLDER_HUB_SESSION_ID = 'hub_000000000000';

function utf8ByteLength(value: string): number {
  return new Blob([value]).size;
}

export interface CanSteerRemoteDraftOptions {
  canSteer: boolean;
  prompt: string;
  isGoal?: boolean;
  queueIntent?: boolean;
  wasSlashCommand?: boolean;
}

export function canSteerRemoteDraft({
  canSteer,
  prompt,
  isGoal = false,
  queueIntent = false,
  wasSlashCommand = false,
}: CanSteerRemoteDraftOptions): boolean {
  if (!canSteer || isGoal || queueIntent || wasSlashCommand) return false;
  return !prompt.trimStart().startsWith('/');
}

export interface CanSteerQueuedEntryOptions {
  canSteer: boolean;
  prompt: string;
  queueIndex: number;
  queueHeadPaused?: boolean;
  entryState?: 'waiting' | 'sending' | 'failed';
  queueBusy?: boolean;
  currentTurnId?: string | null;
}

export function canSteerQueuedEntry({
  canSteer,
  prompt,
  queueIndex,
  queueHeadPaused = false,
  entryState,
  queueBusy = false,
  currentTurnId,
}: CanSteerQueuedEntryOptions): boolean {
  if (
    queueIndex !== 0 ||
    queueHeadPaused ||
    entryState !== 'waiting' ||
    queueBusy ||
    !currentTurnId
  ) {
    return false;
  }
  return canSteerRemoteDraft({
    canSteer,
    prompt,
    isGoal: isCodexGoalCommand(prompt),
    queueIntent: false,
  });
}

export function formatQuotedPrompt(
  rawBody: string,
  quotes?: ReadonlyArray<Pick<QuotedSnippet, 'label' | 'text'>>,
): string {
  const trimmedBody = rawBody.trim();
  if (!quotes || quotes.length === 0) return trimmedBody;
  const quoteBlocks = quotes.map((q) => `> **[${q.label}]**\n> ${q.text.replace(/\n/g, '\n> ')}`);
  if (trimmedBody.startsWith('/')) {
    return [trimmedBody, ...quoteBlocks].join('\n\n');
  }
  return [...quoteBlocks, trimmedBody].filter(Boolean).join('\n\n');
}

function serializeRemoteCommandEnvelope(
  clientCmdId: string,
  hubSessionId: string,
  hostGeneration: string | null,
  command: Record<string, unknown>,
): string {
  return JSON.stringify({
    client_cmd_id: clientCmdId,
    hub_session_id: hubSessionId,
    host_generation: hostGeneration,
    command,
  });
}

function isRemoteCommandOversized(
  clientCmdId: string,
  hubSessionId: string,
  hostGeneration: string | null,
  command: Record<string, unknown>,
  maxBytes = MAX_REMOTE_COMMAND_BYTES,
): boolean {
  return exceedsUtf8Bytes(
    serializeRemoteCommandEnvelope(clientCmdId, hubSessionId, hostGeneration, command),
    maxBytes,
  );
}

export function isLaunchWorkspaceOversized(params: {
  launchCmdId: string;
  firstId: string;
  hubSessionId: string;
  hostGeneration: string | null;
  command: Record<string, unknown>;
  initialPromptCommand: Record<string, unknown>;
  supportsAtomicInitialPrompt: boolean;
  hasFirstPrompt: boolean;
  maxBytes?: number;
}): boolean {
  const maxBytes = params.maxBytes ?? MAX_REMOTE_COMMAND_BYTES;
  if (isRemoteCommandOversized(params.launchCmdId, params.hubSessionId, params.hostGeneration, params.command, maxBytes)) {
    return true;
  }
  if (!params.supportsAtomicInitialPrompt && params.hasFirstPrompt) {
    return isRemoteCommandOversized(
      params.firstId,
      params.hubSessionId,
      params.hostGeneration,
      params.initialPromptCommand,
      maxBytes,
    );
  }
  return false;
}

function resolveEnvelopePermission(
  permissionMode?: ComposerPermission,
  commandExtra?: Record<string, unknown>,
): { permission_mode: string; sandbox: string; approval_policy: string } {
  if (permissionMode) return remotePermissionSettings(permissionMode);
  const raw = commandExtra?.permission_mode;
  if (isComposerPermission(raw)) return remotePermissionSettings(raw);
  if (typeof raw === 'string' && raw) {
    return { ...remotePermissionSettings(DEFAULT_PERMISSION), permission_mode: raw };
  }
  return remotePermissionSettings(DEFAULT_PERMISSION);
}

function buildRemoteEnvelopeCommand(
  params: RemoteCommandEnvelopeParams,
  attachmentsPlaceholder: RemoteAttachmentWireItem[] | undefined,
): Record<string, unknown> {
  const text = formatQuotedPrompt(params.promptText ?? '', params.quotes);
  const extra = params.commandExtra ?? {};
  const permissions = resolveEnvelopePermission(params.permissionMode, extra);
  const cleanModel = (params.model ?? (typeof extra.model === 'string' ? extra.model : '')).trim();
  const cleanEffort = (params.effort ?? (typeof extra.effort === 'string' ? extra.effort : '')).trim();

  if (params.mode === 'connect') {
    const workspacePath = params.workspacePath ?? (typeof extra.workspace_path === 'string' ? extra.workspace_path : '');
    const rawAgent = params.agentType ?? (typeof extra.agent_type === 'string' ? extra.agent_type : '');
    const explicitAgent = rawAgent && rawAgent !== 'auto' ? rawAgent : undefined;
    const firstPrompt =
      text || attachmentsPlaceholder
        ? {
            text,
            ...(attachmentsPlaceholder ? { attachments: attachmentsPlaceholder } : {}),
            ...(cleanModel ? { model: cleanModel } : {}),
            ...(cleanEffort ? { effort: cleanEffort } : {}),
            permission_mode: permissions.permission_mode,
          }
        : undefined;
    return {
      action: 'connect',
      mode: 'create',
      workspace_path: workspacePath,
      ...permissions,
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(explicitAgent ? { agent_type: explicitAgent } : {}),
      ...(firstPrompt ? { initial_prompt: firstPrompt } : {}),
    };
  }

  return {
    action: 'send_prompt',
    text,
    acquire_control: true,
    ...extra,
    permission_mode: permissions.permission_mode,
    ...(cleanModel ? { model: cleanModel } : {}),
    ...(cleanEffort ? { effort: cleanEffort } : {}),
    ...(attachmentsPlaceholder ? { attachments: attachmentsPlaceholder } : {}),
  };
}

function base64AttachmentWireItemUtf8Bytes(name: string, mediaType: string, dataLength: number): number {
  const shell = JSON.stringify({
    name,
    media_type: mediaType,
    encoding: 'base64',
    data: '',
  });
  return utf8ByteLength(shell) + dataLength;
}

function attachmentWireItemUtf8Bytes(att: RemoteAttachmentWireItem): number {
  if (att.encoding === 'base64') {
    return base64AttachmentWireItemUtf8Bytes(att.name, att.media_type, att.data.length);
  }
  return utf8ByteLength(JSON.stringify(att));
}

function measureEnvelopeWithAttachmentsShell(params: RemoteCommandEnvelopeParams, includeAttachmentsField: boolean): number {
  const command = buildRemoteEnvelopeCommand(params, includeAttachmentsField ? [] : undefined);
  const shell = serializeRemoteCommandEnvelope(
    params.clientCmdId ?? PLACEHOLDER_CLIENT_CMD_ID,
    params.hubSessionId ?? PLACEHOLDER_HUB_SESSION_ID,
    params.hostGeneration ?? null,
    command,
  );
  return utf8ByteLength(shell);
}

/**
 * Computes exact UTF-8 byte size of the serialized remote command JSON envelope
 * (`client_cmd_id`, `hub_session_id`, `host_generation`, `command`) without
 * re-stringifying multi-MiB base64 buffers.
 */
export function estimateRemoteCommandEnvelopeBytes(params: RemoteCommandEnvelopeParams): number {
  const attachments = params.attachments && params.attachments.length > 0 ? params.attachments : undefined;
  let total = measureEnvelopeWithAttachmentsShell(params, Boolean(attachments));
  if (attachments) {
    for (let i = 0; i < attachments.length; i += 1) {
      total += attachmentWireItemUtf8Bytes(attachments[i]!) + (i > 0 ? 1 : 0);
    }
  }
  return total;
}

export function exceedsRemoteCommandBudget(
  params: RemoteCommandEnvelopeParams,
  maxBytes = MAX_REMOTE_COMMAND_BYTES,
): boolean {
  return estimateRemoteCommandEnvelopeBytes(params) > maxBytes;
}

/**
 * Stateful incremental envelope budget tracker for multi-file batches.
 * Serializes the prompt/quote/metadata shell once and accumulates each attachment in O(1) for base64.
 */
export function createRemoteEnvelopeBudgetTracker(
  params: RemoteCommandEnvelopeParams,
  maxBytes = MAX_REMOTE_COMMAND_BYTES,
): RemoteEnvelopeBudgetTracker {
  const baseWithField = measureEnvelopeWithAttachmentsShell(params, true);
  let count = 0;
  let totalBytes = baseWithField;
  if (params.attachments) {
    for (const att of params.attachments) {
      totalBytes += attachmentWireItemUtf8Bytes(att) + (count > 0 ? 1 : 0);
      count += 1;
    }
  }
  return {
    canFitBase64Bytes(name: string, mediaType: string, rawBytes: number): boolean {
      const base64Length = 4 * Math.ceil(Math.max(0, rawBytes) / 3);
      const nextBytes = totalBytes + base64AttachmentWireItemUtf8Bytes(name, mediaType, base64Length) + (count > 0 ? 1 : 0);
      return nextBytes <= maxBytes;
    },
    tryAppend(attachment: RemoteAttachmentWireItem): boolean {
      const nextBytes = totalBytes + attachmentWireItemUtf8Bytes(attachment) + (count > 0 ? 1 : 0);
      if (nextBytes > maxBytes) return false;
      totalBytes = nextBytes;
      count += 1;
      return true;
    },
  };
}

export function estimateBase64DecodedBytes(base64: string): number {
  const len = base64.length;
  if (len === 0) return 0;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

export function validateRemoteLaunchPayload(input: RemoteLaunchPayloadCheckInput): RemoteLaunchPayloadCheckResult {
  const isEn = Boolean(input.isEn);
  if (input.images) {
    for (const img of input.images) {
      const decodedBytes =
        typeof img.sizeBytes === 'number' && Number.isFinite(img.sizeBytes)
          ? img.sizeBytes
          : estimateBase64DecodedBytes(img.dataBase64);
      if (decodedBytes > MAX_REMOTE_ATTACHMENT_BYTES) {
        return {
          ok: false,
          errorCode: 'attachment_too_large',
          errorMessage: isEn ? REMOTE_ATTACHMENT_TOO_LARGE_EN : REMOTE_ATTACHMENT_TOO_LARGE_ZH,
        };
      }
    }
  }
  const attachments = input.attachments && input.attachments.length > 0 ? input.attachments : undefined;
  if (attachments) {
    for (const att of attachments) {
      if (estimateBase64DecodedBytes(att.data) > MAX_REMOTE_ATTACHMENT_BYTES) {
        return {
          ok: false,
          errorCode: 'attachment_too_large',
          errorMessage: isEn ? REMOTE_ATTACHMENT_TOO_LARGE_EN : REMOTE_ATTACHMENT_TOO_LARGE_ZH,
        };
      }
    }
  }
  if (
    exceedsRemoteCommandBudget(
      {
        mode: 'connect',
        workspacePath: input.workspacePath,
        hostGeneration: input.hostGeneration ?? null,
        agentType: input.agentType,
        promptText: input.initialPrompt ?? '',
        attachments,
        model: input.model,
        effort: input.effort,
        permissionMode: input.permissionMode,
      },
      MAX_REMOTE_COMMAND_BYTES,
    )
  ) {
    return {
      ok: false,
      errorCode: 'payload_too_large',
      errorMessage: isEn ? REMOTE_PAYLOAD_TOO_LARGE_EN : REMOTE_PAYLOAD_TOO_LARGE_ZH,
    };
  }
  return { ok: true };
}

export function shouldClearSubmittedDraft(currentDraft: string, submittedSnapshot: string): boolean {
  return currentDraft === submittedSnapshot;
}

export function clearAcceptedLocalDraft(
  submittedScopeKey: string,
  submittedDraft: string,
  currentScopeKey: string,
  composerTextRef: MutableRefObject<string>,
): void {
  if (currentScopeKey === submittedScopeKey) {
    if (shouldClearSubmittedDraft(composerTextRef.current, submittedDraft)) {
      composerTextRef.current = '';
      writeSessionDraft(submittedScopeKey, '');
    }
    return;
  }
  if (shouldClearSubmittedDraft(readSessionDraft(submittedScopeKey), submittedDraft)) {
    writeSessionDraft(submittedScopeKey, '');
  }
}

export function clearSubmittedComposerText(params: {
  submittedScopeKey: string;
  submittedDraft: string;
  currentScopeKey: string;
  composerTextRef: MutableRefObject<string>;
  setComposerText: (next: string) => void;
  resetIme?: () => void;
}): void {
  const { submittedScopeKey, submittedDraft, currentScopeKey, composerTextRef, setComposerText, resetIme } = params;
  const clearLiveText = currentScopeKey === submittedScopeKey
    && shouldClearSubmittedDraft(composerTextRef.current, submittedDraft);
  clearAcceptedLocalDraft(submittedScopeKey, submittedDraft, currentScopeKey, composerTextRef);
  if (clearLiveText) {
    resetIme?.();
    setComposerText('');
  }
}

export function preflightRemoteLaunch(params: {
  runner: RemoteRunnerInfo;
  workspacePath: string;
  agentType: string;
  text: string;
  quotes: ReadonlyArray<QuotedSnippet>;
  images: ReadonlyArray<ComposerImageAttachment>;
  model?: string;
  effort?: string;
  permissionMode?: ComposerPermission;
  isEn: boolean;
}):
  | { ok: true; initialPrompt: string; attachments: RemoteWireAttachment[] }
  | { ok: false; errorMessage: string } {
  const { runner, workspacePath, agentType, text, quotes, images, model, effort, permissionMode, isEn } = params;
  const initialPrompt = formatQuotedPrompt(text, quotes);
  if (Boolean(runner.codexGoal && agentType === 'codex') && isCodexGoalCommand(text)) {
    const objective = text.trim().slice('/goal'.length).trim();
    if (!objective || /^(pause|resume|clear|edit)(?:\s|$)/u.test(objective) || images.length || quotes.length) {
      return {
        ok: false,
        errorMessage: isEn
          ? 'Start a goal with /goal <objective>. Send context in a separate message.'
          : '用 /goal 加目标描述来启动，图片和引用请单独发送',
      };
    }
  }
  const attachments: RemoteWireAttachment[] = images.map((image) => ({
    name: image.name,
    media_type: image.mediaType,
    encoding: 'base64' as const,
    data: image.dataBase64,
  }));
  const check = validateRemoteLaunchPayload({
    workspacePath: resolveWireWorkspaceId(workspacePath, runner),
    hostGeneration: runner.hostGeneration,
    agentType,
    initialPrompt,
    attachments,
    images,
    model,
    effort,
    permissionMode,
    isEn,
  });
  if (!check.ok) {
    return {
      ok: false,
      errorMessage: check.errorMessage ?? (isEn ? REMOTE_PAYLOAD_TOO_LARGE_EN : REMOTE_PAYLOAD_TOO_LARGE_ZH),
    };
  }
  return { ok: true, initialPrompt, attachments };
}

export function resolveRemoteLaunchReservedSlashCommandIds(params: {
  activeRemoteLaunch: RemoteLaunchTarget | null;
  activeRemoteAgentId: string;
  runner?: Pick<RemoteRunnerInfo, 'codexGoal'> | null;
  agentHub?: Pick<AgentHubGlobalStore, 'activeSession' | 'activeNativeCommands'>;
}): ReadonlySet<string> | undefined {
  const { activeRemoteLaunch, activeRemoteAgentId, runner, agentHub } = params;
  if (!activeRemoteLaunch) return undefined;
  const remoteNativeCommands =
    agentHub?.activeSession?.runnerId === activeRemoteLaunch.runnerId
    && agentHub.activeSession.agent === activeRemoteAgentId
      ? agentHub.activeNativeCommands
      : undefined;
  return buildRemoteReservedSlashCommandIds(
    Boolean(runner?.codexGoal && activeRemoteAgentId === 'codex'),
    remoteNativeCommands,
  );
}

export function submitRemoteWorkspaceLaunch(params: {
  activeRemoteLaunch: RemoteLaunchTarget;
  activeRemoteAgentId: string;
  agentHub?: AgentHubGlobalStore;
  desktop: boolean;
  isPlatformGateway?: boolean;
  isEn: boolean;
  store: Pick<
    OsmatProductStore,
    'quotes' | 'pushToast' | 'setComposerText' | 'clearQuotes' | 'clearImageAttachments' | 'removeImageAttachment'
  > & Partial<Pick<OsmatProductStore, 'commands'>>;
  composerText: string;
  alreadyExpanded?: boolean;
  composerTextRef: MutableRefObject<string>;
  draftScopeKey: string;
  draftScopeKeyRef?: MutableRefObject<string>;
  attachedImages: ReadonlyArray<ComposerImageAttachment>;
  remoteModelId: string;
  effectiveRemoteEffort: string;
  remotePermissionMode: ComposerPermission;
  launchingRemoteRef: MutableRefObject<boolean>;
  setLaunchingRemote: (next: boolean) => void;
  setOpenMenu: (menu: 'remote-agent' | 'workspace') => void;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
}): void {
  const {
    activeRemoteLaunch, activeRemoteAgentId, agentHub, desktop, isPlatformGateway = false, isEn, store, composerText,
    alreadyExpanded = false, composerTextRef, draftScopeKey, draftScopeKeyRef, attachedImages, remoteModelId,
    effectiveRemoteEffort, remotePermissionMode, launchingRemoteRef, setLaunchingRemote, setOpenMenu, onOpenRemoteSession,
  } = params;
  if (launchingRemoteRef.current) return;
  const runner = agentHub?.runners.find((r) => r.id === activeRemoteLaunch.runnerId);
  if (!agentHub?.configured || !runner?.online) {
    store.pushToast(
      isPlatformGateway
        ? (isEn
            ? 'Target workstation is offline; pick another online workstation or pair a computer in Settings.'
            : '目标工作站当前离线，请切换其他在线工作站或在设置中绑定电脑设备')
        : (isEn
            ? 'Target workstation is offline; pick another or switch to local.'
            : '目标工作站当前离线，请切换其他工作站或切回本机创建'),
    );
    return;
  }
  if (!resolveRunnerRemoteAgents(runner, { excludeOsmat: desktop && runner.localDirect }).some((choice) => choice.id === activeRemoteAgentId)) {
    store.pushToast(isEn ? 'This agent is unavailable. Choose another agent.' : '当前 Agent 暂不可用，请重新选择。');
    setOpenMenu('remote-agent');
    return;
  }
  if (!activeRemoteLaunch.workspacePath) {
    setOpenMenu('workspace');
    return;
  }
  const reservedSlashCommandIds = resolveRemoteLaunchReservedSlashCommandIds({
    activeRemoteLaunch,
    activeRemoteAgentId,
    runner,
    agentHub,
  });
  const expandedText = !alreadyExpanded && composerText.trim()
    ? expandSlashCommandPrompt(composerText, store.commands ?? [], reservedSlashCommandIds).text
    : composerText;
  const preflight = preflightRemoteLaunch({
    runner,
    workspacePath: activeRemoteLaunch.workspacePath,
    agentType: activeRemoteAgentId,
    text: expandedText,
    quotes: store.quotes,
    images: attachedImages,
    model: remoteModelId || undefined,
    effort: effectiveRemoteEffort || undefined,
    permissionMode: remotePermissionMode,
    isEn,
  });
  if (!preflight.ok) {
    store.pushToast(preflight.errorMessage);
    return;
  }
  const submittedDraft = composerTextRef.current;
  const submittedScopeKey = draftScopeKey;
  const submittedScopeSessionId = submittedScopeKey.startsWith('local:')
    ? (submittedScopeKey.slice(6) === 'welcome' ? '' : submittedScopeKey.slice(6))
    : '';
  const submittedQuoteIds = store.quotes.map((q) => q.id);
  const submittedImageIds = attachedImages.map((img) => img.id);
  let cleared = false;
  const clearSubmittedInputs = () => {
    if (cleared) return;
    cleared = true;
    const currentScopeKey = draftScopeKeyRef?.current ?? submittedScopeKey;
    const clearLiveText = currentScopeKey === submittedScopeKey
      && shouldClearSubmittedDraft(composerTextRef.current, submittedDraft);
    clearAcceptedLocalDraft(submittedScopeKey, submittedDraft, currentScopeKey, composerTextRef);
    if (clearLiveText) store.setComposerText('');
    if (submittedQuoteIds.length > 0) store.clearQuotes(submittedScopeSessionId, submittedQuoteIds);
    if (submittedImageIds.length > 0) {
      if (store.clearImageAttachments) store.clearImageAttachments(submittedScopeSessionId, submittedImageIds);
      else if (currentScopeKey === submittedScopeKey) {
        for (const id of submittedImageIds) store.removeImageAttachment?.(id);
      }
    }
  };
  launchingRemoteRef.current = true;
  setLaunchingRemote(true);
  void Promise.resolve()
    .then(() =>
      agentHub.launchWorkspaceSession(runner, activeRemoteLaunch.workspacePath, activeRemoteLaunch.label, {
        agentType: activeRemoteAgentId,
        onOpen: (runnerId, hubId) => {
          (onOpenRemoteSession ?? agentHub.selectRemoteSession)(runnerId, hubId);
        },
        onPromptDispatched: clearSubmittedInputs,
        initialPrompt: preflight.initialPrompt,
        attachments: preflight.attachments,
        ...(remoteModelId ? { model: remoteModelId } : {}),
        ...(effectiveRemoteEffort ? { effort: effectiveRemoteEffort } : {}),
        permissionMode: remotePermissionMode,
      }),
    )
    .catch((error: Error) => store.pushToast(error.message))
    .finally(() => {
      launchingRemoteRef.current = false;
      setLaunchingRemote(false);
    });
}

export function resolveComposerWorkspaceInfo(
  activeSession: OsmatProductStore['activeSession'],
  selectedWorkspacePath: string,
): { currentWsPath: string; currentWsLabel: string } {
  let currentWsPath = '';
  if (activeSession?.workspacePath) {
    const raw = activeSession.workspacePath.trim();
    currentWsPath = raw === '.' ? '' : raw;
  } else if (!activeSession || activeSession.workspaceLabel !== '') {
    const raw = (selectedWorkspacePath || '').trim();
    currentWsPath = raw === '.' ? '' : raw;
  }
  let currentWsLabel = '';
  if (!currentWsPath) {
    const saved = (activeSession?.workspaceLabel ?? '').trim();
    currentWsLabel = saved === '.' ? '' : saved;
  } else {
    const leaf = currentWsPath.split(/[/\\]/).filter(Boolean).pop() ?? '';
    currentWsLabel = leaf === '.' ? '' : leaf;
  }
  return { currentWsPath, currentWsLabel };
}

export function submitMidRunPrompt(params: {
  rawText: string;
  alternate?: boolean;
  alreadyExpanded?: boolean;
  runningSend?: RunningSendMode;
  locale: string;
  store: OsmatProductStore;
  attachedImages: ComposerImageAttachment[];
  composerTextRef: MutableRefObject<string>;
  draftScopeKey: string;
  draftScopeKeyRef: MutableRefObject<string>;
  activeModel?: DocumentSubmitModelLike | null;
  docPreflightRef?: MutableRefObject<boolean>;
  extractFetchImpl?: DocumentExtractFetchFn;
}): void {
  const {
    rawText, alternate = false, alreadyExpanded = false, runningSend, locale, store,
    attachedImages, composerTextRef, draftScopeKey, draftScopeKeyRef,
    activeModel, docPreflightRef, extractFetchImpl,
  } = params;
  const trimmed = rawText.trim();
  const text = trimmed ? (alreadyExpanded ? trimmed : expandSlashCommandPrompt(trimmed, store.commands ?? []).text) : '';
  const activeSid = store.activeSession?.sessionId;
  const fullText = formatQuotedPrompt(text, store.quotes);
  const queuedImgs = attachedImages.length > 0
    ? attachedImages.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64, name: img.name }))
    : undefined;
  const submittedDraft = composerTextRef.current;
  const submittedScopeKey = draftScopeKey;
  const submittedSessionId = activeSid ?? '';
  const submittedQuoteIds = store.quotes.map((q) => q.id);
  const submittedImageIds = attachedImages.map((img) => img.id);
  const documents = store.attachedDocuments ?? [];
  runWithDocumentSubmitPreflight({
    documents,
    activeModel,
    connectionMode: store.connectionMode,
    isEn: locale === 'en',
    inFlightRef: docPreflightRef,
    scopeKey: submittedScopeKey,
    scopeKeyRef: draftScopeKeyRef,
    fetchImpl: extractFetchImpl,
    onError: store.pushToast,
    onReady: (resolvedDocuments) => {
      const queuedDocs = resolvedDocuments?.length
        ? resolvedDocuments
        : documents.length
          ? documents.map(({ mediaType, dataBase64, name, extractedText }) => ({ mediaType, dataBase64, name, extractedText }))
          : undefined;
      const clearSubmitted = () => {
        const clearLiveText = draftScopeKeyRef.current === submittedScopeKey
          && shouldClearSubmittedDraft(composerTextRef.current, submittedDraft);
        clearAcceptedLocalDraft(submittedScopeKey, submittedDraft, draftScopeKeyRef.current, composerTextRef);
        if (clearLiveText) store.setComposerText('');
        if (submittedQuoteIds.length > 0) store.clearQuotes(submittedSessionId, submittedQuoteIds);
        if (submittedImageIds.length > 0) store.clearImageAttachments?.(submittedSessionId, submittedImageIds);
        if (queuedDocs) store.clearDocumentAttachments?.(submittedSessionId, documents.map(doc => doc.id));
      };
      if (runningSendIntent(runningSend, alternate) === 'queue') {
        if (queuedDocs) store.enqueuePrompt(fullText, activeSid, queuedImgs, queuedDocs);
        else store.enqueuePrompt(fullText, activeSid, queuedImgs);
        clearSubmitted();
        store.pushToast(locale === 'en' ? 'Queued for next turn' : '已排入下一轮自动发送');
      } else {
        void store.steerActiveRun(fullText, queuedImgs, { targetSessionId: activeSid, onAccepted: clearSubmitted, ...(queuedDocs ? { documents: queuedDocs } : {}) });
      }
    },
  });
}
