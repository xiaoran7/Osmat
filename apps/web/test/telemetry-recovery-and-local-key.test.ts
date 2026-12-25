/**
 * Behavioral Regression Suite for Telemetry Resume Recovery, Local Key Stability & Nullable CPU Cores
 * (`telemetry-recovery-and-local-key.test.ts`).
 * Author: Tanner
 */
import { isValidElement, type ReactNode } from 'react';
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
import { shortCpuLabel } from '../src/components/contextHostTelemetryHelpers';
import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';
import { sanitizeDeviceSystemSnapshot } from '../src/lib/remoteDesktopClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { ActiveDeviceDetailTarget, RemoteDesktopStore } from '../src/state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../src/types/product';

function createHarness(): HookHarness {
  return { states: [], refs: [], callbacks: [], memos: [], effects: [], stateIdx: 0, refIdx: 0, cbIdx: 0, memoIdx: 0, effIdx: 0 };
}

function resetCursors(h: HookHarness) {
  h.stateIdx = 0; h.refIdx = 0; h.cbIdx = 0; h.memoIdx = 0; h.effIdx = 0;
}

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (isValidElement(node)) return collectText((node.props as { children?: ReactNode }).children);
  return '';
}

function findByClass(node: ReactNode, className: string): { type: unknown; props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByClass(child, className);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (typeof props.className === 'string' && props.className.split(/\s+/).includes(className)) {
    return { type: node.type, props };
  }
  return findByClass(props.children as ReactNode, className);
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
  if (node.type === 'button' && collectText(props.children).includes(label)) return props;
  return findButtonByText(props.children, label);
}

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
  const fireOnline = () => { for (const fn of [...(winListeners.get('online') ?? [])]) fn(); };
  const fireVisibility = () => { for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn(); };
  return { fakeDoc, fakeWin, fireOnline, fireVisibility };
}

function makeSnap(overrides: Partial<DeviceSystemSnapshot> = {}): DeviceSystemSnapshot {
  return {
    ok: true,
    source: 'osmat-node',
    hostname: 'Local-Workstation',
    osName: 'Linux',
    osVersion: '6.8',
    arch: 'x64',
    activityState: 'active',
    idleSeconds: 0,
    power: { source: 'ac', batteryPct: null, charging: null },
    cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 24 },
    memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 16 * 1024 ** 3, usedBytes: 16 * 1024 ** 3, usedPct: 50 },
    disk: { mount: '/', totalBytes: 512 * 1024 ** 3, freeBytes: 256 * 1024 ** 3, usedBytes: 256 * 1024 ** 3, usedPct: 50 },
    version: { component: 'osmat-server', currentVersion: '2.10.9', latestVersion: null, upToDate: null },
    sampledAt: '2026-12-24T12:00:00Z',
    cached: false,
    staleAfterMs: 15_000,
    ...overrides,
  };
}

const stubRemoteDesktop: RemoteDesktopStore = {
  detailTarget: null,
  activeDesktopTarget: null,
  openDeviceDetail: () => {},
  closeDeviceDetail: () => {},
  openRemoteDesktop: () => {},
  closeRemoteDesktop: () => {},
  dismissAllOverlays: () => {},
};

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  if (harnessBox.current) {
    for (const e of harnessBox.current.effects) e.cleanup?.();
  }
  harnessBox.current = null;
  vi.unstubAllGlobals();
});

describe('Telemetry resume recovery, local key stability & nullable CPU cores', () => {
  it('retries ContextHostTelemetryCard on online and visibilitychange after initial error, while respecting hidden/loading/offline/unbound guards', async () => {
    const env = createResumeEnv();
    vi.stubGlobal('document', env.fakeDoc);
    vi.stubGlobal('window', env.fakeWin);

    let attempt = 0;
    let resolveInFlight: ((res: Response) => void) | null = null;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) return Response.json({ ok: false, error: 'gateway_down' }, { status: 503 });
      if (attempt === 2) {
        return await new Promise<Response>((resolve) => {
          resolveInFlight = resolve;
        });
      }
      return Response.json({ system: makeSnap({ source: 'agenthub-runner', hostname: 'Remote-A' }) });
    });
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    harnessBox.current = h;
    const productStore = {
      connectionMode: 'platform-gateway',
      hostCapabilities: { platform: 'browser' },
      pushToast: () => {},
      setSettingsOpen: () => {},
      openContextSidebar: () => {},
    } as unknown as OsmatProductStore;
    const runner = { id: 'r-1', deviceName: 'Remote-A', online: true };
    const renderCard = (overrideRunner = runner) => {
      resetCursors(h);
      return ContextHostTelemetryCard({
        store: productStore,
        agentHub: { runners: [overrideRunner], sessions: [], activeRunner: overrideRunner } as unknown as AgentHubGlobalStore,
        remoteDesktop: stubRemoteDesktop,
      });
    };

    // 1. Initial mount fails -> errorMsg set, activeSnapshot is null
    renderCard();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    renderCard(); // commit errorMsg & loading=false into resume effect deps

    // Hidden tab must NOT retry
    env.fakeDoc.visibilityState = 'hidden';
    env.fireVisibility();
    env.fireOnline();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Visible tab + online triggers retry (attempt 2, held in-flight)
    env.fakeDoc.visibilityState = 'visible';
    env.fireOnline();
    renderCard(); // commit loading=true
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // While loading=true, another visibilitychange must NOT start a concurrent retry
    env.fireVisibility();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Resolve attempt 2 as error, commit state, then recover on visibilitychange (attempt 3)
    resolveInFlight!(Response.json({ ok: false, error: 'still_down' }, { status: 503 }));
    await flush();
    renderCard(); // commit errorMsg & loading=false
    env.fireVisibility();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const recoveredTree = renderCard();
    const freshnessEl = findByClass(recoveredTree, 'ctx-host-freshness');
    expect(freshnessEl).not.toBeNull();
    expect(collectText(freshnessEl?.props.children as ReactNode)).toContain('agenthub-runner');

    // Offline remote workstation must NOT auto-retry on online/visibilitychange
    const hOffline = createHarness();
    harnessBox.current = hOffline;
    fetchMock.mockClear();
    const offlineRunner = { id: 'r-off', deviceName: 'Off-PC', online: false };
    const renderOffline = () => {
      resetCursors(hOffline);
      return ContextHostTelemetryCard({
        store: productStore,
        agentHub: { runners: [offlineRunner], sessions: [], activeRunner: offlineRunner } as unknown as AgentHubGlobalStore,
        remoteDesktop: stubRemoteDesktop,
      });
    };
    renderOffline();
    await flush();
    renderOffline();
    env.fireOnline();
    env.fireVisibility();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('retries DeviceDetailSheet on online and visibilitychange after initial error, while ignoring hidden/loading/offline/unbound targets', async () => {
    const env = createResumeEnv();
    vi.stubGlobal('document', env.fakeDoc);
    vi.stubGlobal('window', env.fakeWin);

    let attempt = 0;
    let resolveInFlight: ((res: Response) => void) | null = null;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) return Response.json({ ok: false, error: 'timeout' }, { status: 504 });
      if (attempt === 2) {
        return await new Promise<Response>((resolve) => {
          resolveInFlight = resolve;
        });
      }
      return Response.json({ system: makeSnap({ source: 'agenthub-runner', hostname: 'Detail-PC' }) });
    });
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    harnessBox.current = h;
    const onlineTarget: ActiveDeviceDetailTarget = {
      deviceKey: 'r-detail',
      deviceName: 'Detail-PC',
      runnerId: 'r-detail',
      online: true,
      runningTaskCount: 1,
    };
    const renderSheet = (target: ActiveDeviceDetailTarget = onlineTarget) => {
      resetCursors(h);
      return DeviceDetailSheet({
        target,
        remoteDesktop: stubRemoteDesktop,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      });
    };

    renderSheet();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    renderSheet();

    // Hidden tab ignored
    env.fakeDoc.visibilityState = 'hidden';
    env.fireVisibility();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Visible + online retries (held in-flight)
    env.fakeDoc.visibilityState = 'visible';
    env.fireOnline();
    renderSheet();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // In-flight guard blocks duplicate resume retry
    env.fireVisibility();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveInFlight!(Response.json({ ok: false, error: 'still_failing' }, { status: 502 }));
    await flush();
    renderSheet();

    // visibilitychange recovers
    env.fireVisibility();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const recoveredTree = renderSheet();
    expect(collectText(recoveredTree)).toContain('agenthub-runner');

    // Unbound remote target must NOT auto-retry
    const hUnbound = createHarness();
    harnessBox.current = hUnbound;
    fetchMock.mockClear();
    const unboundTarget: ActiveDeviceDetailTarget = {
      deviceKey: 'unbound-1',
      deviceName: 'Unbound-PC',
      online: true,
      runningTaskCount: 0,
    };
    const renderUnbound = () => {
      resetCursors(hUnbound);
      return DeviceDetailSheet({
        target: unboundTarget,
        remoteDesktop: stubRemoteDesktop,
        isEn: false,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      });
    };
    renderUnbound();
    await flush();
    renderUnbound();
    env.fireOnline();
    env.fireVisibility();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('preserves local host snapshot with a single /v1/desktop/system-status fetch when localRunnerId resolves, and clears cross-device snapshot on switch', async () => {
    const env = createResumeEnv();
    vi.stubGlobal('document', env.fakeDoc);
    vi.stubGlobal('window', env.fakeWin);

    let resolveRunnerStatus: ((res: Response) => void) | null = null;
    const localSnap = makeSnap({ source: 'osmat-node', hostname: 'My-Local-PC', cpu: { model: 'Ryzen 9', logicalCores: 16, usagePct: 28 } });
    const remoteSnap = makeSnap({ source: 'agenthub-runner', hostname: 'Remote-Box', cpu: { model: 'Core i9', logicalCores: 24, usagePct: 61 } });
    const systemStatusUrls: string[] = [];
    const remoteUrls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/osmat-runner/status')) {
        return await new Promise<Response>((resolve) => {
          resolveRunnerStatus = resolve;
        });
      }
      if (url.includes('/v1/desktop/system-status')) {
        systemStatusUrls.push(url);
        return Response.json(localSnap);
      }
      if (url.includes('/v3/remote/runners/r-remote/system')) {
        remoteUrls.push(url);
        return Response.json({ system: remoteSnap });
      }
      return Response.json({ ok: false }, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const h = createHarness();
    harnessBox.current = h;
    const productStore = {
      connectionMode: 'local-hub',
      hostCapabilities: { platform: 'linux' },
      pushToast: () => {},
      setSettingsOpen: () => {},
      openContextSidebar: () => {},
    } as unknown as OsmatProductStore;
    const runners = [
      { id: 'r-local', deviceName: 'My-Local-PC', online: true },
      { id: 'r-remote', deviceName: 'Remote-Box', online: true },
    ];
    const renderCard = () => {
      resetCursors(h);
      return ContextHostTelemetryCard({
        store: productStore,
        agentHub: { runners, sessions: [], activeRunner: null } as unknown as AgentHubGlobalStore,
        remoteDesktop: stubRemoteDesktop,
      });
    };

    // Initial mount: localRunnerId is still pending, local system-status resolves once
    renderCard();
    await flush();
    expect(systemStatusUrls).toHaveLength(1);
    const beforeResolveTree = renderCard();
    expect(collectText(beforeResolveTree)).toContain('28%');
    expect(collectText(beforeResolveTree)).toContain('osmat-node');

    // Now /v1/desktop/osmat-runner/status resolves localRunnerId = 'r-local'
    // effectiveTarget.deviceKey transitions from 'local-host' to 'r-local', but telemetryKey stays 'local-host'
    resolveRunnerStatus!(
      Response.json({
        runner: { running: true, deviceId: 'r-local', boundGateway: 'https://hub.example.test', remoteConnected: true },
      }),
    );
    await flush();
    const afterResolveTree = renderCard();
    expect(systemStatusUrls).toHaveLength(1);
    expect(collectText(afterResolveTree)).toContain('28%');
    expect(collectText(afterResolveTree)).toContain('osmat-node');

    // Switching to remote runner clears local snapshot and fetches remote runner telemetry
    const remoteChip = findButtonByText(afterResolveTree, 'Remote-Box');
    expect(remoteChip?.onClick).toBeTypeOf('function');
    remoteChip?.onClick?.();
    const switchingTree = renderCard();
    // Stale local snapshot (28% / osmat-node) must NOT be misattributed to Remote-Box
    expect(collectText(switchingTree)).not.toContain('osmat-node');
    await flush();
    expect(remoteUrls).toHaveLength(1);
    const remoteTree = renderCard();
    expect(collectText(remoteTree)).toContain('61%');
    expect(collectText(remoteTree)).toContain('agenthub-runner');
  });

  it('keeps missing or invalid cpu.logicalCores as null end-to-end and renders honestly in both views', async () => {
    for (const invalid of [undefined, null, 0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
      const sanitized = sanitizeDeviceSystemSnapshot({
        ok: true,
        source: 'osmat-node',
        hostname: 'No-Cores-PC',
        osName: 'Linux',
        osVersion: '6.8',
        arch: 'x64',
        cpu: { model: 'Ryzen 9', logicalCores: invalid as never, usagePct: 20 },
        memory: { totalBytes: 8 * 1024 ** 3, availableBytes: 4 * 1024 ** 3, usedBytes: 4 * 1024 ** 3, usedPct: 50 },
        disk: { mount: '/', totalBytes: 100 * 1024 ** 3, freeBytes: 50 * 1024 ** 3, usedBytes: 50 * 1024 ** 3, usedPct: 50 },
        sampledAt: '2026-12-24T12:00:00Z',
      });
      expect(sanitized?.cpu.logicalCores).toBeNull();
    }

    expect(shortCpuLabel('AMD Ryzen 9 7950X', null, false)).toBe('AMD Ryzen 9 7950X');
    expect(shortCpuLabel('AMD Ryzen 9 7950X', null, true)).toBe('AMD Ryzen 9 7950X');
    expect(shortCpuLabel('', null, false)).toBe('');
    expect(shortCpuLabel('', 16, false)).toBe('16 线程');
    expect(shortCpuLabel('', 16, true)).toBe('16T');

    // Empty model + null logicalCores hides .ctx-host-cpu-model cleanly (no stray separator dot)
    const emptyCpuSnap = makeSnap({
      source: 'agenthub-runner',
      cpu: { model: '', logicalCores: null, usagePct: 19 },
    });
    vi.stubGlobal('window', { setTimeout, clearTimeout, location: new URL('http://localhost/') });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ system: emptyCpuSnap })));

    const hCard = createHarness();
    harnessBox.current = hCard;
    const productStore = {
      connectionMode: 'platform-gateway',
      hostCapabilities: { platform: 'browser' },
      pushToast: () => {},
      setSettingsOpen: () => {},
      openContextSidebar: () => {},
    } as unknown as OsmatProductStore;
    const runner = { id: 'r-null', deviceName: 'Null-Cores-PC', online: true };
    const renderCard = () => {
      resetCursors(hCard);
      return ContextHostTelemetryCard({
        store: productStore,
        agentHub: { runners: [runner], sessions: [], activeRunner: runner } as unknown as AgentHubGlobalStore,
        remoteDesktop: stubRemoteDesktop,
      });
    };
    renderCard();
    await flush();
    const cardTree = renderCard();
    expect(findByClass(cardTree, 'ctx-host-cpu-model')).toBeNull();
    expect(collectText(cardTree)).not.toContain('1 线程');
    expect(collectText(cardTree)).not.toContain('1T');

    // DeviceDetailSheet renders unavailable label instead of fabricated "1 核" / "1 cores"
    const hSheet = createHarness();
    harnessBox.current = hSheet;
    const renderSheet = (isEn: boolean) => {
      resetCursors(hSheet);
      return DeviceDetailSheet({
        target: { deviceKey: 'r-null', deviceName: 'Null-Cores-PC', runnerId: 'r-null', online: true, runningTaskCount: 0 },
        remoteDesktop: stubRemoteDesktop,
        isEn,
        onClose: () => {},
        onViewTasks: () => {},
        onToast: () => {},
      });
    };
    renderSheet(false);
    await flush();
    const zhSheetText = collectText(renderSheet(false));
    expect(zhSheetText).toContain('核心数暂不可用');
    expect(zhSheetText).not.toContain('1 核');
    const enSheetText = collectText(renderSheet(true));
    expect(enSheetText).toContain('Cores unavailable');
    expect(enSheetText).not.toContain('1 cores');
  });
});
