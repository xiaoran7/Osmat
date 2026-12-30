import { ESTIMATED_TOKENS_PER_IMAGE } from '@osmat/protocol';

export interface DocumentTokenLike {
  extractedText?: string;
}

export const ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT = ESTIMATED_TOKENS_PER_IMAGE * 2;

export function estimateDocumentChars(doc: DocumentTokenLike): number {
  const extracted = doc.extractedText?.trim();
  return extracted ? doc.extractedText!.length : ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT * 4;
}

export function estimateDocumentTokens(doc: DocumentTokenLike): number {
  return Math.ceil(estimateDocumentChars(doc) / 4);
}

export function estimateDocumentsTokens(documents?: ReadonlyArray<DocumentTokenLike>): number {
  if (!documents?.length) return 0;
  let total = 0;
  for (const doc of documents) {
    total += estimateDocumentTokens(doc);
  }
  return total;
}
