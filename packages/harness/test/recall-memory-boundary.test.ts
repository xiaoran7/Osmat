import { describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { recallSession } from '../src/agent-context.js';

function makeEntry(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
  toolName?: string,
): SessionTreeEntry {
  return {
    id,
    parentId,
    timestamp: '2026-12-23T00:00:00.000Z',
    harnessMode: 'pi-sovereign',
    kind,
    content,
    ...(toolName ? { toolName } : {}),
  };
}

describe('recallSession private memory boundary', () => {
  it('excludes memory_manage tool_result entries and variants while keeping normal recall matches', () => {
    const canary = 'OSMAT_PRIVATE_MEMORY_CANARY_9821';
    const entries: SessionTreeEntry[] = [
      makeEntry('e1', null, 'user', `Investigate ${canary} task context`),
      makeEntry('e2', 'e1', 'assistant', `Checking ${canary} across workspace files`),
      makeEntry('e3', 'e2', 'tool_result', `{"ok":true,"path":"notes.txt","content":"match ${canary}"}`, 'read_file'),
      makeEntry('e4', 'e3', 'tool_result', `{"ok":true,"target":"MEMORY.md","content":"secret ${canary}"}`, 'memory_manage'),
      makeEntry('e5', 'e4', 'tool_result', `{"ok":true,"target":"USER.md","content":"secret ${canary}"}`, 'extra__memory_manage'),
      makeEntry('e6', 'e5', 'tool_result', `{"ok":true,"target":"MEMORY.md","content":"secret ${canary}"}`, 'memory_manage__read'),
      makeEntry('e7', 'e6', 'tool_result', `{"ok":true,"target":"USER.md","content":"secret ${canary}"}`, ' EXTRA__MEMORY_MANAGE__WRITE '),
      makeEntry('e8', 'e7', 'tool_result', `[{"id":"e1","text":"${canary}"}]`, 'context_checkpoint'),
    ];

    const matches = recallSession(entries, 'e8', canary);

    expect(matches.map((m) => m.id)).toEqual(['e3', 'e2', 'e1']);
    expect(matches.map((m) => m.role)).toEqual(['tool_result', 'assistant', 'user']);
    expect(matches.find((m) => m.tool?.toLowerCase().includes('memory_manage'))).toBeUndefined();
    expect(matches.find((m) => m.tool === 'context_checkpoint')).toBeUndefined();
  });

  it('returns zero matches when canary exists only in memory_manage tool results', () => {
    const privateOnlyCanary = 'OSMAT_MEMORY_ONLY_SECRET_4419';
    const entries: SessionTreeEntry[] = [
      makeEntry('e1', null, 'user', 'Read my private preferences'),
      makeEntry('e2', 'e1', 'tool_result', `{"ok":true,"target":"MEMORY.md","content":"${privateOnlyCanary}"}`, 'memory_manage'),
      makeEntry('e3', 'e2', 'tool_result', `{"ok":true,"target":"USER.md","content":"${privateOnlyCanary}"}`, 'extra__memory_manage'),
      makeEntry('e4', 'e3', 'tool_result', `{"ok":true,"target":"MEMORY.md","content":"${privateOnlyCanary}"}`, 'memory_manage__search'),
    ];

    expect(recallSession(entries, 'e4', privateOnlyCanary)).toEqual([]);
  });
});
