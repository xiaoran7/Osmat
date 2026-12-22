import { seedPriorMessages } from '../src/agent-loop-helpers.js';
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

  it('enforces unified savings guard for manual /compact and model-self-checkpoint without bloating or mutating cache', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('quick check', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'README.md': 'short readme\n' });
    const promptCache = new SessionPromptCache();
    const base = await runAdaptiveAgentLoop({
      prompt: 'Inspect README briefly', sessionId: 'sess-short-guard', model: FRONTIER_MODEL, decision, diy,
      promptCache, workspace, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: createScriptedStream([() => ({ text: 'Looks short.' })]).streamTurn,
    });
    const events: string[] = [];
    const manualRes = await runAdaptiveAgentLoop({
      prompt: '/compact keep brief', sessionId: 'sess-short-guard', model: FRONTIER_MODEL, decision, diy,
      promptCache, workspace, priorEntries: base.entries, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      onLoopEvent: (ev) => events.push(ev.type),
      streamTurn: createScriptedStream([]).streamTurn,
    });
    expect(manualRes.ok).toBe(true);
    expect(manualRes.compactionsTriggered).toBe(0);
    expect(manualRes.entries.some((e) => e.kind === 'compaction' || e.kind === 'context_edit')).toBe(false);
    expect(manualRes.entries.at(-1)?.content).toContain('已跳过上下文压缩');
    expect(events).not.toContain('compaction_done');
    expect(events).not.toContain('run_error');
    expect(promptCache.get('sess-short-guard')).toBeDefined();

    // model-self-checkpoint also skips commit when tokensAfter >= tokensBefore
    const selfRes = await runAdaptiveAgentLoop({
      prompt: 'tiny self checkpoint', sessionId: 'sess-self-guard', model: FRONTIER_MODEL, decision, diy,
      workspace, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: createScriptedStream([
        () => ({ toolCalls: [makeCall('cp1', 'context_checkpoint', { action: 'fold_outputs', summary: 'nothing large to fold' })] }),
        () => ({ text: 'Done without bloating.' }),
      ]).streamTurn,
    });
    expect(selfRes.ok).toBe(true);
    expect(selfRes.compactionsTriggered).toBe(0);
    expect(selfRes.entries.some((e) => e.kind === 'compaction' || e.kind === 'context_edit')).toBe(false);
  });

  it('preserves branch isolation, prefix stability, primary goal, and recent 1/3 turns across double /compact and cold start', async () => {
    const diy = makeDiy({ compactionThresholdPct: 0 });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('refactor auth module', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'src/auth.ts': 'export const ok = true;\n' });
    const promptCache = new SessionPromptCache();
    const extraTools = [{ name: 'audit_scan', description: 'Scan auth', inputSchema: { type: 'object' as const, properties: {} } }];
    const common = {
      sessionId: 'sess-e2e-compact', model: FRONTIER_MODEL, decision, diy, workspace, promptCache, extraTools,
      contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
    };

    // Root turn before fork
    const root = await runAdaptiveAgentLoop({
      ...common, prompt: 'Primary Goal: Harden auth token verification',
      streamTurn: createScriptedStream([() => ({ text: 'Baseline reviewed. ' + 'ctx '.repeat(70) })]).streamTurn,
    });
    const forkLeafId = root.entries.at(-1)!.id;

    // Compacted branch: discover tool + delegate subagent + save file checkpoint + follow-up turns (6 real turns total)
    const branch1 = await runAdaptiveAgentLoop({
      ...common, priorEntries: root.entries, activeLeafId: forkLeafId,
      prompt: 'Follow-up task 1: discover audit tool, delegate check, and write checkpoint',
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          return {
            ok: true, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'end_turn',
            text: 'Subagent verified auth invariants.', thinking: '', toolCalls: [],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
            usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        const seenTools = req.messages.filter((m) => m.role === 'tool_result').length;
        if (seenTools === 0) {
          return {
            ok: true, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [
              makeCall('ts1', 'tool_search', { query: 'audit_scan' }),
              makeCall('sub1', 'delegate_subagent', { role: 'Auditor', task: 'Check auth invariants', readonly: true }),
              makeCall('wf1', 'write_file', { path: 'src/auth-check.ts', content: 'export const checked = true;\n' }),
            ],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
            usage: { inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'end_turn',
          text: 'Saved checkpoint and audited. ' + 'audit '.repeat(80), thinking: '', toolCalls: [],
          resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
          usage: { inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    expect(branch1.checkpoints).toHaveLength(1);
    expect(branch1.compactionsTriggered).toBe(0); // thresholdPct=0 strictly honored

    let cur = branch1;
    const epochPrefixes: string[] = [cur.compiledPrompt.stablePrefixHash];
    for (const n of [2, 3, 4, 5]) {
      cur = await runAdaptiveAgentLoop({
        ...common, priorEntries: cur.entries, prompt: `Follow-up task ${n}: verify stage ${n}`,
        streamTurn: createScriptedStream([() => ({ text: `Stage ${n} verified. ` + 'detail '.repeat(80) })]).streamTurn,
      });
      epochPrefixes.push(cur.compiledPrompt.stablePrefixHash);
      expect(cur.compactionsTriggered).toBe(0);
    }
    expect(new Set(epochPrefixes).size).toBe(1); // prefix stability within compaction epoch

    // Two consecutive /compact calls
    const c1 = await runAdaptiveAgentLoop({
      ...common, priorEntries: cur.entries, prompt: '/compact keep auth edge cases',
      streamTurn: createScriptedStream([]).streamTurn,
    });
    const c2 = await runAdaptiveAgentLoop({
      ...common, priorEntries: c1.entries, prompt: '/compact second pass focus',
      streamTurn: createScriptedStream([]).streamTurn,
    });
    expect(c1.compactionsTriggered).toBe(1);
    expect(c2.compactionsTriggered).toBe(0); // unified savings guard prevents redundant 2nd commit
    expect(c2.ok).toBe(true);

    // Cold start on compacted branch
    const cold = createScriptedStream([() => ({ text: 'Resumed.' })]);
    await runAdaptiveAgentLoop({
      ...common, promptCache: new SessionPromptCache(), priorEntries: c2.entries,
      prompt: 'Resume after cold start', streamTurn: cold.streamTurn,
    });
    const coldMsgs = cold.requests[0]!.messages;
    const summaryText = coldMsgs[0]?.content ?? '';
    const keptText = JSON.stringify(coldMsgs.slice(1));
    expect(summaryText).toContain('Goal: Primary Goal: Harden auth token verification'); // 首条目标
    expect(summaryText).toContain('Focus: keep auth edge cases'); // supplementary focus guidance
    expect(summaryText).toContain('src/auth-check.ts'); // 可续接性
    expect(keptText).toContain('Follow-up task 4'); // 最近 1/3 真实任务未被驱逐
    expect(keptText).toContain('Follow-up task 5');
    expect(keptText).not.toContain('/compact');
    expect(keptText).not.toContain('Manual Compaction');

    // Sibling branch forked before compaction remains completely isolated
    const siblingStream = createScriptedStream([() => ({ text: 'Sibling clean.' })]);
    const siblingRes = await runAdaptiveAgentLoop({
      ...common, priorEntries: c2.entries, activeLeafId: forkLeafId,
      prompt: 'Work on sibling branch', streamTurn: siblingStream.streamTurn,
    });
    expect(siblingStream.requests[0]!.tools.map((t) => t.name)).not.toContain('audit_scan');
    const siblingMsgs = JSON.stringify(siblingStream.requests[0]!.messages);
    expect(siblingMsgs).not.toContain('Context Checkpoint Summary');
    expect(siblingMsgs).not.toContain('Follow-up task 4');
    expect(siblingRes.ok).toBe(true);
  });

  it('stages overflow recovery transactionally, rolls back on retry failure, and caps retries to once per run', async () => {
    const diy = makeDiy({ compactionThresholdPct: 0 });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('overflow test', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();
    const priorEntries: SessionTreeEntry[] = [
      { id: 'ov-u1', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Primary Goal: Large log ' + 'X'.repeat(4000) },
      { id: 'ov-a1', parentId: 'ov-u1', timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Analysis ' + 'Y'.repeat(4000) },
    ];

    // 1) Retry fails -> zero persisted compaction or context_edit entries
    let failCalls = 0;
    const failRes = await runAdaptiveAgentLoop({
      prompt: 'Trigger overflow failure', sessionId: 'sess-ovf-fail', model: FRONTIER_MODEL, decision, diy,
      priorEntries, workspace, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: async () => {
        failCalls += 1;
        return {
          ok: false, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'error', text: '', thinking: '',
          toolCalls: [], resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          errorMessage: '400 maximum context length exceeded',
        };
      },
    });
    expect(failRes.ok).toBe(false);
    expect(failCalls).toBe(2); // initial + 1 retry
    expect(failRes.compactionsTriggered).toBe(0);
    expect(failRes.entries.filter((e) => e.kind === 'compaction' || e.kind === 'context_edit')).toHaveLength(0);

    // 2) Turn 1 overflow succeeds on retry (commits once), Turn 2 overflow does NOT retry again (per-run cap = 1)
    let capCalls = 0;
    const capRes = await runAdaptiveAgentLoop({
      prompt: 'Trigger overflow cap', sessionId: 'sess-ovf-cap', model: FRONTIER_MODEL, decision, diy,
      priorEntries, workspace, contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: async () => {
        capCalls += 1;
        if (capCalls === 1) {
          return {
            ok: false, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'error', text: '', thinking: '',
            toolCalls: [], resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            errorMessage: '400 maximum context length exceeded',
          };
        }
        if (capCalls === 2) {
          return {
            ok: true, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'tool_use', text: '', thinking: '',
            toolCalls: [makeCall('ls1', 'list_files', {})],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
            usage: { inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: false, protocolUsed: FRONTIER_MODEL.preferredWireApi, stopReason: 'error', text: '', thinking: '',
          toolCalls: [], resolvedModel: FRONTIER_MODEL.id, resolvedProvider: FRONTIER_MODEL.provider, ttftMs: 2,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          errorMessage: '400 maximum context length exceeded',
        };
      },
    });
    expect(capRes.ok).toBe(false);
    expect(capCalls).toBe(3); // turn 1 fail + turn 1 retry ok + turn 2 fail (NO 2nd retry)
    expect(capRes.compactionsTriggered).toBe(1);
    expect(capRes.entries.filter((e) => e.kind === 'compaction')).toHaveLength(1);
  });
});
