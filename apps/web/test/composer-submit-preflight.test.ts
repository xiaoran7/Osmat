/**
 * Unit & behavioral regression tests for Welcome submit transactional preflight & rollback:
 * - Pure helpers: `validateRemoteLaunchPayload`, `shouldClearSubmittedDraft`, `preflightRemoteLaunch`
 * - Local Welcome `sendPrompt`: rollback on `createProductSession` rejection, busy-run guard,
 *   pending-edit preservation, and happy-path clear with image order preserved
 * - Remote Welcome `launchWorkspaceSession`: 10 MiB payload guard before `openedEarly`/`showPrompt`/`open`
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_REMOTE_ATTACHMENT_BYTES,
  MAX_REMOTE_COMMAND_BYTES,
  type PersistentChatSession,
} from '@osmat/protocol';
import {
  preflightRemoteLaunch,
  REMOTE_ATTACHMENT_TOO_LARGE_EN,
  REMOTE_ATTACHMENT_TOO_LARGE_ZH,
  REMOTE_PAYLOAD_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_ZH,
  shouldClearSubmittedDraft,
  validateRemoteLaunchPayload,
} from '../src/lib/composerSubmitPreflight';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import { createTimerBag, getComposerText, setComposerTextValue } from '../src/state/ephemeralStores';
import * as productApiClient from '../src/state/productApiClient';
import { resolveAttachmentScopeKey } from '../src/state/productSessionTree';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import { DEFAULT_PRODUCT_SETTINGS, type ComposerImageAttachment, type QuotedSnippet } from '../src/types/product';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';

const ORIGINAL_FETCH = globalThis.fetch;

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'dev_workstation',
    deviceName: 'workstation',
    online: true,
    hostGeneration: 'gen-1',
    remoteFsSupported: true,
    universalPreview: true,
    codexSessionControl: true,
    codexGoal: true,
    availableAgents: [{ id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true }],
    workspaces: ['ws-demo-1'],
    workspaceLabels: { 'ws-demo-1': 'D:/DemoSpace/Project' },
    candidates: [],
    hasFullDiscovery: true,
    ...overrides,
  };
}

function makeImage(id: string, name: string, sizeBytes: number, dataBase64 = 'AQID'): ComposerImageAttachment {
  return { id, name, mediaType: 'image/png', dataBase64, sizeBytes };
}

function makeQuote(id = 'q1'): QuotedSnippet {
  return { id, label: 'spec.md', text: 'important quote' };
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  setComposerTextValue('');
  vi.restoreAllMocks();
});

describe('composerSubmitPreflight pure helpers', () => {
  it('rejects single image exceeding MAX_REMOTE_ATTACHMENT_BYTES (6 MiB) in Chinese and English', () => {
    const oversized = makeImage('img1', 'huge.png', MAX_REMOTE_ATTACHMENT_BYTES + 1, 'AAAA');
    const zh = validateRemoteLaunchPayload({
      workspacePath: 'ws-demo-1',
      hostGeneration: 'gen-1',
      agentType: 'codex',
      initialPrompt: 'hello',
      images: [oversized],
      attachments: [{ name: oversized.name, media_type: oversized.mediaType, encoding: 'base64', data: oversized.dataBase64 }],
      isEn: false,
    });
    expect(zh).toEqual({ ok: false, errorCode: 'attachment_too_large', errorMessage: REMOTE_ATTACHMENT_TOO_LARGE_ZH });

    const en = validateRemoteLaunchPayload({
      workspacePath: 'ws-demo-1',
      hostGeneration: 'gen-1',
      agentType: 'codex',
      initialPrompt: 'hello',
      images: [oversized],
      attachments: [{ name: oversized.name, media_type: oversized.mediaType, encoding: 'base64', data: oversized.dataBase64 }],
      isEn: true,
    });
    expect(en).toEqual({ ok: false, errorCode: 'attachment_too_large', errorMessage: REMOTE_ATTACHMENT_TOO_LARGE_EN });
  });

  it('rejects Local-to-Remote combined payload exceeding MAX_REMOTE_COMMAND_BYTES (10 MiB)', () => {
    // 3 images each 3.2 MiB decoded (< 5 MiB local limit, < 6 MiB remote per-file limit),
    // but ~4.27 MiB base64 each -> ~12.8 MiB combined serialized envelope (> 10 MiB limit).
    const decodedBytes = Math.floor(3.2 * 1024 * 1024);
    const b64Chunk = 'A'.repeat(4 * Math.ceil(decodedBytes / 3));
    const images = [
      makeImage('img1', 'a.png', decodedBytes, b64Chunk),
      makeImage('img2', 'b.png', decodedBytes, b64Chunk),
      makeImage('img3', 'c.png', decodedBytes, b64Chunk),
    ];
    const runner = makeRunner();

    const zh = preflightRemoteLaunch({
      runner,
      workspacePath: 'ws-demo-1',
      agentType: 'codex',
      text: 'analyze these screenshots',
      quotes: [makeQuote()],
      images,
      isEn: false,
    });
    expect(zh).toEqual({ ok: false, errorMessage: REMOTE_PAYLOAD_TOO_LARGE_ZH });

    const en = preflightRemoteLaunch({
      runner,
      workspacePath: 'ws-demo-1',
      agentType: 'codex',
      text: 'analyze these screenshots',
      quotes: [makeQuote()],
      images,
      isEn: true,
    });
    expect(en).toEqual({ ok: false, errorMessage: REMOTE_PAYLOAD_TOO_LARGE_EN });
  });

  it('accepts valid remote launch payloads and preserves image order', () => {
    const runner = makeRunner();
    const images = [
      makeImage('img1', 'first.png', 1024, 'AQID'),
      makeImage('img2', 'second.png', 2048, 'BAUG'),
    ];
    const result = preflightRemoteLaunch({
      runner,
      workspacePath: 'ws-demo-1',
      agentType: 'codex',
      text: 'check order',
      quotes: [makeQuote()],
      images,
      isEn: false,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.initialPrompt).toContain('important quote');
      expect(result.initialPrompt).toContain('check order');
      expect(result.attachments.map((a) => a.name)).toEqual(['first.png', 'second.png']);
    }
  });

  it('checks live draft snapshot in shouldClearSubmittedDraft', () => {
    expect(shouldClearSubmittedDraft('draft text', 'draft text')).toBe(true);
    expect(shouldClearSubmittedDraft('draft text + edited', 'draft text')).toBe(false);
    expect(shouldClearSubmittedDraft('', 'draft text')).toBe(false);
  });
});

describe('Local Welcome sendPrompt transactional rollback', () => {
  function createRunActionsHarness(overrides: Partial<ProductRunActionsDeps> = {}) {
    let sessionsState: PersistentChatSession[] = [];
    const clearQuotes = vi.fn();
    const clearImageAttachments = vi.fn();
    const pushToast = vi.fn();
    const startingRunRef = { current: false };
    const welcomeScope = resolveAttachmentScopeKey('');
    const quotesByScopeRef = { current: { [welcomeScope]: [makeQuote()] } as Record<string, QuotedSnippet[]> };
    const imagesByScopeRef = {
      current: {
        [welcomeScope]: [makeImage('img1', '1.png', 128, 'AQID'), makeImage('img2', '2.png', 256, 'BAUG')],
      } as Record<string, ComposerImageAttachment[]>,
    };

    const deps: ProductRunActionsDeps = {
      connectionMode: 'server-hub',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'windows', workspaceRoot: 'D:/DemoSpace' },
      models: [],
      selectedWorkspacePath: 'D:/DemoSpace',
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      selectedModelId: 'openai/codex-fast',
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      effortLevel: 'medium',
      quotesByScopeRef,
      imagesByScopeRef,
      clearQuotes,
      clearImageAttachments,
      pendingApproval: null,
      setPendingApproval: vi.fn(),
      setActivePageState: vi.fn(),
      setSessions: (updater) => {
        sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
        deps.sessionsRef.current = sessionsState;
      },
      setStreamingRun: vi.fn(),
      setLastRunAborted: vi.fn(),
      setQueuedBySession: vi.fn(),
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setActiveSessionId: vi.fn(),
      enqueuePrompt: vi.fn(),
      removeQueuedPrompt: vi.fn(),
      pushToast,
      refreshAgentHub: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      activeSessionIdRef: { current: '' },
      sessionsRef: { current: sessionsState },
      streamingRunRef: { current: null },
      queuedBySessionRef: { current: {} },
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      startingRunRef,
      runEpochRef: { current: 0 },
      activeRunSettledRef: { current: null },
      deletedSessionIdsRef: { current: new Set() },
      sendPromptRef: { current: async () => false },
      ...overrides,
    };

    let capturedSend!: ProductRunActionsDeps['sendPromptRef']['current'];
    function Harness() {
      const actions = useProductRunActions(deps);
      capturedSend = actions.sendPrompt;
      return null;
    }
    renderToStaticMarkup(createElement(Harness));
    return {
      sendPrompt: capturedSend,
      deps,
      clearQuotes,
      clearImageAttachments,
      pushToast,
      startingRunRef,
      getSessions: () => sessionsState,
    };
  }

  it('preserves text, quotes, and images and releases startingRunRef when createProductSession rejects', async () => {
    vi.spyOn(productApiClient, 'createProductSession').mockRejectedValueOnce(new Error('database locked'));

    setComposerTextValue('keep my welcome draft');
    const harness = createRunActionsHarness();

    const accepted = await harness.sendPrompt();
    expect(accepted).toBe(false);
    expect(harness.startingRunRef.current).toBe(false);
    expect(getComposerText()).toBe('keep my welcome draft');
    expect(harness.clearQuotes).not.toHaveBeenCalled();
    expect(harness.clearImageAttachments).not.toHaveBeenCalled();
    expect(harness.pushToast).toHaveBeenCalledTimes(1);
    expect(String(harness.pushToast.mock.calls[0]?.[0] ?? '')).toContain('database locked');
  });

  it('preserves text, quotes, and images when another local run is streaming on Welcome', async () => {
    setComposerTextValue('do not lose while busy');
    const harness = createRunActionsHarness({
      streamingRunRef: {
        current: {
          runId: 'run_other',
          sessionId: 'sess_other',
          startedAtMs: Date.now(),
          thinkingText: '',
          assistantText: '',
          activeTools: [],
          todos: [],
        },
      },
    });

    const accepted = await harness.sendPrompt();
    expect(accepted).toBe(false);
    expect(getComposerText()).toBe('do not lose while busy');
    expect(harness.clearQuotes).not.toHaveBeenCalled();
    expect(harness.clearImageAttachments).not.toHaveBeenCalled();
    expect(harness.pushToast).toHaveBeenCalledWith('另一条对话正在回复中，请先停止或等待完成后再发起新对话');
  });

  it('does not overwrite newly typed draft when user edits while createProductSession is pending', async () => {
    let resolveCreate!: (session: PersistentChatSession) => void;
    vi.spyOn(productApiClient, 'createProductSession').mockImplementationOnce(
      () => new Promise<PersistentChatSession>((resolve) => { resolveCreate = resolve; }),
    );
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/stream')) {
        return makeSseResponse([
          'event: run_done\ndata: {"ok":true,"runId":"r1","sessionId":"sess_new_1","modelId":"openai/codex-fast","turns":1,"text":"done","todos":[]}\n\n',
        ]);
      }
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    setComposerTextValue('initial welcome prompt');
    const harness = createRunActionsHarness();
    const pendingSend = harness.sendPrompt();

    // Wait a microtask so createProductSession is in flight, then simulate user typing new draft
    await Promise.resolve();
    setComposerTextValue('initial welcome prompt + follow-up typing');
    resolveCreate({
      sessionId: 'sess_new_1',
      title: 'initial welcome prompt',
      agentId: 'osmat',
      modelId: 'openai/codex-fast',
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      createdAt: '2026-12-22T00:00:00Z',
      updatedAt: '2026-12-22T00:00:00Z',
      pinned: false,
      archived: false,
      workspaceLabel: '',
      todos: [],
      entries: [],
    });

    const accepted = await pendingSend;
    expect(accepted).toBe(true);
    expect(getComposerText()).toBe('initial welcome prompt + follow-up typing');
    expect(harness.clearQuotes).toHaveBeenCalledWith('');
    expect(harness.clearImageAttachments).toHaveBeenCalledWith('');
  });

  it('clears text, quotes, and images and preserves image order on valid Welcome send', async () => {
    vi.spyOn(productApiClient, 'createProductSession').mockResolvedValueOnce({
      sessionId: 'sess_ok_1',
      title: 'valid prompt',
      agentId: 'osmat',
      modelId: 'openai/codex-fast',
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      createdAt: '2026-12-22T00:00:00Z',
      updatedAt: '2026-12-22T00:00:00Z',
      pinned: false,
      archived: false,
      workspaceLabel: '',
      todos: [],
      entries: [],
    });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/stream')) {
        return makeSseResponse([
          'event: run_done\ndata: {"ok":true,"runId":"r_ok","sessionId":"sess_ok_1","modelId":"openai/codex-fast","turns":1,"text":"ok","todos":[]}\n\n',
        ]);
      }
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    setComposerTextValue('valid prompt');
    const harness = createRunActionsHarness();
    const accepted = await harness.sendPrompt();

    expect(accepted).toBe(true);
    expect(getComposerText()).toBe('');
    expect(harness.clearQuotes).toHaveBeenCalledWith('');
    expect(harness.clearImageAttachments).toHaveBeenCalledWith('');
    const userEntry = harness.getSessions()[0]?.entries.find((e) => e.kind === 'user');
    expect(userEntry?.images?.map((img) => img.name)).toEqual(['1.png', '2.png']);
  });
});

describe('Remote Welcome launchWorkspaceSession oversized payload guard', () => {
  it('blocks openedEarly, showPrompt, open, and network dispatch when connect payload exceeds 10 MiB', async () => {
    const fetchSpy = vi.fn(async () => makeJsonResponse({ ok: true }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const runner = makeRunner();
    const onToast = vi.fn();
    const onOpen = vi.fn();
    const setOptimisticPrompts = vi.fn();
    const setActiveTarget = vi.fn();
    const params: UseAgentHubActionsParams = {
      runners: [runner],
      sessionsRef: { current: [] },
      navigationEpochRef: { current: 0 },
      activeSession: null,
      activeRunner: null,
      canonicalItems: [],
      optimisticPrompts: [],
      setOptimisticPrompts,
      setSessions: vi.fn(),
      setActiveTarget,
      setControlPhase: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: createTimerBag() },
      onToastRef: { current: onToast },
    };

    let launchWorkspaceSession!: ReturnType<typeof useAgentHubActions>['launchWorkspaceSession'];
    function Harness() {
      const actions = useAgentHubActions(params);
      launchWorkspaceSession = actions.launchWorkspaceSession;
      return null;
    }
    renderToStaticMarkup(createElement(Harness));

    const oversizedData = 'A'.repeat(MAX_REMOTE_COMMAND_BYTES + 1024);
    const hubId = await launchWorkspaceSession(runner, 'ws-demo-1', 'Project', {
      agentType: 'codex',
      initialPrompt: 'too big for remote',
      attachments: [{ name: 'big.png', media_type: 'image/png', encoding: 'base64', data: oversizedData }],
      onOpen,
    });

    expect(hubId).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
    expect(setOptimisticPrompts).not.toHaveBeenCalled();
    expect(setActiveTarget).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledWith(REMOTE_PAYLOAD_TOO_LARGE_ZH);
  });
});
