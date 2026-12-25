import { findFirstKeptEntryId, seedPriorMessages } from '../src/agent-loop-helpers.js';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations
} from '@osmat/protocol';
import {
  SessionPromptCache,
  analyzeTaskPrompt,
  buildHarnessToolSchemas,
  computeLineHash2,
  formatHashlines,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
  verifyAndApplyHashlineEdit
} from '../src/index.js';

/**
 * Unit tests for Real Multi-Turn Adaptive Agent Loop (`v0.4.0` M1).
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
  preferredWireApi: 'anthropic-messages'
};

const WEAK_MODEL: ModelDescriptor = {
  id: 'qwen-coder-flash-7b',
  displayName: 'Qwen Coder Flash 7B',
  provider: 'dashscope',
  tier: 'fast_weak',
  tierScore: 42,
  tierReasons: ['fast weak model'],
  contextWindow: 32_768,
  maxOutputTokens: 4_096,
  reasoning: false,
  supportedEfforts: ['none'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions'
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Tanner M1 Loop Test',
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
    enabledPlugins: ['magpie'],
    ...overrides
  };
}

function createMemoryWorkspace(seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
  const shellCalls: string[] = [];
  const editTokens: Array<string | undefined> = [];
  let tokSeq = 0;

  const workspace: WorkspaceOperations = {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-04T00:00:00.000Z',
        lineCount: text.split('\n').length
      }));
    },
    async readFile({ path, offsetLine = 1, limitLines = 200, withHashlines }) {
      const content = files.get(path);
      if (content === undefined) {
        return {
          ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0,
          truncated: false, lineEnding: 'LF', readToken: '', error: `ENOENT: "${path}"`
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
        ...(truncated ? { nextOffsetLine: startIdx + slice.length + 1 } : {}),
        lineEnding: content.includes('\r\n') ? 'CRLF' : 'LF', readToken: `rtok-${tokSeq}`,
        ...(withHashlines ? { hashlineFormatted: formatHashlines(path, joined).lines.map((l) => l.formatted).join('\n') } : {})
      };
    },
    async writeFile({ path, content }) {
      const existed = files.has(path);
      files.set(path, content);
      tokSeq += 1;
      const additions = content.split('\n').length;
      return {
        ok: true, path, bytesWritten: content.length, created: !existed, lineEnding: 'LF',
        diffStat: { additions, deletions: 0, patch: `@@ +1,${additions} @@` }, nextReadToken: `rtok-${tokSeq}`
      };
    },
    async editFile({ path, oldText, newText, startAnchor, readToken }) {
      editTokens.push(readToken);
      const current = files.get(path);
      if (current === undefined) {
        return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: `ENOENT: "${path}"` };
      }
      if (startAnchor) {
        const match = /^(\d+)#([A-Za-z]{2})$/.exec(startAnchor.trim());
        const lineNo = match ? Number.parseInt(match[1]!, 10) : -1;
        const applied = verifyAndApplyHashlineEdit(current, lineNo, match?.[2] ?? 'ZZ', newText ?? '');
        if (!applied.ok || applied.updatedContent === undefined) {
          return {
            ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' },
            freshHashWindow: applied.mismatchPreview ?? '', error: `Anchor ${startAnchor} hash mismatch.`
          };
        }
        files.set(path, applied.updatedContent);
        tokSeq += 1;
        return {
          ok: true, path, lineEndingPreserved: 'LF',
          diffStat: { additions: 1, deletions: 1, patch: `@@ line ${lineNo} @@` }, nextReadToken: `rtok-${tokSeq}`
        };
      }
      if (!oldText || !current.includes(oldText)) {
        return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'oldText not found' };
      }
      files.set(path, current.replace(oldText, newText ?? ''));
      tokSeq += 1;
      return { ok: true, path, lineEndingPreserved: 'LF', diffStat: { additions: 1, deletions: 1, patch: '@@ -1 +1 @@' }, nextReadToken: `rtok-${tokSeq}` };
    },
    async execShell({ command }) {
      shellCalls.push(command);
      return {
        ok: true, command, exitCode: 0, stdout: 'PASS all checks', stderr: '',
        truncated: false, durationMs: 18, timedOut: false, treeKilled: false, windowsHideApplied: true
      };
    }
  };

  return { workspace, files, shellCalls, editTokens };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function createScriptedStream(steps: Array<(req: WireTurnRequest, turnIdx: number) => Partial<WireTurnResult>>) {
  const requests: WireTurnRequest[] = [];
  let idx = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    const stepFn = steps[idx++];
    if (!stepFn) throw new Error(`Unexpected extra turn #${idx}`);
    const partial = stepFn(req, idx - 1);
    if (partial.thinking) req.onEvent?.({ type: 'thinking_delta', delta: partial.thinking });
    if (partial.text) req.onEvent?.({ type: 'text_delta', delta: partial.text });
    return {
      ok: true,
      protocolUsed: req.model.preferredWireApi,
      stopReason: partial.toolCalls && partial.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
      text: '',
      thinking: '',
      toolCalls: [],
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      ttftMs: 42 + idx * 5,
      usage: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 80, cacheWriteTokens: 10 },
      ...partial
    };
  };
  return { streamTurn, requests };
}

describe('@osmat/harness — buildHarnessToolSchemas & runAdaptiveAgentLoop', () => {
  it('runs multi-turn pi-sovereign flow: write_file -> codemode -> context_checkpoint -> final answer', async () => {
    const diy = makeDiy();
    const prompt = '创建单价计算配置并通过 codemode 批量比价，压缩大体积日志后输出结论';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const schemas = buildHarnessToolSchemas(decision);
    expect(schemas.map((s) => s.name)).toContain('context_checkpoint');
    expect(schemas.find((s) => s.name === 'edit_file')?.inputSchema.required).toEqual(['path', 'oldText', 'newText']);

    const { workspace, files } = createMemoryWorkspace();
    const streamedDeltas: Array<{ kind: string; text: string; turn: number }> = [];
    const emittedEntries: SessionTreeEntry[] = [];

    const { streamTurn, requests } = createScriptedStream([
      () => ({
        thinking: 'Write config module first.',
        toolCalls: [makeCall('c1', 'write_file', { path: 'src/pricing-config.ts', content: 'export const UNIT_GRAMS = 100;\n'.repeat(12) })]
      }),
      () => ({
        thinking: 'Run batch SKU unit price comparison in QuickJS codemode.',
        toolCalls: [
          makeCall('c2', 'codemode', {
            code: [
              "const batch = await tools.commerce_fetch_sku({ platform: 'jd', keyword: '燕麦' });",
              "console.log('fetched batch size', batch.length);",
              "return { count: batch.length, items: batch, pad: 'X'.repeat(260) };"
            ].join('\n')
          })
        ]
      }),
      () => ({
        thinking: 'Fold verbose codemode JSON output via context_checkpoint.',
        toolCalls: [
          makeCall('c3', 'context_checkpoint', {
            action: 'fold_outputs',
            summary: 'pricing-config.ts written and JD SKU batch evaluated',
            nextSteps: ['Provide concise final answer']
          })
        ]
      }),
      (req) => {
        const folded = req.messages.find((m) => m.role === 'tool_result' && m.toolName === 'codemode');
        expect(folded?.content).toContain('[Folded by context_checkpoint: pricing-config.ts written and JD SKU batch evaluated]');
        return { thinking: 'Context is compact.', text: '已完成配置写入与批量比价，最优单价结果已归档。' };
      }
    ]);

    const result = await runAdaptiveAgentLoop({
      prompt, sessionId: 'sess-pi-01', model: FRONTIER_MODEL, decision, diy, streamTurn, workspace,
      onEntry: (e) => emittedEntries.push(e),
      onStreamDelta: (d) => streamedDeltas.push(d)
    });

    expect(result.ok).toBe(true);
    expect(result.usedLiveWire).toBe(true);
    expect(result.turnsExecuted).toBe(4);
    expect(result.compactionsTriggered).toBe(1);
    expect(result.ttftMs).toBe(47);
    expect(result.totalUsage.inputTokens).toBe(480);
    expect(result.workspaceFilesModified).toEqual(['src/pricing-config.ts']);
    expect(files.get('src/pricing-config.ts')).toContain('UNIT_GRAMS = 100');
    expect(emittedEntries).toHaveLength(result.entries.length);
    expect(result.entries[0]?.kind).toBe('user');
    expect(result.entries[1]?.kind).toBe('system_delta');
    expect(result.entries.some((e) => e.kind === 'compaction' && e.compaction?.trigger === 'model-self-checkpoint')).toBe(true);
    expect(requests[0]?.systemBlocks[0]).toContain('context_checkpoint');
    expect(streamedDeltas.some((d) => d.kind === 'text' && d.turn === 4)).toBe(true);
  });

  it.each(['anthropic-messages', 'openai-responses', 'openai-completions', 'gemini-generate-content'] as const)(
    'keeps signed batches and recall intact across a %s checkpoint and restart', async preferredWireApi => {
      const model = { ...FRONTIER_MODEL, preferredWireApi };
      const diy = makeDiy();
      const decision = routeTaskAndModel(model, analyzeTaskPrompt('resume'), diy);
      const { workspace } = createMemoryWorkspace({ 'report.txt': 'live-output'.repeat(100) });
      const promptCache = new SessionPromptCache();
      const common = { model, decision, diy, workspace, promptCache, sessionId: 'checkpoint-test',
        contextPolicy: { thresholdPct: 0, keepRecentTurns: 1 } };
      const original = 'hidden-original';
      const priorEntries: SessionTreeEntry[] = [
        { id: 'past', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'a'.repeat(2000) + original },
        { id: 'other', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'sibling ' + original },
      ];
      const tools = [
        { ...makeCall('cp', 'context_checkpoint', { action: 'handoff_phase', summary: 'Preserve the findings' }), thoughtSignature: 'signed-gemini' },
        makeCall('read', 'read_file', { path: 'report.txt' }),
        makeCall('search', 'tool_search', { query: 'web_fetch' }),
      ];
      const { streamTurn, requests } = createScriptedStream([
        req => {
          expect(req.tools.map(tool => tool.name).sort()).toEqual([...decision.activeTools].sort());
          return { toolCalls: tools, thinking: 'plan', thinkingBlocks: [{ type: 'thinking', thinking: 'plan', signature: 'signed-claude' }] };
        },
        req => {
          expect(req.messages[0]?.content).toContain('Preserve the findings');
          expect(req.messages[1]?.content).toContain('coordination-note');
          expect(req.messages.at(-4)).toMatchObject({ role: 'assistant', toolCalls: tools, thinkingBlocks: [{ signature: 'signed-claude' }] });
          expect(req.messages.at(-2)?.content).toContain('live-output'.repeat(100));
          expect(req.messages.slice(-3).map(m => m.role === 'tool_result' && m.toolCallId)).toEqual(['cp', 'read', 'search']);
          return { text: 'ready' };
        },
      ]);
      const result = await runAdaptiveAgentLoop({ ...common, streamTurn, prompt: 'continue', coordinationContext: 'coordination-note',
        priorEntries, activeLeafId: 'past' });
      expect(result.compactionsTriggered).toBe(1);
      expect(result.entries.find(entry => entry.id === 'past')?.content).toContain(original);
      expect(seedPriorMessages(result.entries).filter(message => message.role === 'tool_result')).toHaveLength(3);
      const next = createScriptedStream([
        req => {
          expect(req.tools).toEqual(requests.at(-1)?.tools);
          expect(req.systemBlocks).toEqual(requests.at(-1)?.systemBlocks);
          expect(req.messages.some(m => m.content.includes(original))).toBe(false);
          return { toolCalls: [makeCall('recall', 'context_checkpoint', { action: 'recall', query: original })] };
        },
        req => {
          expect(JSON.parse(req.messages.at(-1)!.content)).toMatchObject([{ id: 'past' }]);
          return { text: 'done' };
        },
      ]);
      const continued = await runAdaptiveAgentLoop({ ...common, promptCache: new SessionPromptCache(),
        streamTurn: next.streamTurn, priorEntries: result.entries, prompt: 'find old note' });
      expect(continued.ok).toBe(true);
      expect(next.requests[1]?.tools).toBe(next.requests[0]?.tools);
    },
  );

  it('refreshes only the prompt tail when Git state and active guards change', () => {
    const cache = new SessionPromptCache();
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('inspect'), diy, 'omo-guarded');
    const compile = (gitDirtyCount: number) => cache.getOrCompile('dynamic', {
      model: FRONTIER_MODEL, decision, diy, conversationDate: '2026-12-21',
      capabilities: { platform: 'windows', workspaceRoot: '/repo', gitBranch: 'main', gitDirtyCount },
    });
    const initial = compile(0).prompt;
    expect(compile(0).fromCache).toBe(true);
    const dirty = compile(3).prompt;
    expect(dirty.systemBlocks[2]).toContain('gitDirtyFiles=3');
    decision.enabledGuards = ['financial-checkout-fence'];
    const guarded = compile(3).prompt;
    expect(guarded.systemBlocks[2]).toContain('activeGuards=financial-checkout-fence');
    for (const prompt of [dirty, guarded]) {
      expect(prompt.systemBlocks.slice(0, 2)).toEqual(initial.systemBlocks.slice(0, 2));
      expect(prompt.stablePrefixHash).toBe(initial.stablePrefixHash);
    }
  });

  it('retries overflow at a signed assistant boundary and replays the same checkpoint after restart', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('inspect'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'last.txt': 'last' });
    const batch = [
      { ...makeCall('read', 'read_file', { path: 'last.txt' }), thoughtSignature: 'gemini' },
      makeCall('second', 'read_file', { path: 'last.txt' }),
    ];
    const { requests, streamTurn } = createScriptedStream([
      () => ({ toolCalls: [makeCall('huge', 'large_error', {})] }),
      () => ({ toolCalls: batch, thinkingBlocks: [{ type: 'thinking', thinking: 'plan', signature: 'claude' }] }),
      () => ({ ok: false, stopReason: 'error', errorMessage: 'maximum context length exceeded' }),
      () => ({ text: 'done' }),
    ]);
    const result = await runAdaptiveAgentLoop({
      sessionId: 'long', prompt: 'inspect', model: FRONTIER_MODEL, decision, workspace, diy, streamTurn,
      contextPolicy: { thresholdPct: 0 }, extraTools: [{ name: 'large_error', description: '', inputSchema: { type: 'object', properties: {} } }],
      extraToolExecutor: async () => ({ ok: false, content: 'huge error'.repeat(3000) }),
    });
    expect(result.ok).toBe(true);
    const marker = result.entries.find(e => e.kind === 'compaction')!;
    const history = result.entries.slice(0, result.entries.indexOf(marker));
    expect(marker.compaction?.trigger).toBe('overflow-recovery');
    expect(marker.compaction?.firstKeptEntryId).toBe(findFirstKeptEntryId(history, 2, 10));
    expect(findFirstKeptEntryId(history, 2)).toBe(history[0]?.id);
    const retry = requests[3]!.messages;
    expect(retry).toMatchObject([
      { role: 'user', content: expect.stringContaining('[Context Checkpoint Summary]') },
      { role: 'assistant', toolCalls: batch, thinkingBlocks: [{ signature: 'claude' }] },
      { role: 'tool_result', toolCallId: 'read' }, { role: 'tool_result', toolCallId: 'second' },
    ]);
    expect(seedPriorMessages(result.entries).slice(0, -1)).toEqual(retry);
    expect(history.find(e => e.toolCallId === 'huge' && e.kind === 'tool_result')?.content).toHaveLength(30000);
  });

  it('restores discoveries and the last PC cursor from the selected branch after repeated local compaction', async () => {
    const diy = makeDiy();
    const { workspace } = createMemoryWorkspace();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('delegate'), diy);
    const promptCache = new SessionPromptCache();
    const extraTools = ['pc_control', 'pc_list_devices'].map(name => ({
      name, description: 'PC task', inputSchema: { type: 'object' as const, properties: {} },
    }));
    const common = { sessionId: 'pc-resume', model: FRONTIER_MODEL, decision, workspace, diy, promptCache, extraTools,
      contextPolicy: { thresholdPct: 0, keepRecentTurns: 1 } };
    const task = { runnerId: 'pc', hubSessionId: 'hub', commandId: 'cmd' };
    const dispatch = createScriptedStream([
      () => ({ toolCalls: [makeCall('search', 'tool_search', { query: 'pc_' })] }),
      () => ({ toolCalls: [makeCall('send', 'pc_control', { action: 'dispatch_session' })] }),
      () => ({ toolCalls: [makeCall('get', 'pc_control', { action: 'read_session', ...task, after: 3 })] }),
      () => ({ text: 'waiting' }),
    ]);
    const original = await runAdaptiveAgentLoop({ ...common, prompt: 'verify the import ' + 'details '.repeat(60), streamTurn: dispatch.streamTurn,
      extraToolExecutor: async call => {
        const status = call.id === 'send' ? { status: 'queued', cursor: 3 }
          : { status: 'accepted', cursor: 18, replies: [{ text: 'private output ' + 'log '.repeat(60) }] };
        return { ok: true, content: JSON.stringify({ ok: true, data: { ...task, ...status } }) };
      },
    });
    const followUp = await runAdaptiveAgentLoop({ ...common, priorEntries: original.entries,
      prompt: 'check follow-up', streamTurn: createScriptedStream([() => ({ text: 'still waiting' })]).streamTurn });
    const first = await runAdaptiveAgentLoop({ ...common, priorEntries: followUp.entries,
      prompt: '/compact focus', streamTurn: createScriptedStream([]).streamTurn });
    const second = await runAdaptiveAgentLoop({ ...common, priorEntries: first.entries,
      prompt: '/compact verify', streamTurn: createScriptedStream([]).streamTurn });
    expect(first.compactionsTriggered).toBe(1);
    expect(second.compactionsTriggered).toBe(0);
    const resume = createScriptedStream([() => ({ text: 'ready' })]);
    await runAdaptiveAgentLoop({ ...common, priorEntries: second.entries, promptCache: new SessionPromptCache(),
      prompt: 'resume', streamTurn: resume.streamTurn });
    const restored = resume.requests[0]!;
    expect(restored.tools).toEqual(dispatch.requests.at(-1)?.tools);
    expect(restored.tools.slice(-2)).toEqual(extraTools);
    expect(restored.messages[0]?.content).toContain('verify the import');
    expect(restored.messages[0]?.content).toContain('"commandId":"cmd","after":18');
    expect(restored.messages[0]?.content).not.toContain('"after":3');
    expect(JSON.stringify(restored.messages)).toContain('check follow-up');
    expect(JSON.stringify(restored.messages)).not.toContain('private output');
    const sibling = createScriptedStream([() => ({ text: 'other' })]);
    await runAdaptiveAgentLoop({ ...common, priorEntries: second.entries, activeLeafId: original.entries[0]!.id,
      prompt: 'switch', streamTurn: sibling.streamTurn });
    expect(sibling.requests[0]?.tools).toEqual(dispatch.requests[0]?.tools);
    expect(JSON.stringify(sibling.requests[0]?.messages)).not.toContain('commandId');
    const disabled = createScriptedStream([() => ({ text: 'local' })]);
    await runAdaptiveAgentLoop({ ...common, extraTools: [], priorEntries: second.entries,
      prompt: 'local only', streamTurn: disabled.streamTurn });
    expect(disabled.requests[0]?.tools).toEqual(dispatch.requests[0]?.tools);
  });

  it('enforces omo-guarded locks, hashline self-repair, and claim-receipt verification nudge', async () => {
    const diy = makeDiy();
    const prompt = '修复 src/retry.ts 的重试上限';
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'omo-guarded');
    expect(decision.resolvedMode).toBe('omo-guarded');
    const schemas = buildHarnessToolSchemas(decision);
    expect(schemas.map((s) => s.name)).not.toContain('context_checkpoint');
    expect(schemas.find((s) => s.name === 'edit_file')?.inputSchema.properties).toHaveProperty('startAnchor');

    const initialCode = ['export const baseDelay = 50;', 'export const maxRetries = 1;', 'export const jitter = true;'].join('\n');
    const trueHash = computeLineHash2('export const maxRetries = 1;');
    const staleHash = trueHash === 'BC' ? 'DF' : 'BC';

    const { workspace, files, shellCalls, editTokens } = createMemoryWorkspace({ 'src/retry.ts': initialCode });

    const { streamTurn } = createScriptedStream([
      () => ({ toolCalls: [makeCall('g1', 'edit_file', { path: 'src/retry.ts', startAnchor: `2#${staleHash}`, newText: 'export const maxRetries = 3;' })] }),
      () => ({ toolCalls: [makeCall('g2', 'read_file', { path: 'src/retry.ts' })] }),
      (req) => {
        const readRes = req.messages.find((m) => m.role === 'tool_result' && m.toolCallId === 'g2');
        expect(readRes?.content).toContain(`2#${trueHash}|export const maxRetries = 1;`);
        return { toolCalls: [makeCall('g3', 'edit_file', { path: 'src/retry.ts', startAnchor: `2#${staleHash}`, newText: 'export const maxRetries = 3;' })] };
      },
      (req) => {
        const mismatch = req.messages.find(
          (m): m is Extract<(typeof req.messages)[number], { role: 'tool_result' }> =>
            m.role === 'tool_result' && m.toolCallId === 'g3',
        );
        expect(mismatch?.isError).toBe(true);
        expect(mismatch?.content).toContain(`2#${trueHash}|export const maxRetries = 1;`);
        return { toolCalls: [makeCall('g4', 'edit_file', { path: 'src/retry.ts', startAnchor: `2#${trueHash}`, newText: 'export const maxRetries = 3;' })] };
      },
      () => ({ text: '修改已完成！' }),
      (req) => {
        expect(req.messages.at(-1)?.content).toContain('[GUARD:claim-receipt-verifier]');
        return { toolCalls: [makeCall('g5', 'exec_shell', { command: 'npx vitest run retry' })] };
      },
      () => ({ text: '修改已完成，单测验证通过！' })
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt, sessionId: 'sess-guarded-01', model: WEAK_MODEL, decision, diy, streamTurn, workspace
    });

    expect(res.ok).toBe(true);
    expect(res.turnsExecuted).toBe(7);
    expect(editTokens).toEqual(['rtok-1', 'rtok-1']);
    expect(shellCalls).toEqual(['npx vitest run retry']);
    expect(files.get('src/retry.ts')).toContain('export const maxRetries = 3;');
    expect(res.guardsTriggered).toEqual(['read-before-write-lock', 'hashline-anchor-edit', 'claim-receipt-verifier']);
    expect(res.entries.at(-1)?.receiptCheck?.passed).toBe(true);
  });

  it('blocks truncated tool calls, sleep-polling commands, 3x repeat loops, and surfaces wire failures', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('检查构建日志', 'desktop'), diy, 'omo-guarded');
    const { workspace, files, shellCalls } = createMemoryWorkspace();

    const { streamTurn } = createScriptedStream([
      () => ({ stopReason: 'length', toolCalls: [makeCall('t1', 'write_file', { path: 'src/corrupt.ts', content: 'broken =' })] }),
      () => ({ toolCalls: [makeCall('t2', 'exec_shell', { command: 'sleep 10 && cat log' })] }),
      () => ({ toolCalls: [makeCall('t3', 'list_files', { subPath: 'src' })] }),
      () => ({ toolCalls: [makeCall('t4', 'list_files', { subPath: 'src' })] }),
      () => ({ toolCalls: [makeCall('t5', 'list_files', { subPath: 'src' })] }),
      () => ({ text: '已阻断风险调用并完成检查。' })
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: '检查构建日志', sessionId: 'sess-guards-02', model: WEAK_MODEL, decision, diy, streamTurn, workspace
    });

    expect(res.ok).toBe(true);
    expect(files.has('src/corrupt.ts')).toBe(false);
    expect(shellCalls).toHaveLength(0);
    expect(res.guardsTriggered).toEqual(['truncated-tool-reject', 'no-sleep-polling-guard', 'repeat-call-circuit-breaker']);

    const { streamTurn: failingStream } = createScriptedStream([
      () => ({ ok: false, stopReason: 'error', errorMessage: 'Upstream 502 Bad Gateway' })
    ]);
    const failRes = await runAdaptiveAgentLoop({
      prompt: '检查状态', sessionId: 'sess-fail-01', model: WEAK_MODEL, decision, diy, streamTurn: failingStream, workspace
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.usedLiveWire).toBe(false);
    expect(failRes.errorMessage).toBe('Upstream 502 Bad Gateway');
  });

  it('allows up to 8 consecutive identical pc_control(read_session) polls before tripping repeat-call-circuit-breaker and forwards AbortSignal to extraToolExecutor', async () => {
    const diy = makeDiy({ forcedGuards: ['repeat-call-circuit-breaker'] });
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('轮询远端任务', 'desktop'), diy, 'omo-guarded');
    const { workspace } = createMemoryWorkspace();
    const extraTools = [{
      name: 'pc_control',
      description: 'PC control',
      inputSchema: {
        type: 'object' as const,
        properties: {
          runnerId: { type: 'string' },
          action: { type: 'string' },
          hubSessionId: { type: 'string' },
          after: { type: 'integer' },
        },
        required: ['runnerId', 'action'],
      },
    }];

    let pollExecutions = 0;
    let receivedSignal: AbortSignal | undefined;
    const pollCall = { runnerId: 'pc-1', action: 'read_session', hubSessionId: 'hub-1', after: 10 };
    const { streamTurn } = createScriptedStream([
      ...Array.from({ length: 9 }, (_, i) => () => ({
        toolCalls: [makeCall(`p${i + 1}`, 'pc_control', pollCall)],
      })),
      () => ({ text: '已停止重复轮询。' }),
    ]);

    const ac = new AbortController();
    const res = await runAdaptiveAgentLoop({
      prompt: '轮询远端任务',
      sessionId: 'sess-read-poll-guard',
      model: WEAK_MODEL,
      decision,
      diy,
      streamTurn,
      workspace,
      maxTurns: 12,
      tieredTools: false,
      extraTools,
      signal: ac.signal,
      extraToolExecutor: async (_call, opts) => {
        pollExecutions += 1;
        receivedSignal = opts?.signal;
        return { ok: true, content: JSON.stringify({ ok: true, data: { cursor: 10, state: 'running', replies: [] } }) };
      },
    });

    expect(res.ok).toBe(true);
    expect(pollExecutions).toBe(8);
    expect(receivedSignal).toBeDefined();
    expect(receivedSignal?.aborted).toBe(false);
    expect(res.guardsTriggered).toContain('repeat-call-circuit-breaker');
  });

  it('enforces write-barrier ordering, CRLF grep $, cashier pre-check, session tier switch, prior-error filtering, and blind write_file lock', async () => {
    const diy = makeDiy();
    const { workspace } = createMemoryWorkspace({ 'existing.ts': 'export const oldVal = 1;\r\n' });
    const promptCache = new SessionPromptCache();
    let hostActCalled = false;

    const piDecision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Write then read', 'desktop'), diy, 'pi-sovereign');
    const { streamTurn: barrierStream } = createScriptedStream([
      () => ({
        toolCalls: [
          makeCall('w1', 'write_file', { path: 'fresh.ts', content: 'export const MAGIC_TOKEN = 42;\r\n' }),
          makeCall('r1', 'read_file', { path: 'fresh.ts' }),
          makeCall('g1', 'grep_search', { query: 'MAGIC_TOKEN = 42;$', isRegex: true }),
          makeCall('tx1', 'termux_exec', { command: 'uname -a' }),
          makeCall('pay1', 'phone_screen_act', { actions: ['tap 去支付 ¥199'] }),
        ],
      }),
      () => ({ text: 'Done' }),
    ]);

    const res1 = await runAdaptiveAgentLoop({
      prompt: 'Write file then read & grep immediately in same turn',
      sessionId: 'sess-barrier',
      runId: 'run-barrier-01',
      model: FRONTIER_MODEL,
      decision: piDecision,
      diy,
      promptCache,
      workspace,
      hostCapabilities: { platform: 'windows', workspaceRoot: '/mock/ws', adbDevicesCount: 1 },
      phoneScreenAct: async () => { hostActCalled = true; return { ok: true }; },
      streamTurn: barrierStream,
    });

    expect(res1.ok).toBe(true);
    expect(hostActCalled).toBe(false);
    expect(res1.pausedForApproval?.code).toBe('CASHIER_HARD_FENCE_BLOCKED');
    expect(res1.entries.find((e) => e.kind === 'tool_result' && e.toolName === 'read_file')?.content).toContain('MAGIC_TOKEN = 42');
    expect(res1.entries.find((e) => e.kind === 'tool_result' && e.toolName === 'grep_search')?.content).toContain('"count":1');
    expect(res1.entries.find((e) => e.kind === 'tool_result' && e.toolName === 'termux_exec')?.content).toContain('TERMUX_BRIDGE_UNAVAILABLE');

    const zeroMaxWeak: ModelDescriptor = { ...WEAK_MODEL, maxOutputTokens: 0 };
    const omoDecision = routeTaskAndModel(zeroMaxWeak, analyzeTaskPrompt('Overwrite existing.ts', 'desktop'), diy, 'omo-guarded');
    const { streamTurn: omoStream } = createScriptedStream([
      (req) => {
        expect(req.messages.some((m) => m.content.includes('HTTP 502 Bad Gateway'))).toBe(false);
        expect(req.maxOutputTokens).toBeUndefined();
        return { toolCalls: [makeCall('ow1', 'write_file', { path: 'existing.ts', content: 'blind overwrite' })] };
      },
      () => ({ text: 'Stopped before overwrite.' }),
    ]);

    const res2 = await runAdaptiveAgentLoop({
      prompt: 'Overwrite existing.ts',
      sessionId: 'sess-barrier',
      model: zeroMaxWeak,
      decision: omoDecision,
      diy,
      promptCache,
      workspace,
      priorEntries: [
        ...res1.entries,
        { id: 'err-1', parentId: res1.entries.at(-1)?.id ?? null, timestamp: '2026-12-08T00:01:00Z', harnessMode: 'omo-guarded', kind: 'assistant', title: 'Error', content: 'HTTP 502 Bad Gateway', toolStatus: 'failed' },
      ],
      streamTurn: omoStream,
    });
    expect(res2.compiledPrompt.tierArchitecture).toBe('omo-weak');
    expect(res2.guardsTriggered).toContain('read-before-write-lock');
  });

  it('executes consecutive read-only tool calls concurrently while preserving deterministic emission order', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Read three files', 'desktop'), diy, 'pi-sovereign');
    const started: string[] = [];
    const emitted: string[] = [];
    const { workspace: baseWs } = createMemoryWorkspace();
    const delayedWorkspace: WorkspaceOperations = {
      ...baseWs,
      async readFile(req) {
        started.push(req.path);
        const delayMs = req.path === 'a.ts' ? 90 : req.path === 'b.ts' ? 60 : 30;
        await new Promise((r) => setTimeout(r, delayMs));
        return {
          ok: true, path: req.path, content: `content:${req.path}`,
          totalLines: 1, returnedLines: 1, startLine: 1, endLine: 1,
          truncated: false, lineEnding: 'LF', readToken: `tok:${req.path}`,
        };
      },
    };
    const { streamTurn } = createScriptedStream([
      () => ({
        toolCalls: [
          makeCall('c1', 'read_file', { path: 'a.ts' }),
          makeCall('c2', 'read_file', { path: 'b.ts' }),
          makeCall('c3', 'read_file', { path: 'c.ts' }),
        ],
      }),
      () => ({ text: 'All three read.' }),
    ]);

    const t0 = performance.now();
    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-par-01',
      prompt: 'Read three files in parallel',
      model: FRONTIER_MODEL,
      decision,
      diy,
      streamTurn,
      workspace: delayedWorkspace,
      onLoopEvent: (ev) => { if (ev.type === 'tool_end') emitted.push(ev.toolCallId); },
    });
    const elapsedMs = performance.now() - t0;

    expect(res.ok).toBe(true);
    expect(started).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(elapsedMs).toBeLessThan(165);
    expect(emitted).toEqual(['c1', 'c2', 'c3']);
  });

  it('merges reported flag, totalInputTokens (preserving prior turns without totalInputTokens), and cold-cache writes in agent-context', async () => {
    const { accumulateUsage, contextMeter, estimateToolSchemasTokens, prepareCheckpoint } = await import('../src/agent-context.js');
    const total: import('@osmat/protocol').WireTokenUsage = {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    };
    accumulateUsage(total, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false });
    expect(total.reported).toBe(false);

    accumulateUsage(total, {
      inputTokens: 1200,
      outputTokens: 50,
      totalInputTokens: 6120,
      cacheInputTokens: 6120,
      cacheReadTokens: 0,
      cacheWriteTokens: 4920,
      reported: true,
    });
    expect(total).toEqual({
      inputTokens: 1200,
      outputTokens: 50,
      totalInputTokens: 6120,
      cacheInputTokens: 6120,
      cacheReadTokens: 0,
      cacheWriteTokens: 4920,
      reported: true,
    });
    const meter = contextMeter(['sys'], [], [{ role: 'user', content: 'hi' }], 200_000, total, 'anthropic-messages');
    expect(meter.cacheInputTokens).toBe(6120);
    expect(meter.cacheWriteTokens).toBe(4920);
    expect(meter.usageReported).toBe(true);
    const tools = buildHarnessToolSchemas(routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('inspect', 'desktop'), makeDiy(), 'pi-sovereign'), { tiered: true, surface: 'desktop' });
    expect(contextMeter(['sys'], tools, [{ role: 'user', content: 'hi' }], 200_000, total, 'anthropic-messages').estimatedTokens - meter.estimatedTokens).toBe(estimateToolSchemasTokens(tools));
    const cpArgs = { request: { trigger: 'manual' as const, summary: 's', goal: 'g', keepRecentTurns: 1 }, entries: [{ id: 'u1', parentId: null, timestamp: '2026-12-24T00:00:00Z', kind: 'user' as const, harnessMode: 'pi-sovereign' as const, content: 'hi' }], leaf: 'u1', messages: [{ role: 'user' as const, content: 'hi' }], system: ['sys'], protocol: 'anthropic-messages' as const, currentPromptId: 'u1', currentPrompt: 'hi', readFiles: new Set<string>(), modifiedFiles: [], todos: [], constraints: [] };
    expect(prepareCheckpoint({ ...cpArgs, tools }).compaction.tokensAfter - prepareCheckpoint(cpArgs).compaction.tokensAfter).toBe(estimateToolSchemasTokens(tools));

    // First turn omits totalInputTokens; second turn provides totalInputTokens -> must preserve first turn inputTokens
    const mixed: import('@osmat/protocol').WireTokenUsage = {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    };
    accumulateUsage(mixed, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true });
    expect(mixed.totalInputTokens).toBeUndefined();
    accumulateUsage(mixed, { inputTokens: 50, outputTokens: 10, totalInputTokens: 500, cacheInputTokens: 500, cacheReadTokens: 450, cacheWriteTokens: 0, reported: true });
    expect(mixed.totalInputTokens).toBe(600);
    accumulateUsage(mixed, { inputTokens: 80, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true });
    expect(mixed.totalInputTokens).toBe(680);
  });

  it('reports failed verification accurately in claim-receipt nudge and re-nudges after a second edit to the same file', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('修复 src/retry.ts', 'desktop'), diy, 'omo-guarded');
    const { workspace, shellCalls } = createMemoryWorkspace({ 'src/retry.ts': 'export const n = 1;\n' });
    let shellRun = 0;
    workspace.execShell = async ({ command }) => {
      shellCalls.push(command);
      shellRun += 1;
      const failFirst = shellRun === 1;
      return {
        ok: !failFirst, command, exitCode: failFirst ? 1 : 0,
        stdout: failFirst ? '' : 'PASS', stderr: failFirst ? 'FAIL retry' : '',
        truncated: false, durationMs: 5, timedOut: false, treeKilled: false, windowsHideApplied: true,
      };
    };

    const h1 = computeLineHash2('export const n = 1;');
    const h2 = computeLineHash2('export const n = 2;');
    const { streamTurn } = createScriptedStream([
      () => ({ toolCalls: [makeCall('n1', 'read_file', { path: 'src/retry.ts' })] }),
      () => ({ toolCalls: [makeCall('n2', 'edit_file', { path: 'src/retry.ts', startAnchor: `1#${h1}`, newText: 'export const n = 2;' })] }),
      () => ({ toolCalls: [makeCall('n3', 'exec_shell', { command: 'npx vitest run retry' })] }),
      () => ({ text: '修改已完成，测试通过！' }),
      (req) => {
        const nudge = String(req.messages.at(-1)?.content ?? '');
        expect(nudge).toContain('[GUARD:claim-receipt-verifier]');
        expect(nudge).toContain('npx vitest run retry');
        expect(nudge).toContain('exit=1');
        expect(nudge).toContain('src/retry.ts');
        expect(nudge).not.toContain('尚未运行');
        expect(nudge).not.toContain('no verification command');
        return { toolCalls: [makeCall('n4', 'exec_shell', { command: 'npx vitest run retry' })] };
      },
      () => ({ toolCalls: [makeCall('n5a', 'read_file', { path: 'src/retry.ts' }), makeCall('n5', 'edit_file', { path: 'src/retry.ts', startAnchor: `1#${h2}`, newText: 'export const n = 3;' })] }),
      () => ({ text: '再次修改已完成！' }),
      (req) => {
        const nudge = String(req.messages.at(-1)?.content ?? '');
        expect(nudge).toContain('[GUARD:claim-receipt-verifier]');
        expect(nudge).toContain('尚未运行');
        expect(nudge).toContain('src/retry.ts');
        return { toolCalls: [makeCall('n6', 'exec_shell', { command: 'npx vitest run retry' })] };
      },
      () => ({ text: '全部测试通过！' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      prompt: '修复 src/retry.ts', sessionId: 'sess-nudge-reedit', model: WEAK_MODEL, decision, diy, streamTurn, workspace, maxTurns: 10,
    });
    expect(res.ok).toBe(true);
    expect(res.turnsExecuted).toBe(9);
    expect(shellCalls).toHaveLength(3);
    expect(res.entries.filter((e) => e.title === 'Claim-Receipt Verification Gate')).toHaveLength(2);
    expect(res.entries.at(-1)?.receiptCheck?.passed).toBe(true);
  });
});
