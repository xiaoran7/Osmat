/**
 * Behavioral Regression Suite for Hardware Telemetry Hooks (#76 + #109 + #107-pick).
 * Verifies without fragile source-string assertions:
 * 1. SSE session array updates do NOT re-trigger telemetry fetches (primitive dependency keys stop request storms)
 * 2. Offline remote target skips auto-probe on mount (force=false), while clicking Retry (force=true) DOES probe /system?force=1
 * 3. Partial nullable telemetry snapshots render `--` / `暂不可用` (never 0 B or 0%) in both sidebar card and detail sheet
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSystemSnapshot } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps: unknown[] }>;
  memos: Array<{ value: unknown; deps: unknown[] }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  stateIdx: number;
  refIdx: number;
  cbIdx: number;
  memoIdx: number;
  effIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => 'test-id',
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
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
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const prev = h.memos[idx];
      if (prev && depsEqual(prev.deps, deps)) return prev.value;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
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

import { ContextHostTelemetryCard } from '../src/components/ContextHostTelemetryCard';
import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../src/types/product';

function createHarness(): HookHarness {
  return { states: [], refs: [], callbacks: [], memos: [], effects: [], stateIdx: 0, refIdx: 0, cbIdx: 0, memoIdx: 0, effIdx: 0 };
}

function resetCursors(h: HookHarness) {
  h.stateIdx = 0; h.refIdx = 0; h.cbIdx = 0; h.memoIdx = 0; h.effIdx = 0;
}

function findButtonByText(node: ReactNode, label: string): { onClick?: () => void } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButtonByText(child, label);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as { children?: ReactNode; onClick?: () => void };
  if (node.type === 'button' && collectText(props.children).includes(label)) {
    return props;
  }
  return findButtonByText(props.children, label);
}

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (isValidElement(node)) return collectText((node.props as { children?: ReactNode }).children);
  return '';
}

const partialSnap: DeviceSystemSnapshot = {
  ok: true,
  source: 'osmat-win-driver',
  hostname: 'Studio-PC',
  osName: 'Windows',
  osVersion: '10.0.26100',
  arch: 'x64',
  activityState: 'active',
  idleSeconds: 5,
  power: { source: 'ac', batteryPct: null, charging: null },
  cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 37 },
  memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 16 * 1024 ** 3, usedBytes: 16 * 1024 ** 3, usedPct: 50 },
  disk: { mount: 'C:\\', totalBytes: null, freeBytes: null, usedBytes: null, usedPct: null },
  version: { component: 'osmat-desktop', currentVersion: '2.10.7', latestVersion: null, upToDate: null },
  sampledAt: '2026-12-22T08:00:00Z',
  cached: true,
  staleAfterMs: 15_000,
};

afterEach(() => {
  if (harnessBox.current) {
    for (const e of harnessBox.current.effects) e.cleanup?.();
  }
  harnessBox.current = null;
  vi.unstubAllGlobals();
});

describe('Hardware telemetry behavioral regressions (#76 + #109 + #107-pick)', () => {
  const stubStore: RemoteDesktopStore = {
    detailTarget: null, activeDesktopTarget: null,
    openDeviceDetail: () => {}, closeDeviceDetail: () => {}, openRemoteDesktop: () => {}, closeRemoteDesktop: () => {},
  };

  it('does NOT re-fetch /system when SSE pushes new sessions arrays for the same runner (no telemetry storm)', async () => {
    const fetchMock = vi.fn(async () => Response.json({ system: partialSnap }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });

    const h = createHarness();
    harnessBox.current = h;
    const productStore = {
      connectionMode: 'platform-gateway',
      hostCapabilities: { platform: 'browser' },
      pushToast: () => {}, setSettingsOpen: () => {}, openContextSidebar: () => {},
    } as unknown as OsmatProductStore;

    const runner = { id: 'r-1', deviceName: 'Studio-PC', online: true };
    const renderWithSessions = (sessions: Array<{ runnerId: string; online: boolean; executionState: string }>) => {
      resetCursors(h);
      return ContextHostTelemetryCard({
        store: productStore,
        agentHub: { runners: [runner], sessions, activeRunner: runner } as unknown as AgentHubGlobalStore,
        remoteDesktop: stubStore,
      });
    };

    renderWithSessions([{ runnerId: 'r-1', online: true, executionState: 'idle' }]);
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Simulate 3 SSE session updates producing brand-new sessions arrays & runningTaskCount changes
    renderWithSessions([{ runnerId: 'r-1', online: true, executionState: 'running' }]);
    renderWithSessions([
      { runnerId: 'r-1', online: true, executionState: 'running' },
      { runnerId: 'r-1', online: true, executionState: 'running' },
    ]);
    const tree = renderWithSessions([{ runnerId: 'r-1', online: true, executionState: 'idle' }]);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Also verify partial nullable snapshot rendered honestly (no 0 B, no low-value driver source label in compact card)
    const rendered = collectText(tree);
    expect(rendered).toContain('37%');
    expect(rendered).toContain('16.0 GB / 32.0 GB (50%)');
    expect(rendered).toContain('暂不可用');
    expect(rendered).not.toContain('0 B');
    expect(rendered).not.toContain('osmat-win-driver');
  });

  it('skips auto-probe on offline target (force=false) but fires /system?force=1 when user clicks Retry (force=true)', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return Response.json({ system: partialSnap });
    }));
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });

    const h = createHarness();
    harnessBox.current = h;
    const renderSheet = () => {
      resetCursors(h);
      return DeviceDetailSheet({
        target: { deviceKey: 'r-off', deviceName: 'Offline-PC', runnerId: 'r-off', online: false, runningTaskCount: 0 },
        remoteDesktop: stubStore,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      });
    };

    // Initial mount on offline target: 0 auto-probes
    const tree1 = renderSheet();
    await Promise.resolve();
    expect(urls).toEqual([]);

    // Clicking Retry button (force=true) MUST fire /v3/remote/runners/r-off/system?force=1
    const retryBtn = findButtonByText(tree1, '重试');
    expect(retryBtn?.onClick).toBeTypeOf('function');
    retryBtn?.onClick?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(urls).toEqual(['/v3/remote/runners/r-off/system?force=1']);

    // Re-render after snapshot arrives: detail sheet shows source, nullable disk unavailable, no 0 B
    const tree2 = renderSheet();
    const text = collectText(tree2);
    expect(text).toContain('osmat-win-driver');
    expect(text).toContain('37%');
    expect(text).toContain('磁盘指标暂不可用');
    expect(text).not.toContain('0 B');
  });

  it('aborts probeRunner /v1/desktop/osmat-runner/status on unmount and wires a 10s timeout signal', async () => {
    const capturedSignals = new Map<string, AbortSignal | undefined>();
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      capturedSignals.set(url, init?.signal ?? undefined);
      return new Promise<Response>(() => {});
    }));
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });

    const timeoutController = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutController.signal);
    try {
      const h1 = createHarness();
      harnessBox.current = h1;
      const localStore = {
        connectionMode: 'local-desktop',
        hostCapabilities: { platform: 'desktop' },
        pushToast: () => {}, setSettingsOpen: () => {}, openContextSidebar: () => {},
      } as unknown as OsmatProductStore;

      resetCursors(h1);
      ContextHostTelemetryCard({ store: localStore, remoteDesktop: stubStore });
      await new Promise((r) => setTimeout(r, 0));

      const probeSig1 = capturedSignals.get('/v1/desktop/osmat-runner/status');
      expect(probeSig1).toBeInstanceOf(AbortSignal);
      expect(probeSig1?.aborted).toBe(false);
      expect(timeoutSpy).toHaveBeenCalledWith(10_000);

      // Unmount cleanup must abort the in-flight runner probe fetch.
      for (const e of h1.effects) e.cleanup?.();
      expect(probeSig1?.aborted).toBe(true);

      // Timeout signal abort must also abort the composed fetch signal.
      capturedSignals.clear();
      const h2 = createHarness();
      harnessBox.current = h2;
      resetCursors(h2);
      ContextHostTelemetryCard({ store: localStore, remoteDesktop: stubStore });
      await new Promise((r) => setTimeout(r, 0));

      const probeSig2 = capturedSignals.get('/v1/desktop/osmat-runner/status');
      expect(probeSig2).toBeInstanceOf(AbortSignal);
      expect(probeSig2?.aborted).toBe(false);
      timeoutController.abort(new DOMException('Timeout', 'TimeoutError'));
      expect(probeSig2?.aborted).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});
