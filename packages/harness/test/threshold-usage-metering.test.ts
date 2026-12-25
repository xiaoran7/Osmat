import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  SessionTreeEntry,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  estimateThresholdContextTokens,
  recallSession,
  resolveReportedPromptTokens,
} from '../src/agent-context.js';
import {
  SessionPromptCache,
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Behavioral tests for provider-usage + post-turn delta threshold metering.
 * Author: Tanner
 */

const CJK_WINDOW_MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['threshold metering test'],
  contextWindow: 10_000,
  maxOutputTokens: 2_048,
  reasoning: false,
  supportedEfforts: ['none'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Threshold Metering Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
    ...overrides,
  };
}

function makeWorkspace(files: Record<string, string> = {}): WorkspaceOperations {
  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Object.entries(files).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-25T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile({ path }) {
      const content = files[path];
      if (content === undefined) {
        return {
          ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0,
          truncated: false, lineEnding: 'LF', readToken: '', error: `ENOENT: "${path}"`,
        };
      }
      return {
        ok: true, path, content, totalLines: 1, returnedLines: 1, startLine: 1, endLine: 1,
        truncated: false, lineEnding: 'LF', readToken: `rt-${path}`,
      };
    },
    async writeFile() { throw new Error('unused'); },
    async editFile() { throw new Error('unused'); },
    async execShell() { throw new Error('unused'); },
  };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function createScriptedStream(steps: Array<(req: WireTurnRequest, idx: number) => Partial<WireTurnResult>>) {
  const requests: WireTurnRequest[] = [];
  let idx = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    const stepFn = steps[idx++];
    if (!stepFn) throw new Error(`Unexpected extra turn #${idx}`);
    const partial = stepFn(req, idx - 1);
    return {
      ok: true,
      protocolUsed: req.model.preferredWireApi,
      stopReason: partial.toolCalls && partial.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
      text: '',
      thinking: '',
      toolCalls: [],
      resolvedModel: req.model.id,
      resolvedProvider: req.model.provider,
      ttftMs: 12,
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      ...partial,
    };
  };
  return { streamTurn, requests };
}

function makeCjkPriorEntries(turns = 5): { entries: SessionTreeEntry[]; leafId: string; marker: string } {
  const entries: SessionTreeEntry[] = [];
  let parentId: string | null = null;
  const marker = '关键标记_CJK_9200';
  for (let i = 1; i <= turns; i += 1) {
    const uId = `cjk-u-${i}`;
    const aId = `cjk-a-${i}`;
    entries.push({
      id: uId,
      parentId,
      timestamp: '2026-12-25T00:00:00.000Z',
      harnessMode: 'pi-sovereign',
      kind: 'user',
      title: `User ${i}`,
      content: `第${i}轮中文需求：${i === 1 ? `${marker} ` : ''}${'请分析上下文压缩与缓存命中并保留关键结论。'.repeat(18)}`,
    });
    entries.push({
      id: aId,
      parentId: uId,
      timestamp: '2026-12-25T00:00:01.000Z',
      harnessMode: 'pi-sovereign',
      kind: 'assistant',
      title: `Assistant ${i}`,
      content: `第${i}轮回复：${'已完成该阶段代码梳理与接口核对。'.repeat(16)}`,
    });
    parentId = aId;
  }
  return { entries, leafId: parentId!, marker };
}

describe('threshold usage metering helpers', () => {
  it('resolves effective prompt tokens across WireTokenUsage shapes without double-counting', () => {
    expect(resolveReportedPromptTokens(undefined)).toBeUndefined();
    expect(resolveReportedPromptTokens({
      inputTokens: 9200, outputTokens: 50, totalInputTokens: 9200, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false,
    })).toBeUndefined();
    expect(resolveReportedPromptTokens({
      inputTokens: 0, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true,
    })).toBeUndefined();

    // Authoritative totalInputTokens (Anthropic / OpenAI / Gemini parsers)
    expect(resolveReportedPromptTokens({
      inputTokens: 1200, outputTokens: 50, totalInputTokens: 9200, cacheInputTokens: 9200,
      cacheReadTokens: 7000, cacheWriteTokens: 1000, reported: true,
    })).toBe(9200);

    // cacheInputTokens fallback when totalInputTokens is absent
    expect(resolveReportedPromptTokens({
      inputTokens: 1200, outputTokens: 50, cacheInputTokens: 8800,
      cacheReadTokens: 7600, cacheWriteTokens: 0, reported: true,
    })).toBe(8800);

    // OpenAI-style inputTokens already includes cacheReadTokens (no double-count)
    expect(resolveReportedPromptTokens({
      inputTokens: 9200, outputTokens: 50, cacheReadTokens: 8000, cacheWriteTokens: 0, reported: true,
    })).toBe(9200);

    // Cache-dominant usage without totalInputTokens / cacheInputTokens
    expect(resolveReportedPromptTokens({
      inputTokens: 100, outputTokens: 50, cacheReadTokens: 8000, cacheWriteTokens: 1000, reported: true,
    })).toBe(9000);
  });

  it('combines reported prompt size with non-negative post-turn delta and falls back cleanly', () => {
    // Missing usage falls back to currentEstimatedTokens
    expect(estimateThresholdContextTokens({
      currentEstimatedTokens: 2100,
      lastTurnUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false },
      lastUsageBaselineEstimated: 1800,
    })).toBe(2100);

    // Adds positive post-turn delta to reported prompt tokens
    expect(estimateThresholdContextTokens({
      currentEstimatedTokens: 2600,
      lastTurnUsage: { inputTokens: 9200, outputTokens: 50, totalInputTokens: 9200, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      lastUsageBaselineEstimated: 2100,
    })).toBe(9700);

    // Clamps negative delta to zero
    expect(estimateThresholdContextTokens({
      currentEstimatedTokens: 1900,
      lastTurnUsage: { inputTokens: 9200, outputTokens: 50, totalInputTokens: 9200, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      lastUsageBaselineEstimated: 2100,
    })).toBe(9200);

    // Preserves higher character estimate (ASCII / over-estimated transcript)
    expect(estimateThresholdContextTokens({
      currentEstimatedTokens: 8500,
      lastTurnUsage: { inputTokens: 7000, outputTokens: 50, totalInputTokens: 7000, cacheReadTokens: 0, cacheWriteTokens: 0, reported: true },
      lastUsageBaselineEstimated: 8000,
    })).toBe(8500);
  });
});

describe('runAdaptiveAgentLoop — provider usage threshold compaction', () => {
  it('triggers proactive Turn 2 threshold compaction on CJK sessions from lastTurnUsage', async () => {
    const diy = makeDiy({ compactionThresholdPct: 78 });
    const prompt = '继续检查剩余模块并输出结论。';
    const decision = routeTaskAndModel(CJK_WINDOW_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { entries: priorEntries, leafId, marker } = makeCjkPriorEntries(5);
    const workspace = makeWorkspace({ 'notes.txt': '中文记录内容。'.repeat(20) });
    const events: RunStreamSseEvent[] = [];

    const { streamTurn, requests } = createScriptedStream([
      () => ({
        toolCalls: [makeCall('tc-1', 'read_file', { path: 'notes.txt' })],
        usage: {
          inputTokens: 2200,
          outputTokens: 80,
          totalInputTokens: 9200,
          cacheInputTokens: 9200,
          cacheReadTokens: 7000,
          cacheWriteTokens: 0,
          reported: true,
        },
      }),
      () => ({
        text: '已完成检查。',
        usage: {
          inputTokens: 1100,
          outputTokens: 60,
          totalInputTokens: 4100,
          cacheInputTokens: 4100,
          cacheReadTokens: 3000,
          cacheWriteTokens: 0,
          reported: true,
        },
      }),
    ]);

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-cjk-turn2',
      prompt,
      model: CJK_WINDOW_MODEL,
      decision,
      diy,
      promptCache: new SessionPromptCache(),
      priorEntries,
      activeLeafId: leafId,
      workspace,
      streamTurn,
      contextPolicy: { thresholdPct: 78, keepRecentTurns: 1 },
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(res.ok).toBe(true);
    expect(res.turnsExecuted).toBe(2);
    expect(res.compactionsTriggered).toBe(1);
    const compactionDone = events.find((e) => e.type === 'compaction_done');
    expect(compactionDone?.type).toBe('compaction_done');
    if (compactionDone?.type === 'compaction_done') {
      expect(compactionDone.trigger).toBe('threshold');
      expect(compactionDone.tokensAfter).toBeLessThan(compactionDone.tokensBefore);
    }
    expect(JSON.stringify(requests[1]!.messages).length).toBeLessThan(JSON.stringify(requests[0]!.messages).length);
    const recalled = recallSession(res.entries, res.entries.at(-1)?.id ?? null, marker);
    expect(recalled.length).toBeGreaterThan(0);
  });

  it('triggers threshold compaction when post-turn estimated delta pushes below-threshold usage over thresholdPct', async () => {
    const diy = makeDiy({ compactionThresholdPct: 78 });
    const prompt = '读取大日志并总结。';
    const decision = routeTaskAndModel(CJK_WINDOW_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { entries: priorEntries, leafId } = makeCjkPriorEntries(5);
    // ~4800 ASCII chars -> ~1200 estimated tokens delta, pushing 7000 -> ~8200 > 7800
    const workspace = makeWorkspace({ 'big.log': 'log-entry-line-payload-1234567890 '.repeat(150) });
    const events: RunStreamSseEvent[] = [];

    const { streamTurn } = createScriptedStream([
      () => ({
        toolCalls: [makeCall('tc-big', 'read_file', { path: 'big.log' })],
        usage: {
          inputTokens: 7000,
          outputTokens: 60,
          totalInputTokens: 7000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reported: true,
        },
      }),
      () => ({ text: '日志总结完成。' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-delta-growth',
      prompt,
      model: CJK_WINDOW_MODEL,
      decision,
      diy,
      promptCache: new SessionPromptCache(),
      priorEntries,
      activeLeafId: leafId,
      workspace,
      streamTurn,
      contextPolicy: { thresholdPct: 78, keepRecentTurns: 1 },
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(1);
    const compactionDone = events.find((e) => e.type === 'compaction_done');
    expect(compactionDone?.type === 'compaction_done' && compactionDone.trigger).toBe('threshold');
  });

  it('suppresses automatic threshold compaction completely when compactionThresholdPct === 0', async () => {
    const diy = makeDiy({ compactionThresholdPct: 0 });
    const prompt = '禁用自动压缩测试。';
    const decision = routeTaskAndModel(CJK_WINDOW_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { entries: priorEntries, leafId } = makeCjkPriorEntries(5);
    const workspace = makeWorkspace({ 'notes.txt': '中文记录内容。'.repeat(20) });

    const { streamTurn } = createScriptedStream([
      () => ({
        toolCalls: [makeCall('tc-z1', 'read_file', { path: 'notes.txt' })],
        usage: {
          inputTokens: 15_000,
          outputTokens: 60,
          totalInputTokens: 15_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reported: true,
        },
      }),
      () => ({ text: '未触发自动压缩。' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-threshold-zero',
      prompt,
      model: CJK_WINDOW_MODEL,
      decision,
      diy,
      promptCache: new SessionPromptCache(),
      priorEntries,
      activeLeafId: leafId,
      workspace,
      streamTurn,
      contextPolicy: { thresholdPct: 0, keepRecentTurns: 1 },
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(0);
    expect(res.entries.filter((e) => e.kind === 'compaction')).toHaveLength(0);
  });

  it('resets lastTurnUsage and baseline when a compaction commits so Turn 2 does not re-trigger on stale usage', async () => {
    const diy = makeDiy({ compactionThresholdPct: 78 });
    const prompt = '主动保存检查点后继续执行。';
    const decision = routeTaskAndModel(CJK_WINDOW_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { entries: priorEntries, leafId } = makeCjkPriorEntries(5);
    const workspace = makeWorkspace({ 'notes.txt': '小文件。' });
    const triggers: string[] = [];

    const { streamTurn } = createScriptedStream([
      // Turn 1 reports 9200 tokens AND queues a model-self-checkpoint that commits at end of Turn 1.
      // Because commit resets lastTurnUsage & baseline, Turn 2 must NOT fire a redundant threshold compaction.
      () => ({
        toolCalls: [
          makeCall('cp-1', 'context_checkpoint', {
            action: 'handoff_phase',
            summary: '已完成前五轮梳理',
            goal: '继续收尾',
            keepRecentTurns: 1,
          }),
        ],
        usage: {
          inputTokens: 9200,
          outputTokens: 60,
          totalInputTokens: 9200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reported: true,
        },
      }),
      () => ({
        toolCalls: [makeCall('rf-2', 'read_file', { path: 'notes.txt' })],
        usage: {
          inputTokens: 3200,
          outputTokens: 40,
          totalInputTokens: 3200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reported: true,
        },
      }),
      () => ({ text: '收尾完成。' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-commit-reset',
      prompt,
      model: CJK_WINDOW_MODEL,
      decision,
      diy,
      promptCache: new SessionPromptCache(),
      priorEntries,
      activeLeafId: leafId,
      workspace,
      streamTurn,
      contextPolicy: { thresholdPct: 78, keepRecentTurns: 1 },
      onLoopEvent: (ev) => {
        if (ev.type === 'compaction_done') triggers.push(ev.trigger);
      },
    });

    expect(res.ok).toBe(true);
    expect(res.compactionsTriggered).toBe(1);
    expect(triggers).toEqual(['model-self-checkpoint']);
  });

  it('updates lastCheckSize to evaluated size when threshold compaction skips to prevent anti-thrash loops', async () => {
    const diy = makeDiy({ compactionThresholdPct: 78 });
    const prompt = '单轮短上下文测试防抖。';
    const decision = routeTaskAndModel(CJK_WINDOW_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const workspace = makeWorkspace({
      'tiny.txt': 'ok',
      'medium.txt': 'medium-output-segment-1234567890 '.repeat(45),
    });
    const triggers: string[] = [];

    const { streamTurn } = createScriptedStream([
      // Turn 1: single short turn -> Turn 2 threshold check sees 9200+delta (>7800), stages compaction,
      // cannot shrink (tokensAfter >= tokensBefore), so skips and records lastCheckSize = evaluated size (~9200+).
      () => ({
        toolCalls: [makeCall('t1', 'read_file', { path: 'tiny.txt' })],
        usage: {
          inputTokens: 9200,
          outputTokens: 40,
          totalInputTokens: 9200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reported: true,
        },
      }),
      // Turn 2: reports 8000 (> 7800 threshold, but 8000 + ~400 delta <= ~9200 lastCheckSize)
      // and adds a medium tool result that would be shrinkable if attempted. Anti-thrash must skip Turn 3 check.
      () => ({
        toolCalls: [makeCall('t2', 'read_file', { path: 'medium.txt' })],
        usage: {
          inputTokens: 8000,
          outputTokens: 40,
          totalInputTokens: 8000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reported: true,
        },
      }),
      // Turn 3: reports 9800 (> lastCheckSize), now Turn 4 check is allowed and commits compaction.
      () => ({
        toolCalls: [makeCall('t3', 'read_file', { path: 'medium.txt' })],
        usage: {
          inputTokens: 9800,
          outputTokens: 40,
          totalInputTokens: 9800,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reported: true,
        },
      }),
      () => ({ text: '防抖测试通过。' }),
    ]);

    const res = await runAdaptiveAgentLoop({
      sessionId: 'sess-skip-antithrash',
      prompt,
      model: CJK_WINDOW_MODEL,
      decision,
      diy,
      promptCache: new SessionPromptCache(),
      workspace,
      streamTurn,
      maxTurns: 6,
      contextPolicy: { thresholdPct: 78, keepRecentTurns: 1 },
      onLoopEvent: (ev) => {
        if (ev.type === 'compaction_done') triggers.push(ev.trigger);
      },
    });

    expect(res.ok).toBe(true);
    expect(res.turnsExecuted).toBe(4);
    expect(res.compactionsTriggered).toBe(1);
    expect(triggers).toEqual(['threshold']);
    // Compaction happened only before Turn 4 (after t3), not before Turn 3 (after t2)
    const compIdx = res.entries.findIndex((e) => e.kind === 'compaction');
    const t3Idx = res.entries.findIndex((e) => e.kind === 'tool_result' && e.toolCallId === 't3');
    expect(compIdx).toBeGreaterThan(t3Idx);
  });
});
