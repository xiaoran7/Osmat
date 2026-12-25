import { describe, expect, it } from 'vitest';
import type {
  CompactionPayload,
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
import { canCommitStagedCompaction, prepareCheckpoint, recallSession } from '../src/agent-context.js';
import {
  findAssistantCutEntryId,
  findFirstKeptEntryId,
  messagesFromProjection,
  seedPriorMessages,
} from '../src/agent-loop-helpers.js';

const TEST_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 98,
  tierReasons: ['frontier'],
  contextWindow: 8_000,
  maxOutputTokens: 2_048,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  preferredWireApi: 'anthropic-messages',
  modalities: { input: ['text', 'image'], output: ['text'] },
};

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Test',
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
    requests.push(req);
    const partial = turns[idx++]?.(req) ?? {};
    return {
      ok: partial.ok ?? true,
      protocolUsed: partial.protocolUsed ?? req.model.preferredWireApi,
      stopReason: partial.stopReason ?? (partial.toolCalls?.length ? 'tool_use' : 'end_turn'),
      text: partial.text ?? '',
      thinking: partial.thinking ?? '',
      ...(partial.thinkingSignature ? { thinkingSignature: partial.thinkingSignature } : {}),
      ...(partial.redactedThinking ? { redactedThinking: partial.redactedThinking } : {}),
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

describe('@osmat/harness — overflow latest-batch tool_result folding fallback', () => {
  it('recovers single-turn oversized tool_result overflow with one retry, preserving signed thinking and seedPriorMessages parity', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(TEST_MODEL, analyzeTaskPrompt('inspect huge log'), diy, 'pi-sovereign');
    const workspace = makeWorkspace({ 'huge.log': 'LOG_LINE '.repeat(2500) });
    const signedCalls = [
      call('c1', 'read_file', { path: 'huge.log' }, { thoughtSignature: 'gem-sig-1' }),
    ];
    const { requests, streamTurn } = makeScriptedStream([
      () => ({
        toolCalls: signedCalls,
        thinkingBlocks: [
          { type: 'thinking', thinking: 'inspect log', signature: 'anth-sig-1' },
          { type: 'redacted_thinking', data: 'redacted-blob' },
        ],
      }),
      () => ({ ok: false, stopReason: 'error', errorMessage: 'prompt is too long: 9500 tokens > 8000 maximum' }),
      () => ({ text: 'Recovered after folding oversized tool result.' }),
    ]);

    const result = await runAdaptiveAgentLoop({
      sessionId: 'ovf-single-normal',
      prompt: 'inspect huge log',
      model: TEST_MODEL,
      decision,
      workspace,
      diy,
      streamTurn,
      contextPolicy: { thresholdPct: 0 },
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(3);
    expect(result.compactionsTriggered).toBe(1);
    const edits = result.entries.filter((e) => e.kind === 'context_edit');
    expect(edits).toHaveLength(1);
    expect(edits[0]?.contextEdit?.action).toBe('fold');
    const retryMsgs = requests[2]!.messages;
    expect(retryMsgs).toMatchObject([
      { role: 'user', content: expect.stringContaining('[Context Checkpoint Summary]') },
      { role: 'user', content: 'inspect huge log' },
      {
        role: 'assistant',
        toolCalls: [{ id: 'c1', name: 'read_file', thoughtSignature: 'gem-sig-1' }],
        thinkingBlocks: [
          { type: 'thinking', thinking: 'inspect log', signature: 'anth-sig-1' },
          { type: 'redacted_thinking', data: 'redacted-blob' },
        ],
      },
      { role: 'tool_result', toolCallId: 'c1', toolName: 'read_file', isError: false, content: expect.stringContaining('[Folded by context_checkpoint:') },
    ]);
    expect(seedPriorMessages(result.entries).slice(0, -1)).toEqual(retryMsgs);
  });

  it('folds oversized failed command logs with head-and-tail excerpt, preserves isError and recallSession, and matches reload projection', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(TEST_MODEL, analyzeTaskPrompt('run failing build'), diy, 'pi-sovereign');
    const workspace = makeWorkspace();
    const headMarker = 'HEAD_ERROR_START: TypeError in auth.ts:42 ';
    const tailMarker = ' TAIL_ERROR_END: 18 tests failed with exit code 1';
    const hugeErrorLog = `${headMarker}${'MIDDLE_TRACE_NEEDLE_42 '.repeat(800)}${tailMarker}`;
    const { requests, streamTurn } = makeScriptedStream([
      () => ({ toolCalls: [call('err1', 'run_build', {})] }),
      () => ({ ok: false, stopReason: 'error', errorMessage: '400 maximum context length exceeded' }),
      () => ({ text: 'Saw auth.ts:42 failure and exit code 1.' }),
    ]);

    const result = await runAdaptiveAgentLoop({
      sessionId: 'ovf-single-failed',
      prompt: 'run failing build',
      model: TEST_MODEL,
      decision,
      workspace,
      diy,
      streamTurn,
      contextPolicy: { thresholdPct: 0 },
      extraTools: [{ name: 'run_build', description: 'run build', inputSchema: { type: 'object', properties: {} } }],
      extraToolExecutor: async () => ({ ok: false, content: hugeErrorLog }),
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(3);
    expect(result.compactionsTriggered).toBe(1);
    const retryMsgs = requests[2]!.messages;
    const foldedToolMsg = retryMsgs.find((m) => m.role === 'tool_result');
    expect(foldedToolMsg).toMatchObject({
      role: 'tool_result',
      toolCallId: 'err1',
      toolName: 'run_build',
      isError: true,
    });
    expect(foldedToolMsg?.content).toContain('[Folded failed tool_result]');
    expect(foldedToolMsg?.content).toContain(headMarker.trim());
    expect(foldedToolMsg?.content).toContain(tailMarker.trim());
    expect(foldedToolMsg?.content).toContain('context_checkpoint recall');
    expect(foldedToolMsg?.content.length).toBeLessThan(400);
    expect(seedPriorMessages(result.entries).slice(0, -1)).toEqual(retryMsgs);

    const recalled = recallSession(result.entries, result.entries.at(-1)!.id, 'MIDDLE_TRACE_NEEDLE_42');
    expect(recalled).toHaveLength(1);
    expect(recalled[0]?.tool).toBe('run_build');
  });

  it('folds image-bearing latest-batch tool_results (normal and failed) on overflow-recovery while keeping other triggers protected', () => {
    const shot = { mediaType: 'image/png' as const, dataBase64: 'AAAA', name: 'shot.png' };
    const entries: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'inspect screenshot'),
      mk('a1', 'u1', 'assistant', 'capturing', {
        toolCalls: [
          call('img_ok', 'desktop_screenshot', {}, { thoughtSignature: 'gem-img' }),
          call('img_err', 'desktop_screenshot'),
        ],
        thinkingBlocks: [{ type: 'thinking', thinking: 'look', signature: 'anth-img' }],
      }),
      mk('t_ok', 'a1', 'tool_result', 'ok', { toolCallId: 'img_ok', toolName: 'desktop_screenshot', images: [shot] }),
      mk('t_err', 't_ok', 'tool_result', 'capture warning', {
        toolCallId: 'img_err', toolName: 'desktop_screenshot', isError: true, toolStatus: 'failed', images: [shot],
      }),
    ];

    const ovf = stage(entries, 'overflow-recovery', 1, 'u1');
    expect(canCommitStagedCompaction(ovf)).toBe(true);
    expect(ovf.edits).toHaveLength(2);
    expect(ovf.projected).toMatchObject([
      { role: 'user', content: expect.stringContaining('[Context Checkpoint Summary]') },
      { role: 'user', content: 'fix' },
      {
        role: 'assistant',
        toolCalls: [{ id: 'img_ok', thoughtSignature: 'gem-img' }, { id: 'img_err' }],
        thinkingBlocks: [{ signature: 'anth-img' }],
      },
      { role: 'tool_result', toolCallId: 'img_ok', isError: false },
      { role: 'tool_result', toolCallId: 'img_err', isError: true, content: expect.stringContaining('capture warning') },
    ]);
    for (const msg of ovf.projected) {
      if (msg.role === 'tool_result') expect(msg.images).toBeUndefined();
    }

    // Non-overflow triggers and foldOnly must retain latest-batch & failed-result protections.
    for (const [trigger, foldOnly] of [
      ['threshold', false],
      ['manual', false],
      ['model-self-checkpoint', false],
      ['overflow-recovery', true],
    ] as const) {
      const blocked = stage(entries, trigger, 1, 'u1', foldOnly);
      expect(blocked.edits).toHaveLength(0);
      expect(canCommitStagedCompaction(blocked)).toBe(false);
    }
  });

  it('rolls back cleanly with zero compaction or context_edit entries when the overflow retry still fails', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(TEST_MODEL, analyzeTaskPrompt('inspect huge file'), diy, 'pi-sovereign');
    const workspace = makeWorkspace({ 'huge.log': 'DATA '.repeat(3000) });
    const { requests, streamTurn } = makeScriptedStream([
      () => ({ toolCalls: [call('c1', 'read_file', { path: 'huge.log' })] }),
      () => ({ ok: false, stopReason: 'error', errorMessage: '400 maximum context length exceeded' }),
      () => ({ ok: false, stopReason: 'error', errorMessage: '400 maximum context length exceeded' }),
    ]);

    const result = await runAdaptiveAgentLoop({
      sessionId: 'ovf-retry-fail-rollback',
      prompt: 'inspect huge file',
      model: TEST_MODEL,
      decision,
      workspace,
      diy,
      streamTurn,
      contextPolicy: { thresholdPct: 0 },
    });

    expect(result.ok).toBe(false);
    expect(requests).toHaveLength(3);
    expect(result.compactionsTriggered).toBe(0);
    expect(result.entries.filter((e) => e.kind === 'compaction' || e.kind === 'context_edit')).toHaveLength(0);
  });

  it('escalates to stage 2 latest-batch folding on multi-turn oversized read_file overflow, preserving signatures, reload parity, and recallSession', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(TEST_MODEL, analyzeTaskPrompt('inspect small then huge file'), diy, 'pi-sovereign');
    const hugeBody = `HUGE_HEAD ${'HUGE_LOG_NEEDLE_99 '.repeat(1260)} HUGE_TAIL`;
    const workspace = makeWorkspace({
      'small.txt': 'SMALL_FILE_BODY '.repeat(150),
      'huge.log': hugeBody,
    });
    const signedHugeCall = [
      call('c2', 'read_file', { path: 'huge.log' }, { thoughtSignature: 'gem-sig-2' }),
    ];
    const providerCharLimit = 16_000;
    const { requests, streamTurn } = makeScriptedStream([
      () => ({ toolCalls: [call('c1', 'read_file', { path: 'small.txt' })] }),
      () => ({
        toolCalls: signedHugeCall,
        thinkingBlocks: [
          { type: 'thinking', thinking: 'inspect huge log next', signature: 'anth-sig-2' },
          { type: 'redacted_thinking', data: 'redacted-turn-2' },
        ],
      }),
      (req) => (JSON.stringify(req.messages).length > providerCharLimit
        ? { ok: false, stopReason: 'error', errorMessage: 'HTTP 400 context_length_exceeded' }
        : { text: 'unexpected' }),
      (req) => (JSON.stringify(req.messages).length > providerCharLimit
        ? { ok: false, stopReason: 'error', errorMessage: 'HTTP 400 context_length_exceeded' }
        : { text: 'unexpected stage1 fit' }),
      (req) => {
        expect(JSON.stringify(req.messages).length).toBeLessThan(providerCharLimit);
        return { text: 'Recovered via stage 2 folding.' };
      },
    ]);

    const result = await runAdaptiveAgentLoop({
      sessionId: 'ovf-multi-stage2-normal',
      prompt: 'inspect small then huge file',
      model: TEST_MODEL,
      decision,
      workspace,
      diy,
      streamTurn,
      contextPolicy: { thresholdPct: 0 },
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(5);
    expect(result.compactionsTriggered).toBe(1);
    expect(result.entries.filter((e) => e.kind === 'compaction')).toHaveLength(1);
    const edits = result.entries.filter((e) => e.kind === 'context_edit');
    expect(edits).toHaveLength(1);
    expect(edits[0]?.contextEdit?.action).toBe('fold');

    // Stage 1 (request index 3) pruned turn 1 but kept turn 2 unfolded.
    const stage1Tool = requests[3]!.messages.find((m) => m.role === 'tool_result');
    expect(stage1Tool?.toolCallId).toBe('c2');
    expect(stage1Tool?.content).toContain('HUGE_LOG_NEEDLE_99');

    // Stage 2 (request index 4) folded turn 2 at the signed assistant boundary.
    const stage2Msgs = requests[4]!.messages;
    expect(stage2Msgs).toMatchObject([
      { role: 'user', content: expect.stringContaining('[Context Checkpoint Summary]') },
      {
        role: 'assistant',
        toolCalls: [{ id: 'c2', name: 'read_file', thoughtSignature: 'gem-sig-2' }],
        thinkingBlocks: [
          { type: 'thinking', thinking: 'inspect huge log next', signature: 'anth-sig-2' },
          { type: 'redacted_thinking', data: 'redacted-turn-2' },
        ],
      },
      { role: 'tool_result', toolCallId: 'c2', toolName: 'read_file', isError: false, content: expect.stringContaining('[Folded by context_checkpoint:') },
    ]);
    expect(seedPriorMessages(result.entries).slice(0, -1)).toEqual(stage2Msgs);

    const recalled = recallSession(result.entries, result.entries.at(-1)!.id, 'HUGE_LOG_NEEDLE_99');
    expect(recalled).toHaveLength(1);
    expect(recalled[0]?.tool).toBe('read_file');
  });

  it('escalates to stage 2 folding for multi-turn oversized failed tool_result and preserves head/tail excerpt and recallSession', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(TEST_MODEL, analyzeTaskPrompt('inspect then run failing build'), diy, 'pi-sovereign');
    const workspace = makeWorkspace({ 'small.txt': 'SMALL_NOTE '.repeat(220) });
    const headMarker = 'MULTI_ERR_HEAD: ReferenceError in loop.ts:88 ';
    const tailMarker = ' MULTI_ERR_TAIL: build exited with code 2';
    const hugeFailedLog = `${headMarker}${'MULTI_FAILED_NEEDLE_77 '.repeat(1050)}${tailMarker}`;
    const providerCharLimit = 16_000;
    const { requests, streamTurn } = makeScriptedStream([
      () => ({ toolCalls: [call('c1', 'read_file', { path: 'small.txt' })] }),
      () => ({ toolCalls: [call('err2', 'run_build', {})] }),
      (req) => (JSON.stringify(req.messages).length > providerCharLimit
        ? { ok: false, stopReason: 'error', errorMessage: '400 maximum context length exceeded' }
        : { text: 'unexpected' }),
      (req) => (JSON.stringify(req.messages).length > providerCharLimit
        ? { ok: false, stopReason: 'error', errorMessage: '400 maximum context length exceeded' }
        : { text: 'unexpected stage1 fit' }),
      (req) => {
        expect(JSON.stringify(req.messages).length).toBeLessThan(providerCharLimit);
        return { text: 'Recovered failed build output via stage 2.' };
      },
    ]);

    const result = await runAdaptiveAgentLoop({
      sessionId: 'ovf-multi-stage2-failed',
      prompt: 'inspect then run failing build',
      model: TEST_MODEL,
      decision,
      workspace,
      diy,
      streamTurn,
      contextPolicy: { thresholdPct: 0 },
      extraTools: [{ name: 'run_build', description: 'run build', inputSchema: { type: 'object', properties: {} } }],
      extraToolExecutor: async () => ({ ok: false, content: hugeFailedLog }),
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(5);
    expect(result.compactionsTriggered).toBe(1);
    const stage2Msgs = requests[4]!.messages;
    const folded = stage2Msgs.find((m) => m.role === 'tool_result');
    expect(folded).toMatchObject({ role: 'tool_result', toolCallId: 'err2', toolName: 'run_build', isError: true });
    expect(folded?.content).toContain('[Folded failed tool_result]');
    expect(folded?.content).toContain(headMarker.trim());
    expect(folded?.content).toContain(tailMarker.trim());
    expect(seedPriorMessages(result.entries).slice(0, -1)).toEqual(stage2Msgs);

    const recalled = recallSession(result.entries, result.entries.at(-1)!.id, 'MULTI_FAILED_NEEDLE_77');
    expect(recalled).toHaveLength(1);
    expect(recalled[0]?.tool).toBe('run_build');
  });

  it('completes normal multi-turn overflow in one retry without folding the unread latest batch', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(TEST_MODEL, analyzeTaskPrompt('read old log then check latest note'), diy, 'pi-sovereign');
    const latestUnread = `LATEST_UNREAD_MARKER ${'detail '.repeat(55)}`;
    const workspace = makeWorkspace({
      'old-big.log': 'OLD_HISTORY_LINE '.repeat(1200),
      'latest.txt': latestUnread,
    });
    const providerCharLimit = 16_000;
    const { requests, streamTurn } = makeScriptedStream([
      () => ({ toolCalls: [call('c1', 'read_file', { path: 'old-big.log' })] }),
      () => ({ toolCalls: [call('c2', 'read_file', { path: 'latest.txt' })] }),
      (req) => (JSON.stringify(req.messages).length > providerCharLimit
        ? { ok: false, stopReason: 'error', errorMessage: 'HTTP 400 context_length_exceeded' }
        : { text: 'unexpected' }),
      (req) => {
        expect(JSON.stringify(req.messages).length).toBeLessThan(providerCharLimit);
        return { text: 'Read latest.txt intact on stage 1.' };
      },
    ]);

    const result = await runAdaptiveAgentLoop({
      sessionId: 'ovf-multi-stage1-only',
      prompt: 'read old log then check latest note',
      model: TEST_MODEL,
      decision,
      workspace,
      diy,
      streamTurn,
      contextPolicy: { thresholdPct: 0 },
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(4);
    expect(result.compactionsTriggered).toBe(1);
    const retryTool = requests[3]!.messages.find((m) => m.role === 'tool_result');
    expect(retryTool?.toolCallId).toBe('c2');
    expect(retryTool?.content).toContain('LATEST_UNREAD_MARKER');
    expect(retryTool?.content).not.toContain('[Folded ');
    expect(result.entries.filter((e) => e.kind === 'context_edit')).toHaveLength(0);
  });

  it('rolls back with zero commits when stage 2 also overflows, and ignores forceFoldAllToolResults on non-overflow triggers', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(TEST_MODEL, analyzeTaskPrompt('inspect small then huge file'), diy, 'pi-sovereign');
    const workspace = makeWorkspace({
      'small.txt': 'SMALL_FILE_BODY '.repeat(150),
      'huge.log': 'HUGE_DATA '.repeat(2600),
    });
    const { requests, streamTurn } = makeScriptedStream([
      () => ({ toolCalls: [call('c1', 'read_file', { path: 'small.txt' })] }),
      () => ({ toolCalls: [call('c2', 'read_file', { path: 'huge.log' })] }),
      () => ({ ok: false, stopReason: 'error', errorMessage: 'HTTP 400 context_length_exceeded' }),
      () => ({ ok: false, stopReason: 'error', errorMessage: 'HTTP 400 context_length_exceeded' }),
      () => ({ ok: false, stopReason: 'error', errorMessage: 'HTTP 400 context_length_exceeded' }),
    ]);

    const failed = await runAdaptiveAgentLoop({
      sessionId: 'ovf-multi-stage2-rollback',
      prompt: 'inspect small then huge file',
      model: TEST_MODEL,
      decision,
      workspace,
      diy,
      streamTurn,
      contextPolicy: { thresholdPct: 0 },
    });

    expect(failed.ok).toBe(false);
    expect(requests).toHaveLength(5);
    expect(failed.compactionsTriggered).toBe(0);
    expect(failed.entries.filter((e) => e.kind === 'compaction' || e.kind === 'context_edit')).toHaveLength(0);

    const shot = { mediaType: 'image/png' as const, dataBase64: 'AAAA', name: 'shot.png' };
    const entries: SessionTreeEntry[] = [
      mk('u1', null, 'user', 'turn 1'),
      mk('a1', 'u1', 'assistant', 'step 1', { toolCalls: [call('k1', 'read_file')] }),
      mk('t1', 'a1', 'tool_result', 'old '.repeat(200), { toolCallId: 'k1', toolName: 'read_file' }),
      mk('a2', 't1', 'assistant', 'step 2', { toolCalls: [call('k2', 'desktop_screenshot')] }),
      mk('t2', 'a2', 'tool_result', 'ok', { toolCallId: 'k2', toolName: 'desktop_screenshot', images: [shot] }),
    ];
    for (const [trigger, foldOnly] of [
      ['threshold', false],
      ['manual', false],
      ['model-self-checkpoint', false],
      ['overflow-recovery', true],
    ] as const) {
      const staged = prepareCheckpoint({
        request: { trigger, summary: 'Context limit', goal: 'fix', keepRecentTurns: 1, foldOnly, forceFoldAllToolResults: true },
        entries,
        leaf: 't2',
        messages: messagesFromProjection(entries),
        system: ['sys'],
        protocol: 'anthropic-messages',
        currentPromptId: 'u1',
        currentPrompt: 'fix',
        readFiles: new Set(),
        modifiedFiles: [],
        todos: [],
        constraints: [],
      });
      expect(staged.projected.find((m) => m.role === 'tool_result' && m.toolCallId === 'k2')?.images).toHaveLength(1);
    }
  });
});
