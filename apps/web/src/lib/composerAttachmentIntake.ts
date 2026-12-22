/**
 * Osmat — Shared Composer Attachment Intake Queue, Full-Envelope Byte Budget & Paste Helpers.
 * Ensures deterministic FIFO attachment ordering, exact UTF-8 remote command envelope budgeting
 * against `MAX_REMOTE_COMMAND_BYTES`, selection-aware mixed clipboard paste preservation,
 * and explicit unsupported-image format detection across `AgentHubComposer` and `OsmatRemoteComposer`.
 * Author: Tanner
 */
import type { ClipboardEvent } from 'react';
import { MAX_REMOTE_COMMAND_BYTES } from '@osmat/protocol';
import type { QuotedSnippet } from '../types/product';

export interface SerializedAttachmentQueue {
  enqueue<T>(task: () => Promise<T>): Promise<T>;
}

/**
 * Per-composer FIFO async intake queue.
 * Batch N+1 starts only after batch N finishes reading files and committing state.
 */
export function createSerializedAttachmentQueue(): SerializedAttachmentQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      const next = tail.then(task, task);
      tail = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}

export interface RemoteAttachmentWireItem {
  name: string;
  media_type: string;
  encoding: 'base64' | 'utf8';
  data: string;
}

export interface RemoteCommandEnvelopeParams {
  hubSessionId?: string;
  hostGeneration?: string | null;
  clientCmdId?: string;
  promptText?: string;
  quotes?: ReadonlyArray<Pick<QuotedSnippet, 'label' | 'text'>>;
  attachments?: ReadonlyArray<RemoteAttachmentWireItem>;
  commandExtra?: Record<string, unknown>;
  mode?: 'send_prompt' | 'connect';
}

const PLACEHOLDER_CLIENT_CMD_ID = '00000000-0000-0000-0000-000000000000';
const PLACEHOLDER_HUB_SESSION_ID = 'hub_000000000000';

export function formatPromptWithQuotes(
  promptText: string,
  quotes?: ReadonlyArray<Pick<QuotedSnippet, 'label' | 'text'>>,
): string {
  const quotePrefix = (quotes ?? []).map((quote) => `> **[${quote.label}]**\n> ${quote.text.replace(/\n/g, '\n> ')}`);
  return [...quotePrefix, promptText.trim()].filter(Boolean).join('\n\n');
}

export function utf8ByteLength(value: string): number {
  return new Blob([value]).size;
}

/**
 * Mirrors `dispatchRemoteCommand` (`agenthubRemoteClient.ts`) by serializing the full JSON
 * request envelope (`client_cmd_id`, `hub_session_id`, `host_generation`, `command`) including
 * prompt text, formatted quotes, and all existing plus candidate attachments.
 */
export function estimateRemoteCommandEnvelopeBytes(params: RemoteCommandEnvelopeParams): number {
  const text = formatPromptWithQuotes(params.promptText ?? '', params.quotes);
  const attachments = params.attachments && params.attachments.length > 0 ? params.attachments : undefined;
  const extra = params.commandExtra ?? {};
  const command = params.mode === 'connect'
    ? {
        action: 'connect',
        mode: 'create',
        workspace_path: typeof extra.workspace_path === 'string' ? extra.workspace_path : '',
        permission_mode: typeof extra.permission_mode === 'string' ? extra.permission_mode : 'default',
        ...(typeof extra.model === 'string' && extra.model ? { model: extra.model } : {}),
        ...(typeof extra.agent_type === 'string' && extra.agent_type ? { agent_type: extra.agent_type } : {}),
        initial_prompt: {
          text,
          ...(attachments ? { attachments } : {}),
          ...(typeof extra.model === 'string' && extra.model ? { model: extra.model } : {}),
          ...(typeof extra.effort === 'string' && extra.effort ? { effort: extra.effort } : {}),
          permission_mode: typeof extra.permission_mode === 'string' ? extra.permission_mode : 'default',
        },
      }
    : {
        action: 'send_prompt',
        text,
        acquire_control: true,
        permission_mode: 'default',
        ...extra,
        ...(attachments ? { attachments } : {}),
      };

  const payload = JSON.stringify({
    client_cmd_id: params.clientCmdId ?? PLACEHOLDER_CLIENT_CMD_ID,
    hub_session_id: params.hubSessionId ?? PLACEHOLDER_HUB_SESSION_ID,
    host_generation: params.hostGeneration ?? null,
    command,
  });
  return utf8ByteLength(payload);
}

export function exceedsRemoteCommandBudget(
  params: RemoteCommandEnvelopeParams,
  maxBytes = MAX_REMOTE_COMMAND_BYTES,
): boolean {
  return estimateRemoteCommandEnvelopeBytes(params) > maxBytes;
}

const UNSUPPORTED_IMAGE_EXT_RE = /\.(heic|heif|svg|bmp|tiff?|ico|avif|jxl|psd|raw|cr2|nef|arw|dng)$/i;

/**
 * Returns true for image formats that are NOT in the allowed raster set
 * (PNG, JPEG, WebP, GIF) — intended to be called after `inferImageMediaType(file)` returns null.
 */
export function isUnsupportedImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  return UNSUPPORTED_IMAGE_EXT_RE.test(file.name || '');
}

export interface ClipboardDataLike {
  items?: ArrayLike<{ kind: string; type?: string; getAsFile(): File | null }> | null;
  files?: ArrayLike<File> | null;
  getData?: (format: string) => string;
}

export interface ComposerPasteEventLike {
  clipboardData?: ClipboardDataLike | null;
  preventDefault: () => void;
  currentTarget?: Pick<HTMLTextAreaElement, 'selectionStart' | 'selectionEnd' | 'setSelectionRange'> | null;
}

export interface ComposerPasteOptions {
  currentText: string;
  textarea?: Pick<HTMLTextAreaElement, 'selectionStart' | 'selectionEnd' | 'setSelectionRange'> | null;
  onTextChange: (nextText: string, nextCursor: number) => void;
  onFiles: (files: File[]) => void;
}

export function extractClipboardFiles(clipboardData: ClipboardDataLike | null | undefined): File[] {
  const items = clipboardData?.items;
  if (items) {
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    return files;
  }
  return clipboardData?.files ? Array.from(clipboardData.files) : [];
}

export function insertTextAtSelection(
  currentText: string,
  insertedText: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): { nextText: string; nextCursor: number } {
  const start = typeof selectionStart === 'number' && Number.isFinite(selectionStart)
    ? Math.max(0, Math.min(currentText.length, selectionStart))
    : currentText.length;
  const end = typeof selectionEnd === 'number' && Number.isFinite(selectionEnd)
    ? Math.max(start, Math.min(currentText.length, selectionEnd))
    : start;
  return {
    nextText: `${currentText.slice(0, start)}${insertedText}${currentText.slice(end)}`,
    nextCursor: start + insertedText.length,
  };
}

/**
 * Shared selection-aware clipboard paste handler for both composers.
 * When clipboard items contain files, prevents default browser handling, preserves any non-empty
 * `text/plain` payload at `selectionStart..selectionEnd`, restores caret placement after the
 * inserted text, syncs draft state, and enqueues all pasted files.
 */
export function handleComposerPasteEvent(
  event: ComposerPasteEventLike | ClipboardEvent<HTMLTextAreaElement>,
  options: ComposerPasteOptions,
): boolean {
  const files = extractClipboardFiles(event.clipboardData);
  if (files.length === 0) return false;
  event.preventDefault();
  const plainText = event.clipboardData?.getData?.('text/plain') ?? '';
  if (plainText.length > 0) {
    const target = event.currentTarget ?? options.textarea ?? null;
    const { nextText, nextCursor } = insertTextAtSelection(
      options.currentText,
      plainText,
      target?.selectionStart,
      target?.selectionEnd,
    );
    options.onTextChange(nextText, nextCursor);
    if (target) {
      const restore = () => {
        try {
          target.setSelectionRange(nextCursor, nextCursor);
        } catch {
          /* ignore */
        }
      };
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(restore);
      } else {
        restore();
      }
    }
  }
  options.onFiles(files);
  return true;
}
