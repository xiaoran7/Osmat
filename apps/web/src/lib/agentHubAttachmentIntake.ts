/**
 * Osmat — AgentHub Remote Attachment Intake Helpers (`agentHubAttachmentIntake.ts`).
 * Pure file-size validation, UTF-8/Base64 encoding, and serialized envelope-budgeted
 * attachment enqueueing extracted from `AgentHubComposer.tsx` for single-file hygiene.
 * Author: Tanner
 */
import { MAX_REMOTE_ATTACHMENT_BYTES, MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import type { RemoteSessionInfo } from './agenthubRemoteClient';
import {
  createRemoteEnvelopeBudgetTracker,
  inferImageMediaType,
  type SerializedAttachmentQueue,
} from './composerAttachmentIntake';
import type { SendRemotePromptOptions } from '../state/useAgentHubActions';
import { isTextAttachment } from '../components/ComposerAuxiliaryBars';

export type RemoteAttachmentPayload = NonNullable<SendRemotePromptOptions['attachments']>[number];
export type RemoteAttachmentSizeStatus = 'ok' | 'empty' | 'too_large';

export function validateRemoteAttachmentSize(size: number): RemoteAttachmentSizeStatus {
  if (!Number.isFinite(size) || size <= 0) return 'empty';
  if (size > MAX_REMOTE_ATTACHMENT_BYTES) return 'too_large';
  return 'ok';
}

export async function readFileAsRemoteAttachment(file: File): Promise<RemoteAttachmentPayload | null> {
  if (validateRemoteAttachmentSize(file.size) !== 'ok') return null;
  const name = file.name || 'attachment';
  const media_type = inferImageMediaType(file) ?? (file.type || 'application/octet-stream');
  if (file.size <= 64 * 1024 && isTextAttachment(file)) {
    const bytes = await file.arrayBuffer().catch(() => null);
    if (!bytes) return null;
    try {
      const data = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      if (!data.includes('\0')) return { name, media_type, encoding: 'utf8', data };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      if (comma < 0) {
        resolve(null);
        return;
      }
      resolve({
        name,
        media_type,
        encoding: 'base64',
        data: result.slice(comma + 1),
      });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export interface EnqueueAgentHubAttachmentsOptions {
  queue: SerializedAttachmentQueue;
  getAttachments: () => RemoteAttachmentPayload[];
  getPromptDraft: () => string;
  commitAttachments: (next: RemoteAttachmentPayload[]) => void;
  session: Pick<RemoteSessionInfo, 'hubSessionId' | 'hostGeneration'>;
  commandExtra?: Record<string, unknown>;
  expectedScopeKey?: string;
  getCurrentScopeKey?: () => string;
  isEn: boolean;
  onToast?: (message: string) => void;
  readFile?: (file: File) => Promise<RemoteAttachmentPayload | null>;
}

export function enqueueAgentHubAttachments(
  files: FileList | File[],
  options: EnqueueAgentHubAttachmentsOptions,
): Promise<boolean> {
  const batch = Array.from(files);
  if (batch.length === 0) return Promise.resolve(false);
  const isScopeStale = () =>
    options.expectedScopeKey !== undefined &&
    options.getCurrentScopeKey !== undefined &&
    options.getCurrentScopeKey() !== options.expectedScopeKey;

  return options.queue.enqueue(async () => {
    if (isScopeStale()) return false;
    const currentAttachments = options.getAttachments();
    const currentDraft = options.getPromptDraft();
    const reader = options.readFile ?? readFileAsRemoteAttachment;
    const promptText = currentDraft.trim() || (options.isEn ? 'Inspect the attached file(s).' : '请查看附件内容。');
    const budgetTracker = createRemoteEnvelopeBudgetTracker(
      {
        hubSessionId: options.session.hubSessionId,
        hostGeneration: options.session.hostGeneration ?? null,
        promptText,
        attachments: currentAttachments,
        commandExtra: options.commandExtra,
        mode: 'send_prompt',
      },
      MAX_REMOTE_COMMAND_BYTES,
    );
    const next: RemoteAttachmentPayload[] = [];
    for (const file of batch) {
      if (isScopeStale()) return false;
      if (file.size > MAX_REMOTE_ATTACHMENT_BYTES) {
        options.onToast?.(options.isEn ? `${file.name} exceeds 6 MiB. No files added.` : `${file.name} 超过 6 MiB，本次选择未添加`);
        return false;
      }
      const parsed = await reader(file);
      if (isScopeStale()) return false;
      if (!parsed) {
        options.onToast?.(options.isEn ? `Cannot read ${file.name}. No files added.` : `${file.name} 为空或无法读取，本次选择未添加`);
        return false;
      }
      if (!budgetTracker.tryAppend(parsed)) {
        options.onToast?.(options.isEn ? 'Message and attachments exceed 10 MiB. No files added.' : '消息与附件合计超过 10 MiB，本次选择未添加');
        return false;
      }
      next.push(parsed);
    }
    if (isScopeStale()) return false;
    if (next.length > 0) {
      options.commitAttachments(next);
      return true;
    }
    return false;
  });
}
