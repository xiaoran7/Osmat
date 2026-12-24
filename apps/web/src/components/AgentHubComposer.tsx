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
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { MESSAGES } from '../i18n/messages';
import { MAX_REMOTE_ATTACHMENT_BYTES, MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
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
  resolveRemoteAgentModelOptions,
  type RemoteAgentModelChoice,
} from '../lib/agenthubWorkspaceFormat';
import type { SendRemotePromptOptions } from '../state/useAgentHubActions';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { useComboboxAria } from '../utils/useAccessibleOverlay';
import { useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { useComposerPopoverStyle } from './ComposerModelPopover';
import { isTextAttachment } from './ComposerAuxiliaryBars';
import {
  createRemoteEnvelopeBudgetTracker,
  createSerializedAttachmentQueue,
  getRemoteAttachmentClientId,
  handleComposerPasteEvent,
  inferImageMediaType,
  syncRemoveRemoteAttachmentById,
  type SerializedAttachmentQueue,
} from '../lib/composerAttachmentIntake';
import {
  exceedsRemoteCommandBudget,
  REMOTE_PAYLOAD_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_ZH,
} from '../lib/composerSubmitPreflight';
import { ComposerInput, ComposerPermissionButton, ComposerToolbar, useComposerVoice } from './ComposerToolbar';
import {
  AgentHubComposerPopover,
  RemoteModelControl,
} from './ComposerRemoteControls';
import {
  applyAutocompleteSelectionWithCursor,
  ComposerSlashAndFileMenu,
  computeAcceptedSlashDismissKey,
  resolveComposerAutocomplete,
  type ComposerAutocompleteItem,
} from './ComposerSlashAndFileMenu';
import { registerOverlayBackHandler } from './Primitives';
import { RemoteMessageImages } from './RemoteMessageImages';

export type RemoteAttachmentPayload = NonNullable<SendRemotePromptOptions['attachments']>[number];
export { MAX_REMOTE_ATTACHMENT_BYTES };
import {
  IconChevronDown,
  IconClose,
  IconPaperclip,
  IconPlus,
} from './Icons';

export type AgentHubComposerSubmitPayload = RemoteDraft;

export interface AgentHubComposerProps {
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
  turnTransition?: 'starting' | 'stopping';
  cmdBusy: boolean;
  controlPending?: boolean;
  browserOnline: boolean;
  desktopOccupied?: boolean;
  canDeliverNow?: boolean;
  canEnqueuePrompt?: boolean;
  writeBlockedReason?: string;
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
  isInputActiveRef?: MutableRefObject<() => boolean>;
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

export function computeOpenSlashDraft(draft: string): { nextText: string; nextCursor: number } {
  const trimmedStart = draft.trimStart();
  if (trimmedStart.startsWith('/')) {
    const wsIdx = trimmedStart.search(/\s/);
    return {
      nextText: trimmedStart,
      nextCursor: wsIdx >= 0 ? wsIdx : trimmedStart.length,
    };
  }
  return { nextText: `/${draft}`, nextCursor: 1 };
}

export const AgentHubComposer = memo(function AgentHubComposer({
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
  turnTransition,
  cmdBusy,
  controlPending = false,
  browserOnline,
  desktopOccupied = false,
  canDeliverNow = browserOnline && session.online && !cmdBusy && !isRemoteRunning && !desktopOccupied,
  canEnqueuePrompt = !controlPending && !desktopOccupied,
  writeBlockedReason = '',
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
  isInputActiveRef,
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
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const sessionScopeKey = `${session.runnerId}\0${session.hubSessionId}\0${session.agent ?? ''}`;
  const sessionScopeKeyRef = useRef<string>(sessionScopeKey);
  sessionScopeKeyRef.current = sessionScopeKey;
  const attachmentsRef = useRef<RemoteAttachmentPayload[]>(attachments);
  attachmentsRef.current = attachments;
  const promptDraftRef = useRef<string>(promptDraft);
  promptDraftRef.current = promptDraft;
  const intakeQueueRef = useRef<SerializedAttachmentQueue | null>(null);
  if (!intakeQueueRef.current) intakeQueueRef.current = createSerializedAttachmentQueue();
  const imeGuard = useImeCompositionGuard({ scopeKey: stageVisible ? sessionScopeKey : null });
  const voiceActiveRef = useRef(voice.active);
  voiceActiveRef.current = voice.active;
  useEffect(() => {
    if (!isInputActiveRef) return;
    isInputActiveRef.current = () => {
      if (imeGuard.isComposing() || voiceActiveRef.current) return true;
      const el = textareaRef.current;
      return Boolean(el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number' && el.selectionStart !== el.selectionEnd);
    };
    return () => { isInputActiveRef.current = () => false; };
  }, [imeGuard, isInputActiveRef]);

  const [openPopover, setOpenPopover] = useState<'attach' | 'perm' | 'model' | 'context' | null>(null);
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
    modelOptions: effectiveModelOptions, composerSyncStatus,
  } = useRemoteComposerPreferences(
    session, modelOptions.length > 0
      ? modelOptions : resolveRemoteAgentModelOptions(null, session.agent, { isEn, currentModelId: session.model }),
    stageVisible, () => onToast?.(isEn ? 'Saved here. Sync will retry later.' : '已保存在本机，稍后重试同步'),
  );
  const isGoalDraft = Boolean(codexGoal && isCodexGoalCommand(promptDraft));
  const allowSteer = canSteer && !promptDraft.trimStart().startsWith('/');
  const queueDefault = runningSendIntent(runningSend) === 'queue';
  const willSendNow = canDeliverNow || (canSendGoalNow && isGoalDraft) || (allowSteer && !queueDefault);
  const writeBlocked = desktopOccupied || controlPending || (!willSendNow && !canEnqueuePrompt);
  const attachmentPreviews = useMemo(() => attachments.flatMap((attachment) => (
    isRasterImageAttachment(attachment)
      ? [{ id: getRemoteAttachmentClientId(attachment), media_type: attachment.media_type, data: attachment.data }]
      : []
  )), [attachments]);
  const removeAttachmentById = (attachmentId: string) => {
    syncRemoveRemoteAttachmentById(attachmentsRef, setAttachments, attachmentId);
  };
  const [cursorIndex, setCursorIndex] = useState<number>(promptDraft.length);
  const [slashIndex, setSlashIndex] = useState<number>(0);
  const [dismissedSlashKey, setDismissedSlashKey] = useState<string | null>(null);
  const prevSessionScopeRef = useRef<string>(sessionScopeKey);
  useEffect(() => {
    if (prevSessionScopeRef.current === sessionScopeKey) return;
    prevSessionScopeRef.current = sessionScopeKey;
    setCursorIndex(promptDraftRef.current.length);
    setSlashIndex(0);
    setDismissedSlashKey(null);
  }, [sessionScopeKey]);
  const attachMenuOpen = openPopover === 'attach';
  const permMenuOpen = openPopover === 'perm';
  const modelMenuOpen = openPopover === 'model';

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
  const slashCombobox = useComboboxAria({
    open: Boolean(slashMatch && slashMatch.items.length > 0),
    activeIndex: slashIndex,
    itemCount: slashMatch?.items.length ?? 0,
  });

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

  const addFiles = (files: FileList | File[]) => {
    const expectedScopeKey = sessionScopeKeyRef.current;
    const resolvedModel = selectedModel || (session.agent === 'codex' ? session.model : undefined);
    return enqueueAgentHubAttachments(files, {
      queue: intakeQueueRef.current!,
      expectedScopeKey,
      getCurrentScopeKey: () => sessionScopeKeyRef.current,
      getAttachments: () => attachmentsRef.current,
      getPromptDraft: () => promptDraftRef.current,
      commitAttachments: (next) => {
        attachmentsRef.current = [...attachmentsRef.current, ...next];
        setAttachments((prev) => [...prev, ...next]);
        triggerTactileFeedback('tick');
      },
      session,
      commandExtra: {
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        permission_mode: permissionMode,
      },
      isEn,
      onToast,
    });
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    handleComposerPasteEvent(e, {
      currentText: promptDraftRef.current,
      textarea: textareaRef.current,
      onTextChange: (nextText, nextCursor) => {
        promptDraftRef.current = nextText;
        setSlashIndex(0);
        onPromptDraftChange(nextText);
        setCursorIndex(nextCursor);
      },
      onFiles: (files) => { void addFiles(files); },
    });
  };

  const submit = (alternate = false) => {
    if (voice.active || submitting.current) return;
    const queueIntent = runningSendIntent(runningSend, alternate) === 'queue';
    const canDirectNow = canDeliverNow || (canSendGoalNow && isGoalDraft) || (allowSteer && !queueIntent);
    if (desktopOccupied || controlPending || (!canDirectNow && !canEnqueuePrompt)) {
      onToast?.(
        writeBlockedReason ||
          (desktopOccupied
            ? (isEn ? 'Active in Codex Desktop. Close or release it on desktop before sending.' : 'Codex 桌面端正在占用此会话，请先在桌面端关闭或释放后再发送')
            : (isEn ? 'Wait for session control to finish before sending.' : '请等控制权切换完成后再发送')),
      );
      return;
    }
    const text = promptDraft.trim();
    if (!text && attachments.length === 0) return;
    if (isGoalDraft && attachments.length) {
      onToast?.(isEn ? 'Send images in a separate message.' : '图片请单独发送');
      return;
    }
    const prompt = text || (isEn ? 'Inspect the attached file(s).' : '请查看附件内容。');
    const resolvedModel = selectedModel || (session.agent === 'codex' ? session.model : undefined);
    const resolvedEffort = effectiveEffort || undefined;
    const wireAttachments = attachments.length > 0 ? attachments : undefined;
    if (exceedsRemoteCommandBudget({
      mode: 'send_prompt',
      hubSessionId: session.hubSessionId,
      hostGeneration: session.hostGeneration ?? null,
      promptText: prompt,
      attachments: wireAttachments,
      model: resolvedModel,
      effort: resolvedEffort,
      permissionMode,
    })) {
      onToast?.(isEn ? REMOTE_PAYLOAD_TOO_LARGE_EN : REMOTE_PAYLOAD_TOO_LARGE_ZH);
      return;
    }
    imeGuard.reset();
    submitting.current = true;
    setOpenPopover(null);
    void onSubmitPrompt({
      prompt,
      model: resolvedModel,
      permissionMode,
      effort: resolvedEffort,
      attachments: wireAttachments,
    }, queueIntent).finally(() => { submitting.current = false; });
  };

  const handleFormSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    submit();
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (imeGuard.isComposingKeyEvent(e)) return;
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
  const canInterruptTurn =
    !controlPending &&
    session.executionState !== 'releasing_control' &&
    (turnTransition === 'starting' || turnTransition === 'stopping' || (isRemoteRunning && session.controlConnected));

  const openSlashMenu = () => {
    setOpenPopover(null);
    if (slashMatch) {
      if (slashTokenKey) setDismissedSlashKey(slashTokenKey);
      return;
    }
    const { nextText, nextCursor } = computeOpenSlashDraft(promptDraft);
    setDismissedSlashKey(null);
    setSlashIndex(0);
    onPromptDraftChange(nextText);
    setCursorIndex(nextCursor);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      try { el.setSelectionRange(nextCursor, nextCursor); } catch { /* ignore */ }
    });
  };

  return (
    <div className="remote-composer-shell ah-composer-shell">
      {composerSyncStatus === 'unsupported' ? (
        <div className="ah-queued-banner" role="status" data-composer-sync-capability="unsupported">
          <span className="ah-queued-text">
            {isEn
              ? 'Gateway does not support preference sync · Model, effort & permission changes stay on this device'
              : '当前网关不支持偏好同步，模型、思考强度与权限修改仅保存在本机'}
          </span>
        </div>
      ) : null}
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
              <button type="button" className="remote-card-mini-copy"
                aria-label={`${isEn ? 'Next queued message' : '查看下一条排队消息'} · ${queueIndex + 1}/${queueLength}`}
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
        listboxId={slashCombobox.listboxId}
        getOptionId={slashCombobox.getOptionId}
      />

      <form ref={formRef} className="remote-composer-card ah-composer-card" onSubmit={handleFormSubmit}
        onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
        onDrop={event => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          void addFiles(event.dataTransfer.files);
        }}>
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

        <label htmlFor={inputId} className="visually-hidden">
          {copy.messageWorkstation}
        </label>
        <ComposerInput
          attachments={attachments.length > 0 && <>
            <RemoteMessageImages images={attachmentPreviews} align="composer" isEn={isEn}
              onRemove={(index) => {
                const target = attachmentPreviews[index];
                if (target) removeAttachmentById(target.id);
              }} />
            {attachments.length > attachmentPreviews.length && (
              <div className="ah-composer-attachments">
                {attachments.map((att) => {
                  if (isRasterImageAttachment(att)) return null;
                  const attachmentId = getRemoteAttachmentClientId(att);
                  return (
                    <span key={attachmentId} className="ah-composer-attach-chip">
                      <IconPaperclip size={13} />
                      <span className="ah-composer-attach-name">{att.name}</span>
                      <button type="button" className="remote-search-clear"
                        aria-label={`${isEn ? 'Remove attachment' : '移除附件'} ${att.name}`}
                        onClick={() => removeAttachmentById(attachmentId)}>
                        <IconClose size={13} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </>}
          context={<RemoteContextButton usage={contextUsage} cumulative={session.totalTokens} model={session.model}
            open={openPopover === 'context'} isEn={isEn} isMobile={isMobile} card={formRef}
            toggle={() => setOpenPopover(prev => prev === 'context' ? null : 'context')} />}
        >
          <textarea
            ref={textareaRef}
            id={inputId}
            rows={1}
            {...slashCombobox.comboboxProps}
            placeholder={
              desktopOccupied && writeBlockedReason
                ? writeBlockedReason
                : isRemoteRunning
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
            onCompositionStart={imeGuard.onCompositionStart}
            onCompositionEnd={(event) => {
              imeGuard.onCompositionEnd(event);
              syncCursor(event.currentTarget);
            }}
            onBlur={imeGuard.onBlur}
            onKeyDown={handleKeyDown}
          />
        </ComposerInput>

        <ComposerToolbar voice={voice} canSend={canSend && !writeBlocked && !turnTransition}
          sendLabel={writeBlocked && writeBlockedReason ? writeBlockedReason : willSendNow ? (allowSteer ? copy.sendSteer : copy.sendBtn) : copy.addToQueue}
          onStop={canInterruptTurn ? onInterrupt : undefined}
          stopDisabled={turnTransition === 'stopping' || (cmdBusy && turnTransition !== 'starting')}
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
            <RemoteModelControl agentLabel={session.agent || 'AgentHub'} selectedModelId={selectedModel}
              sessionModel={session.model} effort={effectiveEffort} supportedEfforts={supportedEfforts}
              modelOptions={effectiveModelOptions} isEn={isEn} isMobile={isMobile} composerCardRef={formRef}
              open={modelMenuOpen} onToggle={() => setOpenPopover(prev => prev === 'model' ? null : 'model')}
              onSelectModel={setSelectedModel} onSelectEffort={setEffort} />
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
        triggerRef={openPopover === 'attach' ? plusBtnRef : permBtnRef}
        popoverStyle={popoverStyle}
        isEn={isEn}
        permissionMode={permissionMode}
        onUploadImages={() => { setOpenPopover(null); imageInputRef.current?.click(); }}
        onUploadFiles={() => { setOpenPopover(null); fileInputRef.current?.click(); }}
        onStop={canInterruptTurn && turnTransition !== 'stopping' && canSend && (!cmdBusy || turnTransition === 'starting') ? onInterrupt : undefined}
        onOpenSlash={openSlashMenu}
        onSelectPermission={setPermissionMode}
        onClose={() => setOpenPopover(null)}
      />
    </div>
  );
});
