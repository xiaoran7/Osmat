/**
 * Behavioral regression tests for:
 * 1. Acceptance-gated draft/quote/image clearing & promoting.current serialization in local mid-run steer.
 * 2. Submit-time 10 MiB remote command envelope budget preflight in AgentHubComposer.
 * 3. Session-scoped cleanup in submitRemoteWorkspaceLaunch when switching local sessions mid-launch.
 * Author: Tanner
 */
import { createElement, isValidElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { OsmatRemoteComposer, resetComposerDraftScopeForTest } from '../src/components/OsmatRemoteComposer';
import { AgentHubComposer, type RemoteAttachmentPayload } from '../src/components/AgentHubComposer';
import {
  REMOTE_PAYLOAD_TOO_LARGE_EN,
  REMOTE_PAYLOAD_TOO_LARGE_ZH,
  estimateRemoteCommandEnvelopeBytes,
  submitRemoteWorkspaceLaunch,
} from '../src/lib/composerSubmitPreflight';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { getComposerText, setComposerTextValue } from '../src/state/ephemeralStores';
import { clearScopedItemsInRecord, resolveAttachmentScopeKey, type QueuedFollowUpItem } from '../src/state/productSessionTree';
import * as productSseClient from '../src/state/productSseClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ComposerImageAttachment, OsmatProductStore, QuotedSnippet } from '../src/types/product';
import { readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

class MemoryStorage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null; }
  key(i: number) { return Array.from(this.map.keys())[i] ?? null; }
  removeItem(k: string) { this.map.delete(k); }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
}

function findElement(node: ReactNode, pred: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, pred);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as ReactElement<Record<string, unknown>>;
  if (pred(el)) return el;
  return findElement(el.props.children as ReactNode, pred);
}

function makeSession(sessionId: string): PersistentChatSession {
  const now = '2026-12-23T08:00:00.000Z';
  return {
    sessionId,
    title: sessionId,
    createdAt: now,
    updatedAt: now,
    agentId: 'osmat',
    modelId: 'openai/codex-fast',
    harnessMode: 'auto',
    strengthProfile: 'auto',
    executionPlane: 'cloud-hub',
    entries: [],
    todos: [],
  };
}

function makeImage(id: string, name: string): ComposerImageAttachment {
  return { id, name, mediaType: 'image/png', dataBase64: 'AAAA', sizeBytes: 3 };
}

function makeQuote(id: string, text: string): QuotedSnippet {
  return { id, label: 'Snippet', text };
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function makeRemoteSession(): RemoteSessionInfo {
  return {
    runnerId: 'runner_1',
    hubSessionId: 'hub_sess_1',
    hostGeneration: 'gen_1',
    title: 'Remote Session',
    workspacePath: '/work/repo',
    agent: 'codex',
    model: 'gpt-5',
    online: true,
    controlConnected: true,
    executionState: 'idle',
  } as RemoteSessionInfo;
}

function makeRunner(): RemoteRunnerInfo {
  return {
    id: 'runner_1',
    deviceName: 'PC',
    online: true,
    hostGeneration: 'gen_1',
    remoteFsSupported: true,
    universalPreview: true,
    codexSessionControl: true,
    codexGoal: true,
    availableAgents: [{ id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true }],
    workspaces: ['/work/repo'],
    workspaceLabels: { '/work/repo': 'repo' },
    candidates: [],
    hasFullDiscovery: true,
    localDirect: false,
  };
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  const local = new MemoryStorage();
  const session = new MemoryStorage();
  vi.stubGlobal('localStorage', local);
  vi.stubGlobal('sessionStorage', session);
  vi.stubGlobal('window', {
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', port: '4390', protocol: 'http:', pathname: '/', search: '', href: 'http://127.0.0.1:4390/' },
    localStorage: local,
    sessionStorage: session,
    requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
  resetComposerDraftScopeForTest();
  setComposerTextValue('');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetComposerDraftScopeForTest();
  setComposerTextValue('');
});

describe('Local mid-run steering acceptance-gated draft clear & promoting serialization', () => {
  function createRunActionsHarness(overrides: Partial<ProductRunActionsDeps> = {}) {
    let sessionsState: PersistentChatSession[] = [makeSession('sess_1')];
    let queuedBySession: Record<string, QueuedFollowUpItem[]> = {};
    const queuedBySessionRef = { current: queuedBySession };
    const enqueuePrompt = vi.fn((text: string, targetSessionId?: string, images?: { mediaType: string; dataBase64: string; name?: string }[]) => {
      const sid = targetSessionId || 'sess_1';
      const item: QueuedFollowUpItem = { id: `q_${Date.now()}_${Math.random()}`, sessionId: sid, text, images, createdAt: Date.now() };
      queuedBySession = { ...queuedBySession, [sid]: [...(queuedBySession[sid] ?? []), item] };
      queuedBySessionRef.current = queuedBySession;
    });
    const removeQueuedPrompt = vi.fn((id: string) => {
      const next: Record<string, QueuedFollowUpItem[]> = {};
      for (const [k, list] of Object.entries(queuedBySession)) {
        const filtered = list.filter((it) => it.id !== id);
        if (filtered.length > 0) next[k] = filtered;
      }
      queuedBySession = next;
      queuedBySessionRef.current = next;
    });
    const pushToast = vi.fn();
    const sendPromptRef = { current: vi.fn(async () => false) as ProductRunActionsDeps['sendPromptRef']['current'] };
    const deps: ProductRunActionsDeps = {
      connectionMode: 'server-hub',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: {
        platform: 'linux', workspaceRoot: '/tmp', localOnly: false,
        canSpawnTerminal: false, supportsNativeNotifications: false, supportsTray: false,
      } as ProductRunActionsDeps['hostCapabilities'],
      models: [{ id: 'openai/codex-fast', displayName: 'Codex Fast', provider: 'openai' }],
      selectedWorkspacePath: '/tmp',
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      selectedModelId: 'openai/codex-fast',
      harnessMode: 'auto',
      executionPlane: 'cloud-hub',
      effortLevel: 'medium',
      quotesByScopeRef: { current: {} },
      imagesByScopeRef: { current: {} },
      clearQuotes: vi.fn(),
      clearImageAttachments: vi.fn(),
      pendingApproval: null,
      setPendingApprovals: vi.fn(),
      setActivePageState: vi.fn(),
      setSessions: (updater) => {
        sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
        deps.sessionsRef.current = sessionsState;
      },
      setStreamingRun: vi.fn(),
      setLastRunAborted: vi.fn(),
      setQueuedBySession: (updater) => {
        queuedBySession = typeof updater === 'function' ? updater(queuedBySession) : updater;
        queuedBySessionRef.current = queuedBySession;
      },
      setCheckpoints: vi.fn(),
      setCompiledPrompt: vi.fn(),
      setActiveSessionId: vi.fn(),
      enqueuePrompt,
      removeQueuedPrompt,
      pushToast,
      refreshAgentHub: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      activeSessionIdRef: { current: 'sess_1' },
      sessionsRef: { current: sessionsState },
      streamingRunRef: { current: null },
      queuedBySessionRef,
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      startingRunRef: { current: false },
      runEpochRef: { current: 0 },
      activeRunSettledRef: { current: null },
      deletedSessionIdsRef: { current: new Set() },
      sendPromptRef,
      ...overrides,
    };

    let actions!: ReturnType<typeof useProductRunActions>;
    function Harness() {
      actions = useProductRunActions(deps);
      return null;
    }
    renderToStaticMarkup(createElement(Harness));
    return { actions, deps, enqueuePrompt, removeQueuedPrompt, pushToast, sendPromptRef, getQueued: () => queuedBySession };
  }

  it('preserves composer draft, quotes, and images if steerActiveRun cannot dispatch, and clears upon acceptance', async () => {
    let quotesByScope: Record<string, QuotedSnippet[]> = { sess_1: [makeQuote('q1', 'quoted line')] };
    let imagesByScope: Record<string, ComposerImageAttachment[]> = { sess_1: [makeImage('img1', 'a.png')] };
    const clearQuotes = vi.fn((scope?: string, onlyIds?: ReadonlyArray<string>) => {
      quotesByScope = clearScopedItemsInRecord(quotesByScope, resolveAttachmentScopeKey(scope ?? 'sess_1'), onlyIds);
    });
    const clearImageAttachments = vi.fn((scope?: string, onlyIds?: ReadonlyArray<string>) => {
      imagesByScope = clearScopedItemsInRecord(imagesByScope, resolveAttachmentScopeKey(scope ?? 'sess_1'), onlyIds);
    });

    let resolveSteer!: (ok: boolean) => void;
    vi.spyOn(productSseClient, 'steerActiveProductRun').mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveSteer = resolve; }),
    );

    const harness = createRunActionsHarness({
      streamingRunRef: {
        current: {
          runId: 'run_live', sessionId: 'sess_1', startedAtMs: Date.now(),
          thinkingText: '', assistantText: '', activeTools: [], todos: [],
        },
      },
    });

    writeSessionDraft('local:sess_1', 'follow up steer');
    setComposerTextValue('follow up steer');

    const store = {
      activeSession: makeSession('sess_1'),
      connectionMode: 'server-hub',
      hostCapabilities: harness.deps.hostCapabilities,
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      selectedModelId: 'openai/codex-fast',
      effortLevel: 'medium',
      harnessMode: 'auto',
      models: harness.deps.models,
      agents: [{ id: 'osmat', label: 'Osmat', available: true }],
      workspaces: [],
      selectedWorkspacePath: '/tmp',
      streamingRun: harness.deps.streamingRunRef.current,
      queuedPrompt: null,
      queuedPrompts: [],
      pendingApproval: null,
      quotes: quotesByScope.sess_1,
      attachedImages: imagesByScope.sess_1,
      setComposerText: setComposerTextValue,
      clearQuotes,
      clearImageAttachments,
      removeQuote: vi.fn(),
      enqueuePrompt: harness.enqueuePrompt,
      pushToast: harness.pushToast,
      steerActiveRun: harness.actions.steerActiveRun,
      sendPrompt: harness.actions.sendPrompt,
    } as unknown as OsmatProductStore;

    let tree: ReactNode = null;
    const RawComposer = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function Inspector() {
      tree = RawComposer({ store, isMobile: false, runningSend: 'steer' });
      return null;
    }
    renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(Inspector)));
    const form = findElement(tree, (el) => el.type === 'form');
    expect(form).not.toBeNull();

    // Submit mid-run steer while steerActiveProductRun is pending
    (form!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);

    // Before acceptance: text, storage draft, quotes, and images must all remain intact
    expect(getComposerText()).toBe('follow up steer');
    expect(readSessionDraft('local:sess_1')).toBe('follow up steer');
    expect(clearQuotes).not.toHaveBeenCalled();
    expect(clearImageAttachments).not.toHaveBeenCalled();

    // Accept steer -> draft, quotes, and images clear immediately
    resolveSteer(true);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(getComposerText()).toBe('');
    expect(readSessionDraft('local:sess_1')).toBe('');
    expect(clearQuotes).toHaveBeenCalledWith('sess_1', ['q1']);
    expect(clearImageAttachments).toHaveBeenCalledWith('sess_1', ['img1']);
    expect(quotesByScope.sess_1).toBeUndefined();
    expect(imagesByScope.sess_1).toBeUndefined();
  });

  it('preserves quotes and images added to the same session while awaiting delayed steer acceptance', async () => {
    let quotesByScope: Record<string, QuotedSnippet[]> = { sess_1: [makeQuote('q1', 'submitted quote')] };
    let imagesByScope: Record<string, ComposerImageAttachment[]> = { sess_1: [makeImage('img1', 'submitted.png')] };
    const clearQuotes = vi.fn((scope?: string, onlyIds?: ReadonlyArray<string>) => {
      quotesByScope = clearScopedItemsInRecord(quotesByScope, resolveAttachmentScopeKey(scope ?? 'sess_1'), onlyIds);
    });
    const clearImageAttachments = vi.fn((scope?: string, onlyIds?: ReadonlyArray<string>) => {
      imagesByScope = clearScopedItemsInRecord(imagesByScope, resolveAttachmentScopeKey(scope ?? 'sess_1'), onlyIds);
    });

    let resolveSteer!: (ok: boolean) => void;
    vi.spyOn(productSseClient, 'steerActiveProductRun').mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveSteer = resolve; }),
    );

    const harness = createRunActionsHarness({
      streamingRunRef: {
        current: {
          runId: 'run_live', sessionId: 'sess_1', startedAtMs: Date.now(),
          thinkingText: '', assistantText: '', activeTools: [], todos: [],
        },
      },
    });

    writeSessionDraft('local:sess_1', 'first steer');
    setComposerTextValue('first steer');

    const store = {
      activeSession: makeSession('sess_1'),
      connectionMode: 'server-hub',
      hostCapabilities: harness.deps.hostCapabilities,
      selectedAgentId: 'osmat',
      strengthProfile: 'auto',
      selectedModelId: 'openai/codex-fast',
      effortLevel: 'medium',
      harnessMode: 'auto',
      models: harness.deps.models,
      agents: [{ id: 'osmat', label: 'Osmat', available: true }],
      workspaces: [],
      selectedWorkspacePath: '/tmp',
      streamingRun: harness.deps.streamingRunRef.current,
      queuedPrompt: null,
      queuedPrompts: [],
      pendingApproval: null,
      quotes: quotesByScope.sess_1,
      attachedImages: imagesByScope.sess_1,
      setComposerText: setComposerTextValue,
      clearQuotes,
      clearImageAttachments,
      removeQuote: vi.fn(),
      enqueuePrompt: harness.enqueuePrompt,
      pushToast: harness.pushToast,
      steerActiveRun: harness.actions.steerActiveRun,
      sendPrompt: harness.actions.sendPrompt,
    } as unknown as OsmatProductStore;

    let tree: ReactNode = null;
    const RawComposer = (OsmatRemoteComposer as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    function Inspector() {
      tree = RawComposer({ store, isMobile: false, runningSend: 'steer' });
      return null;
    }
    renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(Inspector)));
    const form = findElement(tree, (el) => el.type === 'form');
    expect(form).not.toBeNull();

    // Submit mid-run steer while steerActiveProductRun is pending
    (form!.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);

    // While waiting for receipt in the SAME session, user adds a new quote and a new image
    quotesByScope = { ...quotesByScope, sess_1: [...quotesByScope.sess_1!, makeQuote('q2', 'newly added quote')] };
    imagesByScope = { ...imagesByScope, sess_1: [...imagesByScope.sess_1!, makeImage('img2', 'newly-added.png')] };

    // Delayed acceptance arrives for the first submission
    resolveSteer(true);
    for (let i = 0; i < 4; i += 1) await Promise.resolve();

    // Only the submitted quote/image IDs are cleared; newly added items remain intact
    expect(clearQuotes).toHaveBeenCalledWith('sess_1', ['q1']);
    expect(clearImageAttachments).toHaveBeenCalledWith('sess_1', ['img1']);
    expect(quotesByScope.sess_1).toEqual([makeQuote('q2', 'newly added quote')]);
    expect(imagesByScope.sess_1).toEqual([makeImage('img2', 'newly-added.png')]);
  });

  it('forwards to sendPromptRef when streamingRunRef is null, or returns false without onAccepted when rejected', async () => {
    const onAcceptedRejected = vi.fn();
    const harnessRejected = createRunActionsHarness({ streamingRunRef: { current: null } });
    harnessRejected.sendPromptRef.current = vi.fn(async () => false);

    const resFalse = await harnessRejected.actions.steerActiveRun('settled prompt', undefined, {
      targetSessionId: 'sess_1',
      onAccepted: onAcceptedRejected,
    });
    expect(resFalse).toBe(false);
    expect(onAcceptedRejected).not.toHaveBeenCalled();

    const onAcceptedForwarded = vi.fn();
    const harnessOk = createRunActionsHarness({ streamingRunRef: { current: null } });
    harnessOk.sendPromptRef.current = vi.fn(async (_text, _sid, opts) => {
      opts?.onAccepted?.();
      return true;
    });

    const resTrue = await harnessOk.actions.steerActiveRun('settled prompt', undefined, {
      targetSessionId: 'sess_1',
      onAccepted: onAcceptedForwarded,
    });
    expect(resTrue).toBe(true);
    expect(harnessOk.sendPromptRef.current).toHaveBeenCalledWith('settled prompt', 'sess_1', {
      alreadyExpanded: true, onAccepted: onAcceptedForwarded,
    });
    expect(onAcceptedForwarded).toHaveBeenCalledTimes(1);
  });

  it.each(['rejected', 'failed', 'applied'])('settles a pending steer once when the run is %s', async (outcome) => {
    let finishStream!: () => void;
    let resolveSteer!: (ok: boolean) => void;
    const harness = createRunActionsHarness();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/runs/stream')) {
        return new Response(new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(enc.encode('event: run_started\ndata: {"runId":"r_first","sessionId":"sess_1"}\n\n'));
            finishStream = () => {
              if (outcome === 'applied') {
                const steer = harness.getQueued().sess_1![0]!;
                const receipt = { runId: steer.steerRunId, sessionId: 'sess_1', steerIds: [steer.id] };
                controller.enqueue(enc.encode(`event: steer_applied\ndata: ${JSON.stringify(receipt)}\n\n`.repeat(2)));
              }
              const event = outcome === 'failed' ? 'run_error' : 'run_done';
              controller.enqueue(enc.encode(`event: ${event}\ndata: {"runId":"r_first","sessionId":"sess_1","message":"failed","turns":1,"text":"done"}\n\n`));
              controller.close();
            };
          },
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.includes('/v1/sessions/sess_1')) {
        return new Response(JSON.stringify(makeSession('sess_1')), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return makeSseResponse([]);
    }) as unknown as typeof fetch;
    vi.spyOn(productSseClient, 'steerActiveProductRun').mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveSteer = resolve; }),
    );
    const dispatch = vi.fn(async () => true);
    harness.deps.sendPromptRef.current = dispatch;
    const firstRunPromise = harness.actions.sendPrompt('turn 1', 'sess_1');
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(harness.deps.streamingRunRef.current?.sessionId).toBe('sess_1');
    const onAccepted = vi.fn();
    const steerPromise = harness.actions.steerActiveRun('follow up steer', undefined, {
      targetSessionId: 'sess_1',
      onAccepted,
    });
    // Exercise both orderings of the POST and the stream receipt, including replay.
    if (outcome === 'failed') resolveSteer(true);
    finishStream();
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(dispatch).not.toHaveBeenCalled();
    if (outcome !== 'failed') {
      expect(onAccepted).not.toHaveBeenCalled();
      resolveSteer(outcome === 'applied');
    }
    expect(await steerPromise).toBe(true);
    await firstRunPromise;
    expect(onAccepted).toHaveBeenCalledTimes(1);
    if (outcome === 'rejected') expect(dispatch).toHaveBeenCalledWith('follow up steer', 'sess_1', expect.anything());
    else expect(dispatch).not.toHaveBeenCalled();
    if (outcome === 'failed') expect(harness.getQueued().sess_1).toMatchObject([{ text: 'follow up steer', paused: true }]);
    if (outcome === 'applied') expect(harness.getQueued().sess_1).toBeUndefined();
  });
});

describe('AgentHubComposer submit-time 10 MiB envelope budget preflight', () => {
  function renderAgentHubForm(props: {
    promptDraft: string;
    attachments: RemoteAttachmentPayload[];
    isEn: boolean;
    onSubmitPrompt: ReturnType<typeof vi.fn>;
    onToast: ReturnType<typeof vi.fn>;
  }) {
    let tree: ReactNode = null;
    const RawAh = (AgentHubComposer as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    function Inspector() {
      tree = RawAh({
        session: makeRemoteSession(),
        runnerLabel: 'PC',
        isMobile: false,
        isEn: props.isEn,
        isRemoteRunning: false,
        cmdBusy: false,
        browserOnline: true,
        promptDraft: props.promptDraft,
        queuedPrompt: '',
        attachments: props.attachments,
        setAttachments: vi.fn(),
        onPromptDraftChange: vi.fn(),
        onSubmitPrompt: props.onSubmitPrompt,
        onInterrupt: vi.fn(),
        onFlushQueuedNow: vi.fn(),
        onEditQueued: vi.fn(),
        onCancelQueued: vi.fn(),
        onToast: props.onToast,
      });
      return null;
    }
    renderToStaticMarkup(createElement(Inspector));
    const form = findElement(tree, (el) => el.type === 'form');
    expect(form).not.toBeNull();
    return form!;
  }

  it('blocks a 10,200,318-byte attachment + 400 KiB prompt before calling onSubmitPrompt and shows localized toast', () => {
    const attachmentData = 'A'.repeat(10_200_318);
    const largeText = 'x'.repeat(400 * 1024);
    const attachments: RemoteAttachmentPayload[] = [
      { name: 'big.bin', media_type: 'application/octet-stream', encoding: 'base64', data: attachmentData },
    ];

    // Verify exact combined payload exceeds 10 MiB
    const totalBytes = estimateRemoteCommandEnvelopeBytes({
      mode: 'send_prompt',
      hubSessionId: 'hub_sess_1',
      hostGeneration: 'gen_1',
      promptText: largeText,
      attachments,
      model: 'gpt-5',
      permissionMode: 'auto',
    });
    expect(totalBytes).toBeGreaterThan(10 * 1024 * 1024);

    // English toast
    const onSubmitEn = vi.fn(async () => {});
    const onToastEn = vi.fn();
    const formEn = renderAgentHubForm({
      promptDraft: largeText,
      attachments,
      isEn: true,
      onSubmitPrompt: onSubmitEn,
      onToast: onToastEn,
    });
    (formEn.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    expect(onSubmitEn).not.toHaveBeenCalled();
    expect(onToastEn).toHaveBeenCalledWith(REMOTE_PAYLOAD_TOO_LARGE_EN);

    // Chinese toast
    const onSubmitZh = vi.fn(async () => {});
    const onToastZh = vi.fn();
    const formZh = renderAgentHubForm({
      promptDraft: largeText,
      attachments,
      isEn: false,
      onSubmitPrompt: onSubmitZh,
      onToast: onToastZh,
    });
    (formZh.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    expect(onSubmitZh).not.toHaveBeenCalled();
    expect(onToastZh).toHaveBeenCalledWith(REMOTE_PAYLOAD_TOO_LARGE_ZH);
  });

  it('allows under-budget payloads through to onSubmitPrompt', () => {
    const onSubmit = vi.fn(async () => {});
    const onToast = vi.fn();
    const form = renderAgentHubForm({
      promptDraft: 'hello remote',
      attachments: [{ name: 'note.txt', media_type: 'text/plain', encoding: 'utf8', data: 'abc' }],
      isEn: true,
      onSubmitPrompt: onSubmit,
      onToast,
    });
    (form.props.onSubmit as (e: FormEvent<HTMLFormElement>) => void)({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    expect(onToast).not.toHaveBeenCalled();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      prompt: 'hello remote',
      model: 'gpt-5',
      permissionMode: 'bypassPermissions',
    });
  });
});

describe('submitRemoteWorkspaceLaunch session-scoped onPromptDispatched cleanup', () => {
  it('preserves inputs on onOpen before dispatch, then clears only Welcome submitted IDs on onPromptDispatched without wiping switched session', async () => {
    let quotesByScope: Record<string, QuotedSnippet[]> = {
      [resolveAttachmentScopeKey('')]: [makeQuote('q_welcome', 'welcome quote')],
      [resolveAttachmentScopeKey('sess_other')]: [makeQuote('q_other', 'other session quote')],
    };
    let imagesByScope: Record<string, ComposerImageAttachment[]> = {
      [resolveAttachmentScopeKey('')]: [makeImage('img_w', 'welcome.png')],
      [resolveAttachmentScopeKey('sess_other')]: [makeImage('img_o', 'other.png')],
    };
    let activeSessionId = '';
    const setComposerText = vi.fn();
    const clearQuotes = vi.fn((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
      quotesByScope = clearScopedItemsInRecord(quotesByScope, resolveAttachmentScopeKey(scopeSessionId ?? activeSessionId), onlyIds);
    });
    const clearImageAttachments = vi.fn((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
      imagesByScope = clearScopedItemsInRecord(imagesByScope, resolveAttachmentScopeKey(scopeSessionId ?? activeSessionId), onlyIds);
    });

    writeSessionDraft('local:welcome', 'launch welcome prompt');
    writeSessionDraft('local:sess_other', 'other session draft');
    const composerTextRef = { current: 'launch welcome prompt' };
    const draftScopeKeyRef = { current: 'local:welcome' };

    let capturedOnOpen: ((runnerId: string, hubId: string) => void) | undefined;
    let capturedOnPromptDispatched: (() => void) | undefined;
    const onOpenRemoteSession = vi.fn();
    const launchWorkspaceSession = vi.fn(
      async (_runner, _ws, _label, opts: { onOpen?: (r: string, h: string) => void; onPromptDispatched?: () => void }) => {
        capturedOnOpen = opts.onOpen;
        capturedOnPromptDispatched = opts.onPromptDispatched;
        return 'hub_new_1';
      },
    );

    submitRemoteWorkspaceLaunch({
      activeRemoteLaunch: { runnerId: 'runner_1', runnerName: 'PC', workspacePath: '/work/repo', label: 'repo', agentType: 'codex' },
      activeRemoteAgentId: 'codex',
      agentHub: {
        configured: true,
        runners: [makeRunner()],
        launchWorkspaceSession,
        selectRemoteSession: vi.fn(),
      } as unknown as AgentHubGlobalStore,
      desktop: false,
      isEn: false,
      store: {
        quotes: quotesByScope[resolveAttachmentScopeKey('')]!,
        pushToast: vi.fn(),
        setComposerText,
        clearQuotes,
        clearImageAttachments,
        removeImageAttachment: vi.fn(),
      },
      composerText: 'launch welcome prompt',
      composerTextRef,
      draftScopeKey: 'local:welcome',
      draftScopeKeyRef,
      attachedImages: imagesByScope[resolveAttachmentScopeKey('')]!,
      remoteModelId: '',
      effectiveRemoteEffort: '',
      remotePermissionMode: 'auto',
      launchingRemoteRef: { current: false },
      setLaunchingRemote: vi.fn(),
      setOpenMenu: vi.fn(),
      onOpenRemoteSession,
    });

    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(capturedOnOpen).toBeTypeOf('function');
    expect(capturedOnPromptDispatched).toBeTypeOf('function');

    // User switches to another local session while remote launch is still connecting
    activeSessionId = 'sess_other';
    draftScopeKeyRef.current = 'local:sess_other';
    composerTextRef.current = 'other session draft';

    // Session opens before prompt is accepted/dispatched: inputs must remain intact
    capturedOnOpen!('runner_1', 'hub_new_1');
    expect(onOpenRemoteSession).toHaveBeenCalledWith('runner_1', 'hub_new_1');
    expect(readSessionDraft('local:welcome')).toBe('launch welcome prompt');
    expect(clearQuotes).not.toHaveBeenCalled();
    expect(clearImageAttachments).not.toHaveBeenCalled();
    expect(quotesByScope[resolveAttachmentScopeKey('')]).toHaveLength(1);
    expect(imagesByScope[resolveAttachmentScopeKey('')]).toHaveLength(1);

    // Prompt is accepted/dispatched: Welcome submitted IDs clear while switched session stays intact
    capturedOnPromptDispatched!();
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(clearQuotes).toHaveBeenCalledWith('', ['q_welcome']);
    expect(clearImageAttachments).toHaveBeenCalledWith('', ['img_w']);
    expect(quotesByScope[resolveAttachmentScopeKey('')]).toBeUndefined();
    expect(imagesByScope[resolveAttachmentScopeKey('')]).toBeUndefined();
    expect(setComposerText).not.toHaveBeenCalled();
    expect(composerTextRef.current).toBe('other session draft');
    expect(readSessionDraft('local:sess_other')).toBe('other session draft');
    expect(quotesByScope[resolveAttachmentScopeKey('sess_other')]).toEqual([makeQuote('q_other', 'other session quote')]);
    expect(imagesByScope[resolveAttachmentScopeKey('sess_other')]).toEqual([makeImage('img_o', 'other.png')]);
  });

  it('preserves inputs on onOpen and keeps newly added same-scope quotes/images when onPromptDispatched clears submitted IDs', async () => {
    const welcomeScope = resolveAttachmentScopeKey('');
    let quotesByScope: Record<string, QuotedSnippet[]> = { [welcomeScope]: [makeQuote('q_w1', 'submitted quote')] };
    let imagesByScope: Record<string, ComposerImageAttachment[]> = { [welcomeScope]: [makeImage('img_w1', 'submitted.png')] };
    const setComposerText = vi.fn();
    const clearQuotes = vi.fn((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
      quotesByScope = clearScopedItemsInRecord(quotesByScope, resolveAttachmentScopeKey(scopeSessionId ?? ''), onlyIds);
    });
    const clearImageAttachments = vi.fn((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
      imagesByScope = clearScopedItemsInRecord(imagesByScope, resolveAttachmentScopeKey(scopeSessionId ?? ''), onlyIds);
    });

    writeSessionDraft('local:welcome', 'launch prompt');
    const composerTextRef = { current: 'launch prompt' };
    const draftScopeKeyRef = { current: 'local:welcome' };
    let capturedOnOpen: ((runnerId: string, hubId: string) => void) | undefined;
    let capturedOnPromptDispatched: (() => void) | undefined;

    submitRemoteWorkspaceLaunch({
      activeRemoteLaunch: { runnerId: 'runner_1', runnerName: 'PC', workspacePath: '/work/repo', label: 'repo', agentType: 'codex' },
      activeRemoteAgentId: 'codex',
      agentHub: {
        configured: true,
        runners: [makeRunner()],
        launchWorkspaceSession: vi.fn(
          async (_r, _w, _l, opts: { onOpen?: (r: string, h: string) => void; onPromptDispatched?: () => void }) => {
            capturedOnOpen = opts.onOpen;
            capturedOnPromptDispatched = opts.onPromptDispatched;
            return 'hub_new_2';
          },
        ),
        selectRemoteSession: vi.fn(),
      } as unknown as AgentHubGlobalStore,
      desktop: false,
      isEn: false,
      store: {
        quotes: quotesByScope[welcomeScope]!,
        pushToast: vi.fn(),
        setComposerText,
        clearQuotes,
        clearImageAttachments,
        removeImageAttachment: vi.fn(),
      },
      composerText: 'launch prompt',
      composerTextRef,
      draftScopeKey: 'local:welcome',
      draftScopeKeyRef,
      attachedImages: imagesByScope[welcomeScope]!,
      remoteModelId: '',
      effectiveRemoteEffort: '',
      remotePermissionMode: 'auto',
      launchingRemoteRef: { current: false },
      setLaunchingRemote: vi.fn(),
      setOpenMenu: vi.fn(),
      onOpenRemoteSession: vi.fn(),
    });

    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(capturedOnOpen).toBeTypeOf('function');
    expect(capturedOnPromptDispatched).toBeTypeOf('function');

    // User adds a new quote and image to the same Welcome scope while launch is pending
    quotesByScope = { ...quotesByScope, [welcomeScope]: [...quotesByScope[welcomeScope]!, makeQuote('q_w2', 'added quote')] };
    imagesByScope = { ...imagesByScope, [welcomeScope]: [...imagesByScope[welcomeScope]!, makeImage('img_w2', 'added.png')] };

    // Opening before dispatch preserves draft and all attachments
    capturedOnOpen!('runner_1', 'hub_new_2');
    expect(setComposerText).not.toHaveBeenCalled();
    expect(readSessionDraft('local:welcome')).toBe('launch prompt');
    expect(clearQuotes).not.toHaveBeenCalled();
    expect(clearImageAttachments).not.toHaveBeenCalled();
    expect(quotesByScope[welcomeScope]).toHaveLength(2);
    expect(imagesByScope[welcomeScope]).toHaveLength(2);

    // Acceptance/dispatch clears only the submitted IDs and draft, retaining newly added items
    capturedOnPromptDispatched!();
    expect(setComposerText).toHaveBeenCalledWith('');
    expect(readSessionDraft('local:welcome')).toBe('');
    expect(clearQuotes).toHaveBeenCalledWith('', ['q_w1']);
    expect(clearImageAttachments).toHaveBeenCalledWith('', ['img_w1']);
    expect(quotesByScope[welcomeScope]).toEqual([makeQuote('q_w2', 'added quote')]);
    expect(imagesByScope[welcomeScope]).toEqual([makeImage('img_w2', 'added.png')]);
  });
});
