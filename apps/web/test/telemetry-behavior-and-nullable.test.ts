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

  it('DeviceDetailSheet retains keyed snapshot as stale with inline alert on 504 refresh failure, offline transition, and clears on cross-device switch', async () => {
    let mode: 'ok' | 'fail504' | 'recovered' = 'ok';
    const recoveredSnap: DeviceSystemSnapshot = {
      ...partialSnap,
      cpu: { ...partialSnap.cpu, usagePct: 52 },
      sampledAt: '2026-12-22T08:05:00Z',
    };
    const fetchMock = vi.fn(async () => {
      if (mode === 'fail504') return new Response('Gateway Timeout', { status: 504 });
      return Response.json({ system: mode === 'recovered' ? recoveredSnap : partialSnap });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });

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

    // Retry from inline alert recovers and clears alert
    mode = 'recovered';
    const retryBtn = findButtonByText(alertBox?.props.children as ReactNode, '重试');
    expect(retryBtn?.onClick).toBeTypeOf('function');
    retryBtn?.onClick?.();
    await new Promise((r) => setTimeout(r, 0));
    const recoveredTree = renderSheet(devA);
    expect(collectText(recoveredTree)).toContain('52%');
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

    // 3. Switching to a different device clears prior snapshot immediately with zero cross-device bleed
    const devB = { deviceKey: 'r-b', deviceName: 'Beta-PC', runnerId: 'r-b', online: false, runningTaskCount: 0 };
    const switchedTree = renderSheet(devB);
    const switchedText = collectText(switchedTree);
    expect(switchedText).not.toContain('52%');
    expect(switchedText).not.toContain('Ryzen 9');
    expect(switchedText).toContain('工作站当前离线');
  });

  it('ContextHostTelemetryCard retains keyed snapshot as stale with inline alert on 504 failure and offline transition, and clears on device switch', async () => {
    let fail504 = false;
    const fetchMock = vi.fn(async () => {
      if (fail504) return new Response('Gateway Timeout', { status: 504 });
      return Response.json({ system: partialSnap });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });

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
    const rB = { id: 'r-b', deviceName: 'Beta-PC', online: false };
    renderCard([rA, rB], rA);
    await new Promise((r) => setTimeout(r, 0));
    const loadedTree = renderCard([rA, rB], rA);
    expect(collectText(loadedTree)).toContain('37%');
    expect(collectText(loadedTree)).toContain('16.0 GB / 32.0 GB (50%)');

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

    // 3. Cross-device switch to Beta-PC clears Alpha-PC snapshot immediately
    renderCard([rAOffline, rB], rB);
    await Promise.resolve();
    const switchedTree = renderCard([rAOffline, rB], rB);
    const switchedText = collectText(switchedTree);
    expect(switchedText).not.toContain('37%');
    expect(switchedText).not.toContain('Ryzen 9');
  });
});
