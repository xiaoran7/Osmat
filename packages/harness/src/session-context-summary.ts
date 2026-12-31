/**
 * Shared isomorphic active-branch context token summary computation (`session-context-summary.ts`).
 * - Used by `@osmat/server` to attach lightweight `contextSummary` to paged `GET /v1/sessions/:id`
 *   responses before tail slicing, and by `@osmat/web` `ComposerContextRing` to meter both
 *   full sessions and tail-paged sessions with live appended turns.
 * Author: Tanner
 */
import {
  estimateTextTokens,
  type ContextEditPayload,
  type SessionContextSummary,
  type SessionTreeEntry,
} from '@osmat/protocol';
import { estimateEntryPayloadTokens } from './entry-tokens.js';

export interface ActiveBranchContextSummaryOptions {
  /** True when older active-branch entries precede `entries[0]` (tail-paged slice). */
  hasMoreOlder?: boolean;
}

export interface ResolvedContextBuckets {
  messagesTokens: number;
  toolsTokens: number;
  recordedSchemaTokens: number;
  /** True when a trailing `context_edit` targets an unloaded historical entry preceding the loaded tail window. */
  needsSummaryRefresh?: boolean;
}

export interface ContextPromptBaseline {
  compiledTotal: number;
  systemPromptTokens: number;
  effectiveMemoryTokens: number;
}

function hasValidTokensAfter(entry: SessionTreeEntry): boolean {
  const tokensAfter = entry.compaction?.tokensAfter;
  return typeof tokensAfter === 'number' && Number.isFinite(tokensAfter) && tokensAfter > 0;
}

function readValidToolSchemaTokens(entry: SessionTreeEntry): number {
  const schemaTokens = entry.compaction?.toolSchemaTokens;
  return typeof schemaTokens === 'number' && Number.isFinite(schemaTokens) && schemaTokens > 0
    ? schemaTokens
    : 0;
}

function entryTokenBucket(kind: SessionTreeEntry['kind']): 'messages' | 'tools' | null {
  if (kind === 'tool_call' || kind === 'tool_result') return 'tools';
  if (kind === 'user' || kind === 'assistant') return 'messages';
  return null;
}

export function estimateSessionEntryTokens(entry: SessionTreeEntry): number {
  const stamped = typeof entry.tokenEstimate === 'number' && entry.tokenEstimate > 0 ? entry.tokenEstimate : 0;
  const hasUnderstampedPayload =
    (entry.kind === 'assistant' &&
      Boolean(entry.thinkingBlocks?.length || entry.thinkingSignature || entry.redactedThinking || entry.toolCalls?.length)) ||
    (entry.kind === 'user' && Boolean(entry.documents?.length));
  if (stamped > 0 && !hasUnderstampedPayload) return stamped;
  const payloadTokens = estimateEntryPayloadTokens(entry);
  return stamped > 0 ? Math.max(stamped, payloadTokens) : payloadTokens;
}

function estimateEditedTokens(
  rawTokens: number,
  edit: ContextEditPayload | undefined,
): number {
  if (edit?.action === 'omit') return 0;
  if (edit?.action === 'fold') {
    return edit.foldedSummary !== undefined
      ? estimateTextTokens(edit.foldedSummary)
      : edit.savedTokens > 0
        ? Math.max(16, rawTokens - Math.max(0, edit.savedTokens))
        : estimateTextTokens('[context folded]');
  }
  return rawTokens;
}

function estimateActiveEntry(
  entry: SessionTreeEntry,
  edits: Map<string, ContextEditPayload> | null,
): number {
  return estimateEditedTokens(estimateSessionEntryTokens(entry), edits?.get(entry.id));
}

/**
 * Computes a lightweight, prompt-independent active-branch token baseline.
 * - Honors `foldOnly` compaction entries with valid `tokensAfter` even when no full compaction exists.
 * - Preserves loaded pre-compaction kept entries when `hasMoreOlder` is true and `firstKeptEntryId`
 *   precedes the loaded slice.
 */
export function computeActiveBranchContextSummary(
  entries: readonly SessionTreeEntry[],
  options?: ActiveBranchContextSummaryOptions,
): SessionContextSummary {
  const snapshotLeafId = entries.length > 0 ? (entries[entries.length - 1]?.id ?? null) : null;
  if (entries.length === 0) {
    return { entryCount: 0, snapshotLeafId: null, messagesTokens: 0, toolsTokens: 0 };
  }

  let latestFullCompactionIdx = -1;
  let meterCompactionIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.kind !== 'compaction') continue;
    if (entry.compaction?.foldOnly) {
      if (meterCompactionIdx === -1 && hasValidTokensAfter(entry)) {
        meterCompactionIdx = i;
      }
      continue;
    }
    latestFullCompactionIdx = i;
    if (meterCompactionIdx === -1 && hasValidTokensAfter(entry)) {
      meterCompactionIdx = i;
    }
    break;
  }

  const hasNonRootHead = typeof entries[0]?.parentId === 'string' && entries[0].parentId.trim().length > 0;
  const isTruncatedSlice = Boolean(options?.hasMoreOlder) || hasNonRootHead;

  if (latestFullCompactionIdx === -1 && meterCompactionIdx >= 0) {
    const meterEntry = entries[meterCompactionIdx]!;
    const firstKeptId = meterEntry.compaction?.firstKeptEntryId ?? null;
    const firstKeptIdx = firstKeptId ? entries.findIndex((item) => item.id === firstKeptId) : -1;
    const isTruncatedWindow = isTruncatedSlice || Boolean(firstKeptId && firstKeptIdx === -1);
    if (!isTruncatedWindow) {
      meterCompactionIdx = -1;
    }
  }

  let startIndex = 0;
  let keptRangeStart = -1;
  let legacyCompactedBaseTokens = 0;
  let meterTokensAfter: number | undefined;
  let meterToolSchemaTokens: number | undefined;
  let meterFoldOnly: boolean | undefined;

  if (meterCompactionIdx >= 0) {
    const meterEntry = entries[meterCompactionIdx]!;
    meterTokensAfter = meterEntry.compaction!.tokensAfter;
    const schemaTokens = readValidToolSchemaTokens(meterEntry);
    if (schemaTokens > 0) meterToolSchemaTokens = schemaTokens;
    if (meterEntry.compaction?.foldOnly) meterFoldOnly = true;

    if (latestFullCompactionIdx >= 0) {
      const fullCompactionEntry = entries[latestFullCompactionIdx]!;
      const firstKeptId = fullCompactionEntry.compaction?.firstKeptEntryId ?? null;
      const firstKeptIdx = firstKeptId ? entries.findIndex((item) => item.id === firstKeptId) : -1;
      if (firstKeptIdx >= 0 && firstKeptIdx !== latestFullCompactionIdx) {
        keptRangeStart = firstKeptIdx;
      } else if (firstKeptId && firstKeptIdx === -1 && isTruncatedSlice) {
        keptRangeStart = 0;
      } else {
        keptRangeStart = latestFullCompactionIdx + 1;
      }
      startIndex = firstKeptIdx > meterCompactionIdx ? firstKeptIdx : meterCompactionIdx + 1;
    } else {
      const firstKeptId = meterEntry.compaction?.firstKeptEntryId ?? null;
      const firstKeptIdx = firstKeptId ? entries.findIndex((item) => item.id === firstKeptId) : -1;
      keptRangeStart = firstKeptIdx >= 0 && firstKeptIdx < meterCompactionIdx ? firstKeptIdx : 0;
      startIndex = meterCompactionIdx + 1;
    }
  } else if (latestFullCompactionIdx >= 0) {
    const fullCompactionEntry = entries[latestFullCompactionIdx]!;
    const firstKeptId = fullCompactionEntry.compaction?.firstKeptEntryId ?? null;
    const firstKeptIdx = firstKeptId ? entries.findIndex((item) => item.id === firstKeptId) : -1;
    legacyCompactedBaseTokens =
      typeof fullCompactionEntry.tokenEstimate === 'number' && fullCompactionEntry.tokenEstimate > 0
        ? fullCompactionEntry.tokenEstimate
        : estimateTextTokens(fullCompactionEntry.content);
    if (firstKeptIdx >= 0) {
      startIndex = firstKeptIdx;
    } else if (firstKeptId && isTruncatedSlice) {
      startIndex = 0;
    } else {
      startIndex = latestFullCompactionIdx + 1;
    }
  }

  const editScanStart = keptRangeStart >= 0 ? Math.min(keptRangeStart, startIndex) : startIndex;
  let editsAtMeter: Map<string, ContextEditPayload> | null = null;
  let editsByTarget: Map<string, ContextEditPayload> | null = null;
  for (let i = editScanStart; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry?.kind === 'context_edit' && entry.contextEdit) {
      if (!editsByTarget) editsByTarget = new Map();
      editsByTarget.set(entry.contextEdit.targetEntryId, entry.contextEdit);
      if (meterCompactionIdx >= 0 && i < meterCompactionIdx) {
        if (!editsAtMeter) editsAtMeter = new Map();
        editsAtMeter.set(entry.contextEdit.targetEntryId, entry.contextEdit);
      }
    }
  }

  let postMeterSavedTokens = 0;
  let keptToolsTokens = 0;
  if (keptRangeStart >= 0 && meterCompactionIdx >= 0) {
    for (let i = keptRangeStart; i < meterCompactionIdx; i += 1) {
      const entry = entries[i];
      if (!entry || entry.kind === 'context_edit' || entry.kind === 'compaction') continue;
      const rawTokens = estimateSessionEntryTokens(entry);
      const currentTokens = estimateEditedTokens(rawTokens, editsByTarget?.get(entry.id));
      if (editsByTarget) {
        const meterTokens = estimateEditedTokens(rawTokens, editsAtMeter?.get(entry.id));
        if (meterTokens > currentTokens) {
          postMeterSavedTokens += meterTokens - currentTokens;
        }
      }
      if (entryTokenBucket(entry.kind) === 'tools') {
        keptToolsTokens += currentTokens;
      }
    }
  }

  let messagesTokens = legacyCompactedBaseTokens;
  let toolsTokens = 0;
  for (let i = startIndex; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.kind === 'context_edit' || entry.kind === 'compaction') continue;
    const bucket = entryTokenBucket(entry.kind);
    if (!bucket) continue;
    const est = estimateActiveEntry(entry, editsByTarget);
    if (bucket === 'tools') {
      toolsTokens += est;
    } else {
      messagesTokens += est;
    }
  }

  return {
    entryCount: entries.length,
    snapshotLeafId,
    messagesTokens,
    toolsTokens,
    ...(meterTokensAfter !== undefined ? { meterTokensAfter } : {}),
    ...(meterToolSchemaTokens !== undefined ? { meterToolSchemaTokens } : {}),
    ...(postMeterSavedTokens > 0 ? { postMeterSavedTokens } : {}),
    ...(keptToolsTokens > 0 ? { keptToolsTokens } : {}),
    ...(meterFoldOnly ? { meterFoldOnly: true } : {}),
  };
}

/**
 * Resolves final `messagesTokens`, `toolsTokens`, and `recordedSchemaTokens` from a
 * `SessionContextSummary` given the client's prompt/memory baseline.
 */
export function resolveContextBucketsFromSummary(
  summary: SessionContextSummary,
  prompt: ContextPromptBaseline,
): ResolvedContextBuckets {
  if (typeof summary.meterTokensAfter === 'number' && Number.isFinite(summary.meterTokensAfter) && summary.meterTokensAfter > 0) {
    const recordedSchemaTokens =
      typeof summary.meterToolSchemaTokens === 'number' &&
      Number.isFinite(summary.meterToolSchemaTokens) &&
      summary.meterToolSchemaTokens > 0
        ? summary.meterToolSchemaTokens
        : 0;
    const promptBaseTokens =
      (prompt.compiledTotal > 0 ? prompt.compiledTotal : prompt.systemPromptTokens + prompt.effectiveMemoryTokens) +
      recordedSchemaTokens;
    let compactedBaseTokens = Math.max(0, summary.meterTokensAfter - promptBaseTokens);
    const saved = typeof summary.postMeterSavedTokens === 'number' && summary.postMeterSavedTokens > 0
      ? summary.postMeterSavedTokens
      : 0;
    if (saved > 0) {
      compactedBaseTokens = Math.max(0, compactedBaseTokens - saved);
    }
    const keptTools = typeof summary.keptToolsTokens === 'number' && summary.keptToolsTokens > 0
      ? summary.keptToolsTokens
      : 0;
    const reallocatedTools = Math.min(compactedBaseTokens, keptTools);
    compactedBaseTokens -= reallocatedTools;
    return {
      messagesTokens: compactedBaseTokens + Math.max(0, summary.messagesTokens),
      toolsTokens: reallocatedTools + Math.max(0, summary.toolsTokens),
      recordedSchemaTokens,
    };
  }

  return {
    messagesTokens: Math.max(0, summary.messagesTokens),
    toolsTokens: Math.max(0, summary.toolsTokens),
    recordedSchemaTokens: 0,
  };
}

/**
 * Combines a server-computed `contextSummary` (for a tail-paged session with `hasMoreOlder`)
 * with any newly appended live entries after `summary.snapshotLeafId`, falling back cleanly
 * to local active-branch calculation when `summary` is absent, `hasMoreOlder` is false,
 * `snapshotLeafId` is not present in `entries`, or a newer compaction supersedes the snapshot.
 */
export function resolveActiveBranchContextBuckets(
  entries: readonly SessionTreeEntry[],
  prompt: ContextPromptBaseline,
  options?: {
    hasMoreOlder?: boolean;
    contextSummary?: SessionContextSummary | null;
  },
): ResolvedContextBuckets {
  const hasMoreOlder = Boolean(options?.hasMoreOlder);
  const summary = options?.contextSummary ?? null;

  if (!hasMoreOlder || !summary) {
    const localSummary = computeActiveBranchContextSummary(entries, { hasMoreOlder });
    return resolveContextBucketsFromSummary(localSummary, prompt);
  }

  const snapshotIdx = summary.snapshotLeafId
    ? entries.findIndex((entry) => entry.id === summary.snapshotLeafId)
    : -1;
  if (snapshotIdx === -1) {
    const localSummary = computeActiveBranchContextSummary(entries, { hasMoreOlder });
    return resolveContextBucketsFromSummary(localSummary, prompt);
  }

  const trailing = entries.slice(snapshotIdx + 1);
  for (let i = 0; i < trailing.length; i += 1) {
    const entry = trailing[i];
    if (entry?.kind === 'compaction' && (!entry.compaction?.foldOnly || hasValidTokensAfter(entry))) {
      const localSummary = computeActiveBranchContextSummary(entries, { hasMoreOlder });
      return resolveContextBucketsFromSummary(localSummary, prompt);
    }
  }

  if (trailing.length === 0) return resolveContextBucketsFromSummary(summary, prompt);

  let trailingEdits: Map<string, ContextEditPayload> | null = null;
  let trailingEntryIds: Set<string> | null = null;
  for (let i = 0; i < trailing.length; i += 1) {
    const entry = trailing[i];
    if (!entry) continue;
    if (!trailingEntryIds) trailingEntryIds = new Set();
    trailingEntryIds.add(entry.id);
    if (entry.kind === 'context_edit' && entry.contextEdit) {
      if (!trailingEdits) trailingEdits = new Map();
      trailingEdits.set(entry.contextEdit.targetEntryId, entry.contextEdit);
    }
  }

  const base = resolveContextBucketsFromSummary(summary, prompt);
  let messagesTokens = base.messagesTokens;
  let toolsTokens = base.toolsTokens;
  let needsSummaryRefresh = false;

  if (trailingEdits) {
    const snapshotEntriesById = new Map<string, SessionTreeEntry>();
    let snapshotEdits: Map<string, ContextEditPayload> | null = null;
    for (let i = 0; i <= snapshotIdx; i += 1) {
      const entry = entries[i]!;
      snapshotEntriesById.set(entry.id, entry);
      if (entry.kind === 'context_edit' && entry.contextEdit) {
        if (!snapshotEdits) snapshotEdits = new Map();
        snapshotEdits.set(entry.contextEdit.targetEntryId, entry.contextEdit);
      }
    }
    for (const targetId of trailingEdits.keys()) {
      const target = snapshotEntriesById.get(targetId);
      if (!target) {
        if (!trailingEntryIds?.has(targetId)) {
          // Target precedes the loaded tail window: signal caller to refresh authoritative contextSummary
          // instead of blindly subtracting savedTokens (which would misattribute buckets or double-subtract).
          needsSummaryRefresh = true;
        }
        continue;
      }
      if (target.kind === 'context_edit' || target.kind === 'compaction') continue;
      const before = estimateActiveEntry(target, snapshotEdits);
      const after = estimateActiveEntry(target, trailingEdits);
      const diff = after - before;
      if (diff === 0) continue;
      if (target.kind === 'tool_call' || target.kind === 'tool_result') {
        toolsTokens = Math.max(0, toolsTokens + diff);
      } else if (target.kind === 'user' || target.kind === 'assistant') {
        messagesTokens = Math.max(0, messagesTokens + diff);
      }
    }
  }

  for (let i = 0; i < trailing.length; i += 1) {
    const entry = trailing[i];
    if (!entry || entry.kind === 'context_edit' || entry.kind === 'compaction') continue;
    const est = estimateActiveEntry(entry, trailingEdits);
    if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
      toolsTokens += est;
    } else if (entry.kind === 'user' || entry.kind === 'assistant') {
      messagesTokens += est;
    }
  }

  return {
    messagesTokens,
    toolsTokens,
    recordedSchemaTokens: base.recordedSchemaTokens,
    ...(needsSummaryRefresh ? { needsSummaryRefresh: true } : {}),
  };
}
