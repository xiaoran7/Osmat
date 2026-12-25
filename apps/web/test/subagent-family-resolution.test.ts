import { describe, expect, it } from 'vitest';
import type {
  RemoteDiscoveryCandidate,
  RemoteRunnerInfo,
  RemoteSessionInfo,
} from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';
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
});
