import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import { SessionPreviewContent, type ReadSessionPreview } from '../src/components/SessionPreview';
import { foldRemoteEvents } from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel, type AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import {
  conversationSelectionKey,
  combineConversations,
  filterConversations,
  isSidebarScopeHydrating,
  LOCAL_DEVICE,
  partitionConversationsByTab,
  pickVisibleBatchItems,
  resolveBatchSelection,
} from '../src/lib/conversationList';
import { createRunnerHelloTracker } from '../src/state/agentHubHelloTracker';
import { cachePreparedTranscript, clearCachedRemoteSessionEvents, peekRemoteSession, setCachedRemoteSessionEvents } from '../src/state/agentHubPreload';
import type { RemoteDiscoveryCandidate, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { GlobalRemoteApproval, GlobalRemoteQuestion } from '../src/state/agentHubFsm';
import { lookupPendingCount, stabilizePendingCounts } from '../src/state/useVisibleApprovals';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function makeRunner(id: string, deviceName: string): RemoteRunnerInfo {
  return {
    id,
    deviceName,
    online: true,
    hostGeneration: `gen-${id}`,
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    candidates: [],
  };
}

function makeSession(overrides: Partial<RemoteSessionInfo> & Pick<RemoteSessionInfo, 'runnerId' | 'hubSessionId'>): RemoteSessionInfo {
  return {
    title: `Session ${overrides.hubSessionId}`,
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: `gen-${overrides.runnerId}`,
    online: true,
    lastActivityAtMs: 1_000,
    ...overrides,
  };
}

describe('sidebar session detail cards', () => {
  const workspace = { id: 'ws', label: 'repo', path: '/repo', exists: true, gitBranch: 'main', gitLastCommitSubject: 'Update sidebar', gitHasConflicts: true };
  const session = makeSession({ runnerId: 'pc', hubSessionId: 'a', currentTurnId: 'now' });
  const remote = buildAgentHubSidebarModel({
    sessions: [session], runners: [makeRunner('pc', 'Workstation')], selectedRunnerId: 'all', selectedAgentId: 'all',
    pendingCountForSession: () => 0, searchQuery: '',
  }).items[0]!;
  const local = { workspaces: [workspace], streamingRun: null };
  const read: ReadSessionPreview = () => ({
    local, localRunnerId: 'pc',
    active: {
      activeTarget: { runnerId: 'pc', hubSessionId: 'a' },
      activePlanSteps: [{ step: 'Reviewing changes', status: 'in_progress' }],
      activeItems: [
        { id: 'question', kind: 'user', text: 'Check status', turnId: 'now', timestamp: Date.now() - 5000 },
        { id: 'reply', kind: 'assistant', text: '<thinking>Not public</thinking>Review done' },
      ],
    },
  });
  it('uses only the matching device and conversation for reply, worktree and live detail', () => {
    const props = { item: remote, read, isEn: true, running: false, reconnecting: false };
    const idle = renderToStaticMarkup(createElement(SessionPreviewContent, props));
    expect(idle).toContain('Review done');
    expect(idle).not.toContain('Not public');
    expect(idle).not.toContain('session-preview-eye');
    expect(idle).toContain('main · Update sidebar');
    expect(idle).not.toContain('Merge conflict');
    const live = renderToStaticMarkup(createElement(SessionPreviewContent, { ...props, running: true }));
    expect(live).toContain('session-preview-eye');
    expect(live).toContain('Reviewing changes');
    expect(live).not.toContain('Review done');
    expect(live).not.toContain('Merge conflict');
    const other = renderToStaticMarkup(createElement(SessionPreviewContent, {
      ...props, read: () => ({ ...read(), localRunnerId: 'other', active: { ...read().active!, activeTarget: { runnerId: 'other', hubSessionId: 'a' } } }),
    }));
    expect(other).not.toContain('Review done');
    expect(other).not.toContain('Update sidebar');
  });

  it('shows a summary-only local session without opening the conversation', () => {
    const summary = { sessionId: 'local', title: '本地标题', entries: [], workspacePath: '/repo', workspaceLabel: 'repo', lastPreview: '最近一条回复' };
    const item = combineConversations([summary] as unknown as OsmatProductStore['sessions'], [], undefined, undefined, undefined, false)[0]!;
    const html = renderToStaticMarkup(createElement(SessionPreviewContent, {
      item, read, isEn: false, running: false, reconnecting: false,
    }));
    expect(html).toContain('最近一条回复');
    expect(html).toContain('main · Update sidebar');
    expect(html).not.toContain('合并冲突');
  });

  it('only shows cached activity for the current turn of an unselected session', () => {
    const preview = () => renderToStaticMarkup(createElement(SessionPreviewContent, {
      item: remote, read: () => ({}), isEn: true, running: true, reconnecting: false,
    }));
    setCachedRemoteSessionEvents('pc', 'a', [], 1);
    try {
      const { events, commands } = peekRemoteSession(session)!;
      const transcript = foldRemoteEvents(events, 'a');
      transcript.planSteps = [{ step: 'Checking workspace', status: 'in_progress' }];
      cachePreparedTranscript('pc', 'a', events, commands, 'previous', transcript);
      expect(preview()).not.toContain('Checking workspace');
      cachePreparedTranscript('pc', 'a', events, commands, 'now', transcript);
      expect(preview()).toContain('Checking workspace');
    } finally {
      clearCachedRemoteSessionEvents();
    }
  });
});

function makeStubStore(): OsmatProductStore {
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
  } as unknown as OsmatProductStore;
}

describe('Sidebar selection decoupling & row memoization', () => {
  it('deduplicates bound sessions deterministically by activity, status priority, and controlConnected', () => {
    const runners = [makeRunner('ws-a', 'Workstation A'), makeRunner('ws-b', 'Workstation B')];
    const olderDup = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-old',
      providerSessionId: 'PROV-DUP',
      title: 'Older Binding',
      lastActivityAtMs: 1_000,
      controlConnected: false,
    });
    const newerDup = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-new',
      providerSessionId: 'prov-dup',
      title: 'Newer Binding',
      lastActivityAtMs: 2_000,
      controlConnected: true,
    });
    const otherWs = makeSession({
      runnerId: 'ws-b',
      hubSessionId: 'hub-b',
      providerSessionId: 'prov-b',
      title: 'Workstation B Chat',
      lastActivityAtMs: 1_500,
    });

    const forward = buildAgentHubSidebarModel({
      runners,
      sessions: [olderDup, newerDup, otherWs],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });
    const reversed = buildAgentHubSidebarModel({
      runners,
      sessions: [otherWs, newerDup, olderDup],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    });

    expect(forward.items).toHaveLength(2);
    expect(forward.items.map((item) => item.hubSessionId)).toEqual(['hub-new', 'hub-b']);
    expect(reversed.items.map((item) => item.hubSessionId)).toEqual(['hub-new', 'hub-b']);
  });

  it('resolves selection at render time via hubSessionId and providerSessionId for deduplicated bindings', () => {
    const runners = [makeRunner('ws-a', 'Workstation A'), makeRunner('ws-b', 'Workstation B')];
    const olderDup = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-old',
      providerSessionId: 'prov-shared',
      title: 'Older Binding',
      lastActivityAtMs: 1_000,
    });
    const newerDup = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-new',
      providerSessionId: 'PROV-SHARED',
      title: 'Newer Binding',
      lastActivityAtMs: 2_000,
    });
    const otherWs = makeSession({
      runnerId: 'ws-b',
      hubSessionId: 'hub-b',
      providerSessionId: 'prov-b',
      title: 'Other Session',
      lastActivityAtMs: 1_500,
    });

    const stubHub = {
      configured: true,
      loading: false,
      error: '',
      runners,
      onlineRunners: runners,
      sessions: [olderDup, newerDup, otherWs],
      activeTarget: { runnerId: 'ws-a', hubSessionId: 'hub-old' },
      activeSession: olderDup,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      selectRemoteSession: () => {},
      resumeCandidate: async () => {},
    } as unknown as AgentHubGlobalStore;

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, {
          store: makeStubStore(),
          agentHub: stubHub,
          isMobile: false,
        }),
      ),
    );

    // Single deduplicated row for prov-shared + one row for hub-b
    expect(html.match(/class="ah-tree-slot"/g)).toHaveLength(2);
    // Deduplicated row is still highlighted via providerSessionId fallback
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toContain('Newer Binding');
    expect(html).not.toContain('Older Binding');
  });

  it('stabilizes pending-count map identity when counts do not change and updates when they do', () => {
    const approvalA: GlobalRemoteApproval = {
      approvalId: 'a1',
      runnerId: 'ws-b',
      hubSessionId: 'hub-b',
      hostGeneration: 'gen-ws-b',
      turnId: 't1',
      toolName: 'bash',
    };
    const questionWildcard: GlobalRemoteQuestion = {
      questionId: 'q1',
      runnerId: '',
      hubSessionId: 'hub-b',
      hostGeneration: 'gen-ws-b',
      turnId: 't1',
      prompt: 'Continue?',
      options: [],
      multiSelect: false,
    };

    const empty = new Map<string, number>();
    const map1 = stabilizePendingCounts(empty, [approvalA], [questionWildcard]);
    // Re-running with freshly allocated arrays containing identical counts returns same Map reference
    const map2 = stabilizePendingCounts(map1, [{ ...approvalA }], [{ ...questionWildcard }]);
    expect(map2).toBe(map1);
    expect(lookupPendingCount(map2, 'ws-b', 'hub-b')).toBe(2);
    expect(lookupPendingCount(map2, 'ws-a', 'hub-a')).toBe(0);
    // Wildcard runnerId counts for any runner with matching hubSessionId, without double-counting when runnerId is empty
    expect(lookupPendingCount(map2, 'ws-other', 'hub-b')).toBe(1);
    expect(lookupPendingCount(map2, '', 'hub-b')).toBe(1);

    // Adding a second approval changes the Map reference and updates the count
    const approvalB: GlobalRemoteApproval = { ...approvalA, approvalId: 'a2' };
    const map3 = stabilizePendingCounts(map2, [approvalA, approvalB], [questionWildcard]);
    expect(map3).not.toBe(map2);
    expect(lookupPendingCount(map3, 'ws-b', 'hub-b')).toBe(3);

    // Clearing returns a new empty Map, and subsequent empty calls reuse it
    const map4 = stabilizePendingCounts(map3, [], []);
    expect(map4).not.toBe(map3);
    expect(map4.size).toBe(0);
    expect(stabilizePendingCounts(map4, [], [])).toBe(map4);
  });

  it('keeps SidebarSessionRow memoized and decouples activeTarget from buildAgentHubSidebarModel', () => {
    expect((SidebarSessionRow as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    const panelSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/SidebarAgentHubPanel.tsx'),
      'utf8',
    );
    const memoBlock = panelSrc.slice(
      panelSrc.indexOf('const remote = useMemo('),
      panelSrc.indexOf('const localRunner ='),
    );
    expect(memoBlock).not.toContain('activeTarget');
  });

  it('scopes rendered agent dropdown options to the selected tab (Active vs Archived)', () => {
    const runners = [makeRunner('ws-a', 'Workstation A')];
    const activeCodex = makeSession({ runnerId: 'ws-a', hubSessionId: 'hub-1', providerSessionId: 'p1', agent: 'codex', title: 'Active Codex' });
    const localArchivedClaude = {
      sessionId: 'loc-arch',
      title: 'Archived Local Claude',
      agentId: 'claude',
      archived: true,
      updatedAt: '2026-12-23T00:00:00.000Z',
    };
    const stubHub = {
      configured: true,
      loading: false,
      error: '',
      runners,
      onlineRunners: runners,
      sessions: [activeCodex],
      activeTarget: null,
      activeSession: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      selectRemoteSession: () => {},
      resumeCandidate: async () => {},
    } as unknown as AgentHubGlobalStore;

    const activeStore = { ...makeStubStore(), sessions: [localArchivedClaude], sessionFilter: 'all' } as unknown as OsmatProductStore;
    const archivedStore = { ...makeStubStore(), sessions: [localArchivedClaude], sessionFilter: 'archived' } as unknown as OsmatProductStore;

    const activeHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, { store: activeStore, agentHub: stubHub, isMobile: false })),
    );
    const archivedHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, { store: archivedStore, agentHub: stubHub, isMobile: false })),
    );

    // Only one agent (codex) is active; archived-only claude must not inflate active agentOptions or trigger the agent dropdown.
    expect(activeHtml).not.toContain('ah-sb-agent-select');
    expect(activeHtml).not.toContain('Archived Local Claude');
    expect(archivedHtml).toContain('Archived Local Claude');
  });

  it('preserves parent counts, the selected child indicator and archive isolation without exposing child titles', () => {
    const parentCand: RemoteDiscoveryCandidate = {
      providerSessionId: 'antigravity_p1',
      workspacePath: '/repo',
      title: 'Main Release Train',
      provider: 'antigravity',
      lastActivityAtMs: 5_000,
      subagents: [
        { id: 's1', providerSessionId: 'antigravity_s1', title: 'Check SQLite WAL', kind: 'verifier', executionState: 'running', lastActivityAtMs: 5_200 },
        { id: 's2', providerSessionId: 'antigravity_s2', title: 'Audit CSS tokens', kind: 'reviewer', executionState: 'idle', lastActivityAtMs: 5_100 },
      ],
    };
    const runner: RemoteRunnerInfo = { ...makeRunner('ws-a', 'Workstation A'), candidates: [parentCand] };
    const activeChild = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-s1',
      providerSessionId: 'antigravity_s1',
      title: 'Check SQLite WAL',
      agent: 'antigravity',
      executionState: 'running',
      lastActivityAtMs: 5_200,
    });
    const normalCodex = makeSession({
      runnerId: 'ws-a',
      hubSessionId: 'hub-codex',
      providerSessionId: 'codex-1',
      title: 'Normal Codex',
      agent: 'codex',
      lastActivityAtMs: 4_000,
    });
    const localArchivedClaude = {
      sessionId: 'loc-arch-claude',
      title: 'Archived Local Claude',
      agentId: 'claude',
      archived: true,
      updatedAt: '2026-12-23T00:00:00.000Z',
    };
    const stubHub = {
      configured: true,
      loading: false,
      error: '',
      runners: [runner],
      onlineRunners: [runner],
      sessions: [activeChild, normalCodex],
      activeTarget: { runnerId: 'ws-a', hubSessionId: 'hub-s1' },
      activeSession: activeChild,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      selectRemoteSession: () => {},
      resumeCandidate: async () => {},
    } as unknown as AgentHubGlobalStore;

    const activeStore = { ...makeStubStore(), sessions: [localArchivedClaude], sessionFilter: 'all' } as unknown as OsmatProductStore;
    const archivedStore = { ...makeStubStore(), sessions: [localArchivedClaude], sessionFilter: 'archived' } as unknown as OsmatProductStore;

    const activeHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, { store: activeStore, agentHub: stubHub, isMobile: false })),
    );
    const archivedHtml = renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, { store: archivedStore, agentHub: stubHub, isMobile: false })),
    );

    expect(activeHtml.match(/class="ah-tree-slot"/g)).toHaveLength(2);
    expect(activeHtml).toContain('<span class="tabular">2</span>');
    expect(activeHtml).toContain('has-selected-child');
    expect(activeHtml).toContain('ah-tree-sub-toggle');
    expect(activeHtml).not.toContain('ah-tree-sublist');
    expect(activeHtml).not.toContain('Check SQLite WAL');
    expect(activeHtml.match(/aria-current="page"/g)).toHaveLength(1);
    expect(activeHtml).not.toContain('Archived Local Claude');

    // Archived tab keeps main-session count (2) on All tab badge and shows only the archived session without leaking active sublists
    expect(archivedHtml.match(/class="ah-tree-slot"/g)).toHaveLength(1);
    expect(archivedHtml).toContain('<span class="tabular">2</span>');
    expect(archivedHtml).toContain('Archived Local Claude');
    expect(archivedHtml).not.toContain('ah-tree-sublist');
    expect(archivedHtml).not.toContain('ah-sb-agent-select');
  });
});

describe('Sidebar tab-scoped agent counts, visible batch actions & promotion-stable keys', () => {
  const makeRemoteItem = (
    idx: number,
    agent: string,
    kind: 'bound' | 'candidate' = 'bound',
    providerSessionId: string | undefined = `Prov-${idx}`,
  ): AgentHubSidebarItem => ({
    key: kind === 'candidate' ? `cand:r1:${providerSessionId ?? idx}` : `bound:r1:hub-${idx}`,
    kind,
    runnerId: 'r1',
    runnerLabel: 'Studio',
    runnerOnline: true,
    hubSessionId: kind === 'bound' ? `hub-${idx}` : undefined,
    providerSessionId,
    title: `Session ${idx}`,
    agent,
    normalizedAgent: agent,
    workspacePath: '/repo',
    workspaceLeaf: 'repo',
    lastActivityAtMs: 10_000 - idx,
    executionState: 'idle',
    controlConnected: false,
    desktopActive: false,
    status: { dotClass: 'idle', badgeKind: 'none', badgeLabel: '' },
    pendingCount: 0,
    canOpen: true,
    subagents: [],
  });

  it('scopes agent dropdown counts to the active tab and retains 0 only for an explicitly selected absent agent', () => {
    const items = [makeRemoteItem(1, 'codex'), makeRemoteItem(2, 'osmat'), makeRemoteItem(3, 'claude'), makeRemoteItem(4, 'claude')];
    const archived = new Set(['bound:r1:hub-3', 'bound:r1:hub-4']);
    const partitioned = partitionConversationsByTab(items, (it) => archived.has(it.key));

    const activeAll = filterConversations(partitioned.active, 'all', 'all', '', true);
    expect(activeAll.agentOptions.map((o) => [o.id, o.count])).toEqual([['all', 2], ['codex', 1], ['osmat', 1]]);

    const activeSelectedClaude = filterConversations(partitioned.active, 'all', 'claude', '', true);
    expect(activeSelectedClaude.agentOptions.find((o) => o.id === 'claude')?.count).toBe(0);
    expect(activeSelectedClaude.items).toHaveLength(0);

    const archivedAll = filterConversations(partitioned.archived, 'all', 'all', '', true);
    expect(archivedAll.agentOptions.map((o) => [o.id, o.count])).toEqual([['all', 2], ['claude', 2]]);
  });

  it('excludes off-page checked rows pushed past PAGE_SIZE = 24 from batch execution', () => {
    const pool = Array.from({ length: 26 }, (_, i) => makeRemoteItem(i, 'codex'));
    const selected = new Set([conversationSelectionKey(pool[0]!), conversationSelectionKey(pool[23]!)]);
    const shifted = [makeRemoteItem(99, 'codex'), ...pool];
    const visible = shifted.slice(0, 24);
    const picked = pickVisibleBatchItems(visible, selected);
    expect(picked.map((it) => it.key)).toEqual([pool[0]!.key]);
  });

  it('preserves batch checked state across candidate-to-bound promotion and falls back to item.key when providerSessionId is absent', () => {
    const cand = makeRemoteItem(7, 'codex', 'candidate', 'PROV-7');
    const promoted = makeRemoteItem(7, 'codex', 'bound', 'prov-7');
    const noProvider: AgentHubSidebarItem = { ...makeRemoteItem(8, 'codex', 'candidate'), providerSessionId: undefined };
    expect(conversationSelectionKey(cand)).toBe('r1/prov-7');
    expect(conversationSelectionKey(promoted)).toBe('r1/prov-7');
    expect(conversationSelectionKey(noProvider)).toBe(noProvider.key);

    const selected = new Set([conversationSelectionKey(cand), conversationSelectionKey(noProvider)]);
    const picked = pickVisibleBatchItems([promoted, noProvider], selected);
    expect(picked.map((it) => it.key)).toEqual([promoted.key, noProvider.key]);
  });

  it('resolveBatchSelection keeps checked rows promoted past index 23, excludes removed items, and tracks allVisibleSelected', () => {
    const makeLocal = (idx: number) => ({
      kind: 'local' as const,
      key: `local:loc-${idx}`,
      runnerId: 'local:',
      runnerLabel: 'This device',
      title: `Local ${idx}`,
      agent: 'osmat',
      normalizedAgent: 'osmat',
      workspacePath: '/repo',
      workspaceLeaf: 'repo',
      lastActivityAtMs: 10_000 - idx,
      status: { dotClass: 'idle' as const, badgeKind: 'none' as const, badgeLabel: '' },
      pendingCount: 0,
      canOpen: true,
      session: {
        sessionId: `loc-${idx}`,
        title: `Local ${idx}`,
        workspacePath: '/repo',
        workspaceLabel: 'repo',
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
        pinned: false,
        archived: false,
        messageCount: 1,
        entries: [],
      },
    });

    const pool = Array.from({ length: 25 }, (_, i) => (i === 23 ? makeLocal(23) : makeRemoteItem(i, 'codex')));
    const selectedKeys = new Set([
      conversationSelectionKey(pool[0]!),
      conversationSelectionKey(pool[23]!),
    ]);

    // Promoting an idle remote session to running inserts it at index 0, pushing checked local row 23 to index 24.
    const promotedRunning = {
      ...makeRemoteItem(99, 'codex'),
      executionState: 'running' as const,
      status: { dotClass: 'running' as const, badgeKind: 'running' as const, badgeLabel: 'Running' },
    };
    const shiftedPool = [promotedRunning, ...pool];
    const visible24 = shiftedPool.slice(0, 24);

    const summary = resolveBatchSelection(shiftedPool, visible24, selectedKeys);
    expect(summary.selectedItems.map((it) => it.key)).toEqual([pool[0]!.key, pool[23]!.key]);
    expect(summary.selectedCount).toBe(2);
    expect(summary.localSelectedCount).toBe(1);
    expect(summary.remoteSelectedCount).toBe(1);
    expect(summary.allVisibleSelected).toBe(false);

    // Selecting all visible rows while keeping off-page row 24 checked sets allVisibleSelected = true.
    const allVisiblePlusOffPage = new Set([
      ...selectedKeys,
      ...visible24.map((it) => conversationSelectionKey(it)),
    ]);
    const fullSummary = resolveBatchSelection(shiftedPool, visible24, allVisiblePlusOffPage);
    expect(fullSummary.allVisibleSelected).toBe(true);
    expect(fullSummary.selectedCount).toBe(25);
    expect(fullSummary.localSelectedCount).toBe(1);
    expect(fullSummary.remoteSelectedCount).toBe(24);

    // If a checked session leaves model.items before the modal opens, it is excluded from counts and targets.
    const afterRemoval = shiftedPool.filter((it) => it.key !== pool[23]!.key);
    const removedSummary = resolveBatchSelection(afterRemoval, afterRemoval.slice(0, 24), selectedKeys);
    expect(removedSummary.selectedItems.map((it) => it.key)).toEqual([pool[0]!.key]);
    expect(removedSummary.selectedCount).toBe(1);
    expect(removedSummary.localSelectedCount).toBe(0);
    expect(removedSummary.remoteSelectedCount).toBe(1);
  });
});

describe('Sidebar loading gate scoped to hydrating runners', () => {
  it('tracks active hydrating runner IDs across beginAttempt, finishAttempt (success/failure/stale), and clear', () => {
    const snapshots: string[][] = [];
    const tracker = createRunnerHelloTracker(1_500, 20_000, (ids) => {
      snapshots.push([...ids].sort());
    });
    expect(tracker.activeRunnerIds().size).toBe(0);

    const a1 = tracker.beginAttempt('ws-a', 10_000);
    expect(a1.allowed).toBe(true);
    expect([...tracker.activeRunnerIds()]).toEqual(['ws-a']);

    // Forced retry replaces token for same runner without duplicate membership notification
    const a2 = tracker.beginAttempt('ws-a', 10_100, true);
    expect(a2.allowed).toBe(true);
    expect(snapshots).toHaveLength(1);

    // Stale token finish must not clear active runner
    if (a1.allowed) expect(tracker.finishAttempt('ws-a', a1.token, false, 10_200)).toBe(false);
    expect(tracker.activeRunnerIds().has('ws-a')).toBe(true);

    // Latest token failure removes runner so sidebar can fall back to empty state instead of hanging
    if (a2.allowed) expect(tracker.finishAttempt('ws-a', a2.token, false, 10_300)).toBe(true);
    expect(tracker.activeRunnerIds().size).toBe(0);

    // clear() resets active runner set
    const b1 = tracker.beginAttempt('ws-b', 12_000);
    expect(b1.allowed).toBe(true);
    expect(tracker.activeRunnerIds().has('ws-b')).toBe(true);
    tracker.clear();
    expect(tracker.activeRunnerIds().size).toBe(0);
    expect(snapshots).toEqual([['ws-a'], [], ['ws-b'], []]);
  });

  it('scopes isSidebarScopeHydrating to selected device, online status, tab, and LOCAL_DEVICE', () => {
    const wsA = makeRunner('ws-a', 'Workstation A');
    const wsB = { ...makeRunner('ws-b', 'Workstation B'), hasFullDiscovery: false, discoveryPending: false };
    const wsOffline = { ...makeRunner('ws-off', 'Offline WS'), online: false, discoveryPending: true };
    const localPending = { ...makeRunner('local-1', 'This device'), localDirect: true, discoveryPending: true };
    const hydrating = new Set(['ws-b', 'ws-off']);

    // Per-device remote hydration: ws-b hydrates, ws-a does not
    expect(isSidebarScopeHydrating({ loading: false, device: 'ws-b', runners: [wsA, wsB], hydratingRunnerIds: hydrating })).toBe(true);
    expect(isSidebarScopeHydrating({ loading: false, device: 'ws-a', runners: [wsA, wsB], hydratingRunnerIds: hydrating })).toBe(false);

    // All-device empty hydration picks up online hydrating remote runner
    expect(isSidebarScopeHydrating({ loading: false, device: 'all', runners: [wsA, wsB], hydratingRunnerIds: hydrating })).toBe(true);

    // Failed /hello fallback: once ws-b is removed from hydratingRunnerIds, hydrating exits
    expect(isSidebarScopeHydrating({ loading: false, device: 'ws-b', runners: [wsA, wsB], hydratingRunnerIds: new Set() })).toBe(false);
    expect(isSidebarScopeHydrating({ loading: false, device: 'all', runners: [wsA, wsB], hydratingRunnerIds: new Set() })).toBe(false);

    // Offline runners never trigger syncing shimmer
    expect(isSidebarScopeHydrating({ loading: true, device: 'ws-off', runners: [wsOffline], hydratingRunnerIds: hydrating })).toBe(false);
    expect(isSidebarScopeHydrating({ loading: false, device: 'all', runners: [wsOffline], hydratingRunnerIds: hydrating })).toBe(false);

    // Archived and pinned tabs never trigger syncing shimmer
    expect(isSidebarScopeHydrating({ loading: true, device: 'ws-b', runners: [wsB], hydratingRunnerIds: hydrating, showArchived: true })).toBe(false);
    expect(isSidebarScopeHydrating({ loading: true, device: 'ws-b', runners: [wsB], hydratingRunnerIds: hydrating, showPinned: true })).toBe(false);

    // LOCAL_DEVICE without a hydrating local runner never triggers remote shimmer
    expect(isSidebarScopeHydrating({ loading: true, device: LOCAL_DEVICE, runners: [wsB], hydratingRunnerIds: hydrating })).toBe(false);
    expect(isSidebarScopeHydrating({ loading: false, device: LOCAL_DEVICE, runners: [localPending, wsB] })).toBe(true);
  });

  it('renders syncing shimmer during empty remote hydration, keeps loaded sessions visible, and falls back after /hello settles', () => {
    const wsA = makeRunner('ws-a', 'Workstation A');
    const wsB = { ...makeRunner('ws-b', 'Workstation B'), hasFullDiscovery: false, discoveryPending: false };
    const wsOffline = { ...makeRunner('ws-off', 'Offline WS'), online: false };
    const sessionA = makeSession({ runnerId: 'ws-a', hubSessionId: 'hub-a', title: 'Loaded Session A' });

    const renderPanel = (hubOverrides: Partial<AgentHubGlobalStore>, storeOverrides: Partial<OsmatProductStore> = {}) =>
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en', setLocale: () => {} },
          createElement(SidebarAgentHubPanel, {
            store: { ...makeStubStore(), ...storeOverrides } as OsmatProductStore,
            agentHub: {
              configured: true,
              loading: false,
              error: '',
              runners: [wsB],
              onlineRunners: [wsB],
              sessions: [],
              activeTarget: null,
              activeSession: null,
              allPendingApprovals: [],
              allPendingQuestions: [],
              pendingCountForSession: () => 0,
              selectRemoteSession: () => {},
              resumeCandidate: async () => {},
              ...hubOverrides,
            } as unknown as AgentHubGlobalStore,
            isMobile: false,
          })),
      );

    // 1. All-device empty hydration with online remote runner hydrating -> shows syncing shimmer
    const hydratingEmptyHtml = renderPanel({ hydratingRunnerIds: new Set(['ws-b']) });
    expect(hydratingEmptyHtml).toContain('ah-sb-loading-hint');
    expect(hydratingEmptyHtml).toContain('Loading workstation sessions');
    expect(hydratingEmptyHtml).not.toContain('No conversations yet');

    // 2. Failed /hello fallback -> hydratingRunnerIds cleared -> shows emptySessions
    const settledEmptyHtml = renderPanel({ hydratingRunnerIds: new Set() });
    expect(settledEmptyHtml).not.toContain('ah-sb-loading-hint');
    expect(settledEmptyHtml).toContain('No conversations yet');

    // 3. Offline runner never triggers syncing shimmer
    const offlineHtml = renderPanel({ runners: [wsOffline], onlineRunners: [], hydratingRunnerIds: new Set(['ws-off']) });
    expect(offlineHtml).not.toContain('ah-sb-loading-hint');
    expect(offlineHtml).toContain('No conversations yet');

    // 4. Already loaded sessions stay visible while another online runner is still hydrating
    const loadedHtml = renderPanel({
      runners: [wsA, wsB],
      onlineRunners: [wsA, wsB],
      sessions: [sessionA],
      hydratingRunnerIds: new Set(['ws-b']),
    });
    expect(loadedHtml).toContain('Loaded Session A');
    expect(loadedHtml).not.toContain('ah-sb-loading-hint');

    // 5. Archived and pinned tabs never trigger syncing shimmer
    const archivedHtml = renderPanel({ hydratingRunnerIds: new Set(['ws-b']) }, { sessionFilter: 'archived' });
    const pinnedHtml = renderPanel({ hydratingRunnerIds: new Set(['ws-b']) }, { sessionFilter: 'pinned' });
    expect(archivedHtml).not.toContain('ah-sb-loading-hint');
    expect(pinnedHtml).not.toContain('ah-sb-loading-hint');
  });
});
