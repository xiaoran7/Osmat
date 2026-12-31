/**
 * Regression tests for preserving the 'all' workstation filter in `buildAgentHubSidebarModel`
 * when only a single runner is listed.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';

function makeRunner(overrides: Partial<RemoteRunnerInfo> & { id: string }): RemoteRunnerInfo {
  return {
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['/work/a'],
    workspaceLabels: { '/work/a': 'Workstation A' },
    remoteFsSupported: true,
    candidates: [],
    ...overrides,
  };
}

function makeSession(
  overrides: Partial<RemoteSessionInfo> & { runnerId: string; hubSessionId: string },
): RemoteSessionInfo {
  return {
    providerSessionId: `prov-${overrides.hubSessionId}`,
    title: `Session ${overrides.hubSessionId}`,
    agent: 'codex',
    workspacePath: '/work/a',
    online: true,
    controlConnected: false,
    executionState: 'idle',
    hostGeneration: 'gen-1',
    lastActivityAtMs: 1_000,
    ...overrides,
  };
}

describe('buildAgentHubSidebarModel all-runner filter preservation', () => {
  it('keeps repeated workspace ids scoped to the reporting workstation', () => {
    const runners = ['east', 'west'].map(id => makeRunner({
      id,
      workspaceLabels: { 'ws-shared': `/work/${id}` },
      candidates: ['first', 'second'].map(providerSessionId => ({
        providerSessionId, workspacePath: 'ws-shared', title: providerSessionId, provider: 'codex',
      })),
    }));
    const model = buildAgentHubSidebarModel({
      runners, sessions: [], selectedRunnerId: 'all', selectedAgentId: 'all',
      searchQuery: '', pendingCountForSession: () => 0,
    });
    expect(model.items).toHaveLength(4);
    for (const item of model.items) {
      expect(item.workspaceLeaf).toBe(item.runnerId);
      expect(item.workspacePath).toBe(`/work/${item.runnerId}`);
    }
  });

  it('keeps online and offline/cached workstation sessions when only one runner is listed and selectedRunnerId is "all"', () => {
    const runnerA = makeRunner({ id: 'runner-a', deviceName: 'Office PC' });
    const onlineSession = makeSession({
      runnerId: 'runner-a',
      hubSessionId: 'hub-a',
      title: 'Online Session',
      workspacePath: '/work/a',
      online: true,
      lastActivityAtMs: 2_000,
    });
    const offlineCachedSession = makeSession({
      runnerId: 'runner-b',
      hubSessionId: 'hub-b',
      title: 'Offline Cached Session',
      workspacePath: '/work/b',
      online: false,
      lastActivityAtMs: 1_500,
    });

    const model = buildAgentHubSidebarModel({
      runners: [runnerA],
      sessions: [onlineSession, offlineCachedSession],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    expect(model.effectiveRunnerId).toBe('all');
    expect(model.activeRunner).toBeNull();
    expect(model.totalUnfilteredCount).toBe(2);
    expect(model.items.map((item) => item.hubSessionId)).toEqual(['hub-a', 'hub-b']);

    const cachedItem = model.items.find((item) => item.hubSessionId === 'hub-b');
    expect(cachedItem?.runnerId).toBe('runner-b');
    expect(cachedItem?.runnerLabel).toBe('runner-b');
    expect(cachedItem?.runnerOnline).toBe(false);
    expect(cachedItem?.workspacePath).toBe('/work/b');
  });

  it('drops sessions from other runners when an explicit single runner is selected', () => {
    const runnerA = makeRunner({ id: 'runner-a', deviceName: 'Office PC' });
    const sessionA = makeSession({ runnerId: 'runner-a', hubSessionId: 'hub-a', lastActivityAtMs: 2_000 });
    const sessionB = makeSession({
      runnerId: 'runner-b',
      hubSessionId: 'hub-b',
      workspacePath: '/work/b',
      online: false,
      lastActivityAtMs: 1_500,
    });

    const model = buildAgentHubSidebarModel({
      runners: [runnerA],
      sessions: [sessionA, sessionB],
      selectedRunnerId: 'runner-a',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    expect(model.effectiveRunnerId).toBe('runner-a');
    expect(model.activeRunner).toBe(runnerA);
    expect(model.items.map((item) => item.hubSessionId)).toEqual(['hub-a']);
  });

  it('falls back to the single listed runner and preserves activeRunner when selectedRunnerId is empty', () => {
    const runnerA = makeRunner({ id: 'runner-a', deviceName: 'Office PC' });
    const sessionA = makeSession({ runnerId: 'runner-a', hubSessionId: 'hub-a', lastActivityAtMs: 2_000 });
    const sessionB = makeSession({
      runnerId: 'runner-b',
      hubSessionId: 'hub-b',
      workspacePath: '/work/b',
      online: false,
      lastActivityAtMs: 1_500,
    });

    const model = buildAgentHubSidebarModel({
      runners: [runnerA],
      sessions: [sessionA, sessionB],
      selectedRunnerId: '',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    expect(model.effectiveRunnerId).toBe('runner-a');
    expect(model.activeRunner).toBe(runnerA);
    expect(model.items.map((item) => item.hubSessionId)).toEqual(['hub-a']);
  });

  it('keeps cached sessions visible when zero runners are listed', () => {
    const cachedA = makeSession({
      runnerId: 'runner-a',
      hubSessionId: 'hub-a',
      workspacePath: '/work/a',
      online: false,
      lastActivityAtMs: 2_000,
    });
    const cachedB = makeSession({
      runnerId: 'runner-b',
      hubSessionId: 'hub-b',
      workspacePath: '/work/b',
      online: false,
      lastActivityAtMs: 1_500,
    });

    const model = buildAgentHubSidebarModel({
      runners: [],
      sessions: [cachedA, cachedB],
      selectedRunnerId: 'all',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });

    expect(model.effectiveRunnerId).toBe('all');
    expect(model.activeRunner).toBeNull();
    expect(model.totalUnfilteredCount).toBe(2);
    expect(model.items.map((item) => item.hubSessionId)).toEqual(['hub-a', 'hub-b']);
  });
});
