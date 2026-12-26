import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';

interface JumpHookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
}

const jumpHarnessBox = vi.hoisted(() => ({ current: null as JumpHookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = jumpHarnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = jumpHarnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = jumpHarnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      return fn;
    },
  };
});

import {
  dedupeAndAppendSearchHits,
  searchProductSessions,
  supportsCrossSessionSearch,
  type SessionSearchHit,
} from '../src/state/sessionSearchClient';
import {
  combineConversations,
  LOCAL_DEVICE,
  partitionConversationsByTab,
  resolveCrossSessionSearchScope,
} from '../src/lib/conversationList';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import {
  mergeLoadedSessionIntoList,
  resolveLeafIdContainingEntry,
} from '../src/state/productSessionTree';
import { useSessionSearchJump } from '../src/state/useSessionSearchJump';
import type { ActiveStreamingRun } from '../src/types/product';

describe('cross-session search client and branch jump resolution', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('gates cross-session search strictly to server-hub and android-standalone modes', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    expect(supportsCrossSessionSearch('server-hub')).toBe(true);
    expect(supportsCrossSessionSearch('android-standalone')).toBe(true);
    expect(supportsCrossSessionSearch('browser-local')).toBe(false);
    expect(supportsCrossSessionSearch('platform-gateway')).toBe(false);

    const localRes = await searchProductSessions({ query: 'SQLite', connectionMode: 'browser-local' });
    const gatewayRes = await searchProductSessions({ query: 'SQLite', connectionMode: 'platform-gateway' });

    expect(localRes.ok).toBe(true);
    expect(localRes.hits).toEqual([]);
    expect(gatewayRes.ok).toBe(true);
    expect(gatewayRes.hits).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('calls GET /v1/sessions/search with q, limit, and offset and parses paginated hits', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      query: 'SQLite FTS5',
      hits: [
        {
          sessionId: 'sess-1',
          title: '排查安卓回环搜索 404',
          updatedAt: '2026-12-23T14:20:00.000Z',
          snippet: '建议在本地索引层改用 SQLite FTS5 虚表承载全文检索',
          entryId: 'entry-2',
        },
      ],
      count: 1,
      offset: 20,
      limit: 20,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const res = await searchProductSessions({
      query: '  SQLite FTS5  ',
      limit: 20,
      offset: 20,
      connectionMode: 'server-hub',
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const calledUrl = String(fetchSpy.mock.calls[0]?.[0] ?? '');
    expect(calledUrl).toContain('/v1/sessions/search?');
    expect(calledUrl).toContain('q=SQLite+FTS5');
    expect(calledUrl).toContain('limit=20');
    expect(calledUrl).toContain('offset=20');
    expect(res.ok).toBe(true);
    expect(res.count).toBe(1);
    expect(res.offset).toBe(20);
    expect(res.limit).toBe(20);
    expect(res.hits[0]).toEqual({
      sessionId: 'sess-1',
      title: '排查安卓回环搜索 404',
      updatedAt: '2026-12-23T14:20:00.000Z',
      snippet: '建议在本地索引层改用 SQLite FTS5 虚表承载全文检索',
      entryId: 'entry-2',
    });
  });

  it('does not permanently blacklist search after a 404 and respects per-caller AbortController', async () => {
    let callCount = 0;
    const fetchSpy = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ ok: false, error: 'not_found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (init?.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return new Response(JSON.stringify({
        ok: true,
        query: 'FTS5',
        hits: [{ sessionId: 'sess-2', title: 'Recovery', updatedAt: '2026-12-23T15:00:00.000Z', snippet: 'FTS5 ok', entryId: 'e-9' }],
        count: 1,
        offset: 0,
        limit: 20,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const first = await searchProductSessions({ query: 'FTS5', connectionMode: 'android-standalone' });
    expect(first.ok).toBe(false);
    expect(first.status).toBe(404);
    expect(first.hits).toEqual([]);

    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const aborted = await searchProductSessions({
      query: 'FTS5',
      connectionMode: 'android-standalone',
      signal: abortedCtrl.signal,
    });
    expect(aborted.ok).toBe(false);
    expect(aborted.aborted).toBe(true);

    // Subsequent call still executes (no 404 blacklist)
    const recovered = await searchProductSessions({ query: 'FTS5', connectionMode: 'android-standalone' });
    expect(recovered.ok).toBe(true);
    expect(recovered.hits).toHaveLength(1);
    expect(recovered.hits[0]?.entryId).toBe('e-9');
  });

  it('deduplicates paginated hits by sessionId + entryId when appending pages', () => {
    const page1: SessionSearchHit[] = [
      { sessionId: 's1', entryId: 'e1', title: 'One', updatedAt: '2026-12-23T10:00:00Z', snippet: 'alpha' },
      { sessionId: 's1', entryId: 'e2', title: 'One', updatedAt: '2026-12-23T10:00:00Z', snippet: 'beta' },
    ];
    const page2: SessionSearchHit[] = [
      { sessionId: 's1', entryId: 'e2', title: 'One', updatedAt: '2026-12-23T10:00:00Z', snippet: 'beta duplicate' },
      { sessionId: 's2', entryId: 'e1', title: 'Two', updatedAt: '2026-12-23T09:00:00Z', snippet: 'gamma' },
      { sessionId: 's3', title: 'Title match', updatedAt: '2026-12-23T08:00:00Z', snippet: 'Title match' },
    ];
    const merged = dedupeAndAppendSearchHits(page1, page2);
    expect(merged.map((h) => `${h.sessionId}:${h.entryId ?? ''}`)).toEqual([
      's1:e1',
      's1:e2',
      's2:e1',
      's3:',
    ]);
  });

  it('resolves deepest leaf for an entry on an inactive branch and detects active-branch entries', () => {
    const mk = (id: string, parentId: string | null, kind: 'user' | 'assistant'): SessionTreeEntry => ({
      id,
      parentId,
      timestamp: '2026-12-23T10:00:00.000Z',
      kind,
      harnessMode: 'pi-sovereign',
      content: `content-${id}`,
    });
    // Tree: u1 -> a1 -> u2_branchA -> a2_branchA
    //          \-> a1_branchB -> u2_branchB -> a2_branchB (active)
    const entries: SessionTreeEntry[] = [
      mk('u1', null, 'user'),
      mk('a1', 'u1', 'assistant'),
      mk('u2_a', 'a1', 'user'),
      mk('a2_a', 'u2_a', 'assistant'),
      mk('a1_b', 'u1', 'assistant'),
      mk('u2_b', 'a1_b', 'user'),
      mk('a2_b', 'u2_b', 'assistant'),
    ];

    // Entry on active branch (a2_b)
    expect(resolveLeafIdContainingEntry(entries, 'a1_b', 'a2_b')).toEqual({
      found: true,
      onActiveBranch: true,
      targetLeafId: null,
    });

    // Entry on inactive branch (a1) resolves to deepest descendant leaf (a2_a)
    expect(resolveLeafIdContainingEntry(entries, 'a1', 'a2_b')).toEqual({
      found: true,
      onActiveBranch: false,
      targetLeafId: 'a2_a',
    });

    // Missing entry
    expect(resolveLeafIdContainingEntry(entries, 'nonexistent', 'a2_b')).toEqual({
      found: false,
      onActiveBranch: false,
      targetLeafId: null,
    });
  });

  it('preserves live streaming messages when search jump reloads session history', () => {
    const mk = (id: string, parentId: string | null, kind: 'user' | 'assistant', content: string): SessionTreeEntry => ({
      id,
      parentId,
      timestamp: '2026-12-23T10:00:00.000Z',
      kind,
      harnessMode: 'pi-sovereign',
      content,
    });
    const baseSession: PersistentChatSession = {
      sessionId: 'sess-stream',
      title: 'Streaming session',
      createdAt: '2026-12-23T10:00:00.000Z',
      updatedAt: '2026-12-23T10:01:00.000Z',
      pinned: false,
      archived: false,
      workspaceLabel: '',
      modelId: 'gpt-5',
      agentId: 'osmat',
      strengthProfile: 'auto',
      harnessMode: 'pi-sovereign',
      executionPlane: 'host',
      activeLeafId: 'a1',
      entries: [mk('u1', null, 'user', 'find SQLite'), mk('a1', 'u1', 'assistant', 'SQLite hit')],
      todos: [],
    };
    const liveEntries: SessionTreeEntry[] = [
      mk('u2', 'a1', 'user', 'follow-up question'),
      mk('a2-live', 'u2', 'assistant', 'streaming partial response...'),
    ];
    const currentInStore: PersistentChatSession = {
      ...baseSession,
      activeLeafId: 'a2-live',
      entries: [...baseSession.entries, ...liveEntries],
    };

    const { sessions, resolved } = mergeLoadedSessionIntoList(
      [currentInStore],
      baseSession,
      currentInStore,
      liveEntries,
    );

    expect(resolved.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 'a2-live']);
    expect(resolved.activeLeafId).toBe('a2-live');
    expect(sessions[0]?.entries.map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 'a2-live']);
  });

  it('scopes cross-session search across device, agent, and tab filters via resolveCrossSessionSearchScope', () => {
    const mkLocal = (id: string, extra?: Partial<PersistentChatSession>): PersistentChatSession => ({
      sessionId: id,
      title: `Local ${id}`,
      createdAt: '2026-12-23T10:00:00.000Z',
      updatedAt: '2026-12-23T10:00:00.000Z',
      pinned: false,
      archived: false,
      workspaceLabel: 'repo',
      modelId: 'gpt-5',
      agentId: 'osmat',
      strengthProfile: 'auto',
      harnessMode: 'pi-sovereign',
      executionPlane: 'host',
      activeLeafId: null,
      entries: [],
      todos: [],
      ...extra,
    });
    const localRunner: RemoteRunnerInfo = {
      id: 'runner-local',
      deviceName: 'This Mac',
      online: true,
      localDirect: true,
      hostGeneration: 'gen-local',
      workspaces: ['/repo'],
      workspaceLabels: { '/repo': 'repo' },
      remoteFsSupported: true,
      candidates: [],
    };
    const remoteItems: AgentHubSidebarItem[] = [
      {
        key: 'runner-remote/hub-1',
        runnerId: 'runner-remote',
        runnerLabel: 'Remote Linux',
        hubSessionId: 'hub-1',
        providerSessionId: 'prov-1',
        title: 'Remote Codex',
        agent: 'codex',
        normalizedAgent: 'codex',
        workspacePath: '/repo',
        workspaceLeaf: 'repo',
        model: 'gpt-5',
        lastActivityAtMs: 20_000,
        canOpen: true,
        pendingCount: 0,
        status: { dotClass: 'idle', label: 'Idle' },
      },
      {
        key: 'runner-remote/hub-arch',
        runnerId: 'runner-remote',
        runnerLabel: 'Remote Linux',
        hubSessionId: 'hub-arch',
        providerSessionId: 'prov-arch',
        title: 'Remote Archived',
        agent: 'codex',
        normalizedAgent: 'codex',
        workspacePath: '/repo',
        workspaceLeaf: 'repo',
        model: 'gpt-5',
        lastActivityAtMs: 15_000,
        canOpen: true,
        pendingCount: 0,
        status: { dotClass: 'idle', label: 'Idle' },
      },
    ];
    const conversations = combineConversations(
      [
        mkLocal('local-active'),
        mkLocal('local-pinned', { pinned: true }),
        mkLocal('local-archived', { archived: true }),
      ],
      remoteItems,
      localRunner,
      undefined,
      undefined,
      false,
    );
    const tabs = partitionConversationsByTab(conversations, (item) => item.hubSessionId === 'hub-arch');

    // Device filter: all, LOCAL_DEVICE, localRunner.id are local-eligible; remote runner disables search
    for (const dev of ['all', LOCAL_DEVICE, 'runner-local']) {
      const scope = resolveCrossSessionSearchScope({
        device: dev,
        localRunnerId: localRunner.id,
        selectedAgentId: 'all',
        tabPool: tabs.active,
      });
      expect(scope.enabled).toBe(true);
      expect([...(scope.allowedSessionIds ?? [])].sort()).toEqual(['local-active', 'local-pinned']);
    }

    expect(resolveCrossSessionSearchScope({
      device: 'runner-remote',
      localRunnerId: localRunner.id,
      selectedAgentId: 'all',
      tabPool: tabs.active,
    })).toEqual({ enabled: false, allowedSessionIds: null });

    // Agent filter: osmat enables local sessions; non-Osmat (codex) disables search
    const osmatScope = resolveCrossSessionSearchScope({
      device: 'all',
      localRunnerId: localRunner.id,
      selectedAgentId: 'osmat',
      tabPool: tabs.active,
    });
    expect(osmatScope.enabled).toBe(true);
    expect([...(osmatScope.allowedSessionIds ?? [])].sort()).toEqual(['local-active', 'local-pinned']);

    expect(resolveCrossSessionSearchScope({
      device: 'all',
      localRunnerId: localRunner.id,
      selectedAgentId: 'codex',
      tabPool: tabs.active,
    })).toEqual({ enabled: false, allowedSessionIds: null });

    // Tab pools: pinned and archived only include matching local session IDs
    const pinnedScope = resolveCrossSessionSearchScope({
      device: 'all',
      localRunnerId: localRunner.id,
      selectedAgentId: 'all',
      tabPool: tabs.pinned,
    });
    expect(pinnedScope.enabled).toBe(true);
    expect([...(pinnedScope.allowedSessionIds ?? [])]).toEqual(['local-pinned']);

    const archivedScope = resolveCrossSessionSearchScope({
      device: 'all',
      localRunnerId: localRunner.id,
      selectedAgentId: 'all',
      tabPool: tabs.archived,
    });
    expect(archivedScope.enabled).toBe(true);
    expect([...(archivedScope.allowedSessionIds ?? [])]).toEqual(['local-archived']);

    // Tab pool with only remote archived sessions disables local cross-session search
    const remoteOnlyArchived = tabs.archived.filter((item) => item.kind !== 'local');
    expect(resolveCrossSessionSearchScope({
      device: 'all',
      localRunnerId: localRunner.id,
      selectedAgentId: 'all',
      tabPool: remoteOnlyArchived,
    })).toEqual({ enabled: false, allowedSessionIds: null });
  });
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeBranchedSession(sessionId: string): PersistentChatSession {
  const mk = (id: string, parentId: string | null, kind: 'user' | 'assistant'): SessionTreeEntry => ({
    id,
    parentId,
    timestamp: '2026-12-23T10:00:00.000Z',
    kind,
    harnessMode: 'pi-sovereign',
    content: `content-${id}`,
  });
  // Tree: u1 -> a1_a -> a2_a (inactive branch A)
  //          \-> a1_b -> a2_b (inactive branch B)
  //          \-> a1_c -> a2_c (active branch C)
  return {
    sessionId,
    title: `Session ${sessionId}`,
    createdAt: '2026-12-23T10:00:00.000Z',
    updatedAt: '2026-12-23T10:01:00.000Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'repo',
    modelId: 'gpt-5',
    agentId: 'osmat',
    strengthProfile: 'auto',
    harnessMode: 'pi-sovereign',
    executionPlane: 'host',
    activeLeafId: 'a2_c',
    entries: [
      mk('u1', null, 'user'),
      mk('a1_a', 'u1', 'assistant'),
      mk('a2_a', 'a1_a', 'assistant'),
      mk('a1_b', 'u1', 'assistant'),
      mk('a2_b', 'a1_b', 'assistant'),
      mk('a1_c', 'u1', 'assistant'),
      mk('a2_c', 'a1_c', 'assistant'),
    ],
    todos: [],
  };
}

function mountSearchJumpHook(deps: Parameters<typeof useSessionSearchJump>[0]) {
  const harness: JumpHookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0 };
  jumpHarnessBox.current = harness;
  const render = () => {
    harness.stateIdx = 0;
    harness.refIdx = 0;
    return useSessionSearchJump(deps);
  };
  return { render };
}

describe('useSessionSearchJump monotonic sequence guard', () => {
  afterEach(() => {
    jumpHarnessBox.current = null;
  });

  it('discards an aborted first jump when a second same-session jump supersedes it', async () => {
    const cachedSession = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: 'sess-1' };
    const sessionsRef = { current: [cachedSession] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const load1 = createDeferred<PersistentChatSession | null>();
    const load2 = createDeferred<PersistentChatSession | null>();
    const loadHistory = vi.fn<(_sid: string) => Promise<PersistentChatSession | null>>()
      .mockReturnValueOnce(load1.promise)
      .mockReturnValueOnce(load2.promise);
    const switchSessionBranchLeaf = vi.fn<(_sid: string, _leafId: string) => Promise<void>>()
      .mockResolvedValue(undefined);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    const firstJump = render().jumpToSessionEntry('sess-1', 'a1_a', 'branch-a');
    const secondJump = render().jumpToSessionEntry('sess-1', 'a1_b', 'branch-b');

    // First loadHistory is aborted by the second jump and resolves to null
    load1.resolve(null);
    await firstJump;

    // Stale first jump must NOT fall back to cached sessionsRef, switch branch, or set target
    expect(switchSessionBranchLeaf).not.toHaveBeenCalled();
    expect(render().searchJumpTarget).toBeNull();

    // Second jump resolves normally
    load2.resolve(cachedSession);
    await secondJump;

    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(1);
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('sess-1', 'a2_b');
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-1',
      entryId: 'a1_b',
      query: 'branch-b',
    });
  });

  it('waits for an in-flight branch switch and re-confirms the newer target branch when activeLeafId changes', async () => {
    let currentSession = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: 'sess-1' };
    const sessionsRef = { current: [currentSession] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const switch1 = createDeferred<void>();
    const switch2Started = createDeferred<void>();
    const switch2 = createDeferred<void>();
    const switchSessionBranchLeaf = vi.fn<(_sid: string, _leafId: string) => Promise<void>>()
      .mockImplementationOnce(async (_sid, leafId) => {
        await switch1.promise;
        currentSession = { ...currentSession, activeLeafId: leafId };
        sessionsRef.current = [currentSession];
      })
      .mockImplementationOnce(async (_sid, leafId) => {
        switch2Started.resolve(undefined);
        await switch2.promise;
        currentSession = { ...currentSession, activeLeafId: leafId };
        sessionsRef.current = [currentSession];
      });
    const loadHistory = vi.fn(async () => currentSession);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    // Initial active branch is C (a2_c). First jump targets branch A (a1_a -> a2_a) and stays in flight.
    const firstJump = render().jumpToSessionEntry('sess-1', 'a1_a', 'first');
    await Promise.resolve();
    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(1);
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('sess-1', 'a2_a');

    // Second jump targets branch C (a1_c) while first branch switch is still in flight.
    // loadHistory still sees activeLeafId=a2_c, so without coordination it would skip switching.
    const secondJump = render().jumpToSessionEntry('sess-1', 'a1_c', 'second');
    await Promise.resolve();
    await Promise.resolve();
    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(1);
    expect(render().searchJumpTarget).toBeNull();

    // First branch switch finishes and mutates activeLeafId to a2_a.
    switch1.resolve(undefined);
    await firstJump;
    expect(sessionsRef.current[0]!.activeLeafId).toBe('a2_a');

    // Second jump detects the branch moved to a2_a and switches back to a2_c.
    await switch2Started.promise;
    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(2);
    expect(switchSessionBranchLeaf).toHaveBeenNthCalledWith(2, 'sess-1', 'a2_c');

    switch2.resolve(undefined);
    await secondJump;

    expect(sessionsRef.current[0]!.activeLeafId).toBe('a2_c');
    expect(resolveLeafIdContainingEntry(
      sessionsRef.current[0]!.entries,
      'a1_c',
      sessionsRef.current[0]!.activeLeafId,
    ).onActiveBranch).toBe(true);
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-1',
      entryId: 'a1_c',
      query: 'second',
    });
  });

  it('still restores target branch C when React-batched sessionsRef has not flushed the in-flight switch to A yet', async () => {
    let currentSession = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: 'sess-1' };
    const sessionsRef = { current: [currentSession] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const switch1 = createDeferred<void>();
    const switch2Started = createDeferred<void>();
    const switch2 = createDeferred<void>();
    const pendingCommits: Array<() => void> = [];
    const switchSessionBranchLeaf = vi.fn<(_sid: string, _leafId: string) => Promise<void>>()
      .mockImplementationOnce(async (_sid, leafId) => {
        await switch1.promise;
        // Simulate React state batching: switch1 resolves before sessionsRef reflects a2_a.
        pendingCommits.push(() => {
          currentSession = { ...currentSession, activeLeafId: leafId };
          sessionsRef.current = [currentSession];
        });
      })
      .mockImplementationOnce(async (_sid, leafId) => {
        switch2Started.resolve(undefined);
        await switch2.promise;
        pendingCommits.push(() => {
          currentSession = { ...currentSession, activeLeafId: leafId };
          sessionsRef.current = [currentSession];
        });
      });
    const loadHistory = vi.fn(async () => currentSession);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    const firstJump = render().jumpToSessionEntry('sess-1', 'a1_a', 'first');
    await Promise.resolve();
    const secondJump = render().jumpToSessionEntry('sess-1', 'a1_c', 'batched');
    await Promise.resolve();

    switch1.resolve(undefined);
    await firstJump;
    await switch2Started.promise;

    // Even with stale sessionsRef (still a2_c), secondJump re-confirms a2_c after waited switch to a2_a.
    expect(switchSessionBranchLeaf).toHaveBeenNthCalledWith(2, 'sess-1', 'a2_c');
    switch2.resolve(undefined);
    await secondJump;

    // Flush batched React commits in order: a2_a then a2_c.
    for (const commit of pendingCommits) commit();
    expect(sessionsRef.current[0]!.activeLeafId).toBe('a2_c');
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-1',
      entryId: 'a1_c',
      query: 'batched',
    });
  });

  it('invalidates in-flight jumps when clearSearchJumpTarget runs during loadHistory or branch switch', async () => {
    const session = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: 'sess-1' };
    const sessionsRef = { current: [session] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const load1 = createDeferred<PersistentChatSession | null>();
    const switch2 = createDeferred<void>();
    const loadHistory = vi.fn<(_sid: string) => Promise<PersistentChatSession | null>>()
      .mockReturnValueOnce(load1.promise)
      .mockResolvedValueOnce(session);
    const switchSessionBranchLeaf = vi.fn<(_sid: string, _leafId: string) => Promise<void>>()
      .mockReturnValueOnce(switch2.promise);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    // Case 1: leave session (clearSearchJumpTarget) and return to same session before loadHistory resolves
    const jump1 = render().jumpToSessionEntry('sess-1', 'a1_a', 'stale');
    render().clearSearchJumpTarget();
    activeSessionIdRef.current = 'sess-2';
    activeSessionIdRef.current = 'sess-1';
    load1.resolve(session);
    await jump1;

    expect(switchSessionBranchLeaf).not.toHaveBeenCalled();
    expect(render().searchJumpTarget).toBeNull();

    // Case 2: clearSearchJumpTarget called while switchSessionBranchLeaf is pending
    const jump2 = render().jumpToSessionEntry('sess-1', 'a1_b', 'mid-branch');
    await Promise.resolve();
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('sess-1', 'a2_b');
    render().clearSearchJumpTarget();
    switch2.resolve(undefined);
    await jump2;

    expect(render().searchJumpTarget).toBeNull();
  });

  it('still falls back to cached sessionsRef when a single current jump loadHistory returns null', async () => {
    const cachedSession = makeBranchedSession('sess-1');
    const activeSessionIdRef = { current: '' };
    const sessionsRef = { current: [cachedSession] };
    const streamingRunRef = { current: null as ActiveStreamingRun | null };

    const loadHistory = vi.fn(async () => null);
    const switchSessionBranchLeaf = vi.fn(async () => undefined);
    const applySessionSelection = vi.fn((sid: string) => {
      activeSessionIdRef.current = sid;
    });

    const { render } = mountSearchJumpHook({
      applySessionSelection,
      loadHistory,
      switchSessionBranchLeaf,
      sessionsRef,
      activeSessionIdRef,
      streamingRunRef,
    });

    await render().jumpToSessionEntry('sess-1', 'a1_a', 'offline-hit');

    expect(switchSessionBranchLeaf).toHaveBeenCalledTimes(1);
    expect(switchSessionBranchLeaf).toHaveBeenCalledWith('sess-1', 'a2_a');
    expect(render().searchJumpTarget).toEqual({
      sessionId: 'sess-1',
      entryId: 'a1_a',
      query: 'offline-hit',
    });
  });
});
