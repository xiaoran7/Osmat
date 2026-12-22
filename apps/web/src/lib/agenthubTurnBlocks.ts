/**
 * Osmat — AgentHub Turn Block Grouping (`agenthubTurnBlocks.ts`).
 * Extracted from `AgentHubMainStage.tsx` for strict single-file hygiene and direct unit testability.
 * Author: Tanner
 */
import {
  groupConversationItems,
  type ConversationItem,
} from './agenthubRemoteClient';
import { splitThinkingContent, type ConversationActivityEntry } from './agenthubRemoteFold';
import type { MergedRemoteTranscriptItem } from '../state/useAgentHubStore';

export type TurnRenderBlock =
  | { kind: 'system'; id: string; text: string; informational: boolean }
  | { kind: 'activity'; key: string; entries: ConversationActivityEntry[] }
  | { kind: 'message'; key: string; item: ConversationItem; answerText?: string; optimisticMeta?: MergedRemoteTranscriptItem };

function isWhitespaceOnlyAssistant(item: ConversationItem, answerText?: string): boolean {
  if (item.kind !== 'assistant') return false;
  if (item.images && item.images.length > 0) return false;
  const text = answerText !== undefined ? answerText : item.text;
  return !text.trim();
}

function mergeAssistantTextSegments(prevText: string, nextText: string): string {
  const a = prevText.trimEnd();
  const b = nextText.trimStart();
  if (!a) return nextText;
  if (!b) return prevText;
  return `${a}\n\n${b}`;
}

export function buildTurnRenderBlocks(
  items: ReadonlyArray<MergedRemoteTranscriptItem>,
  options: { mergeAdjacentTools?: boolean; showReasoning?: boolean; showToolActivity?: boolean } = {},
): TurnRenderBlock[] {
  const mergeAdjacent = options.mergeAdjacentTools !== false;
  const includeReasoning = options.showReasoning !== false;
  const includeToolActivity = options.showToolActivity !== false;
  const blocks: TurnRenderBlock[] = [];
  const replies = new Map<string, number>();
  let buffer: MergedRemoteTranscriptItem[] = [];

  const pushActivity = (key: string, entries: ConversationActivityEntry[]) => {
    const visible = entries.filter((entry) =>
      entry.type === 'thinking' ? includeReasoning : includeToolActivity,
    );
    if (visible.length === 0) return;
    const prev = blocks.at(-1);
    if (mergeAdjacent && prev && prev.kind === 'activity') {
      prev.entries = [...prev.entries, ...visible];
      return;
    }
    blocks.push({ kind: 'activity', key, entries: [...visible] });
  };

  const pushMessage = (block: Extract<TurnRenderBlock, { kind: 'message' }>) => {
    const prev = blocks.at(-1);
    if (
      prev &&
      prev.kind === 'message' &&
      prev.item.kind === 'assistant' &&
      block.item.kind === 'assistant' &&
      prev.optimisticMeta?.phase === block.optimisticMeta?.phase &&
      block.optimisticMeta?.durationMs === undefined &&
      (!prev.item.turnId || !block.item.turnId || prev.item.turnId === block.item.turnId) &&
      !prev.optimisticMeta?.optimisticStatus &&
      !block.optimisticMeta?.optimisticStatus
    ) {
      const prevRaw = prev.answerText !== undefined ? prev.answerText : prev.item.text;
      const nextRaw = block.answerText !== undefined ? block.answerText : block.item.text;
      const prevClean = includeReasoning ? prevRaw : splitThinkingContent(prevRaw, false).cleanText;
      const nextClean = includeReasoning ? nextRaw : splitThinkingContent(nextRaw, false).cleanText;
      const mergedImages = [
        ...(prev.item.images ?? []),
        ...(block.item.images ?? []),
      ];
      prev.answerText = mergeAssistantTextSegments(prevClean, nextClean);
      if (mergedImages.length > 0) {
        prev.item = { ...prev.item, images: mergedImages };
      }
      return;
    }
    // A streamed reply has a wire ID, while the same reply in an older history file may have none.
    if (block.item.kind === 'assistant' && block.item.turnId) {
      const key = `reply:${block.item.turnId}:${block.optimisticMeta?.phase ?? ''}`;
      const occurrence = replies.get(key) ?? 0;
      replies.set(key, occurrence + 1);
      block.key = `${key}:${occurrence}`;
    }
    blocks.push(block);
  };

  const flushBuffer = () => {
    if (buffer.length === 0) return;
    const byId = new Map(buffer.map((it) => [it.id, it]));
    const coreItems: ConversationItem[] = buffer.map((it) => ({
      id: it.id,
      kind: it.kind as 'user' | 'assistant' | 'tool',
      text: it.text,
      images: it.images,
      title: it.title,
      command: it.command,
      output: it.output,
      description: it.description,
      status: it.status,
      background: it.background,
      turnId: it.turnId,
    }));
    const grouped = groupConversationItems(coreItems);
    for (let i = 0; i < grouped.length; i += 1) {
      const g = grouped[i]!;
      if (g.type === 'activity_group') {
        if (!mergeAdjacent) {
          for (let j = 0; j < g.entries.length; j += 1) {
            const entry = g.entries[j]!;
            const entryKey = entry.type === 'thinking'
              ? `th:${entry.id || `${i}-${j}`}`
              : `t:${entry.item.id}`;
            pushActivity(entryKey, [entry]);
          }
        } else {
          const key = `g:${g.entries[0]?.type === 'thinking' ? g.entries[0].id : g.entries[0]?.item.id ?? i}`;
          pushActivity(key, g.entries);
        }
        continue;
      }
      // Single tool items MUST render as activity entries, never through AgentHubMessageCard.
      if (g.item.kind === 'tool') {
        pushActivity(`${mergeAdjacent ? 'g' : 't'}:${g.item.id}`, [{ type: 'tool', item: g.item }]);
        continue;
      }
      if (g.item.kind === 'assistant') {
        const rawText = g.answerText !== undefined ? g.answerText : g.item.text;
        const parsed = splitThinkingContent(rawText, false);
        const hasImages = Boolean(g.item.images && g.item.images.length > 0);
        if (parsed.thinking && !parsed.cleanText.trim() && !hasImages) {
          pushActivity(`th:${g.item.id}`, [{ type: 'thinking', id: `th:${g.item.id}`, text: parsed.thinking, unclosed: parsed.isThinkingLive }]);
          continue;
        }
        if (mergeAdjacent && parsed.thinking && blocks.at(-1)?.kind === 'activity') {
          pushActivity(`th:${g.item.id}`, [{ type: 'thinking', id: `th:${g.item.id}`, text: parsed.thinking, unclosed: parsed.isThinkingLive }]);
          pushMessage({
            kind: 'message',
            key: `s:${g.item.id}`,
            item: g.item,
            answerText: parsed.cleanText,
            optimisticMeta: byId.get(g.item.id),
          });
          continue;
        }
        if (!includeReasoning && parsed.thinking) {
          if (parsed.cleanText.trim() || hasImages) {
            pushMessage({
              kind: 'message',
              key: `s:${g.item.id}`,
              item: g.item,
              answerText: parsed.cleanText,
              optimisticMeta: byId.get(g.item.id),
            });
          }
          continue;
        }
      }
      if (isWhitespaceOnlyAssistant(g.item, g.answerText)) {
        continue;
      }
      pushMessage({
        kind: 'message',
        key: `s:${g.item.id}`,
        item: g.item,
        answerText: g.answerText,
        optimisticMeta: byId.get(g.item.id),
      });
    }
    buffer = [];
  };

  for (const item of items) {
    if (item.kind === 'system') {
      flushBuffer();
      blocks.push({ kind: 'system', id: item.id, text: item.text, informational: item.status === 'completed' });
    } else {
      buffer.push(item);
    }
  }
  flushBuffer();
  return blocks;
}
