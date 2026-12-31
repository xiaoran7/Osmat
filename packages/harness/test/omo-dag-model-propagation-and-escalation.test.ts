import { describe, expect, it } from 'vitest';
import type {
  AgentWorkspaceOperations,
  DagNodeState,
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  WireConversationMessage,
  WireImageAttachment,
  WireStreamTurnResult,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  parseEscalationSignal,
  reconcileDecisionForModel,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';
import { IMAGE_OMITTED_PLACEHOLDER } from '../src/agent-loop-helpers.js';

const FAST_MODEL: ModelDescriptor = {
  id: 'openai/gpt-4.1-mini',
  displayName: 'GPT-4.1 Mini',
  provider: 'openai',
  tier: 'fast_weak',
  tierScore: 45,
  tierReasons: ['fast'],
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  reasoning: false,
  supportedEfforts: ['none', 'low'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const WORKHORSE_MODEL: ModelDescriptor = {
  id: 'openai/gpt-4o',
  displayName: 'GPT-4o',
  provider: 'openai',
  tier: 'workhorse',
  tierScore: 80,
  tierReasons: ['workhorse'],
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  reasoning: false,
  supportedEfforts: ['low', 'medium'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'openai/o3',
  displayName: 'o3 Frontier',
  provider: 'openai',
  tier: 'frontier',
  tierScore: 96,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 32_768,
  reasoning: true,
  supportedEfforts: ['medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'openai-responses',
};

const TEXT_ONLY_FRONTIER_MODEL: ModelDescriptor = {
  id: 'deepseek/deepseek-r1-text',
  displayName: 'DeepSeek R1 Text',
  provider: 'deepseek',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier-text'],
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['medium', 'high'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const VISION_FAST_MODEL: ModelDescriptor = {
  id: 'google/gemini-vision-worker',
  displayName: 'Gemini Vision Worker',
  provider: 'google',
  tier: 'fast_weak',
  tierScore: 48,
  tierReasons: ['fast-vision'],
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  reasoning: false,
  supportedEfforts: ['none', 'low'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const SAMPLE_IMAGE: WireImageAttachment = {
  mediaType: 'image/png',
  dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  name: 'ui.png',
};

const DIY: OsmatDiyProfile = {
  profileName: 'OMO DAG Model Propagation & Escalation Guards Test',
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
  enabledPlugins: [],
};

function createMemWorkspace(): AgentWorkspaceOperations {
  const files = new Map<string, string>([
    ['src/a.ts', 'export const a = 1;\n'],
    ['src/b.ts', 'export const b = 2;\n'],
  ]);
  return {
    rootDir: '/tmp/osmat-dag-guards-test',
    listFiles: async () => [...files.keys()].map((path) => ({ path, bytes: files.get(path)?.length ?? 0 })),
    readFile: async (req) => {
      const content = files.get(req.path);
      if (content === undefined) {
        return { ok: false, path: req.path, content: '', totalLines: 0, truncated: false, error: 'Not found' };
      }
      return { ok: true, path: req.path, content, totalLines: 1, truncated: false, readToken: `tok-${req.path}` };
    },
    writeFile: async (req) => {
      files.set(req.path, req.content);
      return { ok: true, path: req.path, bytesWritten: req.content.length };
    },
    execShell: async () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '' }),
  };
}

function makeOkTurn(
  model: ModelDescriptor,
  text: string,
  toolCalls: WireStreamTurnResult['toolCalls'] = [],
): WireStreamTurnResult {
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

function makeErrTurn(model: ModelDescriptor, errorMessage: string): WireStreamTurnResult {
  return {
    ok: false,
    protocolUsed: model.preferredWireApi,
    stopReason: 'error',
    thinking: '',
    text: '',
    toolCalls: [],
    resolvedModel: model.id,
    resolvedProvider: model.provider,
    ttftMs: 1,
    errorMessage,
    usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

describe('@osmat/harness — OMO DAG model propagation and escalation guards', () => {
  it('uses the worker model effort range when Wave 1 changes models', async () => {
    const prompt = 'Refactor multi-module architecture and delegate specialist checks';
    const worker: ModelDescriptor = { ...FAST_MODEL, reasoning: true, supportedEfforts: ['low'] };
    const efforts: string[] = [];
    await runAdaptiveAgentLoop({
      prompt, sessionId: 'wave1-effort', model: FRONTIER_MODEL, availableModels: [FRONTIER_MODEL, worker],
      decision: routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag'),
      diy: DIY, workspace: createMemWorkspace(),
      streamTurn: async req => {
        if (req.model.id === worker.id) efforts.push(req.effort);
        return makeOkTurn(req.model, 'Done');
      },
    });
    expect(efforts).toEqual(['low', 'low']);
  });

  it('propagates escalated activeModel to both single sequential and concurrent readonly delegate_subagent calls', async () => {
    const prompt = 'Refactor multi-module architecture and delegate specialist checks';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const delegatedModelsByRole = new Map<string, string>();
    const delegatedEfforts: string[] = [];
    const mainTurnModels: string[] = [];
    let mainTurn = 0;

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_escalated_subagent_prop',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          const sys = req.systemBlocks.join('\n');
          if (sys.includes('explore:')) {
            return makeOkTurn(req.model, 'Detected circular cross-package state.\nESCALATE: deep-high — circular architecture');
          }
          if (sys.includes('quick:')) {
            return makeOkTurn(req.model, 'Baseline checks extracted.');
          }
          const roleMatch = sys.match(/delegated child specialist \(([^,]+),/);
          if (roleMatch?.[1]) {
            delegatedModelsByRole.set(roleMatch[1], req.model.id);
            delegatedEfforts.push(req.effort);
          }
          return makeOkTurn(req.model, 'Subagent report complete.');
        }

        mainTurn += 1;
        mainTurnModels.push(req.model.id);
        if (mainTurn === 1) {
          // Single sequential delegate_subagent call (uses executeDelegatedSubagentForLoop directly)
          const singleInput = { role: 'SingleAuditor', task: 'Inspect src/a.ts', readonly: true };
          return makeOkTurn(req.model, '', [
            { id: 'tc_sub_single', name: 'delegate_subagent', input: singleInput, inputJson: JSON.stringify(singleInput) },
          ]);
        }
        if (mainTurn === 2) {
          // Two contiguous readonly delegate_subagent calls (uses planConcurrentReadonlySubagents prefetch)
          const batchA = { role: 'BatchAuditorA', task: 'Inspect src/a.ts', readonly: true };
          const batchB = { role: 'BatchAuditorB', task: 'Inspect src/b.ts', readonly: true };
          return makeOkTurn(req.model, '', [
            { id: 'tc_sub_batch_a', name: 'delegate_subagent', input: batchA, inputJson: JSON.stringify(batchA) },
            { id: 'tc_sub_batch_b', name: 'delegate_subagent', input: batchB, inputJson: JSON.stringify(batchB) },
          ]);
        }
        return makeOkTurn(req.model, 'All escalated checks finished.');
      },
    });

    expect(res.ok).toBe(true);
    expect(res.resolvedModel).toBe(FRONTIER_MODEL.id);
    expect(mainTurnModels).toEqual([FRONTIER_MODEL.id, FRONTIER_MODEL.id, FRONTIER_MODEL.id]);
    expect(delegatedModelsByRole.get('SingleAuditor')).toBe(FRONTIER_MODEL.id);
    expect(delegatedModelsByRole.get('BatchAuditorA')).toBe(FRONTIER_MODEL.id);
    expect(delegatedModelsByRole.get('BatchAuditorB')).toBe(FRONTIER_MODEL.id);
    expect(delegatedEfforts).toEqual(['high', 'high', 'high']);
  });

  it('preserves user-selected frontier options.model and syncs dag-deep-low.assignedModel when all Wave 1 workers fail', async () => {
    const prompt = 'Refactor multi-module architecture under rate limits';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const dagSnapshots: DagNodeState[][] = [];
    const mainTurnModels: string[] = [];

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_all_wave1_fail',
      model: FRONTIER_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      onLoopEvent: (ev) => {
        if (ev.type === 'dag_update') dagSnapshots.push(ev.nodes);
      },
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          return makeErrTurn(req.model, 'HTTP 429: fast discovery rate limited');
        }
        mainTurnModels.push(req.model.id);
        return makeOkTurn(req.model, 'Completed on user-selected frontier model.');
      },
    });

    expect(res.ok).toBe(true);
    expect(mainTurnModels).toEqual([FRONTIER_MODEL.id]);
    expect(res.resolvedModel).toBe(FRONTIER_MODEL.id);
    // Snapshot 2 is emitted right after Wave 1 completes and dag-deep-low transitions to running
    const postWave1 = dagSnapshots[2];
    expect(postWave1?.find((n) => n.id === 'dag-explore')?.status).toBe('failed');
    expect(postWave1?.find((n) => n.id === 'dag-quick')?.status).toBe('failed');
    expect(postWave1?.find((n) => n.id === 'dag-deep-low')).toMatchObject({
      status: 'running',
      residency: 'resident',
      assignedModel: FRONTIER_MODEL.id,
    });
  });

  it('still resolves deep-low workhorse model when at least one Wave 1 worker succeeds', async () => {
    const prompt = 'Refactor multi-module architecture with partial Wave 1 recovery';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const mainTurnModels: string[] = [];
    let wave1Calls = 0;

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_partial_wave1_ok',
      model: FRONTIER_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          wave1Calls += 1;
          return wave1Calls === 1
            ? makeErrTurn(req.model, 'Transient worker error')
            : makeOkTurn(req.model, 'Constraints extracted cleanly.');
        }
        mainTurnModels.push(req.model.id);
        return makeOkTurn(req.model, 'Completed on workhorse model.');
      },
    });

    expect(res.ok).toBe(true);
    expect(mainTurnModels).toEqual([WORKHORSE_MODEL.id]);
    expect(res.resolvedModel).toBe(WORKHORSE_MODEL.id);
  });

  const directive = 'ESCALATE: deep-high';
  it.each([
    ['directive beyond the context limit', 'x'.repeat(2500) + '\n' + directive, FRONTIER_MODEL.id],
    ['directive beyond the report limit', 'x'.repeat(8100) + '\n' + directive, FRONTIER_MODEL.id],
    ['example cut at the category', 'x'.repeat(2399 - directive.length) + '\n' + directive + ' is only an example', WORKHORSE_MODEL.id],
  ])('uses the complete Wave 1 reply for escalation: %s', async (_label, report, expectedModel) => {
    const prompt = 'Refactor multi-module architecture';
    const result = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_long_report',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision: routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag'),
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        const explore = req.sessionId.includes('-sub-') && req.systemBlocks.join('\n').includes('explore:');
        return makeOkTurn(req.model, explore ? report : 'Done.');
      },
    });
    expect(result.ok).toBe(true);
    expect(result.resolvedModel).toBe(expectedModel);
  });

  it('rejects negated, quoted, blockquoted, inline, and fenced ESCALATE mentions while parsing standalone directives', async () => {
    // Negated & mid-sentence prose
    expect(parseEscalationSignal('No need to ESCALATE: ultrabrain')).toBeNull();
    expect(parseEscalationSignal('Do not ESCALATE: deep-high — task is simple')).toBeNull();
    expect(parseEscalationSignal('Worker blocked -> ESCALATE: deep-high — inline arrow')).toBeNull();

    // Quoted prompt instructions & blockquotes
    expect(parseEscalationSignal('"ESCALATE: deep-high — <reason>"')).toBeNull();
    expect(parseEscalationSignal("'ESCALATE: ultrabrain'")).toBeNull();
    expect(parseEscalationSignal('`ESCALATE: deep-high`')).toBeNull();
    expect(parseEscalationSignal('> ESCALATE: deep-high — quoted guideline')).toBeNull();
    expect(
      parseEscalationSignal('If complex, emit "ESCALATE: deep-high — <reason>" on its own line in your report.'),
    ).toBeNull();

    // Fenced code blocks (backticks and tildes, plus inline triple backticks)
    expect(parseEscalationSignal('```text\nESCALATE: deep-high — example inside fence\n```')).toBeNull();
    expect(parseEscalationSignal('~~~\nESCALATE: ultrabrain\n~~~')).toBeNull();
    expect(parseEscalationSignal('```ESCALATE: deep-high```')).toBeNull();

    // Standalone directives succeed (including indented, multi-line, and after closed fences)
    expect(parseEscalationSignal('ESCALATE: deep-high')).toEqual({
      targetCategory: 'deep-high',
      reason: '触发架构复杂度边界，升级至 deep-high 节点处理。',
    });
    expect(parseEscalationSignal('  ESCALATE: ultrabrain — cross-package lock cycle  ')).toEqual({
      targetCategory: 'ultrabrain',
      reason: 'cross-package lock cycle',
    });
    expect(
      parseEscalationSignal('```md\nESCALATE: quick — ignored example\n```\nSummary complete.\nESCALATE: deep-high — real boundary'),
    ).toEqual({
      targetCategory: 'deep-high',
      reason: 'real boundary',
    });
    expect(
      parseEscalationSignal('Inline ```ESCALATE: quick``` note.\nESCALATE: deep-high — valid standalone line'),
    ).toEqual({
      targetCategory: 'deep-high',
      reason: 'valid standalone line',
    });

    // Live OMO-DAG run must not escalate when Wave 1 worker mentions ESCALATE in negated/quoted prose
    const prompt = 'Simple rename across two files';
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const mainTurnModels: string[] = [];

    const res = await runAdaptiveAgentLoop({
      prompt,
      sessionId: 's_dag_no_false_escalate',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, WORKHORSE_MODEL, FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          return makeOkTurn(
            req.model,
            'Task is straightforward. No need to ESCALATE: ultrabrain.\n> ESCALATE: deep-high — quoted rule',
          );
        }
        mainTurnModels.push(req.model.id);
        return makeOkTurn(req.model, 'Done without false escalation.');
      },
    });

    expect(res.ok).toBe(true);
    expect(mainTurnModels).toEqual([WORKHORSE_MODEL.id]);
    expect(res.resolvedModel).toBe(WORKHORSE_MODEL.id);
  });

  it('reconcileDecisionForModel toggles only multimodal-context-firewall while honoring forcedGuards and modalitiesUnknown', () => {
    const textDecision = routeTaskAndModel(TEXT_ONLY_FRONTIER_MODEL, analyzeTaskPrompt('Inspect UI', 'desktop'), DIY, 'omo-dag');
    expect(textDecision.enabledGuards).toContain('multimodal-context-firewall');

    // Switching to vision removes only multimodal-context-firewall and preserves all other fields
    const forVision = reconcileDecisionForModel(textDecision, VISION_FAST_MODEL, DIY);
    expect(forVision.enabledGuards).not.toContain('multimodal-context-firewall');
    expect(forVision).toMatchObject({
      requestedMode: textDecision.requestedMode,
      resolvedMode: textDecision.resolvedMode,
      executionPlane: textDecision.executionPlane,
      recommendedEffort: textDecision.recommendedEffort,
      activeTools: textDecision.activeTools,
      deferredTools: textDecision.deferredTools,
      selfCompactionEnabled: textDecision.selfCompactionEnabled,
      hashlineEnabled: textDecision.hashlineEnabled,
      cacheStrategy: textDecision.cacheStrategy,
    });
    expect(forVision.enabledGuards).toEqual(textDecision.enabledGuards.filter((g) => g !== 'multimodal-context-firewall'));

    // Switching back to text-only re-adds multimodal-context-firewall
    const backToText = reconcileDecisionForModel(forVision, TEXT_ONLY_FRONTIER_MODEL, DIY);
    expect(backToText.enabledGuards).toContain('multimodal-context-firewall');

    // modalitiesUnknown never forces firewall unless diy.forcedGuards requests it
    const unknownModalityModel: ModelDescriptor = { ...FAST_MODEL, modalitiesUnknown: true };
    const forUnknown = reconcileDecisionForModel(textDecision, unknownModalityModel, DIY);
    expect(forUnknown.enabledGuards).not.toContain('multimodal-context-firewall');

    // diy.forcedGuards always preserves/enables firewall even for vision or unknown-modality models
    const forcedDiy: OsmatDiyProfile = { ...DIY, forcedGuards: ['multimodal-context-firewall'] };
    expect(reconcileDecisionForModel(forVision, VISION_FAST_MODEL, forcedDiy).enabledGuards).toContain('multimodal-context-firewall');
    expect(reconcileDecisionForModel(forUnknown, unknownModalityModel, forcedDiy).enabledGuards).toContain('multimodal-context-firewall');
  });

  it('delivers user images to vision multimodal-looker worker spawned under a text-only primary model', async () => {
    const prompt = 'Analyze the attached UI screenshot and report layout defects';
    const decision = routeTaskAndModel(TEXT_ONLY_FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    expect(decision.enabledGuards).toContain('multimodal-context-firewall');

    let visionWorkerImageCount = -1;
    let visionWorkerSystem = '';
    const res = await runAdaptiveAgentLoop({
      prompt,
      images: [SAMPLE_IMAGE],
      sessionId: 's_dag_text_primary_vision_worker',
      model: TEXT_ONLY_FRONTIER_MODEL,
      availableModels: [FAST_MODEL, VISION_FAST_MODEL, TEXT_ONLY_FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-') && req.model.id === VISION_FAST_MODEL.id) {
          const userMsg = req.messages.find((m) => m.role === 'user');
          visionWorkerImageCount = userMsg?.images?.length ?? 0;
          visionWorkerSystem = req.systemBlocks.join('\n');
          return makeOkTurn(req.model, 'Detected clipped header button in screenshot.');
        }
        return makeOkTurn(req.model, 'Completed analysis.');
      },
    });

    expect(res.ok).toBe(true);
    expect(visionWorkerImageCount).toBe(1);
    expect(visionWorkerSystem).not.toContain('multimodal-context-firewall');
  });

  it('keeps images stripped on vision multimodal-looker worker when diy.forcedGuards forces multimodal-context-firewall', async () => {
    const prompt = 'Analyze the attached UI screenshot under strict firewall policy';
    const forcedDiy: OsmatDiyProfile = { ...DIY, forcedGuards: ['multimodal-context-firewall'] };
    const decision = routeTaskAndModel(TEXT_ONLY_FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), forcedDiy, 'omo-dag');

    let visionWorkerImageCount = -1;
    const res = await runAdaptiveAgentLoop({
      prompt,
      images: [SAMPLE_IMAGE],
      sessionId: 's_dag_forced_firewall_vision_worker',
      model: TEXT_ONLY_FRONTIER_MODEL,
      availableModels: [FAST_MODEL, VISION_FAST_MODEL, TEXT_ONLY_FRONTIER_MODEL],
      decision,
      diy: forcedDiy,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-') && req.model.id === VISION_FAST_MODEL.id) {
          const userMsg = req.messages.find((m) => m.role === 'user');
          visionWorkerImageCount = userMsg?.images?.length ?? 0;
          return makeOkTurn(req.model, 'Processed text-only constraints.');
        }
        return makeOkTurn(req.model, 'Completed under forced firewall.');
      },
    });

    expect(res.ok).toBe(true);
    expect(visionWorkerImageCount).toBe(0);
  });

  it('strips wire images, emits IMAGE_OMITTED_PLACEHOLDER, and blocks phone/desktop screenshots on Wave 2 vision-to-text escalation', async () => {
    const decision = routeTaskAndModel(WORKHORSE_MODEL, analyzeTaskPrompt('screenshot', 'desktop'), DIY, 'omo-dag');
    expect(decision.enabledGuards).not.toContain('multimodal-context-firewall');

    const priorEntries: SessionTreeEntry[] = [
      {
        id: 'prior-u1',
        parentId: null,
        timestamp: '2026-01-01T00:00:00.000Z',
        harnessMode: 'omo-dag',
        kind: 'user',
        title: 'Prior Image Turn',
        content: '',
        images: [SAMPLE_IMAGE],
      },
      {
        id: 'prior-a1',
        parentId: 'prior-u1',
        timestamp: '2026-01-01T00:00:01.000Z',
        harnessMode: 'omo-dag',
        kind: 'assistant',
        title: 'Prior Reply',
        content: 'Previous screenshot reviewed.',
      },
    ];

    const wave2Snapshots: Array<{ modelId: string; messages: WireConversationMessage[]; system: string }> = [];
    let mainTurn = 0;

    const res = await runAdaptiveAgentLoop({
      prompt: '',
      images: [SAMPLE_IMAGE],
      priorEntries,
      activeLeafId: 'prior-a1',
      sessionId: 's_dag_wave2_vision_to_text',
      model: WORKHORSE_MODEL,
      availableModels: [FAST_MODEL, VISION_FAST_MODEL, WORKHORSE_MODEL, TEXT_ONLY_FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      hostCapabilities: { platform: 'desktop', workspaceRoot: '/tmp/osmat-dag-guards-test', adbDevicesCount: 1 },
      hostHandlers: {
        phoneScreenObserve: async () => ({
          ok: true,
          screen: 'home',
          screenshotBase64: SAMPLE_IMAGE.dataBase64,
        }),
        desktopInspect: async () => ({
          ok: true,
          windowTitle: 'Settings',
          screenshotPngBase64: SAMPLE_IMAGE.dataBase64,
        }),
      },
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          const sys = req.systemBlocks.join('\n');
          if (sys.includes('explore:')) {
            return makeOkTurn(req.model, 'Needs deep text reasoning.\nESCALATE: deep-high — complex invariant audit');
          }
          return makeOkTurn(req.model, 'Baseline constraints gathered.');
        }

        mainTurn += 1;
        wave2Snapshots.push({
          modelId: req.model.id,
          messages: req.messages.map((m) => ({ ...m })),
          system: req.systemBlocks.join('\n'),
        });
        if (mainTurn === 1) {
          return makeOkTurn(req.model, '', [
            { id: 'tc_phone_obs', name: 'phone_screen_observe', input: { includeScreenshot: true }, inputJson: '{"includeScreenshot":true}' },
            { id: 'tc_desk_obs', name: 'desktop_inspect', input: { action: 'capture_window', hwnd: '1234' }, inputJson: '{"action":"capture_window","hwnd":"1234"}' },
          ]);
        }
        return makeOkTurn(req.model, 'Escalated text-only audit complete.');
      },
    });

    expect(res.ok).toBe(true);
    expect(res.resolvedModel).toBe(TEXT_ONLY_FRONTIER_MODEL.id);
    expect(wave2Snapshots.length).toBe(2);

    const turn1 = wave2Snapshots[0]!;
    expect(turn1.modelId).toBe(TEXT_ONLY_FRONTIER_MODEL.id);
    expect(turn1.system).toContain('multimodal-context-firewall');

    // Both prior and current user messages must have images stripped and emit IMAGE_OMITTED_PLACEHOLDER
    const userMsgs = turn1.messages.filter((m) => m.role === 'user');
    expect(userMsgs.length).toBe(2);
    for (const msg of userMsgs) {
      expect(msg.images).toBeUndefined();
      expect(msg.content).toContain(IMAGE_OMITTED_PLACEHOLDER);
    }

    // Turn 2 tool results from phone_screen_observe and desktop_inspect must have screenshots stripped
    const turn2 = wave2Snapshots[1]!;
    const toolResults = turn2.messages.filter((m) => m.role === 'tool_result');
    expect(toolResults.length).toBe(2);
    for (const tr of toolResults) {
      expect(tr.images).toBeUndefined();
    }
    const phoneRes = toolResults.find((m) => m.role === 'tool_result' && m.toolName === 'phone_screen_observe');
    const deskRes = toolResults.find((m) => m.role === 'tool_result' && m.toolName === 'desktop_inspect');
    expect(phoneRes?.content).toContain('"multimodalFirewallStripped":true');
    expect(deskRes?.content).not.toContain('screenshotAttached');
    expect(deskRes?.content).not.toContain('screenshotPngBase64');
    expect(res.guardsTriggered).toContain('multimodal-context-firewall');
  });

  it('restores allowImages and delivers user and prior images on Wave 2 text-to-vision switch', async () => {
    const decision = routeTaskAndModel(TEXT_ONLY_FRONTIER_MODEL, analyzeTaskPrompt('screenshot', 'desktop'), DIY, 'omo-dag');
    expect(decision.enabledGuards).toContain('multimodal-context-firewall');

    const priorEntries: SessionTreeEntry[] = [
      {
        id: 'prior-u1',
        parentId: null,
        timestamp: '2026-01-01T00:00:00.000Z',
        harnessMode: 'omo-dag',
        kind: 'user',
        title: 'Prior Image Turn',
        content: '',
        images: [SAMPLE_IMAGE],
      },
      {
        id: 'prior-a1',
        parentId: 'prior-u1',
        timestamp: '2026-01-01T00:00:01.000Z',
        harnessMode: 'omo-dag',
        kind: 'assistant',
        title: 'Prior Reply',
        content: 'Noted.',
      },
    ];

    let wave2ModelId = '';
    let wave2System = '';
    let wave2UserMessages: WireConversationMessage[] = [];

    const res = await runAdaptiveAgentLoop({
      prompt: '',
      images: [SAMPLE_IMAGE],
      priorEntries,
      activeLeafId: 'prior-a1',
      sessionId: 's_dag_wave2_text_to_vision',
      model: TEXT_ONLY_FRONTIER_MODEL,
      availableModels: [FAST_MODEL, VISION_FAST_MODEL, WORKHORSE_MODEL, TEXT_ONLY_FRONTIER_MODEL],
      decision,
      diy: DIY,
      workspace: createMemWorkspace(),
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          return makeOkTurn(req.model, 'Wave 1 visual discovery complete.');
        }
        wave2ModelId = req.model.id;
        wave2System = req.systemBlocks.join('\n');
        wave2UserMessages = req.messages.filter((m) => m.role === 'user');
        return makeOkTurn(req.model, 'Completed on vision workhorse.');
      },
    });

    expect(res.ok).toBe(true);
    expect(wave2ModelId).toBe(WORKHORSE_MODEL.id);
    expect(wave2System).not.toContain('multimodal-context-firewall');
    expect(wave2UserMessages.length).toBe(2);
    for (const msg of wave2UserMessages) {
      expect(msg.images?.length).toBe(1);
      expect(msg.content).not.toContain(IMAGE_OMITTED_PLACEHOLDER);
    }
  });
});
