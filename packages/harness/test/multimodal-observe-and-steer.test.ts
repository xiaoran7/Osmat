import { describe, expect, it } from 'vitest';
import type {
  GuardrailId,
  HarnessDecision,
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  WireStreamFn,
  WireTurnRequest,
  WireUserMessage,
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

/**
 * Regression tests for phone_screen_observe MIME propagation and image-only live steers.
 * Author: Tanner
 */

const VISION_MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const TEXT_ONLY_MODEL: ModelDescriptor = {
  ...VISION_MODEL,
  id: 'qwen-text-only',
  displayName: 'Qwen Text Only',
  provider: 'dashscope',
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions',
};

const BASE_DECISION: HarnessDecision = {
  requestedMode: 'pi-sovereign',
  resolvedMode: 'pi-sovereign',
  executionPlane: 'workstation-remote',
  recommendedEffort: 'medium',
  activeTools: ['phone_screen_observe'],
  deferredTools: [],
  enabledGuards: [],
  selfCompactionEnabled: false,
  hashlineEnabled: false,
  rationale: ['unit-test'],
  cacheStrategy: 'transcript-incremental-system',
};

const DIY_PROFILE: OsmatDiyProfile = {
  profileName: 'Tanner Multimodal Regression',
  selfHostedSiteUrl: 'https://osmat.example.internal',
  defaultExecutionPlane: 'workstation-remote',
  defaultHarnessMode: 'auto',
  liveApiEndpoint: 'http://127.0.0.1:3425/v1',
  liveApiKey: 'test-key',
  compactionThresholdPct: 78,
  enableModelSelfCompaction: false,
  enableHashlineOnWeakModels: true,
  customSystemPreamble: 'Maintain strict LF line endings.',
  tierOverrides: {},
  forcedGuards: [],
  enabledPlugins: [],
};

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
    async writeFile({ path }) {
      return {
        ok: true,
        path,
        bytesWritten: 0,
        lineCount: 0,
        created: true,
        lineEnding: 'LF',
        diffStat: { additions: 0, deletions: 0, patch: '' },
        nextReadToken: '',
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

async function runObserve(payload: Record<string, unknown>, enabledGuards: GuardrailId[] = []) {
  return dispatchExtendedProductionTool({
    call: {
      id: 'tc_obs',
      name: 'phone_screen_observe',
      input: { includeScreenshot: true },
      inputJson: '{"includeScreenshot":true}',
    },
    workspace: createStubWorkspace(),
    decision: { ...BASE_DECISION, enabledGuards },
    hostHandlers: {
      phoneScreenObserve: async () => payload,
    },
    memoryStore: new DeclarativeMemoryStore(),
    skillsRegistry: new SkillsRegistry(),
  });
}

describe('phone_screen_observe MIME detection and propagation', () => {
  it('propagates JPEG mediaType and .jpg filename when Android returns JPEG bytes', async () => {
    const out = await runObserve({
      ok: true,
      screenshotBase64: '/9j/4AAQSkZJRgABAQAAAQABAAD/',
      screenshotMime: 'image/jpeg',
    });
    expect(out?.images).toEqual([
      {
        mediaType: 'image/jpeg',
        dataBase64: '/9j/4AAQSkZJRgABAQAAAQABAAD/',
        name: 'phone-screen.jpg',
      },
    ]);
    expect(JSON.parse(out!.content)).toMatchObject({ ok: true, screenshotAttached: true });
    expect(JSON.parse(out!.content)).not.toHaveProperty('screenshotBase64');
  });

  it('prefers Base64 magic bytes over mismatched screenshotMime for PNG, WebP, and GIF', async () => {
    const pngOut = await runObserve({
      ok: true,
      screenshotBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
      screenshotMime: 'image/jpeg',
    });
    expect(pngOut?.images?.[0]).toMatchObject({ mediaType: 'image/png', name: 'phone-screen.png' });

    const webpOut = await runObserve({
      ok: true,
      screenshotBase64: 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
    });
    expect(webpOut?.images?.[0]).toMatchObject({ mediaType: 'image/webp', name: 'phone-screen.webp' });

    const gifOut = await runObserve({
      ok: true,
      screenshotBase64: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
    });
    expect(gifOut?.images?.[0]).toMatchObject({ mediaType: 'image/gif', name: 'phone-screen.gif' });
  });

  it('falls back to validated screenshotMime and preserves legacy image/png default for synthetic Base64', async () => {
    const fallbackOut = await runObserve({
      ok: true,
      screenshotBase64: 'AAAA',
      screenshotMime: 'IMAGE/WEBP',
    });
    expect(fallbackOut?.images?.[0]).toMatchObject({ mediaType: 'image/webp', name: 'phone-screen.webp' });

    const legacyOut = await runObserve({
      ok: true,
      screenshotBase64: 'AAAA',
    });
    expect(legacyOut?.images?.[0]).toMatchObject({ mediaType: 'image/png', name: 'phone-screen.png' });

    const invalidMimeOut = await runObserve({
      ok: true,
      screenshotBase64: 'AAAA',
      screenshotMime: 'image/bmp',
    });
    expect(invalidMimeOut?.images?.[0]).toMatchObject({ mediaType: 'image/png', name: 'phone-screen.png' });
  });

  it('continues stripping screenshots under multimodal-context-firewall', async () => {
    const out = await runObserve(
      { ok: true, screenshotBase64: '/9j/4AAQSkZJRg==', screenshotMime: 'image/jpeg' },
      ['multimodal-context-firewall'],
    );
    expect(out?.images).toBeUndefined();
    expect(out?.guardTriggered).toBe('multimodal-context-firewall');
    expect(JSON.parse(out!.content)).toMatchObject({ multimodalFirewallStripped: true });
  });
});

describe('image-only live steer retention in runAdaptiveAgentLoop', () => {
  async function runLoopWithSteer(model: ModelDescriptor, queuedSteer: WireUserMessage) {
    const requests: WireTurnRequest[] = [];
    const events: RunStreamSseEvent[] = [];
    let drained = false;
    const prompt = 'Start task';
    const decision = routeTaskAndModel(model, analyzeTaskPrompt(prompt, 'desktop'), DIY_PROFILE, 'pi-sovereign');

    const streamTurn: WireStreamFn = async (request) => {
      requests.push({ ...request, messages: request.messages.map((m) => ({ ...m })) });
      if (requests.length === 1) {
        return {
          ok: true,
          protocolUsed: model.preferredWireApi,
          text: '',
          thinking: '',
          toolCalls: [{ id: 'tc_1', name: 'exec_shell', input: { command: 'echo hi' }, inputJson: '{"command":"echo hi"}' }],
          stopReason: 'tool_use',
          resolvedModel: model.id,
          resolvedProvider: model.provider,
          usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          ttftMs: 5,
        };
      }
      return {
        ok: true,
        protocolUsed: model.preferredWireApi,
        text: 'Done',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        resolvedModel: model.id,
        resolvedProvider: model.provider,
        usage: { inputTokens: 120, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ttftMs: 5,
      };
    };

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-image-steer',
      prompt,
      model,
      decision,
      diy: DIY_PROFILE,
      workspace: createStubWorkspace(),
      streamTurn,
      onLoopEvent: (ev) => events.push(ev),
      hostHandlers: {
        drainSteerMessages: () => {
          if (drained) return [];
          drained = true;
          return [queuedSteer];
        },
      },
    });
    return { result, requests, events };
  }

  it('retains image-only live steer when model accepts images (allowImages: true)', async () => {
    const steerImg = { mediaType: 'image/jpeg' as const, dataBase64: '/9j/4AAQSkZJRg==', name: 'steer.jpg' };
    const { result, requests, events } = await runLoopWithSteer(VISION_MODEL, {
      role: 'user',
      content: '   ',
      images: [steerImg],
    });

    expect(result.ok).toBe(true);
    expect(events.some((e) => e.type === 'steer_applied')).toBe(true);
    const secondTurnUserSteer = requests[1]?.messages.find(
      (m) => m.role === 'user' && Array.isArray(m.images) && m.images.length > 0,
    );
    expect(secondTurnUserSteer).toEqual({
      role: 'user',
      content: '   ',
      images: [steerImg],
    });
    expect(result.entries.some((e) => e.title === 'Live Steer Instruction' && e.images?.length === 1)).toBe(true);
  });

  it('drops image-only live steer when model does not accept images (allowImages: false)', async () => {
    const steerImg = { mediaType: 'image/jpeg' as const, dataBase64: '/9j/4AAQSkZJRg==', name: 'steer.jpg' };
    const { result, requests, events } = await runLoopWithSteer(TEXT_ONLY_MODEL, {
      role: 'user',
      content: '   ',
      images: [steerImg],
    });

    expect(result.ok).toBe(true);
    expect(events.some((e) => e.type === 'steer_applied')).toBe(false);
    const userMessagesOnTurn2 = (requests[1]?.messages ?? []).filter((m) => m.role === 'user');
    expect(userMessagesOnTurn2).toHaveLength(1);
    expect(userMessagesOnTurn2[0]?.content).toBe('Start task');
    expect(result.entries.some((e) => e.title === 'Live Steer Instruction')).toBe(false);
  });
});
