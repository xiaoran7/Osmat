/**
 * Osmat — PDF & Modern Office Document Attachment Intake (`documentAttachmentIntake.ts`).
 * - Routes `.pdf` to native PDF pass-through when the active model supports `pdf` input on
 *   Anthropic Messages, OpenAI Responses, or Gemini Generate Content (works in `server-hub`,
 *   `browser-local`, and `android-standalone`).
 * - Extracts `.docx`, `.xlsx`, `.pptx`, and fallback `.pdf` text via `POST /v1/documents/extract`
 *   when connected to the server hub, placing bounded labeled quotes into `ComposerQuotesTray`.
 * - Fails fast with clear bilingual errors on oversized, empty, corrupted, encrypted, legacy
 *   binary Office (`.doc`/`.xls`/`.ppt`), or textless scanned PDFs on text-only models.
 * Author: Tanner
 */
import {
  createNativeRunBodyBudgetTracker,
  MAX_DOCUMENT_FILE_BYTES,
  MAX_DOCUMENT_TOTAL_BYTES,
  MAX_EXTRACT_DOCUMENT_BYTES,
  MAX_EXTRACTED_DOCUMENT_CHARS,
  MAX_RUN_BODY_BYTES,
  type ModelDescriptor,
  type RunPayloadDocumentBudgetItem,
  type RunPayloadImageBudgetItem,
} from '@osmat/protocol';
import { protocolSupportsNativePdf } from '@osmat/plugins/wire-documents';
import { modelSupportsPdfInput } from '@osmat/plugins/wire-protocol-helpers';
import type { ComposerDocumentAttachment, ConnectionRuntimeMode } from '../types/product';
import { resolveHubApiUrl } from '../state/productApiClient';
import { fetchWithLoopbackTokenRetry } from '../state/productSseReplayRecovery';

export type SupportedDocumentKind = 'pdf' | 'docx' | 'xlsx' | 'pptx';
export type DocumentClassification =
  | { kind: SupportedDocumentKind }
  | { kind: 'legacy-office' }
  | null;

const LEGACY_OFFICE_EXT_RE = /\.(doc|xls|ppt)$/i;
const LEGACY_OFFICE_MIMES = new Set([
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
]);

export function classifyDocumentFile(file: Pick<File, 'name' | 'type'>): DocumentClassification {
  const mime = (file.type || '').trim().toLowerCase().split(';')[0] ?? '';
  const lower = (file.name || '').trim().toLowerCase();
  if (mime === 'application/pdf' || lower.endsWith('.pdf')) return { kind: 'pdf' };
  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    lower.endsWith('.docx')
  ) {
    return { kind: 'docx' };
  }
  if (
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    lower.endsWith('.xlsx')
  ) {
    return { kind: 'xlsx' };
  }
  if (
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    lower.endsWith('.pptx')
  ) {
    return { kind: 'pptx' };
  }
  if (LEGACY_OFFICE_MIMES.has(mime) || LEGACY_OFFICE_EXT_RE.test(lower)) {
    return { kind: 'legacy-office' };
  }
  return null;
}

export function modelSupportsNativePdfDelivery(
  model?: Pick<ModelDescriptor, 'modalities' | 'modalitiesUnknown' | 'preferredWireApi'> | null,
): boolean {
  if (!model) return false;
  return modelSupportsPdfInput(model) && protocolSupportsNativePdf(model.preferredWireApi);
}

export function formatDocumentBytesCompact(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1024);
  let text = '';
  for (let i = 0; i < limit; i += 1) text += String.fromCharCode(bytes[i]!);
  return text.includes('%PDF-');
}

export interface ServerDocumentExtractResponse {
  ok: boolean;
  name?: string;
  format?: SupportedDocumentKind;
  text?: string;
  totalChars?: number;
  truncated?: boolean;
  originalBytes?: number;
  error?: string;
  message?: string;
}

export type DocumentExtractFetchFn = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export function formatExtractErrorToast(
  fileName: string,
  errorCode: string | undefined,
  serverMessage: string | undefined,
  isEn: boolean,
): string {
  switch (errorCode) {
    case 'empty_file':
      return isEn ? `${fileName} is empty and cannot be attached.` : `${fileName} 为空文件，无法附加`;
    case 'file_too_large':
      return isEn
        ? `${fileName} exceeds the ${Math.round(MAX_EXTRACT_DOCUMENT_BYTES / (1024 * 1024))} MiB extraction limit.`
        : `${fileName} 超过 ${Math.round(MAX_EXTRACT_DOCUMENT_BYTES / (1024 * 1024))} MiB 提取上限`;
    case 'encrypted_document':
      return isEn
        ? `${fileName} is password-protected or encrypted and cannot be extracted.`
        : `${fileName} 已加密或受密码保护，无法提取正文`;
    case 'no_extractable_text':
      return isEn
        ? `${fileName} has no extractable text layer (e.g. scanned PDF). Switch to a PDF-capable model for native reading.`
        : `${fileName} 未检测到可提取文本层（可能为扫描版 PDF），请切换支持原生 PDF 的模型阅读`;
    case 'corrupted_document':
      return isEn
        ? `${fileName} appears corrupted or is not a valid document.`
        : `${fileName} 文件损坏或格式无效，无法解析`;
    case 'unsupported_format':
      return isEn
        ? `${fileName} is not a supported format. Use .pdf, .docx, .xlsx, or .pptx.`
        : `${fileName} 格式不受支持，请使用 .pdf、.docx、.xlsx 或 .pptx`;
    default:
      return serverMessage?.trim()
        ? (isEn ? `Failed to extract ${fileName}: ${serverMessage}` : `无法提取 ${fileName}：${serverMessage}`)
        : (isEn ? `Failed to extract text from ${fileName}.` : `无法提取文件 ${fileName} 的文本`);
  }
}

export interface DocumentIntakeOutcome {
  documents: ComposerDocumentAttachment[];
  quotes: Array<{ label: string; text: string }>;
  errors: string[];
}

export interface DocumentIntakeParams {
  files: ReadonlyArray<File>;
  isEn: boolean;
  remote: boolean;
  connectionMode?: ConnectionRuntimeMode;
  activeModel?: Pick<ModelDescriptor, 'modalities' | 'modalitiesUnknown' | 'preferredWireApi'> | null;
  existingDocumentBytes?: number;
  existingImages?: ReadonlyArray<RunPayloadImageBudgetItem>;
  existingDocuments?: ReadonlyArray<RunPayloadDocumentBudgetItem>;
  promptText?: string;
  quotes?: ReadonlyArray<{ label: string; text: string }>;
  fetchImpl?: DocumentExtractFetchFn;
  extractEndpointUrl?: string;
}

export async function processDocumentAttachments(params: DocumentIntakeParams): Promise<DocumentIntakeOutcome> {
  const {
    files,
    isEn,
    remote,
    connectionMode = 'server-hub',
    activeModel,
    existingDocumentBytes = 0,
    existingImages = [],
    existingDocuments,
    promptText = '',
    quotes = [],
    fetchImpl,
    extractEndpointUrl,
  } = params;

  const documents: ComposerDocumentAttachment[] = [];
  const quotesOut: Array<{ label: string; text: string }> = [];
  const errors: string[] = [];
  let totalDocBytes = Math.max(0, existingDocumentBytes);
  const nativePdfEligible = !remote && modelSupportsNativePdfDelivery(activeModel);
  const hasServerHub = connectionMode === 'server-hub';
  const nativeBudgetTracker = nativePdfEligible
    ? createNativeRunBodyBudgetTracker({
        prompt: promptText,
        quotes,
        images: existingImages,
        documents: existingDocuments ?? (totalDocBytes > 0 ? [{ mediaType: 'application/pdf', sizeBytes: totalDocBytes }] : []),
      })
    : null;
  const payloadLimitMiB = Math.round(MAX_RUN_BODY_BYTES / (1024 * 1024));
  const payloadLimitMessage = isEn
    ? `Message and attachments exceed the ${payloadLimitMiB} MiB request limit.`
    : `消息与附件合计超过 ${payloadLimitMiB} MiB 请求上限`;

  for (const file of files) {
    const fileName = file.name || 'document';
    const classified = classifyDocumentFile(file);
    if (!classified) continue;

    if (classified.kind === 'legacy-office') {
      errors.push(
        isEn
          ? `${fileName}: legacy binary Office formats (.doc, .xls, .ppt) are not supported. Convert to .docx, .xlsx, .pptx, or .pdf.`
          : `${fileName}：暂不支持旧版二进制 Office 格式（.doc/.xls/.ppt），请转换为 .docx/.xlsx/.pptx 或 .pdf`,
      );
      continue;
    }

    if (file.size <= 0) {
      errors.push(formatExtractErrorToast(fileName, 'empty_file', undefined, isEn));
      continue;
    }

    if (classified.kind === 'pdf' && nativePdfEligible) {
      if (file.size > MAX_DOCUMENT_FILE_BYTES) {
        errors.push(
          isEn
            ? `${fileName} exceeds the ${Math.round(MAX_DOCUMENT_FILE_BYTES / (1024 * 1024))} MiB PDF limit.`
            : `${fileName} 超过单个 PDF ${Math.round(MAX_DOCUMENT_FILE_BYTES / (1024 * 1024))} MiB 上限`,
        );
        continue;
      }
      if (totalDocBytes + file.size > MAX_DOCUMENT_TOTAL_BYTES) {
        errors.push(
          isEn
            ? `PDF attachments exceed the ${Math.round(MAX_DOCUMENT_TOTAL_BYTES / (1024 * 1024))} MiB total limit.`
            : `PDF 附件合计超过 ${Math.round(MAX_DOCUMENT_TOTAL_BYTES / (1024 * 1024))} MiB 上限`,
        );
        continue;
      }
      if (nativeBudgetTracker && !nativeBudgetTracker.canFitDocument({ mediaType: 'application/pdf', name: fileName, sizeBytes: file.size })) {
        errors.push(payloadLimitMessage);
        continue;
      }
      try {
        const buf = new Uint8Array(await file.arrayBuffer());
        if (buf.length === 0) {
          errors.push(formatExtractErrorToast(fileName, 'empty_file', undefined, isEn));
          continue;
        }
        if (!hasPdfHeader(buf)) {
          errors.push(formatExtractErrorToast(fileName, 'corrupted_document', undefined, isEn));
          continue;
        }
        const dataBase64 = bytesToBase64(buf);
        if (nativeBudgetTracker && !nativeBudgetTracker.tryAppendDocument({ mediaType: 'application/pdf', name: fileName, dataBase64 })) {
          errors.push(payloadLimitMessage);
          continue;
        }
        documents.push({
          id: `doc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: fileName,
          mediaType: 'application/pdf',
          dataBase64,
          sizeBytes: buf.length,
        });
        totalDocBytes += buf.length;
      } catch {
        errors.push(isEn ? `Failed to read ${fileName}.` : `无法读取文件 ${fileName}`);
      }
      continue;
    }

    // Office extraction or PDF text-only fallback requires the server hub.
    if (!hasServerHub) {
      errors.push(
        classified.kind === 'pdf'
          ? (isEn
              ? `${fileName}: PDF text extraction for text-only models requires the server hub (or switch to a PDF-capable model).`
              : `${fileName}：纯文本模型提取 PDF 正文需要连接本机服务端，或请切换支持原生 PDF 的模型`)
          : (isEn
              ? `${fileName}: Office document extraction (.docx/.xlsx/.pptx) requires the server hub.`
              : `${fileName}：Office 文档提取（.docx/.xlsx/.pptx）需要连接本机服务端`),
      );
      continue;
    }

    if (file.size > MAX_EXTRACT_DOCUMENT_BYTES) {
      errors.push(formatExtractErrorToast(fileName, 'file_too_large', undefined, isEn));
      continue;
    }

    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      if (buf.length === 0) {
        errors.push(formatExtractErrorToast(fileName, 'empty_file', undefined, isEn));
        continue;
      }
      const url = extractEndpointUrl ?? resolveHubApiUrl('/v1/documents/extract');
      const reqInit: RequestInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: fileName,
          mediaType: file.type || undefined,
          dataBase64: bytesToBase64(buf),
          maxChars: MAX_EXTRACTED_DOCUMENT_CHARS,
        }),
      };
      const res = fetchImpl ? await fetchImpl(url, reqInit) : await fetchWithLoopbackTokenRetry(url, reqInit);
      let payload: ServerDocumentExtractResponse = { ok: false };
      try {
        payload = (await res.json()) as ServerDocumentExtractResponse;
      } catch {
        payload = { ok: false, message: `HTTP ${res.status}` };
      }
      if (!res.ok || !payload.ok || !payload.text) {
        errors.push(formatExtractErrorToast(fileName, payload.error, payload.message, isEn));
        continue;
      }
      const sizeStr = formatDocumentBytesCompact(payload.originalBytes ?? buf.length);
      const label = `${fileName} (${sizeStr})`;
      const truncationSuffix = payload.truncated
        ? (isEn
            ? `\n...(truncated to ${payload.text.length} of ${payload.totalChars ?? payload.text.length} chars, original ${sizeStr})`
            : `\n...(已截断，显示 ${payload.text.length}/${payload.totalChars ?? payload.text.length} 字符，原文件 ${sizeStr})`)
        : '';
      quotesOut.push({ label, text: `${payload.text}${truncationSuffix}` });
    } catch {
      errors.push(
        isEn
          ? `Could not reach server hub to extract ${fileName}.`
          : `无法连接服务端提取 ${fileName}`,
      );
    }
  }

  return { documents, quotes: quotesOut, errors };
}
