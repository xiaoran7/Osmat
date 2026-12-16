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
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { MESSAGES } from '../i18n/messages';
import { runningSendIntent } from '../lib/sendIntent';
import type { RunningSendMode } from '../state/uiPreferences';
import type { RemoteDraft } from '../state/useRemotePromptQueue';
import type { RemoteContextUsage } from '@xiaoran7/agenthub-remote-core/fold';
import { RemoteContextButton } from './RemoteContextButton';
import { useRemoteComposerPreferences } from '../state/useRemoteComposerPreferences';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { isRasterImageAttachment } from '@xiaoran7/agenthub-remote-core/fold';
import { isCodexGoalCommand, type NativeSlashCommand } from '../lib/agentSlashCommands';
import {
  formatRemoteModelTriggerLabel,
  resolveRemoteAgentModelOptions,
  type RemoteAgentModelChoice,
} from '../lib/agenthubWorkspaceFormat';
import type { SendRemotePromptOptions } from '../state/useAgentHubActions';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { useComposerPopoverStyle } from './ComposerModelPopover';
import { isTextAttachment } from './ComposerAuxiliaryBars';
import { ComposerEffortButton } from './ComposerEffortOptions';
import { ComposerEffortPopover } from './ComposerToolsPopovers';
import { ComposerPermissionButton, ComposerToolbar, useComposerVoice } from './ComposerToolbar';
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

export type RemoteAttachmentPayload = NonNullable<SendRemotePromptOptions['attachments']>[number];
export const MAX_REMOTE_ATTACHMENT_BYTES = Math.floor(7.5 * 1024 * 1024);
export const MAX_REMOTE_ATTACHMENTS = 4;
import {
  IconChevronDown,
  IconClose,
  IconPaperclip,
  IconPlus,
} from './Icons';

export type AgentHubComposerSubmitPayload = RemoteDraft;

export interface AgentHubComposerProps {
  jumpToLatest?: ReactNode;
  session: RemoteSessionInfo;
  runnerLabel: string;
  contextUsage?: RemoteContextUsage | null;
  modelOptions?: ReadonlyArray<RemoteAgentModelChoice>;
  codexGoal?: boolean;
  nativeCommands?: ReadonlyArray<NativeSlashCommand>;
  isMobile: boolean;
  isEn: boolean;
  stageVisible?: boolean;
  isControlled?: boolean;
  isRemoteRunning: boolean;
  cmdBusy: boolean;
  browserOnline: boolean;
  canDeliverNow?: boolean;
  canSteer?: boolean;
  runningSend?: RunningSendMode;
  queueLength?: number;
  sendingQueued?: boolean;
  queuedState?: 'waiting' | 'sending' | 'failed';
  queueIndex?: number;
  onQueueIndexChange?: (index: number) => void;
  canSendGoalNow?: boolean;
  promptDraft: string;
  queuedPrompt: string;
  queuedAttachmentCount?: number;
  attachments: RemoteAttachmentPayload[];
  setAttachments: Dispatch<SetStateAction<RemoteAttachmentPayload[]>>;
  onPromptDraftChange: (next: string) => void;
  onSubmitPrompt: (payload: AgentHubComposerSubmitPayload, queue?: boolean) => Promise<void>;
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
  jumpToLatest,
  session,
  codexGoal,
  nativeCommands,
  runnerLabel,
  modelOptions = [],
  isMobile,
  isEn,
  stageVisible = true,
  isControlled: _isControlled,
  isRemoteRunning,
  cmdBusy,
  browserOnline,
  canDeliverNow = browserOnline && session.online && !cmdBusy && !isRemoteRunning,
  canSendGoalNow = false,
  contextUsage,
  canSteer = false,
  runningSend,
  queueLength = 1,
  sendingQueued = false,
  queuedState,
  queueIndex = 0,
  onQueueIndexChange,
  promptDraft,
  queuedPrompt,
  queuedAttachmentCount = 0,
  attachments = [],
  setAttachments,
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
  const locale = isEn ? 'en' : 'zh';
  const copy = MESSAGES[locale];
  const formRef = useRef<HTMLFormElement | null>(null);
  const submitting = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const voice = useComposerVoice(
    stageVisible ? JSON.stringify([session.runnerId, session.hubSessionId, session.agent]) : null,
    textareaRef, locale, onPromptDraftChange, onToast,
  );
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const plusBtnRef = useRef<HTMLButtonElement | null>(null);
  const permBtnRef = useRef<HTMLButtonElement | null>(null);
  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const effortBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const lastCompEndRef = useRef<number | null>(null);

  const [openPopover, setOpenPopover] = useState<'attach' | 'perm' | 'model' | 'effort' | 'context' | null>(null);
  useEffect(() => {
    if (!stageVisible) setOpenPopover(null);
  }, [stageVisible]);
  const popoverStyle = useComposerPopoverStyle({
    open: openPopover === 'attach' || openPopover === 'perm',
    anchorRef: openPopover === 'attach' ? plusBtnRef : permBtnRef,
    composerCardRef: formRef,
    isMobile,
    desiredDesktopWidth: openPopover === 'attach' ? 216 : 228,
  });
  const {
    selectedModel, setSelectedModel, permissionMode, setPermissionMode, effectiveEffort, setEffort, supportedEfforts,
    modelOptions: effectiveModelOptions,
  } = useRemoteComposerPreferences(
    session, modelOptions.length > 0
      ? modelOptions : resolveRemoteAgentModelOptions(null, session.agent, { isEn, currentModelId: session.model }),
    stageVisible, () => onToast?.(isEn ? 'Saved here. Sync will retry later.' : '已保存在本机，稍后重试同步'),
  );
  const isGoalDraft = Boolean(codexGoal && isCodexGoalCommand(promptDraft));
  const allowSteer = canSteer && !promptDraft.trimStart().startsWith('/');
  const queueDefault = runningSendIntent(runningSend) === 'queue';
  const willSendNow = canDeliverNow || (canSendGoalNow && isGoalDraft) || (allowSteer && !queueDefault);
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
  const slashMatch = voice.active || (slashTokenKey && slashTokenKey === dismissedSlashKey) ? null : rawSlashMatch;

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
    if (!openPopover) return;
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
    const unregisterBack = registerOverlayBackHandler(() => setOpenPopover(null));
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      unregisterBack();
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [openPopover]);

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

  const submit = (alternate = false) => {
    if (voice.active || submitting.current) return;
    const text = promptDraft.trim();
    if (!text && attachments.length === 0) return;
    if (isGoalDraft && attachments.length) {
      onToast?.(isEn ? 'Send images in a separate message.' : '图片请单独发送');
      return;
    }
    submitting.current = true;
    setOpenPopover(null);
    void onSubmitPrompt({
      prompt: text || (isEn ? 'Inspect the attached file(s).' : '请查看附件内容。'),
      model: selectedModel || (session.agent === 'codex' ? session.model : undefined),
      permissionMode,
      effort: effectiveEffort || undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
    }, runningSendIntent(runningSend, alternate) === 'queue').finally(() => { submitting.current = false; });
  };

  const handleFormSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    submit();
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
    if ((isMobile && !e.ctrlKey) || voice.active) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (!e.repeat) submit(e.ctrlKey);
    }
  };

  const canSend = Boolean(promptDraft.trim() || attachments.length > 0);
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
              {queuedState === 'failed' ? (isEn ? 'Paused · delivery failed ' : '未送达 · 队列暂停 ')
                : queuedState === 'sending' ? (isEn ? 'Sending ' : '发送中 ')
                : isEn ? `Queued (${queueLength}) ` : `队列（${queueLength}）`}
            </strong>
            {queuedPrompt}
            {queuedAttachmentCount > 0 ? (
              <span className="ah-queued-attach-tag">
                {isEn ? ` (+${queuedAttachmentCount} file${queuedAttachmentCount > 1 ? 's' : ''})` : `（+${queuedAttachmentCount} 附件）`}
              </span>
            ) : null}
          </span>
          <div className="ah-queued-actions">
            {queueLength > 1 && onQueueIndexChange && (
              <button type="button" className="remote-card-mini-copy" aria-label={isEn ? 'Next queued message' : '查看下一条排队消息'}
                onClick={() => onQueueIndexChange((queueIndex + 1) % queueLength)}>
                {queueIndex + 1}/{queueLength} <IconChevronDown size={12} />
              </button>
            )}
            {canSteer && queuedState !== 'failed' && !queuedPrompt.startsWith('/') && !sendingQueued ? (
              <button type="button" className="remote-card-mini-copy" onClick={onFlushQueuedNow}>
                <span>{isEn ? 'Send Now' : '立即发送'}</span>
              </button>
            ) : null}
            <button type="button" disabled={sendingQueued || canSend} className="remote-card-mini-copy" onClick={onEditQueued}>
              <span>{isEn ? 'Edit' : '编辑'}</span>
            </button>
            <button type="button" disabled={sendingQueued} className="remote-card-mini-copy" onClick={onCancelQueued}>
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
          {copy.messageWorkstation}
        </label>
        <div className="remote-composer-input-wrapper">
          <textarea
            ref={textareaRef}
            id={inputId}
            rows={1}
            placeholder={
              isRemoteRunning
                ? allowSteer && !queueDefault ? copy.remoteSteerPlaceholder : copy.remoteQueuePlaceholder
                : !browserOnline || !session.online
                  ? copy.remoteOfflinePlaceholder
                  : copy.composerPlaceholder
            }
            title={runnerLabel}
            value={promptDraft}
            onChange={(event) => {
              setSlashIndex(0);
              onPromptDraftChange(event.target.value);
              syncCursor(event.target);
            }}
            onSelect={(event) => syncCursor(event.currentTarget)}
            onClick={(event) => syncCursor(event.currentTarget)}
            onKeyUp={(event) => syncCursor(event.currentTarget)}
            onPaste={handlePaste}
            onCompositionEnd={(event) => {
              lastCompEndRef.current = event.timeStamp;
              syncCursor(event.currentTarget);
            }}
            onKeyDown={handleKeyDown}
          />
          <RemoteContextButton usage={contextUsage} cumulative={session.totalTokens} model={session.model}
            open={openPopover === 'context'} isEn={isEn} isMobile={isMobile} card={formRef}
            toggle={() => setOpenPopover(prev => prev === 'context' ? null : 'context')} />
        </div>

        <ComposerToolbar voice={voice} jumpToLatest={jumpToLatest} canSend={canSend}
          sendLabel={willSendNow ? (allowSteer ? copy.sendSteer : copy.sendBtn) : copy.addToQueue}
          alternate={allowSteer ? { label: queueDefault ? copy.steerBtn : copy.queueBtn, run: () => submit(true) } : undefined}
          onStop={isRemoteRunning ? onInterrupt : undefined} stopDisabled={cmdBusy}
          stopLabel={copy.stopBtn}>
          <button
            ref={plusBtnRef}
            type="button"
            className={`composer-tool-btn is-icon-only is-add-plus${attachMenuOpen ? ' active' : ''}`}
            aria-expanded={attachMenuOpen}
            aria-label={copy.attachFile}
            title={copy.attachFileHint}
            onClick={() => setOpenPopover((prev) => (prev === 'attach' ? null : 'attach'))}
          >
            <IconPlus size={20} />
          </button>

          <div className="ah-composer-tools-left">
            <div className="composer-tier-wrap is-model-wrap">
              <button
                ref={modelBtnRef}
                type="button"
                className="composer-tool-btn is-model"
                aria-expanded={modelMenuOpen}
                aria-label={copy.selectModel}
                aria-description={modelTriggerLabel}
                title={selectedModel || session.model || modelTriggerLabel}
                onClick={() => setOpenPopover((prev) => (prev === 'model' ? null : 'model'))}
              >
                <ModelVendorIcon modelId={selectedModel || session.model} displayName={modelTriggerLabel} size={16} />
                <span className="composer-model-label">{modelTriggerLabel}</span>
                <IconChevronDown size={12} className="composer-tool-caret" />
              </button>
            </div>

            <div className="composer-tier-wrap">
              <ComposerEffortButton value={effectiveEffort} isEn={isEn} open={effortMenuOpen} buttonRef={effortBtnRef}
                onClick={() => setOpenPopover(prev => prev === 'effort' ? null : 'effort')} />
            </div>
            <div className="composer-tier-wrap">
              <ComposerPermissionButton mode={permissionMode} buttonRef={permBtnRef} isEn={isEn} open={permMenuOpen}
                onClick={() => setOpenPopover(prev => prev === 'perm' ? null : 'perm')} />
            </div>
          </div>
        </ComposerToolbar>
      </form>
      <AgentHubComposerPopover
        openPopover={attachMenuOpen || permMenuOpen ? openPopover : null}
        popoverRef={popoverRef}
        popoverStyle={popoverStyle}
        isEn={isEn}
        permissionMode={permissionMode}
        onUploadImages={() => { setOpenPopover(null); imageInputRef.current?.click(); }}
        onUploadFiles={() => { setOpenPopover(null); fileInputRef.current?.click(); }}
        onOpenSlash={openSlashMenu}
        onSelectPermission={setPermissionMode}
        onClose={() => setOpenPopover(null)}
      />
      {effortMenuOpen ? (
        <ComposerEffortPopover value={effectiveEffort} supported={supportedEfforts} isEn={isEn} onSelect={setEffort}
          isMobile={isMobile} anchorRef={effortBtnRef} composerCardRef={formRef}
          modelLabel={modelTriggerLabel} onOpenModel={() => setOpenPopover('model')} />
      ) : null}
      <RemoteModelPickerPopover
        open={modelMenuOpen}
        options={effectiveModelOptions}
        selectedModelId={selectedModel || session.model || ''}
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
