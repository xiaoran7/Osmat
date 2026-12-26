import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { combineConversations } from '../src/lib/conversationList';
import {
  findNativeApprovalById,
  listNativeApprovals,
  markNativeApprovalFailed,
  markNativeApprovalSubmitting,
  nativeApprovalKey,
  removeNativeApprovalById,
  removeNativeApprovalByResolvedEvent,
  removeNativeApprovalBySession,
  selectPrimaryNativeApproval,
  selectSessionNativeApproval,
  upsertNativeApproval,
  type NativeApprovalMap,
} from '../src/state/nativeApprovalStore';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { resetStateForGatewaySwitch, type GatewaySwitchResetDeps } from '../src/state/productGatewaySwitch';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ActiveStreamingRun, OsmatProductStore, PendingRuntimeApproval } from '../src/types/product';

const origFetch = globalThis.fetch;
const origWindow = globalThis.window;

afterEach(() => {
  globalThis.fetch = origFetch;
  (globalThis as unknown as { window?: unknown }).window = origWindow;
  vi.restoreAllMocks();
});

function makePending(overrides: Partial<PendingRuntimeApproval> = {}): PendingRuntimeApproval {
  return {
    id: 'apr_1',
    approvalId: 'apr_1',
    runId: 'run_1',
    sessionId: 'sess_1',
    toolName: 'exec_shell',
    title: 'exec_shell 需要你的确认',
    detail: 'Confirm command execution',
    risk: 'high',
    ...overrides,
  };
}

function findReactElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) findReactElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) out.push(el);
    findReactElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

async function activateServerHubMode(mockFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const storage = new Map<string, string>();
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', protocol: 'http:', port: '4390', pathname: '/' },
  };
  globalThis.fetch = mockFetch as typeof fetch;
  await fetchProductBootstrap();
}

describe('keyed native approval store helpers', () => {
  it('keys concurrent native approvals by composite (sessionId, runId, id), keeps parallel same-session and cross-session colliding IDs isolated, and preserves submitting/failed UI state on identical poll', () => {
    const a = makePending({ id: 'apr_a', approvalId: 'apr_a', runId: 'run_a', sessionId: 'sess_a' });
    const a2 = makePending({ id: 'apr_a2', approvalId: 'apr_a2', runId: 'run_a', sessionId: 'sess_a', toolName: 'git_push' });
    const b = makePending({ id: 'apr_b', approvalId: 'apr_b', runId: 'run_b', sessionId: 'sess_b', toolName: 'file_write' });
    const fallbackRun = makePending({ id: 'apr_c', approvalId: 'apr_c', runId: 'run_c', sessionId: '' });

    const keyA = nativeApprovalKey(a);
    const keyA2 = nativeApprovalKey(a2);
    const keyB = nativeApprovalKey(b);
    expect(nativeApprovalKey(fallbackRun)).toBe(JSON.stringify(['', 'run_c', 'apr_c']));
    expect(keyA).not.toBe(keyA2);

    let map: NativeApprovalMap = {};
    map = upsertNativeApproval(map, a);
    map = upsertNativeApproval(map, a2);
    map = upsertNativeApproval(map, b);
    expect(listNativeApprovals(map).map((item) => item.id)).toEqual(['apr_a', 'apr_a2', 'apr_b']);

    // Polling returns identical approval payload without UI flags; submitting/failed state must survive
    map = markNativeApprovalSubmitting(map, keyA, 'allow');
    expect(upsertNativeApproval(map, { ...a })).toBe(map);
    map = markNativeApprovalFailed(map, keyA);
    expect(map[keyA]?.failed).toBe(true);
    expect(map[keyA]?.submitting).toBeUndefined();
    expect(map[keyA2]?.failed).toBeUndefined();
    expect(upsertNativeApproval(map, { ...a })).toBe(map);

    // Selectors prefer active session first, then first visible approval
    const list = listNativeApprovals(map);
    expect(selectPrimaryNativeApproval(list, 'sess_b')?.id).toBe('apr_b');
    expect(selectPrimaryNativeApproval(list, 'sess_other')?.id).toBe('apr_a');
    expect(selectSessionNativeApproval(list, 'sess_b')?.id).toBe('apr_b');
    expect(selectSessionNativeApproval(list, 'sess_other')).toBeNull();
    expect(findNativeApprovalById(list, keyB, a)?.id).toBe('apr_b');

    // Targeted removals keep the other session intact
    map = removeNativeApprovalByResolvedEvent(map, { approvalId: 'apr_b', toolCallId: 'tc_x', sessionId: 'sess_b', runId: 'run_b' });
    expect(listNativeApprovals(map).map((item) => item.id)).toEqual(['apr_a', 'apr_a2']);
    map = removeNativeApprovalBySession(map, 'sess_a');
    expect(listNativeApprovals(map)).toEqual([]);

    // Colliding fallback toolCallId across two sessions stays completely isolated
    const sharedA = makePending({ id: 'tc_shared', approvalId: undefined, runId: 'run_a', sessionId: 'sess_a' });
    const sharedB = makePending({ id: 'tc_shared', approvalId: undefined, runId: 'run_b', sessionId: 'sess_b' });
    const sharedKeyA = nativeApprovalKey(sharedA);
    const sharedKeyB = nativeApprovalKey(sharedB);
    let colliding = upsertNativeApproval(upsertNativeApproval({}, sharedA), sharedB);
    colliding = markNativeApprovalSubmitting(colliding, sharedKeyA, 'allow');
    expect(colliding[sharedKeyA]?.submitting).toBe('allow');
    expect(colliding[sharedKeyB]?.submitting).toBeUndefined();
    colliding = removeNativeApprovalByResolvedEvent(colliding, { toolCallId: 'tc_shared', sessionId: 'sess_a', runId: 'run_a' });
    expect(listNativeApprovals(colliding).map((item) => item.sessionId)).toEqual(['sess_b']);
    expect(findNativeApprovalById(listNativeApprovals(colliding), sharedKeyB)?.sessionId).toBe('sess_b');
  });
});

describe('concurrent native reattach hydration and targeted approval resolution', () => {
  it('hydrates and clears another native session pending approval while a different session is streaming without stealing the SSE stream', async () => {
    let secondSessionPending: Record<string, unknown> | null = {
      approvalId: 'apr_b',
      toolCallId: 'tc_b',
      toolName: 'file_write',
      code: 'HIGH_RISK',
      reason: 'Write config file',
      risk: 'high',
    };
    let eventsAttached = false;

    await activateServerHubMode(async (input) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/runs/active')) {
        return new Response(JSON.stringify({
          ok: true,
          runs: secondSessionPending
            ? [{ runId: 'run_b', sessionId: 'sess_b', startedAt: '2026-12-24T00:00:00Z', finished: false, lastSeq: 1, pendingApproval: secondSessionPending }]
            : [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/v1/runs/run_b/events')) {
        eventsAttached = true;
        return new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    });

    const apprA = makePending({ id: 'apr_a', approvalId: 'apr_a', runId: 'run_a', sessionId: 'sess_a' });
    let approvalMap: NativeApprovalMap = upsertNativeApproval({}, apprA);
    const streamingRunRef: { current: ActiveStreamingRun | null } = {
      current: { runId: 'run_a', sessionId: 'sess_a', startedAtMs: Date.now(), thinkingText: '', assistantText: '', activeTools: [], todos: [] },
    };

    const runAction = () => {
      let api: ReturnType<typeof useProductRunActions> | null = null;
      function Harness() {
        const list = listNativeApprovals(approvalMap);
        api = useProductRunActions({
          connectionMode: 'server-hub',
          settings: {},
          hostCapabilities: { platform: 'browser', workspaceRoot: '' },
          models: [],
          selectedWorkspacePath: '',
          selectedAgentId: 'osmat',
          strengthProfile: 'auto',
          selectedModelId: 'anthropic/claude-opus-4-6',
          harnessMode: 'auto',
          executionPlane: 'cloud-hub',
          effortLevel: '',
          quotesByScopeRef: { current: {} },
          imagesByScopeRef: { current: {} },
          clearQuotes: () => {},
          clearImageAttachments: () => {},
          pendingApproval: selectPrimaryNativeApproval(list, 'sess_b'),
          pendingApprovals: list,
          setPendingApprovals: (updater) => {
            approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
          },
          setActivePageState: () => {},
          setSessions: () => {},
          setStreamingRun: () => {},
          setLastRunAborted: () => {},
          setQueuedBySession: () => {},
          setCheckpoints: () => {},
          setCompiledPrompt: () => {},
          setActiveSessionId: () => {},
          enqueuePrompt: () => {},
          removeQueuedPrompt: () => {},
          pushToast: () => {},
          refreshAgentHub: async () => {},
          refreshBootstrap: async () => {},
          activeSessionIdRef: { current: 'sess_b' },
          sessionsRef: { current: [] },
          streamingRunRef,
          queuedBySessionRef: { current: {} },
          runAbortRef: { current: null },
          manualAbortedRef: { current: false },
          startingRunRef: { current: false },
          runEpochRef: { current: 1 },
          activeRunSettledRef: { current: null },
          deletedSessionIdsRef: { current: new Set<string>() },
          sendPromptRef: { current: async () => true },
        } as unknown as ProductRunActionsDeps);
        return null;
      }
      renderToStaticMarkup(createElement(Harness));
      return api!;
    };

    const reattached = await runAction().reattachActiveSessionRun('sess_b');
    expect(reattached).toBe(false);
    expect(eventsAttached).toBe(false);
    expect(streamingRunRef.current?.runId).toBe('run_a');
    expect(listNativeApprovals(approvalMap).map((item) => item.id)).toEqual(['apr_a', 'apr_b']);

    // When sess_b's run finishes, reattach clears only sess_b while preserving sess_a
    secondSessionPending = null;
    await runAction().reattachActiveSessionRun('sess_b');
    expect(listNativeApprovals(approvalMap).map((item) => item.id)).toEqual(['apr_a']);

    // sess_a is now a background session with nothing streaming: a refresh still drops its resolved approval
    streamingRunRef.current = null;
    await runAction().reattachActiveSessionRun('sess_a');
    expect(listNativeApprovals(approvalMap)).toEqual([]);
  });

  it.each(['a newer response', 'a local decision'])('ignores a late active-run response superseded by %s', async (supersededBy) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    const queries: Array<(res: Response) => void> = [];
    await activateServerHubMode(async (input) => {
      const url = String(input);
      if (url.includes('/v1/runs/active')) return new Promise<Response>((resolve) => { queries.push(resolve); });
      if (url.includes('/v1/product/bootstrap')) return json({ ok: true, sessions: [], models: [], settings: {} });
      if (url.includes('/v1/approvals')) return json({ ok: true });
      return new Response('{}', { status: 404 });
    });

    const old = makePending({ id: 'apr_old', approvalId: 'apr_old', runId: 'run_bg', sessionId: 'sess_bg' });
    const listed = (pendingApproval?: object) => json({
      ok: true,
      runs: [{ runId: 'run_bg', sessionId: 'sess_bg', startedAt: '2026-01-01T00:00:00.000Z', finished: false, lastEventId: 1, pendingApproval }],
    });
    const stale = () => listed({ approvalId: 'apr_old', toolCallId: 'call_old', toolName: 'exec_shell', reason: old.detail, risk: 'high' });
    let approvalMap: NativeApprovalMap = upsertNativeApproval({}, old);
    let api!: ReturnType<typeof useProductRunActions>;
    function Harness() {
      const list = listNativeApprovals(approvalMap);
      api = useProductRunActions({
        connectionMode: 'server-hub',
        settings: {},
        pendingApproval: list[0] ?? null,
        pendingApprovals: list,
        setPendingApprovals: (updater) => {
          approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
        },
        activeSessionIdRef: { current: 'sess_open' },
        sessionsRef: { current: [] },
        streamingRunRef: { current: null },
        startingRunRef: { current: false },
        runEpochRef: { current: 1 },
        deletedSessionIdsRef: { current: new Set<string>() },
      } as unknown as ProductRunActionsDeps);
      return null;
    }
    renderToStaticMarkup(createElement(Harness));

    const oldKey = nativeApprovalKey(old);
    const first = api.reattachActiveSessionRun('sess_bg');
    if (supersededBy === 'a newer response') {
      const second = api.reattachActiveSessionRun('sess_bg');
      queries[1]!(listed());
      await second;
    } else {
      await api.resolvePendingApproval(true, false, oldKey);
    }
    expect(approvalMap[oldKey]).toBeUndefined();

    queries[0]!(stale());
    await first;
    expect(approvalMap[oldKey]).toBeUndefined();

    const next = api.reattachActiveSessionRun('sess_bg');
    queries.at(-1)!(stale());
    await next;
    expect(approvalMap[oldKey]?.id).toBe('apr_old');
  });

  it('resolves targeted approval by targetApprovalId while preserving other pending approvals and surfacing failures', async () => {
    const resolvedCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let statusForTarget = 500;

    await activateServerHubMode(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/approvals/')) {
        resolvedCalls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: statusForTarget === 200 }), {
          status: statusForTarget,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    });

    const apprA = makePending({ id: 'apr_a', approvalId: 'apr_a', runId: 'run_a', sessionId: 'sess_a' });
    const apprB = makePending({ id: 'apr_b', approvalId: 'apr_b', runId: 'run_b', sessionId: 'sess_b' });
    let approvalMap: NativeApprovalMap = upsertNativeApproval(upsertNativeApproval({}, apprA), apprB);

    const captureActions = () => {
      let api: ReturnType<typeof useProductRunActions> | null = null;
      function Harness() {
        const list = listNativeApprovals(approvalMap);
        api = useProductRunActions({
          connectionMode: 'server-hub',
          settings: {},
          hostCapabilities: { platform: 'browser', workspaceRoot: '' },
          models: [],
          selectedWorkspacePath: '',
          selectedAgentId: 'osmat',
          strengthProfile: 'auto',
          selectedModelId: 'anthropic/claude-opus-4-6',
          harnessMode: 'auto',
          executionPlane: 'cloud-hub',
          effortLevel: '',
          quotesByScopeRef: { current: {} },
          imagesByScopeRef: { current: {} },
          clearQuotes: () => {},
          clearImageAttachments: () => {},
          pendingApproval: selectPrimaryNativeApproval(list, 'sess_a'),
          pendingApprovals: list,
          setPendingApprovals: (updater) => {
            approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
          },
          setActivePageState: () => {},
          setSessions: () => {},
          setStreamingRun: () => {},
          setLastRunAborted: () => {},
          setQueuedBySession: () => {},
          setCheckpoints: () => {},
          setCompiledPrompt: () => {},
          setActiveSessionId: () => {},
          enqueuePrompt: () => {},
          removeQueuedPrompt: () => {},
          pushToast: () => {},
          refreshAgentHub: async () => {},
          refreshBootstrap: async () => {},
          activeSessionIdRef: { current: 'sess_a' },
          sessionsRef: { current: [] },
          streamingRunRef: { current: null },
          queuedBySessionRef: { current: {} },
          runAbortRef: { current: null },
          manualAbortedRef: { current: false },
          startingRunRef: { current: false },
          runEpochRef: { current: 1 },
          activeRunSettledRef: { current: null },
          deletedSessionIdsRef: { current: new Set<string>() },
          sendPromptRef: { current: async () => true },
        } as unknown as ProductRunActionsDeps);
        return null;
      }
      renderToStaticMarkup(createElement(Harness));
      return api!;
    };

    const keyA = nativeApprovalKey(apprA);
    const keyB = nativeApprovalKey(apprB);

    // Failure on apr_b marks only apr_b as failed, keeps apr_a untouched, and never auto-approves
    await captureActions().resolvePendingApproval(true, false, keyB);
    expect(approvalMap[keyB]?.failed).toBe(true);
    expect(approvalMap[keyA]?.failed).toBeUndefined();
    expect(resolvedCalls[0]?.url).toContain('/v1/approvals/apr_b');

    // Retry succeeds and removes only apr_b
    statusForTarget = 200;
    await captureActions().resolvePendingApproval(true, false, keyB);
    expect(approvalMap[keyB]).toBeUndefined();
    expect(approvalMap[keyA]?.id).toBe('apr_a');
    expect(removeNativeApprovalById(approvalMap, keyA)).toEqual({});
  });

  it('fences in-flight resolvePendingApproval across gateway switch, clears approval refs, and scopes idle abortRun to active session', async () => {
    const resolvers: Array<(res: Response) => void> = [];
    await activateServerHubMode(async (input) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/approvals/')) {
        return new Promise<Response>((resolve) => { resolvers.push(resolve); });
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    });

    const apprShared = makePending({ id: 'tc_shared', approvalId: undefined, runId: 'run_1', sessionId: 'sess_1' });
    const sharedKey = nativeApprovalKey(apprShared);
    const bgApproval = makePending({ id: 'apr_bg', approvalId: 'apr_bg', runId: 'run_bg', sessionId: 'sess_bg' });
    const bgKey = nativeApprovalKey(bgApproval);

    let approvalMap: NativeApprovalMap = upsertNativeApproval({}, apprShared);
    const runEpochRef = { current: 1 };
    const approvalSnapshotRef = { current: { issued: 3, settled: new Map([[sharedKey, 3]]) } };
    const submittingApprovalIdsRef = { current: new Set<string>() };
    const activeSessionIdRef = { current: 'sess_1' };

    const captureActions = () => {
      let api!: ReturnType<typeof useProductRunActions>;
      function Harness() {
        const list = listNativeApprovals(approvalMap);
        api = useProductRunActions({
          connectionMode: 'server-hub',
          settings: {},
          pendingApproval: selectPrimaryNativeApproval(list, activeSessionIdRef.current),
          pendingApprovals: list,
          setPendingApprovals: (updater) => {
            approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
          },
          approvalSnapshotRef,
          submittingApprovalIdsRef,
          activeSessionIdRef,
          sessionsRef: { current: [] },
          streamingRunRef: { current: null },
          queuedBySessionRef: { current: {} },
          runAbortRef: { current: null },
          manualAbortedRef: { current: false },
          startingRunRef: { current: false },
          runEpochRef,
          activeRunSettledRef: { current: null },
          deletedSessionIdsRef: { current: new Set<string>() },
          setLastRunAborted: () => {},
          pushToast: () => {},
        } as unknown as ProductRunActionsDeps);
        return null;
      }
      renderToStaticMarkup(createElement(Harness));
      return api;
    };

    // Start Gateway A resolve (in flight)
    const gwAPromise = captureActions().resolvePendingApproval(true, false, sharedKey);
    expect(submittingApprovalIdsRef.current.has(sharedKey)).toBe(true);

    // Switch to Gateway B: clears submittingApprovalIdsRef & approvalSnapshotRef.settled and increments runEpochRef
    resetStateForGatewaySwitch({
      runEpochRef,
      runAbortRef: { current: null },
      manualAbortedRef: { current: false },
      setLastRunAborted: () => {},
      streamingRunRef: { current: null },
      setStreamingRun: () => {},
      liveEntriesRef: { current: [] },
      activeRunSettledRef: { current: null },
      queuedBySessionRef: { current: {} },
      setQueuedBySession: () => {},
      clearAllApprovals: () => { approvalMap = {}; },
      submittingApprovalIdsRef,
      approvalSnapshotRef,
      selectSessionAbortRef: { current: null },
      selectSessionSeqRef: { current: 0 },
      promptCompileSeqRef: { current: 0 },
      setActiveSessionId: () => {},
      sessionsRef: { current: [] },
      setSessions: () => {},
      setSessionsUnavailable: () => {},
      settingsRef: { current: {} },
      setSettings: () => {},
      setWorkspaces: () => {},
      setSelectedWorkspacePathState: () => {},
      workspaceExplicitlyClearedRef: { current: false },
      setHistory: () => {},
      setCheckpoints: () => {},
      setMemory: () => {},
      setSkills: () => {},
      setModels: () => {},
      composerRef: { current: { agentId: 'osmat', modelId: '', effort: '', models: [] } },
      imagesByScopeRef: { current: {} },
      setImagesByScope: () => {},
      quotesByScopeRef: { current: {} },
      setQuotesByScope: () => {},
      bootstrappedOnceRef: { current: true },
      setSelectedAgentIdState: () => {},
      setSelectedModelIdState: () => {},
      setEffortLevelState: () => {},
      setHarnessModeState: () => {},
      setStrengthProfileState: () => {},
      setExecutionPlaneState: () => {},
      setOsmatHome: () => {},
      setCompiledPrompt: () => {},
      setServerVersion: () => {},
      setHostCapabilities: () => {},
      setMagpieConnected: () => {},
      setAgents: () => {},
      setAndroidStatus: () => {},
      hydratedSessionLruRef: { current: [] },
      deletedSessionIdsRef: { current: new Set<string>() },
      setGatewayBaseUrl: () => {},
    } as unknown as GatewaySwitchResetDeps, 'http://gateway-b.local:4390');

    expect(runEpochRef.current).toBe(2);
    expect(submittingApprovalIdsRef.current.size).toBe(0);
    expect(approvalSnapshotRef.current.settled.size).toBe(0);
    expect(approvalSnapshotRef.current.issued).toBe(4);

    // Gateway B completes bootstrap and receives an approval with the same composite key; user clicks it immediately
    await fetchProductBootstrap();
    approvalMap = upsertNativeApproval({}, apprShared);
    const gwBPromise = captureActions().resolvePendingApproval(true, false, sharedKey);
    expect(resolvers).toHaveLength(2);
    expect(submittingApprovalIdsRef.current.has(sharedKey)).toBe(true);

    // Late Gateway A response arrives first: must NOT clear Gateway B's card, settled map, or submitting lock
    resolvers[0]!(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await gwAPromise;
    expect(approvalMap[sharedKey]?.submitting).toBe('allow');
    expect(submittingApprovalIdsRef.current.has(sharedKey)).toBe(true);
    expect(approvalSnapshotRef.current.settled.size).toBe(0);

    // Gateway B response completes cleanly
    resolvers[1]!(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await gwBPromise;
    expect(approvalMap[sharedKey]).toBeUndefined();
    expect(submittingApprovalIdsRef.current.has(sharedKey)).toBe(false);

    // Idle abortRun clears only activeSessionIdRef.current and preserves background approvals
    approvalMap = upsertNativeApproval(upsertNativeApproval({}, apprShared), bgApproval);
    activeSessionIdRef.current = 'sess_1';
    await captureActions().abortRun();
    expect(approvalMap[sharedKey]).toBeUndefined();
    expect(approvalMap[bgKey]?.id).toBe('apr_bg');

    // Idle abortRun on Welcome screen (empty activeSessionId) leaves background approvals intact
    activeSessionIdRef.current = '';
    await captureActions().abortRun();
    expect(approvalMap[bgKey]?.id).toBe('apr_bg');

    // Stream approval_resolved event scopes removal to its own (sessionId, runId)
    const streamCollisionA = makePending({ id: 'tc_dup', approvalId: undefined, runId: 'run_a', sessionId: 'sess_a' });
    const streamCollisionB = makePending({ id: 'tc_dup', approvalId: undefined, runId: 'run_b', sessionId: 'sess_b' });
    approvalMap = upsertNativeApproval(upsertNativeApproval({}, streamCollisionA), streamCollisionB);
    const processor = createRunStreamEventProcessor(
      {
        activeSessionIdRef: { current: 'sess_a' },
        liveEntriesRef: { current: [] },
        sessionsRef: { current: [] },
        streamingRunRef: { current: null },
        runEpochRef: { current: 2 },
        manualAbortedRef: { current: false },
        deletedSessionIdsRef: { current: new Set() },
        setSessions: () => {},
        setStreamingRun: () => {},
        setLastRunAborted: () => {},
        setCheckpoints: () => {},
        setCompiledPrompt: () => {},
        setPendingApprovals: (updater) => {
          approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
        },
        pushToast: () => {},
      },
      {
        sid: 'sess_a',
        initialRunId: 'run_a',
        myEpoch: 2,
        initialModel: 'm',
        initialMode: 'pi-sovereign',
        initialEntries: [],
        promptScopeKey: 'scope',
      },
    );
    processor.handleEvent({ type: 'approval_resolved', toolCallId: 'tc_dup', approved: true } as Parameters<typeof processor.handleEvent>[0]);
    expect(listNativeApprovals(approvalMap).map((item) => item.sessionId)).toEqual(['sess_b']);
  });
});

describe('OsmatRemoteSidebar, OsmatRemoteHeader, and conversationList multi-approval parity', () => {
  it('renders multiple sidebar approvals with aria-busy, submitting labels, role="alert" error banner, and targeted resolvePendingApproval calls', () => {
    const resolvePendingApproval = vi.fn(async () => {});
    const apprA = makePending({
      id: 'apr_a',
      approvalId: 'apr_a',
      sessionId: 'sess_a',
      toolName: 'exec_shell',
      title: 'exec_shell 需要你的确认',
      submitting: 'allow',
    });
    const apprB = makePending({
      id: 'apr_b',
      approvalId: 'apr_b',
      sessionId: 'sess_b',
      toolName: 'file_write',
      title: 'file_write 需要你的确认',
      failed: true,
    });

    const fakeStore = {
      activeSession: { sessionId: 'sess_a', title: 'Session A', entries: [] },
      activeSessionId: 'sess_a',
      activePage: 'chat',
      drawerOpen: true,
      sidebarCollapsed: false,
      sidebarWidth: 280,
      rightSidebarOpen: false,
      connectionMode: 'server-hub',
      magpieConnected: true,
      checkpoints: [],
      hostCapabilities: { platform: 'browser', workspaceRoot: '' },
      pendingApproval: apprA,
      pendingApprovals: [apprA, apprB],
      selectSession: vi.fn(),
      setDrawerOpen: vi.fn(),
      openWelcome: vi.fn(),
      setCommandPaletteOpen: vi.fn(),
      setRightSidebarOpen: vi.fn(),
      setSettingsOpen: vi.fn(),
      toggleSidebarCollapsed: vi.fn(),
      resolvePendingApproval,
      refreshBootstrap: vi.fn(async () => {}),
      streamingRun: null,
      sessions: [],
    } as unknown as OsmatProductStore;

    const fakeAgentHub = {
      activeSession: null,
      activeTarget: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      onlineRunners: [],
      runners: [],
      streamState: 'idle',
      clearRemoteTarget: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
    } as unknown as AgentHubGlobalStore;

    const SidebarInner = (OsmatRemoteSidebar as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const HeaderInner = (OsmatRemoteHeader as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    let sidebarTree: ReactNode = null;
    let headerTree: ReactNode = null;

    function Capture() {
      sidebarTree = SidebarInner({
        store: fakeStore,
        agentHub: fakeAgentHub,
        primaryStage: 'local',
        isMobile: false,
      });
      headerTree = HeaderInner({
        store: { ...fakeStore, drawerOpen: false },
        agentHub: fakeAgentHub,
        primaryStage: 'local',
        onSwitchStage: vi.fn(),
        onOpenRemoteSession: vi.fn(),
        isMobile: true,
        inTauriHost: false,
        themeMode: 'light',
        onToggleQuickTheme: vi.fn(),
      });
      return null;
    }

    renderToStaticMarkup(createElement(I18nProvider, { locale: 'zh', setLocale: () => {}, children: createElement(Capture) }));

    // Both approval cards rendered with count badge "2"
    const items = findReactElements(sidebarTree, (el) => el.props.className === 'remote-attention-item');
    expect(items).toHaveLength(2);
    expect(items[0]?.props['aria-busy']).toBe(true);
    expect(items[1]?.props['aria-busy']).toBe(false);

    // Submitting label & disabled state on first card
    const submittingBtns = findReactElements(items[0], (el) => el.type === 'button' && el.props.children === '允许中…');
    expect(submittingBtns).toHaveLength(1);
    expect(submittingBtns[0]?.props.disabled).toBe(true);

    // role="alert" error banner on second card
    const alerts = findReactElements(items[1], (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.props.children).toBe('未收到确认，检查连接后可重试');

    // Clicking Decline and Approve on second card passes composite nativeApprovalKey(apprB)
    const approveBtn = findReactElements(items[1], (el) => el.type === 'button' && el.props.className === 'remote-attention-approve')[0];
    const declineBtns = findReactElements(items[1], (el) => el.type === 'button' && el.props.className === 'remote-attention-decline');
    const declineBtn = declineBtns.find((btn) => btn.props.children !== '查看审批');
    (approveBtn!.props.onClick as () => void)();
    (declineBtn!.props.onClick as () => void)();
    expect(resolvePendingApproval).toHaveBeenNthCalledWith(1, true, false, nativeApprovalKey(apprB));
    expect(resolvePendingApproval).toHaveBeenNthCalledWith(2, false, false, nativeApprovalKey(apprB));

    // Mobile header badge counts both native approvals
    const badge = findReactElements(headerTree, (el) => el.props.className === 'remote-mobile-menu-badge tabular')[0];
    expect(badge?.props.children).toBe(2);

    // Sidebar conversation list marks both sessions as waiting
    const combined = combineConversations(
      [
        { sessionId: 'sess_a', title: 'A', agentId: 'osmat', modelId: 'm', harnessMode: 'auto', executionPlane: 'cloud-hub', createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z', pinned: false, archived: false, workspaceLabel: '', todos: [], entries: [] },
        { sessionId: 'sess_b', title: 'B', agentId: 'osmat', modelId: 'm', harnessMode: 'auto', executionPlane: 'cloud-hub', createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z', pinned: false, archived: false, workspaceLabel: '', todos: [], entries: [] },
      ],
      [],
      undefined,
      'sess_a',
      new Set(['sess_a', 'sess_b']),
      false,
    );
    expect(combined.every((item) => item.status.badgeKind === 'waiting' && item.pendingCount === 1)).toBe(true);
  });
});
