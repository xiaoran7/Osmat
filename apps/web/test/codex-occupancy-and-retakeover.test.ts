/**
 * Regression suite for Codex controlled-owner precedence, post-release desktop occupancy
 * recovery, and re-takeover identity state migration continuity (N=20 probes).
 * Author: Tanner
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { buildAgentHubSidebarModel, enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { migrateRemoteHubIdentityState } from '../src/lib/remoteCandidateConnect';
import {
  clearCachedRemoteSessionEvents,
  getCachedRemoteSessionEvents,
  migrateCachedRemoteSessionEvents,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';
import {
  migrateRemoteSessionQuotes,
  readRemoteSessionQuotes,
  writeRemoteSessionQuotes,
} from '../src/components/AgentHubComposerDock';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import { buildSessionDraftScopeKey, type DraftScopeIdentity } from '../src/state/useSharedDraft';
import {
  migrateScrollPosition,
  readHistoryStart,
  readMessageAnchor,
  readScrollPosition,
  readSessionDraft,
  resetScrollPositionMemory,
  saveScrollPosition,
  writeSessionDraft,
} from '../src/utils/experienceContinuity';

const PROBE_RUNS = 20;
const SCOPE: DraftScopeIdentity = { endpoint: 'https://gw.example.com', account: 'alice', explicitAccount: true };

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

function makeCodexSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'pc-1',
    hubSessionId: 'hub-owner',
    hostGeneration: 'gen-1',
    title: 'Codex thread',
    agent: 'codex',
    workspacePath: '/repo/osmat',
    providerSessionId: 'codex-thread-001',
    online: true,
    executionState: 'idle',
    controlConnected: false,
    currentTurnId: null,
    ...overrides,
  };
}

function makeCodexRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'pc-1',
    online: true,
    hostGeneration: 'gen-1',
    workspaces: ['/repo/osmat'],
    workspaceLabels: {},
    remoteFsSupported: true,
    candidates: [
      {
        provider: 'codex',
        providerSessionId: 'codex-thread-001',
        title: 'Codex thread',
        workspacePath: '/repo/osmat',
        executionState: 'running',
        desktopActive: true,
        lastActivityAtMs: 500,
      },
    ],
    ...overrides,
  };
}

function makeEvent(seq: number, hubSessionId: string, text: string): RemoteEventEnvelope {
  return {
    seq,
    hub_session_id: hubSessionId,
    payload: {
      event: {
        type: 'assistant_message',
        hub_session_id: hubSessionId,
        text,
      },
    },
  } as unknown as RemoteEventEnvelope;
}

describe('Codex owner precedence, occupancy recovery, and re-takeover migration', () => {
  beforeEach(() => {
    const localStorage = createMemoryStorage();
    const sessionStorage = createMemoryStorage();
    vi.stubGlobal('window', {
      localStorage,
      sessionStorage,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    clearCachedRemoteSessionEvents();
    clearPlatformTenantCaches();
    resetScrollPositionMemory();
  });

  afterEach(() => {
    clearCachedRemoteSessionEvents();
    clearPlatformTenantCaches();
    resetScrollPositionMemory();
    vi.unstubAllGlobals();
  });

  it('prevents preview siblings from promoting or evicting the controlled Codex owner (N=20)', () => {
    let evictions = 0;

    for (let i = 0; i < PROBE_RUNS; i++) {
      const pid = `codex-thread-owner-${i}`;
      const owner = makeCodexSession({
        hubSessionId: `hub-owner-${i}`,
        providerSessionId: pid,
        controlConnected: true,
        executionState: 'idle',
        lastActivityAtMs: 100,
      });
      const preview = makeCodexSession({
        hubSessionId: `hub-preview-${i}`,
        providerSessionId: pid,
        controlConnected: false,
        executionState: 'idle',
        lastActivityAtMs: 200,
      });
      const runner = makeCodexRunner({
        candidates: [
          {
            provider: 'codex',
            providerSessionId: pid,
            title: 'Codex thread',
            workspacePath: '/repo/osmat',
            executionState: 'running',
            desktopActive: true,
            lastActivityAtMs: 600 + i,
          },
        ],
      });

      const order = i % 2 === 0 ? [owner, preview] : [preview, owner];
      const enriched = enrichSessionsWithRunners(order, [runner]);
      const enrichedPreview = enriched.find((s) => s.hubSessionId === preview.hubSessionId)!;
      expect(enrichedPreview.executionState).toBe('idle');
      expect(enrichedPreview.desktopActive).toBe(false);

      const sidebar = buildAgentHubSidebarModel({
        runners: [runner],
        sessions: enriched,
        selectedRunnerId: 'pc-1',
        selectedAgentId: 'all',
        searchQuery: '',
        pendingCountForSession: () => 0,
      });
      const winner = sidebar.items.find((item) => item.providerSessionId === pid);
      if (winner?.hubSessionId !== owner.hubSessionId || !winner?.controlConnected) {
        evictions += 1;
      }
    }

    expect(evictions).toBe(0);
  });

  it('ranks controlConnected above statusPriority even if a non-owner sibling is already running', () => {
    const runner = makeCodexRunner({ candidates: [] });
    const owner = makeCodexSession({
      hubSessionId: 'hub-z-owner',
      controlConnected: true,
      executionState: 'idle',
      lastActivityAtMs: 100,
    });
    const runningPreview = makeCodexSession({
      hubSessionId: 'hub-a-preview',
      controlConnected: false,
      executionState: 'running',
      desktopActive: true,
      lastActivityAtMs: 900,
    });

    for (const pair of [[owner, runningPreview], [runningPreview, owner]]) {
      const sidebar = buildAgentHubSidebarModel({
        runners: [runner],
        sessions: pair,
        selectedRunnerId: 'pc-1',
        selectedAgentId: 'all',
        searchQuery: '',
        pendingCountForSession: () => 0,
      });
      expect(sidebar.items).toHaveLength(1);
      expect(sidebar.items[0]?.hubSessionId).toBe('hub-z-owner');
      expect(sidebar.items[0]?.controlConnected).toBe(true);
    }
  });

  it('allows a valid preview sibling to promote when a controlled sibling has a stale hostGeneration', () => {
    const runner = makeCodexRunner({ hostGeneration: 'gen-2' });
    const staleOwner = makeCodexSession({
      hubSessionId: 'hub-stale-owner',
      hostGeneration: 'gen-1',
      controlConnected: true,
      executionState: 'idle',
    });
    const freshPreview = makeCodexSession({
      hubSessionId: 'hub-fresh-preview',
      hostGeneration: 'gen-2',
      controlConnected: false,
      executionState: 'idle',
      lastActivityAtMs: 100,
    });
    const enriched = enrichSessionsWithRunners([staleOwner, freshPreview], [runner]);
    const preview = enriched.find((s) => s.hubSessionId === 'hub-fresh-preview')!;
    expect(preview.executionState).toBe('running');
    expect(preview.desktopActive).toBe(true);
  });

  it('surfaces renewed desktop occupancy after release when sessionActivityAt is undefined (N=20)', () => {
    let suppressed = 0;

    for (let i = 0; i < PROBE_RUNS; i++) {
      const releaseAt = 1_000 + i * 10;
      const released = makeCodexSession({
        hubSessionId: `hub-released-${i}`,
        providerSessionId: `codex-rel-${i}`,
        executionState: 'unknown',
        controlConnected: false,
        bindingStateAtMs: releaseAt,
        lastActivityAtMs: undefined,
        desktopActive: false,
      });

      // Settled candidate must settle to idle with desktopActive: false
      const settledRunner = makeCodexRunner({
        candidates: [
          {
            provider: 'codex',
            providerSessionId: `codex-rel-${i}`,
            title: 'Codex thread',
            workspacePath: '/repo/osmat',
            executionState: 'idle',
            desktopActive: false,
            lastActivityAtMs: releaseAt,
          },
        ],
      });
      const settled = enrichSessionsWithRunners([released], [settledRunner])[0]!;
      expect(settled.executionState).toBe('idle');
      expect(settled.desktopActive).toBe(false);

      // Authoritative live desktopActive: true must surface even when workstation timestamp <= client bindingStateAtMs
      const laggingLiveRunner = makeCodexRunner({
        candidates: [
          {
            provider: 'codex',
            providerSessionId: `codex-rel-${i}`,
            title: 'Codex thread',
            workspacePath: '/repo/osmat',
            executionState: 'running',
            desktopActive: true,
            lastActivityAtMs: releaseAt,
          },
        ],
      });
      const laggingLive = enrichSessionsWithRunners([released], [laggingLiveRunner])[0]!;
      expect(laggingLive.executionState).toBe('running');
      expect(laggingLive.desktopActive).toBe(true);

      // Renewed desktop activity strictly newer than bindingStateAtMs must surface
      const activeRunner = makeCodexRunner({
        candidates: [
          {
            provider: 'codex',
            providerSessionId: `codex-rel-${i}`,
            title: 'Codex thread',
            workspacePath: '/repo/osmat',
            executionState: 'running',
            desktopActive: true,
            lastActivityAtMs: releaseAt + 50,
          },
        ],
      });
      const recovered = enrichSessionsWithRunners([released], [activeRunner])[0]!;
      if (recovered.executionState !== 'running' || recovered.desktopActive !== true) {
        suppressed += 1;
      }
    }

    expect(suppressed).toBe(0);
  });

  it('preserves fresh draft, quotes, scroll anchor, and newer cached events on re-takeover (N=20)', () => {
    let lostDrafts = 0;
    let lostScrolls = 0;
    let lostCaches = 0;

    for (let i = 0; i < PROBE_RUNS; i++) {
      const runnerId = `pc-rt-${i}`;
      const previewHub = `hub-preview-${i}`;
      const ownerHub = `hub-owner-${i}`;
      const fromDraftKey = buildSessionDraftScopeKey({ runnerId, hubSessionId: previewHub }, SCOPE);
      const toDraftKey = buildSessionDraftScopeKey({ runnerId, hubSessionId: ownerHub }, SCOPE);

      // Seed stale pre-release owner state
      writeSessionDraft(toDraftKey, `stale owner draft ${i}`);
      writeRemoteSessionQuotes(toDraftKey, [{ id: `q-old-${i}`, label: 'Old', text: `stale quote ${i}` }]);
      saveScrollPosition(`ah:${runnerId}::${ownerHub}`, 120, 2, { id: `ev::${ownerHub}::1`, offset: 8 });
      setCachedRemoteSessionEvents(runnerId, ownerHub, [makeEvent(1, ownerHub, 'before release')], 1_000);

      // Seed fresh preview state accumulated after release
      writeSessionDraft(fromDraftKey, `fresh preview draft ${i}`);
      writeRemoteSessionQuotes(fromDraftKey, [{ id: `q-new-${i}`, label: 'New', text: `fresh quote ${i}` }]);
      saveScrollPosition(`ah:${runnerId}::${previewHub}`, 840 + i, 14, { id: `ev::${previewHub}::5`, offset: 24 });
      setCachedRemoteSessionEvents(
        runnerId,
        previewHub,
        [makeEvent(1, previewHub, 'before release'), makeEvent(2, previewHub, 'desktop reply')],
        2_000,
      );

      expect(
        migrateRemoteHubIdentityState({
          runnerId,
          fromHubSessionId: previewHub,
          toHubSessionId: ownerHub,
          draftScope: SCOPE,
          overwriteIfPresent: true,
        }),
      ).toBe(true);

      if (
        readSessionDraft(toDraftKey) !== `fresh preview draft ${i}`
        || readRemoteSessionQuotes(toDraftKey).map((q) => q.text)[0] !== `fresh quote ${i}`
      ) {
        lostDrafts += 1;
      }

      if (
        readScrollPosition(`ah:${runnerId}::${ownerHub}`) !== 840 + i
        || readHistoryStart(`ah:${runnerId}::${ownerHub}`) !== 14
        || readMessageAnchor(`ah:${runnerId}::${ownerHub}`)?.id !== `ev::${ownerHub}::5`
      ) {
        lostScrolls += 1;
      }

      const cached = getCachedRemoteSessionEvents(runnerId, ownerHub);
      if (!cached || cached.events.length !== 2) {
        lostCaches += 1;
      }
    }

    expect(lostDrafts).toBe(0);
    expect(lostScrolls).toBe(0);
    expect(lostCaches).toBe(0);
  });

  it('decouples independent draft and quote migration without breaking default non-overwrite guards', () => {
    // 1. Source has only draft (no quotes), target has only stale quote (no draft) -> draft migrates independently
    const fromDraftOnly = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-ind-src-1' }, SCOPE);
    const toDraftOnly = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-ind-dst-1' }, SCOPE);
    writeSessionDraft(fromDraftOnly, 'independent draft');
    writeRemoteSessionQuotes(toDraftOnly, [{ id: 'q-existing', label: 'Keep', text: 'existing quote' }]);
    migrateRemoteHubIdentityState({
      runnerId: 'pc-1',
      fromHubSessionId: 'hub-ind-src-1',
      toHubSessionId: 'hub-ind-dst-1',
      draftScope: SCOPE,
    });
    expect(readSessionDraft(toDraftOnly)).toBe('independent draft');
    expect(readRemoteSessionQuotes(toDraftOnly).map((q) => q.text)).toEqual(['existing quote']);

    // 2. Source has only quote (no draft), target has only stale draft (no quotes) -> quote migrates independently
    const fromQuoteOnly = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-ind-src-2' }, SCOPE);
    const toQuoteOnly = buildSessionDraftScopeKey({ runnerId: 'pc-1', hubSessionId: 'hub-ind-dst-2' }, SCOPE);
    writeRemoteSessionQuotes(fromQuoteOnly, [{ id: 'q-new', label: 'New', text: 'independent quote' }]);
    writeSessionDraft(toQuoteOnly, 'existing draft');
    migrateRemoteHubIdentityState({
      runnerId: 'pc-1',
      fromHubSessionId: 'hub-ind-src-2',
      toHubSessionId: 'hub-ind-dst-2',
      draftScope: SCOPE,
    });
    expect(readSessionDraft(toQuoteOnly)).toBe('existing draft');
    expect(readRemoteSessionQuotes(toQuoteOnly).map((q) => q.text)).toEqual(['independent quote']);

    // 3. Direct helper overwriteIfPresent=true vs default false
    saveScrollPosition('ah:pc-1::s-from', 500, 4, { id: 'a1', offset: 10 });
    saveScrollPosition('ah:pc-1::s-to', 100, 1, { id: 'a0', offset: 2 });
    expect(migrateScrollPosition('ah:pc-1::s-from', 'ah:pc-1::s-to')).toBe(false);
    expect(migrateScrollPosition('ah:pc-1::s-from', 'ah:pc-1::s-to', undefined, true)).toBe(true);
    expect(readScrollPosition('ah:pc-1::s-to')).toBe(500);

    writeRemoteSessionQuotes('q-from', [{ id: 'q1', label: 'L', text: 'new' }]);
    writeRemoteSessionQuotes('q-to', [{ id: 'q0', label: 'L', text: 'old' }]);
    expect(migrateRemoteSessionQuotes('q-from', 'q-to')).toBe(false);
    expect(migrateRemoteSessionQuotes('q-from', 'q-to', true)).toBe(true);
    expect(readRemoteSessionQuotes('q-to').map((q) => q.text)).toEqual(['new']);

    // 4. Older smaller source cache does not regress newer richer target cache even with overwriteIfPresent=true
    setCachedRemoteSessionEvents('pc-1', 'hub-older', [makeEvent(1, 'hub-older', 'old')], 1_000);
    setCachedRemoteSessionEvents(
      'pc-1',
      'hub-newer',
      [makeEvent(1, 'hub-newer', 'one'), makeEvent(2, 'hub-newer', 'two')],
      5_000,
    );
    expect(migrateCachedRemoteSessionEvents('pc-1', 'hub-older', 'hub-newer', true)).toBe(false);
    expect(getCachedRemoteSessionEvents('pc-1', 'hub-newer')?.events).toHaveLength(2);
  });
});
