/**
 * Osmat — Shared Composer Attachment Intake Queue & Selection-Aware Clipboard Paste Helpers (`composerAttachmentIntake.ts`).
 * Re-exports unified 10 MiB remote envelope budgeting from `composerSubmitPreflight.ts` so both
 * composers and submit preflight share a single source of truth.
 * Author: Tanner
 */
import type { ClipboardEvent } from 'react';
import {
  createNativeRunBodyBudgetTracker,
  exceedsNativeRunBodyBudget,
  MAX_IMAGE_FILE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
  MAX_REMOTE_ATTACHMENT_BYTES,
  MAX_REMOTE_COMMAND_BYTES,
  type RunPayloadBudgetInput,
  type WireImageAttachment,
} from '@osmat/protocol';
import type { ComposerDocumentAttachment, ComposerImageAttachment, QuotedSnippet } from '../types/product';
import type { ComposerPermission } from './composerPermissions';
import { isWithinLocalDocumentBudget } from './composerQueueEdit';
import { resolveWireWorkspaceId } from './agenthubSessionTree';
import type { RemoteRunnerInfo } from './agenthubRemoteClient';
import {
  createRemoteEnvelopeBudgetTracker,
  estimateRemoteCommandEnvelopeBytes,
  exceedsRemoteCommandBudget,
  isWithinLocalImageBudget,
  type RemoteAttachmentWireItem,
  type RemoteCommandEnvelopeParams,
  type RemoteEnvelopeBudgetTracker,
} from './composerSubmitPreflight';

export {
  createRemoteEnvelopeBudgetTracker,
  estimateRemoteCommandEnvelopeBytes,
  exceedsRemoteCommandBudget,
  type RemoteAttachmentWireItem,
  type RemoteCommandEnvelopeParams,
  type RemoteEnvelopeBudgetTracker,
};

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

const ALLOWED_IMAGE_MIME = new Set<WireImageAttachment['mediaType']>(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const UNSUPPORTED_IMAGE_EXT_RE = /\.(heic|heif|svg|bmp|tiff?|ico|avif|jxl|psd|raw|cr2|nef|arw|dng)$/i;
const TEXT_ATTACHMENT_EXT_RE =
  /\.(txt|md|markdown|json|yaml|yml|toml|ini|cfg|conf|env|csv|tsv|log|xml|html|htm|css|scss|less|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|kts|c|h|cc|cpp|hpp|cs|php|sql|sh|bash|zsh|ps1|bat|cmd|dockerfile|makefile|gitignore|swift|dart|vue|svelte|graphql|proto)$/i;

export function isTextAttachment(file: File): boolean {
  return file.type.startsWith('text/') ||
    /json|xml|javascript|typescript|yaml|x-sh|x-python/i.test(file.type) ||
    TEXT_ATTACHMENT_EXT_RE.test(file.name) ||
    /^(?:Dockerfile|Makefile)$/i.test(file.name);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Infers a supported raster image MIME type from `file.type` (normalizing `image/jpg`)
 * or falls back to the filename extension when `file.type` is empty (e.g. Android SAF / desktop drops).
 */
export function inferImageMediaType(file: Pick<File, 'name' | 'type'>): WireImageAttachment['mediaType'] | null {
  const raw = (file.type || '').toLowerCase();
  if (raw === 'image/jpg') return 'image/jpeg';
  if (ALLOWED_IMAGE_MIME.has(raw as WireImageAttachment['mediaType'])) return raw as WireImageAttachment['mediaType'];
  const lower = (file.name || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return null;
}

const remoteAttachmentClientIds = new WeakMap<object, string>();
const attachmentRefMutations = new WeakMap<object, number>();
let nextRemoteAttachmentClientId = 1;

export function bumpAttachmentRefMutation(attachmentsRef: { current: unknown }): number {
  const next = (attachmentRefMutations.get(attachmentsRef) ?? 0) + 1;
  attachmentRefMutations.set(attachmentsRef, next);
  return next;
}

export function getAttachmentRefMutation(attachmentsRef: { current: unknown }): number {
  return attachmentRefMutations.get(attachmentsRef) ?? 0;
}

/**
 * Returns a stable client-only ID for a staged remote attachment without mutating
 * or extending the wire `RemoteAttachmentPayload` object shape.
 */
export function getRemoteAttachmentClientId(attachment: RemoteAttachmentWireItem): string {
  const existing = remoteAttachmentClientIds.get(attachment);
  if (existing) return existing;
  const id = `att_${nextRemoteAttachmentClientId++}`;
  remoteAttachmentClientIds.set(attachment, id);
  return id;
}

export function removeRemoteAttachmentByClientId<T extends RemoteAttachmentWireItem>(
  attachments: readonly T[],
  clientId: string,
): T[] {
  const next = attachments.filter((attachment) => getRemoteAttachmentClientId(attachment) !== clientId);
  return next.length === attachments.length ? (attachments as T[]) : next;
}

export function syncRemoveRemoteAttachmentById<T extends RemoteAttachmentWireItem>(
  attachmentsRef: { current: T[] },
  setAttachments: (updater: (prev: T[]) => T[]) => void,
  clientId: string,
): void {
  bumpAttachmentRefMutation(attachmentsRef);
  attachmentsRef.current = removeRemoteAttachmentByClientId(attachmentsRef.current, clientId);
  setAttachments((prev) => removeRemoteAttachmentByClientId(prev, clientId));
}

/**
 * Returns true for image formats that are NOT in the allowed raster set
 * (PNG, JPEG, WebP, GIF) — intended to be called after `inferImageMediaType(file)` returns null.
 */
export function isUnsupportedImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  return UNSUPPORTED_IMAGE_EXT_RE.test(file.name || '');
}

export function buildOsmatRemoteEnvelopeConfig(params: {
  runner: RemoteRunnerInfo | null;
  workspacePath: string;
  agentId: string;
  model?: string;
  effort?: string;
  permissionMode: ComposerPermission;
}): Omit<RemoteCommandEnvelopeParams, 'attachments' | 'promptText' | 'quotes'> {
  return {
    mode: 'connect',
    hostGeneration: params.runner?.hostGeneration ?? null,
    workspacePath: resolveWireWorkspaceId(params.workspacePath, params.runner),
    agentType: params.agentId && params.agentId !== 'auto' ? params.agentId : undefined,
    model: params.model || undefined,
    effort: params.effort || undefined,
    permissionMode: params.permissionMode,
  };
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
    if (files.length > 0) return files;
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
 * Detects OS file-manager clipboard echoes where copying image file(s) also populates
 * `text/plain` solely with those exact filenames (or `file://` URLs).
 */
export function isClipboardFileNameEcho(plainText: string, files: readonly File[]): boolean {
  const lines = plainText.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length !== files.length) return false;
  const names = files.map((file) => file.name.trim()).filter(Boolean);
  if (names.length !== files.length) return false;
  return lines.every((line, idx) => {
    const name = names[idx]!;
    const unquoted = (
      (line.startsWith('"') && line.endsWith('"')) ||
      (line.startsWith("'") && line.endsWith("'"))
    ) && line.length >= 2
      ? line.slice(1, -1).trim()
      : line;
    if (unquoted === name) return true;
    const endsWithName = (value: string) => value.endsWith(`/${name}`) || value.endsWith(`\\${name}`);
    if (/^file:\/\//i.test(unquoted)) {
      try {
        return endsWithName(decodeURIComponent(unquoted));
      } catch {
        return endsWithName(unquoted);
      }
    }
    if (/^(?:[a-zA-Z]:[\\/]|(?:\\\\|\/\/)[^\\/\s]+[\\/]|\/)/.test(unquoted)) {
      return endsWithName(unquoted);
    }
    return false;
  });
}

/**
 * Shared selection-aware clipboard paste handler for both composers.
 * When clipboard items contain files, prevents default browser handling, preserves any non-empty
 * `text/plain` payload (excluding OS file-manager filename echoes) at `selectionStart..selectionEnd`,
 * restores caret placement after the inserted text, syncs draft state, and enqueues all pasted files.
 */
export function handleComposerPasteEvent(
  event: ComposerPasteEventLike | ClipboardEvent<HTMLTextAreaElement>,
  options: ComposerPasteOptions,
): boolean {
  const files = extractClipboardFiles(event.clipboardData);
  if (files.length === 0) return false;
  event.preventDefault();
  const plainText = event.clipboardData?.getData?.('text/plain') ?? '';
  if (plainText.length > 0 && !isClipboardFileNameEcho(plainText, files)) {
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

export const NATIVE_PAYLOAD_TOO_LARGE_ZH = '消息与附件合计超过 32 MiB 请求上限，请移除部分附件或精简内容后重试';
export const NATIVE_PAYLOAD_TOO_LARGE_EN =
  'Message and attachments exceed the 32 MiB request limit. Remove some attachments or shorten your message and try again.';

export interface NativeRunPayloadCheckInput {
  prompt?: string;
  quotes?: ReadonlyArray<Pick<QuotedSnippet, 'label' | 'text'>>;
  images?: ReadonlyArray<Pick<ComposerImageAttachment, 'sizeBytes' | 'mediaType' | 'dataBase64' | 'name'>>;
  documents?: ReadonlyArray<Pick<ComposerDocumentAttachment, 'sizeBytes' | 'mediaType' | 'dataBase64' | 'name' | 'extractedText'>>;
  isEn: boolean;
}

export type NativeRunPayloadCheckResult =
  | { ok: true }
  | { ok: false; errorCode: 'image_limit' | 'document_limit' | 'payload_too_large'; errorMessage: string };

export function validateNativeRunPayload(input: NativeRunPayloadCheckInput): NativeRunPayloadCheckResult {
  const images = input.images ?? [];
  const documents = input.documents ?? [];
  if (!isWithinLocalImageBudget(images)) {
    return {
      ok: false,
      errorCode: 'image_limit',
      errorMessage: input.isEn
        ? 'Use up to 5 MiB per image and 20 MiB in total.'
        : '本机图片每张不超过 5 MiB，合计不超过 20 MiB',
    };
  }
  if (!isWithinLocalDocumentBudget(documents)) {
    return {
      ok: false,
      errorCode: 'document_limit',
      errorMessage: input.isEn
        ? 'Use up to 10 MiB per PDF and 20 MiB in total.'
        : '本机 PDF 每份不超过 10 MiB，合计不超过 20 MiB',
    };
  }
  if (
    exceedsNativeRunBodyBudget({
      prompt: input.prompt,
      quotes: input.quotes,
      images,
      documents,
    })
  ) {
    return {
      ok: false,
      errorCode: 'payload_too_large',
      errorMessage: input.isEn ? NATIVE_PAYLOAD_TOO_LARGE_EN : NATIVE_PAYLOAD_TOO_LARGE_ZH,
    };
  }
  return { ok: true };
}

export interface RemoteImageEnvelopeBudget extends Omit<RemoteCommandEnvelopeParams, 'attachments'> {
  existingAttachments?: ReadonlyArray<RemoteAttachmentWireItem>;
}

export async function readImageFilesAsAttachments(
  fileList: FileList | File[],
  existingBytes = 0,
  remote = false,
  remoteEnvelope?: RemoteImageEnvelopeBudget,
  nativeBudget?: RunPayloadBudgetInput,
): Promise<{ images: ComposerImageAttachment[]; rejected: Array<{ name: string; reason: string }> }> {
  const images: ComposerImageAttachment[] = [];
  const rejected: Array<{ name: string; reason: string }> = [];
  let total = remote ? 4 * Math.ceil(Math.max(0, existingBytes) / 3) : existingBytes;
  const maxBytes = remote ? MAX_REMOTE_COMMAND_BYTES : MAX_IMAGE_TOTAL_BYTES;
  const budgetTracker = remote && remoteEnvelope
    ? createRemoteEnvelopeBudgetTracker(
        { ...remoteEnvelope, attachments: remoteEnvelope.existingAttachments ?? [] },
        MAX_REMOTE_COMMAND_BYTES,
      )
    : null;
  const nativeTracker = !remote && nativeBudget ? createNativeRunBodyBudgetTracker(nativeBudget) : null;
  for (const file of Array.from(fileList)) {
    const mediaType = inferImageMediaType(file);
    if (!mediaType) {
      rejected.push({ name: file.name || 'file', reason: 'unsupported_type' });
      break;
    }
    if (file.size <= 0 || file.size > (remote ? MAX_REMOTE_ATTACHMENT_BYTES : MAX_IMAGE_FILE_BYTES)) {
      rejected.push({ name: file.name || 'image', reason: file.size ? 'too_large' : 'empty' });
      break;
    }
    const name = file.name || `image.${mediaType.split('/')[1]}`;
    const bytes = remote ? 4 * Math.ceil(file.size / 3) : file.size;
    if (budgetTracker ? !budgetTracker.canFitBase64Bytes(name, mediaType, file.size) : total + bytes > maxBytes) {
      rejected.push({ name, reason: 'limit_exceeded' });
      break;
    }
    if (nativeTracker && !nativeTracker.canFitImage({ mediaType, name, sizeBytes: file.size })) {
      rejected.push({ name, reason: 'payload_too_large' });
      break;
    }
    try {
      const buf = typeof file.arrayBuffer === 'function' ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array(0);
      if (buf.length === 0) {
        rejected.push({ name: file.name || 'image', reason: 'empty' });
        break;
      }
      const dataBase64 = bytesToBase64(buf);
      if (budgetTracker && !budgetTracker.tryAppend({ name, media_type: mediaType, encoding: 'base64', data: dataBase64 })) {
        rejected.push({ name, reason: 'limit_exceeded' });
        break;
      }
      if (nativeTracker && !nativeTracker.tryAppendImage({ mediaType, name, dataBase64 })) {
        rejected.push({ name, reason: 'payload_too_large' });
        break;
      }
      images.push({
        id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        mediaType,
        dataBase64,
        sizeBytes: buf.length,
      });
      total += bytes;
    } catch {
      rejected.push({ name: file.name || 'image', reason: 'read_failed' });
      break;
    }
  }
  return { images, rejected };
}
