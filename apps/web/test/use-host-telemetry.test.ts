/**
 * Unit tests for the shared `useHostTelemetry` hook (`use-host-telemetry.test.ts`).
 * Covers per-instance state/abort isolation, `onLocalSnapshot` callback stability,
 * and optional view copy overrides (including 10s timeout messaging).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSystemSnapshot } from '@osmat/protocol';
import { createHarness, depsEqual, resetCursors, type HookHarness } from './helpers/telemetry-test-helpers';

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
  vi.unstubAllGlobals();
});

function runHook(h: HookHarness, options: UseHostTelemetryOptions) {
  harnessBox.current = h;
  resetCursors(h);
  return useHostTelemetry(options);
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
});
