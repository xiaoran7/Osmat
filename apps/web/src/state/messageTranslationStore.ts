/**
 * Osmat — Session-Memory Inline Message Translation Store (`messageTranslationStore.ts`).
 * - Isolates each in-flight SSE request with its own `AbortController`.
 * - Remembers the last chosen target language in `localStorage` (`osmat-translate-target-lang`).
 * Author: Tanner
 */
import { useSyncExternalStore } from 'react';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import { fetchWithAndroidLoopbackAuth, resolveHubApiUrl } from './productApiClient';
import { normalizeSseChunk, parseSseBlock } from './productSseFraming';

export interface TranslateLanguageOption {
  code: string;
  labelZh: string;
  labelEn: string;
  promptName: string;
}

export const TRANSLATE_LANGUAGES: ReadonlyArray<TranslateLanguageOption> = [
  { code: 'zh-CN', labelZh: '简体中文', labelEn: 'Chinese', promptName: 'Simplified Chinese' },
  { code: 'en', labelZh: 'English', labelEn: 'English', promptName: 'English' },
  { code: 'ja', labelZh: '日本語', labelEn: 'Japanese', promptName: 'Japanese' },
  { code: 'ko', labelZh: '한국어', labelEn: 'Korean', promptName: 'Korean' },
];

export const TRANSLATE_LANG_STORAGE_KEY = 'osmat-translate-target-lang';
const DEFAULT_TRANSLATE_LANG = 'zh-CN';

export type MessageTranslationStatus = 'streaming' | 'done' | 'stopped' | 'error';

export interface MessageTranslationEntry {
  targetLanguage: string;
  status: MessageTranslationStatus;
  text: string;
  error?: string;
  errorCode?: string;
}

export interface MessageTranslationPanelState {
  messageId: string;
  open: boolean;
  collapsed: boolean;
  targetLanguage: string;
  status: MessageTranslationStatus;
  text: string;
  error?: string;
  errorCode?: string;
}

interface MessagePanelMeta {
  sourceText: string;
  open: boolean;
  collapsed: boolean;
  activeLanguage: string;
}

const translationCache = new Map<string, MessageTranslationEntry>();
const panelMetaByMessage = new Map<string, MessagePanelMeta>();
const activeControllers = new Map<string, AbortController>();
const snapshotCache = new Map<string, MessageTranslationPanelState | null>();
const listeners = new Set<() => void>();

function cacheKey(messageId: string, targetLanguage: string): string {
  return `${messageId}::${targetLanguage}`;
}

export function resolveTranslateLanguageOption(code: string): TranslateLanguageOption {
  return TRANSLATE_LANGUAGES.find((item) => item.code === code) ?? TRANSLATE_LANGUAGES[0]!;
}

export function getPreferredTranslateLanguage(): string {
  if (typeof window === 'undefined') return DEFAULT_TRANSLATE_LANG;
  try {
    const raw = window.localStorage.getItem(TRANSLATE_LANG_STORAGE_KEY)?.trim() ?? '';
    if (raw && TRANSLATE_LANGUAGES.some((item) => item.code === raw)) return raw;
  } catch {
    // Ignore storage access failures in sandboxed contexts.
  }
  return DEFAULT_TRANSLATE_LANG;
}

export function setPreferredTranslateLanguage(code: string): void {
  if (!TRANSLATE_LANGUAGES.some((item) => item.code === code)) return;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(TRANSLATE_LANG_STORAGE_KEY, code);
  } catch {
    // Ignore storage quota or security errors.
  }
}

function rebuildSnapshot(messageId: string): MessageTranslationPanelState | null {
  const meta = panelMetaByMessage.get(messageId);
  if (!meta || !meta.open) {
    snapshotCache.delete(messageId);
    return null;
  }
  const entry = translationCache.get(cacheKey(messageId, meta.activeLanguage));
  if (!entry) {
    snapshotCache.set(messageId, null);
    return null;
  }
  const next: MessageTranslationPanelState = {
    messageId,
    open: meta.open,
    collapsed: meta.collapsed,
    targetLanguage: entry.targetLanguage,
    status: entry.status,
    text: entry.text,
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
  };
  snapshotCache.set(messageId, next);
  return next;
}

function notifyMessageChange(messageId: string): void {
  rebuildSnapshot(messageId);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMessageTranslationSnapshot(messageId: string): MessageTranslationPanelState | null {
  return snapshotCache.get(messageId) ?? null;
}

export function useMessageTranslation(messageId: string, sourceText: string): MessageTranslationPanelState | null {
  const snapshot = () => panelMetaByMessage.get(messageId)?.sourceText === sourceText.trim()
    ? getMessageTranslationSnapshot(messageId)
    : null;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export interface StartTranslationOptions {
  force?: boolean;
  modelId?: string;
  fetchImpl?: typeof fetch;
}

export function startMessageTranslation(
  messageId: string,
  sourceText: string,
  targetLanguageCode: string = getPreferredTranslateLanguage(),
  options: StartTranslationOptions = {},
): Promise<void> {
  const text = sourceText.trim();
  if (!messageId || !text) return Promise.resolve();

  const langOption = resolveTranslateLanguageOption(targetLanguageCode);
  const langCode = langOption.code;
  setPreferredTranslateLanguage(langCode);

  const previous = panelMetaByMessage.get(messageId);
  if (previous && previous.sourceText !== text) {
    for (const language of TRANSLATE_LANGUAGES) {
      const staleKey = cacheKey(messageId, language.code);
      activeControllers.get(staleKey)?.abort();
      activeControllers.delete(staleKey);
      translationCache.delete(staleKey);
    }
  }
  const key = cacheKey(messageId, langCode);
  const existing = translationCache.get(key);

  panelMetaByMessage.set(messageId, {
    sourceText: text,
    open: true,
    collapsed: false,
    activeLanguage: langCode,
  });

  if (!options.force && existing) {
    if (existing.status === 'done' || existing.status === 'streaming') {
      notifyMessageChange(messageId);
      return Promise.resolve();
    }
  }

  activeControllers.get(key)?.abort();
  const controller = new AbortController();
  activeControllers.set(key, controller);

  translationCache.set(key, {
    targetLanguage: langCode,
    status: 'streaming',
    text: '',
  });
  notifyMessageChange(messageId);

  const runFetch = options.fetchImpl ?? fetchWithAndroidLoopbackAuth;
  const url = resolveHubApiUrl('/v1/messages/translate');

  return (async () => {
    try {
      const response = await runFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          text,
          targetLanguage: langOption.promptName,
          ...(options.modelId ? { modelId: options.modelId } : {}),
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      if (!response.ok) {
        let errorCode = '';
        let errorMessage = '';
        try {
          const ct = (response.headers.get('content-type') ?? '').toLowerCase();
          if (ct.includes('application/json')) {
            const payload = (await response.json()) as Record<string, unknown>;
            if (typeof payload.error === 'string') errorCode = payload.error;
            if (typeof payload.message === 'string') errorMessage = payload.message;
          }
        } catch {
          // Fallback to HTTP status below.
        }
        if (controller.signal.aborted) return;
        const resolvedCode = errorCode || (response.status === 503 ? 'missing_model' : `http_${response.status}`);
        translationCache.set(key, {
          targetLanguage: langCode,
          status: 'error',
          text: '',
          errorCode: resolvedCode,
          error: errorMessage || resolvedCode,
        });
        notifyMessageChange(messageId);
        return;
      }

      if (!response.body) {
        if (!controller.signal.aborted) {
          translationCache.set(key, {
            targetLanguage: langCode,
            status: 'error',
            text: '',
            errorCode: 'empty_stream',
            error: 'Empty translation stream.',
          });
          notifyMessageChange(messageId);
        }
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let pendingCr = false;
      let accumulated = '';
      let finished = false;
      let streamError: string | null = null;

      const processBlock = (rawBlock: string) => {
        const parsed = parseSseBlock(rawBlock);
        if (!parsed) return;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(parsed.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const eventType = typeof payload.type === 'string' ? payload.type : parsed.eventName;
        if (eventType === 'text_delta' && typeof payload.delta === 'string' && payload.delta) {
          accumulated += payload.delta;
          translationCache.set(key, {
            targetLanguage: langCode,
            status: 'streaming',
            text: accumulated,
          });
          notifyMessageChange(messageId);
        } else if (eventType === 'done') {
          finished = payload.stopReason !== 'length';
        } else if (eventType === 'error') {
          streamError = typeof payload.message === 'string' && payload.message.trim()
            ? payload.message.trim()
            : 'Translation failed.';
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (controller.signal.aborted) return;
        if (done) break;
        const normalized = normalizeSseChunk(decoder.decode(value, { stream: true }), pendingCr);
        pendingCr = normalized.pendingCr;
        buffer += normalized.text;
        let splitIdx = buffer.indexOf('\n\n');
        while (splitIdx !== -1) {
          const block = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          processBlock(block);
          splitIdx = buffer.indexOf('\n\n');
        }
      }
      const trailing = normalizeSseChunk(decoder.decode(), pendingCr).text;
      if (trailing) buffer += trailing;
      if (buffer.trim()) processBlock(buffer);

      if (controller.signal.aborted) return;

      if (streamError) {
        translationCache.set(key, {
          targetLanguage: langCode,
          status: 'error',
          text: accumulated,
          errorCode: 'stream_error',
          error: streamError,
        });
      } else if (finished && accumulated.trim()) {
        translationCache.set(key, {
          targetLanguage: langCode,
          status: 'done',
          text: accumulated,
        });
      } else if (!finished && accumulated.trim()) {
        translationCache.set(key, {
          targetLanguage: langCode,
          status: 'error',
          text: accumulated,
          errorCode: 'incomplete_stream',
          error: 'Translation stream ended before completion.',
        });
      } else {
        translationCache.set(key, {
          targetLanguage: langCode,
          status: 'error',
          text: '',
          errorCode: 'empty_translation',
          error: 'Translation returned no content.',
        });
      }
      notifyMessageChange(messageId);
    } catch (error) {
      if (controller.signal.aborted) return;
      const current = translationCache.get(key);
      translationCache.set(key, {
        targetLanguage: langCode,
        status: 'error',
        text: current?.text ?? '',
        errorCode: 'network_error',
        error: error instanceof Error ? error.message : 'Translation request failed.',
      });
      notifyMessageChange(messageId);
    } finally {
      if (activeControllers.get(key) === controller) {
        activeControllers.delete(key);
      }
    }
  })();
}

export function stopMessageTranslation(messageId: string): void {
  const meta = panelMetaByMessage.get(messageId);
  if (!meta) return;
  const key = cacheKey(messageId, meta.activeLanguage);
  const ctrl = activeControllers.get(key);
  if (ctrl) {
    activeControllers.delete(key);
    ctrl.abort();
  }
  const entry = translationCache.get(key);
  if (!entry) return;
  if (entry.text.trim()) {
    translationCache.set(key, { ...entry, status: 'stopped' });
  } else {
    translationCache.delete(key);
    panelMetaByMessage.set(messageId, { ...meta, open: false });
  }
  notifyMessageChange(messageId);
}

export function retryMessageTranslation(
  messageId: string,
  sourceText: string,
  options: Omit<StartTranslationOptions, 'force'> = {},
): Promise<void> {
  const meta = panelMetaByMessage.get(messageId);
  const targetLanguage = meta?.activeLanguage ?? getPreferredTranslateLanguage();
  return startMessageTranslation(messageId, sourceText, targetLanguage, { ...options, force: true });
}

export function closeMessageTranslation(messageId: string): void {
  const meta = panelMetaByMessage.get(messageId);
  if (!meta) return;
  const key = cacheKey(messageId, meta.activeLanguage);
  const ctrl = activeControllers.get(key);
  if (ctrl) {
    activeControllers.delete(key);
    ctrl.abort();
    const entry = translationCache.get(key);
    if (entry && entry.status === 'streaming') {
      if (entry.text.trim()) {
        translationCache.set(key, { ...entry, status: 'stopped' });
      } else {
        translationCache.delete(key);
      }
    }
  }
  panelMetaByMessage.set(messageId, { ...meta, open: false });
  notifyMessageChange(messageId);
}

export function toggleMessageTranslationCollapsed(messageId: string): void {
  const meta = panelMetaByMessage.get(messageId);
  if (!meta || !meta.open) return;
  panelMetaByMessage.set(messageId, { ...meta, collapsed: !meta.collapsed });
  notifyMessageChange(messageId);
}

export function clearMessageTranslations(): void {
  for (const ctrl of activeControllers.values()) ctrl.abort();
  activeControllers.clear();
  translationCache.clear();
  panelMetaByMessage.clear();
  snapshotCache.clear();
  for (const listener of listeners) listener();
}

registerPlatformTenantCacheResetHook(clearMessageTranslations);
