import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  countPendingInterventionsForSession,
  lookupPendingCount,
  stabilizePendingCounts,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubFsm';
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
  it('deduplicates bound sessions deterministically independent of activeTarget', () => {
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

    const baseParams = {
      runners,
      sessions: [olderDup, newerDup, otherWs],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: true,
    };

    const mNone = buildAgentHubSidebarModel(baseParams);
    const mOldActive = buildAgentHubSidebarModel({
      ...baseParams,
      activeTarget: { runnerId: 'ws-a', hubSessionId: 'hub-old' },
    });
    const mOtherActive = buildAgentHubSidebarModel({
      ...baseParams,
      activeTarget: { runnerId: 'ws-b', hubSessionId: 'hub-b' },
    });

    expect(mNone.items).toHaveLength(2);
    expect(mNone.items.map((item) => item.hubSessionId)).toEqual(['hub-new', 'hub-b']);
    expect(mOldActive.items.map((item) => item.hubSessionId)).toEqual(['hub-new', 'hub-b']);
    expect(mOtherActive.items.map((item) => item.hubSessionId)).toEqual(['hub-new', 'hub-b']);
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
      createdAtMs: 100,
    };
    const questionWildcard: GlobalRemoteQuestion = {
      questionId: 'q1',
      runnerId: '',
      hubSessionId: 'hub-b',
      turnId: 't1',
      prompt: 'Continue?',
      createdAtMs: 101,
    };

    const empty = new Map<string, number>();
    const map1 = stabilizePendingCounts(empty, [approvalA], [questionWildcard]);
    // Re-running with freshly allocated arrays containing identical counts returns same Map reference
    const map2 = stabilizePendingCounts(map1, [{ ...approvalA }], [{ ...questionWildcard }]);
    expect(map2).toBe(map1);
    expect(lookupPendingCount(map2, 'ws-b', 'hub-b')).toBe(
      countPendingInterventionsForSession([approvalA], [questionWildcard], 'ws-b', 'hub-b'),
    );
    expect(lookupPendingCount(map2, 'ws-b', 'hub-b')).toBe(2);
    expect(lookupPendingCount(map2, 'ws-a', 'hub-a')).toBe(0);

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
});
