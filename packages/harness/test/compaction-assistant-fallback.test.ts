import { describe, expect, it } from 'vitest';
import type { CompactionPayload, SessionTreeEntry, WireToolCall } from '@osmat/protocol';
import { canCommitStagedCompaction, prepareCheckpoint } from '../src/agent-context.js';
import {
  findAssistantCutEntryId,
  findFirstKeptEntryId,
  messagesFromProjection,
} from '../src/agent-loop-helpers.js';

function mk(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
  extra?: Partial<SessionTreeEntry>,
): SessionTreeEntry {
  return { id, parentId, timestamp: '2026-12-23T00:00:00Z', kind, harnessMode: 'pi-sovereign', content, ...extra };
}

function call(id: string, name: string, input: Record<string, unknown> = {}, extra?: Partial<WireToolCall>): WireToolCall {
  return { id, name, inputJson: JSON.stringify(input), input, ...extra };
}

function stage(
  entries: SessionTreeEntry[],
  trigger: CompactionPayload['trigger'],
  keepRecentTurns: number,
  currentPromptId: string,
  foldOnly = false,
) {
  return prepareCheckpoint({
    request: { trigger, summary: trigger === 'manual' ? '' : 'Context limit', goal: 'fix', keepRecentTurns, foldOnly },
    entries,
    leaf: entries.at(-1)!.id,
    messages: messagesFromProjection(entries),
    system: ['sys'],
    protocol: 'anthropic-messages',
    currentPromptId,
    currentPrompt: 'fix',
    readFiles: new Set(),
    modifiedFiles: [],
    todos: [],
    constraints: [],
  });
}

describe('@osmat/harness — assistant-batch compaction fallback', () => {
  it('falls back to latest 2 complete assistant batches on 2-turn threshold compaction', () => {
    const entries: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'hi'),
      mk('a1', 'u1', 'assistant', 'ok'),
      mk('u2', 'a1', 'user', 'investigate flaky suite'),
      mk('a2_1', 'u2', 'assistant', 'step 1', { toolCalls: [call('k1', 'run_test')] }),
      mk('tr1', 'a2_1', 'tool_result', 'FAIL '.repeat(3000), {
        toolCallId: 'k1', toolName: 'run_test', isError: true, toolStatus: 'failed',
      }),
      mk('a2_2', 'tr1', 'assistant', 'step 2', {
        toolCalls: [call('k2', 'read_file', { path: 'a.ts' }, { thoughtSignature: 'gem-2' })],
        thinkingBlocks: [{ type: 'thinking', thinking: 't2', signature: 'anth-2' }],
      }),
      mk('tr2', 'a2_2', 'tool_result', 'ok2', { toolCallId: 'k2', toolName: 'read_file' }),
      mk('a2_3', 'tr2', 'assistant', 'step 3', { toolCalls: [call('k3', 'read_file', { path: 'b.ts' })] }),
      mk('tr3', 'a2_3', 'tool_result', 'ok3', { toolCallId: 'k3', toolName: 'read_file' }),
    ];

    expect(findFirstKeptEntryId(entries, 2)).toBe('u1');
    expect(findAssistantCutEntryId(entries, 2)).toBe('a2_2');

    const staged = stage(entries, 'threshold', 2, 'u2');
    expect(staged.compaction.firstKeptEntryId).toBe('a2_2');
    expect(canCommitStagedCompaction(staged)).toBe(true);
    expect(staged.projected).toMatchObject([
      { role: 'user', content: expect.stringContaining('[Context Checkpoint Summary]') },
      { role: 'assistant', toolCalls: [{ id: 'k2', thoughtSignature: 'gem-2' }], thinkingBlocks: [{ signature: 'anth-2' }] },
      { role: 'tool_result', toolCallId: 'k2' },
      { role: 'assistant', toolCalls: [{ id: 'k3' }] },
      { role: 'tool_result', toolCallId: 'k3' },
    ]);

    const foldOnlyStaged = stage(entries, 'threshold', 2, 'u2', true);
    expect(foldOnlyStaged.compaction.firstKeptEntryId).toBe('u1');
    expect(canCommitStagedCompaction(foldOnlyStaged)).toBe(false);
  });

  it('recovers post-assistant-cut single-turn overflow with short non-foldable outputs while keeping manual/model-self-checkpoint unchanged', () => {
    const entries: SessionTreeEntry[] = [
      mk('cp0', null, 'compaction', 'Goal: refactor', {
        compaction: {
          trigger: 'overflow-recovery', goal: 'refactor', constraints: [], done: [],
          inProgress: [], keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
          tokensBefore: 4000, tokensAfter: 800, firstKeptEntryId: 'a_prev',
        },
      }),
      mk('a_prev', 'cp0', 'assistant', 'ok'),
      mk('u_curr', 'a_prev', 'user', 'fix short warnings'),
      mk('a_c1', 'u_curr', 'assistant', 'w1 ' + 'note '.repeat(60), { toolCalls: [call('p1', 'read_file')] }),
      mk('tr_c1', 'a_c1', 'tool_result', 'w'.repeat(200), { toolCallId: 'p1', toolName: 'read_file' }),
      mk('a_c2', 'tr_c1', 'assistant', 'w2 ' + 'note '.repeat(60), { toolCalls: [call('p2', 'read_file')] }),
      mk('tr_c2', 'a_c2', 'tool_result', 'w'.repeat(200), { toolCallId: 'p2', toolName: 'read_file' }),
      mk('a_c3', 'tr_c2', 'assistant', 'w3', { toolCalls: [call('p3', 'read_file')] }),
      mk('tr_c3', 'a_c3', 'tool_result', 'ok3', { toolCallId: 'p3', toolName: 'read_file' }),
    ];

    const ovf = stage(entries, 'overflow-recovery', 1, 'u_curr');
    expect(ovf.compaction.firstKeptEntryId).toBe('a_c3');
    expect(canCommitStagedCompaction(ovf)).toBe(true);

    const manual = stage(entries, 'manual', 1, 'u_curr');
    expect(manual.compaction.firstKeptEntryId).toBe('u_curr');
    expect(canCommitStagedCompaction(manual)).toBe(false);

    const selfCp = stage(entries, 'model-self-checkpoint', 1, 'u_curr');
    expect(selfCp.compaction.firstKeptEntryId).toBe('u_curr');
    expect(canCommitStagedCompaction(selfCp)).toBe(false);
  });

  it('keeps user-boundary cut on normal multi-turn sessions and rejects commit when no older assistant exists', () => {
    const multiTurn: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Initial huge spec ' + 'detail '.repeat(350)),
      mk('a1', 'u1', 'assistant', 'Analysis ' + 'finding '.repeat(350)),
      mk('u2', 'a1', 'user', 'Turn 2'),
      mk('a2', 'u2', 'assistant', 'Answer 2'),
      mk('u3', 'a2', 'user', 'Turn 3'),
      mk('a3', 'u3', 'assistant', 'Answer 3'),
    ];
    const normal = stage(multiTurn, 'threshold', 2, 'u3');
    expect(normal.compaction.firstKeptEntryId).toBe('u2');
    expect(canCommitStagedCompaction(normal)).toBe(true);

    const singleAssistant: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Short prompt'),
      mk('a1', 'u1', 'assistant', 'Short reply'),
    ];
    expect(findAssistantCutEntryId(singleAssistant, 1)).toBeNull();
    const cannotShrink = stage(singleAssistant, 'overflow-recovery', 1, 'u1');
    expect(canCommitStagedCompaction(cannotShrink)).toBe(false);
  });

  it('prices image-bearing tool results via estimateEntryTokens when computing findAssistantCutEntryId token budgets', () => {
    const shot = { mediaType: 'image/png' as const, dataBase64: 'AAAA', name: 'shot.png' };
    const entries: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'inspect screen'),
      mk('a1', 'u1', 'assistant', 'step 1', { toolCalls: [call('k1', 'desktop_screenshot')] }),
      mk('t1', 'a1', 'tool_result', 'ok1', { toolCallId: 'k1', toolName: 'desktop_screenshot' }),
      mk('a2', 't1', 'assistant', 'step 2', { toolCalls: [call('k2', 'desktop_screenshot')] }),
      mk('t2', 'a2', 'tool_result', 'ok2', { toolCallId: 'k2', toolName: 'desktop_screenshot', images: [shot] }),
    ];
    expect(findAssistantCutEntryId(entries, 1)).toBe('a2');
    expect(findAssistantCutEntryId(entries, 2)).toBeNull();
    // 1024-token image on t2 satisfies a 900-token keepRecentTokens budget at a2.
    expect(findAssistantCutEntryId(entries, 4, 900)).toBe('a2');
  });
});
