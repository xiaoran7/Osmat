/**
 * Osmat — Remote AgentHub Transcript In-Chat Find Helpers (`remoteChatFind.ts`).
 * Pure matching helpers for remote `TurnRenderBlock` arrays respecting `showReasoning` & `showToolActivity`.
 * Author: Tanner
 */
import type { ConversationActivityEntry, ConversationItem } from './agenthubRemoteFold';
import { splitThinkingContent } from './agenthubRemoteFold';
import type { TurnRenderBlock } from './agenthubTurnBlocks';

export interface RemoteChatFindOptions {
  showReasoning?: boolean;
  showToolActivity?: boolean;
}

export function normalizeFindQuery(query?: string): string {
  return (query ?? '').trim().toLowerCase();
}

export function textMatchesFindQuery(text: string | null | undefined, query?: string): boolean {
  const q = normalizeFindQuery(query);
  if (!q || !text) return false;
  return text.toLowerCase().includes(q);
}

export function toolItemMatchesFindQuery(item: ConversationItem, query?: string): boolean {
  const q = normalizeFindQuery(query);
  if (!q) return false;
  return [item.title, item.command, item.description, item.output, item.text].some(
    (part) => typeof part === 'string' && part.toLowerCase().includes(q),
  );
}

export function activityEntryMatchesFindQuery(
  entry: ConversationActivityEntry,
  query: string,
  options: RemoteChatFindOptions = {},
): boolean {
  const q = normalizeFindQuery(query);
  if (!q) return false;
  if (entry.type === 'thinking') {
    return options.showReasoning === true && entry.text.toLowerCase().includes(q);
  }
  return options.showToolActivity !== false && toolItemMatchesFindQuery(entry.item, q);
}

export function doesRemoteBlockMatchFindQuery(
  block: TurnRenderBlock,
  query: string,
  options: RemoteChatFindOptions = {},
): boolean {
  const q = normalizeFindQuery(query);
  if (!q) return true;
  if (block.kind === 'system') {
    return block.text.toLowerCase().includes(q);
  }
  if (block.kind === 'activity') {
    return block.entries.some((entry) => activityEntryMatchesFindQuery(entry, q, options));
  }
  const raw = block.answerText !== undefined ? block.answerText : block.item.text;
  if (block.item.kind === 'assistant') {
    const parsed = splitThinkingContent(raw, false);
    if (parsed.cleanText.toLowerCase().includes(q)) return true;
    if (options.showReasoning === true && parsed.thinking && parsed.thinking.toLowerCase().includes(q)) {
      return true;
    }
    return false;
  }
  return raw.toLowerCase().includes(q);
}

export function filterRemoteTurnsByFindQuery<T extends { blocks: ReadonlyArray<TurnRenderBlock> }>(
  turns: ReadonlyArray<T>,
  query: string,
  options: RemoteChatFindOptions = {},
): { turns: T[]; matchCount: number } {
  const q = normalizeFindQuery(query);
  if (!q) {
    return { turns: turns as T[], matchCount: 0 };
  }
  const matchedTurns: T[] = [];
  let matchCount = 0;
  for (const turn of turns) {
    let blockMatches = 0;
    for (const block of turn.blocks) {
      if (doesRemoteBlockMatchFindQuery(block, q, options)) {
        blockMatches += 1;
      }
    }
    if (blockMatches > 0) {
      matchedTurns.push(turn);
      matchCount += blockMatches;
    }
  }
  return { turns: matchedTurns, matchCount };
}
