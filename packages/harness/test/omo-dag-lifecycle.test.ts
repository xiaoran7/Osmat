import { describe, expect, it } from 'vitest';
import type {
  AgentWorkspaceOperations,
  DagNodeState,
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamTurnResult,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  planFrontierDag,
  resolveModelForDagCategory,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

const FAST_MODEL: ModelDescriptor = {
  id: 'haiku-4.5-fast',
  displayName: 'Haiku 4.5 Fast',
  provider: 'anthropic',
  tier: 'fast_weak',
  tierScore: 55,
  tierReasons: ['fast'],
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  reasoning: false,
  supportedEfforts: ['none', 'low'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const WORKHORSE_MODEL: ModelDescriptor = {
  id: 'sonnet-4.6-workhorse',
  displayName: 'Sonnet 4.6',
  provider: 'anthropic',
  tier: 'workhorse',
  tierScore: 84,
  tierReasons: ['workhorse'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const DIY: OsmatDiyProfile = {
  profileName: 'OMO DAG Lifecycle Test',
  selfHostedSiteUrl: 'https://osmat.example.internal',
  defaultExecutionPlane: 'hybrid-auto',
  defaultHarnessMode: 'omo-dag',
  liveApiEndpoint: 'https://mock.local/v1',
  liveApiKey: 'test-key',
  compactionThresholdPct: 80,
  enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: false,
  customSystemPreamble: '',
  tierOverrides: {},
  forcedGuards: [],
  enabledPlugins: ['magpie'],
};

function createMemWorkspace(): AgentWorkspaceOperations {
  const files = new Map<string, string>([['src/index.ts', 'export const ok = true;\n']]);
  return {
    rootDir: '/tmp/osmat-dag-test',
    listFiles: async () => [...files.keys()],
    readFile: async (p) => files.get(p) ?? '',
    writeFile: async (p, content) => { files.set(p, content); },
    execShell: async () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '' }),
  };
}

function makeOkTurn(model: ModelDescriptor, text: string, toolCalls: WireStreamTurnResult['toolCalls'] = []): WireStreamTurnResult {
  return {
    ok: true,
    protocolUsed: model.preferredWireApi,
    stopReason: toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    thinking: '',
    text,
    toolCalls,
    resolvedModel: model.id,
    resolvedProvider: model.provider,
    ttftMs: 1,
    usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

function assertAllTerminalPersisted(nodes: DagNodeState[] | undefined): void {
  expect(nodes && nodes.length > 0).toBe(true);
  for (const node of nodes!) {
    expect(['completed', 'escalated', 'failed', 'skipped']).toContain(node.status);
    expect(node.residency).toBe('persisted_only');
  }
}

describe('@osmat/harness — OMO DAG lifecycle, partial-failure recovery, and exit finalization', () => {
  it('restores both dag-mobile-op and dag-claim-receipt to pending/queued on Wave 1 mixed partial failure', async () => {
    const prompt = '协同手机控屏并在仓库重构多模块架构测试流水线';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'android'), DIY, 'omo-dag');
    const dagSnapshots: DagNodeState[][] = [];
    let subCalls = 0;

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_partial_fail',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      onLoopEvent: (ev) => {
        if (ev.type === 'dag_update') dagSnapshots.push(ev.nodes);
      },
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          subCalls += 1;
          if (subCalls === 1) {
            return {
              ok: false,
              protocolUsed: req.model.preferredWireApi,
              stopReason: 'error',
              thinking: '',
              text: '',
              toolCalls: [],
              resolvedModel: req.model.id,
              resolvedProvider: req.model.provider,
              ttftMs: 1,
              errorMessage: 'Wave 1 explore transient failure',
              usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            };
          }
          return makeOkTurn(req.model, 'Wave 1 quick constraints extracted.');
        }
        return makeOkTurn(req.model, 'Implemented and verified.');
      },
    });

    expect(res.ok).toBe(true);
    // Snapshot 0: initial planned, Snapshot 1: Wave 1 running, Snapshot 2: post-Wave-1 recovery, Snapshot 3: completed
    expect(dagSnapshots.length).toBeGreaterThanOrEqual(4);
    const afterWave1 = dagSnapshots[2]!;
    const byId = new Map(afterWave1.map((n) => [n.id, n]));
    expect(byId.get('dag-deep-low')).toMatchObject({ status: 'running', residency: 'resident' });
    expect(byId.get('dag-mobile-op')).toMatchObject({ status: 'pending', residency: 'queued' });
    expect(byId.get('dag-claim-receipt')).toMatchObject({ status: 'pending', residency: 'queued' });

    const finalSnapshot = dagSnapshots.at(-1)!;
    assertAllTerminalPersisted(finalSnapshot);
    expect(finalSnapshot.find((n) => n.id === 'dag-mobile-op')?.status).toBe('completed');
    expect(finalSnapshot.find((n) => n.id === 'dag-claim-receipt')?.status).toBe('completed');
  });

  it('finalizes and broadcasts DAG nodes when aborted during Wave 1', async () => {
    const prompt = '重构多模块架构并编排并行 DAG 测试流水线';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const controller = new AbortController();
    const dagSnapshots: DagNodeState[][] = [];

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_wave1_abort',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      signal: controller.signal,
      onLoopEvent: (ev) => {
        if (ev.type === 'dag_update') dagSnapshots.push(ev.nodes);
      },
      streamTurn: async (req) => {
        controller.abort();
        return makeOkTurn(req.model, 'Aborted mid-wave1');
      },
    });

    expect(res.ok).toBe(false);
    // Initial + Wave 1 running + Wave 1 abort finalized
    expect(dagSnapshots.length).toBe(3);
    const finalSnapshot = dagSnapshots.at(-1)!;
    assertAllTerminalPersisted(finalSnapshot);
    expect(finalSnapshot.find((n) => n.id === 'dag-explore')?.status).toBe('failed');
    expect(finalSnapshot.find((n) => n.id === 'dag-quick')?.status).toBe('failed');
    expect(finalSnapshot.find((n) => n.id === 'dag-deep-low')?.status).toBe('skipped');
    expect(finalSnapshot.find((n) => n.id === 'dag-claim-receipt')?.status).toBe('skipped');
  });

  it('finalizes liveDagNodes on main-loop finishAborted, wire stream error, and maxTurns exit paths', async () => {
    const prompt = '重构多模块架构并编排并行 DAG 测试流水线';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');

    // 1. Main-loop finishAborted (aborts during root turn)
    {
      const controller = new AbortController();
      const dagSnapshots: DagNodeState[][] = [];
      const res = await runAdaptiveAgentLoop({
        prompt,
        sessionId: 's_dag_main_abort',
        model: WORKHORSE_MODEL,
        availableModels: [FAST_MODEL, WORKHORSE_MODEL],
        decision,
        diy: DIY,
        workspace: createMemWorkspace(),
        signal: controller.signal,
        onLoopEvent: (ev) => {
          if (ev.type === 'dag_update') dagSnapshots.push(ev.nodes);
        },
        streamTurn: async (req) => {
          if (req.sessionId.includes('-sub-')) {
            return makeOkTurn(req.model, 'Wave 1 done');
          }
          controller.abort();
          return makeOkTurn(req.model, 'Aborted during main turn');
        },
      });
      expect(res.ok).toBe(false);
      const finalSnapshot = dagSnapshots.at(-1)!;
      assertAllTerminalPersisted(finalSnapshot);
      expect(finalSnapshot.find((n) => n.id === 'dag-deep-low')?.status).toBe('failed');
      expect(finalSnapshot.find((n) => n.id === 'dag-claim-receipt')?.status).toBe('skipped');
    }

    // 2. Wire stream error (!turnRes.ok)
    {
      const dagSnapshots: DagNodeState[][] = [];
      const res = await runAdaptiveAgentLoop({
        prompt,
        sessionId: 's_dag_wire_err',
        model: WORKHORSE_MODEL,
        availableModels: [FAST_MODEL, WORKHORSE_MODEL],
        decision,
        diy: DIY,
        workspace: createMemWorkspace(),
        onLoopEvent: (ev) => {
          if (ev.type === 'dag_update') dagSnapshots.push(ev.nodes);
        },
        streamTurn: async (req) => {
          if (req.sessionId.includes('-sub-')) {
            return makeOkTurn(req.model, 'Wave 1 done');
          }
          return {
            ok: false,
            protocolUsed: req.model.preferredWireApi,
            stopReason: 'error',
            thinking: '',
            text: '',
            toolCalls: [],
            resolvedModel: req.model.id,
            resolvedProvider: req.model.provider,
            ttftMs: 1,
            errorMessage: 'Upstream 502 Bad Gateway',
            usage: { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        },
      });
      expect(res.ok).toBe(false);
      const finalSnapshot = dagSnapshots.at(-1)!;
      assertAllTerminalPersisted(finalSnapshot);
      expect(finalSnapshot.find((n) => n.id === 'dag-deep-low')?.status).toBe('failed');
      expect(finalSnapshot.find((n) => n.id === 'dag-claim-receipt')?.status).toBe('skipped');
      const errEntry = res.entries.find((e) => e.title?.includes('Error'));
      assertAllTerminalPersisted(errEntry?.dagSnapshot);
    }

    // 3. maxTurns exhausted without final response
    {
      const dagSnapshots: DagNodeState[][] = [];
      const res = await runAdaptiveAgentLoop({
        prompt,
        sessionId: 's_dag_max_turns',
        model: WORKHORSE_MODEL,
        availableModels: [FAST_MODEL, WORKHORSE_MODEL],
        decision,
        diy: DIY,
        workspace: createMemWorkspace(),
        maxTurns: 1,
        onLoopEvent: (ev) => {
          if (ev.type === 'dag_update') dagSnapshots.push(ev.nodes);
        },
        streamTurn: async (req) => {
          if (req.sessionId.includes('-sub-')) {
            return makeOkTurn(req.model, 'Wave 1 done');
          }
          return makeOkTurn(req.model, '', [
            { id: 'tc_list', name: 'list_files', input: {}, inputJson: '{}' },
          ]);
        },
      });
      expect(res.ok).toBe(false);
      expect(res.errorMessage).toContain('maxTurns');
      const finalSnapshot = dagSnapshots.at(-1)!;
      assertAllTerminalPersisted(finalSnapshot);
      expect(finalSnapshot.find((n) => n.id === 'dag-deep-low')?.status).toBe('failed');
      expect(finalSnapshot.find((n) => n.id === 'dag-claim-receipt')?.status).toBe('skipped');
    }
  });

  it('assigns dag-explore to multimodal-looker when images are attached without visual keywords', async () => {
    const prompt = 'Fix this bug';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const withImageSnapshots: DagNodeState[][] = [];
    const textOnlySnapshots: DagNodeState[][] = [];
    const samplePng =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

    const withImageRes = await runAdaptiveAgentLoop({
      prompt,
      images: [{ mediaType: 'image/png', dataBase64: samplePng }],
      sessionId: 's_dag_visual_input',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      onLoopEvent: (ev) => {
        if (ev.type === 'dag_update') withImageSnapshots.push(ev.nodes);
      },
      streamTurn: async (req) => makeOkTurn(req.model, 'Done'),
    });
    expect(withImageRes.ok).toBe(true);
    expect(withImageSnapshots[0]?.find((n) => n.id === 'dag-explore')?.category).toBe('multimodal-looker');

    const textOnlyRes = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_text_only',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      onLoopEvent: (ev) => {
        if (ev.type === 'dag_update') textOnlySnapshots.push(ev.nodes);
      },
      streamTurn: async (req) => makeOkTurn(req.model, 'Done'),
    });
    expect(textOnlyRes.ok).toBe(true);
    expect(textOnlySnapshots[0]?.find((n) => n.id === 'dag-explore')?.category).toBe('unspecified-low');
  });
});

const OPENAI_FRONTIER: ModelDescriptor = {
  id: 'openai/gpt-5.4-pro',
  displayName: 'GPT-5.4 Pro',
  provider: 'openai',
  tier: 'frontier',
  tierScore: 95,
  tierReasons: ['frontier'],
  contextWindow: 400_000,
  maxOutputTokens: 64_000,
  reasoning: true,
  supportedEfforts: ['medium', 'high', 'xhigh'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'openai-responses',
};

const OPENAI_FAST_COMPAT: ModelDescriptor = {
  id: 'openai/gpt-4.1-mini',
  displayName: 'GPT-4.1 Mini',
  provider: 'openai',
  tier: 'fast_weak',
  tierScore: 36,
  tierReasons: ['fast'],
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  reasoning: false,
  supportedEfforts: ['none', 'low'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const GEMINI_PRO: ModelDescriptor = {
  id: 'google/gemini-2.5-pro',
  displayName: 'Gemini 2.5 Pro',
  provider: 'google',
  tier: 'frontier',
  tierScore: 90,
  tierReasons: ['frontier'],
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'gemini-generate-content',
};

const GEMINI_FLASH: ModelDescriptor = {
  id: 'gemini/gemini-2.5-flash',
  displayName: 'Gemini 2.5 Flash',
  provider: 'gemini',
  tier: 'fast_weak',
  tierScore: 38,
  tierReasons: ['fast'],
  contextWindow: 1_000_000,
  maxOutputTokens: 16_384,
  reasoning: false,
  supportedEfforts: ['none', 'low'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'gemini-generate-content',
};

const TERMUX_LOCAL: ModelDescriptor = {
  id: 'local/qwen3-8b-termux',
  displayName: 'Qwen3 8B (Termux)',
  provider: 'termux-local',
  tier: 'fast_weak',
  tierScore: 14,
  tierReasons: ['local'],
  contextWindow: 32_000,
  maxOutputTokens: 4_096,
  reasoning: false,
  supportedEfforts: ['none'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const VIRTUAL_GROUP: ModelDescriptor = {
  id: 'group/fast-flash',
  displayName: 'Magpie Virtual Group',
  provider: 'magpie-group',
  tier: 'fast_weak',
  tierScore: 22,
  tierReasons: ['virtual-group'],
  contextWindow: 64_000,
  maxOutputTokens: 8_192,
  reasoning: false,
  supportedEfforts: ['none', 'low'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
  isVirtualGroup: true,
};

const WORKBUDDY_FAST: ModelDescriptor = {
  id: 'workbuddy/deepseek-v4.1-flash',
  displayName: 'DeepSeek V4.1 Flash',
  provider: 'workbuddy',
  tier: 'fast_weak',
  tierScore: 35,
  tierReasons: ['fast'],
  contextWindow: 128_000,
  maxOutputTokens: 32_000,
  reasoning: true,
  supportedEfforts: ['low', 'medium'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

describe('@osmat/harness — OMO DAG provider and wire API compatibility filter', () => {
  const MIXED_CATALOG: ModelDescriptor[] = [
    OPENAI_FRONTIER,
    WORKHORSE_MODEL,
    FAST_MODEL,
    GEMINI_PRO,
    GEMINI_FLASH,
    WORKBUDDY_FAST,
    VIRTUAL_GROUP,
    TERMUX_LOCAL,
  ];

  it('restricts direct OpenAI endpoints to compatible OpenAI models and completes live omo-dag runs without cross-provider calls', async () => {
    const endpoint = 'https://api.openai.com/v1';
    const profile = analyzeTaskPrompt('Refactor multi-module architecture and verify', 'desktop');

    // Without another OpenAI model in catalog, all categories fall back to primaryModel
    expect(resolveModelForDagCategory('quick', OPENAI_FRONTIER, MIXED_CATALOG, endpoint).id).toBe(OPENAI_FRONTIER.id);
    expect(resolveModelForDagCategory('deep-low', OPENAI_FRONTIER, MIXED_CATALOG, endpoint).id).toBe(OPENAI_FRONTIER.id);
    const planned = planFrontierDag(profile, OPENAI_FRONTIER, MIXED_CATALOG, endpoint);
    expect(planned.every((node) => node.assignedModel === OPENAI_FRONTIER.id)).toBe(true);

    // With a compatible OpenAI fast model, quick picks it while excluding non-OpenAI / incompatible wire APIs
    const mislabeledWire: ModelDescriptor = { ...OPENAI_FAST_COMPAT, id: 'openai/bad-wire', tierScore: 10, preferredWireApi: 'anthropic-messages' };
    const withOpenAiFast = [...MIXED_CATALOG, OPENAI_FAST_COMPAT, mislabeledWire];
    expect(resolveModelForDagCategory('quick', OPENAI_FRONTIER, withOpenAiFast, endpoint).id).toBe(OPENAI_FAST_COMPAT.id);

    // Live loop against https://api.openai.com/v1 must reject cross-provider requests with 404 and still succeed
    const dispatchedModels: string[] = [];
    const openaiDiy: OsmatDiyProfile = { ...DIY, liveApiEndpoint: endpoint };
    const decision = routeTaskAndModel(OPENAI_FRONTIER, profile, openaiDiy, 'omo-dag');
    const res = await runAdaptiveAgentLoop({
      prompt: 'Refactor multi-module architecture and verify',
      sessionId: 's_dag_direct_openai',
      model: OPENAI_FRONTIER,
      availableModels: MIXED_CATALOG,
      decision,
      diy: openaiDiy,
      endpointBase: endpoint,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        dispatchedModels.push(req.model.id);
        if (req.model.provider !== 'openai') {
          return {
            ok: false,
            protocolUsed: req.model.preferredWireApi,
            stopReason: 'error',
            thinking: '',
            text: '',
            toolCalls: [],
            resolvedModel: req.model.id,
            resolvedProvider: req.model.provider,
            ttftMs: 1,
            errorMessage: `HTTP 404: model ${req.model.id} not found on api.openai.com`,
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return makeOkTurn(req.model, req.sessionId.includes('-sub-') ? 'Discovery complete.' : 'Final answer.');
      },
    });
    expect(res.ok).toBe(true);
    expect(dispatchedModels.length).toBeGreaterThanOrEqual(3);
    expect(dispatchedModels.every((id) => id === OPENAI_FRONTIER.id)).toBe(true);
  });

  it('restricts direct Anthropic, Gemini, Azure OpenAI, and /openai compat endpoints to same normalized provider and wire API', () => {
    const anthropicBadWire: ModelDescriptor = { ...FAST_MODEL, id: 'anthropic/bad-compat', tierScore: 10, preferredWireApi: 'openai-completions' };
    expect(
      resolveModelForDagCategory('quick', WORKHORSE_MODEL, [...MIXED_CATALOG, anthropicBadWire], 'https://api.anthropic.com').id,
    ).toBe(FAST_MODEL.id);
    expect(
      resolveModelForDagCategory('deep-high', WORKHORSE_MODEL, MIXED_CATALOG, 'https://api.anthropic.com').id,
    ).toBe(WORKHORSE_MODEL.id);

    // Direct Gemini normalizes provider 'google' and 'gemini' together
    expect(
      resolveModelForDagCategory('quick', GEMINI_PRO, MIXED_CATALOG, 'https://generativelanguage.googleapis.com/v1beta').id,
    ).toBe(GEMINI_FLASH.id);

    // /openai compat path restricts to openai-completions and same normalized provider
    const geminiCompatPro: ModelDescriptor = { ...GEMINI_PRO, preferredWireApi: 'openai-completions' };
    const geminiCompatFlash: ModelDescriptor = { ...GEMINI_FLASH, preferredWireApi: 'openai-completions' };
    expect(
      resolveModelForDagCategory(
        'quick',
        geminiCompatPro,
        [...MIXED_CATALOG, geminiCompatPro, geminiCompatFlash],
        'https://generativelanguage.googleapis.com/v1beta/openai',
      ).id,
    ).toBe(geminiCompatFlash.id);

    // Azure OpenAI host restricts to OpenAI models
    expect(
      resolveModelForDagCategory('quick', OPENAI_FRONTIER, MIXED_CATALOG, 'https://contoso.openai.azure.com/openai/v1').id,
    ).toBe(OPENAI_FRONTIER.id);
  });

  it('excludes termux-local and virtual group models unless primaryModel belongs to them, while preserving multi-provider gateway escalation and prompt_compiled', async () => {
    const gatewayEndpoint = 'http://127.0.0.1:3425/v1';
    // On multi-provider gateway, local/* and group/* are excluded for cloud primaryModel
    expect(resolveModelForDagCategory('quick', OPENAI_FRONTIER, MIXED_CATALOG, gatewayEndpoint).id).toBe(WORKBUDDY_FAST.id);
    // When primaryModel IS local/* or group/*, that category remains allowed
    expect(resolveModelForDagCategory('quick', TERMUX_LOCAL, [TERMUX_LOCAL, WORKBUDDY_FAST], gatewayEndpoint).id).toBe(TERMUX_LOCAL.id);
    expect(resolveModelForDagCategory('quick', VIRTUAL_GROUP, [VIRTUAL_GROUP, WORKBUDDY_FAST], gatewayEndpoint).id).toBe(VIRTUAL_GROUP.id);

    // Multi-provider gateway escalation switches Wave 2 model and emits prompt_compiled once for the switch
    const promptCompiledEvents: Array<{ text: string; fromCache: boolean }> = [];
    const gatewayDiy: OsmatDiyProfile = { ...DIY, liveApiEndpoint: gatewayEndpoint };
    const decision = routeTaskAndModel(
      GEMINI_FLASH,
      analyzeTaskPrompt('deep multi-file architectural refactor', 'desktop'),
      gatewayDiy,
      'omo-dag',
    );
    const res = await runAdaptiveAgentLoop({
      prompt: 'Refactor architecture across modules',
      sessionId: 's_dag_gateway_escalate',
      model: GEMINI_FLASH,
      availableModels: [GEMINI_FLASH, TERMUX_LOCAL, VIRTUAL_GROUP, WORKHORSE_MODEL, OPENAI_FRONTIER],
      decision,
      diy: gatewayDiy,
      endpointBase: gatewayEndpoint,
      workspace: createMemWorkspace(),
      onLoopEvent: (ev) => {
        if (ev.type === 'prompt_compiled') {
          promptCompiledEvents.push({ text: ev.prompt.systemBlocks.join('\n'), fromCache: ev.fromCache });
        }
      },
      streamTurn: async (req) => {
        expect(req.model.id).not.toBe(TERMUX_LOCAL.id);
        expect(req.model.id).not.toBe(VIRTUAL_GROUP.id);
        if (req.sessionId.includes('-sub-')) {
          return makeOkTurn(req.model, 'ESCALATE: deep-high — cross-module boundary detected.');
        }
        return makeOkTurn(req.model, 'Escalated plan complete.');
      },
    });
    expect(res.ok).toBe(true);
    expect(res.resolvedModel).toBe(OPENAI_FRONTIER.id);
    // Initial prompt compile for GEMINI_FLASH + single recompile for OPENAI_FRONTIER (no duplicate compile on turn 1)
    expect(promptCompiledEvents).toHaveLength(2);
    expect(promptCompiledEvents[0]?.fromCache).toBe(false);
    expect(promptCompiledEvents[0]?.text).toContain(`model="${GEMINI_FLASH.id}"`);
    expect(promptCompiledEvents[1]?.fromCache).toBe(false);
    expect(promptCompiledEvents[1]?.text).toContain(`model="${OPENAI_FRONTIER.id}"`);
  });

  it('enforces both multimodal-looker routing and endpoint provider filtering when images are attached on a direct single-provider endpoint', async () => {
    const endpoint = 'https://api.openai.com/v1';
    const samplePng =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const openaiDiy: OsmatDiyProfile = { ...DIY, liveApiEndpoint: endpoint };
    const profile = analyzeTaskPrompt('Fix this bug', 'desktop');
    profile.hasVisualInput = true;
    const decision = routeTaskAndModel(OPENAI_FRONTIER, profile, openaiDiy, 'omo-dag');
    const dagSnapshots: DagNodeState[][] = [];
    const dispatchedModels: string[] = [];

    const res = await runAdaptiveAgentLoop({
      prompt: 'Fix this bug',
      images: [{ mediaType: 'image/png', dataBase64: samplePng }],
      sessionId: 's_dag_visual_direct_openai',
      model: OPENAI_FRONTIER,
      availableModels: MIXED_CATALOG,
      decision,
      diy: openaiDiy,
      endpointBase: endpoint,
      workspace: createMemWorkspace(),
      onLoopEvent: (ev) => {
        if (ev.type === 'dag_update') dagSnapshots.push(ev.nodes);
      },
      streamTurn: async (req) => {
        dispatchedModels.push(req.model.id);
        return makeOkTurn(req.model, 'Done');
      },
    });

    expect(res.ok).toBe(true);
    const exploreNode = dagSnapshots[0]?.find((n) => n.id === 'dag-explore');
    expect(exploreNode?.category).toBe('multimodal-looker');
    expect(exploreNode?.assignedModel).toBe(OPENAI_FRONTIER.id);
    expect(dispatchedModels.every((id) => id === OPENAI_FRONTIER.id)).toBe(true);
  });
});
