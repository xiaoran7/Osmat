import { afterEach, describe, expect, it, vi } from 'vitest';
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
  estimateTranscriptTokens,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
  seedPriorMessages,
} from '../src/index.js';
import { prepareCheckpoint } from '../src/agent-context.js';
import { IMAGE_OMITTED_PLACEHOLDER } from '../src/agent-loop-helpers.js';
import * as agentTools from '../src/agent-tools.js';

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

describe('text-only model image stripping across prior history, live emitToolExchange, and compaction', () => {
  const SHOT = { mediaType: 'image/png' as const, dataBase64: 'iVBORw0KGgo=', name: 'shot.png' };
  afterEach(() => vi.restoreAllMocks());

  it('strips prior user and tool_result images without mutating SessionTreeEntry.images and emits placeholder for image-only user turns', () => {
    const priorEntries = [
      { id: 'u1', parentId: null, timestamp: '2026-12-25T00:00:00Z', harnessMode: 'pi-sovereign' as const, kind: 'user' as const, title: 'User', content: '', images: [SHOT] },
      { id: 'a1', parentId: 'u1', timestamp: '2026-12-25T00:00:01Z', harnessMode: 'pi-sovereign' as const, kind: 'assistant' as const, title: 'Asst', content: '', toolCalls: [{ id: 'tc1', name: 'phone_screen_observe', input: {}, inputJson: '{}' }] },
      { id: 'tr1', parentId: 'a1', timestamp: '2026-12-25T00:00:02Z', harnessMode: 'pi-sovereign' as const, kind: 'tool_result' as const, title: 'TR', toolCallId: 'tc1', toolName: 'phone_screen_observe', content: 'ok', images: [SHOT] },
      { id: 'a2', parentId: 'tr1', timestamp: '2026-12-25T00:00:03Z', harnessMode: 'pi-sovereign' as const, kind: 'assistant' as const, title: 'Asst2', content: 'Done' },
    ];

    const stripped = seedPriorMessages(priorEntries, 'a2', false);
    expect(stripped.every((m) => !('images' in m) || !m.images?.length)).toBe(true);
    expect(stripped[0]).toEqual({ role: 'user', content: IMAGE_OMITTED_PLACEHOLDER });
    expect(stripped[2]).toMatchObject({ role: 'tool_result', toolCallId: 'tc1', content: 'ok' });
    expect(stripped[2]).not.toHaveProperty('images');

    // Persisted SessionTreeEntry.images stay intact so switching back to a vision model is lossless
    expect(priorEntries[0]!.images).toEqual([SHOT]);
    expect(priorEntries[2]!.images).toEqual([SHOT]);
    const restored = seedPriorMessages(priorEntries, 'a2', true);
    expect(restored[0]).toMatchObject({ role: 'user', content: '', images: [SHOT] });
    expect(restored[2]).toMatchObject({ role: 'tool_result', images: [SHOT] });
    expect(estimateTranscriptTokens([], stripped)).toBeLessThan(estimateTranscriptTokens([], restored));

    // Compaction with multimodal-context-firewall also omits images from projected kept turns
    const staged = prepareCheckpoint({
      request: { trigger: 'manual', summary: 'cp', goal: 'g', keepRecentTurns: 2 },
      entries: priorEntries,
      leaf: 'a2',
      messages: stripped,
      system: ['sys'],
      tools: [],
      protocol: 'openai-completions',
      currentPromptId: 'u1',
      currentPrompt: '',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: ['multimodal-context-firewall'],
    });
    expect(staged.projected.every((m) => !('images' in m) || !m.images?.length)).toBe(true);
  });

  it('omits prior images, image-only current prompt images, and live emitToolExchange images on wire while preserving tool_result entry images', async () => {
    const priorEntries = [
      { id: 'u0', parentId: null, timestamp: '2026-12-25T00:00:00Z', harnessMode: 'pi-sovereign' as const, kind: 'user' as const, title: 'User', content: 'Earlier screenshot', images: [SHOT] },
      { id: 'a0', parentId: 'u0', timestamp: '2026-12-25T00:00:01Z', harnessMode: 'pi-sovereign' as const, kind: 'assistant' as const, title: 'Asst', content: 'Noted' },
    ];
    const requests: WireTurnRequest[] = [];
    const decision = routeTaskAndModel(TEXT_ONLY_MODEL, analyzeTaskPrompt('inspect', 'desktop'), DIY_PROFILE, 'pi-sovereign');
    expect(decision.enabledGuards).toContain('multimodal-context-firewall');

    const streamTurn: WireStreamFn = async (request) => {
      requests.push({ ...request, messages: request.messages.map((m) => ({ ...m })) });
      if (requests.length === 1) {
        return {
          ok: true,
          protocolUsed: TEXT_ONLY_MODEL.preferredWireApi,
          text: '',
          thinking: '',
          toolCalls: [{ id: 'tc_vis', name: 'exec_shell', input: { command: 'echo cap' }, inputJson: '{"command":"echo cap"}' }],
          stopReason: 'tool_use',
          resolvedModel: TEXT_ONLY_MODEL.id,
          resolvedProvider: TEXT_ONLY_MODEL.provider,
          usage: { inputTokens: 80, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          ttftMs: 5,
        };
      }
      return {
        ok: true,
        protocolUsed: TEXT_ONLY_MODEL.preferredWireApi,
        text: 'All set',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        resolvedModel: TEXT_ONLY_MODEL.id,
        resolvedProvider: TEXT_ONLY_MODEL.provider,
        usage: { inputTokens: 90, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ttftMs: 5,
      };
    };

    vi.spyOn(agentTools, 'dispatchWorkspaceOrCodemodeTool').mockResolvedValueOnce({
      toolStatus: 'completed',
      isError: false,
      content: 'captured',
      images: [SHOT],
    });

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-text-only-switch',
      prompt: '',
      images: [SHOT],
      priorEntries,
      activeLeafId: 'a0',
      model: TEXT_ONLY_MODEL,
      decision,
      diy: DIY_PROFILE,
      workspace: createStubWorkspace(),
      streamTurn,
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(2);
    // Turn 1: prior user image stripped, current image-only user prompt gets non-empty placeholder and no images
    expect(requests[0]!.messages.every((m) => !('images' in m) || !m.images?.length)).toBe(true);
    expect(requests[0]!.messages.at(-1)).toEqual({ role: 'user', content: IMAGE_OMITTED_PLACEHOLDER });
    // Turn 2: live emitToolExchange omits images from wire tool_result while keeping them on persisted SessionTreeEntry
    expect(requests[1]!.messages.every((m) => !('images' in m) || !m.images?.length)).toBe(true);
    const persistedToolResult = result.entries.find((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_vis');
    expect(persistedToolResult?.images).toEqual([SHOT]);
    // Prior entry remains unmutated
    expect(priorEntries[0]!.images).toEqual([SHOT]);
  });
});
