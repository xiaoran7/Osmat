/**
 * Regression tests for mirrored LocalConversation reconciliation in `sidebarRowStability.ts`.
 * Verifies that changes on `LocalConversation.mirror` (subagent childItems, approval/waiting
 * badges, hostGeneration, controlConnected, attach/detach, runnerId/key) invalidate stale
 * cached rows while unchanged mirrored snapshots still preserve exact `prev` reference reuse.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import type { RemoteRunnerInfo, RemoteSessionInfo, RemoteSubagentInfo } from '../src/lib/agenthubRemoteClient';
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';
import { combineConversations, conversationSelectionKey, filterConversations } from '../src/lib/conversationList';
import {
  buildSidebarRowRenderContext,
  reconcileConversations,
  resolveSidebarRowRenderState,
} from '../src/lib/sidebarRowStability';

function makeLocalRunner(id = 'runner-local', overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id,
    deviceName: 'Local Workstation',
    online: true,
    localDirect: true,
    hostGeneration: 'gen-1',
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    candidates: [],
    ...overrides,
  };
}

function makeNativeSession(sessionId = 'sess-1'): PersistentChatSession {
  return {
    sessionId,
    title: 'Native Osmat Session',
    agentId: 'osmat',
    updatedAt: '2026-04-01T10:00:00.000Z',
    createdAt: '2026-04-01T09:00:00.000Z',
    entries: [],
    archived: false,
    pinned: false,
  } as unknown as PersistentChatSession;
}

function makeMirrorRemoteSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-local',
    hubSessionId: 'hub-1',
    providerSessionId: 'sess-1',
    title: 'Native Osmat Session',
    agent: 'osmat',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: false,
    hostGeneration: 'gen-1',
    online: true,
    lastActivityAtMs: Date.parse('2026-04-01T10:00:00.000Z'),
    subagents: [],
    ...overrides,
  };
}

function buildMirroredList(params: {
  nativeSession?: PersistentChatSession;
  localRunner?: RemoteRunnerInfo;
  remoteSessions?: RemoteSessionInfo[];
  pendingCountForSession?: (runnerId: string, hubSessionId: string) => number;
}) {
  const nativeSession = params.nativeSession ?? makeNativeSession();
  const localRunner = params.localRunner;
  const remoteSessions = params.remoteSessions ?? [];
  const runners = localRunner ? [localRunner] : [];
  const model = buildAgentHubSidebarModel({
    runners,
    sessions: remoteSessions,
    pendingCountForSession: params.pendingCountForSession ?? (() => 0),
    selectedRunnerId: 'all',
    selectedAgentId: 'all',
    searchQuery: '',
    isEn: true,
  });
  return combineConversations([nativeSession], model.items, localRunner, undefined, undefined, true);
}

describe('sidebar mirror reconciliation', () => {
  it('invalidates cached local row on subagent spawn and running -> idle convergence under unchanged native parent', () => {
    const nativeSession = makeNativeSession();
    const runner = makeLocalRunner();

    const step0 = reconcileConversations(
      new Map(),
      buildMirroredList({ nativeSession, localRunner: runner, remoteSessions: [makeMirrorRemoteSession()] }),
    );
    expect(step0.items).toHaveLength(1);
    const row0 = step0.items[0]!;
    expect(row0.kind).toBe('local');
    if (row0.kind !== 'local') return;
    expect(row0.mirror?.childItems ?? []).toHaveLength(0);

    const runningSub: RemoteSubagentInfo = {
      id: 'sub-1',
      hubSessionId: 'hub-sub-1',
      providerSessionId: 'prov-sub-1',
      title: 'Research subagent',
      kind: 'subagent',
      executionState: 'running',
      pendingCount: 0,
    };
    const step1 = reconcileConversations(
      step0.byKey,
      buildMirroredList({
        nativeSession,
        localRunner: runner,
        remoteSessions: [makeMirrorRemoteSession({ subagents: [runningSub] })],
      }),
    );
    expect(step1.reusedCount).toBe(0);
    const row1 = step1.items[0]!;
    expect(row1).not.toBe(row0);
    if (row1.kind !== 'local') return;
    expect(row1.mirror?.childItems).toHaveLength(1);
    expect(row1.mirror?.childItems?.[0]?.status.dotClass).toBe('running');

    const idleSub: RemoteSubagentInfo = { ...runningSub, executionState: 'idle' };
    const step2 = reconcileConversations(
      step1.byKey,
      buildMirroredList({
        nativeSession,
        localRunner: runner,
        remoteSessions: [makeMirrorRemoteSession({ subagents: [idleSub] })],
      }),
    );
    expect(step2.reusedCount).toBe(0);
    const row2 = step2.items[0]!;
    expect(row2).not.toBe(row1);
    if (row2.kind !== 'local') return;
    expect(row2.mirror?.childItems).toHaveLength(1);
    expect(row2.mirror?.childItems?.[0]?.status.dotClass).toBe('idle');
  });

  it('preserves selectedChildKey in resolveSidebarRowRenderState for a newly spawned subagent under a mirrored local row', () => {
    const nativeSession = makeNativeSession();
    const runner = makeLocalRunner();

    const step0 = reconcileConversations(
      new Map(),
      buildMirroredList({ nativeSession, localRunner: runner, remoteSessions: [makeMirrorRemoteSession()] }),
    );
    const spawnedSub: RemoteSubagentInfo = {
      id: 'sub-new',
      hubSessionId: 'hub-sub-new',
      providerSessionId: 'prov-sub-new',
      title: 'Worker',
      kind: 'subagent',
      executionState: 'running',
      pendingCount: 0,
    };
    const step1 = reconcileConversations(
      step0.byKey,
      buildMirroredList({
        nativeSession,
        localRunner: runner,
        remoteSessions: [makeMirrorRemoteSession({ subagents: [spawnedSub] })],
      }),
    );
    const row = step1.items[0]!;
    const ctx = buildSidebarRowRenderContext({
      activeTarget: { runnerId: runner.id, hubSessionId: 'hub-sub-new' },
      activeSessionId: '',
      activeSessionProviderId: 'prov-sub-new',
      activeSessionAgent: 'osmat',
      hasActiveRetry: false,
      batchMode: false,
      batchSelectedKeys: new Set(),
      renamingId: null,
    });
    const renderState = resolveSidebarRowRenderState(row, conversationSelectionKey(row), ctx);
    expect(renderState.isSelected).toBe(false);
    expect(renderState.selectedChildKey).toBeTruthy();
    if (row.kind === 'local') {
      expect(renderState.selectedChildKey).toBe(row.mirror?.childItems?.[0]?.key);
    }
  });

  it('invalidates cached local row on subagent running -> waiting approval badge and mirror hostGeneration / controlConnected updates', () => {
    const nativeSession = makeNativeSession();
    const runner = makeLocalRunner();
    const baseSub: RemoteSubagentInfo = {
      id: 'sub-2',
      hubSessionId: 'hub-sub-2',
      providerSessionId: 'prov-sub-2',
      title: 'Approval worker',
      kind: 'subagent',
      executionState: 'running',
      pendingCount: 0,
    };

    const step0 = reconcileConversations(
      new Map(),
      buildMirroredList({
        nativeSession,
        localRunner: runner,
        remoteSessions: [makeMirrorRemoteSession({ subagents: [baseSub], hostGeneration: 'gen-1', controlConnected: false })],
      }),
    );

    const stepWaiting = reconcileConversations(
      step0.byKey,
      buildMirroredList({
        nativeSession,
        localRunner: runner,
        remoteSessions: [
          makeMirrorRemoteSession({
            subagents: [{ ...baseSub, executionState: 'waiting_approval' }],
            hostGeneration: 'gen-1',
            controlConnected: false,
          }),
        ],
        pendingCountForSession: (runnerId, hubSessionId) =>
          runnerId === runner.id && hubSessionId === 'hub-sub-2' ? 1 : 0,
      }),
    );
    expect(stepWaiting.reusedCount).toBe(0);
    const waitingRow = stepWaiting.items[0]!;
    expect(waitingRow).not.toBe(step0.items[0]);
    if (waitingRow.kind === 'local') {
      expect(waitingRow.mirror?.childItems?.[0]?.status.dotClass).toBe('waiting');
      expect(waitingRow.mirror?.childItems?.[0]?.status.badgeKind).toBe('waiting');
      expect(waitingRow.mirror?.childItems?.[0]?.status.badgeLabel).toBe('Approval');
    }

    const stepHostGen = reconcileConversations(
      stepWaiting.byKey,
      buildMirroredList({
        nativeSession,
        localRunner: runner,
        remoteSessions: [
          makeMirrorRemoteSession({
            subagents: [{ ...baseSub, executionState: 'waiting_approval' }],
            hostGeneration: 'gen-2',
            controlConnected: false,
          }),
        ],
        pendingCountForSession: (runnerId, hubSessionId) =>
          runnerId === runner.id && hubSessionId === 'hub-sub-2' ? 1 : 0,
      }),
    );
    expect(stepHostGen.reusedCount).toBe(0);
    expect(stepHostGen.items[0]).not.toBe(waitingRow);
    if (stepHostGen.items[0]?.kind === 'local') {
      expect(stepHostGen.items[0].mirror?.boundSession?.hostGeneration).toBe('gen-2');
    }

    const stepControl = reconcileConversations(
      stepHostGen.byKey,
      buildMirroredList({
        nativeSession,
        localRunner: runner,
        remoteSessions: [
          makeMirrorRemoteSession({
            subagents: [{ ...baseSub, executionState: 'waiting_approval' }],
            hostGeneration: 'gen-2',
            controlConnected: true,
          }),
        ],
        pendingCountForSession: (runnerId, hubSessionId) =>
          runnerId === runner.id && hubSessionId === 'hub-sub-2' ? 1 : 0,
      }),
    );
    expect(stepControl.reusedCount).toBe(0);
    expect(stepControl.items[0]).not.toBe(stepHostGen.items[0]);
    if (stepControl.items[0]?.kind === 'local') {
      expect(stepControl.items[0].mirror?.controlConnected).toBe(true);
    }
  });

  it('handles mirror attach/detach cleanly and preserves exact prev reference reuse for unchanged mirrored rows', () => {
    const nativeSession = makeNativeSession();
    const runner = makeLocalRunner();
    const sub: RemoteSubagentInfo = {
      id: 'sub-stable',
      hubSessionId: 'hub-sub-stable',
      providerSessionId: 'prov-sub-stable',
      title: 'Stable child',
      kind: 'subagent',
      executionState: 'idle',
      pendingCount: 0,
    };

    // Start without mirror (local runner offline/disconnected)
    const detached0 = reconcileConversations(
      new Map(),
      buildMirroredList({ nativeSession, localRunner: runner, remoteSessions: [] }),
    );
    const detachedRow0 = detached0.items[0]!;
    if (detachedRow0.kind === 'local') {
      expect(detachedRow0.mirror).toBeUndefined();
    }

    // Mirror attaches (undefined -> defined)
    const attached1 = reconcileConversations(
      detached0.byKey,
      buildMirroredList({
        nativeSession,
        localRunner: runner,
        remoteSessions: [makeMirrorRemoteSession({ subagents: [sub] })],
      }),
    );
    expect(attached1.reusedCount).toBe(0);
    const attachedRow1 = attached1.items[0]!;
    expect(attachedRow1).not.toBe(detachedRow0);
    if (attachedRow1.kind === 'local') {
      expect(attachedRow1.mirror?.hubSessionId).toBe('hub-1');
    }

    // Counterexample: fresh polling snapshot with cloned objects & identical values reuses exact prev ref
    const polledUnchanged = reconcileConversations(
      attached1.byKey,
      buildMirroredList({
        nativeSession: makeNativeSession(),
        localRunner: makeLocalRunner(),
        remoteSessions: [makeMirrorRemoteSession({ subagents: [{ ...sub }] })],
      }),
    );
    expect(polledUnchanged.reusedCount).toBe(1);
    expect(polledUnchanged.items[0]).toBe(attachedRow1);

    // Mirror detaches (defined -> undefined)
    const detached2 = reconcileConversations(
      polledUnchanged.byKey,
      buildMirroredList({ nativeSession, localRunner: runner, remoteSessions: [] }),
    );
    expect(detached2.reusedCount).toBe(0);
    const detachedRow2 = detached2.items[0]!;
    expect(detachedRow2).not.toBe(attachedRow1);
    if (detachedRow2.kind === 'local') {
      expect(detachedRow2.mirror).toBeUndefined();
    }
  });

  it('invalidates cached local mirror and remote rows when subagent changes only model, depth, or executionState, while reusing unchanged clones', () => {
    const remoteRunner = makeLocalRunner('runner-remote', {
      deviceName: 'Remote Workstation',
      localDirect: false,
    });
    const makeRemoteSession = (sub: RemoteSubagentInfo): RemoteSessionInfo => ({
      runnerId: remoteRunner.id,
      hubSessionId: 'hub-remote-1',
      providerSessionId: 'prov-remote-1',
      title: 'Remote Session',
      agent: 'claude',
      workspacePath: '/repo',
      executionState: 'idle',
      controlConnected: false,
      hostGeneration: 'gen-1',
      online: true,
      lastActivityAtMs: Date.parse('2026-04-01T10:00:00.000Z'),
      subagents: [sub],
    });
    const buildRemoteList = (sub: RemoteSubagentInfo) => {
      const model = buildAgentHubSidebarModel({
        runners: [remoteRunner],
        sessions: [makeRemoteSession(sub)],
        pendingCountForSession: () => 0,
        selectedRunnerId: 'all',
        selectedAgentId: 'all',
        searchQuery: '',
        isEn: true,
      });
      return combineConversations([], model.items, undefined, undefined, undefined, true);
    };
    const buildLocalList = (sub: RemoteSubagentInfo) =>
      buildMirroredList({
        nativeSession: makeNativeSession(),
        localRunner: makeLocalRunner(),
        remoteSessions: [makeMirrorRemoteSession({ subagents: [sub] })],
      });

    const cases = [
      {
        label: 'local mirror',
        build: buildLocalList,
        getChildItems: (row: ReturnType<typeof buildLocalList>[number]) =>
          row.kind === 'local' ? row.mirror?.childItems : row.childItems,
      },
      {
        label: 'remote',
        build: buildRemoteList,
        getChildItems: (row: ReturnType<typeof buildRemoteList>[number]) =>
          row.kind === 'local' ? row.mirror?.childItems : row.childItems,
      },
    ];

    for (const { build, getChildItems } of cases) {
      const baseSub: RemoteSubagentInfo = {
        id: 'sub-meta',
        hubSessionId: 'hub-sub-meta',
        providerSessionId: 'prov-sub-meta',
        title: 'Analysis worker',
        kind: 'subagent',
        executionState: 'idle',
        depth: 1,
        pendingCount: 0,
      };

      const step0 = reconcileConversations(new Map(), build({ ...baseSub }));
      expect(step0.items).toHaveLength(1);
      const row0 = step0.items[0]!;
      expect(filterConversations(step0.items, 'all', 'all', 'claude-opus-4-1', true).items).toHaveLength(0);
      expect(getChildItems(row0)?.[0]?.depth).toBe(1);

      // 1. model hydrates: undefined -> "claude-opus-4-1"
      const stepModelHydrated = reconcileConversations(
        step0.byKey,
        build({ ...baseSub, model: 'claude-opus-4-1' }),
      );
      expect(stepModelHydrated.reusedCount).toBe(0);
      const rowModelHydrated = stepModelHydrated.items[0]!;
      expect(rowModelHydrated).not.toBe(row0);
      expect(getChildItems(rowModelHydrated)?.[0]?.model).toBe('claude-opus-4-1');
      expect(
        filterConversations(stepModelHydrated.items, 'all', 'all', 'claude-opus-4-1', true).items,
      ).toHaveLength(1);

      // 2. model clears: "claude-opus-4-1" -> undefined
      const stepModelCleared = reconcileConversations(
        stepModelHydrated.byKey,
        build({ ...baseSub, model: undefined }),
      );
      expect(stepModelCleared.reusedCount).toBe(0);
      const rowModelCleared = stepModelCleared.items[0]!;
      expect(rowModelCleared).not.toBe(rowModelHydrated);
      expect(getChildItems(rowModelCleared)?.[0]?.model).toBeUndefined();
      expect(
        filterConversations(stepModelCleared.items, 'all', 'all', 'claude-opus-4-1', true).items,
      ).toHaveLength(0);

      // 3. depth updates: 1 -> 2
      const stepDepthUpdated = reconcileConversations(
        stepModelCleared.byKey,
        build({ ...baseSub, depth: 2 }),
      );
      expect(stepDepthUpdated.reusedCount).toBe(0);
      const rowDepthUpdated = stepDepthUpdated.items[0]!;
      expect(rowDepthUpdated).not.toBe(rowModelCleared);
      expect(getChildItems(rowDepthUpdated)?.[0]?.depth).toBe(2);

      // 4. executionState updates with identical derived idle status: "idle" -> "completed"
      const stepStateUpdated = reconcileConversations(
        stepDepthUpdated.byKey,
        build({ ...baseSub, depth: 2, executionState: 'completed' }),
      );
      expect(stepStateUpdated.reusedCount).toBe(0);
      const rowStateUpdated = stepStateUpdated.items[0]!;
      expect(rowStateUpdated).not.toBe(rowDepthUpdated);
      expect(getChildItems(rowStateUpdated)?.[0]?.status.dotClass).toBe('idle');
      expect(getChildItems(rowStateUpdated)?.[0]?.executionState).toBe('completed');

      // 5. Counterexample: fresh polling snapshot cloning subagent objects with unchanged compared fields reuses exact prev ref
      const stepUnchanged = reconcileConversations(
        stepStateUpdated.byKey,
        build({
          ...baseSub,
          depth: 2,
          executionState: 'completed',
          lastActivityAtMs: Date.parse('2026-04-01T09:59:00.000Z'),
        }),
      );
      expect(stepUnchanged.reusedCount).toBe(1);
      expect(stepUnchanged.items[0]).toBe(rowStateUpdated);
    }
  });
});
