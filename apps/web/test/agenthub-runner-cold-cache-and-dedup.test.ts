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
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';
import {
  mergeSlimRunnersWithoutFlash,
  sanitizeColdCachedRunners as reExportedSanitizeColdCachedRunners,
  selectOnlineRunners as reExportedSelectOnlineRunners,
} from '../src/state/agentHubDiff';
import { reconcileSnapshotInterventions } from '../src/state/agentHubInterventions';
import { selectRunnersNeedingHello } from '../src/state/agentHubRunnerHello';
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
  it('collapses same-generation partial online duplicates preferring controlConnected > hasFullDiscovery and merges metadata/candidates', () => {
    const snapshot = parseRemoteSessionsSnapshotData({
      cursor: 42,
      runners: [
        {
          runner_id: 'runner-dup-1',
          online: true,
          control_connected: false,
          local_direct: true,
          host_generation: 'gen-same',
          device_name: 'Fallback Name',
          hello: {
            workspaces: ['ws-a', 'ws-b'],
            workspace_labels: { 'ws-a': 'Workspace A', 'ws-b': '' },
            available_agents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }],
            discovery: {
              has_more: true,
              candidates: [
                { provider_session_id: 'ps-shared', provider: 'codex', workspace_path: 'ws-a', title: 'Secondary' },
                { provider_session_id: 'ps-only-secondary', provider: 'claude', workspace_path: 'ws-a', title: 'Secondary Only' },
              ],
            },
          },
        },
        {
          runner_id: 'runner-dup-1',
          online: true,
          control_connected: true,
          host_generation: 'gen-same',
          device_name: 'Fresh Host',
          hello: {
            workspaces: ['ws-b'],
            workspace_labels: { 'ws-b': 'Workspace B' },
            discovery: {
              has_more: true,
              candidates: [
                { provider_session_id: 'ps-shared', provider: 'codex', workspace_path: 'ws-b', title: 'Fresh' },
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
    expect(dup.controlConnected).toBe(true);
    expect(dup.localDirect).toBe(true);
    expect(dup.deviceName).toBe('Fresh Host');
    expect(dup.hostGeneration).toBe('gen-same');
    expect(dup.workspaces).toEqual(['ws-b', 'ws-a']);
    expect(dup.workspaceLabels).toEqual({
      'ws-a': 'Workspace A',
      'ws-b': 'Workspace B',
    });
    expect(dup.availableAgents?.map((a) => a.id)).toEqual(['codex']);
    expect(dup.candidates.map((c) => c.providerSessionId)).toEqual(['ps-shared', 'ps-only-secondary']);
    expect(dup.candidates.find((c) => c.providerSessionId === 'ps-shared')?.title).toBe('Fresh');
    expect(dup.hasFullDiscovery).toBe(false);

    const tie = snapshot.runners.find((r) => r.id === 'runner-tie')!;
    expect(tie.online).toBe(true);
    expect(tie.controlConnected).toBe(true);
  });

  it('keeps authoritative empty catalog and does not resurrect stale running candidates, approvals, or questions from offline or older-generation duplicates', () => {
    const snapshot = parseRemoteSessionsSnapshotData({
      cursor: 100,
      runners: [
        {
          runner_id: 'runner-auth',
          online: false,
          control_connected: true,
          host_generation: 'gen-1',
          device_name: 'Old Alias',
          hello: {
            workspaces: ['ws-a'],
            workspace_labels: { 'ws-a': 'Workspace A' },
            discovery: {
              candidates: [
                {
                  provider_session_id: 'stale-running-1',
                  provider: 'codex',
                  workspace_path: 'ws-a',
                  title: 'Ended Run',
                  execution_state: 'running',
                  desktop_active: true,
                },
              ],
            },
            pending_approvals: [
              {
                approval_id: 'appr-stale',
                hub_session_id: 'hub-1',
                host_generation: 'gen-1',
                turn_id: 'turn-1',
                tool_name: 'shell',
              },
            ],
            pending_questions: [
              {
                question_id: 'q-stale',
                hub_session_id: 'hub-1',
                host_generation: 'gen-1',
                turn_id: 'turn-1',
                prompt: 'Old question?',
              },
            ],
          },
        },
        {
          runner_id: 'runner-auth',
          online: true,
          control_connected: false,
          host_generation: 'gen-2',
          device_name: 'Fresh Host',
          hello: {
            workspaces: ['ws-b'],
            workspace_labels: { 'ws-b': 'Workspace B' },
            discovery: { candidates: [] },
            pending_approvals: [],
            pending_questions: [],
          },
        },
      ],
      sessions: [],
    });

    expect(snapshot.runners).toHaveLength(1);
    const runner = snapshot.runners[0]!;
    expect(runner.online).toBe(true);
    expect(runner.hostGeneration).toBe('gen-2');
    expect(runner.hasFullDiscovery).toBe(true);
    expect(runner.workspaces).toEqual(['ws-b', 'ws-a']);
    expect(runner.workspaceLabels).toEqual({ 'ws-a': 'Workspace A', 'ws-b': 'Workspace B' });
    expect(runner.candidates).toEqual([]);
    expect(runner.pendingApprovals).toEqual([]);
    expect(runner.pendingQuestions).toEqual([]);

    const reconciledApprovals = reconcileSnapshotInterventions(
      {},
      [],
      snapshot.runners,
      snapshot.runners,
      { snapshotStale: false, gatewayPartial: false },
      (r) =>
        (r.pendingApprovals ?? []).map((a) => [
          `${r.id}:${a.approvalId}`,
          { runnerId: r.id, hostGeneration: a.hostGeneration, turnId: a.turnId },
        ]),
    );
    expect(reconciledApprovals).toEqual({});

    const sidebar = buildAgentHubSidebarModel({
      runners: snapshot.runners,
      sessions: [],
      selectedRunnerId: 'runner-auth',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
    });
    expect(sidebar.items).toEqual([]);
    expect(sidebar.activeCount).toBe(0);
  });

  it('does not promote hasFullDiscovery or wipe active sessions when an online partial primary merges with an offline full secondary', () => {
    const prevRunner = makeRunner({
      id: 'runner-partial',
      online: true,
      hostGeneration: 'gen-2',
      hasFullDiscovery: true,
      candidates: [
        {
          providerSessionId: 'live-session-a',
          provider: 'codex',
          workspacePath: 'ws-1',
          title: 'Live A',
          executionState: 'idle',
        },
        {
          providerSessionId: 'live-session-b',
          provider: 'codex',
          workspacePath: 'ws-1',
          title: 'Live B',
          executionState: 'running',
        },
      ],
    });

    const snapshot = parseRemoteSessionsSnapshotData({
      cursor: 55,
      runners: [
        {
          runner_id: 'runner-partial',
          online: true,
          local_direct: true,
          gateway_pending: true,
          host_generation: 'gen-2',
          hello: {
            workspaces: ['ws-1'],
            models: { providers: [] },
            discovery: {
              has_more: true,
              candidates: [
                {
                  provider_session_id: 'live-session-a',
                  provider: 'codex',
                  workspace_path: 'ws-1',
                  title: 'Live A',
                },
              ],
            },
          },
        },
        {
          runner_id: 'runner-partial',
          online: false,
          host_generation: 'gen-1',
          hello: {
            workspaces: ['ws-1'],
            discovery: { candidates: [] },
            pending_approvals: [
              {
                approval_id: 'appr-old',
                hub_session_id: 'hub-old',
                host_generation: 'gen-1',
                turn_id: 'turn-old',
              },
            ],
          },
        },
      ],
      sessions: [],
    });

    expect(snapshot.runners).toHaveLength(1);
    const merged = snapshot.runners[0]!;
    expect(merged.hasFullDiscovery).toBe(false);
    expect(merged.pendingApprovals).toEqual([]);

    const nextRunners = mergeSlimRunnersWithoutFlash([prevRunner], snapshot.runners);
    expect(nextRunners[0]?.candidates.map((c) => c.providerSessionId)).toEqual(['live-session-a', 'live-session-b']);

    const needHello = selectRunnersNeedingHello(
      snapshot.runners,
      { isStale: () => false },
      1_000,
      false,
      false,
    );
    expect(needHello).toEqual(['runner-partial']);

    // Local-direct primary without discovery array must keep discoveryPending=true when paired with offline full secondary
    const pendingSnapshot = parseRemoteSessionsSnapshotData({
      cursor: 56,
      runners: [
        {
          runner_id: 'runner-local-pending',
          online: true,
          local_direct: true,
          host_generation: 'gen-2',
          hello: { workspaces: ['ws-1'] },
        },
        {
          runner_id: 'runner-local-pending',
          online: false,
          host_generation: 'gen-1',
          hello: { workspaces: ['ws-1'], discovery: { candidates: [] } },
        },
      ],
      sessions: [],
    });
    expect(pendingSnapshot.runners[0]?.hasFullDiscovery).toBe(false);
    expect(pendingSnapshot.runners[0]?.discoveryPending).toBe(true);
  });

  it('deduplicates providerSessionId case-insensitively across same-generation partial duplicates', () => {
    const snapshot = parseRemoteSessionsSnapshotData({
      cursor: 70,
      runners: [
        {
          runner_id: 'runner-case',
          online: true,
          control_connected: true,
          host_generation: 'gen-3',
          hello: {
            workspaces: ['ws-1'],
            discovery: {
              has_more: true,
              candidates: [
                {
                  provider_session_id: 'Thread-ABC',
                  provider: 'codex',
                  workspace_path: 'ws-1',
                  title: 'Primary Title',
                },
              ],
            },
          },
        },
        {
          runner_id: 'runner-case',
          online: true,
          control_connected: false,
          host_generation: 'gen-3',
          hello: {
            workspaces: ['ws-1'],
            discovery: {
              has_more: true,
              candidates: [
                {
                  provider_session_id: ' thread-abc ',
                  provider: 'codex',
                  workspace_path: 'ws-1',
                  title: 'Duplicate Lowercase',
                },
                {
                  provider_session_id: 'thread-def',
                  provider: 'codex',
                  workspace_path: 'ws-1',
                  title: 'Distinct Thread',
                },
              ],
            },
          },
        },
      ],
      sessions: [],
    });

    expect(snapshot.runners).toHaveLength(1);
    const candidates = snapshot.runners[0]!.candidates;
    expect(candidates.map((c) => c.providerSessionId)).toEqual(['Thread-ABC', 'thread-def']);
    expect(candidates[0]?.title).toBe('Primary Title');
  });

  it('strips executionState and desktopActive when merging offline-to-offline fallback candidates', () => {
    const snapshot = parseRemoteSessionsSnapshotData({
      cursor: 80,
      runners: [
        {
          runner_id: 'runner-offline',
          online: false,
          host_generation: 'gen-2',
          hello: {
            workspaces: ['ws-1'],
            discovery: {
              has_more: true,
              candidates: [
                { provider_session_id: 'off-1', provider: 'codex', workspace_path: 'ws-1', title: 'Primary Offline' },
              ],
            },
          },
        },
        {
          runner_id: 'runner-offline',
          online: false,
          host_generation: 'gen-1',
          hello: {
            workspaces: ['ws-1'],
            discovery: {
              has_more: true,
              candidates: [
                {
                  provider_session_id: 'off-2',
                  provider: 'codex',
                  workspace_path: 'ws-1',
                  title: 'Secondary Offline',
                  execution_state: 'running',
                  desktop_active: true,
                },
              ],
            },
          },
        },
      ],
      sessions: [],
    });

    expect(snapshot.runners).toHaveLength(1);
    const merged = snapshot.runners[0]!;
    expect(merged.candidates.map((c) => c.providerSessionId)).toEqual(['off-1', 'off-2']);
    expect(merged.candidates[1]?.executionState).toBeUndefined();
    expect(merged.candidates[1]?.desktopActive).toBeUndefined();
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
