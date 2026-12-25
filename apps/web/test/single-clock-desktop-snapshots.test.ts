/**
 * Cross-clock regression tests for single-clock runner enrichment and unstamped unowned desktop snapshots.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import { enrichSessionsWithRunners } from '../src/lib/agenthubSessionTree';
import { stabilizeSessions } from '../src/state/agentHubDiff';
import { reconcileSessionSnapshot } from '../src/state/sessionStateFence';

const makeCodexSession = (overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo => ({
  hubSessionId: 'hub-codex-1',
  providerSessionId: 'codex-thread-1',
  runnerId: 'pc-1',
  title: 'Desktop Codex',
  agent: 'codex',
  workspacePath: '/work/osmat',
  executionState: 'idle',
  controlConnected: false,
  currentTurnId: null,
  online: true,
  hostGeneration: 'gen-1',
  lastActivityAtMs: 185_000,
  desktopActive: false,
  ...overrides,
});

const makeCodexRunner = (
  candidateOverrides: Partial<NonNullable<RemoteRunnerInfo['candidates']>[number]> = {},
): RemoteRunnerInfo => ({
  id: 'pc-1',
  deviceName: 'Workstation PC',
  online: true,
  hostGeneration: 'gen-1',
  workspaces: ['/work/osmat'],
  workspaceLabels: { '/work/osmat': 'osmat' },
  remoteFsSupported: true,
  candidates: [
    {
      provider: 'codex',
      providerSessionId: 'codex-thread-1',
      title: 'Desktop Codex',
      workspacePath: '/work/osmat',
      executionState: 'idle',
      desktopActive: false,
      lastActivityAtMs: 190_000,
      ...candidateOverrides,
    },
  ],
});

describe('Single-clock runner enrichment and unstamped unowned desktop snapshots', () => {
  it('keeps unowned Codex desktop previews unstamped and settles immediately under +15s client clock lead', () => {
    const clientNow = 200_000;
    const prevIdle = makeCodexSession({
      executionState: 'idle',
      desktopActive: false,
      lastActivityAtMs: 185_000,
    });
    const activeDesktop = makeCodexSession({
      executionState: 'running',
      desktopActive: true,
      lastActivityAtMs: 185_000,
    });

    // Unowned desktop preview activation must NOT acquire a client-clock bindingStateAtMs stamp
    const reconciled = reconcileSessionSnapshot(prevIdle, activeDesktop, clientNow);
    expect(reconciled.executionState).toBe('running');
    expect(reconciled.desktopActive).toBe(true);
    expect(reconciled.bindingStateAtMs).toBeUndefined();

    const stabilized = stabilizeSessions([prevIdle], [activeDesktop], clientNow);
    expect(stabilized[0]?.bindingStateAtMs).toBeUndefined();

    // First settled runner payload (workstation clock 190_000 < client clock 200_000) settles immediately
    const settledRunner = makeCodexRunner({
      executionState: 'idle',
      desktopActive: false,
      lastActivityAtMs: 190_000,
    });
    const enriched = enrichSessionsWithRunners(stabilized, [settledRunner])[0]!;
    expect(enriched.executionState).toBe('idle');
    expect(enriched.desktopActive).toBe(false);
    expect(enriched.lastActivityAtMs).toBe(190_000);

    // Equal workstation timestamp also settles immediately when unowned preview is unstamped
    const equalSettledRunner = makeCodexRunner({
      executionState: 'idle',
      desktopActive: false,
      lastActivityAtMs: 185_000,
    });
    const enrichedEqual = enrichSessionsWithRunners(stabilized, [equalSettledRunner])[0]!;
    expect(enrichedEqual.executionState).toBe('idle');
    expect(enrichedEqual.desktopActive).toBe(false);

    // Unowned desktop completion snapshot also remains unstamped
    const finishedSnapshot = makeCodexSession({
      executionState: 'idle',
      desktopActive: false,
      lastActivityAtMs: 190_000,
    });
    const reconciledDone = reconcileSessionSnapshot(reconciled, finishedSnapshot, clientNow + 5_000);
    expect(reconciledDone.executionState).toBe('idle');
    expect(reconciledDone.desktopActive).toBe(false);
    expect(reconciledDone.bindingStateAtMs).toBeUndefined();
  });

  it('activates a new PC turn immediately after control release under +15s client clock lead while rejecting stale candidates', () => {
    const clientReleaseAt = 200_000;
    const released = makeCodexSession({
      executionState: 'unknown',
      controlConnected: false,
      currentTurnId: null,
      desktopActive: false,
      lastActivityAtMs: 185_000,
      bindingStateAtMs: clientReleaseAt,
    });

    // Stale equal or older workstation-clock candidates must NOT flicker back to running
    const staleEqualRunner = makeCodexRunner({
      executionState: 'running',
      desktopActive: true,
      lastActivityAtMs: 185_000,
    });
    const afterStaleEqual = enrichSessionsWithRunners([released], [staleEqualRunner])[0]!;
    expect(afterStaleEqual.executionState).toBe('unknown');
    expect(afterStaleEqual.desktopActive).toBe(false);

    const staleOlderRunner = makeCodexRunner({
      executionState: 'running',
      desktopActive: true,
      lastActivityAtMs: 180_000,
    });
    const afterStaleOlder = enrichSessionsWithRunners([released], [staleOlderRunner])[0]!;
    expect(afterStaleOlder.executionState).toBe('unknown');
    expect(afterStaleOlder.desktopActive).toBe(false);

    // Strictly newer workstation-clock candidate (190_000 > 185_000, even though < client 200_000) activates live preview
    const activePcRunner = makeCodexRunner({
      executionState: 'running',
      desktopActive: true,
      lastActivityAtMs: 190_000,
    });
    const activated = enrichSessionsWithRunners([released], [activePcRunner])[0]!;
    expect(activated.executionState).toBe('running');
    expect(activated.desktopActive).toBe(true);
    expect(activated.lastActivityAtMs).toBe(190_000);
  });

  it('still stamps owned or turn-bearing transitions and preserves existing bindingStateAtMs fences', () => {
    const base = makeCodexSession({
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
      desktopActive: false,
      lastActivityAtMs: 185_000,
    });

    // Taking control stamps client clock and clears desktopActive
    const owned = reconcileSessionSnapshot(
      base,
      makeCodexSession({ executionState: 'running', controlConnected: true, desktopActive: true }),
      200_000,
    );
    expect(owned.bindingStateAtMs).toBe(200_000);
    expect(owned.desktopActive).toBe(false);

    // Turn-bearing transition stamps client clock
    const turnBearing = reconcileSessionSnapshot(
      base,
      makeCodexSession({ executionState: 'running', currentTurnId: 'turn-1', desktopActive: false }),
      201_000,
    );
    expect(turnBearing.bindingStateAtMs).toBe(201_000);

    // Existing bindingStateAtMs fence rejects older snapshots and preserves fence on unchanged snapshots
    const fenced = makeCodexSession({
      executionState: 'completed',
      bindingStateAtMs: 200_000,
      lastActivityAtMs: 185_000,
    });
    expect(reconcileSessionSnapshot(fenced, makeCodexSession({ executionState: 'running' }), 199_000)).toBe(fenced);
    const preserved = reconcileSessionSnapshot(
      fenced,
      makeCodexSession({ executionState: 'completed', title: 'Renamed', lastActivityAtMs: 185_000 }),
      205_000,
    );
    expect(preserved.bindingStateAtMs).toBe(200_000);

    // Completed fenced session ignores stale equal-timestamp active runner but accepts strictly newer workstation activity
    const staleActive = makeCodexRunner({ executionState: 'running', desktopActive: true, lastActivityAtMs: 185_000 });
    expect(enrichSessionsWithRunners([fenced], [staleActive])[0]?.executionState).toBe('completed');
    const newerActive = makeCodexRunner({ executionState: 'running', desktopActive: true, lastActivityAtMs: 190_000 });
    expect(enrichSessionsWithRunners([fenced], [newerActive])[0]).toMatchObject({
      executionState: 'running',
      desktopActive: true,
    });
  });
});
