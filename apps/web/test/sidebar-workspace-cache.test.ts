import { describe, expect, it } from 'vitest';
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';

function makeRunner(overrides: Partial<RemoteRunnerInfo> & { id: string }): RemoteRunnerInfo {
  return {
    online: true,
    hostGeneration: 'gen-1',
    workspaces: [],
    workspaceLabels: {},
    remoteFsSupported: true,
    candidates: [],
    ...overrides,
  };
}

function makeBoundSession(
  overrides: Partial<RemoteSessionInfo> & { runnerId: string; hubSessionId: string; workspacePath: string },
): RemoteSessionInfo {
  return {
    title: overrides.hubSessionId,
    agent: 'codex',
    online: true,
    controlConnected: false,
    executionState: 'idle',
    hostGeneration: 'gen-1',
    ...overrides,
  };
}

describe('buildAgentHubSidebarModel shared per-runner workspace normalization cache', () => {
  it('isolates identical opaque ws-* IDs mapped to different workspaceLabels across runners', () => {
    const sharedWsId = 'ws-shared-0123456789abcdef';
    const runnerA = makeRunner({
      id: 'runner-a',
      deviceName: 'Win-A',
      workspaces: [sharedWsId],
      workspaceLabels: { [sharedWsId]: 'D:\\Workspaces\\AlphaRepo' },
      candidates: [
        {
          provider: 'codex',
          providerSessionId: 'cand-a-1',
          workspacePath: sharedWsId,
          title: 'Cand A',
          lastActivityAtMs: 100,
        },
      ],
    });
    const runnerB = makeRunner({
      id: 'runner-b',
      deviceName: 'Linux-B',
      workspaces: [sharedWsId],
      workspaceLabels: { [sharedWsId]: '/srv/projects/BetaRepo' },
      candidates: [
        {
          provider: 'codex',
          providerSessionId: 'cand-b-1',
          workspacePath: sharedWsId,
          title: 'Cand B',
          lastActivityAtMs: 90,
        },
      ],
    });
    const sessions: RemoteSessionInfo[] = [
      makeBoundSession({
        runnerId: 'runner-a',
        hubSessionId: 'hub-a-1',
        providerSessionId: 'prov-a-1',
        workspacePath: sharedWsId,
        lastActivityAtMs: 200,
      }),
      makeBoundSession({
        runnerId: 'runner-b',
        hubSessionId: 'hub-b-1',
        providerSessionId: 'prov-b-1',
        workspacePath: sharedWsId,
        lastActivityAtMs: 190,
      }),
    ];

    const model = buildAgentHubSidebarModel({
      runners: [runnerA, runnerB],
      sessions,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    const byKey = new Map(model.items.map((item) => [item.key, item]));
    expect(byKey.get('bound:runner-a:hub-a-1')).toMatchObject({
      workspacePath: 'D:/Workspaces/AlphaRepo',
      workspaceKey: 'd:/workspaces/alpharepo',
      workspaceLeaf: 'AlphaRepo',
    });
    expect(byKey.get('cand:runner-a:cand-a-1')).toMatchObject({
      workspacePath: 'D:/Workspaces/AlphaRepo',
      workspaceKey: 'd:/workspaces/alpharepo',
      workspaceLeaf: 'AlphaRepo',
    });
    expect(byKey.get('bound:runner-b:hub-b-1')).toMatchObject({
      workspacePath: '/srv/projects/BetaRepo',
      workspaceKey: '/srv/projects/BetaRepo',
      workspaceLeaf: 'BetaRepo',
    });
    expect(byKey.get('cand:runner-b:cand-b-1')).toMatchObject({
      workspacePath: '/srv/projects/BetaRepo',
      workspaceKey: '/srv/projects/BetaRepo',
      workspaceLeaf: 'BetaRepo',
    });
  });

  it('resolves bound sessions cleanly when their runnerId is absent from runners', () => {
    const opaqueId = 'ws-orphan-0123456789abcdef';
    const knownRunner = makeRunner({
      id: 'runner-known',
      workspaceLabels: { [opaqueId]: '/should/not/bleed' },
    });
    const sessions: RemoteSessionInfo[] = [
      makeBoundSession({
        runnerId: 'runner-missing',
        hubSessionId: 'hub-miss-1',
        workspacePath: 'C:\\Users\\Tanner\\Projects\\Osmat\\',
        lastActivityAtMs: 300,
      }),
      makeBoundSession({
        runnerId: 'runner-missing',
        hubSessionId: 'hub-miss-2',
        workspacePath: opaqueId,
        lastActivityAtMs: 200,
      }),
    ];

    const model = buildAgentHubSidebarModel({
      runners: [knownRunner],
      sessions,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    const byKey = new Map(model.items.map((item) => [item.key, item]));
    expect(byKey.get('bound:runner-missing:hub-miss-1')).toMatchObject({
      runnerLabel: 'runner-missing',
      workspacePath: 'C:/Users/Tanner/Projects/Osmat',
      workspaceKey: 'c:/users/tanner/projects/osmat',
      workspaceLeaf: 'Osmat',
    });
    expect(byKey.get('bound:runner-missing:hub-miss-2')).toMatchObject({
      workspacePath: opaqueId,
      workspaceKey: undefined,
      workspaceLeaf: '默认目录',
    });
  });

  it('preserves Windows UNC paths and POSIX case-sensitive paths across bound and candidate items', () => {
    const uncPath = '\\\\FileServer\\TeamShare\\AppCore\\';
    const posixUpper = '/srv/Workspaces/Repo/';
    const posixLower = '/srv/Workspaces/repo/';

    const runner = makeRunner({
      id: 'runner-mixed',
      candidates: [
        {
          provider: 'codex',
          providerSessionId: 'cand-unc',
          workspacePath: uncPath,
          title: 'UNC Cand',
          lastActivityAtMs: 120,
        },
        {
          provider: 'codex',
          providerSessionId: 'cand-upper',
          workspacePath: posixUpper,
          title: 'Upper Cand',
          lastActivityAtMs: 110,
        },
        {
          provider: 'codex',
          providerSessionId: 'cand-lower',
          workspacePath: posixLower,
          title: 'Lower Cand',
          lastActivityAtMs: 100,
        },
      ],
    });

    const sessions: RemoteSessionInfo[] = [
      makeBoundSession({
        runnerId: 'runner-mixed',
        hubSessionId: 'hub-unc',
        providerSessionId: 'prov-unc',
        workspacePath: uncPath,
        lastActivityAtMs: 320,
      }),
      makeBoundSession({
        runnerId: 'runner-mixed',
        hubSessionId: 'hub-upper',
        providerSessionId: 'prov-upper',
        workspacePath: posixUpper,
        lastActivityAtMs: 310,
      }),
      makeBoundSession({
        runnerId: 'runner-mixed',
        hubSessionId: 'hub-lower',
        providerSessionId: 'prov-lower',
        workspacePath: posixLower,
        lastActivityAtMs: 300,
      }),
    ];

    const model = buildAgentHubSidebarModel({
      runners: [runner],
      sessions,
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    const byKey = new Map(model.items.map((item) => [item.key, item]));
    const pickWs = (key: string) => {
      const item = byKey.get(key)!;
      return {
        workspacePath: item.workspacePath,
        workspaceKey: item.workspaceKey,
        workspaceLeaf: item.workspaceLeaf,
      };
    };

    expect(pickWs('bound:runner-mixed:hub-unc')).toEqual({
      workspacePath: '//FileServer/TeamShare/AppCore',
      workspaceKey: '//fileserver/teamshare/appcore',
      workspaceLeaf: 'AppCore',
    });
    expect(pickWs('cand:runner-mixed:cand-unc')).toEqual(pickWs('bound:runner-mixed:hub-unc'));

    expect(pickWs('bound:runner-mixed:hub-upper')).toEqual({
      workspacePath: '/srv/Workspaces/Repo',
      workspaceKey: '/srv/Workspaces/Repo',
      workspaceLeaf: 'Repo',
    });
    expect(pickWs('cand:runner-mixed:cand-upper')).toEqual(pickWs('bound:runner-mixed:hub-upper'));

    expect(pickWs('bound:runner-mixed:hub-lower')).toEqual({
      workspacePath: '/srv/Workspaces/repo',
      workspaceKey: '/srv/Workspaces/repo',
      workspaceLeaf: 'repo',
    });
    expect(pickWs('cand:runner-mixed:cand-lower')).toEqual(pickWs('bound:runner-mixed:hub-lower'));
    expect(pickWs('bound:runner-mixed:hub-upper').workspaceKey).not.toBe(
      pickWs('bound:runner-mixed:hub-lower').workspaceKey,
    );
  });

  it('keeps cache call-scoped so updated workspaceLabels on subsequent snapshots are reflected immediately', () => {
    const wsId = 'ws-mutable-0123456789abcdef';
    const session = makeBoundSession({
      runnerId: 'runner-1',
      hubSessionId: 'hub-1',
      workspacePath: wsId,
    });

    const first = buildAgentHubSidebarModel({
      runners: [makeRunner({ id: 'runner-1', workspaceLabels: { [wsId]: '/srv/OldName' } })],
      sessions: [session],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });
    const second = buildAgentHubSidebarModel({
      runners: [makeRunner({ id: 'runner-1', workspaceLabels: { [wsId]: '/srv/NewName' } })],
      sessions: [session],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    expect(first.items[0]).toMatchObject({
      workspacePath: '/srv/OldName',
      workspaceKey: '/srv/OldName',
      workspaceLeaf: 'OldName',
    });
    expect(second.items[0]).toMatchObject({
      workspacePath: '/srv/NewName',
      workspaceKey: '/srv/NewName',
      workspaceLeaf: 'NewName',
    });
  });
});
