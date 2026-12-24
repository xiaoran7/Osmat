import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  SessionTreeEntry,
  WireStreamFn,
  WireTokenUsage,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  SessionPromptCache,
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';
import { prepareCheckpoint } from '../src/agent-context.js';

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 98,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  preferredWireApi: 'anthropic-messages',
  modalities: { input: ['text', 'image'], output: ['text'] },
};

function makeDiy(overrides: Partial<OsmatDiyProfile> = {}): OsmatDiyProfile {
  return {
    profileName: 'Test',
    selfHostedSiteUrl: 'https://osmat.example.test',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'https://api.example.test',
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

function createMemoryWorkspace(initialFiles: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const workspace: WorkspaceOperations = {
    rootDir: '/mem-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({ path, sizeBytes: text.length }));
    },
    async readFile(req) {
      const content = files.get(req.path);
      if (content === undefined) return { ok: false, path: req.path, content: '', totalLines: 0, truncated: false, notFound: true, error: 'not found' };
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
  return { workspace, files };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, inputJson: JSON.stringify(input), input };
}

function createScriptedStream(
  steps: Array<(req: WireTurnRequest) => Partial<WireTurnResult>>,
): { streamTurn: WireStreamFn; requests: WireTurnRequest[] } {
  const requests: WireTurnRequest[] = [];
  let idx = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    const fn = steps[idx++];
    if (!fn) throw new Error(`Unexpected wire turn #${idx}`);
    const out = fn(req);
    return {
      ok: out.ok ?? true,
      protocolUsed: out.protocolUsed ?? FRONTIER_MODEL.preferredWireApi,
      stopReason: out.stopReason ?? (out.toolCalls?.length ? 'tool_use' : 'end_turn'),
      text: out.text ?? '',
      thinking: out.thinking ?? '',
      ...(out.thinkingBlocks ? { thinkingBlocks: out.thinkingBlocks } : {}),
      toolCalls: out.toolCalls ?? [],
      resolvedModel: out.resolvedModel ?? FRONTIER_MODEL.id,
      resolvedProvider: out.resolvedProvider ?? FRONTIER_MODEL.provider,
      ttftMs: out.ttftMs ?? 2,
      usage: out.usage ?? { inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...(out.errorMessage ? { errorMessage: out.errorMessage } : {}),
    };
  };
  return { streamTurn, requests };
}

describe('@osmat/harness — Bounded Prefetch Drain (#43), Usage Separation (#82) & Transactional Compaction (#89)', () => {
  it('#43 F1 & F4: mid-turn steer drains prefetched sibling subagent before turn 2, distinguishes branch states, and preserves sibling usage', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Parallel subagents with steer', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();
    const steerQueue: string[] = [];
    const toolEndEvents: Array<{ id: string; preview: string }> = [];
    let sibling2Done = false;
    let sibling2FinishedBeforeTurn2 = false;
    let parentTurn = 0;

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-f1-f4',
      prompt: 'Delegate two parallel readonly subagents then write summary',
      model: FRONTIER_MODEL, decision, diy, workspace,
      hostHandlers: { drainSteerMessages: () => steerQueue.splice(0).map((content) => ({ role: 'user', content })) },
      onLoopEvent: (ev) => {
        if (ev.type === 'tool_end') toolEndEvents.push({ id: ev.toolCallId, preview: ev.outputPreview });
      },
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          const isSub2 = req.messages.some((m) => m.content.includes('Task B'));
          if (isSub2) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 35);
              req.signal?.addEventListener('abort', () => { clearTimeout(t); setTimeout(resolve, 15); }, { once: true });
            });
            sibling2Done = true;
            return {
              ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Sub2 partial', thinking: '', toolCalls: [],
              resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
              usage: { inputTokens: 500, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 },
            };
          }
          steerQueue.push('Stop sibling B and switch focus now');
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Sub1 done', thinking: '', toolCalls: [],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [
              makeCall('sub1', 'delegate_subagent', { role: 'ExplorerA', task: 'Task A', readonly: true }),
              makeCall('sub2', 'delegate_subagent', { role: 'ExplorerB', task: 'Task B', readonly: true }),
              makeCall('w3', 'write_file', { path: 'never.ts', content: 'unused' }),
            ],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 60, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        sibling2FinishedBeforeTurn2 = sibling2Done;
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Redirected after steer.', thinking: '', toolCalls: [],
          resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
          usage: { inputTokens: 60, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    expect(res.ok).toBe(true);
    expect(sibling2FinishedBeforeTurn2).toBe(true);
    expect(res.totalUsage.inputTokens).toBe(720);
    expect(res.totalUsage.outputTokens).toBe(130);
    expect(res.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'sub2')?.content).toContain('prefetched branch cancelled in-flight');
    expect(res.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'w3')?.content).toContain('never started');
    expect(toolEndEvents.find((e) => e.id === 'sub2')?.preview).toContain('prefetched branch cancelled in-flight');
    expect(toolEndEvents.find((e) => e.id === 'w3')?.preview).toContain('never started');
  });

  it('#43 F2/F3 & timeout bound: parent abort and approval pause drain prefetched branches before returning or emitting run_done', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Abort parallel batch', 'desktop'), diy, 'pi-sovereign');

    // Parent abort drains slow prefetched read_file
    const acRead = new AbortController();
    let slowReadStarted = false;
    let slowReadActive = false;
    const { workspace: baseWs } = createMemoryWorkspace({ 'fast.ts': 'fast', 'slow.ts': 'slow' });
    const abortWorkspace: WorkspaceOperations = {
      ...baseWs,
      async readFile(req) {
        if (req.path === 'slow.ts') {
          slowReadStarted = true;
          slowReadActive = true;
          await new Promise((r) => setTimeout(r, 25));
          slowReadActive = false;
          return baseWs.readFile(req);
        }
        await Promise.resolve();
        acRead.abort();
        return baseWs.readFile(req);
      },
    };
    const readRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-f3', prompt: 'Read fast and slow files',
      model: FRONTIER_MODEL, decision, diy, workspace: abortWorkspace, signal: acRead.signal,
      streamTurn: createScriptedStream([
        () => ({ toolCalls: [makeCall('r1', 'read_file', { path: 'fast.ts' }), makeCall('r2', 'read_file', { path: 'slow.ts' })] }),
      ]).streamTurn,
    });
    expect(readRes.ok).toBe(false);
    expect(slowReadStarted).toBe(true);
    expect(slowReadActive).toBe(false);

    // Non-cooperative prefetched tool is bounded by prefetchDrainTimeoutMs
    const acHung = new AbortController();
    const hungWorkspace: WorkspaceOperations = {
      ...baseWs,
      async readFile(req) {
        if (req.path === 'hung.ts') return new Promise(() => {});
        await Promise.resolve();
        acHung.abort();
        return baseWs.readFile(req);
      },
    };
    const t0 = performance.now();
    const hungRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-timeout', prompt: 'Read ok and hung',
      model: FRONTIER_MODEL, decision, diy, workspace: hungWorkspace, signal: acHung.signal,
      prefetchDrainTimeoutMs: 40,
      streamTurn: createScriptedStream([
        () => ({ toolCalls: [makeCall('h1', 'read_file', { path: 'fast.ts' }), makeCall('h2', 'read_file', { path: 'hung.ts' })] }),
      ]).streamTurn,
    });
    const elapsedMs = performance.now() - t0;
    expect(hungRes.ok).toBe(false);
    expect(elapsedMs).toBeGreaterThanOrEqual(30);
    expect(elapsedMs).toBeLessThan(220);

    // Approval pause skips trailing never-started tools cleanly and emits run_done with lastTurnUsage
    const pauseToolEnds: Array<{ id: string; preview: string }> = [];
    let pauseRunDoneEvent: Extract<RunStreamSseEvent, { type: 'run_done' }> | undefined;
    const pauseRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-pause-drain', prompt: 'Act on phone then read file',
      model: FRONTIER_MODEL, decision, diy, workspace: baseWs,
      hostCapabilities: { platform: 'windows', workspaceRoot: baseWs.rootDir, adbDevicesCount: 1 },
      onLoopEvent: (ev) => {
        if (ev.type === 'tool_end') pauseToolEnds.push({ id: ev.toolCallId, preview: ev.outputPreview });
        if (ev.type === 'run_done') pauseRunDoneEvent = ev;
      },
      streamTurn: createScriptedStream([
        () => ({
          toolCalls: [
            makeCall('pa', 'phone_screen_act', { actions: ['tap(1)'] }),
            makeCall('r_after', 'read_file', { path: 'fast.ts' }),
          ],
          usage: { inputTokens: 70, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      ]).streamTurn,
      hostHandlers: {
        phoneScreenAct: async () => ({ ok: false, cashierBlocked: true, code: 'CASHIER_HARD_FENCE_BLOCKED', hint: 'Payment screen' }),
      },
    });
    expect(pauseRes.pausedForApproval?.code).toBe('CASHIER_HARD_FENCE_BLOCKED');
    expect(pauseToolEnds.find((e) => e.id === 'r_after')?.preview).toContain('never started');
    expect(pauseRunDoneEvent?.usage.inputTokens).toBe(70);
    expect(pauseRunDoneEvent?.lastTurnUsage?.inputTokens).toBe(70);
  });

  it('#82: emits compaction metadata+edits, separates lastTurnUsage (skipping all-zero turns), and omits lastTurnUsage on /compact', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Read large file and checkpoint', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'big.ts': 'const line = "payload";\n'.repeat(220) });
    const events: RunStreamSseEvent[] = [];

    const { streamTurn } = createScriptedStream([
      () => ({
        toolCalls: [makeCall('tc_read', 'read_file', { path: 'big.ts' })],
        usage: { inputTokens: 1200, outputTokens: 100, cacheInputTokens: 2000, cacheReadTokens: 800, cacheWriteTokens: 0 },
      }),
      () => ({
        toolCalls: [makeCall('tc_cp', 'context_checkpoint', { action: 'fold_outputs', summary: 'Folded big.ts read', keepRecentTurns: 1 })],
        usage: { inputTokens: 1400, outputTokens: 120, cacheInputTokens: 4800, cacheReadTokens: 3200, cacheWriteTokens: 200 },
      }),
      () => ({
        text: 'Done with folded context.',
        // All-zero turn usage must not overwrite lastTurnUsage from previous reported turn
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false },
      }),
    ]);

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-ctx-usage-01', prompt: 'Inspect big.ts and fold it',
      model: FRONTIER_MODEL, decision, diy, streamTurn, workspace,
      onLoopEvent: (ev) => events.push(ev),
    });
    expect(res.ok).toBe(true);

    const compactEv = events.find((e): e is Extract<RunStreamSseEvent, { type: 'compaction_done' }> => e.type === 'compaction_done');
    expect(compactEv?.compaction?.tokensAfter).toBe(compactEv?.tokensAfter);
    expect(compactEv?.edits?.some((edit) => edit.action === 'fold')).toBe(true);

    const doneEv = events.find((e): e is Extract<RunStreamSseEvent, { type: 'run_done' }> => e.type === 'run_done');
    expect(doneEv?.turnsExecuted).toBe(3);
    expect(doneEv?.usage.inputTokens).toBe(2600);
    expect(doneEv?.usage.cacheInputTokens).toBe(6800);
    expect(doneEv?.lastTurnUsage).toEqual({
      inputTokens: 1400, outputTokens: 120, cacheInputTokens: 4800, cacheReadTokens: 3200, cacheWriteTokens: 200,
    });

    // Manual /compact has turnsExecuted === 0 and must omit lastTurnUsage
    const compactEvents: RunStreamSseEvent[] = [];
    const manualRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-ctx-usage-01', prompt: '/compact keep summary',
      model: FRONTIER_MODEL, decision, diy, priorEntries: res.entries,
      activeLeafId: res.entries.at(-1)?.id ?? null,
      streamTurn: async () => { throw new Error('Manual compact must not call model'); },
      workspace, onLoopEvent: (ev) => compactEvents.push(ev),
    });
    expect(manualRes.ok).toBe(true);
    const manualDone = compactEvents.find((e): e is Extract<RunStreamSseEvent, { type: 'run_done' }> => e.type === 'run_done');
    expect(manualDone?.turnsExecuted).toBe(0);
    expect(manualDone?.lastTurnUsage).toBeUndefined();
  });

  it('#89: enforces unified savings guard, meta-turn isolation across double /compact, transactional overflow rollback, and 2-recovery cap', async () => {
    const diy = makeDiy({ compactionThresholdPct: 0 });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('refactor auth', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'README.md': 'short readme\n' });
    const promptCache = new SessionPromptCache();

    // Short session /compact skips commit without error or cache eviction
    const base = await runAdaptiveAgentLoop({
      prompt: 'Inspect README briefly', sessionId: 'sess-short-guard', model: FRONTIER_MODEL, decision, diy,
      promptCache, workspace, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: createScriptedStream([() => ({ text: 'Looks short.' })]).streamTurn,
    });
    const events: string[] = [];
    const manualSkip = await runAdaptiveAgentLoop({
      prompt: '/compact keep brief', sessionId: 'sess-short-guard', model: FRONTIER_MODEL, decision, diy,
      promptCache, workspace, priorEntries: base.entries, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      onLoopEvent: (ev) => events.push(ev.type),
      streamTurn: createScriptedStream([]).streamTurn,
    });
    expect(manualSkip.ok).toBe(true);
    expect(manualSkip.compactionsTriggered).toBe(0);
    expect(manualSkip.entries.some((e) => e.kind === 'compaction' || e.kind === 'context_edit')).toBe(false);
    expect(manualSkip.entries.at(-1)?.content).toContain('已跳过上下文压缩');
    expect(events).not.toContain('compaction_done');
    expect(promptCache.get('sess-short-guard')).toBeDefined();

    // model-self-checkpoint also skips when tokensAfter >= tokensBefore
    const selfRes = await runAdaptiveAgentLoop({
      prompt: 'tiny self checkpoint', sessionId: 'sess-self-guard', model: FRONTIER_MODEL, decision, diy,
      workspace, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: createScriptedStream([
        () => ({ toolCalls: [makeCall('cp1', 'context_checkpoint', { action: 'fold_outputs', summary: 'nothing large' })] }),
        () => ({ text: 'Done.' }),
      ]).streamTurn,
    });
    expect(selfRes.compactionsTriggered).toBe(0);

    // Double /compact preserves primary goal and recent turns while excluding meta entries
    const longPrior: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Primary Goal: Harden auth verification ' + 'ctx '.repeat(70) },
      { id: 'a1', parentId: 'u1', timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Baseline ' + 'audit '.repeat(80) },
      { id: 'u2', parentId: 'a1', timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Follow-up task 2' },
      { id: 'a2', parentId: 'u2', timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Stage 2 ' + 'detail '.repeat(80) },
      { id: 'u3', parentId: 'a2', timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Follow-up task 3' },
      { id: 'a3', parentId: 'u3', timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Stage 3 done' },
    ];
    const c1 = await runAdaptiveAgentLoop({
      sessionId: 'sess-double', prompt: '/compact keep auth edge cases', model: FRONTIER_MODEL, decision, diy,
      workspace, priorEntries: longPrior, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: createScriptedStream([]).streamTurn,
    });
    const c2 = await runAdaptiveAgentLoop({
      sessionId: 'sess-double', prompt: '/compact second pass focus', model: FRONTIER_MODEL, decision, diy,
      workspace, priorEntries: c1.entries, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: createScriptedStream([]).streamTurn,
    });
    expect(c1.compactionsTriggered).toBe(1);
    expect(c2.compactionsTriggered).toBe(0);
    const cold = createScriptedStream([() => ({ text: 'Resumed.' })]);
    await runAdaptiveAgentLoop({
      sessionId: 'sess-double', prompt: 'Resume', model: FRONTIER_MODEL, decision, diy,
      workspace, priorEntries: c2.entries, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: cold.streamTurn,
    });
    const coldMsgs = cold.requests[0]!.messages;
    expect(coldMsgs[0]?.content).toContain('Goal: Primary Goal: Harden auth verification');
    expect(coldMsgs[0]?.content).toContain('Focus: keep auth edge cases');
    const keptText = JSON.stringify(coldMsgs.slice(1));
    expect(keptText).toContain('Follow-up task 2');
    expect(keptText).toContain('Follow-up task 3');
    expect(keptText).not.toContain('/compact');
    expect(keptText).not.toContain('Manual Compaction');

    // Transactional overflow recovery: retry failure persists 0 compaction/context_edit entries
    const ovfPrior: SessionTreeEntry[] = [
      { id: 'ov-u1', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Primary Goal: Large log ' + 'X'.repeat(4000) },
      { id: 'ov-a1', parentId: 'ov-u1', timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Analysis ' + 'Y'.repeat(4000) },
    ];
    const zeroUsage: WireTokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let failCalls = 0;
    const failRes = await runAdaptiveAgentLoop({
      prompt: 'Trigger overflow failure', sessionId: 'sess-ovf-fail', model: FRONTIER_MODEL, decision, diy,
      priorEntries: ovfPrior, workspace, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: async () => {
        failCalls += 1;
        return {
          ok: false, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'error', text: '', thinking: '',
          toolCalls: [], resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
          usage: zeroUsage, errorMessage: '400 maximum context length exceeded',
        };
      },
    });
    expect(failRes.ok).toBe(false);
    expect(failCalls).toBe(2);
    expect(failRes.compactionsTriggered).toBe(0);
    expect(failRes.entries.filter((e) => e.kind === 'compaction' || e.kind === 'context_edit')).toHaveLength(0);

    // Long multi-turn run allows up to 2 overflow recoveries, stopping on 3rd overflow even when compressible history exists
    const bigWs = createMemoryWorkspace({
      'huge1.txt': 'A'.repeat(4500),
      'small1.txt': 'ok1',
      'huge2.txt': 'B'.repeat(4500),
      'small2.txt': 'ok2',
    }).workspace;
    let capCalls = 0;
    const capRes = await runAdaptiveAgentLoop({
      prompt: 'Trigger 2 recoveries then cap', sessionId: 'sess-ovf-cap2', model: FRONTIER_MODEL, decision, diy,
      priorEntries: ovfPrior, workspace: bigWs, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: async () => {
        capCalls += 1;
        if (capCalls === 1 || capCalls === 4 || capCalls === 7) {
          return {
            ok: false, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'error', text: '', thinking: '',
            toolCalls: [], resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
            usage: zeroUsage, errorMessage: '400 maximum context length exceeded',
          };
        }
        const pathByCall: Record<number, string> = { 2: 'huge1.txt', 3: 'small1.txt', 5: 'huge2.txt', 6: 'small2.txt' };
        return {
          ok: true, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'tool_use', text: '', thinking: '',
          toolCalls: [makeCall(`r_${capCalls}`, 'read_file', { path: pathByCall[capCalls]! })],
          resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
          usage: { inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    expect(capRes.ok).toBe(false);
    expect(capCalls).toBe(7); // T1 fail+retry(1), T2 ok, T3 fail+retry(2), T4 ok, T5 fail (cap=2 reached, no 3rd retry)
    expect(capRes.compactionsTriggered).toBe(2);
  });

  it('prepareCheckpoint honors pc_control reset: true cursor and retains up to 8 prioritized concurrent sessions', () => {
    const mkEntry = (id: string, parentId: string | null, kind: SessionTreeEntry['kind'], content: string, toolName?: string): SessionTreeEntry => ({
      id, parentId, timestamp: '2026-12-23T00:00:00Z', kind, harnessMode: 'pi-sovereign', content, ...(toolName ? { toolName } : {}),
    });
    const resetEntries: SessionTreeEntry[] = [
      mkEntry('u1', null, 'user', 'delegate pc task'),
      mkEntry('t1', 'u1', 'tool_result', JSON.stringify({ ok: true, data: { runnerId: 'pc-1', hubSessionId: 'hub-r', cursor: 20, state: 'running' } }), 'pc_control'),
      mkEntry('t2', 't1', 'tool_result', JSON.stringify({ ok: true, data: { runnerId: 'pc-1', hubSessionId: 'hub-r', cursor: 3, reset: true, state: 'running' } }), 'pc_control'),
    ];
    const cpReset = prepareCheckpoint({
      request: { trigger: 'manual', summary: 'post-reset', goal: 'delegate pc task', keepRecentTurns: 1 },
      entries: resetEntries, leaf: 't2', messages: [{ role: 'user', content: 'delegate pc task' }],
      system: ['sys'], protocol: 'openai-chat', currentPromptId: 'u1', currentPrompt: 'delegate pc task',
      readFiles: new Set(), modifiedFiles: [], todos: [], constraints: [],
    });
    expect(cpReset.summary).toContain('"hubSessionId":"hub-r"');
    expect(cpReset.summary).toContain('"after":3');
    expect(cpReset.summary).not.toContain('"after":20');

    // 10 concurrent sessions: 2 older active (1 unresolved commandId, 1 running) + 8 newer idle -> retain both active + 6 newest idle (cap 8)
    const multiEntries: SessionTreeEntry[] = [mkEntry('u0', null, 'user', 'track many sessions')];
    let prevId = 'u0';
    for (let i = 1; i <= 10; i++) {
      const data = i === 1
        ? { runnerId: 'pc-1', hubSessionId: 'hub-1', cursor: 10, commandId: 'cmd-pending', status: 'queued', state: 'idle' }
        : i === 2
          ? { runnerId: 'pc-1', hubSessionId: 'hub-2', cursor: 12, state: 'running' }
          : { runnerId: 'pc-1', hubSessionId: `hub-${i}`, cursor: 10 + i, state: 'idle' };
      const id = `m${i}`;
      multiEntries.push(mkEntry(id, prevId, 'tool_result', JSON.stringify({ ok: true, data }), 'pc_control'));
      prevId = id;
    }
    const cpMulti = prepareCheckpoint({
      request: { trigger: 'manual', summary: 'multi', goal: 'track many sessions', keepRecentTurns: 1 },
      entries: multiEntries, leaf: prevId, messages: [{ role: 'user', content: 'track many sessions' }],
      system: ['sys'], protocol: 'openai-chat', currentPromptId: 'u0', currentPrompt: 'track many sessions',
      readFiles: new Set(), modifiedFiles: [], todos: [], constraints: [],
    });
    const noteLines = cpMulti.summary.split('\n').filter((line) => line.startsWith('pc_control read_session: '));
    expect(noteLines).toHaveLength(8);
    const hubs = noteLines.map((line) => JSON.parse(line.slice('pc_control read_session: '.length)).hubSessionId);
    expect(hubs).toContain('hub-1');
    expect(hubs).toContain('hub-2');
    expect(hubs).toContain('hub-10');
    expect(hubs).toContain('hub-5');
    expect(hubs).not.toContain('hub-3');
    expect(hubs).not.toContain('hub-4');
  });
});

describe('@osmat/harness — Claim-Receipt Full-Branch Scan & Subagent diffStat', () => {
  it('blocks unverified completion after writable delegate_subagent edit and aggregates child diffStat', async () => {
    const diy = makeDiy({ forcedGuards: ['claim-receipt-verifier'] });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Delegate edit and verify', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();
    let parentTurn = 0;
    let subTurn = 0;

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-parent-diffstat',
      prompt: 'Delegate creating src/feature.ts',
      model: FRONTIER_MODEL, decision, diy, workspace,
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          subTurn += 1;
          if (subTurn === 1) {
            return {
              ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
              toolCalls: [makeCall('sub_w1', 'write_file', { path: 'src/feature.ts', content: 'export const a = 1;\nexport const b = 2;\n' })],
              resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
              usage: { inputTokens: 40, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
            };
          }
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Wrote src/feature.ts.', thinking: '', toolCalls: [],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 40, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [makeCall('del_1', 'delegate_subagent', { role: 'Implementer', task: 'Create src/feature.ts', readonly: false })],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 50, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        if (parentTurn === 2) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Fix complete.', thinking: '', toolCalls: [],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 50, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        if (parentTurn === 3) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [makeCall('chk_1', 'exec_shell', { command: 'npm test' })],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 50, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Done! All tests pass.', thinking: '', toolCalls: [],
          resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
          usage: { inputTokens: 50, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    const subToolResult = res.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'del_1');
    expect(subToolResult?.diffStat).toEqual({ additions: 2, deletions: 0 });
    expect(res.guardsTriggered).toContain('claim-receipt-verifier');
    const checkedAssistants = res.entries.filter((e) => e.kind === 'assistant' && e.receiptCheck);
    expect(checkedAssistants[0]?.receiptCheck?.passed).toBe(false);
    expect(checkedAssistants[checkedAssistants.length - 1]?.receiptCheck?.passed).toBe(true);
  });

  it('attaches diffStat and blocks completion even when a writable subagent fails mid-run after writing', async () => {
    const diy = makeDiy({ forcedGuards: ['claim-receipt-verifier'] });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Delegate partial write', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();
    let parentTurn = 0;
    let subTurn = 0;

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-parent-partial-fail',
      prompt: 'Delegate creating src/partial.ts',
      model: FRONTIER_MODEL, decision, diy, workspace,
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          subTurn += 1;
          if (subTurn === 1) {
            return {
              ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
              toolCalls: [makeCall('sub_pf1', 'write_file', { path: 'src/partial.ts', content: 'export const partial = true;\n' })],
              resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
              usage: { inputTokens: 40, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
            };
          }
          return {
            ok: false, protocolUsed: 'anthropic-messages', stopReason: 'error', text: '', thinking: '', toolCalls: [],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            errorMessage: 'upstream subagent stream error',
          };
        }
        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [makeCall('del_fail', 'delegate_subagent', { role: 'Implementer', task: 'Create src/partial.ts', readonly: false })],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 50, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Fix complete.', thinking: '', toolCalls: [],
          resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
          usage: { inputTokens: 50, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    const subToolResult = res.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'del_fail');
    expect(subToolResult?.toolStatus).toBe('failed');
    expect(subToolResult?.diffStat).toEqual({ additions: 1, deletions: 0 });
    expect(res.guardsTriggered).toContain('claim-receipt-verifier');
    const checkedAssistant = res.entries.find((e) => e.kind === 'assistant' && e.receiptCheck);
    expect(checkedAssistant?.receiptCheck?.passed).toBe(false);
  });

  it('emits no diffStat for read-only delegate_subagent and avoids false blocks', async () => {
    const diy = makeDiy({ forcedGuards: ['claim-receipt-verifier'] });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Readonly inspection', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'README.md': '# Demo\n' });
    let parentTurn = 0;

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-parent-readonly',
      prompt: 'Inspect README via readonly subagent',
      model: FRONTIER_MODEL, decision, diy, workspace,
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'README inspected.', thinking: '', toolCalls: [],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 30, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [makeCall('del_ro', 'delegate_subagent', { role: 'Explorer', task: 'Read README.md', readonly: true })],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
            usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', text: 'Fix complete.', thinking: '', toolCalls: [],
          resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 1,
          usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    const subToolResult = res.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'del_ro');
    expect(subToolResult?.diffStat).toBeUndefined();
    expect(res.guardsTriggered).not.toContain('claim-receipt-verifier');
    const lastAssistant = [...res.entries].reverse().find((e) => e.kind === 'assistant');
    expect(lastAssistant?.receiptCheck?.claimDetected).toBe(true);
    expect(lastAssistant?.receiptCheck?.passed).toBe(true);
  });

  it('scans full active branch across compaction for both pre-compaction edits and passing verifications while isolating sibling branches', async () => {
    const diy = makeDiy({ forcedGuards: ['claim-receipt-verifier'] });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Post-compaction claim checks', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();

    // Case 1: Pre-compaction write_file without verification still blocks completion after compaction drops it from activeEntries
    const unverifiedPrior: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Edit src/app.ts' },
      { id: 'tc1', parentId: 'u1', timestamp: '', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'w1', toolName: 'write_file', toolInput: { path: 'src/app.ts' }, toolStatus: 'completed' },
      { id: 'tr1', parentId: 'tc1', timestamp: '', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'w1', toolName: 'write_file', toolStatus: 'completed', diffStat: { additions: 3, deletions: 0 }, content: '{"ok":true}' },
      { id: 'u2', parentId: 'tr1', timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Continue' },
      { id: 'cmp1', parentId: 'u2', timestamp: '', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Compacted summary', compaction: { firstKeptEntryId: 'u2', tokensBefore: 5000, summary: 'Compacted summary', preservedGoals: [], readFiles: [], modifiedFiles: ['src/app.ts'] } },
    ];
    const unverifiedRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-pre-cmp-edit', prompt: 'Summarize completion', model: FRONTIER_MODEL, decision, diy, workspace,
      priorEntries: unverifiedPrior, activeLeafId: 'cmp1',
      streamTurn: createScriptedStream([
        () => ({ text: 'Fix complete.' }),
        () => ({ toolCalls: [makeCall('v1', 'exec_shell', { command: 'npm test' })] }),
        () => ({ text: 'Verified and all tests pass.' }),
      ]).streamTurn,
    });
    expect(unverifiedRes.guardsTriggered).toContain('claim-receipt-verifier');
    const unverifiedAssistants = unverifiedRes.entries.filter((e) => e.kind === 'assistant');
    expect(unverifiedAssistants[0]?.receiptCheck?.passed).toBe(false);
    expect(unverifiedAssistants[unverifiedAssistants.length - 1]?.receiptCheck?.passed).toBe(true);

    // Case 2: Pre-compaction passing exec_shell verification remains valid after compaction
    const verifiedPrior: SessionTreeEntry[] = [
      { id: 'vu1', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Edit and test src/app.ts' },
      { id: 'vtc1', parentId: 'vu1', timestamp: '', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'vw1', toolName: 'write_file', toolInput: { path: 'src/app.ts' }, toolStatus: 'completed' },
      { id: 'vtr1', parentId: 'vtc1', timestamp: '', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'vw1', toolName: 'write_file', toolStatus: 'completed', diffStat: { additions: 3, deletions: 0 }, content: '{"ok":true}' },
      { id: 'vtc2', parentId: 'vtr1', timestamp: '', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'vs1', toolName: 'exec_shell', toolInput: { command: 'npm test' }, toolStatus: 'completed' },
      { id: 'vtr2', parentId: 'vtc2', timestamp: '', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'vs1', toolName: 'exec_shell', toolStatus: 'completed', content: '{"ok":true,"exitCode":0,"stdout":"ok"}' },
      { id: 'vu2', parentId: 'vtr2', timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Wrap up' },
      { id: 'vcmp1', parentId: 'vu2', timestamp: '', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Compacted summary', compaction: { firstKeptEntryId: 'vu2', tokensBefore: 5000, summary: 'Compacted summary', preservedGoals: [], readFiles: [], modifiedFiles: ['src/app.ts'] } },
    ];
    const verifiedRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-pre-cmp-verify', prompt: 'Give final status', model: FRONTIER_MODEL, decision, diy, workspace,
      priorEntries: verifiedPrior, activeLeafId: 'vcmp1',
      streamTurn: createScriptedStream([
        () => ({ text: 'Done! All tests pass.' }),
      ]).streamTurn,
    });
    expect(verifiedRes.guardsTriggered).not.toContain('claim-receipt-verifier');
    const verifiedAssistant = verifiedRes.entries.find((e) => e.kind === 'assistant');
    expect(verifiedAssistant?.receiptCheck?.passed).toBe(true);
    expect(verifiedAssistant?.receiptCheck?.lastVerifyExitCode).toBe(0);

    // Case 3: Sibling branch isolation — unverified edit on sibling branch does not block active clean branch
    const siblingPrior: SessionTreeEntry[] = [
      { id: 'root', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Start' },
      { id: 'sib_tc', parentId: 'root', timestamp: '', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'sw1', toolName: 'write_file', toolInput: { path: 'src/other.ts' }, toolStatus: 'completed' },
      { id: 'sib_tr', parentId: 'sib_tc', timestamp: '', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'sw1', toolName: 'write_file', toolStatus: 'completed', diffStat: { additions: 5, deletions: 0 }, content: '{"ok":true}' },
      { id: 'clean_u', parentId: 'root', timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Answer question on clean branch' },
    ];
    const siblingRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-sibling-isolation', prompt: 'Confirm status', model: FRONTIER_MODEL, decision, diy, workspace,
      priorEntries: siblingPrior, activeLeafId: 'clean_u',
      streamTurn: createScriptedStream([
        () => ({ text: 'Fix complete.' }),
      ]).streamTurn,
    });
    expect(siblingRes.guardsTriggered).not.toContain('claim-receipt-verifier');
    expect(siblingRes.entries.find((e) => e.kind === 'assistant')?.receiptCheck?.claimDetected).toBe(true);
    expect(siblingRes.entries.find((e) => e.kind === 'assistant')?.receiptCheck?.passed).toBe(true);
  });

  it('falls back to latest complete signed assistant batch on Turn 2 overflow with failed tool steps', async () => {
    const diy = makeDiy({ compactionThresholdPct: 0 });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('debug build', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'last.txt': 'ok' });
    const signedBatch = [{ ...makeCall('r2', 'read_file', { path: 'last.txt' }), thoughtSignature: 'gemini-fb' }];
    const t2Stream = createScriptedStream([
      () => ({ toolCalls: [makeCall('e1', 'huge_fail', {})] }),
      () => ({ toolCalls: signedBatch, thinkingBlocks: [{ type: 'thinking', thinking: 'plan', signature: 'claude-fb' }] }),
      () => ({ ok: false, stopReason: 'error', errorMessage: '400 maximum context length exceeded' }),
      () => ({ text: 'recovered' }),
    ]);
    const t2Res = await runAdaptiveAgentLoop({
      sessionId: 'sess-t2-ovf', prompt: 'debug failing build', model: FRONTIER_MODEL, decision, workspace, diy,
      priorEntries: [
        { id: 'u1', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'hi' },
        { id: 'a1', parentId: 'u1', timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'hello' },
      ],
      contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 }, streamTurn: t2Stream.streamTurn,
      extraTools: [{ name: 'huge_fail', description: '', inputSchema: { type: 'object', properties: {} } }],
      extraToolExecutor: async () => ({ ok: false, content: 'ERR '.repeat(4000) }),
    });
    expect(t2Res.ok).toBe(true);
    expect(t2Res.compactionsTriggered).toBe(1);
    expect(t2Stream.requests[3]?.messages).toMatchObject([
      { role: 'user', content: expect.stringContaining('[Context Checkpoint Summary]') },
      { role: 'assistant', toolCalls: signedBatch, thinkingBlocks: [{ signature: 'claude-fb' }] },
      { role: 'tool_result', toolCallId: 'r2' },
    ]);
  });
});
