import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '../src/index.js';
import { canCommitStagedCompaction, prepareCheckpoint } from '../src/agent-context.js';
import {
  findAssistantCutEntryId,
  findFirstKeptEntryId,
  isCuttableAssistantEntry,
  messagesFromProjection,
} from '../src/agent-loop-helpers.js';
import { estimateEntryTokens, projectBranchEntries } from '../src/pi-sovereign.js';

const TEST_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 98,
  tierReasons: ['frontier'],
  contextWindow: 128_000,
  maxOutputTokens: 4_096,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  preferredWireApi: 'anthropic-messages',
  modalities: { input: ['text', 'image'], output: ['text'] },
};

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Compaction Guard Regression',
    selfHostedSiteUrl: 'https://osmat.example.test',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'https://api.example.test',
    liveApiKey: 'test-key',
    compactionThresholdPct: 0,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
}

function makeWorkspace(initialFiles: Record<string, string> = {}): WorkspaceOperations {
  const files = new Map<string, string>(Object.entries(initialFiles));
  return {
    rootDir: '/mem-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({ path, sizeBytes: text.length }));
    },
    async readFile(req) {
      const content = files.get(req.path);
      if (content === undefined) {
        return { ok: false, path: req.path, content: '', totalLines: 0, truncated: false, notFound: true, error: 'not found' };
      }
      return { ok: true, path: req.path, content, totalLines: content.split('\n').length, truncated: false };
    },
    async writeFile(req) {
      files.set(req.path, req.content);
      return { ok: true, path: req.path, bytesWritten: req.content.length };
    },
    async editFile() {
      return { ok: false, path: '', replacements: 0, error: 'unused' };
    },
    async deleteFile(path) {
      files.delete(path);
      return { ok: true, path };
    },
    async execShell() {
      return { ok: true, exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, timedOut: false };
    },
  };
}

function makeScriptedStream(turns: Array<(req: WireTurnRequest) => Partial<WireTurnResult>>) {
  const requests: WireTurnRequest[] = [];
  let idx = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push({ ...req, messages: structuredClone(req.messages) });
    const partial = turns[idx++]?.(req) ?? {};
    return {
      ok: partial.ok ?? true,
      protocolUsed: partial.protocolUsed ?? req.model.preferredWireApi,
      stopReason: partial.stopReason ?? (partial.toolCalls?.length ? 'tool_use' : 'end_turn'),
      text: partial.text ?? '',
      thinking: partial.thinking ?? '',
      ...(partial.thinkingBlocks ? { thinkingBlocks: partial.thinkingBlocks } : {}),
      toolCalls: partial.toolCalls ?? [],
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      ttftMs: 2,
      usage: partial.usage ?? { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      errorMessage: partial.errorMessage,
    };
  };
  return { requests, streamTurn };
}

function mk(
  id: string,
  parentId: string | null,
  kind: SessionTreeEntry['kind'],
  content: string,
  extra?: Partial<SessionTreeEntry>,
): SessionTreeEntry {
  return { id, parentId, timestamp: '2026-12-25T00:00:00Z', kind, harnessMode: 'pi-sovereign', content, ...extra };
}

function call(id: string, name: string, input: Record<string, unknown> = {}, extra?: Partial<WireToolCall>): WireToolCall {
  return { id, name, inputJson: JSON.stringify(input), input, ...extra };
}

function buildSixStepAutonomousEntries(prefix: 'prior-compaction' | 'system-delta'): SessionTreeEntry[] {
  const entries: SessionTreeEntry[] = [];
  let parentId: string | null = null;
  if (prefix === 'prior-compaction') {
    entries.push(
      mk('cp0', null, 'compaction', 'Goal: audit repository modules', {
        compaction: {
          trigger: 'threshold',
          goal: 'audit repository modules',
          constraints: [],
          done: ['Audited initial config'],
          inProgress: [],
          keyDecisions: [],
          nextSteps: [],
          readFiles: [],
          modifiedFiles: [],
          tokensBefore: 6000,
          tokensAfter: 600,
          firstKeptEntryId: 'a0',
        },
      }),
    );
    entries.push(mk('a0', 'cp0', 'assistant', 'Ready for next phase.'));
    parentId = 'a0';
  } else {
    entries.push(mk('sd0', null, 'system_delta', 'Mode switched to pi-sovereign'));
    parentId = 'sd0';
  }

  entries.push(mk('u1', parentId, 'user', 'Run a 6-step autonomous audit across modules'));
  parentId = 'u1';
  for (let step = 1; step <= 6; step += 1) {
    const aId = `a${step}`;
    const tId = `t${step}`;
    const cId = `c${step}`;
    entries.push(
      mk(aId, parentId, 'assistant', `Step ${step} analysis ` + 'detail '.repeat(120), {
        toolCalls: [
          call(
            cId,
            'read_file',
            { path: `mod-${step}.ts` },
            step >= 5 ? { thoughtSignature: `gem-sig-${step}` } : undefined,
          ),
        ],
        ...(step >= 5
          ? { thinkingBlocks: [{ type: 'thinking', thinking: `reason-${step}`, signature: `anth-sig-${step}` }] }
          : {}),
      }),
    );
    entries.push(
      mk(tId, aId, 'tool_result', `module ${step} body ` + 'payload '.repeat(140), {
        toolCallId: cId,
        toolName: 'read_file',
      }),
    );
    parentId = tId;
  }
  return entries;
}

describe('@osmat/harness — autonomous cut selection, projection filtering, and failed-batch guards', () => {
  it('does not stop early on a sole counted user turn when preceded by system_delta or prior compaction', () => {
    const withDelta = buildSixStepAutonomousEntries('system-delta');
    expect(findFirstKeptEntryId(withDelta, 1)).toBe('a6');
    expect(findFirstKeptEntryId(withDelta, 2)).toBe('a5');

    const withPriorCp = buildSixStepAutonomousEntries('prior-compaction');
    expect(findFirstKeptEntryId(withPriorCp, 1)).toBe('a6');
    expect(findFirstKeptEntryId(withPriorCp, 2)).toBe('a5');

    // When no older cuttable assistant batch exists, still return the sole user turn.
    const singleBatch: SessionTreeEntry[] = [
      mk('sd0', null, 'system_delta', 'System delta'),
      mk('u1', 'sd0', 'user', 'Single step'),
      mk('a1', 'u1', 'assistant', 'Done'),
    ];
    expect(findFirstKeptEntryId(singleBatch, 1)).toBe('u1');

    // When an older counted user turn exists before the latest user turn, keep the user-turn cut.
    const twoUsers: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1'),
      mk('a1', 'u1', 'assistant', 'Reply 1'),
      mk('u2', 'a1', 'user', 'Turn 2'),
      mk('a2_1', 'u2', 'assistant', 'Step 1', { toolCalls: [call('k1', 'read_file')] }),
      mk('t2_1', 'a2_1', 'tool_result', 'ok1', { toolCallId: 'k1', toolName: 'read_file' }),
      mk('a2_2', 't2_1', 'assistant', 'Step 2'),
    ];
    expect(findFirstKeptEntryId(twoUsers, 1)).toBe('u2');
  });

  it('compacts 6-turn autonomous runs on manual /compact after prior compaction or system_delta while preserving signed boundaries', async () => {
    for (const prefix of ['prior-compaction', 'system-delta'] as const) {
      const priorEntries = buildSixStepAutonomousEntries(prefix);
      const diy = makeDiy();
      const decision = routeTaskAndModel(TEST_MODEL, analyzeTaskPrompt('/compact'), diy, 'pi-sovereign');
      const { streamTurn } = makeScriptedStream([]);

      const res = await runAdaptiveAgentLoop({
        sessionId: `manual-compact-${prefix}`,
        prompt: '/compact',
        model: TEST_MODEL,
        decision,
        workspace: makeWorkspace(),
        diy,
        streamTurn,
        priorEntries,
        activeLeafId: priorEntries.at(-1)!.id,
      });

      expect(res.ok).toBe(true);
      expect(res.compactionsTriggered).toBeGreaterThanOrEqual(1);
      const cp = res.entries.findLast((e) => e.kind === 'compaction' && e.compaction?.trigger === 'manual');
      expect(cp?.compaction).toBeDefined();
      expect(cp!.compaction!.tokensAfter).toBeLessThan(cp!.compaction!.tokensBefore);
      expect(cp!.compaction!.firstKeptEntryId).toBe('a5');

      const projected = messagesFromProjection(projectBranchEntries(res.entries).activeEntries);
      const retainedA5 = projected.find((m) => m.role === 'assistant' && m.toolCalls?.[0]?.id === 'c5');
      expect(retainedA5?.toolCalls?.[0]?.thoughtSignature).toBe('gem-sig-5');
      expect(retainedA5?.thinkingBlocks?.[0]).toMatchObject({ signature: 'anth-sig-5' });
    }
  });

  it('compacts 6-turn autonomous runs on context_checkpoint(handoff_phase) after prior compaction or system_delta', async () => {
    for (const prefix of ['prior-compaction', 'system-delta'] as const) {
      const priorEntries = buildSixStepAutonomousEntries(prefix);
      const diy = makeDiy();
      const decision = routeTaskAndModel(TEST_MODEL, analyzeTaskPrompt('continue audit'), diy, 'pi-sovereign');
      const { requests, streamTurn } = makeScriptedStream([
        () => ({
          toolCalls: [
            call('cp_handoff', 'context_checkpoint', {
              action: 'handoff_phase',
              keepRecentTurns: 2,
              goal: 'Finish audit',
              summary: 'Completed first 6 audit steps',
            }),
          ],
        }),
        () => ({ text: 'Phase handed off cleanly.' }),
      ]);

      // Use a system_delta/prior-compaction single-turn history where the model invokes handoff_phase directly.
      const res = await runAdaptiveAgentLoop({
        sessionId: `self-handoff-${prefix}`,
        prompt: 'continue audit',
        model: TEST_MODEL,
        decision,
        workspace: makeWorkspace(),
        diy,
        streamTurn,
        priorEntries: priorEntries.filter((e) => e.id !== 'u1').map((e, i, arr) =>
          i === 0 ? { ...e, parentId: null } : { ...e, parentId: arr[i - 1]!.id }),
      });

      expect(res.ok).toBe(true);
      expect(res.compactionsTriggered).toBeGreaterThanOrEqual(1);
      const cp = res.entries.findLast((e) => e.kind === 'compaction' && e.compaction?.trigger === 'model-self-checkpoint');
      expect(cp?.compaction).toBeDefined();
      expect(cp!.compaction!.tokensAfter).toBeLessThan(cp!.compaction!.tokensBefore);
      expect(requests).toHaveLength(2);
      const postHandoff = requests[1]!.messages;
      expect(postHandoff[0]?.content).toContain('[Context Checkpoint Summary]');
      const retainedA6 = postHandoff.find((m) => m.role === 'assistant' && m.toolCalls?.[0]?.id === 'c6');
      expect(retainedA6?.toolCalls?.[0]?.thoughtSignature).toBe('gem-sig-6');
      expect(retainedA6?.thinkingBlocks?.[0]).toMatchObject({ signature: 'anth-sig-6' });
    }
  });

  it('excludes superseded full compactions and foldOnly compactions from projectBranchEntries and ignores compaction tokens in cut selection', () => {
    const bigSummary1 = 'Superseded summary one. ' + 'history '.repeat(260);
    const bigFoldSummary = 'Folded outputs audit note. ' + 'folded '.repeat(260);
    const latestSummary = 'Latest concise checkpoint summary.';
    const branch: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'First task prompt'),
      mk('a1', 'u1', 'assistant', 'First reply'),
      mk('cp1', 'a1', 'compaction', bigSummary1, {
        compaction: {
          trigger: 'threshold', goal: 't1', constraints: [], done: [], inProgress: [],
          keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
          tokensBefore: 4000, tokensAfter: 800, firstKeptEntryId: 'u1',
        },
      }),
      mk('u2', 'cp1', 'user', 'Second task prompt'),
      mk('a2', 'u2', 'assistant', 'Second reply'),
      mk('cp_fold', 'a2', 'compaction', bigFoldSummary, {
        compaction: {
          trigger: 'model-self-checkpoint', foldOnly: true, goal: 't1', constraints: [], done: [],
          inProgress: [], keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
          tokensBefore: 2000, tokensAfter: 1200, firstKeptEntryId: 'u1',
        },
      }),
      mk('u3', 'cp_fold', 'user', 'Third task prompt'),
      mk('a3', 'u3', 'assistant', 'Third reply'),
      mk('cp2', 'a3', 'compaction', latestSummary, {
        compaction: {
          trigger: 'manual', goal: 't1', constraints: [], done: [], inProgress: [],
          keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
          tokensBefore: 1600, tokensAfter: 400, firstKeptEntryId: 'u1',
        },
      }),
    ];

    const projected = projectBranchEntries(branch);
    expect(projected.compactionApplied).toBe(true);
    const activeIds = projected.activeEntries.map((e) => e.id);
    expect(activeIds).toEqual(['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'cp2']);
    expect(activeIds).not.toContain('cp1');
    expect(activeIds).not.toContain('cp_fold');

    const expectedTokens = projected.activeEntries.reduce((sum, entry) => sum + estimateEntryTokens(entry), 0);
    expect(projected.estimatedTokens).toBe(expectedTokens);
    const phantomTokens = estimateEntryTokens(branch[2]!) + estimateEntryTokens(branch[5]!);
    expect(phantomTokens).toBeGreaterThan(900);
    expect(projected.estimatedTokens).toBeLessThan(expectedTokens + phantomTokens);

    // Branch with only a foldOnly compaction omits it from activeEntries and estimatedTokens.
    const foldOnlyBranch: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Task'),
      mk('a1', 'u1', 'assistant', 'Reply'),
      mk('cp_f', 'a1', 'compaction', bigFoldSummary, {
        compaction: {
          trigger: 'model-self-checkpoint', foldOnly: true, goal: 'Task', constraints: [], done: [],
          inProgress: [], keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
          tokensBefore: 1000, tokensAfter: 500, firstKeptEntryId: 'u1',
        },
      }),
    ];
    const foldOnlyProjected = projectBranchEntries(foldOnlyBranch);
    expect(foldOnlyProjected.compactionApplied).toBe(false);
    expect(foldOnlyProjected.activeEntries.map((e) => e.id)).toEqual(['u1', 'a1']);
    expect(foldOnlyProjected.estimatedTokens).toBe(estimateEntryTokens(foldOnlyBranch[0]!) + estimateEntryTokens(foldOnlyBranch[1]!));

    // findFirstKeptEntryId and findAssistantCutEntryId ignore compaction tokens under keepRecentTokens = 400.
    const rawWithHugeCompaction: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Turn 1'),
      mk('a1', 'u1', 'assistant', 'Reply 1'),
      mk('u2', 'a1', 'user', 'Turn 2'),
      mk('a2', 'u2', 'assistant', 'Reply 2'),
      mk('u3', 'a2', 'user', 'Turn 3'),
      mk('a3', 'u3', 'assistant', 'Reply 3'),
      mk('cp_big', 'a3', 'compaction', 'Huge compaction payload ' + 'token '.repeat(600), {
        compaction: {
          trigger: 'manual', goal: 't', constraints: [], done: [], inProgress: [],
          keyDecisions: [], nextSteps: [], readFiles: [], modifiedFiles: [],
          tokensBefore: 5000, tokensAfter: 1000, firstKeptEntryId: 'u1',
        },
      }),
    ];
    // Total non-compaction tokens are well under 400, so neither should stop early at u3 / a3.
    expect(findFirstKeptEntryId(rawWithHugeCompaction, 10, 400)).toBe('u1');
    expect(findAssistantCutEntryId(rawWithHugeCompaction, 10, 400)).toBeNull();
  });

  it('does not count failed assistant error entries toward protectedStart during foldOnly checkpoint staging', () => {
    const failedAssistant = mk('err1', 't1', 'assistant', 'HTTP 502 Bad Gateway', {
      toolStatus: 'failed',
      isError: true,
    });
    const realAssistant = mk('a1', 'u1', 'assistant', 'Reading file', {
      toolCalls: [call('k1', 'read_file', { path: 'app.ts' }, { thoughtSignature: 'gem-1' })],
      thinkingBlocks: [{ type: 'thinking', thinking: 'check app', signature: 'anth-1' }],
    });
    expect(isCuttableAssistantEntry(failedAssistant)).toBe(false);
    expect(isCuttableAssistantEntry(realAssistant)).toBe(true);

    // Unread tool_result t1 followed by a failed assistant turn error must remain protected.
    const singleUnreadWithError: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Inspect app.ts'),
      realAssistant,
      mk('t1', 'a1', 'tool_result', 'LARGE_OUTPUT '.repeat(200), { toolCallId: 'k1', toolName: 'read_file' }),
      failedAssistant,
    ];
    const protectedStaged = prepareCheckpoint({
      request: { trigger: 'model-self-checkpoint', summary: 'Fold old outputs', goal: 'Inspect app.ts', foldOnly: true, keepRecentTurns: 1 },
      entries: singleUnreadWithError,
      leaf: 'err1',
      messages: messagesFromProjection(singleUnreadWithError),
      system: ['sys'],
      protocol: 'anthropic-messages',
      currentPromptId: 'u1',
      currentPrompt: 'Inspect app.ts',
      readFiles: new Set(['app.ts']),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });
    expect(protectedStaged.edits).toHaveLength(0);
    expect(canCommitStagedCompaction(protectedStaged)).toBe(false);

    // Older tool_result t0 is folded while unread t1 (before failed error entry) stays intact and prefix stays clean.
    const olderAndUnreadWithError: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'Inspect files'),
      mk('a0', 'u1', 'assistant', 'Reading old.ts', { toolCalls: [call('k0', 'read_file', { path: 'old.ts' })] }),
      mk('t0', 'a0', 'tool_result', 'OLD_OUTPUT '.repeat(200), { toolCallId: 'k0', toolName: 'read_file' }),
      mk('a1', 't0', 'assistant', 'Reading app.ts', {
        toolCalls: [call('k1', 'read_file', { path: 'app.ts' }, { thoughtSignature: 'gem-1' })],
        thinkingBlocks: [{ type: 'thinking', thinking: 'check app', signature: 'anth-1' }],
      }),
      mk('t1', 'a1', 'tool_result', 'UNREAD_OUTPUT '.repeat(200), { toolCallId: 'k1', toolName: 'read_file' }),
      mk('err1', 't1', 'assistant', 'HTTP 502 Bad Gateway', { toolStatus: 'failed', isError: true }),
    ];
    const staged = prepareCheckpoint({
      request: { trigger: 'model-self-checkpoint', summary: 'Fold stale read', goal: 'Inspect files', foldOnly: true, keepRecentTurns: 1 },
      entries: olderAndUnreadWithError,
      leaf: 'err1',
      messages: messagesFromProjection(olderAndUnreadWithError),
      system: ['sys'],
      protocol: 'anthropic-messages',
      currentPromptId: 'u1',
      currentPrompt: 'Inspect files',
      readFiles: new Set(['old.ts', 'app.ts']),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });
    expect(staged.edits).toHaveLength(1);
    expect(staged.edits[0]?.targetEntryId).toBe('t0');
    expect(canCommitStagedCompaction(staged)).toBe(true);
    // Prefix-cache preservation on fold_outputs: msg[0] stays the original user prompt.
    expect(staged.projected[0]).toEqual({ role: 'user', content: 'Inspect files' });
    const unreadMsg = staged.projected.find((m) => m.role === 'tool_result' && m.toolCallId === 'k1');
    expect(unreadMsg?.content).toContain('UNREAD_OUTPUT');
  });
});
