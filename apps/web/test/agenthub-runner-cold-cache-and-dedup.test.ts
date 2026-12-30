/**
 * Behavioral regressions for:
 * 1. Cold-cache runner sanitization (>60s clears `online` and `controlConnected`, <=60s preserves)
 * 2. `selectOnlineRunners` gating on `!fromCache && networkOnline`
 * 3. `parseRemoteSessionsSnapshotData` runner deduplication by `runner.id` with priority & metadata merge
 * 4. `fetchRemoteSessionsSnapshot` `osmat_refresh=1` query parameter propagation
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchRemoteSessionsSnapshot,
  parseRemoteSessionsSnapshotData,
} from '../src/lib/agenthubRemoteClient';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteFold';
import {
  sanitizeColdCachedRunners as reExportedSanitizeColdCachedRunners,
  selectOnlineRunners as reExportedSelectOnlineRunners,
} from '../src/state/agentHubDiff';
import {
  COLD_CACHE_LIVE_BADGE_TTL_MS,
  sanitizeColdCachedRunners,
  selectOnlineRunners,
} from '../src/state/agentHubRunnerSanitize';

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    online: true,
    controlConnected: true,
    hostGeneration: 'gen-1',
    deviceName: 'workstation-a',
    workspaces: ['ws-1'],
    workspaceLabels: { 'ws-1': 'Osmat' },
    remoteFsSupported: true,
    hasFullDiscovery: true,
    candidates: [
      {
        providerSessionId: 'cand-1',
        agent: 'codex',
        workspacePath: 'ws-1',
        title: 'Task 1',
        executionState: 'running',
        desktopActive: true,
      },
    ],
    ...overrides,
  };
}

describe('cold-cache runner sanitization and onlineRunners selector', () => {
  it('clears online, controlConnected, hasFullDiscovery, and candidate live states when cache age > 60s', () => {
    const cachedAt = 100_000;
    const nowMs = cachedAt + 10 * 60_000;
    const input = [makeRunner()];

    const sanitized = sanitizeColdCachedRunners(cachedAt, input, nowMs);
    expect(reExportedSanitizeColdCachedRunners).toBe(sanitizeColdCachedRunners);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]).toMatchObject({
      id: 'runner-1',
      online: false,
      controlConnected: false,
      hasFullDiscovery: false,
    });
    expect(sanitized[0]?.candidates[0]?.executionState).toBeUndefined();
    expect(sanitized[0]?.candidates[0]?.desktopActive).toBeUndefined();

    // Missing cachedAt is also treated as stale cold cache
    const noTimestamp = sanitizeColdCachedRunners(undefined, input, nowMs);
    expect(noTimestamp[0]?.online).toBe(false);
    expect(noTimestamp[0]?.controlConnected).toBe(false);
  });

  it('preserves online and controlConnected when cache age <= 60s', () => {
    const cachedAt = 100_000;
    const input = [makeRunner()];
    const warm = sanitizeColdCachedRunners(cachedAt, input, cachedAt + COLD_CACHE_LIVE_BADGE_TTL_MS);
    expect(warm[0]?.online).toBe(true);
    expect(warm[0]?.controlConnected).toBe(true);
    expect(warm[0]?.hasFullDiscovery).toBe(true);
  });

  it('gates selectOnlineRunners on !fromCache && networkOnline', () => {
    expect(reExportedSelectOnlineRunners).toBe(selectOnlineRunners);
    const runners = [
      makeRunner({ id: 'r-on', online: true }),
      makeRunner({ id: 'r-off', online: false }),
    ];
    expect(selectOnlineRunners(runners, true, true)).toEqual([]);
    expect(selectOnlineRunners(runners, false, false)).toEqual([]);
    expect(selectOnlineRunners(runners, true, false)).toEqual([]);
    expect(selectOnlineRunners(runners, false, true).map((r) => r.id)).toEqual(['r-on']);
  });
});

describe('parseRemoteSessionsSnapshotData runner deduplication', () => {
  it('collapses duplicate runner_id entries preferring online > controlConnected > hasFullDiscovery and merges labels/candidates', () => {
    const snapshot = parseRemoteSessionsSnapshotData({
      cursor: 42,
      runners: [
        {
          runner_id: 'runner-dup-1',
          online: false,
          control_connected: true,
          host_generation: 'gen-old',
          device_name: 'Old Name',
          hello: {
            workspaces: ['ws-a', 'ws-b'],
            workspace_labels: { 'ws-a': 'Workspace A', 'ws-b': '' },
            discovery: {
              candidates: [
                { provider_session_id: 'ps-shared', agent: 'codex', workspace_path: 'ws-a', title: 'Stale' },
                { provider_session_id: 'ps-only-old', agent: 'claude', workspace_path: 'ws-a', title: 'Old Only' },
              ],
            },
          },
        },
        {
          runner_id: 'runner-dup-1',
          online: true,
          control_connected: false,
          host_generation: 'gen-new',
          device_name: 'Fresh Host',
          hello: {
            workspaces: ['ws-b'],
            workspace_labels: { 'ws-b': 'Workspace B' },
            discovery: {
              candidates: [
                { provider_session_id: 'ps-shared', agent: 'codex', workspace_path: 'ws-b', title: 'Fresh' },
              ],
            },
          },
        },
        {
          runner_id: 'runner-tie',
          online: true,
          control_connected: false,
          hello: { workspaces: [] },
        },
        {
          runner_id: 'runner-tie',
          online: true,
          control_connected: true,
          hello: { workspaces: [] },
        },
      ],
      sessions: [],
    });

    expect(snapshot.runners).toHaveLength(2);
    const dup = snapshot.runners.find((r) => r.id === 'runner-dup-1')!;
    expect(dup.online).toBe(true);
    expect(dup.deviceName).toBe('Fresh Host');
    expect(dup.hostGeneration).toBe('gen-new');
    expect(dup.workspaces).toEqual(['ws-b', 'ws-a']);
    expect(dup.workspaceLabels).toEqual({
      'ws-a': 'Workspace A',
      'ws-b': 'Workspace B',
    });
    expect(dup.candidates.map((c) => c.providerSessionId)).toEqual(['ps-shared', 'ps-only-old']);
    expect(dup.candidates.find((c) => c.providerSessionId === 'ps-shared')?.title).toBe('Fresh');

    const tie = snapshot.runners.find((r) => r.id === 'runner-tie')!;
    expect(tie.online).toBe(true);
    expect(tie.controlConnected).toBe(true);
  });
});

describe('fetchRemoteSessionsSnapshot osmat_refresh query parameter', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('appends osmat_refresh=1 when forceLocalRefresh is true', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        requestedUrls.push(String(input));
        return new Response(JSON.stringify({ cursor: 1, runners: [], sessions: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    await fetchRemoteSessionsSnapshot(undefined, false, undefined, false);
    await fetchRemoteSessionsSnapshot(undefined, false, undefined, true);
    await fetchRemoteSessionsSnapshot(undefined, true, undefined, true);

    expect(requestedUrls[0]).toMatch(/\/v3\/remote\/sessions$/);
    expect(requestedUrls[1]).toMatch(/\/v3\/remote\/sessions\?osmat_refresh=1$/);
    expect(requestedUrls[2]).toMatch(/\/v3\/remote\/sessions\?osmat_local=1&osmat_refresh=1$/);
  });
});
