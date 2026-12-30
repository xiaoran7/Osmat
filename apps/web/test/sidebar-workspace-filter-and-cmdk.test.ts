import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, WorkspaceDirectoryEntry } from '@osmat/protocol';
import { MESSAGES } from '../src/i18n/messages';
import '../src/i18n/registerModalMessages';
import {
  buildCommandPaletteItems,
  filterPaletteEntries,
  PALETTE_GROUP_ORDER,
} from '../src/components/commandPaletteItems';
import { SidebarFilterControls } from '../src/components/SidebarFilterControls';
import { buildAgentHubSidebarModel, deriveAgentHubSessionStatus, type AgentHubSidebarItem } from '../src/lib/agenthubSessionTree';
import { buildWorkspacePaletteEntries } from '../src/lib/commandPaletteWorkspaceEntries';
import {
  buildWorkspaceFilterOptions,
  canonicalWorkspaceKey,
  combineConversations,
  filterConversations,
  LOCAL_DEVICE,
  resolveCrossSessionSearchScope,
  shouldShowWorkspaceFilter,
} from '../src/lib/conversationList';
import type { OsmatProductStore } from '../src/types/product';

function makeLocalSession(overrides: Partial<PersistentChatSession> & { sessionId: string }): PersistentChatSession {
  const { sessionId, ...rest } = overrides;
  return {
    sessionId,
    title: `Local ${sessionId}`,
    createdAt: '2026-04-01T10:00:00.000Z',
    updatedAt: '2026-04-01T10:00:00.000Z',
    modelId: 'openai/gpt-4.1',
    harnessMode: 'auto',
    executionPlane: 'auto',
    workspacePath: '',
    workspaceLabel: '',
    ...rest,
  };
}

function makeRemoteItem(overrides: Partial<AgentHubSidebarItem> & { key: string; runnerId: string }): AgentHubSidebarItem {
  const { key, runnerId, ...rest } = overrides;
  return {
    kind: 'bound',
    key,
    runnerId,
    runnerLabel: runnerId,
    runnerOnline: true,
    title: `Remote ${key}`,
    agent: 'claude_code',
    normalizedAgent: 'claude',
    workspacePath: '',
    workspaceLeaf: '',
    lastActivityAtMs: Date.parse('2026-04-01T11:00:00.000Z'),
    status: deriveAgentHubSessionStatus({ executionState: 'idle', pendingCount: 0, isEn: true }),
    executionState: 'idle',
    controlConnected: false,
    desktopActive: false,
    subagents: [],
    pendingCount: 0,
    canOpen: true,
    ...rest,
  };
}

describe('canonicalWorkspaceKey & buildWorkspaceFilterOptions', () => {
  it('normalizes Windows and POSIX paths and excludes opaque ws-* IDs and dot paths', () => {
    expect(canonicalWorkspaceKey('D:\\Workspace\\Osmat\\')).toBe('d:/workspace/osmat');
    expect(canonicalWorkspaceKey('d:/workspace/osmat')).toBe('d:/workspace/osmat');
    expect(canonicalWorkspaceKey('D: Workspace/Osmat/')).toBe('d:/workspace/osmat');
    expect(canonicalWorkspaceKey('/home/demo/repos/Osmat///')).toBe('/home/demo/repos/Osmat');
    expect(canonicalWorkspaceKey('/home/demo/repos/osmat')).toBe('/home/demo/repos/osmat');
    expect(canonicalWorkspaceKey('')).toBe('');
    expect(canonicalWorkspaceKey('.')).toBe('');
    expect(canonicalWorkspaceKey('ws-Agent-Nexus-1a2b3c4d')).toBe('');
    expect(canonicalWorkspaceKey('ws-2026-04-01-new-chat')).toBe('');
  });

  it('merges equivalent paths, detects duplicate basenames, and preserves 0-count selected workspace', () => {
    const opts = buildWorkspaceFilterOptions(
      [
        { workspacePath: 'd:/workspace/osmat' },
        { workspacePath: 'D:\\Workspace\\Osmat\\' },
        { workspacePath: '/work/team-a/api' },
        { workspacePath: '/work/team-b/api/' },
        { workspacePath: 'ws-12345678' },
        { workspacePath: '' },
      ],
      '/missing/repo',
      true,
    );

    expect(opts[0]).toEqual({ id: 'all', label: 'All workspaces', count: 6 });
    const osmat = opts.find((o) => o.id === 'd:/workspace/osmat');
    expect(osmat).toMatchObject({
      label: 'Osmat',
      count: 2,
      displayPath: 'D:/Workspace/Osmat',
      duplicateLabel: false,
    });
    const apiA = opts.find((o) => o.id === '/work/team-a/api');
    const apiB = opts.find((o) => o.id === '/work/team-b/api');
    expect(apiA?.duplicateLabel).toBe(true);
    expect(apiB?.duplicateLabel).toBe(true);
    expect(opts.find((o) => o.id === '/missing/repo')).toMatchObject({
      label: 'repo',
      count: 0,
    });
  });

  it('keeps distinct POSIX ~/case, literal backslash, trailing-space, and UNC vs absolute paths separate', () => {
    expect(canonicalWorkspaceKey('~/Repo')).toBe('~/Repo');
    expect(canonicalWorkspaceKey('~/repo')).toBe('~/repo');
    expect(canonicalWorkspaceKey('~/Repo', 'linux')).toBe('~/Repo');
    expect(canonicalWorkspaceKey('~/repo', 'linux')).toBe('~/repo');
    expect(canonicalWorkspaceKey('~/Repo', 'win32')).toBe('~/repo');
    expect(canonicalWorkspaceKey('~/repo', 'win32')).toBe('~/repo');

    expect(canonicalWorkspaceKey('/work/example\\folder')).toBe('/work/example\\folder');
    expect(canonicalWorkspaceKey('/work/example/folder')).toBe('/work/example/folder');
    expect(canonicalWorkspaceKey('/work/repo ')).toBe('/work/repo ');
    expect(canonicalWorkspaceKey('/work/repo')).toBe('/work/repo');

    expect(canonicalWorkspaceKey('\\\\server\\share\\repo')).toBe('//server/share/repo');
    expect(canonicalWorkspaceKey('//server/share/repo')).toBe('//server/share/repo');
    expect(canonicalWorkspaceKey('/server/share/repo')).toBe('/server/share/repo');

    const opts = buildWorkspaceFilterOptions(
      [
        { workspacePath: '~/Repo' },
        { workspacePath: '~/repo' },
        { workspacePath: '/work/example\\folder' },
        { workspacePath: '/work/example/folder' },
        { workspacePath: '/work/repo ' },
        { workspacePath: '/work/repo' },
        { workspacePath: '\\\\server\\share\\repo' },
        { workspacePath: '/server/share/repo' },
      ],
      'all',
      true,
    );

    expect(opts[0]).toEqual({ id: 'all', label: 'All workspaces', count: 8 });
    expect(opts.slice(1).map((o) => o.id).sort()).toEqual([
      '//server/share/repo',
      '/server/share/repo',
      '/work/example/folder',
      '/work/example\\folder',
      '/work/repo',
      '/work/repo ',
      '~/Repo',
      '~/repo',
    ]);
    for (const opt of opts.slice(1)) {
      expect(opt.count).toBe(1);
    }
    expect(opts.find((o) => o.id === '~/Repo')?.duplicateLabel).toBe(true);
    expect(opts.find((o) => o.id === '~/repo')?.duplicateLabel).toBe(true);
    expect(opts.find((o) => o.id === '/work/repo ')?.duplicateLabel).toBe(true);
    expect(opts.find((o) => o.id === '/work/repo')?.duplicateLabel).toBe(true);
    expect(opts.find((o) => o.id === '/work/example\\folder')?.label).toBe('example\\folder');
  });
});

describe('dual-track filterConversations & resolveCrossSessionSearchScope', () => {
  it('keeps bound and discovered workspace identities intact through the sidebar model', () => {
    const paths = ['/work/api ', '/work/api', '/work/one\\two', '/work/one/two', '//server/share', '/server/share'];
    const { items } = buildAgentHubSidebarModel({
      runners: [{
        id: 'remote', online: true, hostGeneration: 'g1', remoteFsSupported: false,
        workspaces: ['ws-12345678'], workspaceLabels: { 'ws-12345678': paths[0]! },
        candidates: paths.slice(1).map((workspacePath, index) => ({
          workspacePath, provider: 'codex', providerSessionId: `candidate-${index}`, title: 'Example',
        })),
      }],
      sessions: [{
        runnerId: 'remote', hubSessionId: 'bound', agent: 'codex', title: 'Example',
        workspacePath: 'ws-12345678', online: true, executionState: 'idle',
        controlConnected: false, hostGeneration: 'g1',
      }],
      selectedRunnerId: 'all', selectedAgentId: 'all', searchQuery: '', pendingCountForSession: () => 0,
    });
    for (const path of paths) {
      const filtered = filterConversations(items, 'all', 'all', '', true, path, 'win32');
      expect(filtered.items.map(item => item.workspacePath)).toEqual([path]);
    }
  });

  it('merges untagged-platform Windows UNC case variants through sidebar model while keeping POSIX double-slash paths case-sensitive', () => {
    const { items: remoteItems } = buildAgentHubSidebarModel({
      runners: [{
        id: 'remote',
        online: true,
        hostGeneration: 'g1',
        remoteFsSupported: false,
        workspaces: ['ws-unc-upper'],
        workspaceLabels: { 'ws-unc-upper': '\\\\Server\\Share\\Repo' },
        candidates: [
          {
            workspacePath: '\\\\server\\share\\repo',
            provider: 'codex',
            providerSessionId: 'cand-unc-lower',
            title: 'UNC Lower Candidate',
          },
          {
            workspacePath: '//PosixHost/Share/Repo',
            provider: 'codex',
            providerSessionId: 'cand-posix-upper',
            title: 'POSIX Double Slash Upper',
          },
          {
            workspacePath: '//posixhost/share/repo',
            provider: 'codex',
            providerSessionId: 'cand-posix-lower',
            title: 'POSIX Double Slash Lower',
          },
        ],
      }],
      sessions: [{
        runnerId: 'remote',
        hubSessionId: 'bound-unc-upper',
        agent: 'codex',
        title: 'UNC Upper Bound',
        workspacePath: 'ws-unc-upper',
        online: true,
        executionState: 'idle',
        controlConnected: false,
        hostGeneration: 'g1',
      }],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    const merged = combineConversations(
      [
        makeLocalSession({
          sessionId: 'loc-unc',
          title: 'Local UNC Session',
          workspacePath: '\\\\server\\share\\repo',
          workspaceLabel: 'repo',
          agentId: 'osmat',
        }),
      ],
      remoteItems,
      undefined,
      undefined,
      undefined,
      true,
    );

    const allFiltered = filterConversations(merged, 'all', 'all', '', true, 'all', 'win32');
    expect(allFiltered.workspaceOptions.map((opt) => ({
      id: opt.id,
      count: opt.count,
      displayPath: opt.displayPath,
    }))).toEqual([
      { id: 'all', count: 5, displayPath: undefined },
      { id: '//server/share/repo', count: 3, displayPath: '//Server/Share/Repo' },
      { id: '//posixhost/share/repo', count: 1, displayPath: '//posixhost/share/repo' },
      { id: '//PosixHost/Share/Repo', count: 1, displayPath: '//PosixHost/Share/Repo' },
    ]);

    const uncFiltered = filterConversations(merged, 'all', 'all', '', true, '//server/share/repo', 'win32');
    expect(uncFiltered.items.map((item) => item.key).sort()).toEqual([
      'bound:remote:bound-unc-upper',
      'cand:remote:cand-unc-lower',
      'local:loc-unc',
    ]);
    const uncSearchScope = resolveCrossSessionSearchScope({
      device: 'all',
      selectedAgentId: 'all',
      selectedWorkspaceKey: '//server/share/repo',
      hostPlatform: 'win32',
      tabPool: merged,
    });
    expect(uncSearchScope.enabled).toBe(true);
    expect([...(uncSearchScope.allowedSessionIds ?? [])]).toEqual(['loc-unc']);

    const posixUpperFiltered = filterConversations(merged, 'all', 'all', '', true, '//PosixHost/Share/Repo', 'win32');
    expect(posixUpperFiltered.items.map((item) => item.key)).toEqual(['cand:remote:cand-posix-upper']);
    const posixLowerFiltered = filterConversations(merged, 'all', 'all', '', true, '//posixhost/share/repo', 'win32');
    expect(posixLowerFiltered.items.map((item) => item.key)).toEqual(['cand:remote:cand-posix-lower']);
  });

  const localSessions = [
    makeLocalSession({ sessionId: 'loc-osmat-1', title: 'Osmat Local Fix', workspacePath: 'D:\\Workspace\\Osmat', workspaceLabel: 'Osmat', agentId: 'osmat' }),
    makeLocalSession({ sessionId: 'loc-other-1', title: 'Other Repo', workspacePath: 'D:/Workspace/Other', workspaceLabel: 'Other', agentId: 'osmat' }),
    makeLocalSession({ sessionId: 'loc-empty', title: 'Scratchpad', workspacePath: '', workspaceLabel: '', agentId: 'osmat' }),
  ];
  const remoteItems = [
    makeRemoteItem({ key: 'rem-osmat-claude', runnerId: 'runner-1', title: 'Osmat Claude', agent: 'claude_code', normalizedAgent: 'claude', workspacePath: 'd:/workspace/osmat/' }),
    makeRemoteItem({ key: 'rem-other-codex', runnerId: 'runner-1', title: 'Other Codex', agent: 'codex', normalizedAgent: 'codex', workspacePath: 'D: Workspace/Other' }),
    makeRemoteItem({ key: 'rem-opaque', runnerId: 'runner-1', title: 'Opaque Temp', agent: 'codex', normalizedAgent: 'codex', workspacePath: 'ws-abcdef1234' }),
  ];
  const combined = combineConversations(localSessions, remoteItems, undefined, undefined, undefined, true);

  it('filters local and remote conversations together and recalculates agentOptions counts for active workspace', () => {
    const allResult = filterConversations(combined, 'all', 'all', '', true, 'all');
    expect(allResult.workspaceOptions.map((o) => [o.id, o.count])).toEqual([
      ['all', 6],
      ['d:/workspace/osmat', 2],
      ['d:/workspace/other', 2],
    ]);
    expect(allResult.agentOptions.find((o) => o.id === 'all')?.count).toBe(6);

    const osmatKey = canonicalWorkspaceKey('D:\\Workspace\\Osmat\\');
    const osmatResult = filterConversations(combined, 'all', 'all', '', true, osmatKey);
    expect(osmatResult.items.map((item) => item.key).sort()).toEqual(['local:loc-osmat-1', 'rem-osmat-claude']);
    expect(osmatResult.agentOptions).toEqual([
      { id: 'all', label: 'All agents', count: 2 },
      { id: 'claude', label: 'Claude Code', count: 1 },
      { id: 'osmat', label: 'Osmat', count: 1 },
    ]);

    const osmatClaude = filterConversations(combined, 'all', 'claude', '', true, 'd:/workspace/osmat');
    expect(osmatClaude.items.map((item) => item.key)).toEqual(['rem-osmat-claude']);
  });

  it('scopes cross-session search to local sessions matching active workspace, device, and agent', () => {
    const osmatScope = resolveCrossSessionSearchScope({
      device: 'all',
      selectedAgentId: 'all',
      selectedWorkspaceKey: canonicalWorkspaceKey('D:\\Workspace\\Osmat'),
      tabPool: combined,
    });
    expect(osmatScope.enabled).toBe(true);
    expect([...(osmatScope.allowedSessionIds ?? [])]).toEqual(['loc-osmat-1']);

    const mismatchAgentScope = resolveCrossSessionSearchScope({
      device: LOCAL_DEVICE,
      selectedAgentId: 'claude',
      selectedWorkspaceKey: 'd:/workspace/osmat',
      tabPool: combined,
    });
    expect(mismatchAgentScope).toEqual({ enabled: false, allowedSessionIds: null });
  });

  it('keeps list filtering and cross-session search scope aligned for mixed-platform ~/Repo workspaces', () => {
    const mixedCombined = combineConversations(
      [
        makeLocalSession({ sessionId: 'loc-home-repo', title: 'Win Local Repo', workspacePath: '~/Repo', workspaceLabel: 'Repo', agentId: 'osmat' }),
      ],
      [
        makeRemoteItem({ key: 'rem-home-repo', runnerId: 'runner-posix', title: 'POSIX Remote Repo', agent: 'claude_code', normalizedAgent: 'claude', workspacePath: '~/Repo' }),
      ],
      undefined,
      undefined,
      undefined,
      true,
    );

    const allFiltered = filterConversations(mixedCombined, 'all', 'all', '', true, 'all', 'win32');
    expect(allFiltered.workspaceOptions.map((opt) => ({ id: opt.id, count: opt.count, duplicateLabel: opt.duplicateLabel }))).toEqual([
      { id: 'all', count: 2, duplicateLabel: undefined },
      { id: '~/repo', count: 1, duplicateLabel: true },
      { id: '~/Repo', count: 1, duplicateLabel: true },
    ]);

    // Selecting the POSIX remote canonical option '~/Repo' must exclude the Windows local session in both list and search scope
    const remoteFiltered = filterConversations(mixedCombined, 'all', 'all', '', true, '~/Repo', 'win32');
    expect(remoteFiltered.items.map((item) => item.key)).toEqual(['rem-home-repo']);
    const remoteSearchScope = resolveCrossSessionSearchScope({
      device: 'all',
      selectedAgentId: 'all',
      selectedWorkspaceKey: '~/Repo',
      hostPlatform: 'win32',
      tabPool: mixedCombined,
    });
    expect(remoteSearchScope).toEqual({ enabled: false, allowedSessionIds: null });

    // Selecting the Windows local canonical option '~/repo' must include only the local session in both list and search scope
    const localFiltered = filterConversations(mixedCombined, 'all', 'all', '', true, '~/repo', 'win32');
    expect(localFiltered.items.map((item) => item.key)).toEqual(['local:loc-home-repo']);
    const localSearchScope = resolveCrossSessionSearchScope({
      device: 'all',
      selectedAgentId: 'all',
      selectedWorkspaceKey: '~/repo',
      hostPlatform: 'win32',
      tabPool: mixedCombined,
    });
    expect(localSearchScope.enabled).toBe(true);
    expect([...(localSearchScope.allowedSessionIds ?? [])]).toEqual(['loc-home-repo']);
  });

  it('preserves selected remote POSIX canonical key with count 0 instead of switching to local workspace when absent from tab pool', () => {
    const localOnlyPool = combineConversations(
      [
        makeLocalSession({ sessionId: 'loc-home-repo', title: 'Win Local Repo', workspacePath: '~/Repo', workspaceLabel: 'Repo', pinned: true, agentId: 'osmat' }),
        makeLocalSession({ sessionId: 'loc-slash-repo', title: 'Win Slash Repo', workspacePath: '/work/example/folder', workspaceLabel: 'folder', pinned: true, agentId: 'osmat' }),
        makeLocalSession({ sessionId: 'loc-plain-repo', title: 'Win Plain Repo', workspacePath: '/work/repo', workspaceLabel: 'repo', pinned: true, agentId: 'osmat' }),
      ],
      [],
      undefined,
      undefined,
      undefined,
      true,
    );

    // Remote POSIX '~/Repo' is temporarily absent (e.g. switched to Pinned/Archived tab): must stay 0-count '~/Repo', never match local '~/repo'
    const homeAbsent = filterConversations(localOnlyPool, 'all', 'all', '', true, '~/Repo', 'win32');
    expect(homeAbsent.items).toEqual([]);
    expect(homeAbsent.workspaceOptions.find((opt) => opt.id === '~/Repo')).toMatchObject({
      id: '~/Repo',
      label: 'Repo',
      count: 0,
      displayPath: '~/Repo',
      duplicateLabel: true,
    });
    expect(homeAbsent.workspaceOptions.find((opt) => opt.id === '~/repo')).toMatchObject({
      id: '~/repo',
      count: 1,
    });
    expect(shouldShowWorkspaceFilter(homeAbsent.workspaceOptions, '~/Repo')).toBe(true);
    expect(resolveCrossSessionSearchScope({
      device: 'all',
      selectedAgentId: 'all',
      selectedWorkspaceKey: '~/Repo',
      hostPlatform: 'win32',
      tabPool: localOnlyPool,
    })).toEqual({ enabled: false, allowedSessionIds: null });

    // POSIX remote keys with literal backslash or trailing space also stay intact on win32 hosts when absent
    const backslashAbsent = filterConversations(localOnlyPool, 'all', 'all', '', true, '/work/example\\folder', 'win32');
    expect(backslashAbsent.items).toEqual([]);
    expect(backslashAbsent.workspaceOptions.find((opt) => opt.id === '/work/example\\folder')).toMatchObject({
      id: '/work/example\\folder',
      label: 'example\\folder',
      count: 0,
      displayPath: '/work/example\\folder',
    });

    const trailingSpaceAbsent = filterConversations(localOnlyPool, 'all', 'all', '', true, '/work/repo ', 'win32');
    expect(trailingSpaceAbsent.items).toEqual([]);
    expect(trailingSpaceAbsent.workspaceOptions.find((opt) => opt.id === '/work/repo ')).toMatchObject({
      id: '/work/repo ',
      label: 'repo ',
      count: 0,
      displayPath: '/work/repo ',
      duplicateLabel: true,
    });
  });
});

describe('command palette workspaces group', () => {
  const workspaces: WorkspaceDirectoryEntry[] = [
    { id: 'w-osmat', label: 'Osmat', path: 'D:\\Workspace\\Osmat', gitBranch: 'main', gitRepoName: 'Osmat' },
    { id: 'w-bench', label: 'TrailBench', path: '/home/demo/work/TrailBench', gitBranch: 'feat/evals', gitRepoName: 'TrailBench' },
  ];

  it('places workspaces after models and before sessions while keeping models right after actions', () => {
    expect(PALETTE_GROUP_ORDER.indexOf('models')).toBe(PALETTE_GROUP_ORDER.indexOf('actions') + 1);
    expect(PALETTE_GROUP_ORDER.indexOf('workspaces')).toBeGreaterThan(PALETTE_GROUP_ORDER.indexOf('models'));
    expect(PALETTE_GROUP_ORDER.indexOf('workspaces')).toBeLessThan(PALETTE_GROUP_ORDER.indexOf('sessions'));
  });

  it('indexes store.workspaces with compact path keywords, git branch, current badge, and executes selectWorkspacePath', () => {
    const selectWorkspacePath = vi.fn().mockResolvedValue({ ok: true });
    const onClose = vi.fn();
    const onSwitchStage = vi.fn();

    const store = {
      workspaces,
      selectedWorkspacePath: 'd:/workspace/osmat/',
      activeSession: null,
      sessions: [],
      skills: [],
      models: [],
      checkpoints: [],
      settings: {},
      selectWorkspacePath,
      openContextSidebar: vi.fn(),
      openWelcome: vi.fn(),
      setStrengthProfile: vi.fn(),
      setCheckpointsModalOpen: vi.fn(),
      refreshBootstrap: vi.fn(),
      setSettingsOpen: vi.fn(),
      setFindInChatOpen: vi.fn(),
      setSelectedModelId: vi.fn(),
      selectSession: vi.fn(),
      setActivePage: vi.fn(),
      toggleSkill: vi.fn(),
    } as unknown as OsmatProductStore;

    const entries = buildCommandPaletteItems({
      store,
      resolvedTheme: 'light',
      isPlatformGateway: false,
      showMobileOnly: false,
      isEn: true,
      t: MESSAGES.en,
      onClose,
      onSwitchStage,
      onToggleQuickTheme: vi.fn(),
    });

    const wsEntries = entries.filter((entry) => entry.group === 'workspaces');
    expect(wsEntries).toHaveLength(2);
    expect(wsEntries[0]).toMatchObject({ id: 'ws-w-osmat', label: 'Osmat', badge: 'Current' });
    expect(wsEntries[1]).toMatchObject({ id: 'ws-w-bench', label: 'TrailBench', badge: 'feat/evals' });

    const byBranch = filterPaletteEntries(entries, 'feat/evals');
    expect(byBranch.map((entry) => entry.id)).toEqual(['ws-w-bench']);

    const byPath = filterPaletteEntries(entries, 'work/TrailBench');
    expect(byPath.map((entry) => entry.id)).toEqual(['ws-w-bench']);

    wsEntries[1]!.run();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSwitchStage).toHaveBeenCalledWith('local', { clearRemote: true });
    expect(selectWorkspacePath).toHaveBeenCalledWith('/home/demo/work/TrailBench');

    expect(buildWorkspacePaletteEntries({
      isPlatformGateway: true,
      workspaces,
      selectedWorkspacePath: '',
      labels: { currentBadge: 'Current' },
      onSelectWorkspace: vi.fn(),
    })).toEqual([]);
  });

  it('does not mislabel distinct POSIX or UNC workspaces with Current badge', () => {
    const distinctWorkspaces: WorkspaceDirectoryEntry[] = [
      { id: 'w-upper', label: 'Repo', path: '~/Repo', gitBranch: 'main' },
      { id: 'w-lower', label: 'repo', path: '~/repo', gitBranch: 'dev' },
      { id: 'w-bs', label: 'example\\folder', path: '/work/example\\folder', gitBranch: 'bs' },
      { id: 'w-slash', label: 'folder', path: '/work/example/folder', gitBranch: 'slash' },
      { id: 'w-space', label: 'repo ', path: '/work/repo ', gitBranch: 'space' },
      { id: 'w-plain', label: 'repo', path: '/work/repo', gitBranch: 'plain' },
      { id: 'w-unc', label: 'share-repo', path: '\\\\server\\share\\repo', gitBranch: 'unc' },
      { id: 'w-abs', label: 'abs-repo', path: '/server/share/repo', gitBranch: 'abs' },
    ];

    const homeEntries = buildWorkspacePaletteEntries({
      isPlatformGateway: false,
      workspaces: distinctWorkspaces,
      selectedWorkspacePath: '~/Repo',
      platform: 'linux',
      labels: { currentBadge: 'Current' },
      onSelectWorkspace: vi.fn(),
    });
    expect(homeEntries.find((e) => e.id === 'ws-w-upper')?.badge).toBe('Current');
    expect(homeEntries.find((e) => e.id === 'ws-w-lower')?.badge).toBe('dev');

    const backslashEntries = buildWorkspacePaletteEntries({
      isPlatformGateway: false,
      workspaces: distinctWorkspaces,
      selectedWorkspacePath: '/work/example\\folder',
      platform: 'linux',
      labels: { currentBadge: 'Current' },
      onSelectWorkspace: vi.fn(),
    });
    expect(backslashEntries.find((e) => e.id === 'ws-w-bs')?.badge).toBe('Current');
    expect(backslashEntries.find((e) => e.id === 'ws-w-slash')?.badge).toBe('slash');

    const spaceEntries = buildWorkspacePaletteEntries({
      isPlatformGateway: false,
      workspaces: distinctWorkspaces,
      selectedWorkspacePath: '/work/repo ',
      platform: 'linux',
      labels: { currentBadge: 'Current' },
      onSelectWorkspace: vi.fn(),
    });
    expect(spaceEntries.find((e) => e.id === 'ws-w-space')?.badge).toBe('Current');
    expect(spaceEntries.find((e) => e.id === 'ws-w-plain')?.badge).toBe('plain');

    const uncEntries = buildWorkspacePaletteEntries({
      isPlatformGateway: false,
      workspaces: distinctWorkspaces,
      selectedWorkspacePath: '\\\\server\\share\\repo',
      labels: { currentBadge: 'Current' },
      onSelectWorkspace: vi.fn(),
    });
    expect(uncEntries.find((e) => e.id === 'ws-w-unc')?.badge).toBe('Current');
    expect(uncEntries.find((e) => e.id === 'ws-w-abs')?.badge).toBe('abs');
  });
});

describe('SidebarFilterControls workspace select visibility', () => {
  const baseProps = {
    isEn: true,
    device: 'all',
    deviceCount: 1,
    hasSeparateLocal: false,
    sortedRunners: [],
    runnerLabels: new Map<string, string>(),
    selectedAgentId: 'all',
    agentOptions: [{ id: 'all', label: 'All agents', count: 1 }],
    searchQuery: '',
    searchShortcutTitle: 'Ctrl+K',
    searchInputRef: { current: null },
    onChangeDevice: vi.fn(),
    onChangeAgent: vi.fn(),
    onChangeWorkspace: vi.fn(),
    onOpenSearch: vi.fn(),
    onClearSearch: vi.fn(),
  };

  it('hides workspace select when fewer than 2 distinct workspaces exist and none is selected', () => {
    const html = renderToStaticMarkup(createElement(SidebarFilterControls, {
      ...baseProps,
      selectedWorkspaceKey: 'all',
      workspaceOptions: [
        { id: 'all', label: 'All workspaces', count: 2 },
        { id: 'd:/workspace/osmat', label: 'Osmat', count: 2 },
      ],
    }));
    expect(html).not.toContain('ah-sb-workspace-select');
  });

  it('renders workspace select when 2+ distinct workspaces exist or a specific workspace is selected', () => {
    const twoWsHtml = renderToStaticMarkup(createElement(SidebarFilterControls, {
      ...baseProps,
      selectedWorkspaceKey: 'all',
      workspaceOptions: [
        { id: 'all', label: 'All workspaces', count: 3 },
        { id: 'd:/workspace/osmat', label: 'Osmat', count: 2 },
        { id: 'd:/workspace/other', label: 'Other', count: 1 },
      ],
    }));
    expect(twoWsHtml).toContain('ah-sb-workspace-select');
    expect(twoWsHtml).toContain('Filter by workspace');

    const activeSingleHtml = renderToStaticMarkup(createElement(SidebarFilterControls, {
      ...baseProps,
      selectedWorkspaceKey: 'd:/workspace/osmat',
      workspaceOptions: [
        { id: 'all', label: 'All workspaces', count: 0 },
        { id: 'd:/workspace/osmat', label: 'Osmat', count: 0 },
      ],
    }));
    expect(activeSingleHtml).toContain('ah-sb-workspace-select');
  });

  it('renders workspace select when 1 named workspace coexists with an unassigned/scratchpad session', () => {
    const mixedSessions = combineConversations(
      [
        makeLocalSession({ sessionId: 'loc-named', title: 'Named Repo', workspacePath: '/work/osmat', workspaceLabel: 'osmat' }),
        makeLocalSession({ sessionId: 'loc-scratch', title: 'Scratchpad', workspacePath: '', workspaceLabel: '' }),
      ],
      [],
      undefined,
      undefined,
      undefined,
      true,
    );
    const filtered = filterConversations(mixedSessions, 'all', 'all', '', true, 'all');
    expect(filtered.workspaceOptions).toEqual([
      { id: 'all', label: 'All workspaces', count: 2 },
      { id: '/work/osmat', label: 'osmat', count: 1, displayPath: '/work/osmat', duplicateLabel: false },
    ]);
    expect(shouldShowWorkspaceFilter(filtered.workspaceOptions, 'all')).toBe(true);

    const html = renderToStaticMarkup(createElement(SidebarFilterControls, {
      ...baseProps,
      selectedWorkspaceKey: 'all',
      workspaceOptions: filtered.workspaceOptions,
    }));
    expect(html).toContain('ah-sb-workspace-select');
    expect(html).toContain('Filter by workspace');
  });
});
