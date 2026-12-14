/**
 * Osmat v2.6.4 — AgentHub Full-Parity Remote Composer (`AgentHubComposer.tsx`).
 * Mirrors AgentHub Web `RemoteComposer.tsx` & Osmat's native composer ergonomics:
 * - Zero bulky stacked fencing boxes above composer: compact 1-row bottom toolbar inside `.ah-composer-card`.
 * - Auto-sizing `<textarea>` (`field-sizing: content`), IME-safe Enter (`isComposing || keyCode === 229` + `compositionend`).
 * - `+` menu: upload images/files, paste clipboard, insert quick prompt snippets.
 * - Zero manual takeover/spectate friction: control is acquired silently in background; unavailable/busy sends queue cleanly into the pending bar.
 * Author: Tanner
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { isRasterImageAttachment } from '@xiaoran7/agenthub-remote-core/fold';
import { isCodexGoalCommand, type NativeSlashCommand } from '../lib/agentSlashCommands';
import {
  formatRemoteModelTriggerLabel,
  resolveRemoteEffortChoices,
  type RemoteAgentModelChoice,
} from '../lib/agenthubWorkspaceFormat';
import type { SendRemotePromptOptions } from '../state/useAgentHubActions';
import type { ProductEffortLevel } from '../types/product';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { computeComposerPopoverBounds } from './ComposerModelPopover';
import { isTextAttachment } from './ComposerAuxiliaryBars';
import { composerEffortLabel, effectiveComposerEffort } from './ComposerEffortOptions';
import {
  AgentHubComposerPopover,
  RemoteModelPickerPopover,
} from './ComposerRemoteControls';
import {
  applyAutocompleteSelectionWithCursor,
  ComposerSlashAndFileMenu,
  computeAcceptedSlashDismissKey,
  resolveComposerAutocomplete,
  type ComposerAutocompleteItem,
} from './ComposerSlashAndFileMenu';
import { ModelVendorIcon } from './ModelVendorIcon';
import { registerOverlayBackHandler } from './Primitives';
import { RemoteMessageImages } from './RemoteMessageImages';
import { composerPermission, type ComposerPermission } from '../lib/composerPermissions';

export type RemoteAttachmentPayload = NonNullable<SendRemotePromptOptions['attachments']>[number];
export const MAX_REMOTE_ATTACHMENT_BYTES = Math.floor(7.5 * 1024 * 1024);
export const MAX_REMOTE_ATTACHMENTS = 4;
import {
  IconArrowUp,
  IconClose,
  IconPaperclip,
  IconPlus,
  IconSliders,
  IconSpark,
  IconStop,
} from './Icons';

export interface AgentHubComposerSubmitPayload {
  prompt: string;
  model?: string;
  permissionMode?: ComposerPermission;
  effort?: string;
  attachments?: RemoteAttachmentPayload[];
}

export interface AgentHubComposerProps {
  session: RemoteSessionInfo;
  runnerLabel: string;
  modelOptions?: ReadonlyArray<RemoteAgentModelChoice>;
  codexGoal?: boolean;
  nativeCommands?: ReadonlyArray<NativeSlashCommand>;
  isMobile: boolean;
  isEn: boolean;
  isControlled?: boolean;
  isRemoteRunning: boolean;
  cmdBusy: boolean;
  browserOnline: boolean;
  canDeliverNow?: boolean;
  canSendGoalNow?: boolean;
  promptDraft: string;
  queuedPrompt: string;
  queuedAttachmentCount?: number;
  restoredAttachments?: { items: RemoteAttachmentPayload[]; seq: number } | null;
  onPromptDraftChange: (next: string) => void;
  onSubmitPrompt: (payload: AgentHubComposerSubmitPayload) => Promise<void>;
  onToggleControl?: (takeControl: boolean) => void;
  onInterrupt: () => void;
  onFlushQueuedNow: () => void;
  onEditQueued: () => void;
  onCancelQueued: () => void;
  onToast?: (message: string) => void;
}

export type RemoteAttachmentSizeStatus = 'ok' | 'empty' | 'too_large';

export function validateRemoteAttachmentSize(size: number): RemoteAttachmentSizeStatus {
  if (!Number.isFinite(size) || size <= 0) return 'empty';
  if (size > MAX_REMOTE_ATTACHMENT_BYTES) return 'too_large';
  return 'ok';
}

export async function readFileAsRemoteAttachment(file: File): Promise<RemoteAttachmentPayload | null> {
  if (validateRemoteAttachmentSize(file.size) !== 'ok') return null;
  const name = file.name || 'attachment';
  const media_type = file.type || 'application/octet-stream';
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

export const AgentHubComposer = memo(function AgentHubComposer({
  session,
  codexGoal,
  nativeCommands,
  runnerLabel,
  modelOptions = [],
  isMobile,
  isEn,
  isControlled: _isControlled,
  isRemoteRunning,
  cmdBusy,
  browserOnline,
  canDeliverNow = browserOnline && session.online && !cmdBusy && !isRemoteRunning,
  canSendGoalNow = false,
  promptDraft,
  queuedPrompt,
  queuedAttachmentCount = 0,
  restoredAttachments = null,
  onPromptDraftChange,
  onSubmitPrompt,
  onToggleControl: _onToggleControl,
  onInterrupt,
  onFlushQueuedNow,
  onEditQueued,
  onCancelQueued,
  onToast,
}: AgentHubComposerProps) {
  const inputId = useId();
  const formRef = useRef<HTMLFormElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const plusBtnRef = useRef<HTMLButtonElement | null>(null);
  const permBtnRef = useRef<HTMLButtonElement | null>(null);
  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const effortBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const lastCompEndRef = useRef<number | null>(null);

  const [openPopover, setOpenPopover] = useState<'attach' | 'perm' | 'model' | 'effort' | null>(null);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [permissionMode, setPermissionMode] = useState<ComposerPermission>('auto');
  const [effort, setEffort] = useState<ProductEffortLevel>('');
  const effortChoices = useMemo(() => resolveRemoteEffortChoices(session.agent,
    modelOptions.find((model) => model.id === (selectedModel || session.model))),
  [modelOptions, selectedModel, session.agent, session.model]);
  const effectiveEffort = effectiveComposerEffort(effort, effortChoices.supported);
  const [attachments, setAttachments] = useState<RemoteAttachmentPayload[]>([]);
  const isGoalDraft = Boolean(codexGoal && isCodexGoalCommand(promptDraft));
  const willSendNow = canDeliverNow || (canSendGoalNow && isGoalDraft);
  const attachmentPreviews = useMemo(() => attachments.flatMap((attachment, index) => (
    isRasterImageAttachment(attachment)
      ? [{ index, media_type: attachment.media_type, data: attachment.data }]
      : []
  )), [attachments]);
  const [cursorIndex, setCursorIndex] = useState<number>(promptDraft.length);
  const [slashIndex, setSlashIndex] = useState<number>(0);
  const [dismissedSlashKey, setDismissedSlashKey] = useState<string | null>(null);
  const attachMenuOpen = openPopover === 'attach';
  const permMenuOpen = openPopover === 'perm';
  const modelMenuOpen = openPopover === 'model';
  const effortMenuOpen = openPopover === 'effort';

  const effectiveCursor = Math.max(0, Math.min(promptDraft.length, cursorIndex));
  const rawSlashMatch = useMemo(
    () =>
      resolveComposerAutocomplete({
        text: promptDraft,
        cursorIndex: effectiveCursor,
        skills: [],
        workspaceFiles: [],
        isEn,
        agentId: session.agent,
        codexGoal,
        nativeCommands,
        disableFileMention: true,
      }),
    [effectiveCursor, isEn, promptDraft, session.agent, codexGoal, nativeCommands],
  );
  const slashTokenKey = rawSlashMatch ? `${rawSlashMatch.mode}:${rawSlashMatch.tokenStart}:${rawSlashMatch.query}` : null;
  useEffect(() => {
    if (dismissedSlashKey && slashTokenKey !== dismissedSlashKey) setDismissedSlashKey(null);
  }, [dismissedSlashKey, slashTokenKey]);
  const slashMatch = slashTokenKey && slashTokenKey === dismissedSlashKey ? null : rawSlashMatch;

  const syncCursor = (el?: HTMLTextAreaElement | null) => {
    const target = el ?? textareaRef.current;
    if (!target) return;
    setCursorIndex(typeof target.selectionStart === 'number' ? target.selectionStart : target.value.length);
  };

  const applySlashItem = (item: ComposerAutocompleteItem) => {
    if (!slashMatch) return;
    const { nextText, nextCursor } = applyAutocompleteSelectionWithCursor(promptDraft, slashMatch, item);
    setSlashIndex(0);
    setDismissedSlashKey(computeAcceptedSlashDismissKey(nextText, nextCursor));
    onPromptDraftChange(nextText);
    setCursorIndex(nextCursor);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      try { el.setSelectionRange(nextCursor, nextCursor); } catch { /* ignore */ }
    });
  };

  useEffect(() => {
    setAttachments([]);
    setSelectedModel('');
    setOpenPopover(null);
    setSlashIndex(0);
    setDismissedSlashKey(null);
  }, [session.hubSessionId, session.runnerId]);

  useEffect(() => {
    if (!restoredAttachments || restoredAttachments.seq <= 0 || restoredAttachments.items.length === 0) return;
    setAttachments((prev) => [...prev, ...restoredAttachments.items].slice(0, MAX_REMOTE_ATTACHMENTS));
  }, [restoredAttachments]);

  const measurePopover = useCallback(() => {
    if (!openPopover || openPopover === 'model' || typeof window === 'undefined') return;
    const anchorEl =
      openPopover === 'attach'
        ? plusBtnRef.current
        : openPopover === 'effort'
          ? effortBtnRef.current
          : permBtnRef.current;
    const desiredDesktopWidth =
      openPopover === 'effort' ? 316 : openPopover === 'attach' ? 216 : 228;
    const bounds = computeComposerPopoverBounds({
      vpW: Math.round(window.visualViewport?.width ?? window.innerWidth),
      vpH: Math.round(window.visualViewport?.height ?? window.innerHeight),
      windowInnerH: window.innerHeight,
      isMobile,
      triggerRect: anchorEl?.getBoundingClientRect() ?? null,
      cardRect: formRef.current?.getBoundingClientRect() ?? null,
      desiredDesktopWidth,
      alignRight: openPopover === 'effort',
      cssZoom: getActiveCssZoom(),
    });
    if (!bounds) return;
    const next: CSSProperties = {
      position: 'fixed',
      left: `${bounds.left}px`,
      right: bounds.right === 'auto' ? 'auto' : `${bounds.right}px`,
      bottom: `${bounds.bottom}px`,
      top: 'auto',
      width: bounds.width === 'auto' ? 'auto' : `${bounds.width}px`,
      ...(bounds.width === 'auto' ? { maxWidth: 'none' } : {}),
      maxHeight: `${bounds.maxHeight}px`,
    };
    setPopoverStyle((prev) =>
      prev &&
      prev.left === next.left &&
      prev.right === next.right &&
      prev.bottom === next.bottom &&
      prev.width === next.width &&
      prev.maxHeight === next.maxHeight
        ? prev
        : next,
    );
  }, [isMobile, openPopover]);

  useLayoutEffect(() => {
    if (!openPopover) {
      setPopoverStyle(null);
      return;
    }
    measurePopover();
  }, [measurePopover, openPopover]);

  useEffect(() => {
    if (!openPopover) return;
    let rafId: number | null = null;
    const onReflow = (evt?: Event) => {
      if (evt?.type === 'scroll' && evt.target instanceof Node && popoverRef.current?.contains(evt.target)) {
        return;
      }
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measurePopover();
      });
    };
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      const targetEl = target instanceof Element ? target : null;
      if (!target) return;
      if (
        popoverRef.current?.contains(target) ||
        plusBtnRef.current?.contains(target) ||
        permBtnRef.current?.contains(target) ||
        modelBtnRef.current?.contains(target) ||
        effortBtnRef.current?.contains(target) ||
        targetEl?.closest('[data-composer-popover]') ||
        targetEl?.closest('[data-ah-composer-popover]')
      ) {
        return;
      }
      setOpenPopover(null);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        setOpenPopover(null);
      }
    };
    const unregisterBack = registerOverlayBackHandler(() => setOpenPopover(null));
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onReflow, { passive: true });
    window.addEventListener('scroll', onReflow, { capture: true, passive: true });
    window.visualViewport?.addEventListener('resize', onReflow);
    window.visualViewport?.addEventListener('scroll', onReflow);
    return () => {
      unregisterBack();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
      window.visualViewport?.removeEventListener('resize', onReflow);
      window.visualViewport?.removeEventListener('scroll', onReflow);
    };
  }, [measurePopover, openPopover]);

  const addFiles = async (files: FileList | File[]) => {
    const fileArr = Array.from(files);
    const availableSlots = Math.max(0, MAX_REMOTE_ATTACHMENTS - attachments.length);
    if (availableSlots === 0) {
      onToast?.(
        isEn
          ? `Maximum ${MAX_REMOTE_ATTACHMENTS} attachments per message.`
          : `单条指令最多附带 ${MAX_REMOTE_ATTACHMENTS} 个附件`,
      );
      return;
    }
    const next: RemoteAttachmentPayload[] = [];
    let skippedEmpty = 0;
    let skippedLarge = 0;
    let failedRead = 0;
    let droppedOverflow = 0;
    for (const f of fileArr) {
      const sizeStatus = validateRemoteAttachmentSize(f.size);
      if (sizeStatus === 'empty') {
        skippedEmpty += 1;
        continue;
      }
      if (sizeStatus === 'too_large') {
        skippedLarge += 1;
        continue;
      }
      if (next.length >= availableSlots) {
        droppedOverflow += 1;
        continue;
      }
      const parsed = await readFileAsRemoteAttachment(f);
      if (parsed) next.push(parsed);
      else failedRead += 1;
    }
    if (next.length > 0) {
      setAttachments((prev) => [...prev, ...next].slice(0, MAX_REMOTE_ATTACHMENTS));
      triggerTactileFeedback('tick');
    }
    if (skippedEmpty > 0) {
      onToast?.(
        isEn
          ? `Skipped ${skippedEmpty} empty file(s) (0 B).`
          : `已跳过 ${skippedEmpty} 个空文件（0 B 不支持上传）`,
      );
    } else if (skippedLarge > 0) {
      onToast?.(
        isEn
          ? `Skipped ${skippedLarge} file(s) exceeding the 7.5 MB attachment limit.`
          : `已跳过 ${skippedLarge} 个超过 7.5 MB 上限的附件`,
      );
    } else if (failedRead > 0) {
      onToast?.(isEn ? 'Failed to read selected attachment.' : '读取所选附件失败，请重试');
    } else if (droppedOverflow > 0) {
      onToast?.(
        isEn
          ? `Only up to ${MAX_REMOTE_ATTACHMENTS} attachments are supported per message.`
          : `最多支持附带 ${MAX_REMOTE_ATTACHMENTS} 个附件，超出部分已忽略`,
      );
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  const handleFormSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const text = promptDraft.trim();
    if (!text && attachments.length === 0) return;
    if (isGoalDraft && attachments.length) {
      onToast?.(isEn ? 'Send images in a separate message.' : '图片请单独发送');
      return;
    }
    if (!willSendNow && queuedPrompt && (text.startsWith('/') || queuedPrompt.startsWith('/'))) {
      onToast?.(isEn ? 'Send or remove the pending message first.' : '请先发送或移除待发区中的消息');
      return;
    }
    const pendingAttachments = attachments;
    setAttachments([]);
    setOpenPopover(null);
    void onSubmitPrompt({
      prompt: text || (isEn ? 'Inspect the attached file(s).' : '请查看附件内容。'),
      model: selectedModel || (session.agent === 'codex' ? session.model : undefined),
      permissionMode,
      effort: effectiveEffort === 'xhigh' ? effortChoices.highest : (effectiveEffort || undefined),
      attachments: pendingAttachments.length > 0 ? pendingAttachments : undefined,
    });
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const native = e.nativeEvent as KeyboardEvent & { keyCode?: number };
    const composing =
      native.isComposing ||
      native.keyCode === 229 ||
      (lastCompEndRef.current !== null && Math.abs(e.timeStamp - lastCompEndRef.current) < 50);
    if (composing) return;
    if (slashMatch && slashMatch.items.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIndex((i) => (i + 1) % slashMatch.items.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIndex((i) => (i - 1 + slashMatch.items.length) % slashMatch.items.length); return; }
      if (e.key === 'Escape') { e.preventDefault(); if (slashTokenKey) setDismissedSlashKey(slashTokenKey); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.altKey)) {
        e.preventDefault();
        const chosen = slashMatch.items[slashIndex] ?? slashMatch.items[0];
        if (chosen) applySlashItem(chosen);
        return;
      }
    }
    if (isMobile) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      formRef.current?.requestSubmit();
    }
  };

  const canSend = Boolean(promptDraft.trim() || attachments.length > 0);
  const currentPerm = composerPermission(permissionMode);
  const effortLabel = composerEffortLabel(effectiveEffort, isEn);
  const effectiveModelOptions: ReadonlyArray<RemoteAgentModelChoice> =
    modelOptions.length > 0
      ? modelOptions
      : [{ id: '', displayName: isEn ? 'Default model' : '默认模型', isDefault: true }];
  const modelTriggerLabel = formatRemoteModelTriggerLabel(selectedModel, effectiveModelOptions, session.model, isEn);

  const openSlashMenu = () => {
    setOpenPopover(null);
    if (slashMatch) {
      if (slashTokenKey) setDismissedSlashKey(slashTokenKey);
      return;
    }
    const next = promptDraft.trim().startsWith('/') ? promptDraft : `/${promptDraft}`;
    setDismissedSlashKey(null);
    setSlashIndex(0);
    onPromptDraftChange(next);
    setCursorIndex(1);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      try { el.setSelectionRange(1, 1); } catch { /* ignore */ }
    });
  };

  return (
    <div className="remote-composer-shell ah-composer-shell">
      {queuedPrompt || queuedAttachmentCount > 0 ? (
        <div className="ah-queued-banner">
          <span className="ah-queued-text">
            <strong style={{ color: 'var(--cds-clay-ink)' }}>
              {isEn ? 'Pending: ' : '待发区：'}
            </strong>
            {queuedPrompt}
            {queuedAttachmentCount > 0 ? (
              <span className="ah-queued-attach-tag">
                {isEn ? ` (+${queuedAttachmentCount} file${queuedAttachmentCount > 1 ? 's' : ''})` : `（+${queuedAttachmentCount} 附件）`}
              </span>
            ) : null}
          </span>
          <div className="ah-queued-actions">
            {canDeliverNow ? (
              <button type="button" className="remote-card-mini-copy" onClick={onFlushQueuedNow}>
                <span>{isEn ? 'Send Now' : '立即发送'}</span>
              </button>
            ) : null}
            <button type="button" className="remote-card-mini-copy" onClick={onEditQueued}>
              <span>{isEn ? 'Edit' : '编辑'}</span>
            </button>
            <button type="button" className="remote-card-mini-copy" onClick={onCancelQueued}>
              <span>{isEn ? 'Cancel' : '取消'}</span>
            </button>
          </div>
        </div>
      ) : null}

      <ComposerSlashAndFileMenu
        match={slashMatch}
        activeIndex={slashIndex}
        onHoverIndex={setSlashIndex}
        onSelect={applySlashItem}
        isEn={isEn}
        agentId={session.agent}
      />

      <form ref={formRef} className="remote-composer-card ah-composer-card" onSubmit={handleFormSubmit}>
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              void addFiles(e.target.files);
              e.target.value = '';
            }
          }}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              void addFiles(e.target.files);
              e.target.value = '';
            }
          }}
        />

        <RemoteMessageImages
          images={attachmentPreviews}
          align="composer"
          isEn={isEn}
          onRemove={(index) => setAttachments((prev) => prev.filter((_, itemIndex) => itemIndex !== attachmentPreviews[index]!.index))}
        />
        {attachments.length > attachmentPreviews.length ? (
          <div className="ah-composer-attachments">
            {attachments.map((att, idx) => isRasterImageAttachment(att) ? null : (
              <span key={`${att.name}-${idx}`} className="ah-composer-attach-chip">
                <IconPaperclip size={11} />
                <span className="ah-composer-attach-name">{att.name}</span>
                <button
                  type="button"
                  className="remote-search-clear"
                  aria-label={isEn ? 'Remove attachment' : '移除附件'}
                  onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                >
                  <IconClose size={10} />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <label htmlFor={inputId} className="visually-hidden">
          {isEn ? 'Message remote workstation' : '向远端工作站发送指令'}
        </label>
        <textarea
          ref={textareaRef}
          id={inputId}
          className="ah-composer-textarea"
          rows={1}
          placeholder={
            isRemoteRunning
              ? (isEn ? 'Send when this turn finishes…' : '本轮结束后自动发送…')
              : !browserOnline || !session.online
                ? (isEn ? `Waiting for ${runnerLabel} · message will queue and auto-send…` : `等待 ${runnerLabel} 就绪 · 输入内容将暂存待发区…`)
                : (isEn ? 'Message or type / for commands…' : '发送消息，输入 / 选择命令…')
          }
          value={promptDraft}
          onChange={(e) => {
            setSlashIndex(0);
            onPromptDraftChange(e.target.value);
            syncCursor(e.target);
          }}
          onSelect={(e) => syncCursor(e.currentTarget)}
          onClick={(e) => syncCursor(e.currentTarget)}
          onKeyUp={(e) => syncCursor(e.currentTarget)}
          onPaste={handlePaste}
          onCompositionEnd={(e) => {
            lastCompEndRef.current = e.timeStamp;
            syncCursor(e.currentTarget);
          }}
          onKeyDown={handleKeyDown}
        />

        <div className="ah-composer-toolbar">
          <button
            ref={plusBtnRef}
            type="button"
            className={`ah-composer-plus-btn${attachMenuOpen ? ' is-active' : ''}`}
            aria-expanded={attachMenuOpen}
            aria-label={isEn ? 'Attach image or file' : '上传图片或文件'}
            title={isEn ? 'Attach image, file or slash command' : '上传图片、文件附件或斜杠命令'}
            onClick={() => setOpenPopover((prev) => (prev === 'attach' ? null : 'attach'))}
          >
            <IconPlus size={15} />
          </button>

          <div className="ah-composer-tools-left">
            <div className="ah-composer-menu-wrap">
              <button
                ref={modelBtnRef}
                type="button"
                className={`ah-composer-pill-btn${modelMenuOpen || Boolean(selectedModel) ? ' is-active' : ''}`}
                aria-expanded={modelMenuOpen}
                aria-label={isEn ? 'Select model' : '选择模型'}
                title={selectedModel || session.model || modelTriggerLabel}
                onClick={() => setOpenPopover((prev) => (prev === 'model' ? null : 'model'))}
              >
                {selectedModel || session.model ? (
                  <ModelVendorIcon modelId={selectedModel || session.model} displayName={modelTriggerLabel} size={12} />
                ) : (
                  <IconSpark size={12} />
                )}
                <span className="ah-composer-model-label">
                  {modelTriggerLabel}
                </span>
              </button>
            </div>

            <div className="ah-composer-menu-wrap">
              <button
                ref={permBtnRef}
                type="button"
                className={`ah-composer-pill-btn${permMenuOpen || permissionMode === 'bypassPermissions' ? ' is-active' : ''}`}
                aria-expanded={permMenuOpen}
                title={isEn ? currentPerm.en : currentPerm.zh}
                onClick={() => setOpenPopover((prev) => (prev === 'perm' ? null : 'perm'))}
              >
                <IconSliders size={12} />
                <span>{isEn ? (isMobile ? currentPerm.shortEn : currentPerm.en) : currentPerm.zh}</span>
              </button>
            </div>

            <div className="ah-composer-menu-wrap">
              <button
                ref={effortBtnRef}
                type="button"
                className={`ah-composer-pill-btn${effortMenuOpen || Boolean(effort) ? ' is-active' : ''}`}
                aria-expanded={effortMenuOpen}
                aria-label={isEn ? 'Thinking effort' : '思考强度'}
                title={effortLabel}
                onClick={() => setOpenPopover((prev) => (prev === 'effort' ? null : 'effort'))}
              >
                <IconSpark size={12} />
                <span>{effortLabel}</span>
              </button>
            </div>
          </div>

          <div className="ah-composer-tools-right">
            {isRemoteRunning ? (
              <button
                type="button"
                className="ah-composer-send-btn is-stop"
                disabled={cmdBusy}
                aria-label={isEn ? 'Stop current turn' : '中断当前执行'}
                title={isEn ? 'Stop' : '中断'}
                onClick={onInterrupt}
              >
                <IconStop size={13} />
              </button>
            ) : null}
            {!isRemoteRunning || canSend ? (
              <button
                type="submit"
                className="ah-composer-send-btn"
                disabled={!canSend}
                aria-label={!willSendNow ? (isEn ? 'Add to pending queue' : '加入待发区') : (isEn ? 'Send prompt' : '发送指令')}
                title={!willSendNow ? (isEn ? 'Pending queue' : '暂存待发区') : (isEn ? 'Send' : '发送')}
              >
                <IconArrowUp size={15} />
              </button>
            ) : null}
          </div>
        </div>
      </form>
      <AgentHubComposerPopover
        openPopover={openPopover && openPopover !== 'model' ? openPopover : null}
        popoverRef={popoverRef}
        popoverStyle={popoverStyle}
        isEn={isEn}
        permissionMode={permissionMode}
        effort={effectiveEffort}
        supportedEfforts={effortChoices.supported}
        onUploadImages={() => { setOpenPopover(null); imageInputRef.current?.click(); }}
        onUploadFiles={() => { setOpenPopover(null); fileInputRef.current?.click(); }}
        onOpenSlash={openSlashMenu}
        onSelectPermission={setPermissionMode}
        onSelectEffort={(next) => {
          setEffort(next);
          triggerTactileFeedback('tick');
        }}
        onClose={() => setOpenPopover(null)}
      />
      <RemoteModelPickerPopover
        open={modelMenuOpen}
        options={effectiveModelOptions}
        selectedModelId={selectedModel}
        agentLabel={session.agent || 'AgentHub'}
        isEn={isEn}
        isMobile={isMobile}
        anchorRef={modelBtnRef}
        composerCardRef={formRef}
        onSelectModel={setSelectedModel}
        onClose={() => setOpenPopover(null)}
      />
    </div>
  );
});
