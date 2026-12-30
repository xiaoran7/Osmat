/**
 * Osmat — Isomorphic Native Run-Body JSON/Base64 Budget Accounting (`run-payload-budget.ts`).
 * Zero-dependency helper shared by `@osmat/protocol`, `@osmat/server`, and `@osmat/web`.
 * Computes UTF-8 JSON payload size in O(1) per base64 attachment without `node:*` or DOM APIs.
 * Author: Tanner
 */
import { MAX_RUN_BODY_BYTES } from './m1.js';

/** Conservative fixed allowance for non-attachment JSON metadata fields in `/v1/runs/stream`, `/steer`, and `/compare`. */
export const NATIVE_RUN_BODY_OVERHEAD_BYTES = 4096;

export interface RunPayloadImageBudgetItem {
  mediaType?: string;
  name?: string;
  dataBase64?: string;
  sizeBytes?: number;
}

export interface RunPayloadDocumentBudgetItem {
  mediaType?: string;
  name?: string;
  dataBase64?: string;
  sizeBytes?: number;
  extractedText?: string;
}

export interface RunPayloadBudgetInput {
  prompt?: string;
  quotes?: ReadonlyArray<{ label: string; text: string }>;
  images?: ReadonlyArray<RunPayloadImageBudgetItem>;
  documents?: ReadonlyArray<RunPayloadDocumentBudgetItem>;
  envelopeOverheadBytes?: number;
}

export interface NativeRunBodyBudgetTracker {
  readonly currentBytes: number;
  canFitImage(item: RunPayloadImageBudgetItem): boolean;
  tryAppendImage(item: RunPayloadImageBudgetItem): boolean;
  canFitDocument(item: RunPayloadDocumentBudgetItem): boolean;
  tryAppendDocument(item: RunPayloadDocumentBudgetItem): boolean;
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function base64EncodedLength(rawBytes: number): number {
  return 4 * Math.ceil(Math.max(0, rawBytes) / 3);
}

function formatQuotedPromptForBudget(
  rawBody: string,
  quotes?: ReadonlyArray<{ label: string; text: string }>,
): string {
  const trimmedBody = rawBody.trim();
  if (!quotes || quotes.length === 0) return trimmedBody;
  const quoteBlocks = quotes.map((q) => `> **[${q.label}]**\n> ${q.text.replace(/\n/g, '\n> ')}`);
  if (trimmedBody.startsWith('/')) {
    return [trimmedBody, ...quoteBlocks].join('\n\n');
  }
  return [...quoteBlocks, trimmedBody].filter(Boolean).join('\n\n');
}

function resolveBase64Length(dataBase64?: string, sizeBytes?: number): number {
  if (typeof dataBase64 === 'string') return dataBase64.length;
  return base64EncodedLength(sizeBytes ?? 0);
}

function imageItemJsonBytes(item: RunPayloadImageBudgetItem): number {
  const shell = JSON.stringify({
    mediaType: item.mediaType ?? 'image/png',
    dataBase64: '',
    ...(item.name !== undefined ? { name: item.name } : {}),
  });
  return utf8ByteLength(shell) + resolveBase64Length(item.dataBase64, item.sizeBytes);
}

function documentItemJsonBytes(item: RunPayloadDocumentBudgetItem): number {
  const shell = JSON.stringify({
    mediaType: item.mediaType ?? 'application/pdf',
    dataBase64: '',
    ...(item.name !== undefined ? { name: item.name } : {}),
    ...(item.extractedText ? { extractedText: item.extractedText } : {}),
  });
  return utf8ByteLength(shell) + resolveBase64Length(item.dataBase64, item.sizeBytes);
}

const IMAGES_FIELD_SHELL_BYTES = utf8ByteLength(',"images":[]');
const DOCUMENTS_FIELD_SHELL_BYTES = utf8ByteLength(',"documents":[]');

/**
 * Estimates serialized UTF-8 JSON body byte size for native `/v1/runs/stream`, `/steer`,
 * and `/compare` requests in O(1) per base64 attachment.
 */
export function estimateNativeRunBodyBytes(input: RunPayloadBudgetInput): number {
  const overhead = input.envelopeOverheadBytes ?? NATIVE_RUN_BODY_OVERHEAD_BYTES;
  const fullPrompt = formatQuotedPromptForBudget(input.prompt ?? '', input.quotes);
  let total = overhead + utf8ByteLength(JSON.stringify(fullPrompt));

  const images = input.images;
  if (images && images.length > 0) {
    total += IMAGES_FIELD_SHELL_BYTES;
    for (let i = 0; i < images.length; i += 1) {
      total += imageItemJsonBytes(images[i]!) + (i > 0 ? 1 : 0);
    }
  }

  const documents = input.documents;
  if (documents && documents.length > 0) {
    total += DOCUMENTS_FIELD_SHELL_BYTES;
    for (let i = 0; i < documents.length; i += 1) {
      total += documentItemJsonBytes(documents[i]!) + (i > 0 ? 1 : 0);
    }
  }

  return total;
}

export function exceedsNativeRunBodyBudget(
  input: RunPayloadBudgetInput,
  maxBytes = MAX_RUN_BODY_BYTES,
): boolean {
  return estimateNativeRunBodyBytes(input) > maxBytes;
}

/**
 * Stateful incremental tracker for multi-file native intake batches.
 * Measures prompt, quotes, and existing attachments once, then checks/appends each file in O(1).
 */
export function createNativeRunBodyBudgetTracker(
  input: RunPayloadBudgetInput,
  maxBytes = MAX_RUN_BODY_BYTES,
): NativeRunBodyBudgetTracker {
  let imageCount = input.images?.length ?? 0;
  let documentCount = input.documents?.length ?? 0;
  let totalBytes = estimateNativeRunBodyBytes(input);

  const imageDelta = (item: RunPayloadImageBudgetItem): number =>
    (imageCount === 0 ? IMAGES_FIELD_SHELL_BYTES : 1) + imageItemJsonBytes(item);

  const documentDelta = (item: RunPayloadDocumentBudgetItem): number =>
    (documentCount === 0 ? DOCUMENTS_FIELD_SHELL_BYTES : 1) + documentItemJsonBytes(item);

  return {
    get currentBytes() {
      return totalBytes;
    },
    canFitImage(item: RunPayloadImageBudgetItem): boolean {
      return totalBytes + imageDelta(item) <= maxBytes;
    },
    tryAppendImage(item: RunPayloadImageBudgetItem): boolean {
      const nextBytes = totalBytes + imageDelta(item);
      if (nextBytes > maxBytes) return false;
      totalBytes = nextBytes;
      imageCount += 1;
      return true;
    },
    canFitDocument(item: RunPayloadDocumentBudgetItem): boolean {
      return totalBytes + documentDelta(item) <= maxBytes;
    },
    tryAppendDocument(item: RunPayloadDocumentBudgetItem): boolean {
      const nextBytes = totalBytes + documentDelta(item);
      if (nextBytes > maxBytes) return false;
      totalBytes = nextBytes;
      documentCount += 1;
      return true;
    },
  };
}
