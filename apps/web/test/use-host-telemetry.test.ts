/**
 * Unit tests for the shared `useHostTelemetry` hook (`use-host-telemetry.test.ts`).
 * Covers per-instance state/abort isolation, `onLocalSnapshot` callback stability,
 * optional view copy overrides (including 10s timeout messaging), and
 * `OSMAT_POWER_RESUMED_EVENT` wake freshness/refresh lifecycle guards.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import {
  createHarness,
  createResumeEnv,
  depsEqual,
  resetCursors,
  type HookHarness,
} from './helpers/telemetry-test-helpers';
import { OSMAT_POWER_RESUMED_EVENT } from '../src/utils/experienceContinuity';

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      const idx = h.cbIdx++;
      const prev = h.callbacks[idx];
      if (prev && depsEqual(prev.deps, deps)) return prev.fn;
      h.callbacks[idx] = { fn, deps };
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effIdx++;
      const prev = h.effects[idx];
      if (prev && deps && prev.deps && depsEqual(prev.deps, deps)) return;
      prev?.cleanup?.();
      const cleanup = fn();
      h.effects[idx] = { fn, deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    },
  };
});

import { useHostTelemetry, type UseHostTelemetryOptions } from '../src/state/useHostTelemetry';

function makeSnap(overrides: Partial<DeviceSystemSnapshot> = {}): DeviceSystemSnapshot {
  return {
    ok: true,
    source: 'osmat-node',
    hostname: 'Studio-Local',
    osName: 'Linux',
    osVersion: '6.8',
    arch: 'x64',
    activityState: 'active',
    idleSeconds: 0,
    power: { source: 'ac', batteryPct: null, charging: null },
    cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 31 },
    memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 16 * 1024 ** 3, usedBytes: 16 * 1024 ** 3, usedPct: 50 },
    disk: { mount: '/', totalBytes: 512 * 1024 ** 3, freeBytes: 256 * 1024 ** 3, usedBytes: 256 * 1024 ** 3, usedPct: 50 },
    version: { component: 'osmat-server', currentVersion: '2.10.9', latestVersion: null, upToDate: null },
    sampledAt: '2026-12-25T12:00:00Z',
    cached: false,
    staleAfterMs: 15_000,
    ...overrides,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const activeHarnesses: HookHarness[] = [];

afterEach(() => {
  for (const h of activeHarnesses.splice(0)) {
    for (const e of h.effects) e.cleanup?.();
  }
  harnessBox.current = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function runHook(h: HookHarness, options: UseHostTelemetryOptions) {
  harnessBox.current = h;
  resetCursors(h);
  return useHostTelemetry(options);
}

function firePowerResumed(env: ReturnType<typeof createResumeEnv>) {
  for (const fn of [...(env.winListeners.get(OSMAT_POWER_RESUMED_EVENT) ?? [])]) fn();
}

describe('useHostTelemetry', () => {
  it('isolates AbortController and snapshot state per hook call so closing one view does not cancel another', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });

    const pending: Array<{ signal?: AbortSignal | null; resolve: (res: Response) => void }> = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((resolve) => {
        pending.push({ signal: init?.signal, resolve });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const hCard = createHarness();
    const hSheet = createHarness();
    activeHarnesses.push(hCard, hSheet);

    const sharedTarget = {
      deviceKey: 'r-shared',
      runnerId: 'r-shared',
      isLocalHost: false,
      online: true,
      isEn: true,
    };

    runHook(hCard, { ...sharedTarget, enabled: true });
    runHook(hSheet, { ...sharedTarget, enabled: true });
    expect(pending).toHaveLength(2);
    expect(pending[0].signal?.aborted).toBe(false);
    expect(pending[1].signal?.aborted).toBe(false);

    // Closing the sheet disables only its own hook instance and aborts only its own request.
    runHook(hSheet, { ...sharedTarget, enabled: false });
    expect(pending[1].signal?.aborted).toBe(true);
    expect(pending[0].signal?.aborted).toBe(false);

    // The card's in-flight request completes normally and populates only the card's snapshot.
    pending[0].resolve(Response.json({ system: makeSnap({ source: 'agenthub-runner', hostname: 'Shared-PC' }) }));
    await flush();

    const cardState = runHook(hCard, { ...sharedTarget, enabled: true });
    const sheetState = runHook(hSheet, { ...sharedTarget, enabled: false });
    expect(cardState.snapshot?.hostname).toBe('Shared-PC');
    expect(cardState.loading).toBe(false);
    expect(sheetState.snapshot).toBeNull();
    expect(sheetState.loading).toBe(false);
  });

  it('invokes onLocalSnapshot and applies custom copy overrides without re-fetching on inline options', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });

    let mode: 'ok' | 'timeout' = 'ok';
    const fetchMock = vi.fn(async () => {
      if (mode === 'timeout') {
        const err = new DOMException('Timed out', 'TimeoutError');
        throw err;
      }
      return Response.json(makeSnap({ hostname: 'Desk-Local' }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    activeHarnesses.push(h);
    const seenHostnames: string[] = [];

    const renderLocal = () =>
      runHook(h, {
        enabled: true,
        deviceKey: 'local-host',
        isLocalHost: true,
        online: true,
        isEn: true,
        onLocalSnapshot: (snap) => {
          if (snap.hostname) seenHostnames.push(snap.hostname);
        },
        messages: {
          localTimeout: 'Local telemetry timed out after 10s. Please retry.',
        },
      });

    renderLocal();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seenHostnames).toEqual(['Desk-Local']);

    // Re-rendering with fresh inline callback + messages object must NOT re-trigger fetch.
    const stableState = renderLocal();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stableState.snapshot?.hostname).toBe('Desk-Local');

    // Manual refresh hitting TimeoutError surfaces the overridden 10s timeout message.
    mode = 'timeout';
    await stableState.refresh(true);
    const timeoutState = renderLocal();
    expect(timeoutState.errorMsg).toBe('Local telemetry timed out after 10s. Please retry.');
  });

  it('refreshes stale visible telemetry on OSMAT_POWER_RESUMED_EVENT after sleep and cleans up listener', async () => {
    const env = createResumeEnv();
    vi.stubGlobal('document', env.fakeDoc);
    vi.stubGlobal('window', env.fakeWin);
    vi.stubGlobal('navigator', { onLine: true });

    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    let callCount = 0;
    const fetchMock = vi.fn(async () => {
      callCount += 1;
      return Response.json({
        system: makeSnap({
          source: 'agenthub-runner',
          hostname: callCount === 1 ? 'Sleep-Before' : 'Wake-After',
          cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: callCount === 1 ? 22 : 64 },
          staleAfterMs: 15_000,
        }),
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    activeHarnesses.push(h);
    const opts: UseHostTelemetryOptions = {
      enabled: true,
      deviceKey: 'r-wake',
      runnerId: 'r-wake',
      isLocalHost: false,
      online: true,
      isEn: true,
    };

    runHook(h, opts);
    await flush();
    const initial = runHook(h, opts);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(initial.snapshot?.hostname).toBe('Sleep-Before');
    expect(initial.isStale).toBe(false);
    expect(env.winListeners.get(OSMAT_POWER_RESUMED_EVENT)?.size).toBe(1);

    // Simulate 60s of system sleep (wall clock advances past staleAfterMs while timers are suspended).
    now += 60_000;
    firePowerResumed(env);
    await flush();

    // First render commits the new snapshot and re-runs the freshness effect; second reads updated isStale.
    runHook(h, opts);
    const refreshed = runHook(h, opts);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshed.snapshot?.hostname).toBe('Wake-After');
    expect(refreshed.snapshot?.cpu.usagePct).toBe(64);
    expect(refreshed.isStale).toBe(false);
    expect(refreshed.showStale).toBe(false);

    // Disabling removes the power-resume listener cleanly.
    runHook(h, { ...opts, enabled: false });
    expect(env.winListeners.get(OSMAT_POWER_RESUMED_EVENT)?.size ?? 0).toBe(0);
  });

  it('suppresses wake fetches when hidden, disabled, or browser offline while marking expired remote snapshots stale', async () => {
    const env = createResumeEnv();
    vi.stubGlobal('document', env.fakeDoc);
    vi.stubGlobal('window', env.fakeWin);
    const fakeNav = { onLine: true };
    vi.stubGlobal('navigator', fakeNav);

    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const fetchMock = vi.fn(async () =>
      Response.json({
        system: makeSnap({
          source: 'agenthub-runner',
          hostname: 'Guard-PC',
          staleAfterMs: 15_000,
        }),
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    activeHarnesses.push(h);
    const opts: UseHostTelemetryOptions = {
      enabled: true,
      deviceKey: 'r-guard',
      runnerId: 'r-guard',
      isLocalHost: false,
      online: true,
      isEn: true,
    };

    runHook(h, opts);
    await flush();
    runHook(h, opts);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Hidden tab: power resume emits 0 requests.
    now += 60_000;
    env.fakeDoc.visibilityState = 'hidden';
    firePowerResumed(env);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Visible tab but browser offline: syncFreshness marks expired snapshot stale, 0 remote fetches.
    env.fakeDoc.visibilityState = 'visible';
    fakeNav.onLine = false;
    firePowerResumed(env);
    await flush();
    const offlineState = runHook(h, opts);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(offlineState.isStale).toBe(true);
    expect(offlineState.showStale).toBe(true);

    // Disabled/closed view: power resume emits 0 requests even when online again.
    fakeNav.onLine = true;
    runHook(h, { ...opts, enabled: false });
    firePowerResumed(env);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves last snapshot with honest nullable metrics and stale state when wake refresh fails', async () => {
    const env = createResumeEnv();
    vi.stubGlobal('document', env.fakeDoc);
    vi.stubGlobal('window', env.fakeWin);
    vi.stubGlobal('navigator', { onLine: true });

    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return Response.json({
          system: makeSnap({
            source: 'agenthub-runner',
            hostname: 'Nullable-PC',
            cpu: { model: 'Unknown CPU', logicalCores: null, usagePct: null },
            power: { source: 'unknown', batteryPct: null, charging: null },
            staleAfterMs: 15_000,
          }),
        });
      }
      return Response.json({ ok: false, error: 'wake_gateway_503' }, { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    activeHarnesses.push(h);
    const opts: UseHostTelemetryOptions = {
      enabled: true,
      deviceKey: 'r-fail',
      runnerId: 'r-fail',
      isLocalHost: false,
      online: true,
      isEn: true,
    };

    runHook(h, opts);
    await flush();
    runHook(h, opts);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now += 60_000;
    firePowerResumed(env);
    await flush();

    const failed = runHook(h, opts);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(failed.errorMsg).toBe('wake_gateway_503');
    expect(failed.isStale).toBe(true);
    expect(failed.showStale).toBe(true);
    expect(failed.snapshot?.hostname).toBe('Nullable-PC');
    expect(failed.snapshot?.cpu.logicalCores).toBeNull();
    expect(failed.snapshot?.cpu.usagePct).toBeNull();
    expect(failed.snapshot?.power.batteryPct).toBeNull();
  });

  it('rejects late pre-sleep responses so they cannot overwrite a newer post-wake snapshot', async () => {
    const env = createResumeEnv();
    vi.stubGlobal('document', env.fakeDoc);
    vi.stubGlobal('window', env.fakeWin);
    vi.stubGlobal('navigator', { onLine: true });

    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const pending: Array<{ signal?: AbortSignal | null; resolve: (res: Response) => void }> = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((resolve) => {
        pending.push({ signal: init?.signal, resolve });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    activeHarnesses.push(h);
    const opts: UseHostTelemetryOptions = {
      enabled: true,
      deviceKey: 'r-race',
      runnerId: 'r-race',
      isLocalHost: false,
      online: true,
      isEn: true,
    };

    // 1. Initial snapshot before sleep.
    runHook(h, opts);
    expect(pending).toHaveLength(1);
    pending[0].resolve(
      Response.json({ system: makeSnap({ source: 'agenthub-runner', hostname: 'Initial-Snap', staleAfterMs: 15_000 }) }),
    );
    await flush();
    const settled = runHook(h, opts);
    expect(settled.snapshot?.hostname).toBe('Initial-Snap');

    // 2. Pre-sleep manual refresh starts and hangs across sleep.
    const preSleepRefresh = settled.refresh(true);
    expect(pending).toHaveLength(2);
    const preSleepReq = pending[1];

    // 3. After sleep, a newer post-wake refresh supersedes and aborts the pre-sleep request.
    now += 60_000;
    const postWakeRefresh = settled.refresh(false);
    expect(pending).toHaveLength(3);
    expect(preSleepReq.signal?.aborted).toBe(true);
    pending[2].resolve(
      Response.json({
        system: makeSnap({
          source: 'agenthub-runner',
          hostname: 'Post-Wake-Fresh',
          cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 45 },
          staleAfterMs: 15_000,
        }),
      }),
    );
    await postWakeRefresh;
    await flush();

    // 4. Even if the stale pre-sleep request resolves late, seqRef + AbortController discard it.
    preSleepReq.resolve(
      Response.json({
        system: makeSnap({
          source: 'agenthub-runner',
          hostname: 'Stale-Pre-Sleep',
          cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 99 },
          staleAfterMs: 15_000,
        }),
      }),
    );
    await preSleepRefresh;
    await flush();

    const finalState = runHook(h, opts);
    expect(finalState.snapshot?.hostname).toBe('Post-Wake-Fresh');
    expect(finalState.snapshot?.cpu.usagePct).toBe(45);
    expect(finalState.loading).toBe(false);
  });
});
