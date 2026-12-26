import { memo, useCallback, useMemo } from 'react';
import type { ConversationActivityEntry } from '../lib/agenthubRemoteFold';
import { activityEntryMatchesFindQuery } from '../lib/remoteChatFind';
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
  isTurnActive = false,
  findQuery,
  onQuote,
}: {
  entries: ReadonlyArray<ConversationActivityEntry>;
  isEn?: boolean;
  showReasoning?: boolean;
  showToolActivity?: boolean;
  defaultExpanded?: boolean;
  isTurnActive?: boolean;
  findQuery?: string;
  onQuote?: (label: string, text: string) => void;
}) {
  const { thoughts, tools, live, hasFindMatch } = useMemo(() => {
    const thoughts: string[] = [];
    const tools: ToolActivityItem[] = [];
    let live = false;
    let hasFindMatch = false;
    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = entries[idx]!;
      if (findQuery && !hasFindMatch && activityEntryMatchesFindQuery(entry, findQuery, { showReasoning, showToolActivity })) {
        hasFindMatch = true;
      }
      if (entry.type === 'thinking') {
        if (!showReasoning) continue;
        const clean = entry.text.trim();
        if (clean) thoughts.push(clean);
        if (isTurnActive && entry.unclosed && idx === entries.length - 1) live = true;
      } else if (showToolActivity) tools.push(entry.item);
    }
    return { thoughts, tools, live, hasFindMatch };
  }, [entries, findQuery, showReasoning, showToolActivity, isTurnActive]);

  const renderTool = useCallback(
    (item: ToolActivityItem) => (
      <AgentHubToolCard key={item.id} item={item} isEn={isEn} compact findQuery={findQuery} onQuote={onQuote} />
    ),
    [findQuery, isEn, onQuote],
  );

  return (
    <ToolActivityGroup tools={tools} thoughts={thoughts} isThinkingLive={live} isEn={isEn}
      defaultExpanded={defaultExpanded}
      findQuery={findQuery}
      hasFindMatch={hasFindMatch}
      describe={describeToolItem}
      renderTool={renderTool}
    />
  );
});
