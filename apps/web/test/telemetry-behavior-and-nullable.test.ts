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
import {
  DEFAULT_TELEMETRY_STALE_AFTER_MS,
  fetchLocalDesktopSystemStatus,
  fetchRemoteRunnerSystemStatus,
  getTelemetryFreshness,
} from '../src/lib/remoteDesktopClient';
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

function findElement(
  node: ReactNode,
  predicate: (el: { type: unknown; props: Record<string, unknown> }) => boolean,
): { type: unknown; props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (predicate({ type: node.type, props })) return { type: node.type, props };
  return findElement(props.children as ReactNode, predicate);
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

function createResumeEnv() {
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  const fakeDoc = {
    visibilityState: 'visible' as 'visible' | 'hidden',
    addEventListener: (type: string, fn: () => void) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      docListeners.get(type)?.delete(fn);
    },
  };
  const fakeWin = {
    setTimeout,
    clearTimeout,
    location: new URL('http://localhost/'),
    addEventListener: (type: string, fn: () => void) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      winListeners.get(type)?.delete(fn);
    },
  };
  return { docListeners, winListeners, fakeDoc, fakeWin };
}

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

  it('DeviceDetailSheet retains keyed snapshot+receivedAtMs across skewed clocks, 504 retry, offline transition, device switch, and late responses', async () => {
    let nowMs = Date.parse('2026-12-23T10:00:00Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    let mode: 'ok' | 'fail504' | 'recovered' = 'ok';
    let resolveLateA: ((res: Response) => void) | null = null;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/r-a/system')) {
        if (mode === 'fail504') return Promise.resolve(new Response('Gateway Timeout', { status: 504 }));
        if (mode === 'recovered') {
          return Promise.resolve(Response.json({
            system: {
              ...partialSnap,
              cpu: { ...partialSnap.cpu, usagePct: 52 },
              // Leading +120s remote clock; freshness must still track client receivedAtMs
              sampledAt: new Date(nowMs + 120_000).toISOString(),
              staleAfterMs: 15_000,
            },
          }));
        }
        if (resolveLateA) {
          return new Promise<Response>((resolve) => { resolveLateA = resolve; });
        }
        return Promise.resolve(Response.json({
          system: {
            ...partialSnap,
            // Lagging -45s remote clock; must be fresh immediately upon receipt
            sampledAt: new Date(nowMs - 45_000).toISOString(),
            staleAfterMs: 15_000,
          },
        }));
      }
      return Promise.resolve(Response.json({
        system: {
          ...partialSnap,
          hostname: 'Beta-PC',
          cpu: { ...partialSnap.cpu, model: 'Core i9', usagePct: 19 },
          sampledAt: new Date(nowMs - 60_000).toISOString(),
          staleAfterMs: 15_000,
        },
      }));
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });

    try {
      const h = createHarness();
      harnessBox.current = h;
      const renderSheet = (target: { deviceKey: string; deviceName: string; runnerId: string; online: boolean; runningTaskCount: number }) => {
        resetCursors(h);
        return DeviceDetailSheet({
          target,
          remoteDesktop: stubStore,
          isEn: false,
          onClose: () => {},
          onViewTasks: () => {},
          onToast: () => {},
        });
      };

      const devA = { deviceKey: 'r-a', deviceName: 'Alpha-PC', runnerId: 'r-a', online: true, runningTaskCount: 1 };
      renderSheet(devA);
      await new Promise((r) => setTimeout(r, 0));
      const loadedTree = renderSheet(devA);
      expect(collectText(loadedTree)).toContain('37%');
      expect(collectText(loadedTree)).toContain('16.0 GB');
      // Skewed -45s sampledAt is fresh on arrival because receivedAtMs was written via applySnapshot
      expect(collectText(loadedTree)).not.toContain('已过期');

      // 1. Same-device 504 manual refresh failure: retain snapshot, mark stale, show inline role="alert" with Retry
      mode = 'fail504';
      const refreshBtn = findButtonByText(loadedTree, '刷新');
      expect(refreshBtn?.onClick).toBeTypeOf('function');
      refreshBtn?.onClick?.();
      await new Promise((r) => setTimeout(r, 0));
      const failedTree = renderSheet(devA);
      const failedText = collectText(failedTree);
      expect(failedText).toContain('37%');
      expect(failedText).toContain('16.0 GB');
      expect(failedText).toContain('已过期');
      expect(findElement(failedTree, (el) => el.props.className === 'dev-telemetry-pill is-stale')).not.toBeNull();
      const alertBox = findElement(failedTree, (el) => el.props.role === 'alert');
      expect(alertBox).not.toBeNull();

      // Retry from inline alert recovers with new receivedAtMs and clears stale + alert
      mode = 'recovered';
      const retryBtn = findButtonByText(alertBox?.props.children as ReactNode, '重试');
      expect(retryBtn?.onClick).toBeTypeOf('function');
      retryBtn?.onClick?.();
      await new Promise((r) => setTimeout(r, 0));
      const recoveredTree = renderSheet(devA);
      expect(collectText(recoveredTree)).toContain('52%');
      expect(collectText(recoveredTree)).not.toContain('已过期');
      expect(findElement(recoveredTree, (el) => el.props.role === 'alert')).toBeNull();

      // 2. Same-device online: true -> false transition retains snapshot as stale with inline offline alert
      const devAOffline = { ...devA, online: false, runningTaskCount: 0 };
      renderSheet(devAOffline);
      await Promise.resolve();
      const offlineTree = renderSheet(devAOffline);
      const offlineText = collectText(offlineTree);
      expect(offlineText).toContain('52%');
      expect(offlineText).toContain('已过期');
      expect(findElement(offlineTree, (el) => el.props.role === 'alert')).not.toBeNull();
      const remoteBtn = findButtonByText(offlineTree, '远程操控') as { disabled?: boolean } | null;
      expect(remoteBtn?.disabled).toBe(true);

      // 3. Start a slow request on devA, switch to devB, then resolve devA late: zero cross-device bleed
      mode = 'ok';
      resolveLateA = () => {};
      const slowRetry = findButtonByText(offlineTree, '重试');
      slowRetry?.onClick?.();
      const devB = { deviceKey: 'r-b', deviceName: 'Beta-PC', runnerId: 'r-b', online: true, runningTaskCount: 0 };
      const switchingTree = renderSheet(devB);
      expect(collectText(switchingTree)).not.toContain('52%');
      expect(collectText(switchingTree)).not.toContain('Ryzen 9');
      await new Promise((r) => setTimeout(r, 0));
      const devBTree = renderSheet(devB);
      expect(collectText(devBTree)).toContain('19%');
      expect(collectText(devBTree)).toContain('Core i9');
      expect(collectText(devBTree)).not.toContain('已过期');

      // Late devA response resolves after devB is active; must be ignored completely
      resolveLateA?.(Response.json({ system: { ...partialSnap, cpu: { ...partialSnap.cpu, usagePct: 91 } } }));
      await new Promise((r) => setTimeout(r, 0));
      const afterLateTree = renderSheet(devB);
      expect(collectText(afterLateTree)).toContain('19%');
      expect(collectText(afterLateTree)).not.toContain('91%');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('ContextHostTelemetryCard retains keyed snapshot+receivedAtMs across skewed clocks, 504 failure, offline transition, device switch, and late responses', async () => {
    let nowMs = Date.parse('2026-12-23T10:30:00Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    let fail504 = false;
    let resolveLateA: ((res: Response) => void) | null = null;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/r-a/system')) {
        if (fail504) return Promise.resolve(new Response('Gateway Timeout', { status: 504 }));
        if (resolveLateA) return new Promise<Response>((resolve) => { resolveLateA = resolve; });
        return Promise.resolve(Response.json({
          system: {
            ...partialSnap,
            sampledAt: new Date(nowMs - 45_000).toISOString(),
            staleAfterMs: 15_000,
          },
        }));
      }
      return Promise.resolve(Response.json({
        system: {
          ...partialSnap,
          hostname: 'Beta-PC',
          cpu: { ...partialSnap.cpu, model: 'Core i9', usagePct: 24 },
          sampledAt: new Date(nowMs + 90_000).toISOString(),
          staleAfterMs: 15_000,
        },
      }));
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });

    try {
      const h = createHarness();
      harnessBox.current = h;
      const productStore = {
        connectionMode: 'platform-gateway',
        hostCapabilities: { platform: 'browser' },
        pushToast: () => {}, setSettingsOpen: () => {}, openContextSidebar: () => {},
      } as unknown as OsmatProductStore;

      const renderCard = (
        runners: Array<{ id: string; deviceName: string; online: boolean }>,
        activeRunner: { id: string; deviceName: string; online: boolean },
      ) => {
        resetCursors(h);
        return ContextHostTelemetryCard({
          store: productStore,
          agentHub: { runners, sessions: [], activeRunner } as unknown as AgentHubGlobalStore,
          remoteDesktop: stubStore,
        });
      };

      const rA = { id: 'r-a', deviceName: 'Alpha-PC', online: true };
      const rB = { id: 'r-b', deviceName: 'Beta-PC', online: true };
      renderCard([rA, rB], rA);
      await new Promise((r) => setTimeout(r, 0));
      const loadedTree = renderCard([rA, rB], rA);
      expect(collectText(loadedTree)).toContain('37%');
      expect(collectText(loadedTree)).toContain('16.0 GB / 32.0 GB (50%)');
      expect(collectText(loadedTree)).not.toContain('已过期');

      // 1. Same-device 504 manual refresh failure: retain snapshot, show stale pill and inline alert with Retry
      fail504 = true;
      const refreshBtn = findElement(
        loadedTree,
        (el) => el.type === 'button' && el.props['aria-label'] === '刷新电脑硬件信息',
      );
      expect(refreshBtn?.props.onClick).toBeTypeOf('function');
      (refreshBtn?.props.onClick as () => void)();
      await new Promise((r) => setTimeout(r, 0));
      const failedTree = renderCard([rA, rB], rA);
      expect(collectText(failedTree)).toContain('37%');
      expect(collectText(failedTree)).toContain('16.0 GB / 32.0 GB (50%)');
      expect(findElement(failedTree, (el) => el.props.className === 'ctx-host-fresh-pill is-stale')).not.toBeNull();
      const alertEl = findElement(failedTree, (el) => el.props.role === 'alert');
      expect(alertEl).not.toBeNull();
      expect(findButtonByText(alertEl?.props.children as ReactNode, '重试')).not.toBeNull();

      // 2. Same-device online -> offline transition retains snapshot as stale with inline offline banner
      fail504 = false;
      const rAOffline = { ...rA, online: false };
      renderCard([rAOffline, rB], rAOffline);
      await Promise.resolve();
      const offlineTree = renderCard([rAOffline, rB], rAOffline);
      expect(collectText(offlineTree)).toContain('37%');
      expect(findElement(offlineTree, (el) => el.props.className === 'ctx-host-fresh-pill is-stale')).not.toBeNull();
      expect(findElement(offlineTree, (el) => el.props.role === 'alert')).not.toBeNull();

      // 3. Start slow retry on Alpha-PC, switch to Beta-PC, resolve Alpha-PC late: zero bleed + fresh Beta-PC
      resolveLateA = () => {};
      const retryBtn = findButtonByText(offlineTree, '重试');
      retryBtn?.onClick?.();
      renderCard([rAOffline, rB], rB);
      const switchingTree = renderCard([rAOffline, rB], rB);
      expect(collectText(switchingTree)).not.toContain('37%');
      expect(collectText(switchingTree)).not.toContain('Ryzen 9');
      await new Promise((r) => setTimeout(r, 0));
      const devBTree = renderCard([rAOffline, rB], rB);
      expect(collectText(devBTree)).toContain('24%');
      expect(collectText(devBTree)).toContain('Core i9');
      expect(collectText(devBTree)).not.toContain('已过期');

      resolveLateA?.(Response.json({ system: { ...partialSnap, cpu: { ...partialSnap.cpu, usagePct: 88 } } }));
      await new Promise((r) => setTimeout(r, 0));
      const afterLateTree = renderCard([rAOffline, rB], rB);
      expect(collectText(afterLateTree)).toContain('24%');
      expect(collectText(afterLateTree)).not.toContain('88%');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('computes freshness strictly from client receivedAtMs across skewed clocks, invalid sampledAt, and missing receipt time', async () => {
    const t0 = Date.parse('2026-12-23T10:00:00Z');
    const laggingSampledAt = new Date(t0 - 45_000).toISOString();
    const leadingSampledAt = new Date(t0 + 120_000).toISOString();

    // 45s lagging remote clock: fresh immediately on receipt
    const lagging = getTelemetryFreshness({ sampledAt: laggingSampledAt, staleAfterMs: 30_000 }, t0, t0);
    expect(lagging.isStale).toBe(false);
    expect(lagging.ageMs).toBe(0);
    expect(lagging.sampledAtMs).toBe(t0 - 45_000);

    // 120s leading remote clock: expires strictly after staleAfterMs on client clock
    const leadingFresh = getTelemetryFreshness({ sampledAt: leadingSampledAt, staleAfterMs: 30_000 }, t0 + 29_999, t0);
    expect(leadingFresh.isStale).toBe(false);
    expect(leadingFresh.ageMs).toBe(29_999);
    const leadingStale = getTelemetryFreshness({ sampledAt: leadingSampledAt, staleAfterMs: 30_000 }, t0 + 30_000, t0);
    expect(leadingStale.isStale).toBe(true);
    expect(leadingStale.ageMs).toBe(30_000);

    // Empty or unparseable sampledAt still expires from receivedAtMs
    const emptyFresh = getTelemetryFreshness({ sampledAt: '', staleAfterMs: 15_000 }, t0 + 14_999, t0);
    expect(emptyFresh.sampledAtMs).toBeNull();
    expect(emptyFresh.isStale).toBe(false);
    const invalidStale = getTelemetryFreshness({ sampledAt: 'not-a-date', staleAfterMs: 15_000 }, t0 + 15_000, t0);
    expect(invalidStale.sampledAtMs).toBeNull();
    expect(invalidStale.ageMs).toBe(15_000);
    expect(invalidStale.isStale).toBe(true);

    // Missing or non-finite receivedAtMs is conservatively stale
    expect(getTelemetryFreshness({ sampledAt: new Date(t0).toISOString() }, t0)).toMatchObject({
      ageMs: null,
      staleAfterMs: DEFAULT_TELEMETRY_STALE_AFTER_MS,
      isStale: true,
    });
    expect(getTelemetryFreshness({ sampledAt: new Date(t0).toISOString() }, t0, null)).toMatchObject({ ageMs: null, isStale: true });
    expect(getTelemetryFreshness({ sampledAt: new Date(t0).toISOString() }, t0, Number.NaN)).toMatchObject({ ageMs: null, isStale: true });

    // Local and remote fetchers record client receipt time via Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0 + 1234);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ system: partialSnap, ...partialSnap })));
    try {
      const localRes = await fetchLocalDesktopSystemStatus(false);
      expect(localRes.ok).toBe(true);
      expect(localRes.receivedAtMs).toBe(t0 + 1234);
      const remoteRes = await fetchRemoteRunnerSystemStatus('r-1', false);
      expect(remoteRes.ok).toBe(true);
      expect(remoteRes.receivedAtMs).toBe(t0 + 1234);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('registers visibilitychange/online resume listeners in DeviceDetailSheet, refreshes stale online snapshots, and cleans up on close', async () => {
    let nowMs = Date.parse('2026-12-23T10:00:00Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const { docListeners, winListeners, fakeDoc, fakeWin } = createResumeEnv();
    const skewedSnap: DeviceSystemSnapshot = {
      ...partialSnap,
      sampledAt: new Date(nowMs - 45_000).toISOString(),
      staleAfterMs: 15_000,
    };
    const fetchMock = vi.fn(async () => Response.json({ system: skewedSnap }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', fakeWin);

    try {
      const h = createHarness();
      harnessBox.current = h;
      const target = { deviceKey: 'r-skew', deviceName: 'Skew-PC', runnerId: 'r-skew', online: true, runningTaskCount: 0 };
      const renderSheet = (activeTarget: typeof target | null) => {
        resetCursors(h);
        return DeviceDetailSheet({
          target: activeTarget,
          remoteDesktop: stubStore,
          isEn: false,
          onClose: () => {},
          onViewTasks: () => {},
          onToast: () => {},
        });
      };

      renderSheet(target);
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(docListeners.get('visibilitychange')?.size).toBe(1);
      expect(winListeners.get('online')?.size).toBe(1);

      // Fresh immediately despite 45s lagging remote sampledAt
      const freshTree = renderSheet(target);
      expect(collectText(freshTree)).not.toContain('已过期');

      // Advance past TTL while hidden: hidden events must NOT trigger fetch
      nowMs += 20_000;
      fakeDoc.visibilityState = 'hidden';
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      for (const fn of winListeners.get('online') ?? []) fn();
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Foreground resume triggers exactly one refresh
      fakeDoc.visibilityState = 'visible';
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      renderSheet(target);

      // Online event while visible and stale triggers one refresh
      nowMs += 20_000;
      for (const fn of winListeners.get('online') ?? []) fn();
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).toHaveBeenCalledTimes(3);
      renderSheet(target);

      // Closing sheet removes all listeners and produces zero further fetches
      renderSheet(null);
      expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
      expect(winListeners.get('online')?.size ?? 0).toBe(0);
      nowMs += 20_000;
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      for (const fn of winListeners.get('online') ?? []) fn();
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('registers resume listeners in ContextHostTelemetryCard, expires empty sampledAt, skips offline auto-refresh, and cleans up on unmount', async () => {
    let nowMs = Date.parse('2026-12-23T11:00:00Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const { docListeners, winListeners, fakeDoc, fakeWin } = createResumeEnv();
    const noTimestampSnap: DeviceSystemSnapshot = { ...partialSnap, sampledAt: '', staleAfterMs: 10_000 };
    const fetchMock = vi.fn(async () => Response.json({ system: noTimestampSnap }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', fakeWin);

    try {
      const h = createHarness();
      harnessBox.current = h;
      const productStore = {
        connectionMode: 'platform-gateway',
        hostCapabilities: { platform: 'browser' },
        pushToast: () => {}, setSettingsOpen: () => {}, openContextSidebar: () => {},
      } as unknown as OsmatProductStore;
      const renderCard = (online: boolean) => {
        const runner = { id: 'r-card', deviceName: 'Card-PC', online };
        resetCursors(h);
        return ContextHostTelemetryCard({
          store: productStore,
          agentHub: { runners: [runner], sessions: [], activeRunner: runner } as unknown as AgentHubGlobalStore,
          remoteDesktop: stubStore,
        });
      };

      renderCard(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(docListeners.get('visibilitychange')?.size).toBe(1);
      expect(winListeners.get('online')?.size).toBe(1);

      // Empty sampledAt is fresh on arrival
      expect(collectText(renderCard(true))).not.toContain('已过期');

      // After TTL elapses, visible resume marks stale and triggers one on-demand refresh
      nowMs += 12_000;
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      renderCard(true);

      // When target is offline, resume after TTL marks stale without auto-fetching
      renderCard(false);
      const offlineTree = renderCard(false);
      const retryBtn = findButtonByText(offlineTree, '重试');
      expect(retryBtn?.onClick).toBeTypeOf('function');
      retryBtn?.onClick?.();
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchMock).toHaveBeenCalledTimes(3);
      renderCard(false);
      nowMs += 12_000;
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(collectText(renderCard(false))).toContain('已过期');

      // Unmount cleans up listeners and prevents further fetches
      for (const e of h.effects) e.cleanup?.();
      expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
      expect(winListeners.get('online')?.size ?? 0).toBe(0);
      for (const fn of docListeners.get('visibilitychange') ?? []) fn();
      for (const fn of winListeners.get('online') ?? []) fn();
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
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
