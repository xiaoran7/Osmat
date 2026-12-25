import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SessionPromptCache,
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';
import { canCommitStagedCompaction, prepareCheckpoint } from '../src/agent-context.js';
import { seedPriorMessages } from '../src/agent-loop-helpers.js';

/**
 * Regression tests for `context_checkpoint({ action: "fold_outputs" })`
 * KV-cache prefix stability, warm SessionPromptCache, frozen memory retention,
 * and cold-reload parity.
 * Author: Tanner
 */

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier autonomy'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Tanner Fold Prefix Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: 'Maintain strict LF line endings.',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
    ...overrides,
  };
}

function createMemoryWorkspace(seed: Record<string, string> = {}): WorkspaceOperations {
  const files = new Map<string, string>(Object.entries(seed));
  let tokSeq = 0;
  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-24T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile({ path, offsetLine = 1, limitLines = 200 }) {
      const content = files.get(path);
      if (content === undefined) {
        return {
          ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0,
          truncated: false, lineEnding: 'LF', readToken: '', error: `ENOENT: "${path}"`,
        };
      }
      const allLines = content.split('\n');
      const startIdx = Math.max(0, offsetLine - 1);
      const slice = allLines.slice(startIdx, startIdx + limitLines);
      const joined = slice.join('\n');
      const truncated = startIdx + slice.length < allLines.length;
      tokSeq += 1;
      return {
        ok: true, path, content: joined, totalLines: allLines.length, returnedLines: slice.length,
        startLine: startIdx + 1, endLine: startIdx + slice.length, truncated,
        lineEnding: 'LF', readToken: `rtok-${tokSeq}`,
      };
    },
    async writeFile({ path, content }) {
      const existed = files.has(path);
      files.set(path, content);
      tokSeq += 1;
      return {
        ok: true, path, bytesWritten: content.length, created: !existed, lineEnding: 'LF',
        diffStat: { additions: content.split('\n').length, deletions: 0, patch: '' }, nextReadToken: `rtok-${tokSeq}`,
      };
    },
    async editFile({ path, oldText, newText }) {
      const prev = files.get(path);
      if (prev === undefined || !oldText || !prev.includes(oldText)) {
        return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'Anchor not found' };
      }
      files.set(path, prev.replace(oldText, newText ?? ''));
      tokSeq += 1;
      return { ok: true, path, lineEndingPreserved: 'LF', diffStat: { additions: 1, deletions: 1, patch: '' }, nextReadToken: `rtok-${tokSeq}` };
    },
    async execShell({ command }) {
      return {
        ok: true, command, exitCode: 0, stdout: 'ok', stderr: '',
        truncated: false, durationMs: 5, timedOut: false, treeKilled: false, windowsHideApplied: true,
      };
    },
  };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, inputJson: JSON.stringify(input), input };
}

function createScriptedStream(
  steps: Array<(req: WireTurnRequest) => Partial<WireTurnResult>>,
): { streamTurn: WireStreamFn; requests: WireTurnRequest[] } {
  const requests: WireTurnRequest[] = [];
  let cursor = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push({ ...req, messages: structuredClone(req.messages), systemBlocks: [...req.systemBlocks] });
    const handler = steps[cursor++];
    if (!handler) throw new Error(`Unexpected wire turn #${cursor}`);
    const out = handler(req);
    return {
      ok: true,
      protocolUsed: req.model.preferredWireApi,
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      text: out.text ?? '',
      thinking: out.thinking ?? '',
      toolCalls: out.toolCalls ?? [],
      stopReason: out.toolCalls?.length ? 'tool_use' : 'end_turn',
      ttftMs: 12,
      usage: out.usage ?? { inputTokens: 120, outputTokens: 40, cacheReadTokens: 80, cacheWriteTokens: 0 },
    };
  };
  return { streamTurn, requests };
}

describe('@osmat/harness — fold_outputs prefix stability and warm prompt cache', () => {
  it('preserves msg[0], avoids consecutive leading user turns, keeps prompt cache warm and memory frozen, and matches cold reload', async () => {
    const diy = makeDiy();
    const prompt = 'Analyze verbose build log and summarize findings';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const workspace = createMemoryWorkspace({ 'logs/build.log': 'WARN line payload '.repeat(120) });
    const promptCache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({ memoryEntries: ['Initial stable memory'] });
    const events: RunStreamSseEvent[] = [];

    const { streamTurn, requests } = createScriptedStream([
      (req) => {
        expect(req.messages[0]).toEqual({ role: 'user', content: prompt });
        expect(req.systemBlocks[2]).toContain('Initial stable memory');
        return {
          toolCalls: [
            makeCall('m1', 'memory_manage', { action: 'add', target: 'MEMORY.md', content: 'Mid-epoch memory update' }),
            makeCall('r1', 'read_file', { path: 'logs/build.log' }),
          ],
        };
      },
      (req) => {
        expect(req.messages[0]).toEqual({ role: 'user', content: prompt });
        expect(req.systemBlocks[2]).not.toContain('Mid-epoch memory update');
        return {
          toolCalls: [
            makeCall('cp1', 'context_checkpoint', {
              action: 'fold_outputs',
              summary: 'Folded build.log read output',
              keepRecentTurns: 1,
            }),
          ],
        };
      },
      (req) => {
        // msg[0] must remain the original prompt with no hoisted [Context Checkpoint Summary]
        expect(req.messages[0]).toEqual({ role: 'user', content: prompt });
        expect(req.messages[1]?.role).toBe('assistant');
        expect(req.messages.some((m) => m.role === 'user' && m.content.startsWith('[Context Checkpoint Summary]'))).toBe(false);

        // Eligible tool_result is folded in place
        const folded = req.messages.find((m) => m.role === 'tool_result' && m.toolCallId === 'r1');
        expect(folded?.content).toContain('[Folded by context_checkpoint: Folded build.log read output]');

        // Declarative memory remains frozen across fold_outputs
        expect(req.systemBlocks[2]).toContain('Initial stable memory');
        expect(req.systemBlocks[2]).not.toContain('Mid-epoch memory update');
        return { text: 'Folded log cleanly with prefix intact.' };
      },
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 'sess-fold-prefix-01',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace,
      promptCache,
      memoryStore,
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(1);

    // Zero extra prompt_compiled events after initial compile
    const compiledEvents = events.filter((e) => e.type === 'prompt_compiled');
    expect(compiledEvents).toHaveLength(1);
    expect(compiledEvents[0]?.fromCache).toBe(false);

    // Audit metadata is still persisted with foldOnly: true
    const cpEntry = res.entries.find((e) => e.kind === 'compaction');
    expect(cpEntry?.compaction?.foldOnly).toBe(true);
    const compactEv = events.find((e) => e.type === 'compaction_done');
    expect(compactEv?.compaction?.foldOnly).toBe(true);
    expect(compactEv?.edits?.some((edit) => edit.action === 'fold')).toBe(true);

    // Cold reload via seedPriorMessages matches live post-fold messages plus final assistant turn
    const reloaded = seedPriorMessages(res.entries, res.entries.at(-1)!.id);
    const livePostFold = requests[2]!.messages;
    expect(reloaded.slice(0, livePostFold.length)).toEqual(livePostFold);
    expect(reloaded.at(-1)).toMatchObject({ role: 'assistant', content: 'Folded log cleanly with prefix intact.' });
    expect(reloaded[0]).toEqual({ role: 'user', content: prompt });
    expect(reloaded[1]?.role).toBe('assistant');

    // Next user turn on the same session still hits the warm SessionPromptCache
    const nextEvents: RunStreamSseEvent[] = [];
    const nextRes = await runAdaptiveAgentLoop({
      prompt: 'Follow-up question after fold',
      sessionId: 'sess-fold-prefix-01',
      model: FRONTIER_MODEL,
      decision,
      diy,
      priorEntries: res.entries,
      activeLeafId: res.entries.at(-1)!.id,
      streamTurn: createScriptedStream([
        (req) => {
          expect(req.messages[0]).toEqual({ role: 'user', content: prompt });
          expect(req.systemBlocks[2]).not.toContain('Mid-epoch memory update');
          return { text: 'Warm cache hit.' };
        },
      ]).streamTurn,
      workspace,
      promptCache,
      memoryStore,
      onLoopEvent: (ev) => nextEvents.push(ev),
    });
    expect(nextRes.ok).toBe(true);
    const nextCompiled = nextEvents.filter((e) => e.type === 'prompt_compiled');
    expect(nextCompiled).toHaveLength(1);
    expect(nextCompiled[0]?.fromCache).toBe(true);
  });

  it('retains prior handoff_phase summary across subsequent fold_outputs and preserves cold-reload parity', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Multi-phase audit', 'desktop'), diy, 'pi-sovereign');
    const workspace = createMemoryWorkspace({
      'phase1.log': 'PHASE1_DATA '.repeat(220),
      'phase2.log': 'PHASE2_DATA '.repeat(220),
      'phase3.log': 'PHASE3_DATA '.repeat(220),
    });
    const promptCache = new SessionPromptCache();
    const memoryStore = new DeclarativeMemoryStore({ memoryEntries: ['Phase 0 fact'] });
    const events: RunStreamSseEvent[] = [];

    let handoffSummaryMsg = '';

    const { streamTurn, requests } = createScriptedStream([
      // Turn 1: read phase1.log and record phase1 memory
      () => ({
        toolCalls: [
          makeCall('m1', 'memory_manage', { action: 'add', target: 'MEMORY.md', content: 'Phase 1 verified' }),
          makeCall('r1', 'read_file', { path: 'phase1.log' }),
        ],
      }),
      // Turn 2: full handoff_phase -> creates epoch summary at msg[0] and refreshes frozenMemory
      () => ({
        toolCalls: [
          makeCall('cp_handoff', 'context_checkpoint', {
            action: 'handoff_phase',
            keepRecentTurns: 1,
            summary: 'Phase 1 complete, entering Phase 2',
          }),
        ],
      }),
      // Turn 3: verify handoff summary at msg[0] & refreshed memory; read phase2.log and add phase2 memory
      (req) => {
        expect(req.messages[0]?.role).toBe('user');
        expect(req.messages[0]?.content).toContain('[Context Checkpoint Summary]');
        expect(req.messages[0]?.content).toContain('Phase 1 complete, entering Phase 2');
        expect(req.messages[1]?.role).not.toBe('user');
        handoffSummaryMsg = req.messages[0]!.content;
        expect(req.systemBlocks[2]).toContain('Phase 1 verified');
        return {
          toolCalls: [
            makeCall('m2', 'memory_manage', { action: 'add', target: 'MEMORY.md', content: 'Phase 2 mid-epoch note' }),
            makeCall('r2', 'read_file', { path: 'phase2.log' }),
          ],
        };
      },
      // Turn 4: fold_outputs #1 -> must retain handoffSummaryMsg verbatim at msg[0] and keep memory frozen
      () => ({
        toolCalls: [
          makeCall('cp_fold_1', 'context_checkpoint', {
            action: 'fold_outputs',
            keepRecentTurns: 1,
            summary: 'Folded phase2.log output',
          }),
        ],
      }),
      // Turn 5: verify msg[0] unchanged, read phase3.log
      (req) => {
        expect(req.messages[0]).toEqual({ role: 'user', content: handoffSummaryMsg });
        expect(req.messages[1]?.role).not.toBe('user');
        expect(req.systemBlocks[2]).not.toContain('Phase 2 mid-epoch note');
        const folded2 = req.messages.find((m) => m.role === 'tool_result' && m.toolCallId === 'r2');
        expect(folded2?.content).toContain('[Folded by context_checkpoint: Folded phase2.log output]');
        return {
          toolCalls: [makeCall('r3', 'read_file', { path: 'phase3.log' })],
        };
      },
      // Turn 6: fold_outputs #2 -> consecutive fold must STILL retain original handoffSummaryMsg at msg[0]
      () => ({
        toolCalls: [
          makeCall('cp_fold_2', 'context_checkpoint', {
            action: 'fold_outputs',
            keepRecentTurns: 1,
            summary: 'Folded phase3.log output',
          }),
        ],
      }),
      // Turn 7: final check
      (req) => {
        expect(req.messages[0]).toEqual({ role: 'user', content: handoffSummaryMsg });
        expect(req.messages[1]?.role).not.toBe('user');
        expect(req.systemBlocks[2]).not.toContain('Phase 2 mid-epoch note');
        const folded3 = req.messages.find((m) => m.role === 'tool_result' && m.toolCallId === 'r3');
        expect(folded3?.content).toContain('[Folded by context_checkpoint: Folded phase3.log output]');
        return { text: 'All phases complete.' };
      },
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Execute multi-phase audit',
      sessionId: 'sess-handoff-then-fold',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace,
      promptCache,
      memoryStore,
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(3);

    // Exactly 2 prompt_compiled events: initial + handoff_phase (zero from fold_outputs #1 and #2)
    const compiledEvents = events.filter((e) => e.type === 'prompt_compiled');
    expect(compiledEvents).toHaveLength(2);

    // Cold reload must reconstruct the exact same prefix and folded tool_results as Turn 7
    const reloaded = seedPriorMessages(res.entries, res.entries.at(-1)!.id);
    const liveTurn7 = requests[6]!.messages;
    expect(reloaded.slice(0, liveTurn7.length)).toEqual(liveTurn7);
    expect(reloaded[0]).toEqual({ role: 'user', content: handoffSummaryMsg });
    expect(reloaded[1]?.role).not.toBe('user');
    expect(reloaded.at(-1)).toMatchObject({ role: 'assistant', content: 'All phases complete.' });
  });

  it('refuses to commit empty fold_outputs when no eligible tool_result can be folded', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Short read', 'desktop'), diy, 'pi-sovereign');
    const workspace = createMemoryWorkspace({ 'tiny.txt': 'short content' });
    const events: RunStreamSseEvent[] = [];

    const { streamTurn } = createScriptedStream([
      () => ({ toolCalls: [makeCall('r1', 'read_file', { path: 'tiny.txt' })] }),
      () => ({
        toolCalls: [
          makeCall('cp_empty', 'context_checkpoint', {
            action: 'fold_outputs',
            summary: 'Nothing large to fold',
            keepRecentTurns: 1,
          }),
        ],
      }),
      () => ({ text: 'Done without empty fold.' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: 'Read tiny.txt and try folding',
      sessionId: 'sess-empty-fold',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace,
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(0);
    expect(res.entries.some((e) => e.kind === 'compaction' || e.kind === 'context_edit')).toBe(false);
    expect(events.filter((e) => e.type === 'prompt_compiled')).toHaveLength(1);

    // Direct unit check on canCommitStagedCompaction with foldOnly and zero edits
    const staged = prepareCheckpoint({
      request: { trigger: 'model-self-checkpoint', summary: 'noop', goal: 'Short read', foldOnly: true, keepRecentTurns: 1 },
      entries: res.entries,
      leaf: res.entries.at(-1)!.id,
      messages: seedPriorMessages(res.entries, res.entries.at(-1)!.id),
      system: ['sys'],
      protocol: 'anthropic-messages',
      currentPromptId: res.entries[0]!.id,
      currentPrompt: 'Read tiny.txt and try folding',
      readFiles: new Set(['tiny.txt']),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });
    expect(staged.compaction.foldOnly).toBe(true);
    expect(staged.edits).toHaveLength(0);
    expect(canCommitStagedCompaction(staged)).toBe(false);
  });
});
