/**
 * Unit & static render tests for `SettingsDiagnosticsCard` client metadata merge,
 * redacted summary formatting, filename formatting, and bilingual EN/ZH rendering.
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type EffectEntry = { deps?: readonly unknown[]; cleanup?: (() => void) | void };
type PendingEffect = { index: number; create: () => void | (() => void); deps?: readonly unknown[] };
type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: PendingEffect[];
  setStateCallsAfterUnmount: number;
  unmounted: boolean;
};

const harnessState = vi.hoisted(() => ({
  active: null as HookHarness | null,
}));

const apiMocks = vi.hoisted(() => ({
  fetchProductJson: vi.fn<
    (url: string, init?: RequestInit, timeoutMs?: number) => Promise<{
      ok: boolean;
      status: number;
      data: Record<string, unknown> | null;
    }>
  >(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessState.active;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        if (h.unmounted) h.setStateCallsAfterUnmount += 1;
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = harnessState.active;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => (harnessState.active ? { locale: 'en' as const } : actual.useI18n()),
  };
});

vi.mock('../src/state/productApiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
  return {
    ...actual,
    fetchProductJson: apiMocks.fetchProductJson,
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import {
  OSMAT_DIAGNOSTICS_SCHEMA,
  SettingsDiagnosticsCard,
  buildClientDiagnosticsMetadata,
  formatDiagnosticsFilename,
  formatDiagnosticsSummary,
  mergeClientDiagnosticsBundle,
} from '../src/components/SettingsDiagnosticsCard';

function createHookHarness(): HookHarness {
  return {
    cursor: 0,
    states: [],
    refs: [],
    effects: [],
    pendingEffects: [],
    setStateCallsAfterUnmount: 0,
    unmounted: false,
  };
}

function renderWithHarness<T>(h: HookHarness, renderFn: () => T): T {
  harnessState.active = h;
  h.cursor = 0;
  try {
    return renderFn();
  } finally {
    harnessState.active = null;
  }
}

function flushEffects(h: HookHarness): void {
  const items = h.pendingEffects.splice(0, h.pendingEffects.length);
  for (const item of items) {
    const prev = h.effects[item.index];
    if (!prev) {
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  h.unmounted = true;
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

function findButtons(node: ReactNode, out: Array<ReactElement<{ onClick?: () => void; disabled?: boolean }>> = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findButtons(child, out);
    return out;
  }
  const el = node as ReactElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>;
  if (el.type === 'button') out.push(el);
  if (el.props?.children) findButtons(el.props.children, out);
  return out;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeStoreStub(): OsmatProductStore {
  return {
    pushToast: vi.fn(),
  } as unknown as OsmatProductStore;
}

describe('SettingsDiagnosticsCard helpers & bilingual UI', () => {
  it('formats diagnostics filename with timestamp prefix', () => {
    const fixed = new Date(2026, 11, 26, 9, 5, 3);
    expect(formatDiagnosticsFilename(fixed)).toBe('osmat-diagnostics-20261226-090503.json');
  });

  it('merges client metadata onto server bundle while preserving schema', () => {
    const client = buildClientDiagnosticsMetadata(DEFAULT_UI_PREFS, 'en');
    const merged = mergeClientDiagnosticsBundle(
      {
        $schema: OSMAT_DIAGNOSTICS_SCHEMA,
        schemaVersion: 1,
        generatedAt: '2026-12-26T12:00:00.000Z',
        redacted: true,
      },
      client,
    );

    expect(merged.$schema).toBe(OSMAT_DIAGNOSTICS_SCHEMA);
    expect(merged.redacted).toBe(true);
    expect(merged.client.locale).toBe('en');
    expect(merged.client.surfaceStyle).toBe(DEFAULT_UI_PREFS.surfaceStyle);
    expect(typeof merged.client.appVersion).toBe('string');
  });

  it('formats a compact redacted summary and handles unavailable subsystems honestly', () => {
    const summary = formatDiagnosticsSummary({
      $schema: OSMAT_DIAGNOSTICS_SCHEMA,
      generatedAt: '2026-12-26T12:00:00.000Z',
      runtime: {
        serverVersion: '2.11.7',
        protocolVersion: '2.11.7',
        nodeVersion: 'v22.23.5',
        uptimeSec: 420,
        os: { platform: 'linux', arch: 'x64', release: '6.8.0' },
      },
      providers: { profileCount: 2 },
      mcp: { status: 'ok', serverCount: 3, connectedCount: 2, errorCount: 1 },
      runner: { status: 'unavailable', state: 'stopped', running: false },
      hostDriver: { status: 'unavailable', driverAvailable: false, platform: 'linux' },
      recentErrors: { count: 4 },
      client: { appVersion: '2.11.7' },
    });

    expect(summary).toContain('Osmat Diagnostics Summary (Redacted)');
    expect(summary).toContain('Schema: osmat.diagnostics.v1');
    expect(summary).toContain('Versions: app=2.11.7 server=2.11.7 protocol=2.11.7 node=v22.23.5');
    expect(summary).toContain('OS: linux x64 (6.8.0)');
    expect(summary).toContain('Hub Uptime: 420s');
    expect(summary).toContain('Providers: 2 profile(s)');
    expect(summary).toContain('Local MCP: 2/3 connected, 1 error');
    expect(summary).toContain('Desktop Runner: stopped');
    expect(summary).toContain('Host Driver: unavailable (linux)');
    expect(summary).toContain('Recent Errors: 4');

    const emptySummary = formatDiagnosticsSummary({});
    expect(emptySummary).toContain('Hub Uptime: unavailable');
    expect(emptySummary).toContain('Local MCP: unavailable');
    expect(emptySummary).toContain('Desktop Runner: unavailable');
    expect(emptySummary).toContain('Host Driver: unavailable (unavailable)');
  });

  it('renders clean bilingual EN and ZH UI with zero Chinese leakage in EN, zero emojis, and no secret toggle', () => {
    const store = makeStoreStub();

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en' },
        createElement(SettingsDiagnosticsCard, { store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' } }),
      ),
    );
    expect(enHtml).toContain('Diagnostics');
    expect(enHtml).toContain('Export JSON');
    expect(enHtml).toContain('Copy Summary');
    expect(enHtml).toContain('popover="hint"');
    expect(enHtml).toContain('ht-detail-help-popover');
    expect(enHtml).not.toContain('helptip-popover');
    expect(enHtml).not.toContain('Include credentials');
    expect(enHtml).not.toContain('type="checkbox"');
    expect(/[\u4e00-\u9fff]/.test(enHtml)).toBe(false);
    expect(/\p{Extended_Pictographic}/u.test(enHtml)).toBe(false);

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh' },
        createElement(SettingsDiagnosticsCard, { store, prefs: { ...DEFAULT_UI_PREFS, locale: 'zh' } }),
      ),
    );
    expect(zhHtml).toContain('故障诊断');
    expect(zhHtml).toContain('导出 JSON');
    expect(zhHtml).toContain('复制摘要');
    expect(zhHtml).toContain('popover="hint"');
    expect(zhHtml).toContain('ht-detail-help-popover');
    expect(zhHtml).not.toContain('helptip-popover');
    expect(zhHtml).not.toContain('type="checkbox"');
    expect(/\p{Extended_Pictographic}/u.test(zhHtml)).toBe(false);
  });
});

describe('SettingsDiagnosticsCard unmount abort & mounted guards', () => {
  const originalDocument = globalThis.document;
  const originalNavigator = globalThis.navigator;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    apiMocks.fetchProductJson.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true });
    Object.defineProperty(globalThis, 'navigator', { value: originalNavigator, configurable: true });
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it('aborts in-flight export fetch on unmount and suppresses downloads, toasts, and post-unmount state updates', async () => {
    const store = makeStoreStub();
    const clickSpy = vi.fn();
    const createObjectURLSpy = vi.fn(() => 'blob:mock-diagnostics');
    const revokeObjectURLSpy = vi.fn();
    URL.createObjectURL = createObjectURLSpy;
    URL.revokeObjectURL = revokeObjectURLSpy;
    Object.defineProperty(globalThis, 'document', {
      value: {
        documentElement: { getAttribute: () => 'dark' },
        body: { appendChild: vi.fn() },
        createElement: vi.fn(() => ({
          href: '',
          download: '',
          click: clickSpy,
          remove: vi.fn(),
        })),
      },
      configurable: true,
    });

    const pending = deferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    let capturedSignal: AbortSignal | undefined;
    apiMocks.fetchProductJson.mockImplementation((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return pending.promise;
    });

    const h = createHookHarness();
    const tree = renderWithHarness(h, () =>
      SettingsDiagnosticsCard({ store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' } }),
    );
    flushEffects(h);

    const buttons = findButtons(tree);
    expect(buttons).toHaveLength(2);
    const exportBtn = buttons[1]!;
    exportBtn.props.onClick?.();

    expect(apiMocks.fetchProductJson).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    unmountHarness(h);
    expect(capturedSignal?.aborted).toBe(true);

    pending.resolve({
      ok: true,
      status: 200,
      data: { $schema: OSMAT_DIAGNOSTICS_SCHEMA, redacted: true },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(clickSpy).not.toHaveBeenCalled();
    expect(createObjectURLSpy).not.toHaveBeenCalled();
    expect(store.pushToast).not.toHaveBeenCalled();
    expect(h.setStateCallsAfterUnmount).toBe(0);
  });

  it('aborts in-flight copy summary fetch on unmount and suppresses clipboard writes and toasts', async () => {
    const store = makeStoreStub();
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: writeTextSpy }, onLine: true, userAgent: 'OsmatTest' },
      configurable: true,
    });

    const pending = deferred<{ ok: boolean; status: number; data: Record<string, unknown> | null }>();
    let capturedSignal: AbortSignal | undefined;
    apiMocks.fetchProductJson.mockImplementation((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return pending.promise;
    });

    const h = createHookHarness();
    const tree = renderWithHarness(h, () =>
      SettingsDiagnosticsCard({ store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' } }),
    );
    flushEffects(h);

    const copyBtn = findButtons(tree)[0]!;
    copyBtn.props.onClick?.();

    expect(apiMocks.fetchProductJson).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    unmountHarness(h);
    expect(capturedSignal?.aborted).toBe(true);

    pending.resolve({
      ok: true,
      status: 200,
      data: { $schema: OSMAT_DIAGNOSTICS_SCHEMA, redacted: true },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(writeTextSpy).not.toHaveBeenCalled();
    expect(store.pushToast).not.toHaveBeenCalled();
    expect(h.setStateCallsAfterUnmount).toBe(0);
  });

  it('clears busy state and controller after an error so a subsequent export succeeds', async () => {
    const store = makeStoreStub();
    const clickSpy = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:mock-diagnostics-retry');
    URL.revokeObjectURL = vi.fn();
    Object.defineProperty(globalThis, 'document', {
      value: {
        documentElement: { getAttribute: () => 'light' },
        body: { appendChild: vi.fn() },
        createElement: vi.fn(() => ({
          href: '',
          download: '',
          click: clickSpy,
          remove: vi.fn(),
        })),
      },
      configurable: true,
    });

    apiMocks.fetchProductJson
      .mockResolvedValueOnce({ ok: false, status: 500, data: null })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { $schema: OSMAT_DIAGNOSTICS_SCHEMA, redacted: true },
      });

    const h = createHookHarness();
    let tree = renderWithHarness(h, () =>
      SettingsDiagnosticsCard({ store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' } }),
    );
    flushEffects(h);

    findButtons(tree)[1]!.props.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(store.pushToast).toHaveBeenCalledWith('Unable to collect diagnostics from server.');

    // Re-render to pick up cleared busyAction and retry export.
    tree = renderWithHarness(h, () =>
      SettingsDiagnosticsCard({ store, prefs: { ...DEFAULT_UI_PREFS, locale: 'en' } }),
    );
    findButtons(tree)[1]!.props.onClick?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(apiMocks.fetchProductJson).toHaveBeenCalledTimes(2);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(store.pushToast).toHaveBeenCalledWith('Exported redacted diagnostics JSON');
  });
});
