/**
 * Unit & behavioral regression tests for Welcome submit transactional preflight, rollback & timing:
 * - Pure helpers: `validateRemoteLaunchPayload`, `shouldClearSubmittedDraft`, `preflightRemoteLaunch`,
 *   exact `estimateRemoteCommandEnvelopeBytes` alignment with wire JSON (`connect` + `send_prompt`)
 * - Local Welcome `sendPrompt`: rollback on `createProductSession` rejection, busy-run guard,
 *   pending-edit preservation, happy-path clear with image order preserved
 * - Critical timing regression: slow SSE stream — localStorage draft clears & confirm haptic fires
 *   synchronously right when `createProductSession` resolves, NEVER awaiting full SSE completion
 * - Remote Welcome `launchWorkspaceSession`: 10 MiB payload guard before `openedEarly`/`showPrompt`/`open`
 * Author: Tanner
 */
import { createElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_REMOTE_ATTACHMENT_BYTES,
  MAX_REMOTE_COMMAND_BYTES,
  type PersistentChatSession,
} from '@osmat/protocol';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { I18nProvider } from '../src/i18n/messages';
import { remotePermissionSettings } from '../src/lib/composerPermissions';
import {
  clearAcceptedLocalDraft,
  estimateRemoteCommandEnvelopeBytes,
  preflightRemoteLaunch,
  REMOTE_ATTACHMENT_TOO_LARGE_EN,
  REMOTE_ATTACHMENT_TOO_LARGE_ZH,
  REMOTE_PAYLOAD_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_ZH,
  shouldClearSubmittedDraft,
  submitRemoteWorkspaceLaunch,
  validateRemoteLaunchPayload,
} from '../src/lib/composerSubmitPreflight';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import * as ephemeralStores from '../src/state/ephemeralStores';
import { createTimerBag, getComposerText, setComposerTextValue } from '../src/state/ephemeralStores';
import * as productApiClient from '../src/state/productApiClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import { resolveAttachmentScopeKey } from '../src/state/productSessionTree';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { useAgentHubActions, type UseAgentHubActionsParams } from '../src/state/useAgentHubActions';
import type { ComposerImageAttachment, OsmatProductStore, QuotedSnippet } from '../src/types/product';
import { createIdempotencyGuard, readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_WINDOW = (globalThis as { window?: unknown }).window;

function installMemoryBrowserEnv(hapticSpy = vi.fn()) {
  const bag = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (bag.has(k) ? bag.get(k)! : null),
    setItem: (k: string, v: string) => { bag.set(k, String(v)); },
    removeItem: (k: string) => { bag.delete(k); },
    clear: () => { bag.clear(); },
    key: (i: number) => Array.from(bag.keys())[i] ?? null,
    get length() { return bag.size; },
  };
  Object.defineProperty(globalThis, 'window', {
    value: {
      location: {
        origin: 'http://127.0.0.1:4390',
        hostname: '127.0.0.1',
        port: '4390',
        protocol: 'http:',
        pathname: '/',
        search: '',
        href: 'http://127.0.0.1:4390/',
      },
      localStorage: storage,
      sessionStorage: storage,
      OsmatAndroidBridge: { performHaptic: hapticSpy },
      requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
      cancelAnimationFrame: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    },
    configurable: true,
    writable: true,
  });
  return { storage, hapticSpy };
}

function findElement(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  const children = el.props?.children as ReactNode;
  return children ? findElement(children, predicate) : null;
}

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

function makeSession(sessionId: string, title: string): PersistentChatSession {
  return {
    sessionId,
    title,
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
  };
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  if (ORIGINAL_WINDOW === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    Object.defineProperty(globalThis, 'window', { value: ORIGINAL_WINDOW, configurable: true, writable: true });
  }
  setComposerTextValue('');
  vi.restoreAllMocks();
});

describe('composerSubmitPreflight pure helpers', () => {
  it('matches exact wire JSON UTF-8 byte count including connect sandbox/approval_policy fields', () => {
    const permissions = remotePermissionSettings('bypassPermissions');
    const attachments = [
      { name: '中文截图.png', media_type: 'image/png', encoding: 'base64' as const, data: 'QUJDREVGRw==' },
      { name: 'note.txt', media_type: 'text/plain', encoding: 'utf8' as const, data: '你好\n"world"' },
    ];
    const estimated = estimateRemoteCommandEnvelopeBytes({
      mode: 'connect',
      clientCmdId: 'cmd-1',
      hubSessionId: 'hub-1',
      hostGeneration: 'gen-9',
      workspacePath: 'ws-demo-1',
      agentType: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      permissionMode: 'bypassPermissions',
      promptText: '分析截图',
      attachments,
    });
    const exactWirePayload = JSON.stringify({
      client_cmd_id: 'cmd-1',
      hub_session_id: 'hub-1',
      host_generation: 'gen-9',
      command: {
        action: 'connect',
        mode: 'create',
        workspace_path: 'ws-demo-1',
        ...permissions,
        model: 'gpt-5.4',
        agent_type: 'codex',
        initial_prompt: {
          text: '分析截图',
          attachments,
          model: 'gpt-5.4',
          effort: 'high',
          permission_mode: permissions.permission_mode,
        },
      },
    });
    expect(estimated).toBe(new Blob([exactWirePayload]).size);
  });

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

  it('rejects Local-to-Remote combined 3x3.5 MiB payload exceeding MAX_REMOTE_COMMAND_BYTES (10 MiB)', () => {
    const decodedBytes = Math.floor(3.5 * 1024 * 1024);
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

  it('checks live draft snapshot and cross-scope cleanup in clearAcceptedLocalDraft', () => {
    installMemoryBrowserEnv();
    expect(shouldClearSubmittedDraft('draft text', 'draft text')).toBe(true);
    expect(shouldClearSubmittedDraft('draft text + edited', 'draft text')).toBe(false);

    // Same scope with user edits preserves both ref and localStorage
    writeSessionDraft('local:welcome', 'submitted');
    const textRef = { current: 'submitted + follow-up' };
    clearAcceptedLocalDraft('local:welcome', 'submitted', 'local:welcome', textRef);
    expect(textRef.current).toBe('submitted + follow-up');
    expect(readSessionDraft('local:welcome')).toBe('submitted');

    // Switched scope clears stale Welcome draft in localStorage without clobbering active session ref
    const switchedRef = { current: 'other session draft' };
    clearAcceptedLocalDraft('local:welcome', 'submitted', 'local:sess_other', switchedRef);
    expect(switchedRef.current).toBe('other session draft');
    expect(readSessionDraft('local:welcome')).toBe('');
  });
});

describe('Local Welcome sendPrompt transactional rollback & acceptance timing', () => {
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
    const onAccepted = vi.fn();

    setComposerTextValue('keep my welcome draft');
    const harness = createRunActionsHarness();

    const accepted = await harness.sendPrompt(undefined, undefined, { onAccepted });
    expect(accepted).toBe(false);
    expect(onAccepted).not.toHaveBeenCalled();
    expect(harness.startingRunRef.current).toBe(false);
    expect(getComposerText()).toBe('keep my welcome draft');
    expect(harness.clearQuotes).not.toHaveBeenCalled();
    expect(harness.clearImageAttachments).not.toHaveBeenCalled();
    expect(harness.pushToast).toHaveBeenCalledTimes(1);
    expect(String(harness.pushToast.mock.calls[0]?.[0] ?? '')).toContain('database locked');
  });

  it('preserves text, quotes, and images when another local run is streaming on Welcome', async () => {
    setComposerTextValue('do not lose while busy');
    const onAccepted = vi.fn();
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

    const accepted = await harness.sendPrompt(undefined, undefined, { onAccepted });
    expect(accepted).toBe(false);
    expect(onAccepted).not.toHaveBeenCalled();
    expect(getComposerText()).toBe('do not lose while busy');
    expect(harness.clearQuotes).not.toHaveBeenCalled();
    expect(harness.clearImageAttachments).not.toHaveBeenCalled();
    expect(harness.pushToast).toHaveBeenCalledWith('另一条对话正在回复中，请先停止或等待完成后再发起新对话');
  });

  it('clears localStorage draft and triggers confirm haptic immediately on createProductSession acceptance before slow SSE finishes', async () => {
    const { hapticSpy } = installMemoryBrowserEnv();
    let resolveCreate!: (session: PersistentChatSession) => void;
    vi.spyOn(productApiClient, 'createProductSession').mockImplementationOnce(
      () => new Promise<PersistentChatSession>((resolve) => { resolveCreate = resolve; }),
    );

    let finishSse!: () => void;
    let sseCompleted = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/stream')) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            finishSse = () => {
              controller.enqueue(encoder.encode(
                'event: run_done\ndata: {"ok":true,"runId":"r_slow","sessionId":"sess_slow_1","modelId":"openai/codex-fast","turns":1,"text":"done","todos":[]}\n\n',
              ));
              controller.close();
              sseCompleted = true;
            };
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    setComposerTextValue('slow sse welcome prompt');
    writeSessionDraft('local:welcome', 'slow sse welcome prompt');
    vi.spyOn(ephemeralStores, 'useComposerText').mockReturnValue('slow sse welcome prompt');
    const harness = createRunActionsHarness();

    let capturedSendPromise: Promise<boolean> | null = null;
    const composerStore = {
      activeSession: null,
      sessions: [],
      models: [{ id: 'openai/codex-fast', displayName: 'Codex Fast', provider: 'openai' }],
      agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
      workspaces: [],
      selectedModelId: 'openai/codex-fast',
      selectedAgentId: 'osmat',
      selectedWorkspacePath: 'D:/DemoSpace',
      strengthProfile: 'auto',
      harnessMode: 'auto',
      effortLevel: 'medium',
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'windows', workspaceRoot: 'D:/DemoSpace' },
      quotes: [],
      attachedImages: [],
      streamingRun: null,
      queuedPrompt: null,
      queuedPrompts: [],
      pendingApproval: null,
      skills: [],
      checkpoints: [],
      settings: DEFAULT_PRODUCT_SETTINGS,
      setComposerText: (next: string) => setComposerTextValue(next),
      clearQuotes: harness.clearQuotes,
      pushToast: harness.pushToast,
      sendPrompt: (...args: Parameters<ProductRunActionsDeps['sendPromptRef']['current']>) => {
        capturedSendPromise = harness.sendPrompt(...args);
        return capturedSendPromise;
      },
    } as unknown as OsmatProductStore;

    let tree: ReactNode = null;
    const RawComposer = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function Inspector() {
      tree = RawComposer({ store: composerStore, isMobile: false });
      return null;
    }
    renderToStaticMarkup(createElement(I18nProvider, { locale: 'zh', setLocale: () => {} }, createElement(Inspector)));
    const form = findElement(tree, (el) => el.type === 'form');
    expect(form).not.toBeNull();

    // Trigger real Welcome submit
    (form!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    expect(capturedSendPromise).not.toBeNull();

    // While createProductSession is still in flight: draft intact, haptic not fired yet
    await Promise.resolve();
    expect(readSessionDraft('local:welcome')).toBe('slow sse welcome prompt');
    expect(getComposerText()).toBe('slow sse welcome prompt');
    expect(hapticSpy).not.toHaveBeenCalled();

    // Resolve createProductSession while SSE stays open indefinitely
    resolveCreate(makeSession('sess_slow_1', 'slow sse welcome prompt'));
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    // Critical timing guarantee: SSE has NOT finished, yet localStorage draft is already cleared & haptic already fired!
    expect(harness.pushToast.mock.calls).toEqual([]);
    expect(sseCompleted).toBe(false);
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(getComposerText()).toBe('');
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(hapticSpy).toHaveBeenCalledWith('confirm');

    // Now finish the slow SSE stream and verify clean resolution
    expect(finishSse).toBeTypeOf('function');
    finishSse();
    expect(await capturedSendPromise!).toBe(true);
    expect(sseCompleted).toBe(true);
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

    await Promise.resolve();
    setComposerTextValue('initial welcome prompt + follow-up typing');
    resolveCreate(makeSession('sess_new_1', 'initial welcome prompt'));

    const accepted = await pendingSend;
    expect(accepted).toBe(true);
    expect(getComposerText()).toBe('initial welcome prompt + follow-up typing');
    expect(harness.clearQuotes).toHaveBeenCalledWith('');
    expect(harness.clearImageAttachments).toHaveBeenCalledWith('');
  });

  it('clears text, quotes, and images and preserves image order on valid Welcome send', async () => {
    vi.spyOn(productApiClient, 'createProductSession').mockResolvedValueOnce(makeSession('sess_ok_1', 'valid prompt'));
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

  function setupRemoteWelcomeLaunch(runner: RemoteRunnerInfo) {
    installMemoryBrowserEnv();
    const navigationEpochRef = { current: 0 };
    const onToast = vi.fn();
    const onOpenRemoteSession = vi.fn();
    const selectRemoteSession = vi.fn();
    const clearQuotes = vi.fn();
    const removeImageAttachment = vi.fn();
    const setComposerText = vi.fn();
    const params: UseAgentHubActionsParams = {
      runners: [runner], sessionsRef: { current: [] }, navigationEpochRef, activeSession: null, activeRunner: null,
      canonicalItems: [], optimisticPrompts: [], setOptimisticPrompts: vi.fn(), setSessions: vi.fn(),
      setActiveTarget: vi.fn(), setControlPhase: vi.fn(), setGlobalApprovals: vi.fn(), setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}), refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() }, timersRef: { current: createTimerBag() },
      onToastRef: { current: onToast },
    };
    let launchWorkspaceSession!: ReturnType<typeof useAgentHubActions>['launchWorkspaceSession'];
    renderToStaticMarkup(createElement(function Harness() {
      launchWorkspaceSession = useAgentHubActions(params).launchWorkspaceSession;
      return null;
    }));
    const composerTextRef = { current: 'launch remote task' };
    const draftScopeKeyRef = { current: 'local:welcome' };
    writeSessionDraft('local:welcome', 'launch remote task');
    const attachedImages = [makeImage('img1', 'a.png', 128, 'AQID'), makeImage('img2', 'b.png', 256, 'BAUG')];
    const submit = () => submitRemoteWorkspaceLaunch({
      activeRemoteLaunch: { runnerId: runner.id, workspacePath: 'ws-demo-1', label: 'Project' },
      activeRemoteAgentId: 'codex',
      agentHub: { configured: true, runners: [runner], launchWorkspaceSession, selectRemoteSession } as never,
      desktop: false, isEn: false,
      store: { quotes: [makeQuote()], pushToast: onToast, setComposerText, clearQuotes, removeImageAttachment },
      composerText: 'launch remote task', composerTextRef, draftScopeKey: 'local:welcome', draftScopeKeyRef,
      attachedImages, remoteModelId: '', effectiveRemoteEffort: '', remotePermissionMode: 'auto',
      launchingRemoteRef: { current: false }, setLaunchingRemote: vi.fn(), setOpenMenu: vi.fn(), onOpenRemoteSession,
    });
    return {
      submit, navigationEpochRef, onOpenRemoteSession, selectRemoteSession,
      composerTextRef, clearQuotes, removeImageAttachment, setComposerText, onToast,
    };
  }

  it('clears Welcome draft, quotes, and images once when connectInitialPrompt is false and user switches sessions mid-connect', async () => {
    const dispatchedActions: string[] = [];
    let resolveConnect!: (res: Response) => void;
    globalThis.fetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { command?: { action?: string } };
      const action = body.command?.action ?? '';
      dispatchedActions.push(action);
      if (action === 'connect') return new Promise<Response>((resolve) => { resolveConnect = resolve; });
      return Promise.resolve(makeJsonResponse({ receipt: { status: 'accepted' } }));
    }) as unknown as typeof fetch;

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: false }));
    h.submit();
    await vi.waitFor(() => expect(dispatchedActions).toEqual(['connect']));

    // User switches to another session while connect is in flight
    h.navigationEpochRef.current += 1;
    resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
    await vi.waitFor(() => expect(dispatchedActions).toEqual(['connect', 'send_prompt']));

    expect(h.onOpenRemoteSession).not.toHaveBeenCalled();
    expect(h.selectRemoteSession).not.toHaveBeenCalled();
    expect(h.composerTextRef.current).toBe('');
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(h.setComposerText).toHaveBeenCalledTimes(1);
    expect(h.setComposerText).toHaveBeenCalledWith('');
    expect(h.clearQuotes).toHaveBeenCalledTimes(1);
    expect(h.removeImageAttachment).toHaveBeenCalledTimes(2);
    expect(h.removeImageAttachment.mock.calls).toEqual([['img1'], ['img2']]);
  });

  it('keeps Welcome draft, quotes, and images intact when connect fails before send_prompt dispatches', async () => {
    const dispatchedActions: string[] = [];
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { command?: { action?: string } };
      dispatchedActions.push(body.command?.action ?? '');
      return makeJsonResponse({ error: 'runner_offline', message: '工作站离线' }, 400);
    }) as unknown as typeof fetch;

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: false }));
    h.submit();
    await vi.waitFor(() => expect(h.onToast).toHaveBeenCalled());

    expect(dispatchedActions).toEqual(['connect']);
    expect(h.onOpenRemoteSession).not.toHaveBeenCalled();
    expect(h.composerTextRef.current).toBe('launch remote task');
    expect(readSessionDraft('local:welcome')).toBe('launch remote task');
    expect(h.setComposerText).not.toHaveBeenCalled();
    expect(h.clearQuotes).not.toHaveBeenCalled();
    expect(h.removeImageAttachment).not.toHaveBeenCalled();
  });

  it('clears Welcome draft, quotes, and images once without double removal when connectInitialPrompt is true (openedEarly)', async () => {
    let resolveConnect!: (res: Response) => void;
    globalThis.fetch = vi.fn(() => new Promise<Response>((resolve) => { resolveConnect = resolve; })) as unknown as typeof fetch;

    const h = setupRemoteWelcomeLaunch(makeRunner({ connectInitialPrompt: true }));
    h.submit();
    await vi.waitFor(() => expect(h.onOpenRemoteSession).toHaveBeenCalledTimes(1));

    // Before atomic connect settles, Welcome inputs are not cleared prematurely
    expect(h.clearQuotes).not.toHaveBeenCalled();
    expect(h.removeImageAttachment).not.toHaveBeenCalled();

    resolveConnect(makeJsonResponse({ receipt: { status: 'accepted' } }));
    await vi.waitFor(() => expect(h.clearQuotes).toHaveBeenCalledTimes(1));

    expect(h.onOpenRemoteSession).toHaveBeenCalledTimes(1);
    expect(h.composerTextRef.current).toBe('');
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(h.setComposerText).toHaveBeenCalledTimes(1);
    expect(h.clearQuotes).toHaveBeenCalledTimes(1);
    expect(h.removeImageAttachment).toHaveBeenCalledTimes(2);
  });
});
