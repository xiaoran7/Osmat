import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import {
  clearCachedRemoteSessionEvents,
  createRemotePreloader,
  migrateCachedRemoteSessionEvents,
  peekRemoteSession,
  remoteSessionCacheKey,
  setActiveRemoteCacheKey,
  setCachedRemoteSessionEvents,
} from '../src/state/agentHubPreload';

const RUNNER_ID = 'pc-cache-test';

function makeHeavyEvent(hubSessionId: string, cursor: number, charCount: number): RemoteEventEnvelope {
  return {
    cursor,
    runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'history/snapshot',
        hub_session_id: hubSessionId,
        raw: {
          params: {
            items: [
              { id: `msg-${cursor}`, kind: 'message', role: 'assistant', text: 'x'.repeat(charCount) },
            ],
          },
        },
      },
    },
  };
}

function makeRetryEvents(cursor: number, hubSessionId = 'hub-direct'): RemoteEventEnvelope[] {
  return [
    {
      cursor,
      runner_id: RUNNER_ID,
      payload: {
        type: 'event',
        event: {
          kind: 'error',
          hub_session_id: hubSessionId,
          raw: {
            emittedAtMs: 2000,
            params: { turnId: 'turn-1', willRetry: true, error: { message: 'Reconnecting... 1/5' } },
          },
        },
      },
    },
    {
      cursor,
      runner_id: RUNNER_ID,
      payload: {
        type: 'event',
        event: {
          kind: 'item/completed',
          hub_session_id: hubSessionId,
          raw: {
            emittedAtMs: 7000,
            params: { turnId: 'turn-1', item: { id: 'reply-1', type: 'agentMessage', text: 'recovered' } },
          },
        },
      },
    },
  ];
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearCachedRemoteSessionEvents();
});

describe('Remote session cache eviction pinning', () => {
  it('accounts for command-only attachment changes without double-counting them on live appends', () => {
    const active = { runnerId: RUNNER_ID, hubSessionId: 'active' };
    const background = { runnerId: RUNNER_ID, hubSessionId: 'other' };
    const prompt = { text: 'photo', attachments: [{ name: 'pic', media_type: 'image/png', data: 'x'.repeat(3_500_000) }] };
    const events = [makeHeavyEvent('active', 1, 100)];
    setActiveRemoteCacheKey(remoteSessionCacheKey(RUNNER_ID, 'active'));
    setCachedRemoteSessionEvents(RUNNER_ID, 'active', events, 1);
    setCachedRemoteSessionEvents(RUNNER_ID, 'other', [], 0, {
      commands: [{ receipt: null, command: {
        client_cmd_id: 'open', hub_session_id: 'other', host_generation: null,
        command: { action: 'connect', mode: 'create', workspace_path: '/work', initial_prompt: prompt },
      } }],
    });
    expect(peekRemoteSession(background)).toBeDefined();
    setCachedRemoteSessionEvents(RUNNER_ID, 'active', events, 1, {
      commands: [{ receipt: null, command: {
        client_cmd_id: 'send', hub_session_id: 'active', host_generation: null,
        command: { action: 'send_prompt', ...prompt },
      } }],
    });
    expect(peekRemoteSession(background)).toBeUndefined();
    setCachedRemoteSessionEvents(RUNNER_ID, 'other', [makeHeavyEvent('other', 1, 2_000_000)], 1);
    setCachedRemoteSessionEvents(RUNNER_ID, 'active', [...events, makeHeavyEvent('active', 2, 50)], 2, { preserveHttpCursor: true });
    expect(peekRemoteSession(active)?.commands).toHaveLength(1);
    expect(peekRemoteSession(background)).toBeDefined();
  });

  it('preserves the pinned active session when background preloads exceed 12 MiB and evicts background entries instead', () => {
    const activeTarget = { runnerId: RUNNER_ID, hubSessionId: 'hub-active' };
    const bg1 = { runnerId: RUNNER_ID, hubSessionId: 'hub-bg-1' };
    const bg2 = { runnerId: RUNNER_ID, hubSessionId: 'hub-bg-2' };

    setActiveRemoteCacheKey(remoteSessionCacheKey(activeTarget.runnerId, activeTarget.hubSessionId));
    // Active ~2 MiB (1M UTF-16 chars * 2 bytes), oldest in cache
    setCachedRemoteSessionEvents(activeTarget.runnerId, activeTarget.hubSessionId, [makeHeavyEvent('hub-active', 10, 1_000_000)], 10);
    // bg1 ~7 MiB -> total ~9 MiB (<= 12 MiB)
    setCachedRemoteSessionEvents(bg1.runnerId, bg1.hubSessionId, [makeHeavyEvent('hub-bg-1', 20, 3_500_000)], 20);
    expect(peekRemoteSession(activeTarget)?.cursorMeta.cursor).toBe(10);
    expect(peekRemoteSession(bg1)?.cursorMeta.cursor).toBe(20);

    // bg2 ~7 MiB -> total ~16 MiB (> 12 MiB): must evict bg1, NOT the pinned active session
    setCachedRemoteSessionEvents(bg2.runnerId, bg2.hubSessionId, [makeHeavyEvent('hub-bg-2', 30, 3_500_000)], 30);
    expect(peekRemoteSession(activeTarget)?.cursorMeta.cursor).toBe(10);
    expect(peekRemoteSession(bg1)).toBeUndefined();
    expect(peekRemoteSession(bg2)?.cursorMeta.cursor).toBe(30);
  });

  it('preserves the pinned active session when background entries exceed MAX_PRELOAD_ENTRIES (16)', () => {
    const activeTarget = { runnerId: RUNNER_ID, hubSessionId: 'hub-active-lru' };
    setActiveRemoteCacheKey(remoteSessionCacheKey(activeTarget.runnerId, activeTarget.hubSessionId));
    setCachedRemoteSessionEvents(activeTarget.runnerId, activeTarget.hubSessionId, [makeHeavyEvent('hub-active-lru', 1, 100)], 1);

    for (let i = 0; i < 18; i += 1) {
      setCachedRemoteSessionEvents(RUNNER_ID, `hub-bg-${i}`, [makeHeavyEvent(`hub-bg-${i}`, i + 2, 100)], i + 2);
    }

    expect(peekRemoteSession(activeTarget)?.cursorMeta.cursor).toBe(1);
    expect(peekRemoteSession({ runnerId: RUNNER_ID, hubSessionId: 'hub-bg-0' })).toBeUndefined();
    expect(peekRemoteSession({ runnerId: RUNNER_ID, hubSessionId: 'hub-bg-17' })?.cursorMeta.cursor).toBe(19);
  });

  it('unpins the active session when setActiveRemoteCacheKey(null) or clearCachedRemoteSessionEvents() is called', () => {
    const activeTarget = { runnerId: RUNNER_ID, hubSessionId: 'hub-unpin' };
    setActiveRemoteCacheKey(remoteSessionCacheKey(activeTarget.runnerId, activeTarget.hubSessionId));
    setCachedRemoteSessionEvents(activeTarget.runnerId, activeTarget.hubSessionId, [makeHeavyEvent('hub-unpin', 10, 3_500_000)], 10);

    // Unpin active session, then write > 12 MiB of background entries so the former active entry is freed
    setActiveRemoteCacheKey(null);
    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-other-1', [makeHeavyEvent('hub-other-1', 20, 3_500_000)], 20);
    expect(peekRemoteSession(activeTarget)).toBeUndefined();
  });

  it('pins active session via preloader.update and handles oversized background preload without throwing', async () => {
    vi.useFakeTimers();
    const runner: RemoteRunnerInfo = {
      id: RUNNER_ID,
      deviceName: 'Workstation',
      online: true,
      hasFullDiscovery: true,
      availableAgents: ['codex'],
      workspaces: [],
      candidates: [],
      hostGeneration: 'gen-1',
    };
    const makeSession = (hubSessionId: string, lastActivityAtMs: number): RemoteSessionInfo => ({
      hubSessionId,
      runnerId: RUNNER_ID,
      providerSessionId: `prov-${hubSessionId}`,
      title: hubSessionId,
      agent: 'codex',
      workspacePath: '/repo',
      executionState: 'idle',
      controlConnected: false,
      hostGeneration: 'gen-1',
      online: true,
      lastActivityAtMs,
    });

    const active = makeSession('hub-fg', 100);
    const hugeBg = makeSession('hub-huge-bg', 90);
    const sessions = [active, hugeBg];

    // Seed active session (~8 MiB)
    setCachedRemoteSessionEvents(RUNNER_ID, active.hubSessionId, [makeHeavyEvent(active.hubSessionId, 11, 4_000_000)], 11);

    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.includes('/sessions/')) {
        return Response.json({
          binding: { hub_session_id: hugeBg.hubSessionId, provider_session_id: hugeBg.providerSessionId, execution_state: 'idle' },
          cursor: 50,
          commands: [],
        });
      }
      // ~6 MiB payload: active (8 MiB) + hugeBg (6 MiB) = 14 MiB > 12 MiB
      return Response.json({ events: [makeHeavyEvent(hugeBg.hubSessionId, 50, 3_000_000)], has_more: false });
    }));

    const preloader = createRemotePreloader(() => ({
      runners: [runner],
      sessions,
      alreadyPreviewed: new Set<string>(),
    }));
    try {
      preloader.update(sessions, { runnerId: RUNNER_ID, hubSessionId: active.hubSessionId });
      await vi.advanceTimersByTimeAsync(50);
      // Active session must remain intact even when background preload exceeds remaining budget
      expect(peekRemoteSession({ runnerId: RUNNER_ID, hubSessionId: active.hubSessionId })?.cursorMeta.cursor).toBe(11);
    } finally {
      preloader.clear();
      await vi.runAllTimersAsync();
    }
  });

  it('transfers active pin when migrating a large pinned session cache (> 6 MiB) to takeover ownerId', () => {
    const sourceTarget = { runnerId: RUNNER_ID, hubSessionId: 'hub-source' };
    const ownerTarget = { runnerId: RUNNER_ID, hubSessionId: 'hub-owner' };

    // 4M UTF-16 chars -> ~8 MiB estimated; source + owner (~16 MiB) exceeds MAX_PRELOAD_BYTES (12 MiB)
    setCachedRemoteSessionEvents(RUNNER_ID, sourceTarget.hubSessionId, [makeHeavyEvent(sourceTarget.hubSessionId, 10, 4_000_000)], 10);
    setActiveRemoteCacheKey(remoteSessionCacheKey(RUNNER_ID, sourceTarget.hubSessionId));

    const migrated = migrateCachedRemoteSessionEvents(RUNNER_ID, sourceTarget.hubSessionId, ownerTarget.hubSessionId);
    expect(migrated).toBe(true);
    expect(peekRemoteSession(sourceTarget)).toBeUndefined();

    const ownerEntry = peekRemoteSession(ownerTarget);
    expect(ownerEntry).toBeDefined();
    expect(ownerEntry?.events).toHaveLength(1);
    expect((ownerEntry?.events[0]?.payload.event as { hub_session_id?: string })?.hub_session_id).toBe(ownerTarget.hubSessionId);
    expect(ownerEntry?.cursorMeta.cursor).toBe(0);

    // Owner must now be pinned against subsequent background preload eviction
    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-bg-after', [makeHeavyEvent('hub-bg-after', 20, 3_000_000)], 20);
    expect(peekRemoteSession(ownerTarget)?.events).toHaveLength(1);
    expect(peekRemoteSession({ runnerId: RUNNER_ID, hubSessionId: 'hub-bg-after' })).toBeUndefined();
  });
});

describe('Non-incremental direct-mode retry computation', () => {
  it('keeps pausedMs constant at 5000 ms across repeated non-incremental direct-mode cache writes', () => {
    const target = { runnerId: RUNNER_ID, hubSessionId: 'hub-direct' };
    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-direct', makeRetryEvents(0), 0, { direct: true });
    expect(peekRemoteSession(target)?.retries?.get('turn-1')?.pausedMs).toBe(5000);

    // Second non-incremental write with fresh array references
    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-direct', makeRetryEvents(0), 0, { direct: true });
    expect(peekRemoteSession(target)?.retries?.get('turn-1')?.pausedMs).toBe(5000);

    // Third non-incremental write even without explicit direct option when cursor === 0
    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-direct', makeRetryEvents(0), 0);
    expect(peekRemoteSession(target)?.retries?.get('turn-1')?.pausedMs).toBe(5000);
  });

  it('does not double-count pausedMs on non-incremental cursor===0 writes without direct flag', () => {
    const target = { runnerId: RUNNER_ID, hubSessionId: 'hub-zero-cursor' };
    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-zero-cursor', makeRetryEvents(0, 'hub-zero-cursor'), 0);
    expect(peekRemoteSession(target)?.retries?.get('turn-1')?.pausedMs).toBe(5000);

    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-zero-cursor', makeRetryEvents(0, 'hub-zero-cursor'), 0);
    expect(peekRemoteSession(target)?.retries?.get('turn-1')?.pausedMs).toBe(5000);
  });

  it('preserves O(1) incremental retry accumulation on appended events and gateway snapshot compaction', () => {
    const target = { runnerId: RUNNER_ID, hubSessionId: 'hub-gw' };
    const ev1: RemoteEventEnvelope = {
      cursor: 2,
      runner_id: RUNNER_ID,
      payload: {
        type: 'event',
        event: {
          kind: 'error',
          hub_session_id: 'hub-gw',
          raw: { emittedAtMs: 2000, params: { turnId: 'turn-1', willRetry: true, error: { message: 'Reconnecting... 1/5' } } },
        },
      },
    };
    const ev2: RemoteEventEnvelope = {
      cursor: 7,
      runner_id: RUNNER_ID,
      payload: {
        type: 'event',
        event: {
          kind: 'item/completed',
          hub_session_id: 'hub-gw',
          raw: { emittedAtMs: 7000, params: { turnId: 'turn-1', item: { id: 'r1', type: 'agentMessage', text: 'ok' } } },
        },
      },
    };

    // Incremental append: ev1 -> [ev1, ev2]
    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-gw', [ev1], 2);
    expect(peekRemoteSession(target)?.retries?.get('turn-1')?.sinceMs).toBe(2000);
    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-gw', [ev1, ev2], 7);
    expect(peekRemoteSession(target)?.retries?.get('turn-1')).toEqual({ cursor: 7, pausedMs: 5000 });

    // Non-incremental gateway snapshot compaction (cursor > 0, same replayEpoch) retains pausedMs
    const snap = makeHeavyEvent('hub-gw', 13, 10);
    setCachedRemoteSessionEvents(RUNNER_ID, 'hub-gw', [snap], 13);
    expect(peekRemoteSession(target)?.retries?.get('turn-1')).toEqual({ cursor: 7, pausedMs: 5000 });
  });
});

describe('Incremental remote cache byte accounting', () => {
  function makeDeltaEvent(hubSessionId: string, cursor: number, delta: string): RemoteEventEnvelope {
    return {
      cursor,
      runner_id: RUNNER_ID,
      payload: {
        type: 'event',
        event: {
          kind: 'item/agentMessage/delta',
          hub_session_id: hubSessionId,
          raw: { params: { delta } },
        },
      },
    };
  }

  it('matches fresh-write estBytes exactly across prefix-preserving appends without rescanning prefix items', () => {
    const incTarget = { runnerId: RUNNER_ID, hubSessionId: 'hub-inc-bytes' };
    const freshTarget = { runnerId: RUNNER_ID, hubSessionId: 'hub-fresh-bytes' };
    let prefixTextReads = 0;
    const prefixItem: Record<string, unknown> = { id: 'msg-1', kind: 'message', role: 'assistant' };
    Object.defineProperty(prefixItem, 'text', {
      enumerable: true,
      get() {
        prefixTextReads += 1;
        return 'x'.repeat(2048);
      },
    });
    const snapshot: RemoteEventEnvelope = {
      cursor: 1,
      runner_id: RUNNER_ID,
      payload: {
        type: 'event',
        event: {
          kind: 'history/snapshot',
          hub_session_id: incTarget.hubSessionId,
          raw: { params: { items: [prefixItem] } },
        },
      },
    };
    const delta1 = makeDeltaEvent(incTarget.hubSessionId, 2, 'hello world');
    const delta2 = makeDeltaEvent(incTarget.hubSessionId, 3, 'streaming chunk');

    setCachedRemoteSessionEvents(RUNNER_ID, incTarget.hubSessionId, [snapshot], 1);
    const readsAfterInitial = prefixTextReads;
    expect(readsAfterInitial).toBeGreaterThan(0);

    // Prefix-preserving appends and same-length shallow copy must not rescan prefixItem
    setCachedRemoteSessionEvents(RUNNER_ID, incTarget.hubSessionId, [snapshot, delta1], 2, { preserveHttpCursor: true });
    setCachedRemoteSessionEvents(RUNNER_ID, incTarget.hubSessionId, [snapshot, delta1], 2, { preserveHttpCursor: true });
    setCachedRemoteSessionEvents(RUNNER_ID, incTarget.hubSessionId, [snapshot, delta1, delta2], 3, { preserveHttpCursor: true });
    expect(prefixTextReads).toBe(readsAfterInitial);

    // Fresh write of identical events must yield exact same estBytes
    const freshEvents = [makeHeavyEvent(freshTarget.hubSessionId, 1, 2048), delta1, delta2];
    setCachedRemoteSessionEvents(RUNNER_ID, freshTarget.hubSessionId, freshEvents, 3);
    expect(peekRemoteSession(incTarget)?.estBytes).toBe(peekRemoteSession(freshTarget)?.estBytes);
  });

  it('does not reuse bytes if only the middle of the previous prefix changed', () => {
    const target = { runnerId: RUNNER_ID, hubSessionId: 'hub-middle' };
    const fresh = { runnerId: RUNNER_ID, hubSessionId: 'hub-middle-fresh' };
    const head = makeDeltaEvent(target.hubSessionId, 1, 'first');
    const tail = makeDeltaEvent(target.hubSessionId, 3, 'third');
    const replacement = [head, makeHeavyEvent(target.hubSessionId, 2, 5000), tail, makeDeltaEvent(target.hubSessionId, 4, 'new')];
    setCachedRemoteSessionEvents(RUNNER_ID, target.hubSessionId, [head, makeDeltaEvent(target.hubSessionId, 2, 'old'), tail], 3);
    setCachedRemoteSessionEvents(RUNNER_ID, target.hubSessionId, replacement, 4);
    setCachedRemoteSessionEvents(RUNNER_ID, fresh.hubSessionId, replacement, 4);
    expect(peekRemoteSession(target)?.estBytes).toBe(peekRemoteSession(fresh)?.estBytes);
  });

  it('falls back to a full rescan when the prefix head changes, events are truncated, or compacted', () => {
    const target = { runnerId: RUNNER_ID, hubSessionId: 'hub-fallback-bytes' };
    const heavyHead = makeHeavyEvent(target.hubSessionId, 1, 5000);
    const tail = makeDeltaEvent(target.hubSessionId, 2, 'tail');
    setCachedRemoteSessionEvents(RUNNER_ID, target.hubSessionId, [heavyHead, tail], 2);
    const initialBytes = peekRemoteSession(target)?.estBytes ?? 0;

    // Head replaced while tail reference stays the same: must rescan and reflect smaller head
    const smallHead = makeHeavyEvent(target.hubSessionId, 1, 10);
    setCachedRemoteSessionEvents(RUNNER_ID, target.hubSessionId, [smallHead, tail], 2);
    const expectedAfterHeadReplace = (() => {
      setCachedRemoteSessionEvents(RUNNER_ID, 'hub-ref-head', [smallHead, tail], 2);
      return peekRemoteSession({ runnerId: RUNNER_ID, hubSessionId: 'hub-ref-head' })?.estBytes;
    })();
    expect(peekRemoteSession(target)?.estBytes).toBe(expectedAfterHeadReplace);
    expect(peekRemoteSession(target)?.estBytes).toBeLessThan(initialBytes);

    // Truncation to a shorter prefix must also rescan
    setCachedRemoteSessionEvents(RUNNER_ID, target.hubSessionId, [smallHead], 1);
    const expectedAfterTruncate = (() => {
      setCachedRemoteSessionEvents(RUNNER_ID, 'hub-ref-trunc', [smallHead], 1);
      return peekRemoteSession({ runnerId: RUNNER_ID, hubSessionId: 'hub-ref-trunc' })?.estBytes;
    })();
    expect(peekRemoteSession(target)?.estBytes).toBe(expectedAfterTruncate);
  });

  it('preserves 12 MiB LRU eviction accuracy when sessions grow via incremental appends', () => {
    const activeTarget = { runnerId: RUNNER_ID, hubSessionId: 'hub-inc-active' };
    const bg1 = { runnerId: RUNNER_ID, hubSessionId: 'hub-inc-bg1' };
    const bg2 = { runnerId: RUNNER_ID, hubSessionId: 'hub-inc-bg2' };
    setActiveRemoteCacheKey(remoteSessionCacheKey(activeTarget.runnerId, activeTarget.hubSessionId));

    // Seed active (~2 MiB), bg1 (~6 MiB), bg2 (~3 MiB) -> total ~11 MiB (<= 12 MiB)
    setCachedRemoteSessionEvents(RUNNER_ID, activeTarget.hubSessionId, [makeHeavyEvent(activeTarget.hubSessionId, 1, 1_000_000)], 1);
    setCachedRemoteSessionEvents(RUNNER_ID, bg1.hubSessionId, [makeHeavyEvent(bg1.hubSessionId, 1, 3_000_000)], 1);
    const bg2Head = makeHeavyEvent(bg2.hubSessionId, 1, 1_500_000);
    setCachedRemoteSessionEvents(RUNNER_ID, bg2.hubSessionId, [bg2Head], 1);
    expect(peekRemoteSession(bg1)).toBeDefined();

    // Incrementally append ~2 MiB to bg2 -> total ~13 MiB (> 12 MiB): evicts bg1, keeps pinned active and bg2
    const bg2Append = makeHeavyEvent(bg2.hubSessionId, 2, 1_000_000);
    setCachedRemoteSessionEvents(RUNNER_ID, bg2.hubSessionId, [bg2Head, bg2Append], 2, { preserveHttpCursor: true });
    expect(peekRemoteSession(activeTarget)).toBeDefined();
    expect(peekRemoteSession(bg1)).toBeUndefined();
    expect(peekRemoteSession(bg2)?.events).toHaveLength(2);
  });
});
