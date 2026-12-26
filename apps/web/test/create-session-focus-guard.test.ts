/**
 * Regression tests for welcome-page first-message createProductSession focus guard:
 * - Switching to an existing session while createProductSession is in-flight must not be hijacked
 *   when the newly created session resolves, must not abort loadHistory for the target session,
 *   and must still add and run the newly created session in the background.
 * - Staying on the welcome page must still activate the newly created session and switch to chat.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { setComposerTextValue } from '../src/state/ephemeralStores';
import * as productApiClient from '../src/state/productApiClient';
import { DEFAULT_PRODUCT_SETTINGS } from '../src/state/productApiClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import * as productSseClient from '../src/state/productSseClient';

afterEach(() => {
  vi.restoreAllMocks();
  setComposerTextValue('');
});

function makeSession(sessionId: string, title = sessionId): PersistentChatSession {
  return {
    sessionId,
    title,
    pinned: false,
    archived: false,
    workspaceLabel: 'Demo',
    agentId: 'osmat',
    strengthProfile: 'auto',
    modelId: 'openai/codex-fast',
    effort: 'medium',
    harnessMode: 'auto',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
    entries: [],
    todos: [],
  };
}

function createHarness(initialSessions: PersistentChatSession[] = []) {
  let sessionsState: PersistentChatSession[] = [...initialSessions];
  const activeSessionIdRef = { current: '' };
  const setActiveSessionId = vi.fn((id: string) => {
    activeSessionIdRef.current = id;
  });
  const setActivePageState = vi.fn();
  const pushToast = vi.fn();

  const deps: ProductRunActionsDeps = {
    connectionMode: 'server-hub',
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: {
      platform: 'linux',
      workspaceRoot: '/tmp',
      localOnly: false,
      canSpawnTerminal: false,
      supportsNativeNotifications: false,
      supportsTray: false,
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
    pendingApprovals: [],
    setPendingApprovals: vi.fn(),
    setActivePageState,
    setSessions: (updater) => {
      sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
      deps.sessionsRef.current = sessionsState;
    },
    setStreamingRun: vi.fn(),
    setLastRunAborted: vi.fn(),
    setQueuedBySession: vi.fn(),
    setCheckpoints: vi.fn(),
    setCompiledPrompt: vi.fn(),
    setActiveSessionId,
    enqueuePrompt: vi.fn(),
    removeQueuedPrompt: vi.fn(),
    pushToast,
    refreshAgentHub: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    activeSessionIdRef,
    sessionsRef: { current: sessionsState },
    streamingRunRef: { current: null },
    queuedBySessionRef: { current: {} },
    runAbortRef: { current: null },
    manualAbortedRef: { current: false },
    startingRunRef: { current: false },
    runEpochRef: { current: 0 },
    activeRunSettledRef: { current: null },
    deletedSessionIdsRef: { current: new Set() },
    sendPromptRef: { current: async () => false },
  };

  let captured!: ReturnType<typeof useProductRunActions>;
  function Harness() {
    captured = useProductRunActions(deps);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));

  return {
    sendPrompt: captured.sendPrompt,
    deps,
    activeSessionIdRef,
    setActiveSessionId,
    setActivePageState,
    getSessions: () => sessionsState,
  };
}

describe('welcome-page createProductSession focus guard', () => {
  it('keeps sess_B focus and history load when user switches away while createProductSession is in-flight', async () => {
    const sessB = makeSession('sess_B', 'Existing Session B');
    const sessNew = makeSession('sess_new', 'First Welcome Prompt');
    const harness = createHarness([sessB]);

    let resolveCreate!: (value: PersistentChatSession | null) => void;
    vi.spyOn(productApiClient, 'createProductSession').mockImplementationOnce(
      () => new Promise<PersistentChatSession | null>((resolve) => { resolveCreate = resolve; }),
    );
    const streamSpy = vi.spyOn(productSseClient, 'streamProductRun').mockResolvedValueOnce(undefined);

    let resolveFetchB!: (value: PersistentChatSession | null) => void;
    const fetchSessionSpy = vi.spyOn(productApiClient, 'fetchProductSession').mockImplementationOnce(
      () => new Promise<PersistentChatSession | null>((resolve) => { resolveFetchB = resolve; }),
    );

    const sendPromise = harness.sendPrompt('hello from welcome');

    // User switches to sess_B while createProductSession is still in-flight (selectSession does not bump runEpochRef)
    harness.activeSessionIdRef.current = 'sess_B';
    const loadHistoryB = (async () => {
      const fresh = await productApiClient.fetchProductSession('sess_B');
      if (harness.activeSessionIdRef.current !== 'sess_B') {
        return { abortedByFocusMismatch: true, session: null };
      }
      return { abortedByFocusMismatch: false, session: fresh };
    })();

    // Now createProductSession resolves with sess_new
    resolveCreate(sessNew);
    const accepted = await sendPromise;

    // Resolve sess_B history fetch after createProductSession has already settled
    const loadedSessB: PersistentChatSession = {
      ...sessB,
      entries: [{ id: 'e_b1', parentId: null, kind: 'user', text: 'old msg', timestamp: '2026-12-25T00:00:00Z', harnessMode: 'pi-sovereign' }],
    };
    resolveFetchB(loadedSessB);
    const historyResult = await loadHistoryB;

    expect(accepted).toBe(true);
    expect(harness.activeSessionIdRef.current).toBe('sess_B');
    expect(harness.setActiveSessionId).not.toHaveBeenCalledWith('sess_new');
    expect(harness.setActivePageState).not.toHaveBeenCalledWith('chat');
    expect(harness.getSessions().some((s) => s.sessionId === 'sess_new')).toBe(true);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy.mock.calls[0]?.[0]?.sessionId).toBe('sess_new');
    expect(fetchSessionSpy).toHaveBeenCalledWith('sess_B');
    expect(historyResult.abortedByFocusMismatch).toBe(false);
    expect(historyResult.session?.sessionId).toBe('sess_B');
  });

  it('activates sess_new and switches to chat when user stays on welcome page', async () => {
    const sessNew = makeSession('sess_new', 'Stay On Welcome');
    const harness = createHarness();

    vi.spyOn(productApiClient, 'createProductSession').mockResolvedValueOnce(sessNew);
    const streamSpy = vi.spyOn(productSseClient, 'streamProductRun').mockResolvedValueOnce(undefined);

    const accepted = await harness.sendPrompt('hello staying on welcome');

    expect(accepted).toBe(true);
    expect(harness.setActiveSessionId).toHaveBeenCalledWith('sess_new');
    expect(harness.activeSessionIdRef.current).toBe('sess_new');
    expect(harness.setActivePageState).toHaveBeenCalledWith('chat');
    expect(harness.getSessions().some((s) => s.sessionId === 'sess_new')).toBe(true);
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy.mock.calls[0]?.[0]?.sessionId).toBe('sess_new');
  });
});
