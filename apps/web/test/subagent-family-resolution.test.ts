import { describe, expect, it } from 'vitest';
import type {
  RemoteDiscoveryCandidate,
  RemoteRunnerInfo,
  RemoteSessionInfo,
} from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { resolveRemoteSubagentFamily } from '../src/lib/agenthubSubagentTree';

function makeRunner(id: string, candidates: RemoteDiscoveryCandidate[] = []): RemoteRunnerInfo {
  return {
    id,
    deviceName: `Device ${id}`,
    online: true,
    hostGeneration: `gen-${id}`,
    workspaces: ['ws-repo-0123456789abcdef'],
    workspaceLabels: { 'ws-repo-0123456789abcdef': 'D:/repo' },
    remoteFsSupported: true,
    candidates,
  };
}

function makeSession(
  overrides: Partial<RemoteSessionInfo> & Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>,
): RemoteSessionInfo {
  return {
    title: `Session ${overrides.hubSessionId}`,
    agent: 'antigravity',
    workspacePath: 'ws-repo-0123456789abcdef',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: `gen-${overrides.runnerId}`,
    online: true,
    lastActivityAtMs: 1_000,
    ...overrides,
  };
}

describe('resolveRemoteSubagentFamily multi-level expansion, running states, cycles, and fallback', () => {
  it('expands depth >= 2 grandchildren from both root and grandchild perspectives and aligns with sidebar', () => {
    const rootCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_root-1',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Root Orchestrator',
      provider: 'antigravity',
      executionState: 'idle',
      lastActivityAtMs: 1_000,
      subagents: [
        { id: 'child-1', providerSessionId: 'antigravity_child-1', title: 'Child Worker', executionState: 'idle' },
      ],
    };
    const childCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_child-1',
      parentProviderSessionId: 'antigravity_root-1',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Child Worker',
      provider: 'antigravity',
      executionState: 'idle',
      lastActivityAtMs: 1_100,
      subagents: [
        {
          id: 'grand-decl',
          providerSessionId: 'antigravity_grand-decl',
          title: 'Declared Grandchild',
          depth: 2,
          executionState: 'generating',
          lastActivityAtMs: 1_500,
        },
      ],
    };

    const rootSession = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-root',
      providerSessionId: 'antigravity_root-1',
      title: 'Root Orchestrator',
      subagents: rootCand.subagents,
    });
    const childSession = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-child',
      providerSessionId: 'antigravity_child-1',
      parentProviderSessionId: 'antigravity_root-1',
      title: 'Child Worker',
      subagents: childCand.subagents,
    });
    const grandSession = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-grand-ref',
      providerSessionId: 'antigravity_grand-ref',
      parentProviderSessionId: 'antigravity_child-1',
      title: 'Explicit-Ref Grandchild',
      executionState: 'running',
      lastActivityAtMs: 1_600,
    });

    const runners = [makeRunner('pc-1', [rootCand, childCand])];
    const sessions = [rootSession, childSession, grandSession];

    const fromRoot = resolveRemoteSubagentFamily(runners, sessions, rootSession);
    expect(fromRoot).not.toBeNull();
    expect(fromRoot!.isViewingSubagent).toBe(false);
    expect(fromRoot!.parentProviderSessionId).toBe('antigravity_root-1');
    expect(fromRoot!.subagents.map((m) => m.providerSessionId).sort()).toEqual([
      'antigravity_child-1',
      'antigravity_grand-decl',
      'antigravity_grand-ref',
    ]);
    expect(fromRoot!.subagents.find((m) => m.providerSessionId === 'antigravity_child-1')!.depth).toBe(1);
    expect(fromRoot!.subagents.find((m) => m.providerSessionId === 'antigravity_grand-decl')!.depth).toBe(2);
    expect(fromRoot!.subagents.find((m) => m.providerSessionId === 'antigravity_grand-ref')!.depth).toBe(2);
    expect(fromRoot!.runningCount).toBe(2);

    const fromGrandchild = resolveRemoteSubagentFamily(runners, sessions, grandSession);
    expect(fromGrandchild).not.toBeNull();
    expect(fromGrandchild!.isViewingSubagent).toBe(true);
    expect(fromGrandchild!.activeSubagentId).toBe('antigravity_grand-ref');
    expect(fromGrandchild!.parentProviderSessionId).toBe('antigravity_root-1');
    expect(fromGrandchild!.parentHubSessionId).toBe('hub-root');
    expect(fromGrandchild!.subagents).toHaveLength(3);
    expect(fromGrandchild!.runningCount).toBe(2);

    // Verify member count and running state parity with sidebar tree
    const sidebar = buildAgentHubSidebarModel({
      runners,
      sessions,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    expect(sidebar.items).toHaveLength(1);
    expect(sidebar.items[0]!.childItems).toHaveLength(3);
    const sidebarRunning = sidebar.items[0]!.childItems!.filter((c) => c.status.dotClass === 'running').length;
    expect(sidebarRunning).toBe(fromRoot!.runningCount);
    const bound = makeSession({ runnerId: 'pc-1', hubSessionId: 'hub-grand-decl', providerSessionId: 'antigravity_grand-decl' });
    const promoted = buildAgentHubSidebarModel({
      runners, sessions: [...sessions, bound], selectedRunnerId: 'all', selectedAgentId: 'all',
      searchQuery: '', pendingCountForSession: () => 0, isEn: true,
    });
    for (const model of [sidebar, promoted]) {
      expect(model.items[0]!.childItems!.find(c => c.providerSessionId === bound.providerSessionId)?.depth).toBe(2);
    }
  });

  it('recognizes inprogress and generating execution states as running for bound explicit-parent sessions', () => {
    const parentSession = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-parent',
      providerSessionId: 'codex_parent-1',
      agent: 'codex',
      title: 'Codex Parent',
    });
    const inprogressChild = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-sub-1',
      providerSessionId: 'codex_sub-1',
      parentProviderSessionId: 'codex_parent-1',
      agent: 'codex',
      title: 'InProgress Worker',
      executionState: 'inprogress',
    });
    const generatingChild = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-sub-2',
      providerSessionId: 'codex_sub-2',
      parentProviderSessionId: 'codex_parent-1',
      agent: 'codex',
      title: 'Generating Worker',
      executionState: 'generating',
    });

    const family = resolveRemoteSubagentFamily(
      [makeRunner('pc-1')],
      [parentSession, inprogressChild, generatingChild],
      parentSession,
    );
    expect(family).not.toBeNull();
    expect(family!.subagents).toHaveLength(2);
    expect(family!.subagents.every((m) => m.isRunning)).toBe(true);
    expect(family!.runningCount).toBe(2);
  });

  it('falls back to parentCand.subagents when parentBound.subagents is an empty array', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_parent-fb',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Parent Candidate',
      provider: 'antigravity',
      subagents: [
        { id: 'sib-1', providerSessionId: 'antigravity_sib-1', title: 'Sibling 1', executionState: 'running' },
        { id: 'sib-2', providerSessionId: 'antigravity_sib-2', title: 'Sibling 2', executionState: 'idle' },
      ],
    };
    const parentBound = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-parent-fb',
      providerSessionId: 'antigravity_parent-fb',
      title: 'Parent Bound',
      subagents: [],
    });
    const childBound = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-child-fb',
      providerSessionId: 'antigravity_sib-2',
      parentProviderSessionId: 'antigravity_parent-fb',
      title: 'Sibling 2',
      executionState: 'idle',
    });

    // Trigger explicitParentId resolution path where parentCand does not list childBound directly
    const parentCandWithOtherSub: RemoteDiscoveryCandidate = {
      ...parentCand,
      subagents: [
        { id: 'sib-1', providerSessionId: 'antigravity_sib-1', title: 'Sibling 1', executionState: 'running' },
      ],
    };

    const family = resolveRemoteSubagentFamily(
      [makeRunner('pc-1', [parentCandWithOtherSub])],
      [parentBound, childBound],
      childBound,
    );
    expect(family).not.toBeNull();
    expect(family!.isViewingSubagent).toBe(true);
    expect(family!.parentProviderSessionId).toBe('antigravity_parent-fb');
    expect(family!.subagents.map((m) => m.providerSessionId).sort()).toEqual([
      'antigravity_sib-1',
      'antigravity_sib-2',
    ]);
    expect(family!.runningCount).toBe(1);
  });

  it('guards against parent-child cycles and clamps deep chains at depth 8', () => {
    const cycA = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-a',
      providerSessionId: 'antigravity_cyc-a',
      parentProviderSessionId: 'antigravity_cyc-b',
      title: 'Cycle A',
      executionState: 'running',
    });
    const cycB = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-b',
      providerSessionId: 'antigravity_cyc-b',
      parentProviderSessionId: 'antigravity_cyc-a',
      title: 'Cycle B',
      executionState: 'idle',
    });

    const cycFamily = resolveRemoteSubagentFamily([makeRunner('pc-1')], [cycA, cycB], cycA);
    expect(cycFamily).not.toBeNull();
    // Cycle falls back cleanly without infinite loop or self-inclusion
    expect(cycFamily!.isViewingSubagent).toBe(false);
    expect(cycFamily!.subagents.map((m) => m.providerSessionId)).toEqual(['antigravity_cyc-b']);

    // 10-level chain: root (0) -> lvl-1 .. lvl-10
    const chain: RemoteSessionInfo[] = [];
    for (let i = 0; i <= 10; i += 1) {
      chain.push(
        makeSession({
          runnerId: 'pc-1',
          hubSessionId: `hub-lvl-${i}`,
          providerSessionId: `antigravity_lvl-${i}`,
          parentProviderSessionId: i === 0 ? undefined : `antigravity_lvl-${i - 1}`,
          title: `Level ${i}`,
          executionState: i === 8 ? 'generating' : 'idle',
        }),
      );
    }

    const deepFromRoot = resolveRemoteSubagentFamily([makeRunner('pc-1')], chain, chain[0]!);
    expect(deepFromRoot).not.toBeNull();
    expect(deepFromRoot!.subagents).toHaveLength(8);
    expect(Math.max(...deepFromRoot!.subagents.map((m) => m.depth))).toBe(8);
    expect(deepFromRoot!.runningCount).toBe(1);
  });

  it('fences isRunning and isWaiting to false across all three loops when the runner is offline', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_parent-off',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Offline Parent',
      provider: 'antigravity',
      executionState: 'idle',
      subagents: [
        {
          id: 'decl-run',
          providerSessionId: 'antigravity_decl-run',
          title: 'Declared Running',
          executionState: 'running',
        },
        {
          id: 'decl-wait',
          providerSessionId: 'antigravity_decl-wait',
          title: 'Declared Waiting',
          executionState: 'awaiting_permission',
        },
      ],
    };
    const candOnlyChild: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_cand-live',
      parentProviderSessionId: 'antigravity_parent-off',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Candidate Desktop Active',
      provider: 'antigravity',
      executionState: 'waiting_input',
      desktopActive: true,
    };
    const parentSession = makeSession({
      runnerId: 'pc-off',
      hubSessionId: 'hub-parent-off',
      providerSessionId: 'antigravity_parent-off',
      online: false,
      subagents: parentCand.subagents,
    });
    const boundChild = makeSession({
      runnerId: 'pc-off',
      hubSessionId: 'hub-bound-off',
      providerSessionId: 'antigravity_bound-live',
      parentProviderSessionId: 'antigravity_parent-off',
      executionState: 'running',
      desktopActive: true,
      online: false,
    });
    const offlineRunner: RemoteRunnerInfo = {
      ...makeRunner('pc-off', [parentCand, candOnlyChild]),
      online: false,
    };

    const family = resolveRemoteSubagentFamily(
      [offlineRunner],
      [parentSession, boundChild],
      parentSession,
    );
    expect(family).not.toBeNull();
    expect(family!.subagents).toHaveLength(4);
    expect(family!.runningCount).toBe(0);
    expect(family!.subagents.every((m) => !m.isRunning && !m.isWaiting)).toBe(true);
  });

  it('falls back to currentSession.online when runner is missing and fences gatewayHistory offline bound members', () => {
    const offlineParent = makeSession({
      runnerId: 'pc-missing',
      hubSessionId: 'hub-p-missing',
      providerSessionId: 'antigravity_p-missing',
      online: false,
      subagents: [
        { id: 's1', providerSessionId: 'antigravity_s1', title: 'Declared S1', executionState: 'running' },
      ],
    });
    const boundChild = makeSession({
      runnerId: 'pc-missing',
      hubSessionId: 'hub-c-missing',
      providerSessionId: 'antigravity_c-missing',
      parentProviderSessionId: 'antigravity_p-missing',
      executionState: 'awaiting_input',
      desktopActive: true,
      online: true,
    });

    const missingOffline = resolveRemoteSubagentFamily([], [offlineParent, boundChild], offlineParent);
    expect(missingOffline).not.toBeNull();
    expect(missingOffline!.runningCount).toBe(0);
    expect(missingOffline!.subagents.every((m) => !m.isRunning && !m.isWaiting)).toBe(true);

    // Runner missing, parent online, but one bound child is offline
    const onlineParent = { ...offlineParent, online: true };
    const offlineBoundChild = { ...boundChild, online: false, executionState: 'running' };
    const missingOnline = resolveRemoteSubagentFamily([], [onlineParent, offlineBoundChild], onlineParent);
    expect(missingOnline).not.toBeNull();
    expect(missingOnline!.subagents.find((m) => m.providerSessionId === 'antigravity_s1')?.isRunning).toBe(true);
    expect(missingOnline!.subagents.find((m) => m.providerSessionId === 'antigravity_c-missing')?.isRunning).toBe(false);
    expect(missingOnline!.runningCount).toBe(1);

    // Online runner, but a bound member is gatewayHistory && !online
    const gwParent = makeSession({
      runnerId: 'pc-gw',
      hubSessionId: 'hub-gw-p',
      providerSessionId: 'antigravity_gw-p',
      online: true,
      subagents: [
        { id: 'gw-hist', providerSessionId: 'antigravity_gw-hist', title: 'History Sub', executionState: 'running' },
      ],
    });
    const gwHistBound = makeSession({
      runnerId: 'pc-gw',
      hubSessionId: 'hub-gw-hist',
      providerSessionId: 'antigravity_gw-hist',
      parentProviderSessionId: 'antigravity_gw-p',
      executionState: 'running',
      desktopActive: true,
      gatewayHistory: true,
      online: false,
    });
    const gwLiveBound = makeSession({
      runnerId: 'pc-gw',
      hubSessionId: 'hub-gw-live',
      providerSessionId: 'antigravity_gw-live',
      parentProviderSessionId: 'antigravity_gw-p',
      executionState: 'running',
      online: true,
    });

    const gwFamily = resolveRemoteSubagentFamily(
      [makeRunner('pc-gw')],
      [gwParent, gwHistBound, gwLiveBound],
      gwParent,
    );
    expect(gwFamily).not.toBeNull();
    expect(gwFamily!.subagents.find((m) => m.providerSessionId === 'antigravity_gw-hist')?.isRunning).toBe(false);
    expect(gwFamily!.subagents.find((m) => m.providerSessionId === 'antigravity_gw-live')?.isRunning).toBe(true);
    expect(gwFamily!.runningCount).toBe(1);
  });

  it('unions bound.subagents and cand.subagents with canonical deduplication preserving bound metadata', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_parent-union',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Union Parent',
      provider: 'antigravity',
      subagents: [
        { id: 'sub-a', providerSessionId: 'ag_sub-a', title: 'Candidate Title A', executionState: 'idle' },
        { id: 'sub-b', providerSessionId: 'antigravity_sub-b', title: 'Candidate Only B', executionState: 'running' },
      ],
    };
    const parentBound = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-parent-union',
      providerSessionId: 'antigravity_parent-union',
      subagents: [
        { id: 'sub-a', providerSessionId: 'antigravity_sub-a', title: 'Bound Title A', executionState: 'idle' },
      ],
    });

    const family = resolveRemoteSubagentFamily(
      [makeRunner('pc-1', [parentCand])],
      [parentBound],
      parentBound,
    );
    expect(family).not.toBeNull();
    expect(family!.subagents.map((m) => m.providerSessionId).sort()).toEqual([
      'antigravity_sub-a',
      'antigravity_sub-b',
    ]);
    expect(family!.subagents.find((m) => m.providerSessionId === 'antigravity_sub-a')?.title).toBe('Bound Title A');
    expect(family!.subagents.find((m) => m.providerSessionId === 'antigravity_sub-b')?.title).toBe('Candidate Only B');
    expect(family!.runningCount).toBe(1);
  });

  it('honors cand.executionState fallback, desktopActive across all three loops, and cand.lastActivityAtMs', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_parent-da',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'DesktopActive Parent',
      provider: 'antigravity',
      subagents: [
        {
          id: 'decl-cand-state',
          providerSessionId: 'antigravity_decl-cand-state',
          title: 'Declared Unknown Bound',
          executionState: 'idle',
          lastActivityAtMs: 1_000,
        },
        {
          id: 'decl-da',
          providerSessionId: 'antigravity_decl-da',
          title: 'Declared DesktopActive',
          executionState: 'idle',
          lastActivityAtMs: 1_000,
        },
      ],
    };
    const candForDeclState: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_decl-cand-state',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Declared Unknown Bound',
      provider: 'antigravity',
      executionState: 'generating',
      lastActivityAtMs: 5_500,
    };
    const candForDeclDa: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_decl-da',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Declared DesktopActive',
      provider: 'antigravity',
      executionState: 'idle',
      desktopActive: true,
      lastActivityAtMs: 4_200,
    };
    const candForSessFallback: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_sess-cand-fb',
      parentProviderSessionId: 'antigravity_parent-da',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Session Cand Fallback',
      provider: 'antigravity',
      executionState: 'running',
      lastActivityAtMs: 6_000,
    };
    const candOnlyDa: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_cand-only-da',
      parentProviderSessionId: 'antigravity_parent-da',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Candidate-Only DesktopActive',
      provider: 'antigravity',
      executionState: 'idle',
      desktopActive: true,
      lastActivityAtMs: 3_000,
    };

    const parentBound = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-parent-da',
      providerSessionId: 'antigravity_parent-da',
      subagents: parentCand.subagents,
    });
    const boundUnknownState = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-decl-cand-state',
      providerSessionId: 'antigravity_decl-cand-state',
      executionState: 'unknown',
      lastActivityAtMs: 2_000,
    });
    const boundSessDa = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-sess-da',
      providerSessionId: 'antigravity_sess-da',
      parentProviderSessionId: 'antigravity_parent-da',
      executionState: 'idle',
      desktopActive: true,
    });
    const boundSessUnknown = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-sess-cand-fb',
      providerSessionId: 'antigravity_sess-cand-fb',
      parentProviderSessionId: 'antigravity_parent-da',
      executionState: 'unknown',
      lastActivityAtMs: 1_500,
    });

    const family = resolveRemoteSubagentFamily(
      [makeRunner('pc-1', [parentCand, candForDeclState, candForDeclDa, candForSessFallback, candOnlyDa])],
      [parentBound, boundUnknownState, boundSessDa, boundSessUnknown],
      parentBound,
    );
    expect(family).not.toBeNull();
    expect(family!.subagents).toHaveLength(5);

    const declState = family!.subagents.find((m) => m.providerSessionId === 'antigravity_decl-cand-state');
    expect(declState?.executionState).toBe('generating');
    expect(declState?.isRunning).toBe(true);
    expect(declState?.lastActivityAtMs).toBe(5_500);

    const declDa = family!.subagents.find((m) => m.providerSessionId === 'antigravity_decl-da');
    expect(declDa?.isRunning).toBe(true);
    expect(declDa?.lastActivityAtMs).toBe(4_200);

    const sessDa = family!.subagents.find((m) => m.providerSessionId === 'antigravity_sess-da');
    expect(sessDa?.isRunning).toBe(true);

    const sessFb = family!.subagents.find((m) => m.providerSessionId === 'antigravity_sess-cand-fb');
    expect(sessFb?.executionState).toBe('running');
    expect(sessFb?.isRunning).toBe(true);
    expect(sessFb?.lastActivityAtMs).toBe(6_000);

    const candDa = family!.subagents.find((m) => m.providerSessionId === 'antigravity_cand-only-da');
    expect(candDa?.isRunning).toBe(true);

    expect(family!.runningCount).toBe(5);
  });

  it('propagates offline gatewayHistory fence to synthesized and unbound subagents on an online gen-2 runner', () => {
    const gen2Runner: RemoteRunnerInfo = {
      ...makeRunner('pc-gen'),
      online: true,
      hostGeneration: 'gen-2',
    };
    const rawHistoryParent = makeSession({
      runnerId: 'pc-gen',
      hubSessionId: 'hub-hist-parent',
      providerSessionId: 'antigravity_hist-parent',
      title: 'Offline Gen-1 Parent',
      hostGeneration: 'gen-1',
      gatewayHistory: true,
      online: false,
      executionState: 'idle',
      subagents: [
        {
          id: 'stale-run',
          providerSessionId: 'antigravity_stale-run',
          title: 'Stale Running Subagent',
          executionState: 'running',
        },
        {
          id: 'stale-wait',
          providerSessionId: 'antigravity_stale-wait',
          title: 'Stale Awaiting Input Subagent',
          executionState: 'awaiting_input',
        },
      ],
    });

    const enriched = enrichSessionsWithRunners([rawHistoryParent], [gen2Runner]);
    expect(enriched[0]?.online).toBe(false);

    const sidebar = buildAgentHubSidebarModel({
      runners: [gen2Runner],
      sessions: enriched,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    expect(sidebar.activeCount).toBe(0);
    expect(sidebar.items).toHaveLength(1);
    expect(sidebar.items[0]!.status.dotClass).toBe('idle');
    expect(sidebar.items[0]!.childItems).toHaveLength(2);
    expect(sidebar.items[0]!.childItems!.every((c) => c.status.dotClass === 'idle')).toBe(true);

    const family = resolveRemoteSubagentFamily([gen2Runner], enriched, enriched[0]!);
    expect(family).not.toBeNull();
    expect(family!.subagents).toHaveLength(2);
    expect(family!.runningCount).toBe(0);
    expect(family!.subagents.every((m) => !m.isRunning && !m.isWaiting)).toBe(true);
  });

  it('propagates offline gatewayHistory fence across depth-2+ grandchildren and candidate-only children while preserving live bound children and approvals', () => {
    const candOnlyChild: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_cand-child',
      parentProviderSessionId: 'antigravity_hist-root',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Candidate-Only Child',
      provider: 'antigravity',
      executionState: 'running',
      desktopActive: true,
      subagents: [
        {
          id: 'grand-stale',
          providerSessionId: 'antigravity_grand-stale',
          title: 'Stale Grandchild',
          executionState: 'generating',
        },
      ],
    };
    const gen2Runner: RemoteRunnerInfo = {
      ...makeRunner('pc-gen2', [candOnlyChild]),
      online: true,
      hostGeneration: 'gen-2',
    };
    const histRoot = makeSession({
      runnerId: 'pc-gen2',
      hubSessionId: 'hub-hist-root',
      providerSessionId: 'antigravity_hist-root',
      title: 'Offline History Root',
      hostGeneration: 'gen-1',
      gatewayHistory: true,
      online: false,
      executionState: 'idle',
      subagents: [
        {
          id: 'hist-mid',
          providerSessionId: 'antigravity_hist-mid',
          title: 'Offline History Child',
          executionState: 'running',
        },
      ],
    });
    const histMid = makeSession({
      runnerId: 'pc-gen2',
      hubSessionId: 'hub-hist-mid',
      providerSessionId: 'antigravity_hist-mid',
      parentProviderSessionId: 'antigravity_hist-root',
      title: 'Offline History Child',
      hostGeneration: 'gen-1',
      gatewayHistory: true,
      online: false,
      executionState: 'idle',
      subagents: [
        {
          id: 'mid-grand',
          providerSessionId: 'antigravity_mid-grand',
          title: 'Grandchild Under History Child',
          executionState: 'running',
        },
      ],
    });

    // Pure offline hierarchy: depth-2+ synthesized grandchildren and candidate-only children stay fenced
    const fencedFamilyFromRoot = resolveRemoteSubagentFamily(
      [gen2Runner],
      [histRoot, histMid],
      histRoot,
    );
    expect(fencedFamilyFromRoot).not.toBeNull();
    expect(fencedFamilyFromRoot!.runningCount).toBe(0);
    expect(fencedFamilyFromRoot!.subagents.map((m) => m.providerSessionId).sort()).toEqual([
      'antigravity_cand-child',
      'antigravity_grand-stale',
      'antigravity_hist-mid',
      'antigravity_mid-grand',
    ]);
    expect(fencedFamilyFromRoot!.subagents.every((m) => !m.isRunning && !m.isWaiting)).toBe(true);

    const fencedFamilyFromMid = resolveRemoteSubagentFamily(
      [gen2Runner],
      [histRoot, histMid],
      histMid,
    );
    expect(fencedFamilyFromMid).not.toBeNull();
    expect(fencedFamilyFromMid!.isViewingSubagent).toBe(true);
    expect(fencedFamilyFromMid!.runningCount).toBe(0);
    expect(fencedFamilyFromMid!.subagents.every((m) => !m.isRunning && !m.isWaiting)).toBe(true);

    const fencedSidebar = buildAgentHubSidebarModel({
      runners: [gen2Runner],
      sessions: [histRoot, histMid],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    expect(fencedSidebar.activeCount).toBe(0);
    expect(fencedSidebar.items[0]!.status.dotClass).toBe('idle');
    const fencedChildren = fencedSidebar.items[0]!.childItems!;
    expect(fencedChildren.map((c) => c.providerSessionId).sort()).toEqual([
      'antigravity_cand-child',
      'antigravity_grand-stale',
      'antigravity_hist-mid',
      'antigravity_mid-grand',
    ]);
    expect(fencedChildren.every((c) => c.status.dotClass === 'idle')).toBe(true);

    // Genuinely online bound child and pending approval badge are preserved under an offline gatewayHistory root
    const liveBoundChild = makeSession({
      runnerId: 'pc-gen2',
      hubSessionId: 'hub-live-child',
      providerSessionId: 'antigravity_live-child',
      parentProviderSessionId: 'antigravity_hist-root',
      title: 'Live Bound Child',
      hostGeneration: 'gen-2',
      online: true,
      executionState: 'running',
    });
    const approvalBoundChild = makeSession({
      runnerId: 'pc-gen2',
      hubSessionId: 'hub-approval-child',
      providerSessionId: 'antigravity_approval-child',
      parentProviderSessionId: 'antigravity_hist-root',
      title: 'Approval Bound Child',
      hostGeneration: 'gen-1',
      gatewayHistory: true,
      online: false,
      executionState: 'idle',
    });

    const mixedFamily = resolveRemoteSubagentFamily(
      [gen2Runner],
      [histRoot, histMid, liveBoundChild, approvalBoundChild],
      histRoot,
    );
    expect(mixedFamily).not.toBeNull();
    expect(mixedFamily!.subagents.find((m) => m.providerSessionId === 'antigravity_live-child')?.isRunning).toBe(true);
    expect(mixedFamily!.subagents.find((m) => m.providerSessionId === 'antigravity_cand-child')?.isRunning).toBe(false);
    expect(mixedFamily!.subagents.find((m) => m.providerSessionId === 'antigravity_grand-stale')?.isRunning).toBe(false);
    expect(mixedFamily!.runningCount).toBe(1);

    const mixedSidebar = buildAgentHubSidebarModel({
      runners: [gen2Runner],
      sessions: [histRoot, histMid, liveBoundChild, approvalBoundChild],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: (_runnerId, hubSessionId) => (hubSessionId === 'hub-approval-child' ? 1 : 0),
      isEn: true,
    });
    expect(mixedSidebar.activeCount).toBe(1);
    expect(mixedSidebar.items[0]!.status.dotClass).toBe('waiting');
    expect(mixedSidebar.items[0]!.status.badgeLabel).toBe('Approval');
    const mixedChildren = mixedSidebar.items[0]!.childItems!;
    expect(mixedChildren.find((c) => c.providerSessionId === 'antigravity_live-child')?.status.dotClass).toBe('running');
    expect(mixedChildren.find((c) => c.providerSessionId === 'antigravity_approval-child')?.status).toEqual({
      dotClass: 'waiting',
      badgeLabel: 'Approval',
      badgeKind: 'waiting',
    });
    expect(mixedChildren.find((c) => c.providerSessionId === 'antigravity_cand-child')?.status.dotClass).toBe('idle');
    expect(mixedChildren.find((c) => c.providerSessionId === 'antigravity_grand-stale')?.status.dotClass).toBe('idle');
    expect(mixedChildren.find((c) => c.providerSessionId === 'antigravity_mid-grand')?.status.dotClass).toBe('idle');
  });
});
