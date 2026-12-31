/**
 * Osmat — Client-side Web Speech API read-aloud utility (`speechPlayback.ts`).
 * Provides honest feature detection, Markdown-to-speech normalization, and a
 * singleton playback store with monotonic stale-event guards and unload cleanup.
 * Author: Tanner
 */
import type { OsmatLocale } from '../i18n/messages';
import { dictationLanguage } from './dictation';

interface SpeechSynthesisLike {
  speak(utterance: SpeechSynthesisUtterance): void;
  cancel(): void;
}

interface SpeechHost {
  speechSynthesis?: SpeechSynthesisLike;
  SpeechSynthesisUtterance?: new (text?: string) => SpeechSynthesisUtterance;
  addEventListener?: Window['addEventListener'];
  removeEventListener?: Window['removeEventListener'];
}

type Listener = () => void;

const listeners = new Set<Listener>();
let activeEntryId: string | null = null;
let playbackToken = 0;
let boundWindow: SpeechHost | null = null;

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleWindowUnload(): void {
  stopMessageSpeech();
}

function detachUnloadListeners(): void {
  if (!boundWindow) return;
  if (typeof boundWindow.removeEventListener === 'function') {
    boundWindow.removeEventListener('pagehide', handleWindowUnload);
    boundWindow.removeEventListener('beforeunload', handleWindowUnload);
  }
  boundWindow = null;
}

function attachUnloadListeners(host: SpeechHost): void {
  if (boundWindow === host) return;
  detachUnloadListeners();
  if (typeof host.addEventListener === 'function') {
    host.addEventListener('pagehide', handleWindowUnload);
    host.addEventListener('beforeunload', handleWindowUnload);
    boundWindow = host;
  }
}

function clearActiveState(): void {
  detachUnloadListeners();
  if (activeEntryId === null) return;
  activeEntryId = null;
  notifyListeners();
}

export function isSpeechPlaybackSupported(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window as SpeechHost;
  return (
    typeof host.speechSynthesis?.speak === 'function' &&
    typeof host.speechSynthesis?.cancel === 'function' &&
    typeof host.SpeechSynthesisUtterance === 'function'
  );
}

export function normalizeReadableText(markdown: string): string {
  if (!markdown) return '';
  let fence: { marker: string; depth: number } | undefined;
  let paragraphDepth = 0;
  const lines = markdown.split(/\r\n?|\n/).map((line) => {
    const prefix = /^(?: {0,3}>[ \t]?)*/.exec(line)![0];
    const depth = prefix.split('>').length - 1;
    const body = line.slice(prefix.length);
    const match = /^[ \t]*(`{3,}|~{3,})(.*)$/s.exec(body);
    if (fence && depth < fence.depth) fence = undefined;
    if (fence) {
      if (depth === fence.depth && match?.[1]?.startsWith(fence.marker) && /^[ \t]*$/.test(match[2]!)) fence = undefined;
      return '';
    }
    if (match && (match[1]![0] === '~' || !match[2]!.includes('`'))) {
      fence = { marker: match[1]!, depth };
      paragraphDepth = 0;
      return '';
    }
    if (/^[ \t]*$/.test(body)) {
      paragraphDepth = 0;
      return '';
    }
    if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|=+[ \t]*)$)/.test(body)) {
      paragraphDepth = 0;
      return `\n${body}\n`;
    }
    if (depth > paragraphDepth || /^ {0,3}(?:[-+*]|0{0,8}1[.)])[ \t]+[^ \t]/.test(body)) {
      paragraphDepth = depth;
      return '\n' + body;
    }
    return body;
  });
  let text = lines.join('\n')
    .split(/\n(?=\n)/)
    .map(block => block.replace(/(?<!`)(`{3,})(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' '))
    .join('\n');
  text = text.replace(/~~~[\s\S]*?~~~/g, ' ');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
  text = text.replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm, '');
  text = text.replace(/<https?:\/\/[^>]+>/gi, '');
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
  text = text.replace(/[ \t]+#+[ \t]*$/gm, '');
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '');
  text = text.replace(/^[ \t]*[-*+][ \t]+/gm, '');
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '$1');
  text = text.replace(/\*\*([^*\n]+?)\*\*/g, '$1');
  text = text.replace(/\*([^*\n]+?)\*/g, '$1');
  text = text.replace(/(^|[^\p{L}\p{N}_])(___|__|_)([^_\n]+?)\2(?=[^\p{L}\p{N}_]|$)/gu, '$1$3');
  text = text.replace(/~~([^~\n]+?)~~/g, '$1');
  return text.replace(/[ \t]+/g, ' ').replace(/ *\n+ */g, '\n').trim();
}

export function subscribeSpeechPlayback(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActiveSpeechEntryId(): string | null {
  return activeEntryId;
}

export function stopMessageSpeech(entryId?: string): void {
  if (entryId !== undefined && activeEntryId !== entryId) return;
  playbackToken += 1;
  const hadActive = activeEntryId !== null;
  clearActiveState();
  if (!hadActive && entryId !== undefined) return;
  if (typeof window !== 'undefined') {
    const synthesis = (window as SpeechHost).speechSynthesis;
    if (typeof synthesis?.cancel === 'function') {
      try {
        synthesis.cancel();
      } catch {
        // Ignore browser synthesis cancellation errors.
      }
    }
  }
}

export function toggleMessageSpeech(entryId: string, content: string, locale: OsmatLocale): boolean {
  if (activeEntryId === entryId) {
    stopMessageSpeech(entryId);
    return false;
  }
  if (!isSpeechPlaybackSupported()) return false;
  const readableText = normalizeReadableText(content);
  if (!readableText) return false;

  const host = window as SpeechHost;
  const synthesis = host.speechSynthesis!;
  const Utterance = host.SpeechSynthesisUtterance!;
  const token = ++playbackToken;

  try {
    synthesis.cancel();
  } catch {
    // Ignore cancellation errors before starting the next utterance.
  }

  const utterance = new Utterance(readableText);
  const languages = typeof navigator !== 'undefined' ? navigator.languages : undefined;
  utterance.lang = dictationLanguage(locale, languages);
  utterance.onend = () => {
    if (token === playbackToken) clearActiveState();
  };
  utterance.onerror = () => {
    if (token === playbackToken) clearActiveState();
  };

  activeEntryId = entryId;
  attachUnloadListeners(host);
  notifyListeners();

  try {
    synthesis.speak(utterance);
    return true;
  } catch {
    if (token === playbackToken) clearActiveState();
    return false;
  }
}
