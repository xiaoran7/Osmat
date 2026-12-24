/**
 * Behavioral regression tests for AndroidApkAuditCard:
 * - Zero raw USB hardware serials rendered; missing models show `未识别型号` + opaque tag; duplicate models disambiguated
 * - Explicit ADB state badges (`未授权 USB 调试`, `ADB 离线`, other non-`device`) & three-state install labels
 * - Retains last valid report on HTTP 500 / timeout with `采样时间`, `已缓存`, inline `role="alert"` + `重试`, and recovers
 * - Aborts active request on unmount or disclosure close (`open={false}`), and ignores slow out-of-order responses
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AndroidEdgeBuildReport, ConnectedAdbDeviceInfo } from '@osmat/protocol';

const hookState = vi.hoisted(() => ({
  slots: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  cursor: 0,
  refCursor: 0,
  effects: [] as Array<() => void | (() => void)>,
  cleanups: [] as Array<() => void>,
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookState.cursor++;
      if (!(idx in hookState.slots)) {
        hookState.slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        hookState.slots[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(hookState.slots[idx] as T)
          : next;
      };
      return [hookState.slots[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookState.refCursor++;
      if (!(idx in hookState.refs)) {
        hookState.refs[idx] = { current: initial };
      }
      return hookState.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: (effect: () => void | (() => void)) => {
      hookState.effects.push(effect);
    },
  };
});

import { AndroidApkAuditCard, type AndroidApkAuditCardProps } from '../src/components/AndroidApkAuditCard';

const origFetch = globalThis.fetch;
const origWindow = (globalThis as { window?: unknown }).window;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeReport(
  connectedDevices: ConnectedAdbDeviceInfo[],
  overrides: Partial<AndroidEdgeBuildReport> = {},
): AndroidEdgeBuildReport {
  return {
    ok: true,
    applicationId: 'dev.tanner.osmat',
    coexistsWithPackage: 'dev.tanner.hermesmobile',
    versionCode: 21070,
    versionName: '2.10.7',
    built: true,
    budgetLimitMb: null,
    legacyHermesApkMb: 38.03,
    arm64Apk: {
      variant: 'arm64-v8a',
      fileName: 'osmat-arm64-release.apk',
      sizeBytes: 5_054_136,
      sizeMb: 4.82,
      sha256: '9f4c2a1e88b0c0ffee1234567890abcdef1234567890abcdef1234567890abcd',
      dexCount: 1,
      dexCompressedBytes: 400_000,
      webAssetCount: 14,
      nativeSoEntries: [],
      hasChaquopyPayload: false,
      hasEmbeddedTermuxBootstrap: true,
    },
    under6MbBudget: true,
    zeroChaquopyVerified: true,
    embeddedTermuxBundled: true,
    purifiedModules: ['OsmatKeepAliveService'],
    connectedDevices,
    sampledAt: '2026-12-23T14:32:08.000Z',
    ...overrides,
  };
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function findButtonByText(node: ReactNode, label: string): ReactElement<{ onClick?: () => unknown; disabled?: boolean }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButtonByText(child, label);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement<{ children?: ReactNode; onClick?: () => unknown; disabled?: boolean }>(node)) {
    if (node.type === 'button' && extractText(node.props.children).includes(label)) {
      return node;
    }
    return findButtonByText(node.props.children, label);
  }
  return null;
}

function renderCard(props: AndroidApkAuditCardProps = {}): { tree: ReactElement; html: string } {
  hookState.cursor = 0;
  hookState.refCursor = 0;
  hookState.effects = [];
  const tree = AndroidApkAuditCard(props);
  const html = renderToStaticMarkup(tree);
  return { tree, html };
}

function runEffects(): void {
  while (hookState.cleanups.length > 0) {
    hookState.cleanups.pop()?.();
  }
  for (const fx of hookState.effects) {
    const cleanup = fx();
    if (typeof cleanup === 'function') hookState.cleanups.push(cleanup);
  }
}

function unmountCard(): void {
  while (hookState.cleanups.length > 0) {
    hookState.cleanups.pop()?.();
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  hookState.slots = [];
  hookState.refs = [];
  hookState.cursor = 0;
  hookState.refCursor = 0;
  hookState.effects = [];
  hookState.cleanups = [];
  (globalThis as { window?: unknown }).window = {
    location: {
      hostname: '127.0.0.1',
      protocol: 'http:',
      port: '4390',
      origin: 'http://127.0.0.1:4390',
      href: 'http://127.0.0.1:4390/',
      pathname: '/',
      search: '',
    },
  };
});

afterEach(() => {
  unmountCard();
  globalThis.fetch = origFetch;
  (globalThis as { window?: unknown }).window = origWindow;
  vi.restoreAllMocks();
});

describe('AndroidApkAuditCard behavioral regressions', () => {
  it('renders explicit ADB state badges, three-state install labels, duplicate-model tags, and zero raw serials', async () => {
    const report = makeReport([
      { serial: 'usb-a1b2c3d4', state: 'device', model: 'Pixel 8', androidRelease: '15', osmatInstalled: true },
      { serial: 'usb-e5f60718', state: 'device', model: 'Pixel 8', androidRelease: '15', osmatInstalled: false },
      { serial: 'RAW_UNAUTH_SERIAL_77', state: 'unauthorized' },
      { serial: 'usb-4b3a2c1d', state: 'offline' },
      { serial: 'usb-11223344', state: 'device', model: 'Xiaomi 15', androidRelease: '15' },
    ]);
    globalThis.fetch = vi.fn(async () => jsonResponse({ ...report, report })) as typeof fetch;

    renderCard({ open: true });
    runEffects();
    await flushMicrotasks();
    const { html } = renderCard({ open: true });

    // Zero raw hardware serials in DOM even if an unredacted serial slipped through
    expect(html).not.toContain('RAW_UNAUTH_SERIAL_77');

    // Duplicate models both render their unique opaque tags
    expect(html).toContain('Pixel 8');
    expect(html).toContain('usb-a1b2c3d4');
    expect(html).toContain('usb-e5f60718');

    // Missing model renders `未识别型号` + opaque tag
    expect(html).toContain('未识别型号');
    expect(html).toContain('usb-4b3a2c1d');

    // Explicit ADB state badges and three-state install labels
    expect(html).toContain('未授权 USB 调试');
    expect(html).toContain('ADB 离线');
    expect(html).toContain('已安装 Osmat');
    expect(html).toContain('未安装');
    expect(html).toContain('安装状态未知');

    // Sampled timestamp rendered in tabular numerals without stale indicator on healthy load
    expect(html).toContain('采样时间');
    expect(html).toContain('tabular');
    expect(html).not.toContain('已缓存');
    expect(html).not.toContain('role="alert"');
  });

  it('retains last valid report on HTTP 500 and timeout, shows inline alert + retry, and recovers on retry', async () => {
    const initialReport = makeReport(
      [{ serial: 'usb-a1b2c3d4', state: 'device', model: 'Pixel 8', androidRelease: '15', osmatInstalled: true }],
      { sampledAt: '2026-12-23T14:32:08.000Z' },
    );
    const recoveredReport = makeReport(
      [{ serial: 'usb-a1b2c3d4', state: 'device', model: 'Pixel 9 Pro', androidRelease: '16', osmatInstalled: true }],
      { sampledAt: '2026-12-23T14:35:00.000Z' },
    );

    let mode: 'ok' | 'http500' | 'timeout' | 'recovered' = 'ok';
    globalThis.fetch = vi.fn(async () => {
      if (mode === 'ok') return jsonResponse({ ...initialReport, report: initialReport });
      if (mode === 'http500') return new Response('Internal Server Error', { status: 500 });
      if (mode === 'timeout') {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      return jsonResponse({ ...recoveredReport, report: recoveredReport });
    }) as typeof fetch;

    renderCard({ open: true });
    runEffects();
    await flushMicrotasks();
    let view = renderCard({ open: true });
    expect(view.html).toContain('Pixel 8');
    expect(view.html).not.toContain('role="alert"');

    // 1. Simulated HTTP 500 retains previous valid report + shows inline alert & retry
    mode = 'http500';
    const refreshBtn = findButtonByText(view.tree, '刷新');
    expect(refreshBtn).not.toBeNull();
    refreshBtn?.props.onClick?.();
    await flushMicrotasks();
    view = renderCard({ open: true });
    expect(view.html).toContain('Pixel 8');
    expect(view.html).toContain('9f4c2a1e88b0');
    expect(view.html).toContain('已缓存');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('本机服务返回 500');
    expect(view.html).toContain('重试');

    // 2. Simulated timeout also retains previous valid report
    mode = 'timeout';
    const retryBtn1 = findButtonByText(view.tree, '重试');
    expect(retryBtn1).not.toBeNull();
    retryBtn1?.props.onClick?.();
    await flushMicrotasks();
    view = renderCard({ open: true });
    expect(view.html).toContain('Pixel 8');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('请求超时');

    // 3. Clicking retry recovers and clears alert + cached badge
    mode = 'recovered';
    const retryBtn2 = findButtonByText(view.tree, '重试');
    expect(retryBtn2).not.toBeNull();
    retryBtn2?.props.onClick?.();
    await flushMicrotasks();
    view = renderCard({ open: true });
    expect(view.html).toContain('Pixel 9 Pro');
    expect(view.html).not.toContain('role="alert"');
    expect(view.html).not.toContain('已缓存');
  });

  it('aborts active fetch on unmount and disclosure close, and ignores slow out-of-order responses', async () => {
    const capturedSignals: AbortSignal[] = [];
    const resolvers: Array<(res: Response) => void> = [];

    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) capturedSignals.push(init.signal);
      return new Promise<Response>((resolve) => {
        resolvers.push(resolve);
      });
    }) as typeof fetch;

    // 1. Mount starts request #1
    renderCard({ open: true });
    runEffects();
    expect(capturedSignals).toHaveLength(1);
    expect(capturedSignals[0]!.aborted).toBe(false);

    // Collapsing disclosure (open=false) aborts request #1 immediately
    renderCard({ open: false });
    runEffects();
    expect(capturedSignals[0]!.aborted).toBe(true);

    // 2. Re-opening disclosure starts request #2
    renderCard({ open: true });
    runEffects();
    expect(capturedSignals).toHaveLength(2);
    expect(capturedSignals[1]!.aborted).toBe(false);

    // Triggering manual refresh starts request #3 and aborts request #2
    const viewMid = renderCard({ open: true });
    const refreshBtn = findButtonByText(viewMid.tree, '读取中') ?? findButtonByText(viewMid.tree, '刷新');
    expect(refreshBtn).not.toBeNull();
    refreshBtn?.props.onClick?.();
    expect(capturedSignals).toHaveLength(3);
    expect(capturedSignals[1]!.aborted).toBe(true);
    expect(capturedSignals[2]!.aborted).toBe(false);

    // Resolve newer request #3 first, then resolve stale request #2 late
    const newerReport = makeReport([
      { serial: 'usb-11111111', state: 'device', model: 'Newer Phone', androidRelease: '16', osmatInstalled: true },
    ]);
    const staleReport = makeReport([
      { serial: 'usb-22222222', state: 'device', model: 'Stale Phone', androidRelease: '14', osmatInstalled: false },
    ]);
    resolvers[2]!(jsonResponse({ ...newerReport, report: newerReport }));
    await flushMicrotasks();
    resolvers[1]!(jsonResponse({ ...staleReport, report: staleReport }));
    await flushMicrotasks();

    const afterRace = renderCard({ open: true });
    expect(afterRace.html).toContain('Newer Phone');
    expect(afterRace.html).not.toContain('Stale Phone');

    // 3. Unmount while request #4 is in flight aborts its signal
    const refreshBtn2 = findButtonByText(afterRace.tree, '刷新');
    refreshBtn2?.props.onClick?.();
    expect(capturedSignals).toHaveLength(4);
    expect(capturedSignals[3]!.aborted).toBe(false);
    unmountCard();
    expect(capturedSignals[3]!.aborted).toBe(true);
  });
});
