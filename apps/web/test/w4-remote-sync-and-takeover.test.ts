/**
 * Wave 4 Remote Sync, Wake Recovery, Deterministic Sorting, Write Guards & Multi-Workstation Tests.
 * Covers PRs #42, #52, #53, #59, #80 without pushing existing near-800-line test suites over the hard gate.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { followContentStream } from '@xiaoran7/agenthub-remote-core/transport';
import type { PersistentChatSession } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { reviveRemoteStreams, type RemoteRunnerInfo, type RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildAgentHubSidebarModel, isRemoteSessionRunning } from '../src/lib/agenthubSessionTree';
import { combineConversations, filterConversations, LOCAL_DEVICE, resolveDeviceFilter } from '../src/lib/conversationList';
import type { OsmatProductStore } from '../src/types/product';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { applyBindingUpdatesToSessions } from '../src/state/agentHubFsm';
import { applyExplicitRemoteSelection } from '../src/state/agentHubNativeHandoff';
import { createAgentHubWakeController } from '../src/state/agentHubWake';
import { resolveEffectiveBindingStateAtMs, stampActiveSessionTimestamp } from '../src/state/sessionStateFence';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

const makeRunner = (id = 'ws-a', candidates: RemoteRunnerInfo['candidates'] = []): RemoteRunnerInfo => ({
  id,
  deviceName: `Host ${id}`,
  online: true,
  hostGeneration: 'gen-a',
  workspaces: ['/work/project'],
  workspaceLabels: { '/work/project': 'project' },
  remoteFsSupported: true,
  candidates,
});

const makeSession = (overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo => ({
  hubSessionId: 'hub-a',
  providerSessionId: 'prov-a',
  runnerId: 'ws-a',
  title: 'Workstation A',
  agent: 'codex',
  executionState: 'running',
  controlConnected: true,
  online: true,
  hostGeneration: 'gen-a',
  workspacePath: '/work/project',
  currentTurnId: 'turn-1',
  lastActivityAtMs: 2_000,
  ...overrides,
});

describe('Wave 4 remote sync state fence (#42)', () => {
  it('uses client-clock bindingStateAtMs only, converges immediately under +30s workstation skew, and preserves unowned desktopActive across polls', () => {
    const controlledRunning = makeSession({ lastActivityAtMs: 32_000 });
    const staleIdle = makeSession({ executionState: 'idle', currentTurnId: null, lastActivityAtMs: 900 });
    const unownedDesktop = makeSession({
      hubSessionId: 'hub-desk',
      providerSessionId: 'prov-desk',
      controlConnected: false,
      currentTurnId: null,
      executionState: 'running',
      desktopActive: true,
      lastActivityAtMs: 32_000,
    });
    const passiveIdle = makeSession({
      hubSessionId: 'hub-b',
      providerSessionId: 'prov-b',
      controlConnected: false,
      currentTurnId: null,
      executionState: 'idle',
      lastActivityAtMs: 35_000,
    });

    // Strictly client-clock: never falls back to server/workstation lastActivityAtMs
    expect(resolveEffectiveBindingStateAtMs(controlledRunning)).toBe(0);
    expect(resolveEffectiveBindingStateAtMs(passiveIdle)).toBe(0);
    expect(resolveEffectiveBindingStateAtMs({ bindingStateAtMs: 1_800 })).toBe(1_800);

    // Stamps controlled/turn active sessions, leaves passive idle and unowned desktopActive unstamped
    expect(stampActiveSessionTimestamp(controlledRunning, 2_000).bindingStateAtMs).toBe(2_000);
    expect(stampActiveSessionTimestamp(passiveIdle, 2_000).bindingStateAtMs).toBeUndefined();
    expect(stampActiveSessionTimestamp(unownedDesktop, 2_000).bindingStateAtMs).toBeUndefined();

    // A -> B -> A: discover active controlled session at client t=2_000 (workstation clock is +30s ahead at 32_000)
    const afterDiscover = stabilizeSessions([passiveIdle], [controlledRunning, passiveIdle], 2_000);
    expect(afterDiscover[0]?.bindingStateAtMs).toBe(2_000);
    expect(afterDiscover[1]?.bindingStateAtMs).toBeUndefined();

    // Delayed stale idle snapshot started at client t=1_000 is fenced out
    expect(stabilizeSessions(afterDiscover, [staleIdle, passiveIdle], 1_000)).toBe(afterDiscover);
    expect(resolveEffectiveBindingStateAtMs(afterDiscover[0]) <= 1_500).toBe(false);

    // Genuine completion at client t=3_000 converges immediately even though workstation lastActivityAtMs=33_000 >> 3_000
    const completed = makeSession({ executionState: 'idle', currentTurnId: null, lastActivityAtMs: 33_000 });
    const afterDone = stabilizeSessions(afterDiscover, [completed, passiveIdle], 3_000);
    expect(afterDone[0]?.executionState).toBe('idle');
    expect(afterDone[0]?.bindingStateAtMs).toBe(3_000);

    // Unowned desktopActive preview survives two consecutive polls without losing desktopActive or acquiring client stamp
    const poll1 = stabilizeSessions([], [unownedDesktop], 2_000);
    expect(poll1[0]?.desktopActive).toBe(true);
    expect(poll1[0]?.bindingStateAtMs).toBeUndefined();
    const poll2 = stabilizeSessions(poll1, [{ ...unownedDesktop, lastActivityAtMs: 34_000 }], 4_000);
    expect(poll2[0]?.desktopActive).toBe(true);
    expect(poll2[0]?.bindingStateAtMs).toBeUndefined();

    // applyBindingUpdatesToSessions defaults observedAtMs to client Date.now() for active owned updates
    const beforeNow = Date.now();
    const updatedActive = applyBindingUpdatesToSessions(
      [staleIdle],
      [{
        runnerId: 'ws-a',
        provider: 'codex',
        binding: {
          hub_session_id: 'hub-a',
          provider_session_id: 'prov-a',
          workspace_path: '/work/project',
          host_generation: 'gen-a',
          execution_state: 'running',
          control_connected: true,
          current_turn_id: 'turn-2',
        } as Parameters<typeof applyBindingUpdatesToSessions>[1][number]['binding'],
      }],
      [makeRunner('ws-a')],
    );
    expect(updatedActive[0]?.executionState).toBe('running');
    expect(updatedActive[0]?.bindingStateAtMs).toBeGreaterThanOrEqual(beforeNow);
    expect(stabilizeSessions(updatedActive, [staleIdle], beforeNow - 1_000)).toBe(updatedActive);
  });
});

describe('Wave 4 AgentHub wake controller (#52)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function createHalfOpenStreamHarness() {
    const enc = new TextEncoder();
    const receivedIds: number[] = [];
    let fetchCount = 0;
    let abortedFetchCount = 0;
    let activeFetches = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const attempt = ++fetchCount;
      activeFetches += 1;
      let closed = false;
      const finish = (aborted: boolean) => {
        if (closed) return;
        closed = true;
        activeFetches -= 1;
        if (aborted) abortedFetchCount += 1;
      };
      init?.signal?.addEventListener('abort', () => finish(true), { once: true });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            try { controller.error(new DOMException('Aborted', 'AbortError')); } catch { /* closed */ }
          }, { once: true });
          controller.enqueue(enc.encode(`id: ${attempt}\nevent: remote\ndata: ${JSON.stringify({ cursor: attempt, runner_id: 'pc', payload: { text: `d-${attempt}` } })}\n\n`));
        },
        cancel() { finish(false); },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const close = followContentStream({
      gatewayBase: `https://wake-w4-${Math.random().toString(36).slice(2)}.invalid`,
      streamPath: '/v3/remote/stream',
      event: '*',
      fetchImpl,
      onChange: (frames) => { for (const f of frames ?? []) if (f.id) receivedIds.push(Number(f.id)); },
    });
    return { receivedIds, stats: () => ({ fetchCount, abortedFetchCount, activeFetches }), close };
  }

  it('keeps healthy desktop SSE alive on 1s short tab switch, force-revives on 10s hide and online, and coalesces bursts', async () => {
    vi.useFakeTimers();
    const harness = createHalfOpenStreamHarness();
    let hidden = false;
    const wakes: Array<{ reason: string; forceRevive: boolean; staleThresholdMs: number }> = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      onWake: (ctx) => {
        wakes.push({ reason: ctx.reason, forceRevive: ctx.forceRevive, staleThresholdMs: ctx.staleThresholdMs });
        reviveRemoteStreams(ctx.staleThresholdMs);
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(harness.receivedIds).toEqual([1]);

      // 1s short desktop tab switch keeps healthy stream alive (staleThresholdMs=20_000, no abort)
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(1_000);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes[0]).toEqual({ reason: 'visibility', forceRevive: false, staleThresholdMs: 20_000 });
      await vi.advanceTimersByTimeAsync(50);
      expect(harness.stats()).toEqual({ fetchCount: 1, abortedFetchCount: 0, activeFetches: 1 });

      // 10s mobile background suspend immediately forces revive(0)
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(10_000);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes[1]).toEqual({ reason: 'visibility', forceRevive: true, staleThresholdMs: 0 });
      await vi.advanceTimersByTimeAsync(50);
      expect(harness.receivedIds).toEqual([1, 2]);
      expect(harness.stats()).toEqual({ fetchCount: 2, abortedFetchCount: 1, activeFetches: 1 });

      // Explicit online within 1s cooldown after a leading visibility wake schedules 1 coalesced trailing wake;
      // a subsequent online burst within cooldown after that online wake coalesces without a duplicate trailing wake
      await vi.advanceTimersByTimeAsync(200);
      wake.handleOnline();
      expect(wake.hasPendingTrailingWake()).toBe(true);
      await vi.advanceTimersByTimeAsync(800);
      expect(wake.hasPendingTrailingWake()).toBe(false);
      expect(wakes).toHaveLength(3);
      expect(wakes[2]).toEqual({ reason: 'online', forceRevive: true, staleThresholdMs: 0 });
      expect(harness.receivedIds).toEqual([1, 2, 3]);
      wake.handleOnline();
      expect(wake.hasPendingTrailingWake()).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(wakes).toHaveLength(3);

      // After cooldown, a short non-forced wake followed by online schedules a forceRevive trailing upgrade
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(500);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes[3]).toEqual({ reason: 'visibility', forceRevive: false, staleThresholdMs: 20_000 });
      await vi.advanceTimersByTimeAsync(200);
      wake.handleOnline();
      expect(wake.hasPendingTrailingWake()).toBe(true);
      await vi.advanceTimersByTimeAsync(800);
      expect(wake.hasPendingTrailingWake()).toBe(false);
      expect(wakes[4]).toEqual({ reason: 'online', forceRevive: true, staleThresholdMs: 0 });
      await vi.advanceTimersByTimeAsync(50);
      expect(harness.receivedIds).toEqual([1, 2, 3, 4]);

      // Pending trailing upgrade cancels on backgrounding or dispose
      await vi.advanceTimersByTimeAsync(1_200);
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(500);
      hidden = false;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(200);
      wake.handleOnline();
      expect(wake.hasPendingTrailingWake()).toBe(true);
      hidden = true;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(false);
      await vi.advanceTimersByTimeAsync(1_200);
      expect(wakes).toHaveLength(6);

      hidden = false;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(1_200);
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(500);
      hidden = false;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(200);
      wake.handleOnline();
      expect(wake.hasPendingTrailingWake()).toBe(true);
      wake.dispose();
      expect(wake.hasPendingTrailingWake()).toBe(false);
      await vi.advanceTimersByTimeAsync(1_200);
      expect(wakes).toHaveLength(8);
    } finally {
      wake.dispose();
      harness.close();
    }
  });
});

describe('Wave 4 deterministic sorting (#53) & multi-workstation sidebar/handoff (#80)', () => {
  it('sorts bound, candidate, and local sessions deterministically under forward and reversed inputs', () => {
    const ts = 1_700_000_000_000;
    const isoTs = new Date(ts).toISOString();
    const cand = (providerSessionId: string, lastActivityAtMs?: number) => ({
      provider: 'codex', providerSessionId, workspacePath: '/work/project', title: 'Same Title',
      executionState: 'idle' as const, resumable: true, lastActivityAtMs,
    });
    const cands = [cand('cand-1', ts), cand('cand-2', ts), cand('cand-nots-1'), cand('cand-nots-2')];
    const bound = [
      makeSession({ hubSessionId: 'hub-1', providerSessionId: 'pb-1', title: 'Same Title', executionState: 'idle', controlConnected: false, currentTurnId: null, lastActivityAtMs: ts }),
      makeSession({ hubSessionId: 'hub-2', providerSessionId: 'pb-2', title: 'Same Title', executionState: 'idle', controlConnected: false, currentTurnId: null, lastActivityAtMs: ts }),
      makeSession({ hubSessionId: 'hub-nots-1', providerSessionId: 'pb-3', title: 'Same Title', executionState: 'idle', controlConnected: false, currentTurnId: null, lastActivityAtMs: undefined }),
      makeSession({ hubSessionId: 'hub-nots-2', providerSessionId: 'pb-4', title: 'Same Title', executionState: 'idle', controlConnected: false, currentTurnId: null, lastActivityAtMs: undefined }),
    ];

    const treeFwd = buildAgentHubSidebarModel({
      runners: [makeRunner('ws-a', cands)], sessions: bound, selectedRunnerId: 'all', selectedAgentId: 'all',
      searchQuery: '', pendingCountForSession: () => 0, isEn: true,
    });
    const treeRev = buildAgentHubSidebarModel({
      runners: [makeRunner('ws-a', [...cands].reverse())], sessions: [...bound].reverse(), selectedRunnerId: 'all', selectedAgentId: 'all',
      searchQuery: '', pendingCountForSession: () => 0, isEn: true,
    });
    expect(treeRev.items.map(i => i.key)).toEqual(treeFwd.items.map(i => i.key));
    expect(treeFwd.items.map(i => i.key)).toEqual([
      'bound:ws-a:hub-1', 'bound:ws-a:hub-2', 'cand:ws-a:cand-1', 'cand:ws-a:cand-2',
      'bound:ws-a:hub-nots-1', 'bound:ws-a:hub-nots-2', 'cand:ws-a:cand-nots-1', 'cand:ws-a:cand-nots-2',
    ]);

    const makeLocal = (sessionId: string, title: string, updatedAt: string): PersistentChatSession => ({
      sessionId, title, agentId: 'osmat', modelId: 'gpt-5', workspacePath: '/work/project',
      workspaceLabel: 'project', createdAt: updatedAt, updatedAt, messages: [],
    } as PersistentChatSession);
    const locals = [
      makeLocal('loc-1', 'Same Title', isoTs),
      makeLocal('loc-2', 'Same Title', isoTs),
      makeLocal('loc-empty-1', '', ''),
      makeLocal('loc-empty-2', undefined as unknown as string, ''),
    ];

    const combinedFwd = combineConversations(locals, treeFwd.items, undefined, undefined, undefined, true);
    const combinedRev = combineConversations([...locals].reverse(), [...treeRev.items].reverse(), undefined, undefined, undefined, true);
    expect(combinedRev.map(i => i.key)).toEqual(combinedFwd.map(i => i.key));
    expect(combinedFwd.slice(0, 6).map(i => i.key)).toEqual([
      'bound:ws-a:hub-1', 'bound:ws-a:hub-2', 'cand:ws-a:cand-1', 'cand:ws-a:cand-2', 'local:loc-1', 'local:loc-2',
    ]);
    expect(combinedFwd.slice(6).map(i => i.key)).toEqual([
      'local:loc-empty-1', 'local:loc-empty-2', 'bound:ws-a:hub-nots-1', 'bound:ws-a:hub-nots-2', 'cand:ws-a:cand-nots-1', 'cand:ws-a:cand-nots-2',
    ]);
  });

  it('migrates LOCAL_DEVICE filter smoothly and only hands off native sessions on explicit live navigation', () => {
    expect(resolveDeviceFilter({ selectedRunnerId: LOCAL_DEVICE, runners: [{ id: 'ws-a', localDirect: false }], hasSeparateLocal: true })).toBe(LOCAL_DEVICE);
    expect(resolveDeviceFilter({ selectedRunnerId: LOCAL_DEVICE, runners: [{ id: 'pc-local', localDirect: true }, { id: 'ws-a', localDirect: false }], hasSeparateLocal: false })).toBe('pc-local');
    expect(resolveDeviceFilter({ selectedRunnerId: 'pc-local', runners: [{ id: 'ws-a', localDirect: false }], hasSeparateLocal: true, lastLocalRunnerId: 'pc-local' })).toBe(LOCAL_DEVICE);
    expect(resolveDeviceFilter({ selectedRunnerId: 'pc-local-1', runners: [{ id: 'pc-local-2', localDirect: true }, { id: 'ws-a', localDirect: false }], hasSeparateLocal: false, lastLocalRunnerId: 'pc-local-1' })).toBe('pc-local-2');
    expect(resolveDeviceFilter({ selectedRunnerId: 'pc-local', runners: [{ id: 'ws-a', localDirect: false }], hasSeparateLocal: false, lastLocalRunnerId: 'pc-local' })).toBe('pc-local');
    expect(resolveDeviceFilter({ selectedRunnerId: 'ws-a', runners: [{ id: 'pc-local', localDirect: true }], hasSeparateLocal: false, lastLocalRunnerId: 'pc-local' })).toBe('ws-a');
    expect(resolveDeviceFilter({ selectedRunnerId: 'ws-a', runners: [{ id: 'pc-local-2', localDirect: true }], hasSeparateLocal: false, lastLocalRunnerId: 'pc-local-1' })).toBe('ws-a');

    // Rotated localDirect runner keeps local conversations visible when filtered by resolved device
    const rotatedLocalRunner = { ...makeRunner('pc-local-2'), localDirect: true };
    const localSession = {
      sessionId: 'loc-rot-1', title: 'Local Work', agentId: 'osmat', modelId: 'gpt-5',
      workspacePath: '/work/project', workspaceLabel: 'project',
      createdAt: '2026-04-12T10:00:00.000Z', updatedAt: '2026-04-12T10:00:00.000Z', messages: [],
    } as PersistentChatSession;
    const rotatedDevice = resolveDeviceFilter({
      selectedRunnerId: 'pc-local-1',
      runners: [rotatedLocalRunner, makeRunner('ws-a')],
      hasSeparateLocal: false,
      lastLocalRunnerId: 'pc-local-1',
    });
    const combined = combineConversations([localSession], [], rotatedLocalRunner, undefined, undefined, true);
    expect(filterConversations(combined, rotatedDevice, 'all', '', true).items.map(i => i.key)).toEqual(['local:loc-rot-1']);

    // All devices badge and status dot include separate local device when hasSeparateLocal is true
    const offlineRemote = { ...makeRunner('ws-off'), online: false, localDirect: false };
    const stubStore = {
      sessions: [localSession],
      activeSessionId: 'loc-rot-1',
      sessionFilter: 'all',
      sessionSearchQuery: '',
      setSessionSearchQuery: () => {},
      setSessionFilter: () => {},
      selectSession: () => {},
      setDrawerOpen: () => {},
      renameSession: async () => {},
      togglePinSession: async () => {},
      exportSessionMarkdown: async () => {},
      archiveSession: async () => {},
      deleteSession: async () => {},
      pushToast: () => {},
      refreshBootstrap: async () => {},
    } as unknown as OsmatProductStore;
    const separateLocalHub = {
      configured: true,
      loading: false,
      error: '',
      runners: [offlineRemote],
      onlineRunners: [],
      sessions: [],
      activeTarget: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      refreshSnapshot: async () => {},
      selectRemoteSession: () => {},
      clearRemoteTarget: () => {},
    } as unknown as AgentHubGlobalStore;
    const separateLocalHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, { store: stubStore, agentHub: separateLocalHub, isMobile: false }),
      ),
    );
    expect(separateLocalHtml).toContain('All devices');
    expect(separateLocalHtml).toContain('remote-status-dot online');

    const offlineOnlyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, {
          store: { ...stubStore, sessions: [] } as unknown as OsmatProductStore,
          agentHub: { ...separateLocalHub, runners: [offlineRemote, { ...makeRunner('ws-off-2'), online: false, localDirect: false }] } as unknown as AgentHubGlobalStore,
          isMobile: false,
        }),
      ),
    );
    expect(offlineOnlyHtml).toContain('All devices');
    expect(offlineOnlyHtml).not.toContain('remote-status-dot online');

    const selectedNative: string[] = [];
    let activeTarget: { runnerId: string; hubSessionId: string } | null = { runnerId: 'pc-local', hubSessionId: 'hub-1' };
    const runners = [{ id: 'pc-local', localDirect: true }];
    const sessions = [{ runnerId: 'pc-local', hubSessionId: 'hub-1', providerSessionId: 'osmat_native1', agent: 'osmat' }];
    const nativeIds = new Set(['native1']);

    applyExplicitRemoteSelection({ runnerId: 'pc-local', hubSessionId: 'hub-1' }, {
      nativeIds, runners, sessions, fromCache: true, verifiedLocalRunnerId: 'pc-local',
      onSelectNative: id => selectedNative.push(id),
      setActiveTarget: updater => { activeTarget = updater(activeTarget); },
    });
    expect(selectedNative).toEqual([]);
    expect(activeTarget).toEqual({ runnerId: 'pc-local', hubSessionId: 'hub-1' });

    applyExplicitRemoteSelection({ runnerId: 'pc-local', hubSessionId: 'hub-1' }, {
      nativeIds, runners, sessions, fromCache: false, verifiedLocalRunnerId: 'pc-local',
      onSelectNative: id => selectedNative.push(id),
      setActiveTarget: updater => { activeTarget = updater(activeTarget); },
    });
    expect(selectedNative).toEqual(['native1']);
    expect(activeTarget).toBeNull();
  });
});

describe('Wave 4 Codex composer stop, fast-interrupt & continue guards (#59)', () => {
  it('hides Stop on read-only desktop running, preserves starting fast-interrupt & stopping disabled state, and suppresses Continue during releasing_control', () => {
    const runner = makeRunner('ws-a');
    const roSession = makeSession({
      hubSessionId: 'hub_ro',
      providerSessionId: '019d7000-0000-7000-8000-000000000002',
      executionState: 'unknown',
      desktopActive: true,
      controlConnected: false,
      currentTurnId: null,
    });
    expect(isRemoteSessionRunning(roSession)).toBe(true);
    const noop = () => {};
    const noopAsync = async () => {};
    const renderComposer = (
      session: RemoteSessionInfo,
      opts: { isRemoteRunning?: boolean; controlPending?: boolean; cmdBusy?: boolean; turnTransition?: 'starting' | 'stopping' } = {},
    ) =>
      renderToStaticMarkup(createElement(AgentHubComposer, {
        session, runnerLabel: 'demo-pc', isMobile: false, isEn: true,
        isRemoteRunning: opts.isRemoteRunning ?? true,
        cmdBusy: opts.cmdBusy ?? false,
        controlPending: opts.controlPending ?? false,
        turnTransition: opts.turnTransition,
        browserOnline: true, promptDraft: '', queuedPrompt: '', attachments: [],
        setAttachments: noop, onPromptDraftChange: noop, onSubmitPrompt: noopAsync, onInterrupt: noop,
        onFlushQueuedNow: noop, onEditQueued: noop, onCancelQueued: noop,
      }));

    // Read-only desktop-running session hides Stop
    expect(renderComposer(roSession)).not.toContain('remote-interrupt-btn');
    // Controlled session with controlPending hides Stop
    const controlled = { ...roSession, controlConnected: true, executionState: 'running' };
    expect(renderComposer(controlled, { controlPending: true })).not.toContain('remote-interrupt-btn');
    // Controlled running session shows Stop enabled
    expect(renderComposer(controlled)).toContain('remote-interrupt-btn');
    // Fast-interrupt during turnTransition="starting" (even before controlConnected flips true and while cmdBusy=true) shows Stop ENABLED
    const startingHtml = renderComposer(
      { ...roSession, desktopActive: false, executionState: 'connecting' },
      { isRemoteRunning: false, cmdBusy: true, turnTransition: 'starting' },
    );
    expect(startingHtml).toContain('remote-interrupt-btn');
    expect(startingHtml).not.toMatch(/class="[^"]*remote-interrupt-btn[^"]*"[^>]*disabled/);
    // turnTransition="stopping" keeps Stop visible and disabled
    const stoppingHtml = renderComposer(controlled, { turnTransition: 'stopping' });
    expect(stoppingHtml).toContain('remote-interrupt-btn');
    expect(stoppingHtml).toMatch(/disabled=""[^>]*class="[^"]*remote-interrupt-btn|class="[^"]*remote-interrupt-btn[^"]*"[^>]*disabled/);

    // AgentHubMainStage suppresses Continue chip during releasing_control and shows it when interrupted
    const renderStage = (executionState: string) => {
      const target: RemoteSessionInfo = { ...roSession, desktopActive: false, executionState };
      const hub = {
        configured: true, loading: false, error: '', streamState: 'connected', browserOnline: true,
        gatewayPhase: 'connected', controlPhase: executionState === 'releasing_control' ? 'releasing' : 'readonly',
        lastSyncedAt: Date.now(), fromCache: false, runners: [runner], onlineRunners: [runner], sessions: [target],
        activeTarget: { runnerId: target.runnerId, hubSessionId: target.hubSessionId }, activeSession: target,
        activeRunner: runner, activeItems: [
          { id: 'u1', kind: 'user', text: 'Check tests', createdAt: 1 },
          { id: 's1', kind: 'system', text: 'Turn interrupted', createdAt: 2 },
        ],
        activeContext: null, activePlanSteps: [], activePendingApprovals: [], activePendingQuestions: [],
        loadingHistory: false, historyFailed: false, hasPendingOptimisticPrompt: false,
        queue: { items: [], enqueue: async () => true, busy: false, attachments: [], setAttachments: noop, migrateAttachments: noop, remove: async () => true, steer: async () => true },
        launchingKey: null, cmdBusy: false, resolvingIds: new Set<string>(), allPendingApprovals: [], allPendingQuestions: [],
        pendingCountForSession: () => 0, refreshSnapshot: noopAsync, refreshActiveHistory: noopAsync,
        selectRemoteSession: noop, clearRemoteTarget: noop, launchWorkspaceSession: async () => null,
        resumeCandidate: async () => null, changeSessionControl: async () => undefined, sendSessionCommand: async () => true,
        sendOptimisticPrompt: async () => true, retryOptimisticPrompt: async () => true, dismissOptimisticPrompt: noop,
        resolveApproval: async () => 'confirmed', answerQuestion: async () => true, delegateOsmatToRunner: async () => true,
      } as unknown as AgentHubGlobalStore;
      return renderToStaticMarkup(createElement(I18nProvider, { locale: 'en', setLocale: noop },
        createElement(AgentHubMainStage, { agentHub: hub, session: target, isMobile: false })));
    };
    expect(renderStage('releasing_control')).not.toContain('ah-continue-chip');
    expect(renderStage('interrupted')).toContain('ah-continue-chip');
  });
});
