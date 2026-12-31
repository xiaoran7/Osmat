import { createElement, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { AgentHubSwarmPanel } from '../src/components/AgentHubSwarmPanel';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { ContextSubagentsPanel } from '../src/components/ContextSubagentsPanel';
import { SidebarSessionRow, type SidebarSessionRowProps } from '../src/components/SidebarSessionRow';
import {
  parseRunnerHelloData,
  type RemoteDiscoveryCandidate,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel, deriveAgentHubSessionStatus, enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { resolveRemoteSubagentFamily } from '../src/lib/agenthubSubagentTree';
import { combineConversations, filterConversations } from '../src/lib/conversationList';
import { stabilizeRunners, stabilizeSessions } from '../src/state/agentHubDiff';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { mergeDiscoveryCandidates } from '../../server/src/local-runner-merge';

function makeRunner(id: string, deviceName: string, candidates: RemoteDiscoveryCandidate[] = [], extra?: Partial<RemoteRunnerInfo>): RemoteRunnerInfo {
  return {
    id,
    deviceName,
    online: true,
    hostGeneration: `gen-${id}`,
    workspaces: ['ws-repo-0123456789abcdef'],
    workspaceLabels: { 'ws-repo-0123456789abcdef': 'D:/repo' },
    remoteFsSupported: true,
    candidates,
    ...extra,
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> & Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>): RemoteSessionInfo {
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

function makeStubStore(overrides?: Partial<OsmatProductStore>): OsmatProductStore {
  return {
    sessions: [],
    sessionsUnavailable: false,
    activeSessionId: '',
    sessionFilter: 'all',
    sessionSearchQuery: '',
    setSessionSearchQuery: () => {},
    setSessionFilter: () => {},
    selectSession: () => {},
    setDrawerOpen: () => {},
    pushToast: () => {},
    archiveSession: async () => true,
    renameSession: async () => {},
    togglePinSession: async () => {},
    exportSessionMarkdown: async () => {},
    deleteSession: async () => {},
    refreshBootstrap: async () => {},
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('Subagent session tree nesting & swarm navigation', () => {
  it('folds 12 Antigravity batch subagents (bound + candidate) under parent in All devices + All Agents', () => {
    const subagents = Array.from({ length: 12 }, (_, idx) => ({
      id: `ag-sub-${idx + 1}`,
      providerSessionId: `antigravity_ag-sub-${idx + 1}`,
      title: `Batch audit worker ${idx + 1}`,
      kind: 'research',
      executionState: idx === 0 ? 'running' : 'idle',
      lastActivityAtMs: 2_000 + idx * 10,
    }));

    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_parent-1',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Refactor auth pipeline',
      provider: 'antigravity',
      lastActivityAtMs: 2_500,
      subagents,
    };
    const leakedCandidateSubs: RemoteDiscoveryCandidate[] = subagents.slice(0, 6).map((sub) => ({
      providerSessionId: sub.providerSessionId,
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Refactor auth pipeline',
      provider: 'antigravity',
      executionState: sub.executionState,
      lastActivityAtMs: sub.lastActivityAtMs,
    }));
    const normalCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'codex-normal-1',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Normal Codex chat',
      provider: 'codex',
      lastActivityAtMs: 1_900,
    };

    const runners = [
      makeRunner('pc-1', 'Workstation 1', [parentCand, ...leakedCandidateSubs, normalCand]),
      makeRunner('pc-2', 'Workstation 2', []),
    ];

    // Half of the subagents were also opened/bound previously
    const boundSubSessions = subagents.slice(4, 10).map((sub, idx) =>
      makeSession({
        runnerId: 'pc-1',
        hubSessionId: `hub-sub-${idx + 5}`,
        providerSessionId: sub.providerSessionId,
        title: 'Refactor auth pipeline',
        agent: 'antigravity',
        executionState: sub.executionState,
        lastActivityAtMs: sub.lastActivityAtMs,
      }),
    );

    const model = buildAgentHubSidebarModel({
      runners,
      sessions: boundSubSessions,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: (rid, hid) => (rid === 'pc-1' && hid === 'hub-sub-5' ? 2 : 0),
      isEn: false,
    });

    // Only 2 top-level rows: Antigravity parent + Normal Codex chat
    expect(model.items).toHaveLength(2);
    expect(model.totalUnfilteredCount).toBe(2);
    expect(model.agentOptions.find((opt) => opt.id === 'all')?.count).toBe(2);
    expect(model.agentOptions.find((opt) => opt.id === 'antigravity')?.count).toBe(1);

    const parentItem = model.items.find((it) => it.providerSessionId === 'antigravity_parent-1')!;
    expect(parentItem).toBeDefined();
    // All 12 subagents deduplicated cleanly under parent (6 bound + 6 candidate, zero duplicates)
    expect(parentItem.childItems).toHaveLength(12);
    // Pending count on bound child bubbles up to parent so approval is never hidden
    expect(parentItem.pendingCount).toBe(2);
    expect(parentItem.status.dotClass).toBe('waiting');
    expect(parentItem.ownActivity?.pendingCount).toBe(0);
  });

  it('nests Codex UUID and Claude claude_sub_<parent>__<id> subagents while keeping local branched sessions separate', () => {
    const codexParentId = '11111111-1111-4111-8111-111111111111';
    const codexChildId = '22222222-2222-4222-8222-222222222222';
    const claudeParentId = 'claude_sess-abc';
    const claudeChildId = 'claude_sub_sess-abc__worker-7';

    const runner = makeRunner('pc-1', 'Workstation 1', [
      {
        providerSessionId: codexParentId,
        workspacePath: 'ws-repo-0123456789abcdef',
        title: 'Codex root task',
        provider: 'codex',
        lastActivityAtMs: 5_000,
        subagents: [{ id: codexChildId, providerSessionId: codexChildId, title: 'Codex sub-task', executionState: 'running' }],
      },
      {
        providerSessionId: claudeParentId,
        workspacePath: 'ws-repo-0123456789abcdef',
        title: 'Claude root task',
        provider: 'claude_code',
        lastActivityAtMs: 4_000,
      },
    ], { localDirect: true });

    const sessions: RemoteSessionInfo[] = [
      makeSession({ runnerId: 'pc-1', hubSessionId: 'hub-cx-sub', providerSessionId: codexChildId, agent: 'codex', title: 'Codex sub-task', executionState: 'running', lastActivityAtMs: 5_100 }),
      makeSession({ runnerId: 'pc-1', hubSessionId: 'hub-cl-sub', providerSessionId: claudeChildId, agent: 'claude_code', title: 'Claude worker 7', lastActivityAtMs: 4_100 }),
    ];

    const remoteModel = buildAgentHubSidebarModel({
      runners: [runner],
      sessions,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });

    expect(remoteModel.items).toHaveLength(2);
    expect(remoteModel.items.find((it) => it.providerSessionId === codexParentId)?.childItems?.map((c) => c.providerSessionId)).toEqual([codexChildId]);
    expect(remoteModel.items.find((it) => it.providerSessionId === claudeParentId)?.childItems?.map((c) => c.providerSessionId)).toEqual([claudeChildId]);

    // Local Osmat sessions (including branched sessions with parentSessionId) remain independent top-level conversations
    const localSessions: PersistentChatSession[] = [
      {
        sessionId: 'local-root',
        title: 'Local Main',
        pinned: false,
        archived: false,
        workspaceLabel: 'repo',
        modelId: 'gpt',
        harnessMode: 'standard',
        executionPlane: 'pc',
        createdAt: '2026-12-23T00:00:00Z',
        updatedAt: '2026-12-23T01:00:00Z',
        entries: [],
        todos: [],
      },
      {
        sessionId: 'local-branch',
        parentSessionId: 'local-root',
        branchedFromEntryId: 'e1',
        title: 'Local Main (分支)',
        pinned: false,
        archived: false,
        workspaceLabel: 'repo',
        modelId: 'gpt',
        harnessMode: 'standard',
        executionPlane: 'pc',
        createdAt: '2026-12-23T00:10:00Z',
        updatedAt: '2026-12-23T01:05:00Z',
        entries: [],
        todos: [],
      },
    ];
    const combined = combineConversations(localSessions, remoteModel.items, runner, undefined, undefined, false);
    expect(combined).toHaveLength(4);
    expect(combined.filter((c) => c.kind === 'local')).toHaveLength(2);
    const mirror = {
      ...remoteModel.items[0]!, agent: 'osmat', providerSessionId: 'osmat_local-root', runnerId: runner.id,
      status: deriveAgentHubSessionStatus({ executionState: 'idle', pendingCount: 2 }), pendingCount: 2,
      ownActivity: { status: deriveAgentHubSessionStatus({ executionState: 'idle' }), pendingCount: 0 },
    };
    const native = combineConversations(localSessions, [mirror], runner, undefined, undefined, false);
    const childQuery = mirror.childItems![0]!.title;
    expect(filterConversations(native, 'all', 'all', childQuery, false).items.map(item => item.key))
      .toEqual(['local:local-root']);
    expect(native.find(item => item.key === 'local:local-root')).toMatchObject({
      status: { dotClass: 'idle' }, pendingCount: 0, mirror: { pendingCount: 2 },
    });
  });

  it('never merges same-title independent sessions and never cross-links across devices', () => {
    const runnerA = makeRunner('pc-a', 'Device A', [
      {
        providerSessionId: 'antigravity_shared-parent',
        workspacePath: 'ws-repo-0123456789abcdef',
        title: 'Duplicate Title',
        provider: 'antigravity',
        lastActivityAtMs: 3_000,
        subagents: [{ id: 'sub-x', providerSessionId: 'antigravity_sub-x', title: 'Child X' }],
      },
      {
        providerSessionId: 'antigravity_independent-2',
        workspacePath: 'ws-repo-0123456789abcdef',
        title: 'Duplicate Title',
        provider: 'antigravity',
        lastActivityAtMs: 2_900,
      },
    ]);
    const runnerB = makeRunner('pc-b', 'Device B', [
      {
        providerSessionId: 'antigravity_sub-x',
        workspacePath: 'ws-repo-0123456789abcdef',
        title: 'Unrelated session on Device B',
        provider: 'antigravity',
        lastActivityAtMs: 2_800,
      },
    ]);

    const model = buildAgentHubSidebarModel({
      runners: [runnerA, runnerB],
      sessions: [],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });

    // All 3 remain top-level: 2 same-title independent on Device A + 1 same-ID on Device B
    expect(model.items).toHaveLength(3);
    expect(model.items.filter((it) => it.runnerId === 'pc-a')).toHaveLength(2);
    expect(model.items.filter((it) => it.runnerId === 'pc-b')).toHaveLength(1);
  });

  it('keeps orphan/late-arriving-parent subagents visible until parent arrives, then nests without duplicating', () => {
    const orphanChild = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-orphan',
      providerSessionId: 'antigravity_late-sub',
      parentProviderSessionId: 'antigravity_late-parent',
      title: 'Late subagent',
      lastActivityAtMs: 3_000,
    });

    // Step 1: parent has not arrived yet -> child MUST remain visible at top level
    const beforeParent = buildAgentHubSidebarModel({
      runners: [makeRunner('pc-1', 'PC 1', [])],
      sessions: [orphanChild],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    expect(beforeParent.items).toHaveLength(1);
    expect(beforeParent.items[0]!.hubSessionId).toBe('hub-orphan');

    // Step 2: parent arrives on refresh -> child nests cleanly under parent with zero duplicates
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_late-parent',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Parent Task',
      provider: 'antigravity',
      lastActivityAtMs: 2_900,
      subagents: [{ id: 'late-sub', providerSessionId: 'antigravity_late-sub', title: 'Late subagent' }],
    };
    const afterParent = buildAgentHubSidebarModel({
      runners: [makeRunner('pc-1', 'PC 1', [parentCand])],
      sessions: [orphanChild],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    expect(afterParent.items).toHaveLength(1);
    expect(afterParent.items[0]!.providerSessionId).toBe('antigravity_late-parent');
    expect(afterParent.items[0]!.childItems).toHaveLength(1);
    expect(afterParent.items[0]!.childItems![0]!.hubSessionId).toBe('hub-orphan');

    // Step 3: unbind child session -> still recoverable via parent.subagents
    const afterUnbind = buildAgentHubSidebarModel({
      runners: [makeRunner('pc-1', 'PC 1', [parentCand])],
      sessions: [],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    expect(afterUnbind.items).toHaveLength(1);
    expect(afterUnbind.items[0]!.childItems).toHaveLength(1);
    expect(afterUnbind.items[0]!.childItems![0]!.kind).toBe('candidate');
  });

  it('surfaces parent on child search and highlights active child in SidebarAgentHubPanel', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_p1',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Main Release Train',
      provider: 'antigravity',
      lastActivityAtMs: 5_000,
      subagents: [
        { id: 's1', providerSessionId: 'antigravity_s1', title: 'Check SQLite WAL', kind: 'verifier', executionState: 'running', lastActivityAtMs: 5_200 },
        { id: 's2', providerSessionId: 'antigravity_s2', title: 'Audit CSS tokens', kind: 'reviewer', executionState: 'idle', lastActivityAtMs: 5_100 },
      ],
    };
    const runner = makeRunner('pc-1', 'PC 1', [parentCand], { localDirect: false });
    const activeChild = makeSession({
      runnerId: 'pc-1',
      hubSessionId: 'hub-s1',
      providerSessionId: 'antigravity_s1',
      title: 'Check SQLite WAL',
      agent: 'antigravity',
      executionState: 'running',
      lastActivityAtMs: 5_200,
    });

    const model = buildAgentHubSidebarModel({
      runners: [runner],
      sessions: [activeChild],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: 'sqlite wal',
      pendingCountForSession: () => 0,
      isEn: false,
    });
    expect(model.items).toHaveLength(1);
    expect(model.items[0]!.title).toBe('Main Release Train');

    const convs = combineConversations([], model.items, undefined, undefined, undefined, false);
    expect(filterConversations(convs, 'all', 'all', 'sqlite wal', false).items).toHaveLength(1);

    const stubHub = {
      configured: true,
      loading: false,
      error: '',
      runners: [runner],
      onlineRunners: [runner],
      sessions: [activeChild],
      activeTarget: { runnerId: 'pc-1', hubSessionId: 'hub-s1' },
      activeSession: activeChild,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      selectRemoteSession: () => {},
      resumeCandidate: async () => {},
    } as unknown as AgentHubGlobalStore;

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, {
          store: makeStubStore(),
          agentHub: stubHub,
          isMobile: true,
        }),
      ),
    );

    expect(html.match(/class="ah-tree-slot"/g)).toHaveLength(1);
    expect(html).toContain('has-selected-child');
    expect(html).not.toContain('ah-tree-sublist');
    expect(html).toContain('2 子代理 · 1 运行中');
    expect(html).not.toContain('turn-progress-indicator');
    expect(html).not.toContain('Check SQLite WAL');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    const details = renderToStaticMarkup(createElement(ContextSubagentsPanel, { hub: stubHub, isEn: false }));
    expect(details.match(/class="ah-tree-subrow"/g)).toHaveLength(2);
    expect(details).toContain('Check SQLite WAL');
    expect(details).toContain('正在工作');
  });

  it('enriches child titles without duplicating sidebar navigation in the timeline', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_parent-m',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Mobile Swarm Root',
      provider: 'antigravity',
      subagents: [
        { id: 'w1', providerSessionId: 'antigravity_w1', title: 'Worker Alpha', kind: 'coder', executionState: 'running', lastActivityAtMs: 9_000 },
        { id: 'w2', providerSessionId: 'antigravity_w2', title: 'Worker Beta', kind: 'tester', executionState: 'idle', lastActivityAtMs: 8_000 },
      ],
    };
    const runner = makeRunner('pc-remote', 'Remote PC', [parentCand], { localDirect: false });
    const workerSession = makeSession({
      runnerId: 'pc-remote',
      hubSessionId: 'hub-w1',
      providerSessionId: 'antigravity_w1',
      title: 'Worker Alpha',
      agent: 'antigravity',
      executionState: 'running',
    });

    const family = resolveRemoteSubagentFamily([runner], [workerSession], workerSession);
    expect(family).not.toBeNull();
    expect(family!.isViewingSubagent).toBe(true);
    expect(family!.parentTitle).toBe('Mobile Swarm Root');
    expect(family!.runningCount).toBe(1);
    expect(family!.subagents.map(member => member.title)).toEqual(['Worker Alpha', 'Worker Beta']);
    expect(family!.activeSubagentId).toBe('antigravity_w1');

    const html = renderToStaticMarkup(
      createElement(AgentHubSwarmPanel, {
        sessions: [workerSession],
        selectRemoteSession: () => {},
        resumeCandidate: async () => undefined,
        session: workerSession,
        runner,
        isRemoteRunning: true,
        isEn: false,
      }),
    );

    expect(html).toBe('');
    const [child] = enrichSessionsWithRunners([{ ...workerSession, title: '', hasExplicitTitle: false }], [runner]);
    expect(child?.title).toBe('Worker Alpha');
    expect(child?.parentProviderSessionId).toBe(family!.parentProviderSessionId);
  });

  it('parses wire DiscoverySubagent fields, propagates status diffs, and preserves subagents on merge', () => {
    const parsed = parseRunnerHelloData({
      host_generation: 'g1',
      workspaces: ['ws-repo-0123456789abcdef'],
      discovery: {
        candidates: [
          {
            provider_session_id: 'antigravity_root-1',
            workspace_path: 'ws-repo-0123456789abcdef',
            title: 'Root',
            provider: 'antigravity',
            subagents: [
              { id: 'sub-wire-1', kind: 'research', description: 'Inspect logs', execution_state: 'running', last_activity_at_ms: 1000 },
            ],
          },
        ],
      },
    });
    expect(parsed.candidates).toHaveLength(1);
    expect(parsed.candidates[0]!.subagents).toHaveLength(1);
    expect(parsed.candidates[0]!.subagents![0]!.providerSessionId).toBe('antigravity_sub-wire-1');
    expect(parsed.candidates[0]!.subagents![0]!.executionState).toBe('running');
    expect(parsed.candidates[0]!.subagents![0]!.description).toBe('Inspect logs');

    // agentHubDiff detects subagent executionState transition even when array length stays 1
    const r1 = makeRunner('pc-1', 'PC 1', parsed.candidates);
    const r2 = makeRunner('pc-1', 'PC 1', [
      {
        ...parsed.candidates[0]!,
        subagents: [{ ...parsed.candidates[0]!.subagents![0]!, executionState: 'idle' }],
      },
    ]);
    const stabilizedRunners = stabilizeRunners([r1], [r2]);
    expect(stabilizedRunners[0]!.candidates[0]!.subagents![0]!.executionState).toBe('idle');

    const s1 = enrichSessionsWithRunners([makeSession({ runnerId: 'pc-1', hubSessionId: 'h1', providerSessionId: 'antigravity_root-1' })], [r1]);
    const s2 = enrichSessionsWithRunners([makeSession({ runnerId: 'pc-1', hubSessionId: 'h1', providerSessionId: 'antigravity_root-1' })], [r2]);
    const stabilizedSessions = stabilizeSessions(s1, s2);
    expect(stabilizedSessions[0]!.subagents![0]!.executionState).toBe('idle');

    // mergeDiscoveryCandidates preserves non-empty subagents when newer record has none
    const merged = mergeDiscoveryCandidates(
      [{ provider_session_id: 'antigravity_root-1', title: 'Root', last_activity_at_ms: 2_000 }],
      [{ provider_session_id: 'antigravity_root-1', title: 'Root', last_activity_at_ms: 1_500, subagents: [{ id: 's1' }] }],
      [],
    );
    expect(merged[0]!.subagents).toEqual([{ id: 's1' }]);
  });

  it('synthesizes depth-2 declared subagents, clamps multi-hop depth to 8, deduplicates, and guards cycles', () => {
    const rootCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_root-deep',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Deep Root',
      provider: 'antigravity',
      executionState: 'idle',
      lastActivityAtMs: 1_000,
      subagents: [{ id: 'child-1', providerSessionId: 'antigravity_child-1', title: 'Depth 1 Child', executionState: 'idle' }],
    };
    const childCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_child-1',
      parentProviderSessionId: 'antigravity_root-deep',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Depth 1 Child',
      provider: 'antigravity',
      executionState: 'idle',
      lastActivityAtMs: 1_100,
      subagents: [
        { id: 'grandchild-1', providerSessionId: 'antigravity_grandchild-1', title: 'Depth 2 Grandchild', executionState: 'awaiting_input', lastActivityAtMs: 1_500 },
        { id: 'deep-clamped', providerSessionId: 'antigravity_deep-clamped', title: 'Depth Clamped', depth: 12, executionState: 'idle' },
        // Self-reference must be deduplicated and never duplicated under root
        { id: 'child-1', providerSessionId: 'antigravity_child-1', title: 'Duplicate Self', executionState: 'running' },
      ],
    };
    const idleSibling: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_idle-sibling',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Newer Idle Sibling',
      provider: 'antigravity',
      executionState: 'idle',
      lastActivityAtMs: 9_000,
    };

    const model = buildAgentHubSidebarModel({
      runners: [makeRunner('pc-1', 'PC 1', [rootCand, childCand, idleSibling])],
      sessions: [],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });

    expect(model.items).toHaveLength(2);
    // Elevated root is pinned above the newer idle sibling and counted in activeCount
    expect(model.items[0]!.providerSessionId).toBe('antigravity_root-deep');
    expect(model.items[0]!.status).toEqual({ dotClass: 'waiting', badgeLabel: 'Input', badgeKind: 'waiting' });
    expect(model.activeCount).toBe(1);

    const children = model.items[0]!.childItems ?? [];
    expect(children).toHaveLength(3);
    expect(children.map((c) => c.providerSessionId)).toContain('antigravity_grandchild-1');
    const grandchild = children.find((c) => c.providerSessionId === 'antigravity_grandchild-1')!;
    expect(grandchild.depth).toBe(2);
    expect(grandchild.status).toEqual({ dotClass: 'waiting', badgeLabel: 'Input', badgeKind: 'waiting' });
    expect(children.find((c) => c.providerSessionId === 'antigravity_deep-clamped')!.depth).toBe(8);
  });

  it('elevates parent status with precedence (approval > input > running > reconnecting/idle) and preserves higher parent status', () => {
    const runningParent: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_p-run',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Idle Parent With Running Child',
      provider: 'antigravity',
      executionState: 'idle',
      lastActivityAtMs: 2_000,
      subagents: [{ id: 'c-run', providerSessionId: 'antigravity_c-run', title: 'Running Sub', executionState: 'running' }],
    };
    const precedenceParent: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_p-prec',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Reconnecting Parent With Waiting Children',
      provider: 'antigravity',
      executionState: 'reconnecting',
      lastActivityAtMs: 2_100,
      subagents: [
        { id: 'c-r', providerSessionId: 'antigravity_c-r', title: 'Running', executionState: 'running' },
        { id: 'c-in', providerSessionId: 'antigravity_c-in', title: 'Input', executionState: 'awaiting_input' },
        { id: 'c-ap', providerSessionId: 'antigravity_c-ap', title: 'Approval', executionState: 'awaiting_permission' },
      ],
    };
    const preserveHigherParent: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_p-keep',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Parent Already Running On PC',
      provider: 'antigravity',
      executionState: 'running',
      desktopActive: true,
      lastActivityAtMs: 2_200,
      subagents: [{ id: 'c-k', providerSessionId: 'antigravity_c-k', title: 'Running Child', executionState: 'running' }],
    };

    const model = buildAgentHubSidebarModel({
      runners: [makeRunner('pc-1', 'PC 1', [runningParent, precedenceParent, preserveHigherParent])],
      sessions: [],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });

    expect(model.activeCount).toBe(3);
    expect(model.items.find((it) => it.providerSessionId === 'antigravity_p-run')!.status.dotClass).toBe('running');
    expect(model.items.find((it) => it.providerSessionId === 'antigravity_p-prec')!.status).toEqual({
      dotClass: 'waiting',
      badgeLabel: 'Approval',
      badgeKind: 'waiting',
    });
    expect(model.items.find((it) => it.providerSessionId === 'antigravity_p-keep')!.status).toEqual({
      dotClass: 'running',
      badgeLabel: 'Running on PC',
      badgeKind: 'shimmer',
    });
  });

  it('suppresses waiting badges on offline runners when pendingCount is 0 while keeping pendingCount > 0 waiting', () => {
    const offlineCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_off-root',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Offline Root',
      provider: 'antigravity',
      executionState: 'idle',
      lastActivityAtMs: 3_000,
      subagents: [
        { id: 'off-in', providerSessionId: 'antigravity_off-in', title: 'Stale Input', executionState: 'awaiting_input' },
        { id: 'off-ap', providerSessionId: 'antigravity_off-ap', title: 'Stale Approval', executionState: 'awaiting_permission' },
      ],
    };
    const offlineRunner = makeRunner('pc-off', 'Offline PC', [offlineCand], { online: false });

    const withoutPending = buildAgentHubSidebarModel({
      runners: [offlineRunner],
      sessions: [],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });

    expect(withoutPending.activeCount).toBe(0);
    expect(withoutPending.items[0]!.status).toEqual({ dotClass: 'idle', badgeLabel: '', badgeKind: 'none' });
    for (const sub of withoutPending.items[0]!.childItems ?? []) {
      expect(sub.status).toEqual({ dotClass: 'idle', badgeLabel: '', badgeKind: 'none' });
    }

    const boundPendingSub = makeSession({
      runnerId: 'pc-off',
      hubSessionId: 'hub-off-sub',
      providerSessionId: 'antigravity_off-ap',
      online: false,
      executionState: 'awaiting_permission',
    });
    const withPending = buildAgentHubSidebarModel({
      runners: [offlineRunner],
      sessions: [boundPendingSub],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: (rid, hid) => (rid === 'pc-off' && hid === 'hub-off-sub' ? 1 : 0),
      isEn: true,
    });
    expect(withPending.activeCount).toBe(1);
    expect(withPending.items[0]!.status).toEqual({ dotClass: 'waiting', badgeLabel: 'Approval', badgeKind: 'waiting' });
  });

  it('targets the same right sidebar when a candidate parent becomes bound', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_parent-bind',
      workspacePath: 'ws-repo-0123456789abcdef',
      title: 'Bindable Parent',
      provider: 'antigravity',
      lastActivityAtMs: 4_000,
      subagents: [{ id: 'sub-b1', providerSessionId: 'antigravity_sub-b1', title: 'Child B1', executionState: 'idle' }],
    };
    const runner = makeRunner('pc-1', 'PC 1', [parentCand]);

    const candModel = buildAgentHubSidebarModel({
      runners: [runner],
      sessions: [],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    const candItem = candModel.items[0]!;
    expect(candItem.key.startsWith('cand:')).toBe(true);

    const findToggleButton = (node: unknown): ReactElement<{ onClick?: (e: { stopPropagation: () => void }) => void }> | null => {
      if (!node) return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findToggleButton(child);
          if (hit) return hit;
        }
        return null;
      }
      if (!isValidElement(node)) return null;
      const props = node.props as { className?: string; children?: unknown; onClick?: (e: { stopPropagation: () => void }) => void };
      if (typeof props.className === 'string' && props.className.includes('ah-tree-sub-toggle')) {
        return node as ReactElement<{ onClick?: (e: { stopPropagation: () => void }) => void }>;
      }
      return findToggleButton(props.children);
    };

    const opened: string[] = [];
    const rowFn = (SidebarSessionRow as unknown as { type: (props: SidebarSessionRowProps) => ReactElement }).type;
    const baseRowProps: Omit<SidebarSessionRowProps, 'item'> = {
      isSelected: false,
      isChecked: false,
      reconnecting: false,
      isRenaming: false,
      batchMode: false,
      showArchived: false,
      showDeviceTagOnRow: false,
      isEn: true,
      filterPinnedLabel: 'Pinned',
      pinned: false,
      onTogglePin: () => {},
      onStartBatch: () => {},
      localActions: {
        renameSession: async () => {},
        togglePinSession: async () => {},
        exportSessionMarkdown: async () => {},
        archiveSession: async () => true,
        deleteSession: async () => {},
      },
      onOpenSubagents: parentKey => opened.push(parentKey),
      onOpen: () => {},
      onWarm: () => {},
      onCancelWarm: () => {},
      onToggleArchive: () => {},
      onStartRename: () => {},
      onCloseRename: () => {},
    };

    const openSubagents = (item: SidebarSessionRowProps['item']) => {
      let toggle: ReturnType<typeof findToggleButton>;
      renderToStaticMarkup(createElement(function RowProbe() {
        const row = rowFn({ ...baseRowProps, item });
        toggle = findToggleButton(row);
        return row;
      }));
      expect(toggle!).not.toBeNull();
      toggle!.props.onClick!({ stopPropagation: () => {} });
    };
    openSubagents(candItem);
    expect(opened).toEqual(['pc-1/antigravity_parent-bind']);

    // Transition candidate -> bound session (item.key changes from cand:... to bound:...)
    const boundSessions = enrichSessionsWithRunners(
      [makeSession({ runnerId: 'pc-1', hubSessionId: 'hub-parent-bind', providerSessionId: 'antigravity_parent-bind' })],
      [runner],
    );
    const boundModel = buildAgentHubSidebarModel({
      runners: [runner],
      sessions: boundSessions,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    const boundItem = boundModel.items[0]!;
    expect(boundItem.key.startsWith('bound:')).toBe(true);
    openSubagents(boundItem);
    expect(opened).toEqual(['pc-1/antigravity_parent-bind', 'pc-1/antigravity_parent-bind']);
  });
});
