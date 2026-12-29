/**
 * Osmat — Composer Auxiliary Chrome Bars & Attachment Helpers (`ComposerAuxiliaryBars.tsx`).
 * Extracted from `OsmatRemoteComposer.tsx` for strict single-file hygiene:
 * - Approval confirmation bar (`ComposerApprovalBanner`)
 * - Mobile folded composer pill (`ComposerFoldedPill`)
 * - Quoted snippets tray (`ComposerQuotesTray`)
 * - Queued prompt bar (`ComposerQueuedBar`)
 * - Local file attachment reader & Welcome <-> Session draft scope synchronizer
 * Author: Tanner
 */
import {
  Suspense, lazy, useEffect, useMemo, useRef, useState,
  type ChangeEvent, type ClipboardEvent, type DragEvent, type MutableRefObject,
} from 'react';
import { MAX_IMAGE_FILE_BYTES, MAX_IMAGE_TOTAL_BYTES, MAX_REMOTE_ATTACHMENT_BYTES, MAX_REMOTE_COMMAND_BYTES, type ModelDescriptor } from '@osmat/protocol';
import type { ComposerDocumentAttachment, ComposerImageAttachment, ConnectionRuntimeMode, OsmatProductStore, PendingRuntimeApproval, QueuedFollowUpItem, QuotedSnippet } from '../types/product';
import { useI18n } from '../i18n/messages';
import { ComposerQueueStrip } from './ComposerQueueStrip';
import { classifyDocumentFile, formatDocumentBytesCompact, processDocumentAttachments } from '../lib/documentAttachmentIntake';
import {
  buildOsmatRemoteEnvelopeConfig,
  bytesToBase64,
  createRemoteEnvelopeBudgetTracker,
  createSerializedAttachmentQueue,
  exceedsRemoteCommandBudget,
  handleComposerPasteEvent,
  inferImageMediaType,
  isTextAttachment,
  isUnsupportedImageFile,
  type RemoteAttachmentWireItem,
  type RemoteCommandEnvelopeParams,
  type SerializedAttachmentQueue,
} from '../lib/composerAttachmentIntake';
import type { ComposerPermission } from '../lib/composerPermissions';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';
import type { RemoteLaunchTarget } from './ComposerRemoteTargetPicker';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { nativeApprovalKey, supportsSessionApproval } from '../state/nativeApprovalStore';
import { getSessionActiveBranchEntries } from '../state/productSessionTree';
import {
  resetComposerDraftScope as resetComposerDraftScopeForTest,
  syncComposerDraftScope,
  writeSessionDraft,
} from '../utils/experienceContinuity';
const AgentHubRemoteFolderModal = lazy(() =>
  import('./AgentHubRemoteFolderModal').then((m) => ({ default: m.AgentHubRemoteFolderModal })),
);
import { IconClose, IconFileText, IconPlus, IconQuote, IconShieldKey } from './Icons';
import { RemoteMessageImages } from './RemoteMessageImages';

const MAX_TEXT_ATTACHMENT_CHARS = 48_000;
export { isTextAttachment };

export interface RemoteImageEnvelopeBudget extends Omit<RemoteCommandEnvelopeParams, 'attachments'> {
  existingAttachments?: ReadonlyArray<RemoteAttachmentWireItem>;
}

export async function readImageFilesAsAttachments(
  fileList: FileList | File[],
  existingBytes = 0,
  remote = false,
  remoteEnvelope?: RemoteImageEnvelopeBudget,
): Promise<{ images: ComposerImageAttachment[]; rejected: Array<{ name: string; reason: string }> }> {
  const images: ComposerImageAttachment[] = [];
  const rejected: Array<{ name: string; reason: string }> = [];
  let total = remote ? 4 * Math.ceil(Math.max(0, existingBytes) / 3) : existingBytes;
  const maxBytes = remote ? MAX_REMOTE_COMMAND_BYTES : MAX_IMAGE_TOTAL_BYTES;
  const budgetTracker = remote && remoteEnvelope
    ? createRemoteEnvelopeBudgetTracker(
        { ...remoteEnvelope, attachments: remoteEnvelope.existingAttachments ?? [] },
        MAX_REMOTE_COMMAND_BYTES,
      )
    : null;
  for (const file of Array.from(fileList)) {
    const mediaType = inferImageMediaType(file);
    if (!mediaType) {
      rejected.push({ name: file.name || 'file', reason: 'unsupported_type' });
      break;
    }
    if (file.size <= 0 || file.size > (remote ? MAX_REMOTE_ATTACHMENT_BYTES : MAX_IMAGE_FILE_BYTES)) {
      rejected.push({ name: file.name || 'image', reason: file.size ? 'too_large' : 'empty' });
      break;
    }
    const name = file.name || `image.${mediaType.split('/')[1]}`;
    const bytes = remote ? 4 * Math.ceil(file.size / 3) : file.size;
    if (budgetTracker ? !budgetTracker.canFitBase64Bytes(name, mediaType, file.size) : total + bytes > maxBytes) {
      rejected.push({ name, reason: 'limit_exceeded' });
      break;
    }
    try {
      const buf = typeof file.arrayBuffer === 'function' ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(0);
      if (buf.length === 0) {
        rejected.push({ name: file.name || 'image', reason: 'empty' });
        break;
      }
      const dataBase64 = bytesToBase64(buf);
      if (budgetTracker && !budgetTracker.tryAppend({ name, media_type: mediaType, encoding: 'base64', data: dataBase64 })) {
        rejected.push({ name, reason: 'limit_exceeded' });
        break;
      }
      images.push({
        id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        mediaType,
        dataBase64,
        sizeBytes: buf.length,
      });
      total += bytes;
    } catch {
      rejected.push({ name: file.name || 'image', reason: 'read_failed' });
      break;
    }
  }
  return { images, rejected };
}

function formatBytesCompact(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export { resetComposerDraftScopeForTest, syncComposerDraftScope };

export interface AttachFilesToComposerOptions {
  queue?: SerializedAttachmentQueue;
  expectedScopeKey?: string;
  getCurrentScopeKey?: () => string;
  activeModel?: ModelDescriptor;
  connectionMode?: ConnectionRuntimeMode;
  extractFetchImpl?: typeof fetch;
  getLiveState?: () => {
    attachedImages?: ReadonlyArray<ComposerImageAttachment>;
    attachedDocuments?: ReadonlyArray<ComposerDocumentAttachment>;
    quotes?: ReadonlyArray<Pick<QuotedSnippet, 'label' | 'text'>>;
    composerText?: string;
    remoteEnvelope?: Omit<RemoteCommandEnvelopeParams, 'attachments' | 'promptText' | 'quotes'>;
  };
  onCommitImages?: (images: ComposerImageAttachment[]) => void;
  onCommitDocuments?: (documents: ComposerDocumentAttachment[]) => void;
  onCommitQuote?: (quote: Pick<QuotedSnippet, 'label' | 'text'>) => void;
}

export function attachFilesToComposerQuotes(
  fileList: FileList | File[],
  store: Pick<OsmatProductStore, 'addQuote' | 'pushToast' | 'attachedImages' | 'addImageAttachments'>
    & Partial<Pick<OsmatProductStore, 'quotes' | 'attachedDocuments' | 'addDocumentAttachments' | 'connectionMode'>>,
  isEn: boolean,
  remote = false,
  options?: AttachFilesToComposerOptions,
): Promise<void> {
  const items = Array.from(fileList);
  if (items.length === 0) return Promise.resolve();
  const isScopeStale = () =>
    options?.expectedScopeKey !== undefined &&
    options.getCurrentScopeKey !== undefined &&
    options.getCurrentScopeKey() !== options.expectedScopeKey;

  const run = async (): Promise<void> => {
    if (isScopeStale()) return;
    let attachedText = 0;
    let unsupportedImageCount = 0;
    let unsupportedCount = 0;
    const imageFiles: File[] = [];
    const documentFiles: File[] = [];
    const addedQuotes: Array<Pick<QuotedSnippet, 'label' | 'text'>> = [];

    for (const file of items) {
      if (inferImageMediaType(file)) {
        imageFiles.push(file);
        continue;
      }
      if (isUnsupportedImageFile(file)) {
        unsupportedImageCount += 1;
        continue;
      }
      if (classifyDocumentFile(file)) {
        documentFiles.push(file);
        continue;
      }
      if (isTextAttachment(file)) {
        try {
          const maxReadBytes = MAX_TEXT_ATTACHMENT_CHARS * 4;
          const raw =
            typeof file.slice === 'function' ? await file.slice(0, maxReadBytes).text() : await file.text();
          if (isScopeStale()) return;
          const truncated = raw.length > MAX_TEXT_ATTACHMENT_CHARS || file.size > maxReadBytes;
          const clipped = truncated
            ? `${raw.slice(0, MAX_TEXT_ATTACHMENT_CHARS)}\n...(已截断，原文件 ${formatBytesCompact(file.size)})`
            : raw;
          const quoteText = clipped || `(${file.name}, 0 B)`;
          const quote = { label: file.name, text: quoteText };
          options?.onCommitQuote?.(quote);
          store.addQuote(file.name, quoteText);
          addedQuotes.push(quote);
          attachedText += 1;
        } catch {
          if (isScopeStale()) return;
          store.pushToast(isEn ? `Failed to read ${file.name}` : `无法读取文件 ${file.name}`);
        }
      } else {
        unsupportedCount += 1;
      }
    }

    let attachedImgCount = 0;
    if (imageFiles.length > 0 && store.addImageAttachments) {
      if (isScopeStale()) return;
      const toWireAttachment = (image: ComposerImageAttachment): RemoteAttachmentWireItem => ({
        name: image.name,
        media_type: image.mediaType,
        encoding: 'base64' as const,
        data: image.dataBase64,
      });
      const readLiveSnapshot = () => {
        const snapshot = options?.getLiveState?.();
        const images = snapshot?.attachedImages ?? store.attachedImages ?? [];
        const baseQuotes = snapshot?.quotes ?? store.quotes ?? [];
        const quotes = options?.onCommitQuote ? baseQuotes : [...baseQuotes, ...addedQuotes];
        return {
          images,
          quotes,
          composerText: snapshot?.composerText ?? '',
          remoteEnvelopeConfig: snapshot?.remoteEnvelope,
          existingBytes: images.reduce((sum, image) => sum + image.sizeBytes, 0),
        };
      };
      const buildRemoteEnvelope = (
        snapshot: ReturnType<typeof readLiveSnapshot>,
        extraImages: ReadonlyArray<ComposerImageAttachment> = [],
      ): RemoteImageEnvelopeBudget | undefined =>
        remote
          ? {
              mode: 'connect',
              ...snapshot.remoteEnvelopeConfig,
              promptText: snapshot.composerText,
              quotes: snapshot.quotes,
              existingAttachments: [...snapshot.images, ...extraImages].map(toWireAttachment),
            }
          : undefined;

      const preReadSnapshot = readLiveSnapshot();
      let res = await readImageFilesAsAttachments(
        imageFiles,
        preReadSnapshot.existingBytes,
        remote,
        buildRemoteEnvelope(preReadSnapshot),
      );
      if (isScopeStale()) return;

      // If a mid-read removal freed budget before commit, continue reading remaining files against live state.
      if (res.rejected[0]?.reason === 'limit_exceeded') {
        const postReadSnapshot = readLiveSnapshot();
        if (postReadSnapshot.existingBytes < preReadSnapshot.existingBytes) {
          const decodedBytes = res.images.reduce((sum, image) => sum + image.sizeBytes, 0);
          const retryRes = await readImageFilesAsAttachments(
            imageFiles.slice(res.images.length),
            postReadSnapshot.existingBytes + decodedBytes,
            remote,
            buildRemoteEnvelope(postReadSnapshot, res.images),
          );
          if (isScopeStale()) return;
          res = { images: [...res.images, ...retryRes.images], rejected: retryRes.rejected };
        }
      }

      const pushLimitOverflowToast = () => {
        const limit = remote ? 10 : 20;
        const reason = remote
          ? (isEn ? 'Message and attachments' : '消息与附件合计')
          : (isEn ? 'Images' : '图片合计');
        store.pushToast(isEn ? `${reason} over ${limit} MiB. No images added.` : `${reason}超过 ${limit} MiB，本次图片未添加`);
      };

      const rejected = res.rejected[0];
      if (rejected) {
        if (rejected.reason === 'limit_exceeded') {
          pushLimitOverflowToast();
        } else if (rejected.reason === 'too_large') {
          const limit = remote ? 6 : 5;
          const reason = isEn ? 'Single image' : '单张图片';
          store.pushToast(isEn ? `${reason} over ${limit} MiB. No images added.` : `${reason}超过 ${limit} MiB，本次图片未添加`);
        } else {
          store.pushToast(isEn ? `Cannot read ${rejected.name}. No images added.` : `无法读取 ${rejected.name}，本次图片未添加`);
        }
      } else if (res.images.length > 0) {
        const commitSnapshot = readLiveSnapshot();
        const incomingBytes = res.images.reduce((sum, image) => sum + image.sizeBytes, 0);
        const overflowsLiveBudget = remote
          ? exceedsRemoteCommandBudget(
              {
                mode: 'connect',
                ...commitSnapshot.remoteEnvelopeConfig,
                promptText: commitSnapshot.composerText,
                quotes: commitSnapshot.quotes,
                attachments: [...commitSnapshot.images, ...res.images].map(toWireAttachment),
              },
              MAX_REMOTE_COMMAND_BYTES,
            )
          : commitSnapshot.existingBytes + incomingBytes > MAX_IMAGE_TOTAL_BYTES;
        if (overflowsLiveBudget) {
          pushLimitOverflowToast();
        } else {
          options?.onCommitImages?.(res.images);
          store.addImageAttachments(res.images);
          attachedImgCount = res.images.length;
        }
      }
    }

    let attachedDocCount = 0;
    if (documentFiles.length > 0 && !isScopeStale()) {
      const existingDocs = options?.getLiveState?.()?.attachedDocuments ?? store.attachedDocuments ?? [];
      const docRes = await processDocumentAttachments({
        files: documentFiles,
        isEn,
        remote,
        connectionMode: options?.connectionMode ?? store.connectionMode ?? 'server-hub',
        activeModel: options?.activeModel,
        existingDocumentBytes: existingDocs.reduce((sum, d) => sum + d.sizeBytes, 0),
        fetchImpl: options?.extractFetchImpl,
      });
      if (isScopeStale()) return;
      for (const q of docRes.quotes) {
        options?.onCommitQuote?.(q);
        store.addQuote(q.label, q.text);
        addedQuotes.push(q);
        attachedText += 1;
      }
      if (docRes.documents.length > 0 && store.addDocumentAttachments) {
        options?.onCommitDocuments?.(docRes.documents);
        store.addDocumentAttachments(docRes.documents);
        attachedDocCount = docRes.documents.length;
      }
      for (const msg of docRes.errors) store.pushToast(msg);
    }

    if (isScopeStale()) return;
    if (unsupportedImageCount > 0) {
      store.pushToast(
        isEn
          ? 'Unsupported image format. Only PNG, JPEG, WebP, and GIF images are supported.'
          : '暂不支持该图片格式，仅支持 PNG、JPEG、WebP 和 GIF 图片',
      );
    }
    if (unsupportedCount > 0) {
      store.pushToast(
        isEn
          ? 'Unsupported binary file. Place it inside your workspace folder so the agent can inspect it directly.'
          : '暂不支持直接附加该二进制文件，请放入工作区目录让智能体直接读取',
      );
    }
    const totalAttached = attachedText + attachedImgCount + attachedDocCount;
    if (totalAttached > 0) {
      store.pushToast(
        isEn
          ? `Attached ${totalAttached} item(s)`
          : attachedDocCount > 0 && attachedText === 0 && attachedImgCount === 0
            ? `已添加 ${attachedDocCount} 份 PDF 文档到本轮对话`
            : attachedImgCount > 0 && attachedText === 0 && attachedDocCount === 0
              ? `已添加 ${attachedImgCount} 张图片到本轮对话`
              : `已附加 ${totalAttached} 项文件到对话上下文`,
      );
    }
  };
  return options?.queue ? options.queue.enqueue(run) : run();
}

export function useOsmatComposerAttachmentIntake(params: {
  store: Pick<OsmatProductStore, 'addQuote' | 'pushToast' | 'attachedImages' | 'addImageAttachments' | 'quotes' | 'setComposerText'>
    & Partial<Pick<OsmatProductStore, 'attachedDocuments' | 'addDocumentAttachments' | 'connectionMode'>>;
  isEn: boolean;
  attachedImages: ReadonlyArray<ComposerImageAttachment>;
  attachedDocuments?: ReadonlyArray<ComposerDocumentAttachment>;
  activeModel?: ModelDescriptor;
  draftScopeKey: string;
  draftScopeKeyRef: MutableRefObject<string>;
  intakeScopeKey?: string;
  intakeScopeKeyRef?: MutableRefObject<string>;
  composerTextRef: MutableRefObject<string>;
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  onPasteCursorChange?: (nextCursor: number) => void;
  activeRemoteLaunch: RemoteLaunchTarget | null;
  activeRemoteRunner: RemoteRunnerInfo | null;
  activeRemoteAgentId: string;
  remoteModelId: string;
  effectiveRemoteEffort: string;
  remotePermissionMode: ComposerPermission;
}) {
  const {
    store, isEn, attachedImages, attachedDocuments = [], activeModel, draftScopeKey, draftScopeKeyRef, intakeScopeKey, intakeScopeKeyRef,
    composerTextRef, textareaRef, onPasteCursorChange,
    activeRemoteLaunch, activeRemoteRunner, activeRemoteAgentId, remoteModelId, effectiveRemoteEffort,
    remotePermissionMode,
  } = params;
  const [dragHover, setDragHover] = useState<boolean>(false);
  const intakeQueueRef = useRef<SerializedAttachmentQueue | null>(null);
  if (!intakeQueueRef.current) intakeQueueRef.current = createSerializedAttachmentQueue();
  const intakeStateRef = useRef({ attachedImages, attachedDocuments, quotes: store.quotes });
  intakeStateRef.current = { attachedImages, attachedDocuments, quotes: store.quotes };
  const resolvedIntakeScopeKey =
    intakeScopeKey ??
    (activeRemoteLaunch
      ? `${draftScopeKey}|remote:${activeRemoteLaunch.runnerId}|${activeRemoteLaunch.workspacePath}|${activeRemoteLaunch.agentType}`
      : `${draftScopeKey}|local`);
  const fallbackIntakeScopeKeyRef = useRef<string>(resolvedIntakeScopeKey);
  fallbackIntakeScopeKeyRef.current = resolvedIntakeScopeKey;
  const activeIntakeScopeKeyRef = intakeScopeKeyRef ?? fallbackIntakeScopeKeyRef;
  useEffect(() => {
    activeIntakeScopeKeyRef.current = resolvedIntakeScopeKey;
    return () => {
      activeIntakeScopeKeyRef.current = '';
    };
  }, [activeIntakeScopeKeyRef, resolvedIntakeScopeKey]);

  const enqueueComposerFiles = (files: FileList | File[]) => {
    const expectedScopeKey = activeIntakeScopeKeyRef.current;
    if (!expectedScopeKey) return Promise.resolve();
    return attachFilesToComposerQuotes(files, store, isEn, Boolean(activeRemoteLaunch), {
      queue: intakeQueueRef.current!,
      expectedScopeKey,
      activeModel,
      connectionMode: store.connectionMode,
      getCurrentScopeKey: () =>
        !activeIntakeScopeKeyRef.current
          ? ''
          : intakeScopeKeyRef
            ? intakeScopeKeyRef.current
            : `${draftScopeKeyRef.current}|${activeIntakeScopeKeyRef.current.slice(draftScopeKey.length + 1)}`,
      getLiveState: () => ({
        attachedImages: intakeStateRef.current.attachedImages,
        attachedDocuments: intakeStateRef.current.attachedDocuments,
        quotes: intakeStateRef.current.quotes,
        composerText: composerTextRef.current,
        remoteEnvelope: activeRemoteLaunch
          ? buildOsmatRemoteEnvelopeConfig({
              runner: activeRemoteRunner,
              workspacePath: activeRemoteLaunch.workspacePath,
              agentId: activeRemoteAgentId,
              model: remoteModelId,
              effort: effectiveRemoteEffort,
              permissionMode: remotePermissionMode,
            })
          : undefined,
      }),
      onCommitImages: (imgs) => { intakeStateRef.current.attachedImages = [...intakeStateRef.current.attachedImages, ...imgs]; },
      onCommitDocuments: (docs) => { intakeStateRef.current.attachedDocuments = [...intakeStateRef.current.attachedDocuments, ...docs]; },
      onCommitQuote: (q) => { intakeStateRef.current.quotes = [...intakeStateRef.current.quotes, { id: '', ...q }]; },
    });
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) void enqueueComposerFiles(files);
    e.target.value = '';
  };

  const handleDragOver = (e: DragEvent<HTMLFormElement>) => {
    if (e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      if (!dragHover) setDragHover(true);
    }
  };

  const handleDrop = (e: DragEvent<HTMLFormElement>) => {
    setDragHover(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      e.preventDefault();
      void enqueueComposerFiles(e.dataTransfer.files);
    }
  };

  const handleTextareaPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    handleComposerPasteEvent(e, {
      currentText: composerTextRef.current,
      textarea: textareaRef.current,
      onTextChange: (nextText, nextCursor) => {
        composerTextRef.current = nextText;
        writeSessionDraft(draftScopeKey, nextText);
        store.setComposerText(nextText);
        onPasteCursorChange?.(nextCursor);
      },
      onFiles: (files) => { void enqueueComposerFiles(files); },
    });
  };

  return {
    dragHover,
    setDragHover,
    handleFileInputChange,
    handleDragOver,
    handleDrop,
    handleTextareaPaste,
  };
}

export function ComposerImageTray({
  images,
  onRemove,
}: {
  images: ReadonlyArray<ComposerImageAttachment>;
  onRemove: (id: string) => void;
}) {
  const { locale } = useI18n();
  const previews = useMemo(() => images.map((image) => ({
    id: image.id, name: image.name, media_type: image.mediaType, data: image.dataBase64,
  })), [images]);
  return <RemoteMessageImages images={previews} align="composer" isEn={locale === 'en'} onRemove={(index) => onRemove(images[index]!.id)} />;
}

export function ComposerDocumentTray({
  documents,
  onRemove,
}: {
  documents: ReadonlyArray<ComposerDocumentAttachment>;
  onRemove: (id: string) => void;
}) {
  const { locale, t } = useI18n();
  if (documents.length === 0) return null;
  return (
    <div className="composer-doc-tray" aria-label={locale === 'en' ? 'Attached PDF documents' : '已附加 PDF 文档'}>
      {documents.map((doc) => (
        <span key={doc.id} className="composer-doc-chip" title={`${doc.name} (${formatDocumentBytesCompact(doc.sizeBytes)})`}>
          <IconFileText size={13} aria-hidden="true" style={{ flexShrink: 0, color: 'var(--cds-clay-ink)' }} />
          <span className="composer-doc-name">{doc.name}</span>
          <span className="composer-doc-size tabular">{formatDocumentBytesCompact(doc.sizeBytes)}</span>
          <button type="button" className="remote-search-clear" aria-label={`${t.cancelBtn} ${doc.name}`} onClick={() => onRemove(doc.id)}>
            <IconClose size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}

export function ComposerApprovalBanner({
  approval,
  queueCount,
  onResolve,
}: {
  approval: PendingRuntimeApproval | null;
  queueCount?: number;
  onResolve: (approved: boolean, allowInSession?: boolean) => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  if (!approval) return null;
  const targetPreview =
    typeof approval.input?.command === 'string'
      ? approval.input.command
      : typeof approval.input?.path === 'string'
        ? approval.input.path
        : typeof approval.input?.action === 'string'
          ? approval.input.action
          : '';
  const pendingTotal = typeof queueCount === 'number' && Number.isFinite(queueCount) && queueCount > 1 ? Math.floor(queueCount) : 0;
  const allowSessionOption = supportsSessionApproval(approval);
  return (
    <section
      id="osmat-approval-banner"
      tabIndex={-1}
      data-osmat-intervention="native-approval"
      data-intervention-key={nativeApprovalKey(approval)}
      className="composer-approval-bar"
      aria-label={t.awaitingConfirm}
      aria-busy={Boolean(approval.submitting)}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 14, fontWeight: 600, color: 'var(--remote-ink)' }}>
          <IconShieldKey size={15} />
          <span>{t.confirmPromptPrefix}{approval.title}</span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {pendingTotal > 1 ? (
            <span
              className="pill tabular"
              data-approval-queue-count={pendingTotal}
              aria-label={isEn ? `${pendingTotal} approvals pending in this session` : `本会话共 ${pendingTotal} 项待审批`}
            >
              {isEn ? `${pendingTotal} pending` : `${pendingTotal} 项待审批`}
            </span>
          ) : null}
          <span className="pill pill-danger">{approval.toolName}</span>
          {approval.risk ? <span className="pill">{approval.risk}</span> : null}
        </span>
      </div>
      <ScrollableCodeRegion as="div" className="approval-details" aria-label={isEn ? 'Approval details' : '审批详情'}>
        <p className="ah-approval-desc">{approval.detail}</p>
        {targetPreview ? <ScrollableCodeRegion className="ah-code-pre mono" aria-label={isEn ? 'Approval command preview' : '待审批命令预览'}>{targetPreview}</ScrollableCodeRegion> : null}
      </ScrollableCodeRegion>
      {approval.failed ? (
        <span className="ah-opt-failed" role="alert">{isEn ? 'No confirmation. Check your connection and try again.' : '未收到确认，检查连接后可重试'}</span>
      ) : null}
      <div className="ah-approval-actions">
        <button type="button" className="remote-approval-btn-decline" disabled={!!approval.submitting} onClick={() => onResolve(false, false)}>
          {approval.submitting === 'decline' ? (isEn ? 'Declining…' : '拒绝中…') : t.decline}
        </button>
        {allowSessionOption ? (
          <button type="button" className="btn btn-compact btn-subtle" disabled={!!approval.submitting} onClick={() => onResolve(true, true)}>
            {approval.submitting === 'session' ? (isEn ? 'Allowing…' : '允许中…') : (isEn ? 'Allow tool for session' : '本会话允许此工具')}
          </button>
        ) : null}
        <button type="button" className="remote-approval-btn-approve" disabled={!!approval.submitting} onClick={() => onResolve(true, false)}>
          {approval.submitting === 'allow' ? (isEn ? 'Allowing…' : '允许中…') : (isEn ? 'Allow once' : '允许一次')}
        </button>
      </div>
    </section>
  );
}

export function ComposerFoldedPill({ onExpand }: { onExpand: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="remote-composer-folded" onClick={onExpand}>
      <span>{t.composerFolded}</span>
      <IconPlus size={16} />
    </button>
  );
}

export function ComposerQuotesTray({
  quotes,
  onRemove,
}: {
  quotes: ReadonlyArray<QuotedSnippet>;
  onRemove: (id: string) => void;
}) {
  const { t } = useI18n();
  if (quotes.length === 0) return null;
  return (
    <div className="composer-quote-tray" aria-label="Quoted snippets">
      {quotes.map((q) => (
        <span key={q.id} className="composer-quote-chip">
          <IconQuote size={12} aria-hidden="true" style={{ flexShrink: 0, color: 'var(--cds-clay-ink)' }} />
          <strong style={{ color: 'var(--cds-clay-ink)', flexShrink: 0 }}>{q.label}</strong>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {q.text.replace(/\s+/g, ' ').slice(0, 48)}
          </span>
          <button
            type="button"
            className="remote-search-clear"
            aria-label={`${t.cancelBtn} ${q.label}`}
            onClick={() => onRemove(q.id)}
          >
            <IconClose size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}

export function ComposerQueuedBar({
  queuedPrompt,
  queuedPrompts,
  running,
  onPromoteToSteer,
  onRemoveItem,
  onEditItem,
  onCancel,
}: {
  queuedPrompt: string | null;
  queuedPrompts?: ReadonlyArray<QueuedFollowUpItem>;
  running: boolean;
  onPromoteToSteer?: (id: string) => Promise<void>;
  onRemoveItem?: (id: string) => void;
  onEditItem?: (id: string) => void;
  onCancel: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [sendingId, setSendingId] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const items: ReadonlyArray<QueuedFollowUpItem> =
    queuedPrompts && queuedPrompts.length > 0
      ? queuedPrompts
      : queuedPrompt
        ? [{ id: 'single', sessionId: '', text: queuedPrompt, createdAt: 0 }]
        : [];
  const index = Math.max(0, items.findIndex(item => item.id === selectedId));
  const item = items[index];
  if (!item) return null;
  const awaiting = Boolean(item.steerRunId && !item.paused);
  const busy = awaiting || items.some(entry => entry.id === sendingId);
  const paused = item.paused || items[0]?.paused;
  const status = awaiting ? (isEn ? 'Awaiting confirmation' : '等待确认')
    : item.steerRunId && item.paused ? (isEn ? 'Unconfirmed' : '待确认')
    : paused ? (isEn ? 'Queue paused' : '队列暂停') : undefined;
  const promote = onPromoteToSteer && item.id !== 'single' && !awaiting && (!index || !paused)
    ? () => {
        setSendingId(item.id);
        void onPromoteToSteer(item.id).finally(() => setSendingId(current => current === item.id ? '' : current));
      } : undefined;
  return (
    <ComposerQueueStrip key={item.id} text={item.text} isEn={isEn} index={index} count={items.length}
      attachments={(item.images?.length ?? 0) + (item.documents?.length ?? 0)} busy={busy} status={status} paused={paused}
      onNext={() => setSelectedId(items[(index + 1) % items.length]!.id)} onSend={promote}
      onEdit={onEditItem && item.id !== 'single' ? () => onEditItem(item.id) : undefined}
      actionLabel={running ? undefined : isEn ? 'Send now' : '立即发送'}
      onRemove={() => (onRemoveItem && item.id !== 'single' ? onRemoveItem(item.id) : onCancel())} />
  );
}

export function ComposerDelegateFolderModal({
  agentHub,
  delegateRunner,
  store,
  composerText,
  onClearDraft,
  onClose,
}: {
  agentHub?: AgentHubGlobalStore;
  delegateRunner: RemoteRunnerInfo | null;
  store: OsmatProductStore;
  composerText: string;
  onClearDraft: (submittedDraft: string) => void;
  onClose: () => void;
}) {
  if (!agentHub || !delegateRunner) return null;
  return (
    <Suspense fallback={null}>
      <AgentHubRemoteFolderModal
        open
        runnerId={delegateRunner.id}
        runnerLabel={delegateRunner.deviceName || delegateRunner.id}
      onClose={onClose}
      onToast={store.pushToast}
      onSelected={({ workspacePath, label }) => {
        if (!delegateRunner) return;
        const recentLines = getSessionActiveBranchEntries(
          store.activeSession?.entries ?? [],
          store.activeSession?.activeLeafId,
        )
          .filter(
            (e): e is typeof e & { content: string } =>
              (e.kind === 'user' || e.kind === 'assistant') &&
              typeof e.content === 'string' &&
              e.content.trim().length > 0,
          )
          .slice(-4)
          .map((e) => `[${e.kind === 'user' ? '用户' : 'Osmat'}] ${e.content.trim().slice(0, 600)}`);
        const draft = composerText.trim();
        const handoffParts: string[] = [];
        if (recentLines.length > 0) {
          handoffParts.push(
            `以下是来自手机/Osmat 对话「${store.activeSession?.title || '当前任务'}」的最近上下文：\n${recentLines.join('\n\n')}`,
          );
        }
        let submittedDraft: string | null = null;
        if (draft) {
          handoffParts.push(`请继续处理以下任务：\n${draft}`);
          submittedDraft = composerText;
        } else if (recentLines.length > 0) {
          handoffParts.push('请结合当前目录代码继续推进这项任务。');
        }
        void agentHub.delegateOsmatToRunner(
          delegateRunner,
          workspacePath,
          label,
          handoffParts.join('\n\n'),
          submittedDraft !== null ? { onPromptDispatched: () => onClearDraft(submittedDraft) } : undefined,
        );
      }}
      />
    </Suspense>
  );
}
