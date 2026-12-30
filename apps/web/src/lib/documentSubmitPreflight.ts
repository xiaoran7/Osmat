/**
 * Osmat — Submit-Time PDF Extraction Preflight (`documentSubmitPreflight.ts`).
 * When a user stages PDFs under a native-PDF model and later switches to a non-PDF model
 * before submitting, steering, or queueing, extracts PDF text via `POST /v1/documents/extract`
 * in `server-hub` mode so wire serialization sends `[Document: <name>]` instead of an omitted
 * placeholder. Fails non-destructively with a bilingual toast when offline or extraction fails.
 * Author: Tanner
 */
import type { MutableRefObject } from 'react';
import {
  MAX_EXTRACT_DOCUMENT_BYTES,
  MAX_EXTRACTED_DOCUMENT_CHARS,
  type ModelDescriptor,
  type WireDocumentAttachment,
} from '@osmat/protocol';
import type { ComposerDocumentAttachment, ConnectionRuntimeMode } from '../types/product';
import { resolveHubApiUrl } from '../state/productApiClient';
import { fetchWithLoopbackTokenRetry } from '../state/productSseReplayRecovery';
import {
  formatDocumentBytesCompact,
  formatExtractErrorToast,
  modelSupportsNativePdfDelivery,
  type DocumentExtractFetchFn,
  type ServerDocumentExtractResponse,
} from './documentAttachmentIntake';

export type DocumentSubmitModelLike = Pick<
  ModelDescriptor,
  'modalities' | 'modalitiesUnknown' | 'preferredWireApi'
>;

export type DocumentSubmitPreflightResult =
  | { ok: true; documents: WireDocumentAttachment[] }
  | { ok: false; errorMessage: string };

export function needsDocumentSubmitPreflight(
  documents: ReadonlyArray<ComposerDocumentAttachment>,
  activeModel?: DocumentSubmitModelLike | null,
): boolean {
  if (documents.length === 0) return false;
  if (modelSupportsNativePdfDelivery(activeModel)) return false;
  return documents.some((doc) => !doc.extractedText?.trim());
}

function toWireDocument(doc: ComposerDocumentAttachment, extractedText?: string): WireDocumentAttachment {
  const finalText = extractedText ?? doc.extractedText;
  return {
    mediaType: doc.mediaType,
    dataBase64: doc.dataBase64,
    name: doc.name,
    ...(finalText ? { extractedText: finalText } : {}),
  };
}

export function formatNonServerHubPdfPreflightToast(fileName: string, isEn: boolean): string {
  return isEn
    ? `${fileName}: PDF text extraction for text-only models requires the server hub (or switch to a PDF-capable model).`
    : `${fileName}：纯文本模型提取 PDF 正文需要连接本机服务端，或请切换支持原生 PDF 的模型`;
}

export async function resolveDocumentsForSubmit(params: {
  documents: ReadonlyArray<ComposerDocumentAttachment>;
  activeModel?: DocumentSubmitModelLike | null;
  connectionMode: ConnectionRuntimeMode;
  isEn: boolean;
  fetchImpl?: DocumentExtractFetchFn;
  extractEndpointUrl?: string;
}): Promise<DocumentSubmitPreflightResult> {
  const { documents, activeModel, connectionMode, isEn, fetchImpl, extractEndpointUrl } = params;
  if (!needsDocumentSubmitPreflight(documents, activeModel)) {
    return { ok: true, documents: documents.map((doc) => toWireDocument(doc)) };
  }
  const firstPending = documents.find((doc) => !doc.extractedText?.trim())!;
  if (connectionMode !== 'server-hub') {
    return {
      ok: false,
      errorMessage: formatNonServerHubPdfPreflightToast(firstPending.name || 'document.pdf', isEn),
    };
  }

  const url = extractEndpointUrl ?? resolveHubApiUrl('/v1/documents/extract');
  const resolved: WireDocumentAttachment[] = [];
  for (const doc of documents) {
    if (doc.extractedText?.trim()) {
      resolved.push(toWireDocument(doc));
      continue;
    }
    const fileName = doc.name || 'document.pdf';
    if (doc.sizeBytes <= 0 || !doc.dataBase64) {
      return { ok: false, errorMessage: formatExtractErrorToast(fileName, 'empty_file', undefined, isEn) };
    }
    if (doc.sizeBytes > MAX_EXTRACT_DOCUMENT_BYTES) {
      return { ok: false, errorMessage: formatExtractErrorToast(fileName, 'file_too_large', undefined, isEn) };
    }
    try {
      const reqInit: RequestInit = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: fileName,
          mediaType: doc.mediaType || undefined,
          dataBase64: doc.dataBase64,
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
      if (!res.ok || !payload.ok || !payload.text?.trim()) {
        return { ok: false, errorMessage: formatExtractErrorToast(fileName, payload.error, payload.message, isEn) };
      }
      const sizeStr = formatDocumentBytesCompact(payload.originalBytes ?? doc.sizeBytes);
      const truncationSuffix = payload.truncated
        ? (isEn
            ? `\n...(truncated to ${payload.text.length} of ${payload.totalChars ?? payload.text.length} chars, original ${sizeStr})`
            : `\n...(已截断，显示 ${payload.text.length}/${payload.totalChars ?? payload.text.length} 字符，原文件 ${sizeStr})`)
        : '';
      resolved.push(toWireDocument(doc, `${payload.text}${truncationSuffix}`));
    } catch {
      return {
        ok: false,
        errorMessage: isEn
          ? `Could not reach server hub to extract ${fileName}.`
          : `无法连接服务端提取 ${fileName}`,
      };
    }
  }
  return { ok: true, documents: resolved };
}

export function runWithDocumentSubmitPreflight(params: {
  documents: ReadonlyArray<ComposerDocumentAttachment>;
  activeModel?: DocumentSubmitModelLike | null;
  connectionMode: ConnectionRuntimeMode;
  isEn: boolean;
  inFlightRef?: MutableRefObject<boolean>;
  scopeKey?: string;
  scopeKeyRef?: MutableRefObject<string>;
  fetchImpl?: DocumentExtractFetchFn;
  onError: (message: string) => void;
  onReady: (resolvedDocuments?: WireDocumentAttachment[]) => void;
}): void {
  const {
    documents,
    activeModel,
    connectionMode,
    isEn,
    inFlightRef,
    scopeKey,
    scopeKeyRef,
    fetchImpl,
    onError,
    onReady,
  } = params;
  if (!needsDocumentSubmitPreflight(documents, activeModel)) {
    onReady(undefined);
    return;
  }
  if (inFlightRef?.current) return;
  const firstPending = documents.find((doc) => !doc.extractedText?.trim())!;
  if (connectionMode !== 'server-hub') {
    onError(formatNonServerHubPdfPreflightToast(firstPending.name || 'document.pdf', isEn));
    return;
  }
  if (inFlightRef) inFlightRef.current = true;
  void resolveDocumentsForSubmit({ documents, activeModel, connectionMode, isEn, fetchImpl })
    .then((result) => {
      if (scopeKey !== undefined && scopeKeyRef && scopeKeyRef.current !== scopeKey) return;
      if (!result.ok) {
        onError(result.errorMessage);
        return;
      }
      onReady(result.documents);
    })
    .finally(() => {
      if (inFlightRef) inFlightRef.current = false;
    });
}
