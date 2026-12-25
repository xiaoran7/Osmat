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
