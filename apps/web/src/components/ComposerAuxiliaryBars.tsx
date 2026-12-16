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
import { useMemo } from 'react';
import type { WireImageAttachment } from '@osmat/protocol';
import type { ComposerImageAttachment, OsmatProductStore, PendingRuntimeApproval, QueuedFollowUpItem, QuotedSnippet } from '../types/product';
import { useI18n } from '../i18n/messages';
import { isCodexGoalCommand } from '../lib/agentSlashCommands';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { getSessionActiveBranchEntries } from '../state/productSessionTree';
import { readSessionDraft, writeSessionDraft } from '../utils/experienceContinuity';
import { AgentHubRemoteFolderModal } from './AgentHubRemoteFolderModal';
import { IconClose, IconPlus, IconShieldKey } from './Icons';
import { RemoteMessageImages } from './RemoteMessageImages';

export function prepareRemoteFirstMessage(
  text: string,
  quotes: ReadonlyArray<QuotedSnippet>,
  images: ReadonlyArray<ComposerImageAttachment>,
  codexGoal: boolean,
  isEn: boolean,
) {
  const quotePrefix = quotes.map((quote) => `> **[${quote.label}]**\n> ${quote.text.replace(/\n/g, '\n> ')}`);
  const initialPrompt = [...quotePrefix, text.trim()].filter(Boolean).join('\n\n');
  if (codexGoal && isCodexGoalCommand(text)) {
    const objective = text.trim().slice('/goal'.length).trim();
    if (!objective || /^(pause|resume|clear|edit)(?:\s|$)/u.test(objective) || images.length || quotes.length) {
      throw new Error(isEn ? 'Start a goal with /goal <objective>. Send context in a separate message.'
        : '用 /goal 加目标描述来启动，图片和引用请单独发送');
    }
  }
  return {
    initialPrompt,
    attachments: images.map((image) => ({
      name: image.name, media_type: image.mediaType, encoding: 'base64' as const, data: image.dataBase64,
    })),
  };
}

const TEXT_ATTACHMENT_EXT_RE =
  /\.(txt|md|markdown|json|yaml|yml|toml|ini|cfg|conf|env|csv|tsv|log|xml|html|htm|css|scss|less|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|kts|c|h|cc|cpp|hpp|cs|php|sql|sh|bash|zsh|ps1|bat|cmd|dockerfile|makefile|gitignore|swift|dart|vue|svelte|graphql|proto)$/i;
const MAX_TEXT_ATTACHMENT_CHARS = 48_000;
const MAX_IMAGE_ATTACHMENTS = 4;
const MAX_IMAGE_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIME = new Set<WireImageAttachment['mediaType']>(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function isTextAttachment(file: File): boolean {
  return file.type.startsWith('text/') ||
    /json|xml|javascript|typescript|yaml|x-sh|x-python/i.test(file.type) ||
    TEXT_ATTACHMENT_EXT_RE.test(file.name);
}

function inferImageMediaType(file: File): WireImageAttachment['mediaType'] | null {
  const raw = (file.type || '').toLowerCase();
  if (raw === 'image/jpg') return 'image/jpeg';
  if (ALLOWED_IMAGE_MIME.has(raw as WireImageAttachment['mediaType'])) return raw as WireImageAttachment['mediaType'];
  const lower = (file.name || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function readImageFilesAsAttachments(
  fileList: FileList | File[],
  existingCount = 0,
): Promise<{ images: ComposerImageAttachment[]; rejected: Array<{ name: string; reason: string }> }> {
  const images: ComposerImageAttachment[] = [];
  const rejected: Array<{ name: string; reason: string }> = [];
  const remaining = Math.max(0, MAX_IMAGE_ATTACHMENTS - existingCount);
  for (const file of Array.from(fileList)) {
    const mediaType = inferImageMediaType(file);
    if (!mediaType) {
      rejected.push({ name: file.name || 'file', reason: 'unsupported_type' });
      continue;
    }
    if (file.size <= 0 || file.size > MAX_IMAGE_FILE_BYTES) {
      rejected.push({ name: file.name || 'image', reason: 'too_large' });
      continue;
    }
    if (images.length >= remaining) {
      rejected.push({ name: file.name || 'image', reason: 'limit_exceeded' });
      continue;
    }
    try {
      const buf = typeof file.arrayBuffer === 'function' ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(0);
      if (buf.length === 0) {
        rejected.push({ name: file.name || 'image', reason: 'empty' });
        continue;
      }
      images.push({
        id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: file.name || `image.${mediaType.split('/')[1]}`,
        mediaType,
        dataBase64: bytesToBase64(buf),
        sizeBytes: buf.length,
      });
    } catch {
      rejected.push({ name: file.name || 'image', reason: 'read_failed' });
    }
  }
  return { images, rejected };
}

function formatBytesCompact(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Module-level active draft scope tracker so unmounting the Welcome composer and mounting
 * the Session dock composer (or vice versa) always flushes the outgoing scope first and
 * restores `readSessionDraft(incomingScope)` without clobbering target drafts.
 */
let lastActiveDraftScopeKey: string | null = null;

export function resetComposerDraftScopeForTest(): void {
  lastActiveDraftScopeKey = null;
}

export function syncComposerDraftScope(
  nextScopeKey: string,
  currentText: string,
  setComposerText: (next: string) => void,
): void {
  if (lastActiveDraftScopeKey !== null && lastActiveDraftScopeKey !== nextScopeKey) {
    writeSessionDraft(lastActiveDraftScopeKey, currentText);
    lastActiveDraftScopeKey = nextScopeKey;
    const restored = readSessionDraft(nextScopeKey);
    if (restored !== currentText) {
      setComposerText(restored);
    }
    return;
  }
  lastActiveDraftScopeKey = nextScopeKey;
  if (!currentText) {
    const restored = readSessionDraft(nextScopeKey);
    if (restored) setComposerText(restored);
  }
}

export async function attachFilesToComposerQuotes(
  fileList: FileList | File[],
  store: Pick<OsmatProductStore, 'addQuote' | 'pushToast' | 'attachedImages' | 'addImageAttachments'>,
  isEn: boolean,
): Promise<void> {
  const items = Array.from(fileList).slice(0, 6);
  if (items.length === 0) return;
  let attachedText = 0;
  let unsupportedCount = 0;
  const imageFiles: File[] = [];

  for (const file of items) {
    if (inferImageMediaType(file)) {
      imageFiles.push(file);
      continue;
    }
    if (isTextAttachment(file)) {
      try {
        const maxReadBytes = MAX_TEXT_ATTACHMENT_CHARS * 4;
        const raw =
          typeof file.slice === 'function' ? await file.slice(0, maxReadBytes).text() : await file.text();
        const truncated = raw.length > MAX_TEXT_ATTACHMENT_CHARS || file.size > maxReadBytes;
        const clipped = truncated
          ? `${raw.slice(0, MAX_TEXT_ATTACHMENT_CHARS)}\n...(已截断，原文件 ${formatBytesCompact(file.size)})`
          : raw;
        store.addQuote(file.name, clipped || `(${file.name}, 0 B)`);
        attachedText += 1;
      } catch {
        store.pushToast(isEn ? `Failed to read ${file.name}` : `无法读取文件 ${file.name}`);
      }
    } else {
      unsupportedCount += 1;
    }
  }

  let attachedImgCount = 0;
  if (imageFiles.length > 0 && store.addImageAttachments) {
    const res = await readImageFilesAsAttachments(imageFiles, store.attachedImages?.length ?? 0);
    if (res.images.length > 0) {
      store.addImageAttachments(res.images);
      attachedImgCount = res.images.length;
    }
    const oversized = res.rejected.filter((r) => r.reason === 'too_large').length;
    const overLimit = res.rejected.filter((r) => r.reason === 'limit_exceeded').length;
    if (oversized > 0) {
      store.pushToast(isEn ? 'Images must be <= 5 MB each.' : '单张图片需不超过 5 MB');
    } else if (overLimit > 0) {
      store.pushToast(isEn ? `Up to ${MAX_IMAGE_ATTACHMENTS} images per turn.` : `单轮最多附带 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
    }
  }

  if (unsupportedCount > 0) {
    store.pushToast(
      isEn
        ? 'Unsupported binary file. Place it inside your workspace folder so the agent can inspect it directly.'
        : '暂不支持直接附加该二进制文件，请放入工作区目录让智能体直接读取',
    );
  }
  const totalAttached = attachedText + attachedImgCount;
  if (totalAttached > 0) {
    store.pushToast(
      isEn
        ? `Attached ${totalAttached} item(s)`
        : attachedImgCount > 0 && attachedText === 0
          ? `已添加 ${attachedImgCount} 张图片到本轮对话`
          : `已附加 ${totalAttached} 项文件到对话上下文`,
    );
  }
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
    media_type: image.mediaType, data: image.dataBase64,
  })), [images]);
  return <RemoteMessageImages images={previews} align="composer" isEn={locale === 'en'} onRemove={(index) => onRemove(images[index]!.id)} />;
}

export function ComposerApprovalBanner({
  approval,
  onResolve,
}: {
  approval: PendingRuntimeApproval | null;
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
  return (
    <section id="osmat-approval-banner" tabIndex={-1} className="composer-approval-bar" aria-label={t.awaitingConfirm} aria-busy={Boolean(approval.submitting)}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 14, fontWeight: 600, color: 'var(--remote-ink)' }}>
          <IconShieldKey size={15} />
          <span>{t.confirmPromptPrefix}{approval.title}</span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span className="pill pill-danger">{approval.toolName}</span>
          {approval.risk ? <span className="pill">{approval.risk}</span> : null}
        </span>
      </div>
      <div className="approval-details">
        <p className="ah-approval-desc">{approval.detail}</p>
        {targetPreview ? <pre className="ah-code-pre mono">{targetPreview}</pre> : null}
      </div>
      {approval.failed ? (
        <span className="ah-opt-failed" role="alert">{isEn ? 'No confirmation. Check your connection and try again.' : '未收到确认，检查连接后可重试'}</span>
      ) : null}
      <div className="ah-approval-actions">
        <button type="button" className="remote-approval-btn-decline" disabled={!!approval.submitting} onClick={() => onResolve(false, false)}>
          {approval.submitting === 'decline' ? (isEn ? 'Declining…' : '拒绝中…') : t.decline}
        </button>
        <button type="button" className="btn btn-compact btn-subtle" disabled={!!approval.submitting} onClick={() => onResolve(true, true)}>
          {approval.submitting === 'session' ? (isEn ? 'Allowing…' : '允许中…') : (isEn ? 'Allow tool for session' : '本会话允许此工具')}
        </button>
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
  isRunning = false,
  onPromoteToSteer,
  onRemoveItem,
  onCancel,
}: {
  queuedPrompt: string | null;
  queuedPrompts?: ReadonlyArray<QueuedFollowUpItem>;
  isRunning?: boolean;
  onPromoteToSteer?: (id: string) => void;
  onRemoveItem?: (id: string) => void;
  onCancel: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const items: ReadonlyArray<QueuedFollowUpItem> =
    queuedPrompts && queuedPrompts.length > 0
      ? queuedPrompts
      : queuedPrompt
        ? [{ id: 'single', sessionId: '', text: queuedPrompt, createdAt: 0 }]
        : [];
  if (items.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: '22dvh', overflowY: 'auto' }}>
      {items.map((item, idx) => (
        <div key={item.id} className="composer-queue-bar">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, overflow: 'hidden' }}>
            <strong style={{ color: 'var(--cds-clay-ink)', flexShrink: 0 }}>
              {items.length > 1 ? `${t.queuedPrefix}#${idx + 1} ` : t.queuedPrefix}
            </strong>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {item.text}
            </span>
            {item.images && item.images.length > 0 ? (
              <span className="pill tabular" style={{ flexShrink: 0, fontSize: 11 }}>
                {isEn ? `${item.images.length} img` : `${item.images.length} 图`}
              </span>
            ) : null}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {onPromoteToSteer && item.id !== 'single' && (!isRunning || !item.images?.length) ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
                onClick={() => onPromoteToSteer(item.id)}
              >
                {isRunning ? (isEn ? 'Steer now' : '立刻插话') : (isEn ? 'Send now' : '立即发送')}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-compact"
              style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
              onClick={() => (onRemoveItem && item.id !== 'single' ? onRemoveItem(item.id) : onCancel())}
            >
              {t.cancelBtn}
            </button>
          </span>
        </div>
      ))}
    </div>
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
  onClearDraft: () => void;
  onClose: () => void;
}) {
  if (!agentHub) return null;
  return (
    <AgentHubRemoteFolderModal
      open={delegateRunner !== null}
      runnerId={delegateRunner?.id ?? ''}
      runnerLabel={delegateRunner?.deviceName || delegateRunner?.id || ''}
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
        if (draft) {
          handoffParts.push(`请继续处理以下任务：\n${draft}`);
          onClearDraft();
        } else if (recentLines.length > 0) {
          handoffParts.push('请结合当前目录代码继续推进这项任务。');
        }
        void agentHub.delegateOsmatToRunner(delegateRunner, workspacePath, label, handoffParts.join('\n\n'));
      }}
    />
  );
}
