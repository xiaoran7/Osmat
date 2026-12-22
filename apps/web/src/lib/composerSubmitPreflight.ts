/**
 * Osmat — Pure Composer Submit Preflight & Draft Snapshot Helpers (`composerSubmitPreflight.ts`).
 * Extracted from `OsmatRemoteComposer.tsx` and `productRunActions.ts` to keep single-file line counts
 * well below the 800-line ceiling while guaranteeing transactional Welcome submit validation.
 * Author: Tanner
 */
import { MAX_REMOTE_ATTACHMENT_BYTES, MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import { DEFAULT_PERMISSION, remotePermissionSettings, type ComposerPermission } from './composerPermissions';
import { isCodexGoalCommand } from './agentSlashCommands';
import { resolveWireWorkspaceId } from './agenthubSessionTree';
import type { RemoteRunnerInfo } from './agenthubRemoteClient';
import type { ComposerImageAttachment, QuotedSnippet } from '../types/product';

export const REMOTE_PAYLOAD_TOO_LARGE_ZH = '远端单条消息的附件总量过大，请移除部分附件后重试';
export const REMOTE_PAYLOAD_TOO_LARGE_EN =
  'Remote message payload exceeds the 10 MiB limit. Remove some attachments and try again.';
export const REMOTE_ATTACHMENT_TOO_LARGE_ZH = '远端单张图片不能超过 6 MiB，请移除超大图片后重试';
export const REMOTE_ATTACHMENT_TOO_LARGE_EN =
  'Remote images must be 6 MiB or smaller per file. Remove oversized images and try again.';

export interface RemoteWireAttachment {
  name: string;
  media_type: string;
  encoding: 'base64';
  data: string;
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

export function exceedsUtf8Bytes(payload: string, maxBytes = MAX_REMOTE_COMMAND_BYTES): boolean {
  return payload.length > maxBytes || (payload.length > maxBytes / 3 && new Blob([payload]).size > maxBytes);
}

export function isRemoteCommandOversized(
  clientCmdId: string,
  hubSessionId: string,
  hostGeneration: string | null,
  command: Record<string, unknown>,
  maxBytes = MAX_REMOTE_COMMAND_BYTES,
): boolean {
  const payload = JSON.stringify({
    client_cmd_id: clientCmdId,
    hub_session_id: hubSessionId,
    host_generation: hostGeneration,
    command,
  });
  return exceedsUtf8Bytes(payload, maxBytes);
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

  const cleanPrompt = input.initialPrompt?.trim() ?? '';
  const cleanModel = input.model?.trim() ?? '';
  const cleanEffort = input.effort?.trim() ?? '';
  const permissions = remotePermissionSettings(input.permissionMode ?? DEFAULT_PERMISSION);
  const explicitAgent = input.agentType && input.agentType !== 'auto' ? input.agentType : undefined;
  const firstPrompt =
    cleanPrompt || attachments
      ? {
          text: cleanPrompt,
          ...(attachments ? { attachments } : {}),
          ...(cleanModel ? { model: cleanModel } : {}),
          ...(cleanEffort ? { effort: cleanEffort } : {}),
          permission_mode: permissions.permission_mode,
        }
      : undefined;

  const command: Record<string, unknown> = {
    action: 'connect',
    mode: 'create',
    workspace_path: input.workspacePath,
    ...permissions,
    ...(cleanModel ? { model: cleanModel } : {}),
    ...(explicitAgent ? { agent_type: explicitAgent } : {}),
    ...(firstPrompt ? { initial_prompt: firstPrompt } : {}),
  };

  if (
    isRemoteCommandOversized(
      '00000000-0000-0000-0000-000000000000',
      'hub_000000000000',
      input.hostGeneration ?? null,
      command,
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

export function formatQuotedPrompt(rawBody: string, quotes: ReadonlyArray<QuotedSnippet>): string {
  const quotePrefix =
    quotes.length > 0
      ? `${quotes.map((q) => `> **[${q.label}]**\n> ${q.text.replace(/\n/g, '\n> ')}`).join('\n\n')}\n\n`
      : '';
  return `${quotePrefix}${rawBody}`.trim();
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
  const quotePrefix = quotes.map((quote) => `> **[${quote.label}]**\n> ${quote.text.replace(/\n/g, '\n> ')}`);
  const initialPrompt = [...quotePrefix, text.trim()].filter(Boolean).join('\n\n');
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
