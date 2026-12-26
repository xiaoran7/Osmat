/**
 * Osmat — AgentHub Remote Attachment Intake Helpers (`agentHubAttachmentIntake.ts`).
 * Pure file-size validation, UTF-8/Base64 encoding, and serialized envelope-budgeted
 * attachment enqueueing extracted from `AgentHubComposer.tsx` for single-file hygiene.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { MAX_REMOTE_ATTACHMENT_BYTES, MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import type { RemoteSessionInfo } from './agenthubRemoteClient';
import {
  createRemoteEnvelopeBudgetTracker,
  exceedsRemoteCommandBudget,
  inferImageMediaType,
  type SerializedAttachmentQueue,
} from './composerAttachmentIntake';
import type { SendRemotePromptOptions } from '../state/useAgentHubActions';
import { isTextAttachment } from '../components/ComposerAuxiliaryBars';

const MAX_UTF8_TEXT_ATTACHMENT_BYTES = 64 * 1024;

export type RemoteAttachmentPayload = NonNullable<SendRemotePromptOptions['attachments']>[number];
export type RemoteAttachmentSizeStatus = 'ok' | 'empty' | 'too_large';

function remoteAttachmentBudgetOverflowToast(isEn: boolean): string {
  return isEn
    ? 'Message and attachments exceed 10 MiB. No files added.'
    : '消息与附件合计超过 10 MiB，本次选择未添加';
}

export function validateRemoteAttachmentSize(size: number): RemoteAttachmentSizeStatus {
  if (!Number.isFinite(size) || size <= 0) return 'empty';
  if (size > MAX_REMOTE_ATTACHMENT_BYTES) return 'too_large';
  return 'ok';
}

export async function readFileAsRemoteAttachment(file: File): Promise<RemoteAttachmentPayload | null> {
  if (validateRemoteAttachmentSize(file.size) !== 'ok') return null;
  const name = file.name || 'attachment';
  const media_type = inferImageMediaType(file) ?? (file.type || 'application/octet-stream');
  if (file.size <= MAX_UTF8_TEXT_ATTACHMENT_BYTES && isTextAttachment(file)) {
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

function resolveRemoteAttachmentPromptText(promptDraft: string, isEn: boolean): string {
  return promptDraft.trim() || (isEn ? 'Inspect the attached file(s).' : '请查看附件内容。');
}

export interface CommitAgentHubAttachmentsOptions {
  attachmentsRef: MutableRefObject<RemoteAttachmentPayload[]>;
  setAttachments: Dispatch<SetStateAction<RemoteAttachmentPayload[]>>;
  incoming: RemoteAttachmentPayload[];
  getPromptDraft: () => string;
  session: Pick<RemoteSessionInfo, 'hubSessionId' | 'hostGeneration'>;
  commandExtra?: Record<string, unknown>;
  isEn: boolean;
  onToast?: (message: string) => void;
  onCommitted?: () => void;
  isScopeStale?: () => boolean;
}

/**
 * Commits incoming remote attachments while re-validating against the live staged attachment array
 * inside the React state updater. Side effects (`onToast`, `onCommitted`, ref reconciliation for
 * deferred updaters) are always executed outside the state updater / React render body.
 */
export function commitAgentHubAttachmentsWithBudget(options: CommitAgentHubAttachmentsOptions): boolean {
  const {
    attachmentsRef,
    setAttachments,
    incoming,
    getPromptDraft,
    session,
    commandExtra,
    isEn,
    onToast,
    onCommitted,
    isScopeStale,
  } = options;
  if (incoming.length === 0 || isScopeStale?.()) return false;
  const fitsEnvelope = (staged: ReadonlyArray<RemoteAttachmentPayload>): boolean =>
    !exceedsRemoteCommandBudget(
      {
        hubSessionId: session.hubSessionId,
        hostGeneration: session.hostGeneration ?? null,
        promptText: resolveRemoteAttachmentPromptText(getPromptDraft(), isEn),
        attachments: [...staged, ...incoming],
        commandExtra,
        mode: 'send_prompt',
      },
      MAX_REMOTE_COMMAND_BYTES,
    );

  // Fast-fail if the already-synced ref plus incoming exceeds the 10 MiB envelope.
  if (!fitsEnvelope(attachmentsRef.current)) {
    onToast?.(remoteAttachmentBudgetOverflowToast(isEn));
    return false;
  }

  type CommitOutcome =
    | { status: 'stale' }
    | { status: 'committed'; list: RemoteAttachmentPayload[] }
    | { status: 'overflow'; list: RemoteAttachmentPayload[] };

  let invokedSynchronously = true;
  const syncResult: { outcome: CommitOutcome | null } = { outcome: null };
  let deferredOutcome: CommitOutcome | null = null;
  let deferredFlushScheduled = false;
  let emittedStatus: 'none' | 'committed' | 'overflow' = 'none';

  setAttachments((prev) => {
    if (isScopeStale?.()) {
      if (invokedSynchronously) {
        syncResult.outcome = { status: 'stale' };
      } else {
        deferredOutcome = { status: 'stale' };
      }
      return prev;
    }
    const fits = fitsEnvelope(prev);
    const nextList = fits ? [...prev, ...incoming] : prev;
    const outcome: CommitOutcome = { status: fits ? 'committed' : 'overflow', list: nextList };
    if (invokedSynchronously) {
      syncResult.outcome = outcome;
    } else {
      deferredOutcome = outcome;
      if (!deferredFlushScheduled) {
        deferredFlushScheduled = true;
        queueMicrotask(() => {
          deferredFlushScheduled = false;
          const settled = deferredOutcome;
          deferredOutcome = null;
          if (!settled || settled.status === 'stale' || isScopeStale?.()) return;
          attachmentsRef.current = settled.list;
          if (settled.status === 'committed') {
            if (emittedStatus !== 'committed') {
              emittedStatus = 'committed';
              onCommitted?.();
            }
          } else if (emittedStatus !== 'overflow') {
            emittedStatus = 'overflow';
            onToast?.(remoteAttachmentBudgetOverflowToast(isEn));
          }
        });
      }
    }
    return nextList;
  });
  invokedSynchronously = false;

  if (syncResult.outcome) {
    if (syncResult.outcome.status === 'stale' || isScopeStale?.()) return false;
    attachmentsRef.current = syncResult.outcome.list;
    if (syncResult.outcome.status === 'overflow') {
      onToast?.(remoteAttachmentBudgetOverflowToast(isEn));
      return false;
    }
    onCommitted?.();
    return true;
  }
  if (isScopeStale?.()) return false;
  // Deferred React updater: optimistically sync ref until React flushes the queued updater.
  attachmentsRef.current = [...attachmentsRef.current, ...incoming];
  return true;
}

export interface EnqueueAgentHubAttachmentsOptions {
  queue: SerializedAttachmentQueue;
  getAttachments: () => RemoteAttachmentPayload[];
  getPromptDraft: () => string;
  commitAttachments: (next: RemoteAttachmentPayload[]) => boolean | void;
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
    const reader = options.readFile ?? readFileAsRemoteAttachment;
    const buildTracker = (
      liveAttachments: ReadonlyArray<RemoteAttachmentPayload>,
      stagedIncoming: ReadonlyArray<RemoteAttachmentPayload>,
    ) =>
      createRemoteEnvelopeBudgetTracker(
        {
          hubSessionId: options.session.hubSessionId,
          hostGeneration: options.session.hostGeneration ?? null,
          promptText: resolveRemoteAttachmentPromptText(options.getPromptDraft(), options.isEn),
          attachments: stagedIncoming.length > 0 ? [...liveAttachments, ...stagedIncoming] : liveAttachments,
          commandExtra: options.commandExtra,
          mode: 'send_prompt',
        },
        MAX_REMOTE_COMMAND_BYTES,
      );

    let trackedAttachments = options.getAttachments();
    let trackedCount = trackedAttachments.length;
    let budgetTracker = buildTracker(trackedAttachments, []);
    const next: RemoteAttachmentPayload[] = [];
    const syncBudgetTracker = () => {
      const liveAttachments = options.getAttachments();
      if (liveAttachments !== trackedAttachments || liveAttachments.length !== trackedCount) {
        trackedAttachments = liveAttachments;
        trackedCount = liveAttachments.length;
        budgetTracker = buildTracker(liveAttachments, next);
      }
    };

    for (const file of batch) {
      if (isScopeStale()) return false;
      if (file.size > MAX_REMOTE_ATTACHMENT_BYTES) {
        options.onToast?.(options.isEn ? `${file.name} exceeds 6 MiB. No files added.` : `${file.name} 超过 6 MiB，本次选择未添加`);
        return false;
      }
      syncBudgetTracker();
      const isSmallUtf8Candidate = file.size <= MAX_UTF8_TEXT_ATTACHMENT_BYTES && isTextAttachment(file);
      if (!isSmallUtf8Candidate) {
        const name = file.name || 'attachment';
        const mediaType = inferImageMediaType(file) ?? (file.type || 'application/octet-stream');
        if (!budgetTracker.canFitBase64Bytes(name, mediaType, file.size)) {
          options.onToast?.(remoteAttachmentBudgetOverflowToast(options.isEn));
          return false;
        }
      }
      const parsed = await reader(file);
      if (isScopeStale()) return false;
      if (!parsed) {
        options.onToast?.(options.isEn ? `Cannot read ${file.name}. No files added.` : `${file.name} 为空或无法读取，本次选择未添加`);
        return false;
      }
      syncBudgetTracker();
      if (!budgetTracker.tryAppend(parsed)) {
        options.onToast?.(remoteAttachmentBudgetOverflowToast(options.isEn));
        return false;
      }
      next.push(parsed);
    }
    if (isScopeStale()) return false;
    if (next.length > 0) {
      const committed = options.commitAttachments(next);
      return committed !== false;
    }
    return false;
  });
}
