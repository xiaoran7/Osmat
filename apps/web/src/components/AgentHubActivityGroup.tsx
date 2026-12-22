import { memo, useMemo } from 'react';
import type { ConversationActivityEntry } from '../lib/agenthubRemoteFold';
import { AgentHubToolCard, formatCleanToolHeader } from './AgentHubToolCard';
import { ToolActivityGroup } from './ToolActivitySummary';

export const AgentHubActivityGroup = memo(function AgentHubActivityGroup({
  entries,
  isEn = false,
  showReasoning = true,
  showToolActivity = true,
  defaultExpanded = false,
}: {
  entries: ReadonlyArray<ConversationActivityEntry>;
  isEn?: boolean;
  showReasoning?: boolean;
  showToolActivity?: boolean;
  defaultExpanded?: boolean;
}) {
  const { thoughts, tools, live } = useMemo(() => {
    const thoughts: string[] = [];
    const tools: Array<Extract<ConversationActivityEntry, { type: 'tool' }>['item']> = [];
    let live = false;
    for (const entry of entries) {
      if (entry.type === 'thinking') {
        if (!showReasoning) continue;
        const clean = entry.text.trim();
        if (clean) thoughts.push(clean);
        if (entry.unclosed) live = true;
      } else if (showToolActivity) tools.push(entry.item);
    }
    return { thoughts, tools, live };
  }, [entries, showReasoning, showToolActivity]);

  return (
    <ToolActivityGroup tools={tools} thoughts={thoughts} isThinkingLive={live} isEn={isEn}
      defaultExpanded={defaultExpanded}
      describe={item => {
        const { label, detail } = formatCleanToolHeader(item);
        return { name: label, detail };
      }}
      renderTool={item => <AgentHubToolCard key={item.id} item={item} isEn={isEn} compact />}
    />
  );
});
