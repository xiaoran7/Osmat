/**
 * Local-Direct Complete Discovery & Workspace Merge Tests (`local-runner-workspace-merge.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import {
  buildWorkspacePathToIdMap,
  canonicalWorkspacePathKey,
  mergeDiscoveryCandidates,
  mergeRunnerWorkspaces,
  normalizePathSlashes,
  resolvePreferredWorkspacePath,
  runnerWorkspaceId,
} from '../src/local-runner-merge.js';

describe('local-direct complete discovery & workspace merge', () => {
  it('drops deleted cloud candidates on complete empty discovery, keeps them on partial discovery, and merges local workspaces', async () => {
    let localPartial = false;
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port: 4200, deviceId: 'dev_1', hostGeneration: 'gen-1' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {
        getSettings: () => ({ defaultModelId: '' }),
        listSessionSummaries: () => [],
        getActiveRun: () => undefined,
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/api/status') {
          return Response.json({ result: { host_generation: 'gen-1', workspaces: ['D:/work/alpha', 'D:/work/new'] } });
        }
        if (path === '/api/snapshot') return Response.json({ result: { cursor: 1, sessions: [] } });
        if (path === '/api/discover') {
          return Response.json({ result: { candidates: [], has_more: localPartial, truncated: false, available_agents: [] } });
        }
        return Response.json({});
      },
    });
    const cloudWs = 'ws-alpha-0123456789abcdef';
    const cloudHelloBody = {
      ok: true,
      hello: {
        workspaces: [cloudWs],
        workspace_labels: { [cloudWs]: 'D:\\work\\alpha\\' },
        discovery: { candidates: [{ provider: 'codex', provider_session_id: 'deleted-1', title: 'Deleted', last_activity_at_ms: 1000 }] },
      },
    };
    const completeHello = await client.enrichRemoteRunnerHelloResponse('dev_1', 200, cloudHelloBody, []);
    const completeObj = completeHello.body.hello as Record<string, unknown>;
    expect((completeObj.discovery as Record<string, unknown>).candidates).toEqual([]);
    expect(completeObj.workspaces).toHaveLength(2);
    expect((completeObj.workspaces as string[])[0]).toBe(cloudWs);
    const sessionsRes = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: 'dev_1', online: true, hello: { workspaces: [cloudWs], workspace_labels: { [cloudWs]: 'D:\\work\\alpha\\' } } }],
      sessions: [],
    }, 'catalog');
    const runnerHello = ((sessionsRes.body.runners as Array<Record<string, unknown>>)[0]!.hello) as Record<string, unknown>;
    expect(runnerHello.workspaces).toHaveLength(2);
    expect((runnerHello.workspaces as string[])[0]).toBe(cloudWs);
    localPartial = true;
    client.invalidateAccountCaches();
    const partialHello = await client.enrichRemoteRunnerHelloResponse('dev_1', 200, cloudHelloBody, []);
    expect(((partialHello.body.hello as Record<string, unknown>).discovery as Record<string, unknown>).candidates).toHaveLength(1);
  });

  it('retains cloud metadata for surviving IDs when localComplete=true and deduplicates canonical workspace paths', () => {
    const cloud = [
      { provider_session_id: 'Codex_Keep', workspace_path: 'ws-alpha-0123456789abcdef', title: 'Keep', last_activity_at_ms: 2000 },
      { provider_session_id: 'deleted-1', title: 'Deleted', last_activity_at_ms: 1000 },
    ];
    const local = [{ provider_session_id: 'codex_keep', workspace_path: 'D:/work/alpha', last_activity_at_ms: 1500 }];
    const complete = mergeDiscoveryCandidates(cloud, local, [], new Map(), true);
    expect(complete).toHaveLength(1);
    expect(complete[0]).toMatchObject({ provider_session_id: 'Codex_Keep', workspace_path: 'ws-alpha-0123456789abcdef', title: 'Keep' });
    expect(mergeDiscoveryCandidates(cloud, local, [], new Map(), false)).toHaveLength(2);

    const ws = mergeRunnerWorkspaces(
      ['ws-alpha-0123456789abcdef'],
      { 'ws-alpha-0123456789abcdef': 'D:\\work\\alpha\\' },
      ['ws-alpha-fedcba9876543210', 'ws-new-1111111111111111'],
      { 'ws-alpha-fedcba9876543210': 'd:/work/alpha', 'ws-new-1111111111111111': 'D:/work/new' },
    );
    expect(ws.workspaces).toEqual(['ws-alpha-0123456789abcdef', 'ws-new-1111111111111111']);
    expect(ws.workspaceLabels).toEqual({
      'ws-alpha-0123456789abcdef': 'D:\\work\\alpha\\',
      'ws-new-1111111111111111': 'D:/work/new',
    });
  });

  it('does not let orphan cloud workspace_labels block newly authorized local workspaces or leak stale labels', () => {
    const wsWhenCloudEmpty = mergeRunnerWorkspaces(
      [],
      { 'ws-stale-0123456789abcdef': '/project/new' },
      ['ws-fresh-fedcba9876543210'],
      { 'ws-fresh-fedcba9876543210': '/project/new' },
    );
    expect(wsWhenCloudEmpty.workspaces).toEqual(['ws-fresh-fedcba9876543210']);
    expect(wsWhenCloudEmpty.workspaceLabels).toEqual({
      'ws-fresh-fedcba9876543210': '/project/new',
    });

    const wsWithActiveAndOrphan = mergeRunnerWorkspaces(
      ['ws-active-0123456789abcdef'],
      {
        'ws-active-0123456789abcdef': '/project/existing',
        'ws-stale-0000000000000000': '/project/new',
      },
      ['ws-dup-1111111111111111', 'ws-fresh-2222222222222222'],
      {
        'ws-dup-1111111111111111': '/project/existing/',
        'ws-fresh-2222222222222222': '/project/new',
      },
    );
    expect(wsWithActiveAndOrphan.workspaces).toEqual([
      'ws-active-0123456789abcdef',
      'ws-fresh-2222222222222222',
    ]);
    expect(wsWithActiveAndOrphan.workspaceLabels).toEqual({
      'ws-active-0123456789abcdef': '/project/existing',
      'ws-fresh-2222222222222222': '/project/new',
    });
  });

  it('hydrates local catalog and maps ws-* IDs when another workstation exists in baseRunners', async () => {
    let statusCalls = 0;
    let discoverCalls = 0;
    const expectedWsId = runnerWorkspaceId('/work/proj');
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port: 4200, deviceId: 'dev_local', deviceName: 'Local PC', hostGeneration: 'gen-1' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {
        getSettings: () => ({ defaultModelId: '' }),
        listSessionSummaries: () => [],
        getActiveRun: () => undefined,
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/api/status') {
          statusCalls += 1;
          return Response.json({ result: { host_generation: 'gen-1', workspaces: ['/work/proj'] } });
        }
        if (path === '/api/snapshot') {
          return Response.json({
            result: {
              cursor: 2,
              sessions: [{
                hub_session_id: 'hub-local-1',
                provider: 'codex',
                provider_session_id: 'codex-1',
                workspace_path: '/work/proj',
                execution_state: 'idle',
                control_connected: false,
              }],
            },
          });
        }
        if (path === '/api/discover') {
          discoverCalls += 1;
          return Response.json({
            result: {
              candidates: [],
              available_agents: [{ id: 'codex', label: 'Codex', available: true }],
            },
          });
        }
        return Response.json({});
      },
    });
    const fetchLiveSpy = vi.spyOn(client, 'fetchLiveSnapshot');

    const res = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: 'dev_other', online: true, hello: { workspaces: [] } }],
      sessions: [],
    }, false);

    expect(fetchLiveSpy).toHaveBeenCalledTimes(1);
    expect(statusCalls).toBe(1);
    expect(discoverCalls).toBe(1);
    const runners = res.body.runners as Array<Record<string, unknown>>;
    expect(runners).toHaveLength(2);
    expect(runners[0]?.runner_id).toBe('dev_local');
    const localHello = runners[0]?.hello as Record<string, unknown>;
    expect(localHello.workspaces).toEqual([expectedWsId]);
    expect(localHello.workspace_labels).toEqual({ [expectedWsId]: '/work/proj' });
    expect(localHello.available_agents).toEqual([{ id: 'codex', label: 'Codex', available: true }]);
    const sessions = res.body.sessions as Array<Record<string, unknown>>;
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.workspace_path).toBe(expectedWsId);
    expect((sessions[0]?.binding as Record<string, unknown>)?.workspace_path).toBe(expectedWsId);
  });

  it('ignores cachedLiveSnap past the 2000ms TTL so revoked workspaces and stale agents do not resurface', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-25T00:00:00.000Z'));
      let discoverCalls = 0;
      const revokedWs = 'ws-revoked-0000000000000000';
      const currentWs = 'ws-current-1111111111111111';
      const client = new LocalOsmatRunnerDirectClient({
        runnerSidecar: {
          getStatus: async () => ({ running: true, port: 4200, deviceId: 'dev_local', deviceName: 'Local PC', hostGeneration: 'gen-1' }),
          getCandidateLocalWebTokens: () => [],
        } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
        productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
        fetchImpl: async (url) => {
          const path = new URL(String(url)).pathname;
          if (path === '/api/status') {
            return Response.json({ result: { host_generation: 'gen-1', workspaces: [revokedWs] } });
          }
          if (path === '/api/snapshot') {
            return Response.json({ result: { cursor: 1, sessions: [] } });
          }
          if (path === '/api/discover') {
            discoverCalls += 1;
            return Response.json({
              result: {
                candidates: [],
                available_agents: [{ id: 'stale_agent', label: 'Stale', available: true }],
              },
            });
          }
          return Response.json({});
        },
      });

      const primed = await client.fetchLiveSnapshot();
      expect(primed?.workspaces).toEqual([revokedWs]);
      expect(discoverCalls).toBe(1);

      vi.advanceTimersByTime(2_000);
      const res = await client.enrichRemoteSessionsResponse(200, {
        ok: true,
        runners: [{
          runner_id: 'dev_local',
          online: true,
          hello: {
            workspaces: [currentWs],
            workspace_labels: { [currentWs]: '/work/current' },
            available_agents: [{ id: 'cloud_agent', label: 'Cloud', available: true }],
          },
        }],
        sessions: [],
      }, false);

      expect(discoverCalls).toBe(1);
      const runnerHello = ((res.body.runners as Array<Record<string, unknown>>)[0]?.hello) as Record<string, unknown>;
      expect(runnerHello.workspaces).toEqual([currentWs]);
      expect(runnerHello.available_agents).toEqual([{ id: 'cloud_agent', label: 'Cloud', available: true }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('strips Windows verbatim prefixes for path normalization, ws-* lookup, and workspace deduplication', () => {
    const verbatimBackslash = '\\\\?\\D:\\WorkSpace\\Project';
    const verbatimSlash = '//?/D:/WorkSpace/Project';
    const plain = 'D:\\WorkSpace\\Project';

    expect(normalizePathSlashes(verbatimBackslash)).toBe('D:/WorkSpace/Project');
    expect(normalizePathSlashes(verbatimSlash)).toBe('D:/WorkSpace/Project');
    expect(canonicalWorkspacePathKey(plain)).toBe('d:/workspace/project');
    expect(canonicalWorkspacePathKey(verbatimBackslash)).toBe('d:/workspace/project');
    expect(canonicalWorkspacePathKey(verbatimSlash)).toBe('d:/workspace/project');

    const wsId = 'ws-project-0123456789abcdef';
    const pathToWsId = buildWorkspacePathToIdMap({ [wsId]: plain });
    expect(resolvePreferredWorkspacePath(undefined, verbatimBackslash, pathToWsId)).toBe(wsId);
    expect(resolvePreferredWorkspacePath(undefined, verbatimSlash, pathToWsId)).toBe(wsId);

    const merged = mergeRunnerWorkspaces(
      [wsId],
      { [wsId]: plain },
      ['ws-project-fedcba9876543210', 'ws-project-aaaaaaaaaaaaaaaa'],
      {
        'ws-project-fedcba9876543210': verbatimBackslash,
        'ws-project-aaaaaaaaaaaaaaaa': verbatimSlash,
      },
    );
    expect(merged.workspaces).toEqual([wsId]);
    expect(merged.workspaceLabels).toEqual({ [wsId]: plain });
  });
});
