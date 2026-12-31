import {
  ESTIMATED_TOKENS_PER_IMAGE,
  type SessionTreeEntry,
  type WireProtocol,
} from '@osmat/protocol';
import {
  ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT,
  estimateDocumentChars,
  estimateDocumentTokens,
  estimateDocumentsTokens,
  type DocumentTokenLike,
} from './document-tokens.js';

/**
 * Lightweight isomorphic entry token estimator (`@osmat/harness/entry-tokens`).
 * Split from `pi-sovereign.ts` so browser UI callers (`ComposerContextRing`) do not
 * pull server-only routing/guard modules into the initial bundle.
 * Author: Tanner
 */

export {
  ESTIMATED_TOKENS_PER_IMAGE,
  ESTIMATED_TOKENS_PER_NATIVE_DOCUMENT,
  estimateDocumentChars,
  estimateDocumentTokens,
  estimateDocumentsTokens,
  type DocumentTokenLike,
};

export function estimateEntryPayloadTokens(entry: SessionTreeEntry, protocol?: WireProtocol): number {
  let textLen =
    (entry.content?.length ?? 0) +
    (entry.title?.length ?? 0) +
    (entry.toolInput ? JSON.stringify(entry.toolInput).length : 0);

  if (entry.kind === 'assistant') {
    if (!protocol) {
      if (entry.thinkingBlocks?.length) {
        for (const block of entry.thinkingBlocks) {
          if (block.type === 'redacted_thinking') {
            textLen += block.data.length;
          } else {
            textLen +=
              block.thinking.length +
              (block.signature?.length ?? 0) +
              (block.thoughtSignature?.length ?? 0);
          }
        }
      } else {
        textLen +=
          (entry.thinking?.length ?? 0) +
          (entry.thinkingSignature?.length ?? 0) +
          (entry.redactedThinking?.length ?? 0);
      }
    } else {
      const signed = protocol === 'anthropic-messages' || protocol === 'gemini-generate-content';
      if (signed && entry.thinkingBlocks?.length) {
        for (const block of entry.thinkingBlocks) {
          if (block.type === 'redacted_thinking') {
            if (protocol === 'anthropic-messages') textLen += block.data.length;
          } else {
            const signature = protocol === 'anthropic-messages' ? block.signature : block.thoughtSignature;
            if (signature) textLen += block.thinking.length + signature.length;
          }
        }
      } else if (protocol === 'anthropic-messages') {
        if (entry.thinkingSignature) textLen += entry.thinkingSignature.length + (entry.thinking?.length ?? 0);
        textLen += entry.redactedThinking?.length ?? 0;
      } else if (protocol === 'openai-completions' && entry.toolCalls?.length) {
        textLen += entry.thinking?.length ?? 0;
      }
    }

    for (const call of entry.toolCalls ?? []) {
      const argsLen = (call.inputJson || (call.input ? JSON.stringify(call.input) : '')).length;
      textLen += call.id.length + call.name.length + argsLen + 24;
      if (!protocol || protocol === 'gemini-generate-content') {
        textLen += call.thoughtSignature?.length ?? 0;
      }
    }
  } else {
    textLen += entry.thinking?.length ?? 0;
  }

  const imageTokens =
    entry.kind !== 'assistant' ? (entry.images?.length ?? 0) * ESTIMATED_TOKENS_PER_IMAGE : 0;
  const documentTokens =
    entry.kind === 'user' ? estimateDocumentsTokens(entry.documents) : 0;
  return Math.max(12, Math.ceil(textLen / 4) + 12) + imageTokens + documentTokens;
}

export function estimateEntryTokens(entry: SessionTreeEntry): number {
  if (typeof entry.tokenEstimate === 'number' && entry.tokenEstimate >= 0) {
    return entry.tokenEstimate;
  }
  return estimateEntryPayloadTokens(entry);
}
