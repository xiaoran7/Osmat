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
} from 'react';
import { MESSAGES } from '../i18n/messages';
import { expandSlashCommandPrompt } from '@osmat/harness/slash-commands';
import { MAX_REMOTE_ATTACHMENT_BYTES } from '@osmat/protocol';
import { runningSendIntent } from '../lib/sendIntent';
import { RemoteContextButton } from './RemoteContextButton';
import { useRemoteComposerPreferences } from '../state/useRemoteComposerPreferences';
import { isRasterImageAttachment } from '@xiaoran7/agenthub-remote-core/fold';
import {
  buildRemoteReservedSlashCommandIds,
  isCodexGoalCommand,
} from '../lib/agentSlashCommands';
import { resolveRemoteAgentModelOptions } from '../lib/agenthubWorkspaceFormat';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { useComboboxAria } from '../utils/useAccessibleOverlay';
import { canAutoFocusInput, keepComposerButtonTarget, useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { useFloatingOverlayMode } from '../utils/useFloatingOverlayMode';
import { useTextareaAutoResize } from '../utils/useTextareaAutoResize';
import { useComposerPopoverStyle } from './ComposerModelPopover';
import {
  createSerializedAttachmentQueue,
  getRemoteAttachmentClientId,
  handleComposerPasteEvent,
  syncRemoveRemoteAttachmentById,
  type SerializedAttachmentQueue,
} from '../lib/composerAttachmentIntake';
import {
  commitAgentHubAttachmentsWithBudget,
  enqueueAgentHubAttachments,
  readFileAsRemoteAttachment,
  validateRemoteAttachmentSize,
  type EnqueueAgentHubAttachmentsOptions,
  type RemoteAttachmentPayload,
  type RemoteAttachmentSizeStatus,
} from '../lib/agentHubAttachmentIntake';
import {
  canSteerRemoteDraft,
  exceedsRemoteCommandBudget,
  formatQuotedPrompt,
  REMOTE_PAYLOAD_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_ZH,
} from '../lib/composerSubmitPreflight';
import { focusAfterQueueEdit } from '../lib/composerQueueEdit';
import type { QuotedSnippet } from '../types/product';
import { ComposerFloatingActions, ComposerInput, ComposerPermissionButton, ComposerPromptSuggestion, ComposerToolbar, useComposerVoice } from './ComposerToolbar';
import { useComposerPromptControl } from './ComposerPromptToolbarControl';
import { resolveVisibleComposerPromptSuggestion } from '../lib/promptSuggestion';
import {
  AgentHubComposerPopover,
  RemoteModelControl,
  type AgentHubComposerProps,
  type AgentHubComposerSubmitPayload,
} from './ComposerRemoteControls';
import {
  applyAutocompleteSelectionWithCursor,
  ComposerSlashAndFileMenu,
  computeAcceptedSlashDismissKey,
  computeOpenSlashDraft,
  hasAvailableSlashCommands,
  REMOTE_MENTION_CAPABILITIES,
  resolveComposerAutocomplete,
  type ComposerAutocompleteItem,
} from './ComposerSlashAndFileMenu';
import { registerOverlayBackHandler } from './Primitives';
import { RemoteMessageImages } from './RemoteMessageImages';
import { AgentHubQueuedBanner } from './AgentHubQueuedBanner';
import { IconClose, IconPaperclip, IconPlus } from './Icons';

export {
  MAX_REMOTE_ATTACHMENT_BYTES,
  enqueueAgentHubAttachments,
  readFileAsRemoteAttachment,
  validateRemoteAttachmentSize,
  type EnqueueAgentHubAttachmentsOptions,
  type RemoteAttachmentPayload,
  type RemoteAttachmentSizeStatus,
};
export type { AgentHubComposerProps, AgentHubComposerSubmitPayload };

export { computeOpenSlashDraft };

export const AgentHubComposer = memo(function AgentHubComposer({
  session,
  codexGoal,
  nativeCommands, customCommands, promptSnippets = [],
  onOpenLibrary,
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
  canFlushQueuedNow,
  runningSend,
  queueLength = 1,
  queueItemId,
  sendingQueued = false,
  queueMutating = false,
  queuedState,
  queuedError,
  queueHeadPaused = false,
  retryDisabledReason,
  queueIndex = 0,
  onQueueIndexChange,
  promptDraft,
  suggestedReplies = false,
  draftScopeKey,
  promptSuggestion,
  onDismissPromptSuggestion,
  queuedPrompt,
  queuedAttachmentCount = 0,
  attachments = [],
  quotes = [],
  hasQuotes = quotes.length > 0,
  setAttachments,
  onPromptDraftChange,
  onSubmitPrompt,
  onToggleControl: _onToggleControl,
  onInterrupt,
  onRetryQueued,
  onFlushQueuedNow,
  onEditQueued,
  onCancelQueued,
  onToast,
  isInputActiveRef,
  folded = false,
  hasSharedDraftConflict: _hasSharedDraftConflict = false,
  onExpandFolded: _onExpandFolded,
}: AgentHubComposerProps) {
  const inputId = useId();
  const locale = isEn ? 'en' : 'zh';
  const copy = MESSAGES[locale];
  const formRef = useRef<HTMLFormElement | null>(null);
  const submitting = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const sessionScopeKey = `${session.runnerId}\0${session.hubSessionId}\0${session.agent ?? ''}`;
  const promptDraftRef = useRef<string>(promptDraft);
  promptDraftRef.current = promptDraft;
  const [cursorIndex, setCursorIndex] = useState<number>(promptDraft.length);
  const [slashIndex, setSlashIndex] = useState<number>(0);
  const imeGuard = useImeCompositionGuard({ scopeKey: stageVisible ? sessionScopeKey : null });
  const voice = useComposerVoice(
    stageVisible ? JSON.stringify([session.runnerId, session.hubSessionId, session.agent]) : null,
    textareaRef, locale, onPromptDraftChange, onToast, imeGuard,
    (value, cursor) => {
      promptDraftRef.current = value;
      setSlashIndex(0);
      onPromptDraftChange(value);
      setCursorIndex(cursor);
    },
    draftScopeKey,
  );
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const plusBtnRef = useRef<HTMLButtonElement | null>(null);
  const permBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const sessionScopeKeyRef = useRef<string>(sessionScopeKey);
  sessionScopeKeyRef.current = sessionScopeKey;
  useEffect(() => {
    sessionScopeKeyRef.current = sessionScopeKey;
    return () => {
      sessionScopeKeyRef.current = '';
    };
  }, [sessionScopeKey]);
  const attachmentsRef = useRef<RemoteAttachmentPayload[]>(attachments);
  attachmentsRef.current = attachments;
  const quotesRef = useRef<ReadonlyArray<QuotedSnippet>>(quotes);
  quotesRef.current = quotes;
  const intakeQueueRef = useRef<SerializedAttachmentQueue | null>(null);
  if (!intakeQueueRef.current) intakeQueueRef.current = createSerializedAttachmentQueue();
  const canSend = Boolean(promptDraft.trim() || attachments.length > 0 || hasQuotes);
  const floatingOverlay = useFloatingOverlayMode();
  const compactFloating = Boolean(folded || floatingOverlay);
  useTextareaAutoResize(textareaRef, promptDraft, stageVisible);
  const voiceActiveRef = useRef(voice.active);
  voiceActiveRef.current = voice.active;
  useEffect(() => {
    if (!isInputActiveRef) return;
    isInputActiveRef.current = () => {
      if (imeGuard.isComposing() || voiceActiveRef.current) return true;
      const el = textareaRef.current;
      return Boolean(el && typeof document !== 'undefined' && document.activeElement === el);
    };
    return () => { isInputActiveRef.current = () => false; };
  }, [imeGuard, isInputActiveRef]);

  const [openPopover, setOpenPopover] = useState<'attach' | 'perm' | 'model' | 'context' | null>(null);
  useEffect(() => {
    if (!stageVisible) {
      imeGuard.reset();
      setOpenPopover(null);
    }
  }, [stageVisible, imeGuard]);
  const popoverStyle = useComposerPopoverStyle({
    open: openPopover === 'attach' || openPopover === 'perm',
    anchorRef: openPopover === 'attach' || compactFloating ? plusBtnRef : permBtnRef,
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
  const reservedSlashCommandIds = useMemo(
    () => buildRemoteReservedSlashCommandIds(codexGoal, nativeCommands),
    [codexGoal, nativeCommands],
  );
  const isGoalDraft = Boolean(codexGoal && isCodexGoalCommand(promptDraft));
  const allowSteer = canSteerRemoteDraft({ canSteer, prompt: promptDraft, isGoal: isGoalDraft });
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
  const [dismissedSlashKey, setDismissedSlashKey] = useState<string | null>(null);
  const prevSessionScopeRef = useRef<string>(sessionScopeKey);
  useEffect(() => {
    if (prevSessionScopeRef.current === sessionScopeKey) return;
    prevSessionScopeRef.current = sessionScopeKey;
    setOpenPopover(null);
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
        nativeCommands, customCommands,
        mentionCapabilities: REMOTE_MENTION_CAPABILITIES,
      }),
    [effectiveCursor, isEn, promptDraft, session.agent, codexGoal, nativeCommands, customCommands],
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
      if (canAutoFocusInput()) el.focus();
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
    if (!expectedScopeKey) return Promise.resolve(false);
    const resolvedModel = selectedModel || (session.agent === 'codex' ? session.model : undefined);
    const commandExtra = {
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      permission_mode: permissionMode,
    };
    const getEffectivePromptDraft = () => {
      const currentQuotes = quotesRef.current;
      return currentQuotes.length > 0
        ? formatQuotedPrompt(promptDraftRef.current, currentQuotes)
        : promptDraftRef.current;
    };
    return enqueueAgentHubAttachments(files, {
      queue: intakeQueueRef.current!,
      expectedScopeKey,
      getCurrentScopeKey: () => sessionScopeKeyRef.current,
      getAttachments: () => attachmentsRef.current,
      getPromptDraft: getEffectivePromptDraft,
      commitAttachments: (next) =>
        commitAgentHubAttachmentsWithBudget({
          attachmentsRef,
          setAttachments,
          incoming: next,
          getPromptDraft: getEffectivePromptDraft,
          session,
          commandExtra,
          isEn,
          onToast,
          onCommitted: () => triggerTactileFeedback('tick'),
          isScopeStale: () => sessionScopeKeyRef.current !== expectedScopeKey,
        }),
      session,
      commandExtra,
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

  const submit = (alternate = false, overridePromptText?: string) => {
    if (voice.active || submitting.current || queueMutating || turnTransition) return;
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
    const text = (overridePromptText ?? promptDraft).trim();
    if (!text && attachments.length === 0 && !hasQuotes) return;
    if (overridePromptText === undefined && promptControl.tryInterceptSlashVariables(text, customCommands ?? [], reservedSlashCommandIds, alternate)) {
      return;
    }
    const wasSlashCommand = overridePromptText !== undefined || text.startsWith('/');
    const prompt = text
      ? (overridePromptText !== undefined ? text : expandSlashCommandPrompt(text, customCommands ?? [], reservedSlashCommandIds).text)
      : (hasQuotes ? '' : (isEn ? 'Inspect the attached file(s).' : '请查看附件内容。'));
    if ((isGoalDraft || (codexGoal && isCodexGoalCommand(prompt))) && (attachments.length > 0 || hasQuotes)) {
      onToast?.(
        attachments.length > 0 && hasQuotes
          ? (isEn ? 'Send images and quotes in a separate message.' : '图片和引用请单独发送')
          : hasQuotes
            ? (isEn ? 'Send quotes in a separate message.' : '引用请单独发送')
            : (isEn ? 'Send images in a separate message.' : '图片请单独发送'),
      );
      return;
    }
    const resolvedModel = selectedModel || (session.agent === 'codex' ? session.model : undefined);
    const resolvedEffort = effectiveEffort || undefined;
    const wireAttachments = attachments.length > 0 ? attachments : undefined;
    if (exceedsRemoteCommandBudget({
      mode: 'send_prompt',
      hubSessionId: session.hubSessionId,
      hostGeneration: session.hostGeneration ?? null,
      promptText: prompt,
      quotes: quotes.length > 0 ? quotes : undefined,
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
    const submitPayload: AgentHubComposerSubmitPayload = {
      prompt,
      model: resolvedModel,
      permissionMode,
      effort: resolvedEffort,
      attachments: wireAttachments,
    };
    void (wasSlashCommand
      ? onSubmitPrompt(submitPayload, queueIntent, true)
      : onSubmitPrompt(submitPayload, queueIntent)
    ).finally(() => { submitting.current = false; });
  };

  const promptControl = useComposerPromptControl({
    isMobile,
    snippets: promptSnippets,
    activeAgentId: session.agent,
    isEn,
    imeGuard,
    textareaRef,
    getCurrentText: () => promptDraftRef.current,
    onChangeText: (nextText, nextCursor) => {
      promptDraftRef.current = nextText;
      setSlashIndex(0);
      onPromptDraftChange(nextText);
      setCursorIndex(nextCursor);
    },
    onSendFilledText: (expandedText, alternateSend) => submit(alternateSend, expandedText),
    onOpenLibrary,
    onWillOpenPicker: () => setOpenPopover(null),
    scopeKey: sessionScopeKey,
    disabled: !stageVisible,
  });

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
    const modKey = e.ctrlKey || e.metaKey;
    if ((isMobile && !modKey) || voice.active) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (!e.repeat) submit(modKey);
    }
  };

  const canInterruptTurn =
    !controlPending &&
    session.executionState !== 'releasing_control' &&
    (turnTransition === 'starting' || turnTransition === 'stopping' || (isRemoteRunning && session.controlConnected));

  const hasSlashCommands = hasAvailableSlashCommands({ agentId: session.agent, codexGoal, nativeCommands, customCommands, mentionCapabilities: REMOTE_MENTION_CAPABILITIES });
  const openSlashMenu = () => {
    setOpenPopover(null);
    if (!hasSlashCommands) return;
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
      if (canAutoFocusInput()) el.focus();
      try { el.setSelectionRange(nextCursor, nextCursor); } catch { /* ignore */ }
    });
  };

  const plusOpen = attachMenuOpen || (compactFloating && permMenuOpen);
  const plusControl = (
    <button
      ref={plusBtnRef}
      type="button"
      className={`composer-tool-btn is-icon-only is-add-plus${plusOpen ? ' active' : ''}`}
      aria-expanded={plusOpen}
      aria-label={copy.attachFile}
      title={copy.attachFileHint}
      onClick={() => setOpenPopover((prev) => (prev === 'attach' || (compactFloating && prev === 'perm') ? null : 'attach'))}
    >
      <IconPlus size={compactFloating ? 18 : 20} />
    </button>
  );
  const sendActionLabel = writeBlocked && writeBlockedReason
    ? writeBlockedReason
    : willSendNow
      ? (allowSteer ? copy.sendSteer : copy.sendBtn)
      : copy.addToQueue;
  const stopActionDisabled = turnTransition === 'stopping' || (cmdBusy && turnTransition !== 'starting');

  return (
    <div className="remote-composer-shell ah-composer-shell" onMouseDownCapture={keepComposerButtonTarget} onClickCapture={keepComposerButtonTarget}>
      {composerSyncStatus === 'unsupported' ? (
        <div className="ah-queued-banner" role="status" data-composer-sync-capability="unsupported">
          <span className="ah-queued-text">
            {isEn
              ? 'Gateway does not support preference sync · Model, effort & permission changes stay on this device'
              : '当前网关不支持偏好同步，模型、思考强度与权限修改仅保存在本机'}
          </span>
        </div>
      ) : null}
      <AgentHubQueuedBanner
        key={queueItemId}
        isEn={isEn}
        queuedPrompt={queuedPrompt}
        queuedAttachmentCount={queuedAttachmentCount}
        queuedState={queuedState}
        queuedError={queuedError}
        queueHeadPaused={queueHeadPaused}
        queueLength={queueLength}
        queueIndex={queueIndex}
        sendingQueued={sendingQueued}
        canSteer={canSteer}
        canFlushQueuedNow={canFlushQueuedNow}
        retryDisabled={writeBlocked || Boolean(retryDisabledReason)}
        retryDisabledReason={retryDisabledReason}
        onQueueIndexChange={onQueueIndexChange}
        onRetryQueued={onRetryQueued}
        onFlushQueuedNow={onFlushQueuedNow}
        onEditQueued={async () => focusAfterQueueEdit(await onEditQueued(), textareaRef)}
        onCancelQueued={onCancelQueued}
      />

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

      <form ref={formRef} className={`remote-composer-card ah-composer-card${compactFloating ? ' is-floating-compact' : ''}`} onSubmit={handleFormSubmit}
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
        <ComposerPromptSuggestion
          text={resolveVisibleComposerPromptSuggestion({
            suggestedReplies,
            stageVisible,
            blocked: Boolean(
              promptDraft || hasQuotes || attachments.length || isRemoteRunning || turnTransition ||
              cmdBusy || writeBlocked || queuedState || sendingQueued || queueMutating || voice.active,
            ),
            text: promptSuggestion,
          })}
          isEn={isEn}
          onAccept={text => { onPromptDraftChange(text); if (canAutoFocusInput()) textareaRef.current?.focus(); }}
          onDismiss={onDismissPromptSuggestion}
        />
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
          context={!compactFloating && <RemoteContextButton usage={contextUsage} cumulative={session.totalTokens} model={session.model}
            open={openPopover === 'context'} isEn={isEn} isMobile={isMobile} card={formRef}
            toggle={() => setOpenPopover(prev => prev === 'context' ? null : 'context')} />}
          trailing={compactFloating ? <ComposerFloatingActions
            voice={voice}
            plusControl={plusControl}
            canSend={canSend && !writeBlocked && !turnTransition}
            sendDisabled={queueMutating}
            sendLabel={sendActionLabel}
            onStop={canInterruptTurn ? onInterrupt : undefined}
            stopDisabled={stopActionDisabled}
            stopLabel={copy.stopBtn}
          /> : undefined}
        >
          <textarea
            ref={textareaRef}
            id={inputId}
            rows={1}
            {...slashCombobox.comboboxProps}
            placeholder={
              writeBlocked && writeBlockedReason
                ? writeBlockedReason
                : isRemoteRunning
                  ? allowSteer && !queueDefault ? copy.remoteSteerPlaceholder : copy.remoteQueuePlaceholder
                  : !browserOnline || !session.online
                    ? copy.remoteOfflinePlaceholder
                    : !willSendNow && canEnqueuePrompt
                      ? copy.remoteQueuePlaceholder
                      : compactFloating ? copy.composerFolded : copy.composerPlaceholder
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

        {!compactFloating && <ComposerToolbar voice={voice} promptPicker={promptControl.toolbarConfig} canSend={canSend && !writeBlocked && !turnTransition} sendDisabled={queueMutating}
          sendLabel={sendActionLabel}
          onStop={canInterruptTurn ? onInterrupt : undefined}
          stopDisabled={stopActionDisabled}
          stopLabel={copy.stopBtn}>
          {plusControl}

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
        </ComposerToolbar>}
      </form>
      <AgentHubComposerPopover
        openPopover={attachMenuOpen || permMenuOpen ? openPopover : null}
        popoverRef={popoverRef}
        triggerRef={openPopover === 'attach' || compactFloating ? plusBtnRef : permBtnRef}
        popoverStyle={popoverStyle}
        isEn={isEn}
        permissionMode={permissionMode}
        onUploadImages={() => { setOpenPopover(null); imageInputRef.current?.click(); }}
        onUploadFiles={() => { setOpenPopover(null); fileInputRef.current?.click(); }}
        onStop={canInterruptTurn && turnTransition !== 'stopping' && canSend && (!cmdBusy || turnTransition === 'starting') ? onInterrupt : undefined}
        memoryWorkspace={session.workspacePath}
        onInsertMemory={text => {
          const next = [promptDraftRef.current, text].filter(Boolean).join('\n\n');
          onPromptDraftChange(next);
          setCursorIndex(next.length);
          setOpenPopover(null);
        }}
        onOpenSlash={hasSlashCommands ? openSlashMenu : undefined}
        onOpenPermission={compactFloating ? () => setOpenPopover('perm') : undefined}
        onSelectPermission={setPermissionMode}
        onClose={() => setOpenPopover(null)}
      />
    </div>
  );
});
