import { memo, useCallback, useMemo } from 'react';
import type { ConversationActivityEntry } from '../lib/agenthubRemoteFold';
import { AgentHubToolCard, formatCleanToolHeader } from './AgentHubToolCard';
import { ToolActivityGroup } from './ToolActivitySummary';

type ToolActivityItem = Extract<ConversationActivityEntry, { type: 'tool' }>['item'];

const describeToolItem = (item: ToolActivityItem) => {
  const { label, detail } = formatCleanToolHeader(item);
  return { name: label, detail };
};

export const AgentHubActivityGroup = memo(function AgentHubActivityGroup({
  entries,
  isEn = false,
  showReasoning = true,
  showToolActivity = true,
  defaultExpanded = false,
  unwrapSingle = false,
  isTurnActive = false,
  anchorId,
  onQuote,
}: {
  entries: ReadonlyArray<ConversationActivityEntry>;
  isEn?: boolean;
  showReasoning?: boolean;
  showToolActivity?: boolean;
  defaultExpanded?: boolean;
  unwrapSingle?: boolean;
  isTurnActive?: boolean;
  anchorId?: string;
  onQuote?: (label: string, text: string) => void;
}) {
  const { thoughts, tools, live } = useMemo(() => {
    const thoughts: string[] = [];
    const tools: ToolActivityItem[] = [];
    let live = false;
    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = entries[idx]!;
      if (entry.type === 'thinking') {
        if (!showReasoning) continue;
        const clean = entry.text.trim();
        if (clean) thoughts.push(clean);
        if (isTurnActive && entry.unclosed && idx === entries.length - 1) live = true;
      } else if (showToolActivity) tools.push(entry.item);
    }
    return { thoughts, tools, live };
  }, [entries, showReasoning, showToolActivity, isTurnActive]);

  const isStandalone = unwrapSingle && tools.length === 1 && thoughts.length === 0;
  const renderTool = useCallback(
    (item: ToolActivityItem) => (
      <AgentHubToolCard key={item.id} item={item} isEn={isEn} compact={!isStandalone} onQuote={onQuote} />
    ),
    [isEn, isStandalone, onQuote],
  );

  return (
    <ToolActivityGroup tools={tools} thoughts={thoughts} isThinkingLive={live} isEn={isEn}
      anchorId={anchorId}
      defaultExpanded={defaultExpanded}
      unwrapSingle={unwrapSingle}
      describe={describeToolItem}
      renderTool={renderTool}
    />
  );
});
