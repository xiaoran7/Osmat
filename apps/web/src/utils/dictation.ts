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

export function dictationLanguage(locale: OsmatLocale, preferences: readonly string[]) {
  const match = preferences.find(tag => tag.toLowerCase().startsWith(`${locale}-`));
  const language = new Intl.Locale(match ?? locale);
  if (language.region) return language.baseName;
  return new Intl.Locale(language, { region: language.maximize().region }).baseName;
}

export function insertDictation(draft: string, position: number, transcript: string) {
  const before = draft.slice(0, position);
  const after = draft.slice(position);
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
  let finished = false;
  recognition.lang = language;
  recognition.interimResults = true;
  recognition.onstart = () => { if (!finished) notify({ phase: 'listening' }); };
  recognition.onspeechend = () => { if (!finished) notify({ phase: 'processing' }); };
  recognition.onresult = ({ results }) => {
    if (finished) return;
    const parts = Array.from(results);
    const text = parts.map(result => result[0]?.transcript).join('');
    finished = parts.every(result => result.isFinal);
    notify({ phase: finished ? 'final' : 'partial', text });
  };
  recognition.onerror = ({ error }) => {
    if (!finished) notify({ phase: 'error', text: error });
    finished = true;
  };
  recognition.onend = () => {
    if (!finished) notify({ phase: 'error', text: 'no-speech' });
    finished = true;
  };
  recognition.start();
  return {
    stop: () => recognition.stop(),
    cancel: () => {
      finished = true;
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
      if (stopping && preview && (detail.phase === 'final' ? !detail.text.trim() : detail.text === 'no-speech')) {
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
    if (android) android.finishDictation(id, cancel);
    else void invokeTauriCommand('osmat_finish_dictation', { id, cancel }).catch(fail);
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
