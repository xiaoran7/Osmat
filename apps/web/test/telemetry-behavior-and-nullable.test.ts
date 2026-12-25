/**
 * Behavioral Regression Suite for Hardware Telemetry Hooks (#76 + #109 + #107-pick).
 * Verifies without fragile source-string assertions:
 * 1. SSE session array updates do NOT re-trigger telemetry fetches (primitive dependency keys stop request storms)
 * 2. Offline remote target skips auto-probe on mount (force=false), while clicking Retry (force=true) DOES probe /system?force=1
 * 3. Partial nullable telemetry snapshots render `--` / `暂不可用` (never 0 B or 0%) in both sidebar card and detail sheet
 * Author: Tanner
 */
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSystemSnapshot, MagpieUsageRequestRow, MagpieUsageSummaryResponse } from '@osmat/protocol';
import {
  collectText,
  createHarness,
  createResumeEnv,
  depsEqual,
  findButtonByText,
  findElement,
  resetCursors,
  type HookHarness,
} from './helpers/telemetry-test-helpers';

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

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
import { MagpieStageUsageTab } from '../src/components/MagpieStageTabs';
import { MagpieTelemetrySheet } from '../src/components/MagpieTelemetrySheet';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { MagpiePluginStore } from '../src/state/useMagpiePluginStore';
import type { RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../src/types/product';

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
    openDeviceDetail: () => {}, closeDeviceDetail: () => {}, openRemoteDesktop: () => {}, closeRemoteDesktop: () => {}, dismissAllOverlays: () => {},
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

    // Also verify partial nullable snapshot rendered honestly (no 0 B, displays snapshot source)
    const rendered = collectText(tree);
    expect(rendered).toContain('37%');
    expect(rendered).toContain('16.0 GB / 32.0 GB (50%)');
    expect(rendered).toContain('暂不可用');
    expect(rendered).not.toContain('0 B');
    expect(rendered).toContain('osmat-win-driver');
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

  it('renders -- for absent Magpie usage/concurrency/bucket/row metrics and full totalTokens for cached Anthropic rows', () => {
    const nullableUsage: MagpieUsageSummaryResponse = {
      ok: true,
      window: '24h',
      requests: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalTokens: null,
      costUsd: null,
      errors: null,
      byModel: [
        {
          key: 'local/llama',
          label: 'local/llama',
          requests: null,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          totalTokens: null,
          costUsd: null,
        },
      ],
      byProvider: [
        {
          key: 'ollama',
          label: 'ollama',
          requests: 3,
          inputTokens: 400,
          outputTokens: 100,
          cacheReadTokens: null,
          totalTokens: 500,
          costUsd: null,
        },
      ],
      byAccount: [],
    };
    const rows: MagpieUsageRequestRow[] = [
      {
        id: 'row-anthropic',
        timestamp: '2026-12-24T00:00:00Z',
        model: 'anthropic/claude-sonnet-4-6',
        provider: 'anthropic',
        inputTokens: 120,
        outputTokens: 80,
        cacheReadTokens: 15000,
        cacheWriteTokens: 3000,
        totalTokens: 18200,
        costUsd: 0.042,
        status: 200,
      },
      {
        id: 'row-empty',
        timestamp: '2026-12-24T00:01:00Z',
        model: 'local/llama',
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
      },
    ];

    const stageTree = MagpieStageUsageTab({
      win: '24h',
      onChangeWin: () => {},
      usage: nullableUsage,
      requests: rows,
    });
    const stageText = collectText(stageTree);
    expect(stageText).toContain('-- 次 · -- · --');
    expect(stageText).toContain('3 次 · 500 · --');
    expect(stageText).toContain('↑-- ↓--');
    expect(stageText).not.toContain('$0.00');

    const h = createHarness();
    harnessBox.current = h;
    h.states[0] = 'usage';
    const magpiePlugin = {
      config: { enabled: true, enabledMcpServers: [] },
      dashboard: {
        ok: true,
        configured: true,
        enabled: true,
        probedAt: '2026-12-24T00:00:00Z',
        effectiveBaseUrl: 'http://127.0.0.1:3425',
        heldKeyMode: false,
        degradedEndpoints: [],
        usage: nullableUsage,
        recentRequests: rows,
        concurrency: { ok: true, active: null, waiting: null, requests: [], keys: [], tools: [] },
        accounts: [],
        trace: [],
        mcpServers: [],
        quotas: { ok: true, cards: [] },
      },
      window: '24h',
      loadingDashboard: false,
      refreshingQuotas: false,
      setWindow: () => {},
      refreshDashboard: async () => {},
      refreshQuotas: async () => {},
      saveConfig: async () => {},
      listMcpTools: async () => ({ ok: true, tools: [] }),
      callMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    } as unknown as MagpiePluginStore;

    resetCursors(h);
    const usageSheetText = collectText(MagpieTelemetrySheet({ inline: true, magpiePlugin }));
    expect(usageSheetText).toContain('18.2K tok');
    expect(usageSheetText).not.toContain('200 tok');
    expect(usageSheetText).toContain('--');
    expect(usageSheetText).not.toContain('$0.00');
  });
});
