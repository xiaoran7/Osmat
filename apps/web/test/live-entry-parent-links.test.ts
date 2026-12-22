import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { resetAndroidLoopbackTokenCacheForTest } from '../src/state/productAndroidBridge';
import { DEFAULT_PRODUCT_SETTINGS, fetchProductBootstrap } from '../src/state/productApiClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import {
  appendLiveEntryToSession,
  getSessionActiveBranchEntries,
  mergeSessionEntriesPreservingLive,
  mergeStreamingSessionHistory,
  resolveSessionActiveLeafId,
} from '../src/state/productSessionTree';

const origWindow = (globalThis as { window?: unknown }).window;
const origFetch = globalThis.fetch;

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeSseResponse(chunks: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const chunk of chunks) ctrl.enqueue(enc.encode(chunk));
      ctrl.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function makeSession(overrides: Partial<PersistentChatSession> = {}): PersistentChatSession {
  return {
    sessionId: 'sess_reattach_1',
    title: 'Multi-turn Session',
    agentId: 'osmat',
    modelId: 'cloud/group/codex-business-fast',
    harnessMode: 'auto',
    executionPlane: 'phone-direct-api',
    createdAt: '2026-12-21T00:00:00Z',
    updatedAt: '2026-12-21T00:00:03Z',
    pinned: false,
    archived: false,
    workspaceLabel: '',
    todos: [],
    entries: [],
    ...overrides,
  };
}

const PRIOR_TURNS: SessionTreeEntry[] = [
  { id: 'u1', parentId: null, timestamp: '2026-12-21T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 1' },
  { id: 'a1', parentId: 'u1', timestamp: '2026-12-21T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 1' },
  { id: 'u2', parentId: 'a1', timestamp: '2026-12-21T00:00:02Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 2' },
];

describe('Live entry parent link resolution and cold-reload hydration', () => {
  afterEach(() => {
    (globalThis as { window?: unknown }).window = origWindow;
    globalThis.fetch = origFetch;
    resetAndroidLoopbackTokenCacheForTest();
    vi.restoreAllMocks();
  });

  it('keeps all prior turns visible during reattachActiveSessionRun and after a failed canonical reload', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4391', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
      requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
      cancelAnimationFrame: () => {},
      OsmatAndroidBridge: { getLoopbackToken: () => 'tok_reattach_links' },
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/v1/android/status')) return makeJsonResponse({ ok: true, version: '2.10.5', terminal: { ready: true, engine: 'posix', workspaceRoot: '/ws' }, config: {} });
      if (url.endsWith('/v1/sessions')) return makeJsonResponse({ ok: true, sessions: [] });
      if (url.endsWith('/v1/memory')) return makeJsonResponse({ ok: true, memoryMd: '', userMd: '' });
      if (url.endsWith('/v1/models/probe')) return makeJsonResponse({ ok: true, models: [] });
      if (url.includes('/v1/runs/active')) {
        return makeJsonResponse({
          ok: true,
          runs: [{
            runId: 'run-reattach-9',
            sessionId: 'sess_reattach_1',
            startedAt: '2026-12-21T00:00:03Z',
            finished: false,
            lastSeq: 5,
          }],
        });
      }
      if (url.includes('/v1/runs/run-reattach-9/events')) {
        return makeSseResponse([
          'id: 1\nevent: text_delta\ndata: {"runId":"run-reattach-9","sessionId":"sess_reattach_1","turn":1,"delta":"Checking files"}\n\n',
          'id: 2\nevent: tool_start\ndata: {"runId":"run-reattach-9","sessionId":"sess_reattach_1","turn":1,"toolCallId":"tc_1","name":"read_file","input":{"path":"a.ts"}}\n\n',
          'id: 3\nevent: tool_end\ndata: {"runId":"run-reattach-9","sessionId":"sess_reattach_1","turn":1,"toolCallId":"tc_1","name":"read_file","ok":true,"status":"completed","output":"ok"}\n\n',
          'id: 4\nevent: text_delta\ndata: {"runId":"run-reattach-9","sessionId":"sess_reattach_1","turn":2,"delta":"All done"}\n\n',
          'id: 5\nevent: run_done\ndata: {"ok":true,"runId":"run-reattach-9","sessionId":"sess_reattach_1","modelId":"cloud/group/codex-business-fast","turns":2,"text":"All done","todos":[]}\n\n',
        ]);
      }
      // Simulate post-run canonical fetch failing
      if (url.endsWith('/v1/sessions/sess_reattach_1')) return makeJsonResponse({ ok: false }, 500);
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    await fetchProductBootstrap();

    let sessionsState: PersistentChatSession[] = [makeSession({
      activeLeafId: 'u2',
      entries: [...PRIOR_TURNS],
    })];
    const sessionsRef = { current: sessionsState };
    const branchSnapshots: string[][] = [];

    const deps: ProductRunActionsDeps = {
      connectionMode: 'android-standalone',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'android', workspaceRoot: '/ws' },
      models: [], selectedWorkspacePath: '/ws', selectedAgentId: 'osmat', strengthProfile: 'strong-pi',
      selectedModelId: 'cloud/group/codex-business-fast', harnessMode: 'auto', executionPlane: 'phone-direct-api', effortLevel: 'medium',
      quotesByScopeRef: { current: {} }, imagesByScopeRef: { current: {} }, clearQuotes: vi.fn(), clearImageAttachments: vi.fn(),
      pendingApproval: null, setPendingApproval: vi.fn(), setActivePageState: vi.fn(),
      setSessions: (updater) => {
        sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
        sessionsRef.current = sessionsState;
        const cur = sessionsState[0];
        if (cur) branchSnapshots.push(getSessionActiveBranchEntries(cur.entries, cur.activeLeafId).map((e) => e.id));
      },
      setStreamingRun: vi.fn(), setLastRunAborted: vi.fn(), setQueuedBySession: vi.fn(),
      setCheckpoints: vi.fn(), setCompiledPrompt: vi.fn(), setActiveSessionId: vi.fn(),
      enqueuePrompt: vi.fn(), removeQueuedPrompt: vi.fn(), pushToast: vi.fn(),
      refreshAgentHub: vi.fn(async () => {}), refreshBootstrap: vi.fn(async () => {}),
      activeSessionIdRef: { current: 'sess_reattach_1' }, sessionsRef,
      streamingRunRef: { current: null }, queuedBySessionRef: { current: {} }, runAbortRef: { current: null },
      manualAbortedRef: { current: false }, startingRunRef: { current: false }, runEpochRef: { current: 0 },
      activeRunSettledRef: { current: null }, deletedSessionIdsRef: { current: new Set() },
      sendPromptRef: { current: async () => {} },
    };

    let capturedReattach: ((sid: string) => Promise<void>) | null = null;
    function Harness() {
      const actions = useProductRunActions(deps);
      capturedReattach = actions.reattachActiveSessionRun;
      return null;
    }
    renderToStaticMarkup(createElement(Harness));

    await capturedReattach!('sess_reattach_1');

    // Every single snapshot during streaming must retain prior turns u1, a1, u2
    expect(branchSnapshots.length).toBeGreaterThanOrEqual(4);
    for (const snapshot of branchSnapshots) {
      expect(snapshot.slice(0, 3)).toEqual(['u1', 'a1', 'u2']);
    }

    // After failed canonical fetch, full branch stays intact with chained parent links
    const finalSession = sessionsState[0]!;
    const finalBranch = getSessionActiveBranchEntries(finalSession.entries, finalSession.activeLeafId);
    expect(finalBranch.map((e) => e.id)).toEqual([
      'u1', 'a1', 'u2', 'run-reattach-9_assistant_t1', 'tc_1', 'tc_1_res', 'run-reattach-9_assistant',
    ]);
    expect(finalBranch[3]?.parentId).toBe('u2');
    expect(finalBranch[4]?.parentId).toBe('run-reattach-9_assistant_t1');
    expect(finalBranch[5]?.parentId).toBe('tc_1');
    expect(finalBranch[6]?.parentId).toBe('tc_1_res');
  });

  it('re-anchors orphan live entries onto the hydrated active leaf when loadHistory resolves after live events', () => {
    const freshHistory: SessionTreeEntry[] = [
      ...PRIOR_TURNS,
      // Sibling branch leaf that is NOT activeLeafId
      { id: 'u2_alt', parentId: 'a1', timestamp: '2026-12-21T00:00:02.500Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Alt Turn 2' },
    ];
    const liveBeforeHydration: SessionTreeEntry[] = [
      { id: 'tc_1', parentId: null, timestamp: '2026-12-21T00:00:04Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'tc_1', toolName: 'read_file', toolStatus: 'running' },
      { id: 'tc_1_res', parentId: 'tc_1', timestamp: '2026-12-21T00:00:05Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'tc_1', toolName: 'read_file', toolStatus: 'completed', content: 'ok' },
      { id: 'run_a2', parentId: 'tc_1_res', timestamp: '2026-12-21T00:00:06Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Done' },
    ];

    const mergedEntries = mergeSessionEntriesPreservingLive(freshHistory, liveBeforeHydration, 'u2');
    expect(mergedEntries.find((e) => e.id === 'tc_1')?.parentId).toBe('u2');
    expect(mergedEntries.find((e) => e.id === 'tc_1_res')?.parentId).toBe('tc_1');
    expect(mergedEntries.find((e) => e.id === 'run_a2')?.parentId).toBe('tc_1_res');

    const freshSession = makeSession({ activeLeafId: 'u2', entries: freshHistory });
    const streamingSession = makeSession({ activeLeafId: 'run_a2', entries: liveBeforeHydration });
    const mergedSession = mergeStreamingSessionHistory(freshSession, streamingSession);

    expect(mergedSession.activeLeafId).toBe('run_a2');
    const activeBranch = getSessionActiveBranchEntries(mergedSession.entries, mergedSession.activeLeafId);
    expect(activeBranch.map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 'tc_1', 'tc_1_res', 'run_a2']);
  });

  it('does not re-anchor intentional root user branches and does not regress activeLeafId when fresh history is ahead', () => {
    const rootUserBranch: SessionTreeEntry[] = [
      { id: 'u1_root_branch', parentId: null, timestamp: '2026-12-21T00:00:04Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Edited root' },
      { id: 'a1_root_branch', parentId: 'u1_root_branch', timestamp: '2026-12-21T00:00:05Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'New reply' },
    ];
    const mergedRoot = mergeSessionEntriesPreservingLive(PRIOR_TURNS, rootUserBranch, 'u2');
    expect(mergedRoot.find((e) => e.id === 'u1_root_branch')?.parentId).toBeNull();
    expect(getSessionActiveBranchEntries(mergedRoot, 'a1_root_branch').map((e) => e.id)).toEqual([
      'u1_root_branch', 'a1_root_branch',
    ]);

    const aheadFresh = makeSession({
      activeLeafId: 'tc_1_res',
      entries: [
        ...PRIOR_TURNS,
        { id: 'tc_1', parentId: 'u2', timestamp: '2026-12-21T00:00:04Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'tc_1', toolName: 'read_file', toolStatus: 'running' },
        { id: 'tc_1_res', parentId: 'tc_1', timestamp: '2026-12-21T00:00:05Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolCallId: 'tc_1', toolName: 'read_file', toolStatus: 'completed', content: 'ok' },
      ],
    });
    const behindLocal = makeSession({
      activeLeafId: 'tc_1',
      entries: [
        { id: 'tc_1', parentId: null, timestamp: '2026-12-21T00:00:04Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'tc_1', toolName: 'read_file', toolStatus: 'running' },
      ],
    });
    const mergedAhead = mergeStreamingSessionHistory(aheadFresh, behindLocal);
    expect(mergedAhead.activeLeafId).toBe('tc_1_res');
    expect(getSessionActiveBranchEntries(mergedAhead.entries, mergedAhead.activeLeafId).map((e) => e.id)).toEqual([
      'u1', 'a1', 'u2', 'tc_1', 'tc_1_res',
    ]);
  });

  it('resolves missing parentId inside appendLiveEntryToSession even when sessionsRef was stale', () => {
    const hydrated = makeSession({ activeLeafId: 'u2', entries: [...PRIOR_TURNS] });
    expect(resolveSessionActiveLeafId(hydrated.entries, hydrated.activeLeafId)).toBe('u2');
    expect(resolveSessionActiveLeafId(hydrated.entries, 'missing_id')).toBe('u2');
    expect(resolveSessionActiveLeafId([], 'u2')).toBeNull();

    const orphanTool: SessionTreeEntry = {
      id: 'tc_late', parentId: null, timestamp: '2026-12-21T00:00:04Z',
      kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'tc_late', toolName: 'read_file', toolStatus: 'running',
    };
    const next = appendLiveEntryToSession(hydrated, orphanTool);
    expect(next.activeLeafId).toBe('tc_late');
    expect(next.entries.at(-1)?.parentId).toBe('u2');
    expect(getSessionActiveBranchEntries(next.entries, next.activeLeafId).map((e) => e.id)).toEqual([
      'u1', 'a1', 'u2', 'tc_late',
    ]);
  });
});
