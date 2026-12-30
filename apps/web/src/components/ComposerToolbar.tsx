import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ClipboardList, Mic, ShieldAlert, ShieldOff } from 'lucide-react';
import { MESSAGES, type OsmatLocale } from '../i18n/messages';
import { composerPermission, type ComposerPermission } from '../lib/composerPermissions';
import { dictationLanguage, insertDictation, startDictation, type DictationPhase, type DictationSession } from '../utils/dictation';
import { readSessionDraft, writeSessionDraft } from '../utils/experienceContinuity';
import { canAutoFocusInput, type ImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { IconArrowUp, IconCheck, IconChevronDown, IconClose, IconShieldKey, IconStop } from './Icons';
import { ComposerPromptToolbarControl, type ComposerPromptToolbarConfig } from './ComposerPromptToolbarControl';
import { ComposerPersonaToolbarControl, type ComposerPersonaToolbarConfig } from './ComposerPersonaPicker';
import { registerOverlayBackHandler } from './Primitives';

interface DictationOrigin {
  token: number;
  draftScopeKey: string;
  snapshot: string;
  selectionStart: number;
  selectionEnd: number;
  committed: boolean;
}

function mergeRescuedDictation(
  baseDraft: string,
  snapshot: string,
  selectionStart: number,
  selectionEnd: number,
  transcript: string,
) {
  if (baseDraft === snapshot) {
    return insertDictation(baseDraft, selectionStart, transcript, selectionEnd);
  }
  return insertDictation(baseDraft, baseDraft.length, transcript, baseDraft.length);
}

function voiceError(code: string) {
  switch (code) {
    case 'not-allowed': case 'service-not-allowed': return 'denied';
    case 'audio-capture': return 'missing';
    case 'network': return 'network';
    case 'busy': return 'busy';
    case 'timeout': return 'timeout';
    case 'no-speech': return 'empty';
    case 'language-not-supported': return 'language';
    case 'unsupported': return 'unavailable';
    default: return 'failed';
  }
}

export function canFinishDictation(phase: DictationPhase | null, preview: string): boolean {
  return phase === 'listening' || (phase === 'processing' && Boolean(preview.trim()));
}

export function visibilityDictationAction(
  hidden: boolean,
  phase: DictationPhase | null,
  preview: string,
  hasAndroidBridge: boolean,
): 'ignore' | 'finish' | 'cancel' {
  if (!hidden) return 'ignore';
  if (phase === 'starting' && hasAndroidBridge) return 'ignore';
  if (preview.trim() || hasAndroidBridge) return 'finish';
  return 'cancel';
}

export function useComposerVoice(
  scope: string | null, textareaRef: RefObject<HTMLTextAreaElement | null>, locale: OsmatLocale,
  onChange: (value: string) => void, onToast?: (message: string) => void,
  imeGuard?: ImeCompositionGuard,
  onInsert?: (value: string, cursor: number) => void,
  draftScopeKey?: string,
) {
  const copy = MESSAGES[locale].dictation;
  const session = useRef<DictationSession | null>(null);
  const sessionToken = useRef(0);
  const originRef = useRef<DictationOrigin | null>(null);
  const draftScopeKeyRef = useRef(draftScopeKey ?? '');
  draftScopeKeyRef.current = draftScopeKey ?? '';
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onInsertRef = useRef(onInsert);
  onInsertRef.current = onInsert;
  const mountedRef = useRef(true);
  const phaseRef = useRef<DictationPhase | null>(null);
  const previewRef = useRef<HTMLSpanElement | null>(null);
  const previewTextRef = useRef('');
  const [phase, setPhase] = useState<DictationPhase | null>(null);
  const [preview, setPreview] = useState('');
  const active = phase !== null;

  const updatePhase = useCallback((next: DictationPhase | null) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const reset = useCallback(() => {
    sessionToken.current += 1;
    const current = session.current;
    session.current = null;
    originRef.current = null;
    previewTextRef.current = '';
    updatePhase(null);
    setPreview('');
    return current;
  }, [updatePhase]);
  const cancel = useCallback(() => reset()?.cancel(), [reset]);
  const cleanup = useCallback(() => {
    const origin = originRef.current;
    const previewText = previewTextRef.current;
    const activePhase = phaseRef.current;
    if (
      origin &&
      origin.token === sessionToken.current &&
      !origin.committed &&
      (activePhase === 'listening' || activePhase === 'processing') &&
      previewText.trim()
    ) {
      origin.committed = true;
      const isSameDraftScope = Boolean(
        mountedRef.current &&
        origin.draftScopeKey &&
        draftScopeKeyRef.current === origin.draftScopeKey,
      );
      if (isSameDraftScope) {
        const field = textareaRef.current;
        const end = field && typeof field.selectionEnd === 'number'
          ? field.selectionEnd
          : (field ? field.value.length : origin.selectionEnd);
        const startPos = field && typeof field.selectionStart === 'number'
          ? field.selectionStart
          : (field ? end : origin.selectionStart);
        const { value, cursor } = field
          ? insertDictation(field.value, startPos, previewText, end)
          : insertDictation(origin.snapshot, origin.selectionStart, previewText, origin.selectionEnd);
        if (onInsertRef.current) onInsertRef.current(value, cursor);
        else onChangeRef.current(value);
        writeSessionDraft(origin.draftScopeKey, value);
      } else if (origin.draftScopeKey) {
        const stored = readSessionDraft(origin.draftScopeKey);
        const baseDraft = stored || origin.snapshot;
        const { value } = mergeRescuedDictation(
          baseDraft,
          origin.snapshot,
          origin.selectionStart,
          origin.selectionEnd,
          previewText,
        );
        writeSessionDraft(origin.draftScopeKey, value);
      }
    }
    reset()?.cancel();
  }, [reset, textareaRef]);
  const finish = useCallback(() => {
    if (!session.current) return;
    updatePhase('processing');
    session.current.stop();
  }, [updatePhase]);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useLayoutEffect(() => cleanup, [scope, locale, cleanup]);
  useLayoutEffect(() => {
    const label = previewRef.current;
    if (label) label.scrollLeft = label.scrollWidth;
  }, [preview]);
  useEffect(() => {
    if (!active) return;
    const back = registerOverlayBackHandler(cancel);
    const onKey = (event: KeyboardEvent) => {
      const isImeEvent =
        event.isComposing ||
        event.keyCode === 229 ||
        event.key === 'Process' ||
        Boolean(
          imeGuard &&
            (event.key === 'Enter' || event.key === 'Escape') &&
            (imeGuard.isComposing() || imeGuard.isComposingKeyEvent(event)),
        );
      if (isImeEvent) return;
      if (event.target === textareaRef.current && event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    };
    const onVisibility = () => {
      const action = visibilityDictationAction(
        document.hidden,
        phase,
        previewTextRef.current,
        'OsmatAndroidBridge' in window,
      );
      if (action === 'finish') finish();
      else if (action === 'cancel') cancel();
    };
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('pagehide', cancel);
    return () => {
      back();
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pagehide', cancel);
    };
  }, [active, phase, cancel, finish, textareaRef, imeGuard]);

  const start = () => {
    if (!scope || session.current) return;
    imeGuard?.reset();
    const token = ++sessionToken.current;
    const startField = textareaRef.current;
    const snapshot = startField?.value ?? '';
    const selectionEnd = startField && typeof startField.selectionEnd === 'number' ? startField.selectionEnd : snapshot.length;
    const selectionStart = startField && typeof startField.selectionStart === 'number' ? startField.selectionStart : selectionEnd;
    const origin: DictationOrigin = {
      token,
      draftScopeKey: draftScopeKeyRef.current,
      snapshot,
      selectionStart,
      selectionEnd,
      committed: false,
    };
    originRef.current = origin;
    updatePhase('starting');
    try {
      const current = startDictation(dictationLanguage(locale, navigator.languages), event => {
        if (sessionToken.current !== token || origin.committed) return;
        if (event.phase === 'partial') {
          previewTextRef.current = event.text;
          setPreview(event.text);
        } else if (event.phase === 'final' || event.phase === 'error') {
          if (event.phase === 'final') origin.committed = true;
          reset();
          if (event.phase === 'error') {
            if (event.text === 'unsupported' && canAutoFocusInput()) textareaRef.current?.focus();
            if (event.text !== 'aborted') onToast?.(copy[voiceError(event.text)]);
            return;
          }
          const field = textareaRef.current;
          if (!field || !event.text.trim()) {
            onToast?.(copy.empty);
            return;
          }
          imeGuard?.reset();
          const end = typeof field.selectionEnd === 'number' ? field.selectionEnd : field.value.length;
          const start = typeof field.selectionStart === 'number' ? field.selectionStart : end;
          const { value, cursor } = insertDictation(field.value, start, event.text, end);
          if (onInsertRef.current) onInsertRef.current(value, cursor);
          else onChangeRef.current(value);
          if (origin.draftScopeKey) writeSessionDraft(origin.draftScopeKey, value);
          requestAnimationFrame(() => {
            if (textareaRef.current !== field || field.value !== value) return;
            if (canAutoFocusInput()) field.focus({ preventScroll: true });
            field.setSelectionRange(cursor, cursor);
          });
        } else {
          updatePhase(event.phase);
        }
      });
      if (sessionToken.current === token) {
        session.current = current;
      }
    } catch (error) {
      if (sessionToken.current === token) reset();
      const code = error instanceof Error ? error.message : '';
      if (code === 'unsupported' && canAutoFocusInput()) textareaRef.current?.focus();
      onToast?.(copy[voiceError(code)]);
    }
  };
  const canFinish = canFinishDictation(phase, preview);
  const controls = phase ? (
    <div className="composer-dictation">
      <button type="button" className="composer-tool-btn is-icon-only" onClick={cancel} aria-label={copy.cancel} title={copy.cancel}>
        <IconClose />
      </button>
      <span className="composer-voice-status" role="status">
        <Mic size={16} aria-hidden="true" />
        <span ref={previewRef}>{preview || copy[phase]}</span>
      </span>
      <button type="button" className="remote-send-btn" disabled={!canFinish} onClick={() => { if (canFinish) finish(); }}
        aria-label={copy.finish} title={copy.finish}>
        <IconCheck />
      </button>
    </div>
  ) : (
    <button type="button" className="composer-tool-btn is-icon-only composer-mic" onClick={start} disabled={!scope}
      aria-label={copy.start} title={copy.start}>
      <Mic size={18} strokeWidth={1.85} aria-hidden="true" />
    </button>
  );
  return { active, controls };
}

export function ComposerPermissionButton({ mode, isEn, open, onClick, buttonRef, autoApproveCount, autoApproveTotal = 5 }: {
  mode: ComposerPermission;
  isEn: boolean;
  open: boolean;
  onClick: () => void;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  autoApproveCount?: number;
  autoApproveTotal?: number;
}) {
  const item = composerPermission(mode);
  const label = isEn ? item.shortEn : item.zh;
  const showCount = mode === 'auto' && typeof autoApproveCount === 'number';
  const countText = showCount ? `${autoApproveCount}/${autoApproveTotal}` : '';
  const ariaLabel = showCount
    ? `${MESSAGES[isEn ? 'en' : 'zh'].permissionsLabel} · ${label} · ${countText}`
    : `${MESSAGES[isEn ? 'en' : 'zh'].permissionsLabel} · ${label}`;
  return (
    <button ref={buttonRef} type="button" className="composer-tool-btn is-permission" aria-expanded={open}
      aria-label={ariaLabel}
      title={isEn ? item.descEn : item.descZh} onClick={onClick}>
      {mode === 'plan'
        ? <ClipboardList size={17} strokeWidth={1.85} aria-hidden="true" />
        : mode === 'strict'
          ? <ShieldAlert size={17} strokeWidth={1.85} aria-hidden="true" />
          : mode === 'auto'
            ? <IconShieldKey size={17} />
            : <ShieldOff size={17} strokeWidth={1.85} aria-hidden="true" />}
      <span className="composer-tool-label">{label}</span>
      {showCount ? <span className="composer-perm-badge tabular">{countText}</span> : null}
      <IconChevronDown size={12} className="composer-tool-caret" />
    </button>
  );
}

export function ComposerPromptSuggestion({ text, isEn, onAccept, onDismiss }: {
  text?: string;
  isEn: boolean;
  onAccept: (text: string) => void;
  onDismiss?: () => void;
}) {
  if (!text) return null;
  const dismissLabel = isEn ? 'Dismiss suggested prompt' : '关闭建议提示词';
  return (
    <div className="composer-prompt-suggestion-wrap">
      <button type="button" className="composer-prompt-suggestion"
        aria-label={`${isEn ? 'Use suggested prompt' : '填入建议提示词'}: ${text}`}
        title={text} onClick={() => onAccept(text)}>
        <span>{text}</span>
      </button>
      {onDismiss ? (
        <button type="button" className="composer-prompt-suggestion-dismiss"
          aria-label={dismissLabel} title={dismissLabel} onClick={onDismiss}>
          <IconClose size={14} />
        </button>
      ) : null}
    </div>
  );
}

export function ComposerInput({ attachments, context, suggestion, trailing, children }: {
  attachments?: ReactNode;
  context?: ReactNode;
  suggestion?: ReactNode;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      {suggestion}
      {attachments && <div className="composer-attachment-row">
        <div className="composer-media">{attachments}</div>
        {context}
      </div>}
      <div className="remote-composer-input-wrapper">
        {children}
        {!attachments && context}
        {trailing}
      </div>
    </>
  );
}

export function ComposerFloatingActions({
  voice,
  plusControl,
  canSend,
  sendDisabled = false,
  sendLabel,
  onStop,
  stopDisabled,
  stopLabel,
}: {
  voice: ReturnType<typeof useComposerVoice>;
  plusControl: ReactNode;
  canSend: boolean;
  sendDisabled?: boolean;
  sendLabel: string;
  onStop?: () => void;
  stopDisabled?: boolean;
  stopLabel: string;
}) {
  if (voice.active) return <div className="composer-floating-actions">{voice.controls}</div>;
  return (
    <div className="composer-floating-actions">
      {plusControl}
      {canSend ? (
        <button key="send" type="submit" className="remote-send-btn" disabled={sendDisabled} aria-label={sendLabel} title={sendLabel}>
          <IconArrowUp size={18} strokeWidth={2.2} />
        </button>
      ) : onStop ? (
        <button key="stop" type="button" className="remote-interrupt-btn" disabled={stopDisabled} onClick={onStop}
          aria-label={stopLabel} title={stopLabel}>
          <IconStop size={13} fill="currentColor" />
        </button>
      ) : voice.controls}
    </div>
  );
}

export function ComposerToolbar({
  voice, children, promptPicker, personaPicker, canSend, sendDisabled = false, sendLabel, onStop, stopDisabled, stopLabel,
}: {
  voice: ReturnType<typeof useComposerVoice>;
  children: ReactNode;
  promptPicker?: ComposerPromptToolbarConfig;
  personaPicker?: ComposerPersonaToolbarConfig;
  canSend: boolean;
  sendDisabled?: boolean;
  sendLabel: string;
  onStop?: () => void;
  stopDisabled?: boolean;
  stopLabel: string;
}) {
  return (
    <div className="remote-composer-toolbar">
      {!voice.active && children}
      {!voice.active && personaPicker ? <ComposerPersonaToolbarControl config={personaPicker} /> : null}
      {!voice.active && promptPicker ? <ComposerPromptToolbarControl config={promptPicker} /> : null}
      {voice.controls}
      {!voice.active && (onStop && !canSend ? (
        <button key="stop" type="button" className="remote-interrupt-btn" disabled={stopDisabled} onClick={onStop}
          aria-label={stopLabel} title={stopLabel}>
          <IconStop size={14} fill="currentColor" />
        </button>
      ) : (
        <button key="send" type="submit" className="remote-send-btn" disabled={!canSend || sendDisabled} aria-label={sendLabel} title={sendLabel}>
          <IconArrowUp size={19} strokeWidth={2.2} />
        </button>
      ))}
    </div>
  );
}
