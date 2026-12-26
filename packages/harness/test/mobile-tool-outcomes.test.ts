import { describe, expect, it } from 'vitest';
import type {
  ExtendedHostToolHandlers,
  GuardrailId,
  HarnessDecision,
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  DeclarativeMemoryStore,
  SkillsRegistry,
  analyzeTaskPrompt,
  dispatchExtendedProductionTool,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';
import { extractAgedCheckpointSignals } from '../src/checkpoint-extractor.js';

/**
 * Regression tests for unified mobile tool outcome normalization across
 * phone_screen_observe, phone_screen_launch, and phone_screen_act.
 * Author: Tanner
 */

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
  preferredWireApi: 'openai-completions',
};

const BASE_DECISION: HarnessDecision = {
  requestedMode: 'pi-sovereign',
  resolvedMode: 'pi-sovereign',
  executionPlane: 'phone-direct-api',
  recommendedEffort: 'medium',
  activeTools: ['phone_screen_observe', 'phone_screen_launch', 'phone_screen_act'],
  deferredTools: [],
  enabledGuards: [],
  selfCompactionEnabled: false,
  hashlineEnabled: false,
  rationale: ['unit-test'],
  cacheStrategy: 'transcript-incremental-system',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Mobile Tool Outcomes Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'phone-direct-api',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: false,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: ['repeat-call-circuit-breaker'],
    enabledPlugins: [],
    ...overrides,
  };
}

function createStubWorkspace(): WorkspaceOperations {
  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return [];
    },
    async readFile({ path }) {
      return {
        ok: false,
        path,
        content: '',
        totalLines: 0,
        returnedLines: 0,
        startLine: 1,
        endLine: 0,
        truncated: false,
        lineEnding: 'LF',
        readToken: '',
        error: `ENOENT: "${path}"`,
      };
    },
    async writeFile({ path, content }) {
      return {
        ok: true,
        path,
        bytesWritten: content.length,
        lineCount: 1,
        created: true,
        lineEnding: 'LF',
        diffStat: { additions: 1, deletions: 0, patch: '' },
        nextReadToken: 'rtok-1',
      };
    },
    async editFile({ path }) {
      return {
        ok: false,
        path,
        lineEndingPreserved: 'LF',
        diffStat: { additions: 0, deletions: 0, patch: '' },
        error: 'not implemented',
      };
    },
    async execShell({ command }) {
      return {
        ok: true,
        command,
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        truncated: false,
        durationMs: 1,
        timedOut: false,
        treeKilled: false,
        windowsHideApplied: false,
      };
    },
  };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function dispatchMobile(
  name: 'phone_screen_observe' | 'phone_screen_launch' | 'phone_screen_act',
  input: Record<string, unknown>,
  hostHandlers: ExtendedHostToolHandlers,
  enabledGuards: GuardrailId[] = [],
) {
  return dispatchExtendedProductionTool({
    call: makeCall(`tc_${name}`, name, input),
    decision: { ...BASE_DECISION, enabledGuards },
    workspace: createStubWorkspace(),
    hostHandlers,
    memoryStore: new DeclarativeMemoryStore(),
    skillsRegistry: new SkillsRegistry(),
  });
}

function createScriptedStream(
  steps: Array<(req: WireTurnRequest, turnIdx: number) => Partial<WireTurnResult>>,
): WireStreamFn {
  let idx = 0;
  return async (req) => {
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
      ttftMs: 5,
      usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...partial,
    };
  };
}

describe('mobile tool outcome normalization', () => {
  it('maps hard host failures to failed/isError across observe, launch, and act', async () => {
    const obsOut = await dispatchMobile(
      'phone_screen_observe',
      { displayId: 0 },
      {
        phoneScreenObserve: async () => ({
          ok: false,
          code: 'ADB_UNAUTHORIZED',
          hint: 'Device denied USB debugging authorization.',
        }),
      },
    );
    expect(obsOut?.toolStatus).toBe('failed');
    expect(obsOut?.isError).toBe(true);
    expect(obsOut?.recoverable).toBeUndefined();
    expect(JSON.parse(obsOut!.content)).toMatchObject({ ok: false, code: 'ADB_UNAUTHORIZED' });

    const launchOut = await dispatchMobile(
      'phone_screen_launch',
      { packageName: 'bad package!' },
      {
        phoneScreenLaunch: async () => ({
          ok: false,
          packageName: 'bad package!',
          displayMode: 'virtual_display',
          status: 'invalid_package',
          hint: 'Invalid Android package name.',
        }),
      },
    );
    expect(launchOut?.toolStatus).toBe('failed');
    expect(launchOut?.isError).toBe(true);
    expect(launchOut?.recoverable).toBeUndefined();

    const actOut = await dispatchMobile(
      'phone_screen_act',
      { actions: ['tap 1'] },
      {
        phoneScreenAct: async () => ({
          ok: false,
          code: 'EXECUTION_FAILED',
          hint: 'Accessibility service crashed.',
        }),
      },
    );
    expect(actOut?.toolStatus).toBe('failed');
    expect(actOut?.isError).toBe(true);
    expect(actOut?.recoverable).toBeUndefined();
  });

  it('propagates recoverable: true for recoverable observe and launch host failures', async () => {
    for (const code of ['NO_ADB_DEVICE', 'UI_DUMP_FAILED', 'ABORTED'] as const) {
      const obsOut = await dispatchMobile(
        'phone_screen_observe',
        { displayId: 0 },
        {
          phoneScreenObserve: async () => ({
            ok: false,
            recoverable: true,
            code,
            hint: `Transient ${code}`,
          }),
        },
      );
      expect(obsOut?.toolStatus).toBe('completed');
      expect(obsOut?.isError).toBe(false);
      expect(obsOut?.recoverable).toBe(true);
      expect(JSON.parse(obsOut!.content)).toMatchObject({ ok: false, recoverable: true, code });
    }

    for (const code of ['NO_ADB_DEVICE', 'ABORTED'] as const) {
      const launchOut = await dispatchMobile(
        'phone_screen_launch',
        { packageName: 'com.example.app' },
        {
          phoneScreenLaunch: async () => ({
            ok: false,
            recoverable: true,
            code,
            packageName: 'com.example.app',
            displayMode: 'virtual_display',
            hint: `Transient ${code}`,
          }),
        },
      );
      expect(launchOut?.toolStatus).toBe('completed');
      expect(launchOut?.isError).toBe(false);
      expect(launchOut?.recoverable).toBe(true);
    }
  });

  it('treats custom host responses omitting ok as completed success', async () => {
    const obsOut = await dispatchMobile(
      'phone_screen_observe',
      { displayId: 0 },
      { phoneScreenObserve: async () => ({ elements: [{ index: 1, text: 'Home' }] }) },
    );
    expect(obsOut?.toolStatus).toBe('completed');
    expect(obsOut?.isError).toBe(false);

    const launchOut = await dispatchMobile(
      'phone_screen_launch',
      { packageName: 'com.example.app' },
      { phoneScreenLaunch: async () => ({ packageName: 'com.example.app', status: 'launched' }) },
    );
    expect(launchOut?.toolStatus).toBe('completed');
    expect(launchOut?.isError).toBe(false);
  });

  it('preserves observe screenshot MIME/firewall and phone_screen_act CashierHardFence and fallback hints', async () => {
    const imgOut = await dispatchMobile(
      'phone_screen_observe',
      { includeScreenshot: true },
      {
        phoneScreenObserve: async () => ({
          ok: true,
          screenshotBase64: '/9j/4AAQSkZJRg==',
          screenshotMime: 'image/jpeg',
        }),
      },
    );
    expect(imgOut?.toolStatus).toBe('completed');
    expect(imgOut?.isError).toBe(false);
    expect(imgOut?.images).toEqual([
      { mediaType: 'image/jpeg', dataBase64: '/9j/4AAQSkZJRg==', name: 'phone-screen.jpg' },
    ]);

    const fwOut = await dispatchMobile(
      'phone_screen_observe',
      { includeScreenshot: true },
      {
        phoneScreenObserve: async () => ({
          ok: true,
          screenshotBase64: '/9j/4AAQSkZJRg==',
          screenshotMime: 'image/jpeg',
        }),
      },
      ['multimodal-context-firewall'],
    );
    expect(fwOut?.toolStatus).toBe('completed');
    expect(fwOut?.isError).toBe(false);
    expect(fwOut?.guardTriggered).toBe('multimodal-context-firewall');
    expect(fwOut?.images).toBeUndefined();

    const fenceOut = await dispatchMobile(
      'phone_screen_act',
      { actions: ['tap 1'] },
      {
        phoneScreenAct: async () => ({
          ok: false,
          cashierBlocked: true,
          code: 'CASHIER_HARD_FENCE_BLOCKED',
        }),
      },
    );
    expect(fenceOut?.toolStatus).toBe('blocked');
    expect(fenceOut?.isError).toBe(false);
    expect(fenceOut?.recoverable).toBe(false);
    expect(fenceOut?.guardTriggered).toBe('financial-checkout-fence');
    expect(fenceOut?.pauseForApproval?.code).toBe('CASHIER_HARD_FENCE_BLOCKED');

    const recoverableByCode = await dispatchMobile(
      'phone_screen_act',
      { actions: ['tap 1'] },
      {
        phoneScreenAct: async () => ({
          ok: false,
          code: 'NOT_FOUND',
        }),
      },
    );
    expect(recoverableByCode?.toolStatus).toBe('completed');
    expect(recoverableByCode?.isError).toBe(false);
    expect(recoverableByCode?.recoverable).toBe(true);
    expect(JSON.parse(recoverableByCode!.content)).toMatchObject({
      ok: false,
      recoverable: true,
      code: 'NOT_FOUND',
      hint: expect.stringContaining('phone_screen_observe'),
    });
  });

  it('does not trip repeat-call-circuit-breaker across 4 consecutive recoverable retries for observe and launch', async () => {
    const diy = makeDiy();
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('inspect phone screen', 'android'), diy, 'omo-guarded');

    const observeCodes = ['NO_ADB_DEVICE', 'UI_DUMP_FAILED', 'ABORTED'] as const;
    let observeAttempts = 0;
    const observeRes = await runAdaptiveAgentLoop({
      prompt: 'inspect phone screen',
      sessionId: 'sess-mobile-observe-retry',
      model: WEAK_MODEL,
      decision,
      diy,
      workspace: createStubWorkspace(),
      tieredTools: false,
      streamTurn: createScriptedStream([
        () => ({ toolCalls: [makeCall('o1', 'phone_screen_observe', { displayId: 0 })] }),
        () => ({ toolCalls: [makeCall('o2', 'phone_screen_observe', { displayId: 0 })] }),
        () => ({ toolCalls: [makeCall('o3', 'phone_screen_observe', { displayId: 0 })] }),
        () => ({ toolCalls: [makeCall('o4', 'phone_screen_observe', { displayId: 0 })] }),
        () => ({ text: 'Observed after transient ADB retries.' }),
      ]),
      phoneScreenObserve: async () => {
        const idx = observeAttempts;
        observeAttempts += 1;
        if (idx < observeCodes.length) {
          return { ok: false, recoverable: true, code: observeCodes[idx], hint: 'Retry ADB observe.' };
        }
        return { ok: true, displayId: 0, elements: [{ index: 1, text: 'Settings' }] };
      },
    });
    expect(observeRes.ok).toBe(true);
    expect(observeAttempts).toBe(4);
    expect(observeRes.guardsTriggered).not.toContain('repeat-call-circuit-breaker');

    const launchCodes = ['NO_ADB_DEVICE', 'ABORTED', 'NO_ADB_DEVICE'] as const;
    let launchAttempts = 0;
    const launchRes = await runAdaptiveAgentLoop({
      prompt: 'launch android app',
      sessionId: 'sess-mobile-launch-retry',
      model: WEAK_MODEL,
      decision,
      diy,
      workspace: createStubWorkspace(),
      tieredTools: false,
      streamTurn: createScriptedStream([
        () => ({ toolCalls: [makeCall('l1', 'phone_screen_launch', { packageName: 'com.example.app' })] }),
        () => ({ toolCalls: [makeCall('l2', 'phone_screen_launch', { packageName: 'com.example.app' })] }),
        () => ({ toolCalls: [makeCall('l3', 'phone_screen_launch', { packageName: 'com.example.app' })] }),
        () => ({ toolCalls: [makeCall('l4', 'phone_screen_launch', { packageName: 'com.example.app' })] }),
        () => ({ text: 'Launched after transient ADB retries.' }),
      ]),
      phoneScreenLaunch: async () => {
        const idx = launchAttempts;
        launchAttempts += 1;
        if (idx < launchCodes.length) {
          return {
            ok: false,
            recoverable: true,
            code: launchCodes[idx],
            packageName: 'com.example.app',
            displayMode: 'virtual_display',
            hint: 'Retry ADB launch.',
          };
        }
        return { ok: true, packageName: 'com.example.app', displayMode: 'main_screen', status: 'launched_via_adb' };
      },
    });
    expect(launchRes.ok).toBe(true);
    expect(launchAttempts).toBe(4);
    expect(launchRes.guardsTriggered).not.toContain('repeat-call-circuit-breaker');
  });

  it('records hard phone_screen_observe failures in extractVerificationOrErrorDigest during checkpoint extraction', async () => {
    const diy = makeDiy({ forcedGuards: [] });
    const decision = routeTaskAndModel(WEAK_MODEL, analyzeTaskPrompt('inspect phone screen', 'android'), diy, 'pi-sovereign');
    const loopRes = await runAdaptiveAgentLoop({
      prompt: 'inspect phone screen',
      sessionId: 'sess-observe-hard-error-digest',
      model: WEAK_MODEL,
      decision,
      diy,
      workspace: createStubWorkspace(),
      tieredTools: false,
      streamTurn: createScriptedStream([
        () => ({ toolCalls: [makeCall('obs_fail', 'phone_screen_observe', { displayId: 0 })] }),
        () => ({ text: 'Observation failed due to unauthorized ADB.' }),
      ]),
      phoneScreenObserve: async () => ({
        ok: false,
        code: 'ADB_UNAUTHORIZED',
        hint: 'Device denied USB debugging authorization.',
      }),
    });

    const toolResult = loopRes.entries.find(
      (e) => e.kind === 'tool_result' && e.toolName === 'phone_screen_observe',
    );
    expect(toolResult?.toolStatus).toBe('failed');
    expect(toolResult?.isError).toBe(true);

    const signals = extractAgedCheckpointSignals({
      oldEntries: loopRes.entries,
      branch: loopRes.entries,
    });
    expect(
      signals.pinnedDone.some(
        (line) => line.startsWith('tool_error(phone_screen_observe):') && line.includes('ADB_UNAUTHORIZED'),
      ),
    ).toBe(true);
  });
});
