import type { ResolvedHarnessMode, SessionTreeEntry } from '@osmat/protocol';
import { formatRedactedToolOutput, isPrivateToolOutput } from '@osmat/harness';
import type { AcpHistoryItem } from './acp-server.js';

export const OSMAT_SESSION_PREFIX = 'osmat_';

export function normalizeAcpSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.startsWith(OSMAT_SESSION_PREFIX) ? trimmed : `${OSMAT_SESSION_PREFIX}${trimmed}`;
}

export function resolveAcpSession<T>(
  sessions: Map<string, T>,
  rawSessionId: string,
): { sessionId: string; session: T } | undefined {
  const trimmed = rawSessionId.trim();
  if (!trimmed) return undefined;
  const direct = sessions.get(trimmed);
  if (direct !== undefined) return { sessionId: trimmed, session: direct };
  if (!trimmed.startsWith(OSMAT_SESSION_PREFIX)) {
    const canonical = `${OSMAT_SESSION_PREFIX}${trimmed}`;
    const prefixed = sessions.get(canonical);
    if (prefixed !== undefined) return { sessionId: canonical, session: prefixed };
  }
  return undefined;
}

export function redactAcpHistoryItem(item: AcpHistoryItem): AcpHistoryItem {
  if (item.kind !== 'tool_call_update' || !isPrivateToolOutput(item.toolName)) {
    return item;
  }
  const redacted = formatRedactedToolOutput(item.toolName, item.content, {
    isError: item.status === 'failed',
    status: item.status,
  });
  return redacted === item.content ? item : { ...item, content: redacted };
}

export function redactAcpHistoryItems(items: AcpHistoryItem[]): AcpHistoryItem[] {
  return items.map(redactAcpHistoryItem);
}

export function appendLoopEntriesToAcpHistory(params: {
  history: AcpHistoryItem[];
  entries: SessionTreeEntry[];
  resolvedMode: ResolvedHarnessMode;
  fallbackModelId: string;
}): void {
  const { history, entries, resolvedMode, fallbackModelId } = params;
  for (const entry of entries) {
    if (entry.kind === 'assistant') {
      if (entry.thinking) {
        history.push({
          id: `${entry.id}_th`,
          role: 'assistant',
          kind: 'agent_thought_chunk',
          content: entry.thinking,
          timestamp: entry.timestamp,
          harnessMode: resolvedMode,
          modelId: entry.modelId || fallbackModelId,
        });
      }
      if (entry.content) {
        history.push({
          id: entry.id,
          role: 'assistant',
          kind: 'agent_message_chunk',
          content: entry.content,
          timestamp: entry.timestamp,
          harnessMode: resolvedMode,
          modelId: entry.modelId || fallbackModelId,
        });
      }
    } else if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
      const content =
        entry.kind === 'tool_result'
          ? formatRedactedToolOutput(entry.toolName, entry.content ?? '', {
              isError: entry.isError,
              status: entry.toolStatus,
            })
          : (entry.content ?? '');
      history.push({
        id: entry.id,
        role: 'tool',
        kind: entry.kind === 'tool_call' ? 'tool_call' : 'tool_call_update',
        content,
        timestamp: entry.timestamp,
        toolName: entry.toolName,
        toolCallId: entry.toolCallId,
        status: entry.toolStatus,
        harnessMode: resolvedMode,
        modelId: entry.modelId || fallbackModelId,
      });
    }
  }
}
