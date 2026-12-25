/**
 * Regression tests for `pcSessionNotes()` compaction state retention on `local: true`
 * responses (unresolved `commandId` retention + `has_more: true` preservation and priority).
 * Author: Tanner
 */
import type { SessionTreeEntry } from '@osmat/protocol';
import { describe, expect, it } from 'vitest';
import { prepareCheckpoint } from '../src/agent-context.js';

function mkPcEntry(id: string, parentId: string | null, data: Record<string, unknown>): SessionTreeEntry {
  return {
    id,
    parentId,
    kind: 'tool_result',
    toolName: 'pc_control',
    content: JSON.stringify({ ok: true, data }),
    timestamp: '2026-12-25T00:00:00.000Z',
    harnessMode: 'pi-sovereign',
  };
}

function runCheckpoint(entries: SessionTreeEntry[], leaf: string): string {
  return prepareCheckpoint({
    request: { trigger: 'manual', summary: 'compact', goal: 'delegate', keepRecentTurns: 1 },
    entries,
    leaf,
    messages: [],
    system: [],
    protocol: 'openai-chat-completions',
    currentPromptId: leaf,
    currentPrompt: 'continue',
    readFiles: new Set(),
    modifiedFiles: [],
    todos: [],
    constraints: [],
  }).summary;
}

describe('@osmat/harness — pcSessionNotes local compaction state retention', () => {
  it('retains unresolved commandId on local: true responses and carries it across subsequent local reads until terminal status', () => {
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, kind: 'user', content: 'delegate', timestamp: '2026-12-25T00:00:00.000Z', harnessMode: 'pi-sovereign' },
      mkPcEntry('t1', 'u1', { runnerId: 'pc-1', hubSessionId: 'hub-indet', commandId: 'cmd-indet', cursor: 5, status: 'indeterminate', local: true }),
      mkPcEntry('t2', 't1', { runnerId: 'pc-1', hubSessionId: 'hub-indet', cursor: 8, state: 'running', local: true }),
      mkPcEntry('t3', 't2', { runnerId: 'pc-1', hubSessionId: 'hub-queued', commandId: 'cmd-queued', cursor: 3, status: 'queued', local: true }),
      mkPcEntry('t4', 't3', { runnerId: 'pc-1', hubSessionId: 'hub-done', commandId: 'cmd-done', cursor: 9, status: 'accepted', local: true }),
      { id: 'u2', parentId: 't4', kind: 'user', content: 'continue', timestamp: '2026-12-25T00:00:01.000Z', harnessMode: 'pi-sovereign' },
    ];

    const summary = runCheckpoint(entries, 'u2');
    expect(summary).toContain('"runnerId":"pc-1","hubSessionId":"hub-indet","commandId":"cmd-indet","after":8,"status":"indeterminate","state":"running"');
    expect(summary).toContain('"runnerId":"pc-1","hubSessionId":"hub-queued","commandId":"cmd-queued","after":3,"status":"queued"');
    expect(summary).toContain('"runnerId":"pc-1","hubSessionId":"hub-done","after":9,"status":"accepted"');
    expect(summary).not.toContain('"commandId":"cmd-done"');

    // Once terminal accepted status arrives for hub-indet, commandId is cleared
    const resolvedEntries: SessionTreeEntry[] = [
      ...entries,
      mkPcEntry('t5', 'u2', { runnerId: 'pc-1', hubSessionId: 'hub-indet', commandId: 'cmd-indet', cursor: 10, status: 'accepted', local: true }),
      { id: 'u3', parentId: 't5', kind: 'user', content: 'finish', timestamp: '2026-12-25T00:00:02.000Z', harnessMode: 'pi-sovereign' },
    ];
    const resolvedSummary = runCheckpoint(resolvedEntries, 'u3');
    expect(resolvedSummary).toContain('"runnerId":"pc-1","hubSessionId":"hub-indet","after":10,"status":"accepted","state":"running"');
    expect(resolvedSummary).not.toContain('"commandId":"cmd-indet"');
  });

  it('preserves has_more: true in compacted notes, clears it on has_more: false, and prioritizes paginated sessions', () => {
    const entries: SessionTreeEntry[] = [
      { id: 'u0', parentId: null, kind: 'user', content: 'paginate', timestamp: '2026-12-25T00:00:00.000Z', harnessMode: 'pi-sovereign' },
    ];
    let prevId = 'u0';
    // Session 1 is older and idle, but has_more: true -> must be prioritized over newer idle sessions
    entries.push(mkPcEntry('m1', prevId, { runnerId: 'pc-1', hubSessionId: 'hub-paginated', cursor: 10, state: 'idle', has_more: true, local: true }));
    prevId = 'm1';
    // Session 2 had has_more: true then cleared by has_more: false
    entries.push(mkPcEntry('m2a', prevId, { runnerId: 'pc-1', hubSessionId: 'hub-drained', cursor: 11, state: 'idle', has_more: true, local: true }));
    entries.push(mkPcEntry('m2b', 'm2a', { runnerId: 'pc-1', hubSessionId: 'hub-drained', cursor: 12, state: 'idle', has_more: false, local: true }));
    prevId = 'm2b';
    // Add 8 newer idle sessions so total = 10 (> cap 8)
    for (let i = 3; i <= 10; i += 1) {
      const id = `m${i}`;
      entries.push(mkPcEntry(id, prevId, { runnerId: 'pc-1', hubSessionId: `hub-idle-${i}`, cursor: 20 + i, state: 'idle' }));
      prevId = id;
    }

    const summary = runCheckpoint(entries, prevId);
    const noteLines = summary.split('\n').filter((line) => line.startsWith('pc_control read_session: '));
    expect(noteLines).toHaveLength(8);

    const parsed = noteLines.map((line) => JSON.parse(line.slice('pc_control read_session: '.length)) as Record<string, unknown>);
    const paginated = parsed.find((n) => n.hubSessionId === 'hub-paginated');
    expect(paginated).toMatchObject({ runnerId: 'pc-1', hubSessionId: 'hub-paginated', after: 10, state: 'idle', has_more: true });
    expect(parsed.some((n) => n.hubSessionId === 'hub-drained')).toBe(false);
    expect(parsed.filter((n) => n.hubSessionId !== 'hub-paginated').every((n) => !('has_more' in n))).toBe(true);
  });
});
