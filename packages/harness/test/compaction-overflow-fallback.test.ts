import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  WireStreamFn,
  WireTurnRequest,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  findFirstKeptEntryId,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
  seedPriorMessages,
} from '../src/index.js';
import { prepareCheckpoint } from '../src/agent-context.js';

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
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Compaction Overflow Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
    ...overrides,
  };
}

function makeWorkspace(shellOutput: (cmd: string) => { ok: boolean; stdout?: string; stderr?: string; exitCode?: number }): WorkspaceOperations {
  return {
    rootDir: '/mock-ws',
    async listFiles() { return []; },
    async readFile({ path }) {
      return {
        ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0,
        truncated: false, lineEnding: 'LF', readToken: '', error: `ENOENT: ${path}`,
      };
    },
    async writeFile({ path }) { return { ok: true, path, bytesWritten: 0, created: true }; },
    async editFile({ path }) { return { ok: true, path, replacements: 0 }; },
    async deleteFile({ path }) { return { ok: true, path, deleted: true }; },
    async execShell({ command }) {
      const res = shellOutput(command);
      return {
        ok: res.ok,
        exitCode: res.exitCode ?? (res.ok ? 0 : 1),
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? '',
        durationMs: 1,
        truncated: false,
      };
    },
  };
}

function makeEntry(partial: Partial<SessionTreeEntry> & Pick<SessionTreeEntry, 'id' | 'parentId' | 'kind'>): SessionTreeEntry {
  return {
    timestamp: '2026-12-21T00:00:00Z',
    harnessMode: 'pi-sovereign',
    ...partial,
  };
}

describe('Assistant-turn compaction boundaries and overflow-recovery fallback', () => {
  it('prefers clean user boundaries and falls back to complete assistant turn boundaries in single-user runs', () => {
    const singleUserEntries: SessionTreeEntry[] = [
      makeEntry({ id: 'u0', parentId: null, kind: 'user', content: 'Run autonomous audit', tokenEstimate: 20 }),
      makeEntry({ id: 'a1', parentId: 'u0', kind: 'assistant', content: 'Step 1', toolCalls: [{ id: 'c1', name: 'exec_shell', input: { command: 'step1' } }], tokenEstimate: 80 }),
      makeEntry({ id: 'tr1', parentId: 'a1', kind: 'tool_result', toolCallId: 'c1', toolName: 'exec_shell', content: 'out1', tokenEstimate: 200 }),
      makeEntry({ id: 'a2', parentId: 'tr1', kind: 'assistant', content: 'Step 2', toolCalls: [{ id: 'c2', name: 'exec_shell', input: { command: 'step2' } }], tokenEstimate: 80 }),
      makeEntry({ id: 'tr2', parentId: 'a2', kind: 'tool_result', toolCallId: 'c2', toolName: 'exec_shell', content: 'out2', tokenEstimate: 200 }),
      makeEntry({ id: 'a3', parentId: 'tr2', kind: 'assistant', content: 'Step 3', toolCalls: [{ id: 'c3', name: 'exec_shell', input: { command: 'step3' } }], tokenEstimate: 80 }),
      makeEntry({ id: 'tr3', parentId: 'a3', kind: 'tool_result', toolCallId: 'c3', toolName: 'exec_shell', content: 'out3', tokenEstimate: 200 }),
    ];

    expect(findFirstKeptEntryId(singleUserEntries, 2)).toBe('a2');
    expect(findFirstKeptEntryId(singleUserEntries, 1)).toBe('a3');
    expect(findFirstKeptEntryId(singleUserEntries, 2, 250)).toBe('a3');
    // Fewer assistant turns than keepExchanges keeps the initial user entry
    expect(findFirstKeptEntryId(singleUserEntries, 4)).toBe('u0');

    // Multi-user history still prefers clean user boundaries
    const multiUserEntries: SessionTreeEntry[] = [
      makeEntry({ id: 'u1', parentId: null, kind: 'user', content: 'First' }),
      makeEntry({ id: 'a1', parentId: 'u1', kind: 'assistant', content: 'Reply 1' }),
      makeEntry({ id: 'u2', parentId: 'a1', kind: 'user', content: 'Second' }),
      makeEntry({ id: 'a2', parentId: 'u2', kind: 'assistant', content: 'Reply 2' }),
      makeEntry({ id: 'u3', parentId: 'a2', kind: 'user', content: 'Third' }),
      makeEntry({ id: 'a3', parentId: 'u3', kind: 'assistant', content: 'Reply 3' }),
    ];
    expect(findFirstKeptEntryId(multiUserEntries, 2)).toBe('u2');
  });

  it('Scenario A: single-user run with 3 failing tool outputs compacts older turns and retries on overflow', async () => {
    const diy = makeDiy({ compactionThresholdPct: 0 });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Diagnose build failure', 'desktop'), diy, 'pi-sovereign');
    const workspace = makeWorkspace((cmd) => ({
      ok: false,
      exitCode: 1,
      stderr: `ERR_HEAD_${cmd}:${'E'.repeat(1600)}:ERR_TAIL_${cmd}`,
    }));

    const requests: WireTurnRequest[] = [];
    let callCount = 0;
    const streamTurn: WireStreamFn = async (req) => {
      requests.push(req);
      callCount += 1;
      if (callCount <= 3) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          thinking: `thinking-${callCount}`,
          thinkingBlocks: [{ type: 'thinking', thinking: `signed-${callCount}`, signature: `sig-${callCount}` }],
          text: `Attempting step ${callCount}`,
          toolCalls: [{ id: `c${callCount}`, name: 'exec_shell', input: { command: `cmd_${callCount}` }, thoughtSignature: `tsig-${callCount}` }],
          resolvedModel: FRONTIER_MODEL.id,
          resolvedProvider: FRONTIER_MODEL.provider,
          ttftMs: 1,
          usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      if (callCount === 4) {
        return {
          ok: false,
          protocolUsed: 'anthropic-messages',
          stopReason: 'error',
          thinking: '',
          text: '',
          toolCalls: [],
          resolvedModel: FRONTIER_MODEL.id,
          resolvedProvider: FRONTIER_MODEL.provider,
          ttftMs: 1,
          errorMessage: 'context_length_exceeded: prompt is too long',
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        thinking: '',
        text: 'Recovered after compacting failing tool turns.',
        toolCalls: [],
        resolvedModel: FRONTIER_MODEL.id,
        resolvedProvider: FRONTIER_MODEL.provider,
        ttftMs: 1,
        usage: { inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Diagnose build failure',
      sessionId: 'sess-scenario-a',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace,
      maxTurns: 8,
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(1);
    expect(callCount).toBe(5);
    const retriedReq = requests[4]!;
    expect(retriedReq.messages[0]?.role).toBe('user');
    expect(retriedReq.messages[0]?.content).toContain('[Context Checkpoint Summary]');
    // Only the latest assistant turn + its paired tool_result remain after cutting at a3
    const keptAssistants = retriedReq.messages.filter((m) => m.role === 'assistant');
    expect(keptAssistants).toHaveLength(1);
    expect(keptAssistants[0]?.thinkingBlocks?.[0]).toEqual({ type: 'thinking', thinking: 'signed-3', signature: 'sig-3' });
    expect(keptAssistants[0]?.toolCalls?.[0]?.thoughtSignature).toBe('tsig-3');
    const keptToolResults = retriedReq.messages.filter((m) => m.role === 'tool_result');
    expect(keptToolResults).toHaveLength(1);
    expect(keptToolResults[0]?.toolCallId).toBe('c3');
    // Rehydration preserves the leading checkpoint and valid pairings
    const rehydrated = seedPriorMessages(res.entries);
    expect(rehydrated[0]?.role).toBe('user');
    expect(rehydrated[0]?.content).toContain('[Context Checkpoint Summary]');
  });

  it('Scenario B: single-user run with 1 oversized recent tool output truncates protected tail (Tier 2) and retries', async () => {
    const diy = makeDiy({ compactionThresholdPct: 0 });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Inspect huge log', 'desktop'), diy, 'pi-sovereign');
    const hugeStdout = `LOG_START_${'X'.repeat(12_000)}_LOG_END`;
    const workspace = makeWorkspace(() => ({ ok: true, stdout: hugeStdout }));

    const requests: WireTurnRequest[] = [];
    let callCount = 0;
    const streamTurn: WireStreamFn = async (req) => {
      requests.push(req);
      callCount += 1;
      if (callCount === 1) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          thinking: '',
          text: 'Reading huge log',
          toolCalls: [{ id: 'big1', name: 'exec_shell', input: { command: 'cat huge.log' }, thoughtSignature: 'gem-sig-1' }],
          resolvedModel: FRONTIER_MODEL.id,
          resolvedProvider: FRONTIER_MODEL.provider,
          ttftMs: 1,
          usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      if (callCount === 2) {
        return {
          ok: false,
          protocolUsed: 'anthropic-messages',
          stopReason: 'error',
          thinking: '',
          text: '',
          toolCalls: [],
          resolvedModel: FRONTIER_MODEL.id,
          resolvedProvider: FRONTIER_MODEL.provider,
          ttftMs: 1,
          errorMessage: 'context_length_exceeded',
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        thinking: '',
        text: 'Summarized huge log after overflow recovery.',
        toolCalls: [],
        resolvedModel: FRONTIER_MODEL.id,
        resolvedProvider: FRONTIER_MODEL.provider,
        ttftMs: 1,
        usage: { inputTokens: 60, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Inspect huge log',
      sessionId: 'sess-scenario-b',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace,
      maxTurns: 5,
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(1);
    expect(callCount).toBe(3);
    const retriedReq = requests[2]!;
    expect(retriedReq.messages[0]?.role).toBe('user');
    const toolMsg = retriedReq.messages.find((m) => m.role === 'tool_result');
    expect(toolMsg?.toolCallId).toBe('big1');
    expect(toolMsg?.content).toContain('LOG_START_');
    expect(toolMsg?.content).toContain('_LOG_END');
    expect(toolMsg?.content).toContain('truncated by overflow-recovery');
    expect(toolMsg!.content.length).toBeLessThan(1000);
    const assistantMsg = retriedReq.messages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.toolCalls?.[0]?.thoughtSignature).toBe('gem-sig-1');
  });

  it('Tier 1 folds older oversized error outputs with head/tail excerpts under overflow-recovery but preserves them on threshold compaction', () => {
    const errContent = `ERR_HEAD_MARKER_${'Z'.repeat(800)}_ERR_TAIL_MARKER`;
    const entries: SessionTreeEntry[] = [
      makeEntry({ id: 'u0', parentId: null, kind: 'user', content: 'Fix tests' }),
      makeEntry({ id: 'a1', parentId: 'u0', kind: 'assistant', content: 'Run 1', toolCalls: [{ id: 'c1', name: 'exec_shell', input: { command: 'test 1' } }] }),
      makeEntry({ id: 'tr1', parentId: 'a1', kind: 'tool_result', toolCallId: 'c1', toolName: 'exec_shell', isError: true, toolStatus: 'failed', content: errContent }),
      makeEntry({ id: 'a2', parentId: 'tr1', kind: 'assistant', content: 'Run 2', toolCalls: [{ id: 'c2', name: 'exec_shell', input: { command: 'test 2' } }] }),
      makeEntry({ id: 'tr2', parentId: 'a2', kind: 'tool_result', toolCallId: 'c2', toolName: 'exec_shell', isError: false, toolStatus: 'completed', content: 'short ok' }),
    ];
    const messages = seedPriorMessages(entries);

    // Threshold compaction with foldOnly=true keeps error outputs intact and does not shrink
    const threshold = prepareCheckpoint({
      request: { trigger: 'threshold', summary: 'Earlier context', goal: 'Fix tests', keepRecentTurns: 1, foldOnly: true },
      entries, leaf: 'tr2', messages, system: ['sys'], protocol: 'anthropic-messages',
      currentPromptId: 'u0', currentPrompt: 'Fix tests', readFiles: new Set(), modifiedFiles: [], todos: [], constraints: [],
    });
    expect(threshold.edits).toHaveLength(0);
    expect(threshold.compaction.tokensAfter).toBeGreaterThanOrEqual(threshold.compaction.tokensBefore);

    // Overflow recovery with foldOnly=true folds the older error output (Tier 1) keeping head & tail
    const overflow = prepareCheckpoint({
      request: { trigger: 'overflow-recovery', summary: 'Context limit', goal: 'Fix tests', keepRecentTurns: 1, foldOnly: true },
      entries, leaf: 'tr2', messages, system: ['sys'], protocol: 'anthropic-messages',
      currentPromptId: 'u0', currentPrompt: 'Fix tests', readFiles: new Set(), modifiedFiles: [], todos: [], constraints: [],
    });
    expect(overflow.compaction.tokensAfter).toBeLessThan(overflow.compaction.tokensBefore);
    const foldedErr = overflow.projected.find((m) => m.role === 'tool_result' && m.toolCallId === 'c1');
    expect(foldedErr?.content).toContain('ERR_HEAD_MARKER_');
    expect(foldedErr?.content).toContain('_ERR_TAIL_MARKER');
    expect(foldedErr?.content).toContain('truncated by overflow-recovery');
  });
});
