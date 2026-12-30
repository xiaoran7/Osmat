/**
 * Behavioral Regression Suite for Parse-Boundary Telemetry Sanitization,
 * Honest Local Runner Online State, Cached-Error Resume Recovery,
 * and WindowsLiveDriverCard Collapse Abort + Capture Path Sanitization.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopHostDoctorReport,
  DesktopPrintWindowResult,
  DeviceSystemSnapshot,
  FloorJobVerificationResult,
  LiveDesktopWindowInfo,
} from '@osmat/protocol';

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
import {
  buildHostTelemetryTargets,
  formatCompactActivity,
  formatCompactPower,
} from '../src/components/contextHostTelemetryHelpers';
import { DeviceDetailSheet } from '../src/components/DeviceDetailSheet';
import { resolveLiveDeviceDetailTarget } from '../src/components/RemoteDesktopOverlayHost';
import { sanitizeCaptureOutputName, WindowsLiveDriverCard } from '../src/components/WindowsLiveDriverCard';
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

function cleanupHarness(h: HookHarness) {
  for (const eff of h.effects) eff?.cleanup?.();
  harnessBox.current = null;
}

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (isValidElement(node)) return collectText((node.props as { children?: ReactNode }).children);
  return '';
}

function findButton(node: ReactNode, predicate: (text: string, props: Record<string, unknown>) => boolean): ReactElement | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButton(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (node.type === 'button' && predicate(collectText(props.children as ReactNode), props)) {
    return node;
  }
  return findButton(props.children as ReactNode, predicate);
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function makeSnapshot(overrides: Partial<DeviceSystemSnapshot> = {}): DeviceSystemSnapshot {
  return {
    ok: true,
    source: 'osmat-node',
    hostname: 'Workstation-A',
    osName: 'Windows',
    osVersion: '11',
    arch: 'x64',
    activityState: 'active',
    idleSeconds: 0,
    power: { source: 'ac', batteryPct: null, charging: null },
    cpu: { model: 'Core i7', logicalCores: 8, usagePct: 22 },
    memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 8 * 1024 ** 3, usedBytes: 8 * 1024 ** 3, usedPct: 50 },
    disk: { mount: 'C:\\', totalBytes: 512 * 1024 ** 3, freeBytes: 256 * 1024 ** 3, usedBytes: 256 * 1024 ** 3, usedPct: 50 },
    version: { component: 'osmat-server', currentVersion: '2.10.9', upToDate: true },
    sampledAt: new Date().toISOString(),
    staleAfterMs: 60_000,
    ...overrides,
  };
}

function makeFakeBrowserEvents() {
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  const fakeDoc = {
    visibilityState: 'visible',
    addEventListener(type: string, fn: () => void) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
  };
  const fakeWin = {
    location: new URL('http://localhost/'),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener(type: string, fn: () => void) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      winListeners.get(type)?.delete(fn);
    },
  };
  return {
    fakeDoc,
    fakeWin,
    emitVisibility: (state: 'visible' | 'hidden') => {
      fakeDoc.visibilityState = state;
      for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn();
    },
    emitOnline: () => {
      for (const fn of [...(winListeners.get('online') ?? [])]) fn();
    },
  };
}

const origFetch = globalThis.fetch;
const origDoc = globalThis.document;
const origWin = globalThis.window;

function installFakeBrowserEnv() {
  const events = makeFakeBrowserEvents();
  Object.defineProperty(globalThis, 'document', { value: events.fakeDoc, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: events.fakeWin, configurable: true, writable: true });
  return events;
}

afterEach(() => {
  harnessBox.current = null;
  globalThis.fetch = origFetch;
  Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true, writable: true });
  vi.restoreAllMocks();
});

describe('telemetry sanitization, honest runner state, resume recovery & WindowsLiveDriverCard lifecycle', () => {
  it('validates candidate.power at the parse boundary in sanitizeDeviceSystemSnapshot', () => {
    const base = {
      ok: true,
      cpu: { model: 'Core i9', logicalCores: 16, usagePct: 12 },
      sampledAt: '2026-12-25T10:00:00Z',
    };

    const omittedPct = sanitizeDeviceSystemSnapshot({
      ...base,
      power: { source: 'battery' },
    });
    expect(omittedPct?.power).toEqual({ source: 'battery', batteryPct: null, charging: null });

    const malformedPower = sanitizeDeviceSystemSnapshot({
      ...base,
      power: { source: 'solar', batteryPct: '85', charging: 'yes' },
    });
    expect(malformedPower?.power).toEqual({ source: 'unknown', batteryPct: null, charging: null });

    const clampedAndNegative = sanitizeDeviceSystemSnapshot({
      ...base,
      power: { source: 'ac', batteryPct: 140, charging: true },
    });
    expect(clampedAndNegative?.power).toEqual({ source: 'ac', batteryPct: 100, charging: true });

    const arrayPower = sanitizeDeviceSystemSnapshot({
      ...base,
      power: ['battery', 50],
    });
    expect(arrayPower?.power).toEqual({ source: 'unknown', batteryPct: null, charging: null });
  });

  it('never renders synthetic Battery undefined% or Idle 5m when batteryPct is omitted or idleSeconds is null', async () => {
    const partialSnap = makeSnapshot({
      activityState: 'idle',
      idleSeconds: null,
      power: { source: 'battery', batteryPct: undefined as unknown as null, charging: null },
    });

    expect(formatCompactPower(partialSnap, true)).toBe('Battery');
    expect(formatCompactPower(partialSnap, false)).toBe('电池');
    expect(formatCompactActivity(partialSnap, true, true)).toBe('Idle');
    expect(formatCompactActivity(partialSnap, true, false)).toBe('空闲');

    const realIdleSnap = makeSnapshot({
      activityState: 'idle',
      idleSeconds: 180,
      power: { source: 'battery', batteryPct: 64, charging: false },
    });
    expect(formatCompactPower(realIdleSnap, true)).toBe('64%');
    expect(formatCompactActivity(realIdleSnap, true, true)).toBe('Idle 3m');
    expect(formatCompactActivity(realIdleSnap, true, false)).toBe('空闲 3m');

    // Render DeviceDetailSheet with partial power & null idleSeconds
    installFakeBrowserEnv();
    globalThis.fetch = vi.fn(async () => Response.json(partialSnap)) as typeof fetch;
    const h = createHarness();
    harnessBox.current = h;
    const stubRemote: RemoteDesktopStore = {
      detailTarget: null, activeDesktopTarget: null,
      openDeviceDetail: () => {}, closeDeviceDetail: () => {}, openRemoteDesktop: () => {}, closeRemoteDesktop: () => {},
      dismissAllOverlays: () => {},
    };
    const target: ActiveDeviceDetailTarget = {
      deviceKey: 'local-host', deviceName: 'Workstation-A', isLocalHost: true, online: true, runningTaskCount: 0,
    };

    resetCursors(h);
    DeviceDetailSheet({ target, remoteDesktop: stubRemote, isEn: true, onClose: () => {}, onViewTasks: () => {}, onToast: () => {} });
    await flushMicrotasks();

    resetCursors(h);
    const enTree = DeviceDetailSheet({ target, remoteDesktop: stubRemote, isEn: true, onClose: () => {}, onViewTasks: () => {}, onToast: () => {} });
    const enText = collectText(enTree);
    expect(enText).toContain('On Battery');
    expect(enText).toContain('Idle');
    expect(enText).not.toContain('undefined%');
    expect(enText).not.toContain('Idle 5m');

    resetCursors(h);
    const zhTree = DeviceDetailSheet({ target, remoteDesktop: stubRemote, isEn: false, onClose: () => {}, onViewTasks: () => {}, onToast: () => {} });
    const zhText = collectText(zhTree);
    expect(zhText).toContain('电池供电');
    expect(zhText).toContain('空闲');
    expect(zhText).not.toContain('undefined%');
    expect(zhText).not.toContain('空闲 5 分钟');
    cleanupHarness(h);
  });

  it('propagates matchedLocalRunner.online=false honestly while keeping local telemetry probes active', async () => {
    const targets = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: true,
      localHostname: 'Local-PC',
      localRunnerId: 'runner-local-01',
      runners: [{ id: 'runner-local-01', deviceName: 'Local-PC', online: false, localDirect: true }],
      sessions: [],
    });
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      deviceKey: 'runner-local-01',
      runnerId: 'runner-local-01',
      isLocalHost: true,
      online: false,
    });

    const liveTarget = resolveLiveDeviceDetailTarget(
      { ...targets[0]!, online: true },
      { runners: [{ id: 'runner-local-01', deviceName: 'Local-PC', online: false, localDirect: true } as never], sessions: [] },
      true,
    );
    expect(liveTarget).toMatchObject({ deviceKey: 'runner-local-01', isLocalHost: true, online: false });

    installFakeBrowserEnv();
    const fetchedUrls: string[] = [];
    let fetchCount = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input));
      fetchCount += 1;
      if (fetchCount === 2) {
        return Response.json({ ok: false, error: 'local_status_unavailable' }, { status: 503 });
      }
      return Response.json(makeSnapshot({ hostname: 'Local-PC' }));
    }) as typeof fetch;

    const h = createHarness();
    harnessBox.current = h;
    const stubRemote: RemoteDesktopStore = {
      detailTarget: null, activeDesktopTarget: null,
      openDeviceDetail: () => {}, closeDeviceDetail: () => {}, openRemoteDesktop: () => {}, closeRemoteDesktop: () => {},
      dismissAllOverlays: () => {},
    };
    resetCursors(h);
    const initialTree = DeviceDetailSheet({
      target: liveTarget,
      remoteDesktop: stubRemote,
      isEn: true,
      onClose: () => {},
      onViewTasks: () => {},
      onToast: () => {},
    });
    expect(renderToStaticMarkup(initialTree)).not.toContain('dev-detail-avatar-dot is-online');
    await flushMicrotasks();

    expect(fetchedUrls.some((u) => u.includes('/v1/desktop/system-status'))).toBe(true);
    resetCursors(h);
    const tree = DeviceDetailSheet({
      target: liveTarget,
      remoteDesktop: stubRemote,
      isEn: true,
      onClose: () => {},
      onViewTasks: () => {},
      onToast: () => {},
    });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('dev-detail-avatar-dot is-online');
    expect(html).toContain('In Use');
    expect(html).toContain('Runner Offline');
    const remoteBtn = findButton(tree, (txt) => txt.includes('Remote Control'));
    expect((remoteBtn?.props as { disabled?: boolean })?.disabled).toBe(true);

    // Refresh fails while retaining the cached snapshot -> stale snapshot must not keep showing online/In Use
    const refreshBtn = findButton(tree, (txt) => txt.includes('Refresh'));
    expect(refreshBtn).toBeTruthy();
    (refreshBtn?.props as { onClick?: () => void })?.onClick?.();
    await flushMicrotasks();

    resetCursors(h);
    const failedTree = DeviceDetailSheet({
      target: liveTarget,
      remoteDesktop: stubRemote,
      isEn: true,
      onClose: () => {},
      onViewTasks: () => {},
      onToast: () => {},
    });
    const failedHtml = renderToStaticMarkup(failedTree);
    expect(failedHtml).not.toContain('dev-detail-avatar-dot is-online');
    expect(failedHtml).not.toContain('In Use');
    expect(failedHtml).toContain('<span>Offline</span>');
    expect(failedHtml).toContain('Stale');
    expect(failedHtml).toContain('HTTP 503');
    expect(failedHtml).toContain('Runner Offline');
    cleanupHarness(h);
  });

  it('retries cached-snapshot errors on foreground visibilitychange and online resume in DeviceDetailSheet and ContextHostTelemetryCard', async () => {
    const events = installFakeBrowserEnv();

    // 1. DeviceDetailSheet cached-error resume recovery
    let sheetCall = 0;
    globalThis.fetch = vi.fn(async () => {
      sheetCall += 1;
      if (sheetCall === 2) return Response.json({ ok: false, error: 'transient_503' }, { status: 503 });
      return Response.json(makeSnapshot({ cpu: { model: 'Core i7', logicalCores: 8, usagePct: sheetCall === 1 ? 20 : 35 } }));
    }) as typeof fetch;

    const h1 = createHarness();
    harnessBox.current = h1;
    const stubRemote: RemoteDesktopStore = {
      detailTarget: null, activeDesktopTarget: null,
      openDeviceDetail: () => {}, closeDeviceDetail: () => {}, openRemoteDesktop: () => {}, closeRemoteDesktop: () => {},
      dismissAllOverlays: () => {},
    };
    const target: ActiveDeviceDetailTarget = {
      deviceKey: 'local-host', deviceName: 'Workstation-A', isLocalHost: true, online: true, runningTaskCount: 0,
    };

    const renderSheet = () => {
      resetCursors(h1);
      return DeviceDetailSheet({ target, remoteDesktop: stubRemote, isEn: true, onClose: () => {}, onViewTasks: () => {}, onToast: () => {} });
    };
    renderSheet();
    await flushMicrotasks();
    expect(sheetCall).toBe(1);

    let sheetTree = renderSheet();
    const refreshBtn = findButton(sheetTree, (txt) => txt.includes('Refresh'));
    (refreshBtn?.props as { onClick?: () => void }).onClick?.();
    await flushMicrotasks();
    expect(sheetCall).toBe(2);

    sheetTree = renderSheet();
    expect(collectText(sheetTree)).toContain('HTTP 503');

    events.emitVisibility('visible');
    await flushMicrotasks();
    expect(sheetCall).toBe(3);

    sheetTree = renderSheet();
    expect(collectText(sheetTree)).not.toContain('HTTP 503');
    expect(collectText(sheetTree)).toContain('35%');
    cleanupHarness(h1);

    // 2. ContextHostTelemetryCard cached-error resume recovery
    let cardTelemetryCall = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/desktop/osmat-runner/status')) {
        return Response.json({ ok: true, runner: { running: true, deviceId: 'runner-local-01', boundGateway: 'https://gw.example', remoteConnected: true } });
      }
      cardTelemetryCall += 1;
      if (cardTelemetryCall === 2) return Response.json({ ok: false, error: 'network_hiccup' }, { status: 503 });
      return Response.json(makeSnapshot({ cpu: { model: 'Core i7', logicalCores: 8, usagePct: cardTelemetryCall === 1 ? 18 : 42 } }));
    }) as typeof fetch;

    const h2 = createHarness();
    harnessBox.current = h2;
    const fakeStore = {
      connectionMode: 'desktop-hub',
      hostCapabilities: { platform: 'win32' },
      pushToast: vi.fn(),
      setSettingsOpen: vi.fn(),
    } as unknown as OsmatProductStore;
    const fakeAgentHub = { runners: [], sessions: [], activeRunner: null } as unknown as AgentHubGlobalStore;

    const renderCard = () => {
      resetCursors(h2);
      return ContextHostTelemetryCard({ store: fakeStore, agentHub: fakeAgentHub, remoteDesktop: stubRemote });
    };
    renderCard();
    await flushMicrotasks();
    expect(cardTelemetryCall).toBe(1);

    let cardTree = renderCard();
    const cardRefreshBtn = findButton(cardTree, (_txt, props) => String(props['aria-label'] ?? '').includes('刷新'));
    (cardRefreshBtn?.props as { onClick?: () => void }).onClick?.();
    await flushMicrotasks();
    expect(cardTelemetryCall).toBe(2);

    cardTree = renderCard();
    expect(collectText(cardTree)).toContain('HTTP 503');

    events.emitOnline();
    await flushMicrotasks();
    expect(cardTelemetryCall).toBe(3);

    cardTree = renderCard();
    expect(collectText(cardTree)).not.toContain('HTTP 503');
    expect(collectText(cardTree)).toContain('42%');
    cleanupHarness(h2);
  });

  it('aborts in-flight snapshot, floor-job, and capture probes on collapse and sanitizes capture outputPath', async () => {
    expect(sanitizeCaptureOutputName('C:\\Users\\example\\AppData\\Local\\Temp\\osmat-cap-101.png')).toBe('osmat-cap-101.png');
    expect(sanitizeCaptureOutputName('/Users/example/.osmat/captures/window-101.bmp')).toBe('window-101.bmp');
    expect(sanitizeCaptureOutputName('captures/window-101.bmp')).toBe('window-101.bmp');
    expect(sanitizeCaptureOutputName('C:\\')).toBe('');
    expect(sanitizeCaptureOutputName('..')).toBe('');

    const notepad: LiveDesktopWindowInfo = {
      hwnd: 101, pid: 1234, exeName: 'notepad.exe', title: 'Notes', className: 'Notepad',
      rect: { left: 0, top: 0, width: 800, height: 600 }, isMinimized: false, isVisible: true,
      gateAllowed: true, gateCode: 'ALLOWED',
    };
    const host: DesktopHostDoctorReport = {
      ok: true, platform: 'win32', driverAvailable: true, integrityLevel: 'Medium',
      dpiAwareness: 'PerMonitorV2', selfSetPids: [100],
    };

    const pendingSignals: Record<string, AbortSignal | undefined> = {};
    let holdNextProbes = false;
    let postCollapseRequests = 0;
    let collapsed = false;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (collapsed) postCollapseRequests += 1;
      if (holdNextProbes && (url.includes('/v1/desktop/host-status') || url.includes('/v1/desktop/windows') || url.includes('/v1/desktop/floor-job-verify') || url.includes('/v1/desktop/capture-window'))) {
        pendingSignals[url] = init?.signal ?? undefined;
        return await new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
        });
      }
      if (url.includes('/v1/desktop/host-status')) return Response.json({ ...host, report: host });
      if (url.includes('/v1/desktop/windows')) return Response.json({ ok: true, driverAvailable: true, windows: [notepad] });
      if (url.includes('/v1/desktop/capture-window')) {
        return Response.json({
          ok: true,
          hwnd: 101,
          width: 1280,
          height: 720,
          bytesWritten: 24576,
          outputPath: 'C:\\Users\\example\\AppData\\Local\\Temp\\window-101.bmp',
          foregroundUnchanged: true,
        } satisfies DesktopPrintWindowResult);
      }
      if (url.includes('/v1/desktop/floor-job-verify')) {
        return Response.json({
          ok: true,
          jobKillOnCloseArmed: true,
          breakawayAllowed: false,
          windowsHideApplied: true,
          spawnedChildPid: 9001,
          survivingProcessesAfterClose: 0,
          durationMs: 12,
          detail: 'OK',
        } satisfies FloorJobVerificationResult);
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const h = createHarness();
    harnessBox.current = h;
    const renderWinCard = (open: boolean) => {
      resetCursors(h);
      return WindowsLiveDriverCard({ hostPlatform: 'win32', open });
    };

    // Initial open load populates windows & hostStatus
    renderWinCard(true);
    await flushMicrotasks();
    let tree = renderWinCard(true);

    // Trigger capture and verify sanitized basename without host directory prefix
    const captureBtn = findButton(tree, (txt) => txt.includes('截图') || txt.includes('Capture'));
    (captureBtn?.props as { onClick?: () => void }).onClick?.();
    await flushMicrotasks();
    tree = renderWinCard(true);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('window-101.bmp');
    expect(html).not.toContain('C:\\Users\\example');
    expect(html).not.toContain('AppData');

    // Start in-flight floor-job, capture, and snapshot probes, then collapse
    holdNextProbes = true;
    const floorBtn = findButton(tree, (txt) => txt.includes('检验零残留') || txt.includes('Verify Zero Orphans'));
    expect(floorBtn).not.toBeNull();
    (floorBtn!.props as { onClick?: () => void }).onClick?.();
    (captureBtn!.props as { onClick?: () => void }).onClick?.();
    const refreshBtn = findButton(tree, (txt) => txt.includes('刷新') || txt.includes('Refresh'));
    expect(refreshBtn).not.toBeNull();
    (refreshBtn!.props as { onClick?: () => void }).onClick?.();
    await flushMicrotasks(2);

    const startedKeys = Object.keys(pendingSignals);
    expect(startedKeys.some((u) => u.includes('/v1/desktop/floor-job-verify'))).toBe(true);
    expect(startedKeys.some((u) => u.includes('/v1/desktop/capture-window'))).toBe(true);
    expect(startedKeys.some((u) => u.includes('/v1/desktop/host-status') || u.includes('/v1/desktop/windows'))).toBe(true);

    // Collapse disclosure -> open=false
    collapsed = true;
    renderWinCard(false);
    await flushMicrotasks();

    for (const signal of Object.values(pendingSignals)) {
      expect(signal?.aborted).toBe(true);
    }
    expect(postCollapseRequests).toBe(0);
    cleanupHarness(h);
  });
});
