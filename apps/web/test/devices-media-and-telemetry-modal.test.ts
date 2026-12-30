/**
 * Behavioral regression tests for:
 * - DevicesAndNodesPage handleMedia surfacing { ok: false, error } transport/HTTP failures
 *   in role="alert" while preserving prior mediaReceipt and distinguishing genuine no-active-session responses
 * - OsmatContextSidebar host slide-out drawer "Open in Settings" button accessible name (aria-label + title) across locales
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginTapTrace, compileTapTrace, confirmedTap, importNavigationSkill, readTapSurface, resolveReplayTap } from '../src/lib/mobileTapTrace';

describe('authorized navigation traces', () => {
  const packageName = 'org.example.reader';
  const item = { id: 3, text: '课程', packageName, bounds: [40, 40, 100, 100], clickable: true, editable: false };
  const screen = {
    packageName, width: 720, height: 1280, displayId: 0, mode: 'main_screen',
    elements: [item, { ...item, id: 4, text: 'Private contact' }, { ...item, id: 5, text: '发送' }, { ...item, id: 6, editable: true }],
  };
  const payload = { ok: true, code: 'OK', armed: true, screen, screenshotBase64: 'not-recorded' };
  const receipt = { ok: true, action: 'tap #3', x: 70, y: 70 };
  it('only compiles successful, scrubbed native taps and finds a unique scaled target', () => {
    const surface = readTapSurface(payload)!;
    expect(surface.nodes).toHaveLength(1);
    const trace = beginTapTrace(surface, 'course_watch');
    const node = surface.nodes[0]!;
    for (const steps of [[], [{ ...receipt, x: 71 }], [{ ...receipt, ok: false }], [receipt, receipt]]) {
      expect(confirmedTap(surface, node, { ...payload, steps })).toBeNull();
    }
    trace.events.push(confirmedTap(surface, node, { ...payload, steps: [receipt] })!);
    const skill = compileTapTrace(trace);
    expect(JSON.stringify(skill)).not.toMatch(/not-recorded|Private contact|发送/);
    expect(Object.keys(skill).sort()).toEqual(['anchors', 'format', 'landscape', 'targetPackage']);
    const scaled = { ...surface, width: 1440, height: 2560, nodes: [{ ...node, id: 8, x: 140, y: 140 }] };
    expect(importNavigationSkill(JSON.stringify(skill), scaled)).toEqual(skill);
    expect(resolveReplayTap(skill, 0, scaled)?.id).toBe(8);
    expect(resolveReplayTap(skill, 0, { ...surface, packageName: 'org.example.other' })).toBeNull();
    expect(resolveReplayTap(skill, 0, { ...surface, nodes: [node, node] })).toBeNull();
    expect(resolveReplayTap(skill, 0, { ...surface, nodes: [{ ...node, x: 300 }] })).toBeNull();
    expect(resolveReplayTap(skill, 0, { ...surface, width: 1280, height: 720 })).toBeNull();
    expect(confirmedTap(surface, node, { ...payload, screen: { ...screen, width: 1280, height: 720 }, steps: [receipt] })).toBeNull();
    expect(importNavigationSkill('not JSON', surface)).toBeNull();
    expect(importNavigationSkill(' '.repeat(4097) + JSON.stringify(skill), surface)).toBeNull();
    for (const patch of [
      { targetPackage: 'org.example.other' }, { format: 'other' }, { landscape: true }, { steps: ['tap #1'] },
      { anchors: [] }, { anchors: Array(25).fill(skill.anchors[0]) }, { anchors: [null] },
      { anchors: [{ ...skill.anchors[0], xNorm: 0.9 }] }, { anchors: [...skill.anchors, { ...skill.anchors[0], yNorm: -1 }] },
      { anchors: [...skill.anchors, { ...skill.anchors[0], label: '发送' }] }, { anchors: [{ ...skill.anchors[0], value: 'private' }] },
    ]) expect(importNavigationSkill(JSON.stringify({ ...skill, ...patch }), surface)).toBeNull();
    expect(() => compileTapTrace({ ...trace, events: [{ ...trace.events[0]!, uiLabel: '发送' }] })).toThrow();
  });

  it('rejects disarmed, redacted and unverified screens', () => {
    expect(readTapSurface({ ...payload, armed: false })).toBeNull();
    expect(readTapSurface({ ...payload, cashierBlocked: true })).toBeNull();
    expect(readTapSurface({ ...payload, code: 'UNVERIFIED_MAIN_DISPLAY_SURFACE' })).toBeNull();
    expect(readTapSurface({ ...payload, screen: { ...screen, displayId: 7 } })).toBeNull();
  });
});

interface HarnessState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ idx: number; fn: () => void | (() => void); deps?: unknown[] }>;
  stateCursor: number;
  refCursor: number;
  memoCursor: number;
  effectCursor: number;
  idCounter: number;
  active: boolean;
}

const h = vi.hoisted((): HarnessState => ({
  states: [],
  refs: [],
  memos: [],
  effects: [],
  pendingEffects: [],
  stateCursor: 0,
  refCursor: 0,
  memoCursor: 0,
  effectCursor: 0,
  idCounter: 0,
  active: false,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!h.active) return actual.useState(initial);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setter] as const;
    },
    useRef<T>(initial: T) {
      if (!h.active) return actual.useRef(initial);
      const idx = h.refCursor++;
      if (!(idx in h.refs)) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      if (!h.active) return actual.useMemo(factory, deps);
      const idx = h.memoCursor++;
      const prev = h.memos[idx];
      if (prev && !depsChanged(prev.deps, deps)) return prev.value as T;
      const value = factory();
      h.memos[idx] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      if (!h.active) return actual.useCallback(fn, []);
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!h.active) return actual.useEffect(fn, deps);
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ idx, fn, deps });
      }
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      if (!h.active) return actual.useLayoutEffect(fn, deps);
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.pendingEffects.push({ idx, fn, deps });
      }
    },
    useId() {
      if (!h.active) return actual.useId();
      return `:media-modal-test-${++h.idCounter}:`;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!h.active) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

import { DevicesAndNodesPage } from '../src/components/DevicesAndNodesPage';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { I18nContext, I18nProvider, getMessages } from '../src/i18n/messages';
import type { OsmatProductStore } from '../src/types/product';

function resetHarness(locale: 'zh' | 'en' = 'zh'): void {
  h.states = [];
  h.refs = [];
  h.memos = [];
  h.effects = [];
  h.pendingEffects = [];
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.effectCursor = 0;
  h.idCounter = 0;
  h.active = false;
  (I18nContext as unknown as { _currentValue: unknown })._currentValue = {
    locale,
    t: getMessages(locale),
    m: getMessages(locale),
    setLocale: () => {},
  };
}

function renderWithHarness(renderFn: () => ReactElement): { tree: ReactElement; html: string } {
  h.stateCursor = 0;
  h.refCursor = 0;
  h.memoCursor = 0;
  h.effectCursor = 0;
  h.active = true;
  let tree: ReactElement;
  try {
    tree = renderFn();
  } finally {
    h.active = false;
  }
  const html = renderToStaticMarkup(tree);
  return { tree, html };
}

function flushEffects(): void {
  const pending = h.pendingEffects.splice(0);
  for (const item of pending) {
    h.effects[item.idx]?.cleanup?.();
    const cleanup = item.fn();
    h.effects[item.idx] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
  }
}

function unmountHarness(): void {
  for (const eff of h.effects) eff?.cleanup?.();
  h.effects = [];
  h.pendingEffects = [];
  (I18nContext as unknown as { _currentValue: unknown })._currentValue = null;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function findButton(
  node: ReactNode,
  predicate: (el: ReactElement<{ onClick?: () => void; disabled?: boolean; children?: ReactNode; 'aria-label'?: string; title?: string }>) => boolean,
): ReactElement<{ onClick?: () => void; disabled?: boolean; children?: ReactNode; 'aria-label'?: string; title?: string }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findButton(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean; 'aria-label'?: string; title?: string }>(node)) {
    if (node.type === 'button' && predicate(node)) return node;
    return findButton(node.props.children, predicate);
  }
  return null;
}

function makeDeviceStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'windows', adbDevicesCount: 1 },
    pushToast: vi.fn(),
    invokeShizukuAction: vi.fn(async () => ({ ok: true })),
    invokeMediaAction: vi.fn(async () => ({ ok: true })),
    settings: {
      agentHubBaseUrl: '',
      hasAgentHubAuth: false,
    },
    ...overrides,
  } as unknown as OsmatProductStore;
}

describe('DevicesAndNodesPage media transport error surfacing', () => {
  beforeEach(() => {
    resetHarness('zh');
  });

  afterEach(() => {
    unmountHarness();
  });

  it('surfaces { ok: false, error: "request_failed" } in role="alert", preserves prior mediaReceipt, and clears error on next retry', async () => {
    const pushToast = vi.fn();
    const invokeMediaAction = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, trackTitle: 'Moonlight Sonata' })
      .mockResolvedValueOnce({ ok: false, error: 'request_failed' })
      .mockResolvedValueOnce({ ok: true, trackTitle: 'Clair de Lune' });

    const store = makeDeviceStore({ pushToast, invokeMediaAction });

    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    // 1. Successful media command establishes a track receipt
    const playBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('播放 / 暂停'));
    expect(playBtn).not.toBeNull();
    playBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('Moonlight Sonata');
    expect(view.html).not.toContain('role="alert"');

    // 2. Subsequent transport/HTTP failure surfaces role="alert" and preserves previous receipt
    const nextBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('下一曲'));
    expect(nextBtn).not.toBeNull();
    nextBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('媒体控制失败：下一曲');
    expect(view.html).toContain('Moonlight Sonata');
    expect(view.html).not.toContain('未检出活动播放会话');
    expect(pushToast).toHaveBeenLastCalledWith('媒体控制失败：下一曲');
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes('下一曲'))?.props.disabled).toBe(false);

    // 3. Next retry clears mediaError and updates mediaReceipt
    const prevBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('上一曲'));
    prevBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).not.toContain('role="alert"');
    expect(view.html).toContain('Clair de Lune');
  });

  it('surfaces localized error for android_loopback_unreachable in English without overwriting prior receipt', async () => {
    resetHarness('en');
    const pushToast = vi.fn();
    const invokeMediaAction = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, trackTitle: 'Track One' })
      .mockResolvedValueOnce({
        ok: false,
        error: 'android_loopback_unreachable',
        message: '请在已安装的 Osmat 手机客户端中执行该操作。',
      });

    const store = makeDeviceStore({ pushToast, invokeMediaAction });

    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    findButton(view.tree, (b) => extractText(b.props.children).includes('Play / Pause'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('Track One');

    findButton(view.tree, (b) => extractText(b.props.children).includes('Next'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('Run this action in the installed Osmat Android app.');
    expect(view.html).toContain('Track One');
    expect(view.html).not.toContain('No active media playback session detected');
    expect(pushToast).toHaveBeenLastCalledWith('Run this action in the installed Osmat Android app.');
  });

  it('keeps genuine no-active-session responses ({ ok: false } and NO_ACTIVE_MEDIA_SESSION) as neutral receipt without role="alert"', async () => {
    const pushToast = vi.fn();
    const invokeMediaAction = vi
      .fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: false, error: 'NO_ACTIVE_MEDIA_SESSION' });

    const store = makeDeviceStore({ pushToast, invokeMediaAction });

    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    findButton(view.tree, (b) => extractText(b.props.children).includes('播放 / 暂停'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('未检出活动播放会话');
    expect(view.html).not.toContain('role="alert"');
    expect(pushToast).toHaveBeenLastCalledWith('未检出活动播放会话');

    findButton(view.tree, (b) => extractText(b.props.children).includes('下一曲'))!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('未检出活动播放会话');
    expect(view.html).not.toContain('role="alert"');
  });
});

describe('OsmatContextSidebar host slide-out drawer settings button accessible name', () => {
  beforeEach(() => {
    resetHarness('zh');
  });

  afterEach(() => {
    unmountHarness();
  });

  it('renders host status inside the slide-out drawer with aria-label/title on settings button across locales', () => {
    const setRightSidebarOpen = vi.fn();
    const store = {
      ...makeDeviceStore(),
      rightSidebarOpen: true,
      rightSidebarTab: 'host' as const,
      setRightSidebarOpen,
      checkpoints: [],
      sessions: [],
      activeSession: null,
      streamingRun: null,
    } as unknown as OsmatProductStore;
    const onOpenSettingsHost = vi.fn();

    const zhHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatContextSidebar, {
          store,
          isMobile: true,
          onOpenSettingsHost,
        }),
      ),
    );
    expect(zhHtml).toContain('osmat-context-sidebar is-chat-drawer');
    expect(zhHtml).not.toContain('host-telemetry-dialog');
    expect(zhHtml).toContain('aria-label="在设置中管理"');
    expect(zhHtml).toContain('title="在设置中管理"');

    const enHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(OsmatContextSidebar, {
          store,
          isMobile: true,
          onOpenSettingsHost,
        }),
      ),
    );
    expect(enHtml).toContain('aria-label="Open in Settings"');
    expect(enHtml).toContain('title="Open in Settings"');

    // Interactive click closes drawer and navigates to settings
    const view = renderWithHarness(() =>
      OsmatContextSidebar({
        store,
        isMobile: true,
        onOpenSettingsHost,
      }),
    );
    const settingsBtn = findButton(view.tree, (b) => b.props['aria-label'] === '在设置中管理');
    expect(settingsBtn).not.toBeNull();
    expect(settingsBtn?.props.title).toBe('在设置中管理');
    settingsBtn!.props.onClick?.();
    expect(setRightSidebarOpen).toHaveBeenCalledWith(false);
    expect(onOpenSettingsHost).toHaveBeenCalledTimes(1);
  });
});

describe('DevicesAndNodesPage observe fence, error fallback, and independent busy states', () => {
  beforeEach(() => {
    resetHarness('zh');
  });

  afterEach(() => {
    unmountHarness();
  });

  it('never carries over prior screenshot onto fenced responses and preserves stale carryover on non-fenced responses', async () => {
    const zh = getMessages('zh');
    const invokeShizukuAction = vi
      .fn()
      // 1. Initial normal observe with screenshot
      .mockResolvedValueOnce({
        ok: true,
        screen: { packageName: 'com.example.reader', displayId: 0, width: 1080, height: 2400 },
        elements: [{ id: 1, text: 'Continue', clickable: true }],
        screenshotBase64: 'PREV_SHOT_DATA',
        screenshotMime: 'image/jpeg',
      })
      // 2. Non-fenced observe omitting screenshotBase64 -> carries over stale screenshot
      .mockResolvedValueOnce({
        ok: true,
        screen: { packageName: 'com.example.reader', displayId: 0 },
        elements: [{ id: 2, text: 'Next Page', clickable: true }],
      })
      // 3. Fenced observe via fenceBlocked: true without screenshot -> must drop prior screenshot
      .mockResolvedValueOnce({
        ok: false,
        fenceBlocked: true,
        screen: { packageName: 'com.eg.android.AlipayGphone', displayId: 0 },
        elements: [],
      })
      // 4. Normal observe again to re-establish screenshot
      .mockResolvedValueOnce({
        ok: true,
        screen: { packageName: 'com.example.reader', displayId: 0 },
        elements: [],
        screenshotBase64: 'SECOND_SHOT_DATA',
        screenshotMime: 'image/png',
      })
      // 5. Fenced observe via code === CASHIER_HARD_FENCE_BLOCKED (even with screenshotBase64 defense-in-depth)
      .mockResolvedValueOnce({
        ok: false,
        code: 'CASHIER_HARD_FENCE_BLOCKED',
        screen: { packageName: 'com.tencent.mm', displayId: 0 },
        elements: [],
        screenshotBase64: 'SHOULD_NOT_RENDER',
      });

    const store = makeDeviceStore({ invokeShizukuAction });
    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    const clickRefresh = async () => {
      const btn = findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen));
      expect(btn).not.toBeNull();
      btn!.props.onClick?.();
      await flushMicrotasks();
      view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    };

    // 1. Initial normal screenshot renders
    await clickRefresh();
    expect(view.html).toContain('data:image/jpeg;base64,PREV_SHOT_DATA');
    expect(view.html).not.toContain(zh.devFenceBlockedAlert);

    // 2. Non-fenced response omitting screenshot carries over stale screenshot
    await clickRefresh();
    expect(view.html).toContain('data:image/jpeg;base64,PREV_SHOT_DATA');
    expect(view.html).toContain('role="status"');
    expect(view.html).not.toContain(zh.devFenceBlockedAlert);

    // 3. Fenced response (fenceBlocked: true) renders fence alert and drops prior screenshot
    await clickRefresh();
    expect(view.html).toContain(zh.devFenceBlockedAlert);
    expect(view.html).not.toContain('<img');
    expect(view.html).not.toContain('PREV_SHOT_DATA');

    // 4. Re-establish normal screenshot
    await clickRefresh();
    expect(view.html).toContain('data:image/png;base64,SECOND_SHOT_DATA');

    // 5. Fenced response (code: CASHIER_HARD_FENCE_BLOCKED) omits screenshot even if payload includes one
    await clickRefresh();
    expect(view.html).toContain(zh.devFenceBlockedAlert);
    expect(view.html).not.toContain('<img');
    expect(view.html).not.toContain('SECOND_SHOT_DATA');
    expect(view.html).not.toContain('SHOULD_NOT_RENDER');
  });

  it('keeps devObserveHint visible without an empty wrapper when initial observe returns a bare error', async () => {
    const zh = getMessages('zh');
    const pushToast = vi.fn();
    const invokeShizukuAction = vi.fn().mockResolvedValueOnce({ ok: false, error: 'adb_timeout' });

    const store = makeDeviceStore({ pushToast, invokeShizukuAction });
    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    expect(view.html).toContain(zh.devObserveHint);

    const refreshBtn = findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen));
    expect(refreshBtn).not.toBeNull();
    refreshBtn!.props.onClick?.();
    await flushMicrotasks();

    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain('adb_timeout');
    expect(view.html).toContain(zh.devObserveHint);
    expect(view.html).not.toContain('<div style="display:flex;flex-direction:column;gap:12px"></div>');
    expect(pushToast).toHaveBeenLastCalledWith('adb_timeout');
  });

  it('tracks screen and media busy states independently during concurrent handleObserve and handleMedia calls', async () => {
    const zh = getMessages('zh');
    let resolveObserve!: (v: Record<string, unknown>) => void;
    let resolveMedia!: (v: Record<string, unknown>) => void;

    const invokeShizukuAction = vi.fn(
      () => new Promise<Record<string, unknown>>((resolve) => { resolveObserve = resolve; }),
    );
    const invokeMediaAction = vi.fn(
      () => new Promise<Record<string, unknown>>((resolve) => { resolveMedia = resolve; }),
    );

    const store = makeDeviceStore({ invokeShizukuAction, invokeMediaAction });
    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    // Start slow screen observe
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen))!.props.onClick?.();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));

    // Screen buttons are disabled and in reading state; media buttons remain enabled
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devReading))?.props.disabled).toBe(true);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devKeyBack))?.props.disabled).toBe(true);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devKeyHome))?.props.disabled).toBe(true);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaPlayPause))?.props.disabled).toBe(false);

    // Start concurrent media action while screen observe is still in flight
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaPlayPause))!.props.onClick?.();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));

    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaPlayPause))?.props.disabled).toBe(true);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaNext))?.props.disabled).toBe(true);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devReading))?.props.disabled).toBe(true);

    // Faster media action resolves first -> media buttons re-enable, screen buttons stay disabled in reading state
    resolveMedia({ ok: true, trackTitle: 'Nocturne' });
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));

    expect(view.html).toContain('Nocturne');
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaPlayPause))?.props.disabled).toBe(false);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaNext))?.props.disabled).toBe(false);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devReading))?.props.disabled).toBe(true);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devKeyBack))?.props.disabled).toBe(true);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devKeyHome))?.props.disabled).toBe(true);

    // Slow screen observe finally resolves -> screen buttons re-enable
    resolveObserve({
      ok: true,
      screen: { packageName: 'com.example.app', displayId: 0 },
      elements: [{ id: 1, text: 'Open', clickable: true }],
    });
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));

    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen))?.props.disabled).toBe(false);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devKeyBack))?.props.disabled).toBe(false);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devKeyHome))?.props.disabled).toBe(false);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devTapBtn))?.props.disabled).toBe(false);
  });

  it('invalidates pre-hide observe/media promises and resets busy, error, and receipt state while keeping post-reshow requests active', async () => {
    const zh = getMessages('zh');
    let resolveLateObserve!: (v: Record<string, unknown>) => void;
    let resolveFreshObserve!: (v: Record<string, unknown>) => void;
    let resolveLateMedia!: (v: Record<string, unknown>) => void;

    const pushToast = vi.fn();
    const invokeShizukuAction = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'pre_hide_screen_err' })
      .mockImplementationOnce(() => new Promise<Record<string, unknown>>((resolve) => { resolveLateObserve = resolve; }))
      .mockImplementationOnce(() => new Promise<Record<string, unknown>>((resolve) => { resolveFreshObserve = resolve; }));
    const invokeMediaAction = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, trackTitle: 'PreHide Track' })
      .mockResolvedValueOnce({ ok: false, error: 'request_failed' })
      .mockImplementationOnce(() => new Promise<Record<string, unknown>>((resolve) => { resolveLateMedia = resolve; }));

    let store = makeDeviceStore({ pushToast, invokeShizukuAction, invokeMediaAction });
    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    // Establish pre-hide screenError, mediaReceipt, and mediaError
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen))!.props.onClick?.();
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaPlayPause))!.props.onClick?.();
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaNext))!.props.onClick?.();
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('pre_hide_screen_err');
    expect(view.html).toContain('PreHide Track');
    expect(view.html).toContain('媒体控制失败：下一曲');

    // Start in-flight observe and media requests before hiding
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen))!.props.onClick?.();
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaPlayPause))!.props.onClick?.();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devReading))?.props.disabled).toBe(true);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaPlayPause))?.props.disabled).toBe(true);

    // Hide section (true -> false) then re-show (false -> true)
    store = makeDeviceStore({ pushToast, invokeShizukuAction, invokeMediaAction, hostCapabilities: { platform: 'windows', adbDevicesCount: 0 } });
    renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    store = makeDeviceStore({ pushToast, invokeShizukuAction, invokeMediaAction, hostCapabilities: { platform: 'windows', adbDevicesCount: 1 } });
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();
    expect(view.html).not.toContain('role="alert"');
    expect(view.html).not.toContain('PreHide Track');
    expect(view.html).toContain(zh.devObserveHint);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen))?.props.disabled).toBe(false);
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devMediaPlayPause))?.props.disabled).toBe(false);

    // Start newer post-reshow observe, then settle late pre-hide promises
    pushToast.mockClear();
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen))!.props.onClick?.();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devReading))?.props.disabled).toBe(true);

    resolveLateObserve({
      ok: true,
      screen: { packageName: 'org.example.prehide', displayId: 0 },
      elements: [{ id: 1, text: 'Stale', clickable: true }],
      screenshotBase64: 'PREHIDE_SHOT',
    });
    resolveLateMedia({ ok: true, trackTitle: 'Late PreHide Track' });
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).not.toContain('org.example.prehide');
    expect(view.html).not.toContain('PREHIDE_SHOT');
    expect(view.html).not.toContain('Late PreHide Track');
    expect(pushToast).not.toHaveBeenCalled();
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devReading))?.props.disabled).toBe(true);

    // Newer post-reshow observe resolves cleanly
    resolveFreshObserve({
      ok: true,
      screen: { packageName: 'org.example.fresh', displayId: 0 },
      elements: [{ id: 2, text: 'Fresh', clickable: true }],
      screenshotBase64: 'FRESH_SHOT',
    });
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('org.example.fresh');
    expect(view.html).toContain('FRESH_SHOT');
    expect(findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen))?.props.disabled).toBe(false);
  });

  it('renders the fresh post-tap screen on trace and replay drift while stopping trace/replay without tapped toast', async () => {
    const zh = getMessages('zh');
    const driftMsg = '界面或回执不匹配，已停止，请重新读屏。';
    const baseScreen = {
      packageName: 'org.example.reader', width: 720, height: 1280, displayId: 0, mode: 'main_screen',
      elements: [{ id: 3, text: '课程', packageName: 'org.example.reader', bounds: [40, 40, 100, 100], clickable: true, editable: false }],
    };
    const driftedScreen = {
      packageName: 'org.example.aftertap', width: 720, height: 1280, displayId: 0, mode: 'main_screen',
      elements: [{ id: 9, text: '播放', packageName: 'org.example.aftertap', bounds: [40, 40, 100, 100], clickable: true, editable: false }],
    };
    const validReceipt = { ok: true, action: 'tap #3', x: 70, y: 70 };

    const pushToast = vi.fn();
    const invokeShizukuAction = vi
      .fn()
      // 1. Observe initial screen for trace
      .mockResolvedValueOnce({ ok: true, code: 'OK', armed: true, screen: baseScreen, screenshotBase64: 'PRE_TAP_SHOT' })
      // 2. Trace tap returns new post-tap screen with mismatched package (drift)
      .mockResolvedValueOnce({ ok: true, code: 'OK', armed: true, screen: driftedScreen, screenshotBase64: 'TRACE_DRIFT_SHOT', steps: [validReceipt] })
      // 3. Re-observe initial screen to build a valid replay skill
      .mockResolvedValueOnce({ ok: true, code: 'OK', armed: true, screen: baseScreen, screenshotBase64: 'PRE_REPLAY_SHOT' })
      // 4. Valid confirmed tap to record 1 step
      .mockResolvedValueOnce({ ok: true, code: 'OK', armed: true, screen: baseScreen, screenshotBase64: 'PRE_REPLAY_SHOT', steps: [validReceipt] })
      // 5. Replay tap returns new post-tap screen with mismatched receipt (drift)
      .mockResolvedValueOnce({ ok: true, code: 'OK', armed: true, screen: driftedScreen, screenshotBase64: 'REPLAY_DRIFT_SHOT', steps: [{ ...validReceipt, x: 71 }] });

    const store = makeDeviceStore({ pushToast, invokeShizukuAction });
    let view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    flushEffects();

    // Part A: Trace drift
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen))!.props.onClick?.();
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    findButton(view.tree, (b) => extractText(b.props.children).includes('录制导航点击'))!.props.onClick?.();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    expect(view.html).toContain('生成技能');

    pushToast.mockClear();
    findButton(view.tree, (b) => extractText(b.props.children) === zh.devTapBtn)!.props.onClick?.();
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));

    expect(view.html).toContain('org.example.aftertap');
    expect(view.html).toContain('TRACE_DRIFT_SHOT');
    expect(view.html).not.toContain('PRE_TAP_SHOT');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain(driftMsg);
    expect(view.html).not.toContain('生成技能');
    expect(pushToast).toHaveBeenCalledWith(driftMsg);
    expect(pushToast).not.toHaveBeenCalledWith(zh.devTappedNode(3));

    // Part B: Replay drift
    findButton(view.tree, (b) => extractText(b.props.children).includes(zh.devRefreshPhoneScreen))!.props.onClick?.();
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    findButton(view.tree, (b) => extractText(b.props.children).includes('录制导航点击'))!.props.onClick?.();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    findButton(view.tree, (b) => extractText(b.props.children) === zh.devTapBtn)!.props.onClick?.();
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    findButton(view.tree, (b) => extractText(b.props.children).includes('生成技能'))!.props.onClick?.();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));
    const replayBtn = findButton(view.tree, (b) => extractText(b.props.children).includes('1/1 · 点击 课程'));
    expect(replayBtn).not.toBeNull();

    pushToast.mockClear();
    replayBtn!.props.onClick?.();
    await flushMicrotasks();
    view = renderWithHarness(() => DevicesAndNodesPage({ store }));

    expect(view.html).toContain('org.example.aftertap');
    expect(view.html).toContain('REPLAY_DRIFT_SHOT');
    expect(view.html).not.toContain('PRE_REPLAY_SHOT');
    expect(view.html).toContain('role="alert"');
    expect(view.html).toContain(driftMsg);
    expect(view.html).not.toContain('复制技能');
    expect(view.html).not.toContain('回放完成');
    expect(pushToast).toHaveBeenCalledWith(driftMsg);
    expect(pushToast).not.toHaveBeenCalledWith(zh.devTappedNode(3));
  });
});
