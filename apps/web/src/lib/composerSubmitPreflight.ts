/**
 * Osmat — Unified Composer Submit Preflight, Remote 10 MiB Envelope Budget & Draft Helpers (`composerSubmitPreflight.ts`).
 * Single source of truth for remote command envelope sizing (`connect` and `send_prompt`),
 * reusing `exceedsUtf8Bytes` from `agenthubRemoteClient.ts` and O(1) base64 byte accounting.
 * Author: Tanner
 */
import type { MutableRefObject } from 'react';
import { expandSlashCommandPrompt } from '@osmat/harness';
import { MAX_REMOTE_ATTACHMENT_BYTES, MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import { DEFAULT_PERMISSION, remotePermissionSettings, type ComposerPermission } from './composerPermissions';
import { buildRemoteReservedSlashCommandIds, isCodexGoalCommand } from './agentSlashCommands';
import { resolveWireWorkspaceId } from './agenthubSessionTree';
import { resolveRunnerRemoteAgents } from './agenthubWorkspaceFormat';
import { exceedsUtf8Bytes, type RemoteRunnerInfo } from './agenthubRemoteClient';
import { readSessionDraft, writeSessionDraft } from '../utils/experienceContinuity';
import type { RemoteLaunchTarget } from '../components/ComposerRemoteTargetPicker';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { ComposerImageAttachment, OsmatProductStore, QuotedSnippet } from '../types/product';

export const REMOTE_PAYLOAD_TOO_LARGE_ZH = '远端单条消息的附件总量过大，请移除部分附件后重试';
export const REMOTE_PAYLOAD_TOO_LARGE_EN =
  'Remote message payload exceeds the 10 MiB limit. Remove some attachments and try again.';
export const REMOTE_ATTACHMENT_TOO_LARGE_ZH = '远端单张图片不能超过 6 MiB，请移除超大图片后重试';
export const REMOTE_ATTACHMENT_TOO_LARGE_EN =
  'Remote images must be 6 MiB or smaller per file. Remove oversized images and try again.';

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

export function formatQuotedPrompt(
  rawBody: string,
  quotes?: ReadonlyArray<Pick<QuotedSnippet, 'label' | 'text'>>,
): string {
  if (!quotes || quotes.length === 0) return rawBody.trim();
  const quotePrefix = quotes.map((q) => `> **[${q.label}]**\n> ${q.text.replace(/\n/g, '\n> ')}`);
  return [...quotePrefix, rawBody.trim()].filter(Boolean).join('\n\n');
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
  if (raw === 'strict' || raw === 'auto' || raw === 'bypassPermissions') return remotePermissionSettings(raw);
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

function estimateBase64DecodedBytes(base64: string): number {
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
    composerTextRef, draftScopeKey, draftScopeKeyRef, attachedImages, remoteModelId, effectiveRemoteEffort,
    remotePermissionMode, launchingRemoteRef, setLaunchingRemote, setOpenMenu, onOpenRemoteSession,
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
  const remoteNativeCommands =
    agentHub?.activeSession?.runnerId === activeRemoteLaunch.runnerId
    && agentHub.activeSession.agent === activeRemoteAgentId
      ? agentHub.activeNativeCommands
      : undefined;
  const reservedSlashCommandIds = buildRemoteReservedSlashCommandIds(
    Boolean(runner.codexGoal && activeRemoteAgentId === 'codex'),
    remoteNativeCommands,
  );
  const expandedText = composerText.trim()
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
