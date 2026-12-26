import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Mic, ShieldAlert, ShieldOff } from 'lucide-react';
import { MESSAGES, type OsmatLocale } from '../i18n/messages';
import { composerPermission, type ComposerPermission } from '../lib/composerPermissions';
import { dictationLanguage, insertDictation, startDictation, type DictationPhase, type DictationSession } from '../utils/dictation';
import type { ImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { IconArrowUp, IconCheck, IconChevronDown, IconClose, IconShieldKey, IconStop } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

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
) {
  const copy = MESSAGES[locale].dictation;
  const session = useRef<DictationSession | null>(null);
  const sessionToken = useRef(0);
  const previewRef = useRef<HTMLSpanElement | null>(null);
  const previewTextRef = useRef('');
  const [phase, setPhase] = useState<DictationPhase | null>(null);
  const [preview, setPreview] = useState('');
  const active = phase !== null;

  const reset = useCallback(() => {
    sessionToken.current += 1;
    const current = session.current;
    session.current = null;
    previewTextRef.current = '';
    setPhase(null);
    setPreview('');
    return current;
  }, []);
  const cancel = useCallback(() => reset()?.cancel(), [reset]);
  const finish = useCallback(() => {
    if (!session.current) return;
    setPhase('processing');
    session.current.stop();
  }, []);
  useLayoutEffect(() => cancel, [scope, locale, cancel]);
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
    const token = ++sessionToken.current;
    setPhase('starting');
    try {
      const current = startDictation(dictationLanguage(locale, navigator.languages), event => {
        if (sessionToken.current !== token) return;
        if (event.phase === 'partial') {
          previewTextRef.current = event.text;
          setPreview(event.text);
        } else if (event.phase === 'final' || event.phase === 'error') {
          reset();
          if (event.phase === 'error') {
            if (event.text === 'unsupported') textareaRef.current?.focus();
            if (event.text !== 'aborted') onToast?.(copy[voiceError(event.text)]);
            return;
          }
          const field = textareaRef.current;
          if (!field || !event.text.trim()) {
            onToast?.(copy.empty);
            return;
          }
          const end = typeof field.selectionEnd === 'number' ? field.selectionEnd : field.value.length;
          const start = typeof field.selectionStart === 'number' ? field.selectionStart : end;
          const { value, cursor } = insertDictation(field.value, start, event.text, end);
          onChange(value);
          requestAnimationFrame(() => {
            if (textareaRef.current !== field || field.value !== value) return;
            if (window.matchMedia('(pointer: fine)').matches) field.focus({ preventScroll: true });
            field.setSelectionRange(cursor, cursor);
          });
        } else {
          setPhase(event.phase);
        }
      });
      if (sessionToken.current === token) {
        session.current = current;
      }
    } catch (error) {
      if (sessionToken.current === token) reset();
      const code = error instanceof Error ? error.message : '';
      if (code === 'unsupported') textareaRef.current?.focus();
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
      {mode === 'strict'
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

export function ComposerInput({ attachments, context, children }: {
  attachments?: ReactNode;
  context?: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      {attachments && <div className="composer-attachment-row">
        <div className="composer-media">{attachments}</div>
        {context}
      </div>}
      <div className="remote-composer-input-wrapper">
        {children}
        {!attachments && context}
      </div>
    </>
  );
}

export function ComposerToolbar({
  voice, children, canSend, sendDisabled = false, sendLabel, onStop, stopDisabled, stopLabel,
}: {
  voice: ReturnType<typeof useComposerVoice>;
  children: ReactNode;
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
