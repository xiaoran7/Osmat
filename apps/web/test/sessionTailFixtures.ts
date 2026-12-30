import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';

export function makeLinearEntries(count: number, prefix = 'e'): SessionTreeEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-${idx + 1}`,
    parentId: idx === 0 ? null : `${prefix}-${idx}`,
    timestamp: new Date(Date.UTC(2026, 11, 27, 0, 0, idx)).toISOString(),
    kind: idx % 2 === 0 ? 'user' : 'assistant',
    harnessMode: 'pi-sovereign',
    content: `${prefix} turn ${idx + 1}: ${'payload-segment '.repeat(8)}`,
  }));
}

export function makeSession(sessionId: string, entries: SessionTreeEntry[], activeLeafId?: string | null): PersistentChatSession {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T01:00:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'repo',
    modelId: 'gpt-5',
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: 'pi-sovereign',
    executionPlane: 'host',
    activeLeafId: activeLeafId === undefined ? (entries.at(-1)?.id ?? null) : activeLeafId,
    entries,
    todos: [],
  };
}
