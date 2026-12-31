import type { OsmatLocale } from '../i18n/messages';
import { invokeTauriCommand, isTauriDesktopHost } from './tauriHostBridge';

export type DictationPhase = 'starting' | 'listening' | 'processing';
export type DictationEvent =
  | { phase: DictationPhase }
  | { phase: 'partial' | 'final' | 'error'; text: string };
type Notify = (event: DictationEvent) => void;

export interface DictationSession {
  stop(): void;
  cancel(): void;
}

interface BrowserRecognizer {
  lang: string;
  interimResults: boolean;
  onstart: () => void;
  onspeechend: () => void;
  onresult: (event: { results: SpeechRecognitionResultList }) => void;
  onerror: (event: { error: string }) => void;
  onend: () => void;
  start(): void;
  stop(): void;
  abort(): void;
}

interface VoiceHost extends Window {
  SpeechRecognition?: new () => BrowserRecognizer;
  webkitSpeechRecognition?: new () => BrowserRecognizer;
  OsmatAndroidBridge?: {
    startDictation?: (id: string, language: string) => void;
    finishDictation: (id: string, cancel: boolean) => void;
  };
}

function parseLocaleTag(tag: string): Intl.Locale | null {
  try {
    return new Intl.Locale(tag);
  } catch {
    return null;
  }
}

export function dictationLanguage(locale: OsmatLocale, preferences?: readonly string[] | null) {
  const prefix = `${locale}-`;
  let language: Intl.Locale | null = null;
  for (const tag of preferences ?? []) {
    if (typeof tag !== 'string' || !tag.toLowerCase().startsWith(prefix)) continue;
    language = parseLocaleTag(tag);
    if (language) break;
  }
  language ??= new Intl.Locale(locale);
  if (language.region) return language.baseName;
  return new Intl.Locale(language, { region: language.maximize().region }).baseName;
}

export function insertDictation(draft: string, position: number, transcript: string, endPosition = position) {
  const start = Math.max(0, Math.min(draft.length, Math.min(position, endPosition)));
  const end = Math.max(start, Math.min(draft.length, Math.max(position, endPosition)));
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  const text = transcript.trim();
  const space = (left: string, right: string) =>
    /[\p{Script=Latin}\d]$/u.test(left) && /^[\p{Script=Latin}\d]/u.test(right) ? ' ' : '';
  const head = before + space(before, text) + text;
  return { value: head + space(text, after) + after, cursor: head.length };
}

function browserDictation(host: VoiceHost, language: string, notify: Notify): DictationSession {
  const Recognition = host.SpeechRecognition ?? host.webkitSpeechRecognition;
  if (!Recognition) throw new Error('unsupported');
  const recognition = new Recognition();
  let preview = '';
  let finished = false;
  let stopping: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    finished = true;
    clearTimeout(stopping);
  };
  recognition.lang = language;
  recognition.interimResults = true;
  recognition.onstart = () => { if (!finished && !stopping) notify({ phase: 'listening' }); };
  recognition.onspeechend = () => { if (!finished) notify({ phase: 'processing' }); };
  recognition.onresult = ({ results }) => {
    if (finished) return;
    const parts = Array.from(results);
    if (parts.length === 0) return;
    const text = parts.map(result => result[0]?.transcript ?? '').join('');
    if (text.trim()) preview = text;
    if (parts.every(result => result.isFinal)) {
      finish();
      notify({ phase: 'final', text: preview || text });
      return;
    }
    notify({ phase: 'partial', text });
  };
  recognition.onerror = ({ error }) => {
    if (finished) return;
    finish();
    if (preview.trim() && (error === 'audio-capture' || error === 'aborted' || error === 'no-speech')) {
      notify({ phase: 'final', text: preview });
      return;
    }
    notify({ phase: 'error', text: error });
  };
  recognition.onend = () => {
    if (finished) return;
    finish();
    notify(preview.trim() ? { phase: 'final', text: preview } : { phase: 'error', text: 'no-speech' });
  };
  recognition.start();
  return {
    stop: () => {
      if (finished || stopping) return;
      stopping = setTimeout(() => {
        if (finished) return;
        finish();
        recognition.abort();
        notify(preview ? { phase: 'final', text: preview } : { phase: 'error', text: 'no-speech' });
      }, 6000);
      try {
        recognition.stop();
      } catch {
        finish();
        notify(preview ? { phase: 'final', text: preview } : { phase: 'error', text: 'no-speech' });
      }
    },
    cancel: () => {
      if (finished) return;
      finish();
      recognition.abort();
    },
  };
}

export function startDictation(language: string, notify: Notify): DictationSession {
  const host = window as VoiceHost;
  const android = host.OsmatAndroidBridge;
  if (!android && !isTauriDesktopHost()) return browserDictation(host, language, notify);
  if (android && !android.startDictation) throw new Error('unsupported');

  const id = crypto.getRandomValues(new Uint32Array(2)).join('-');
  let preview = '';
  let closed = false;
  let stopping: ReturnType<typeof setTimeout> | undefined;
  const detach = () => {
    closed = true;
    clearTimeout(stopping);
    window.removeEventListener('osmat-dictation', receive);
  };
  const receive = (event: Event) => {
    const detail = (event as CustomEvent<DictationEvent & { id: string }>).detail;
    if (closed || detail?.id !== id) return;
    if (detail.phase === 'partial' && detail.text.trim()) preview = detail.text;
    if (detail.phase === 'final' || detail.phase === 'error') {
      detach();
      const interrupted = detail.phase === 'error' && (detail.text === 'audio-capture' || detail.text === 'aborted');
      const emptyResult = detail.phase === 'final' ? !detail.text.trim() : detail.text === 'no-speech';
      if (preview && (interrupted || emptyResult)) {
        notify({ phase: 'final', text: preview });
        return;
      }
    } else if (stopping && detail.phase === 'listening') return;
    notify(detail);
  };
  const fail = (reason: unknown) => {
    if (closed) return;
    detach();
    notify({ phase: 'error', text: String(reason) });
  };
  const handleFinishError = (cancel: boolean, error: unknown) => {
    if (closed || cancel) return;
    detach();
    notify(
      preview
        ? { phase: 'final', text: preview }
        : { phase: 'error', text: error instanceof Error ? error.message || 'failed' : String(error || 'failed') },
    );
  };
  const finish = (cancel: boolean) => {
    if (closed) return;
    if (cancel) detach();
    else {
      if (stopping) return;
      stopping = setTimeout(() => {
        finish(true);
        notify(preview ? { phase: 'final', text: preview } : { phase: 'error', text: 'no-speech' });
      }, 6000);
    }
    if (android) {
      try {
        android.finishDictation(id, cancel);
      } catch (error) {
        handleFinishError(cancel, error);
      }
    } else {
      void invokeTauriCommand('osmat_finish_dictation', { id, cancel }).catch(error => handleFinishError(cancel, error));
    }
  };
  window.addEventListener('osmat-dictation', receive);
  try {
    if (android) android.startDictation!(id, language);
    else void invokeTauriCommand('osmat_start_dictation', { id, language }).catch(fail);
  } catch (error) {
    detach();
    throw error;
  }
  return { stop: () => finish(false), cancel: () => finish(true) };
}
