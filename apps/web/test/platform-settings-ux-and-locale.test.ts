/**
 * Behavioral regression tests for gateway Settings UX & locale cleanup:
 * 1) PlatformNotificationsPanel inline Web Push status visibility & role="status" semantics
 * 2) ContextHostTelemetryCard context-aware empty-state copy without legacy AgentHub branding
 * 3) formatArchiveSyncFailureToast localization across zh/en, document.lang, and localStorage
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAccountView } from '../src/lib/platformGateway';
import type { PlatformWebPushStatus } from '../src/lib/platformPush';
import type { OsmatUiPreferences } from '../src/state/uiPreferences';
import type { OsmatProductStore } from '../src/types/product';
import { UI_PREFS_STORAGE_KEY } from '../src/utils/useDocumentMetadata';

type EffectEntry = { deps?: readonly unknown[]; cleanup?: (() => void) | void };
type PendingEffect = { index: number; create: () => void | (() => void); deps?: readonly unknown[] };

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: readonly unknown[] }>;
  effects: Array<EffectEntry | undefined>;
  pendingEffects: PendingEffect[];
};

const harnessState = vi.hoisted(() => ({
  active: null as HookHarness | null,
}));

function depsChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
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
    if (!prev || depsChanged(prev.deps, item.deps)) {
      prev?.cleanup?.();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const entry of h.effects) entry?.cleanup?.();
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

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
    useMemo<T>(factory: () => T, deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useMemo(factory, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
      const h = harnessState.active;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

const mocks = vi.hoisted(() => ({
  locale: 'en' as 'zh' | 'en',
  account: null as PlatformAccountView | null,
  inspectPlatformWebPush: vi.fn<(expectedUserId?: string) => Promise<PlatformWebPushStatus>>(),
  enablePlatformWebPush: vi.fn<(expectedUserId?: string) => Promise<PlatformWebPushStatus>>(),
  disablePlatformWebPush: vi.fn<() => Promise<PlatformWebPushStatus>>(),
}));

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: mocks.locale, t: {} }),
}));

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    usePlatformGateway: () => ({ account: mocks.account }),
  };
});

vi.mock('../src/lib/platformPush', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformPush')>();
  return {
    ...actual,
    inspectPlatformWebPush: mocks.inspectPlatformWebPush,
    enablePlatformWebPush: mocks.enablePlatformWebPush,
    disablePlatformWebPush: mocks.disablePlatformWebPush,
  };
});

import { ContextHostTelemetryCard } from '../src/components/ContextHostTelemetryCard';
import {
  PlatformNotificationsPanel as ReexportedNotificationsPanel,
  formatPlatformWebPushLabel as reexportedFormatLabel,
} from '../src/components/PlatformDevicesAndAuditPanels';
import {
  PlatformNotificationsPanel,
  formatPlatformWebPushLabel,
} from '../src/components/PlatformNotificationsPanel';
import { formatArchiveSyncFailureToast } from '../src/state/archivedSessionsStore';

function makeAccount(userId: string): PlatformAccountView {
  return {
    user: {
      user_id: userId,
      email: `${userId}@example.com`,
      display_name: userId,
      status: 'active',
      created_at: '2026-01-01T00:00:00Z',
    },
    subscription: { plan: 'pro', status: 'active' },
    entitlements: {
      max_devices: 5,
      max_concurrent_tasks: 5,
      history_days: 30,
      remote_tasks: true,
      team_members: 1,
    },
  };
}

function collectElements(
  root: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const found: Array<ReactElement<Record<string, unknown>>> = [];
  const stack: ReactNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if (predicate(el)) found.push(el);
    if (el.props?.children) stack.push(el.props.children as ReactNode);
  }
  return found;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (node && typeof node === 'object') {
    const el = node as ReactElement<{ children?: ReactNode }>;
    return extractText(el.props?.children);
  }
  return '';
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('PlatformNotificationsPanel — split module & visible inline Web Push status', () => {
  const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
  const prefs = {
    notifications: { inAppBanner: true, notifyApprovals: true, notifyReplies: true },
  } as OsmatUiPreferences;

  beforeEach(() => {
    mocks.locale = 'en';
    mocks.account = makeAccount('u-notify');
    mocks.inspectPlatformWebPush.mockReset();
  });

  it('re-exports PlatformNotificationsPanel and formatPlatformWebPushLabel from PlatformDevicesAndAuditPanels', () => {
    expect(ReexportedNotificationsPanel).toBe(PlatformNotificationsPanel);
    expect(reexportedFormatLabel).toBe(formatPlatformWebPushLabel);
  });

  it('renders inline push status visibly for disabled, error, denied, unsupported, subscribed, and loading, and hides it for unsubscribed', async () => {
    const h = createHookHarness();
    mocks.inspectPlatformWebPush.mockResolvedValueOnce('disabled');

    // Initial loading state renders inline status
    let tree = renderWithHarness(h, () =>
      PlatformNotificationsPanel({ store, prefs, updateUiPrefs: () => {} }),
    );
    let statusNodes = collectElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('platform-push-status'));
    expect(statusNodes).toHaveLength(1);
    expect(extractText(statusNodes[0])).toBe('Checking…');

    flushEffects(h);
    await flushMicrotasks();

    const cases: Array<{
      status: PlatformWebPushStatus;
      locale: 'en' | 'zh';
      expectedText: string;
      expectRoleStatus: boolean;
    }> = [
      { status: 'disabled', locale: 'en', expectedText: 'Not enabled on server', expectRoleStatus: true },
      { status: 'disabled', locale: 'zh', expectedText: '服务端未配置 VAPID', expectRoleStatus: true },
      { status: 'error', locale: 'en', expectedText: 'Status check failed, toggle to retry', expectRoleStatus: true },
      { status: 'error', locale: 'zh', expectedText: '状态检查失败，点击开关重试', expectRoleStatus: true },
      { status: 'denied', locale: 'en', expectedText: 'Blocked by browser', expectRoleStatus: true },
      { status: 'unsupported', locale: 'en', expectedText: 'Unsupported browser', expectRoleStatus: true },
      { status: 'subscribed', locale: 'en', expectedText: 'Active on this browser', expectRoleStatus: false },
    ];

    for (const c of cases) {
      mocks.locale = c.locale;
      mocks.account = makeAccount(`u-${c.status}-${c.locale}`);
      mocks.inspectPlatformWebPush.mockResolvedValueOnce(c.status);
      renderWithHarness(h, () => PlatformNotificationsPanel({ store, prefs, updateUiPrefs: () => {} }));
      flushEffects(h);
      await flushMicrotasks();
      tree = renderWithHarness(h, () => PlatformNotificationsPanel({ store, prefs, updateUiPrefs: () => {} }));
      statusNodes = collectElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('platform-push-status'));
      expect(statusNodes).toHaveLength(1);
      expect(extractText(statusNodes[0])).toBe(c.expectedText);
      if (c.expectRoleStatus) {
        expect(statusNodes[0].props.role).toBe('status');
      } else {
        expect(statusNodes[0].props.role).toBeUndefined();
      }
    }

    // Default unsubscribed state keeps Browser Push clean with no extra inline status row
    mocks.locale = 'en';
    mocks.account = makeAccount('u-unsub');
    mocks.inspectPlatformWebPush.mockResolvedValueOnce('unsubscribed');
    renderWithHarness(h, () => PlatformNotificationsPanel({ store, prefs, updateUiPrefs: () => {} }));
    flushEffects(h);
    await flushMicrotasks();
    tree = renderWithHarness(h, () => PlatformNotificationsPanel({ store, prefs, updateUiPrefs: () => {} }));
    statusNodes = collectElements(tree, (el) => typeof el.props.className === 'string' && el.props.className.includes('platform-push-status'));
    expect(statusNodes).toHaveLength(0);

    unmountHarness(h);
  });
});

describe('ContextHostTelemetryCard — context-aware Osmat empty-state copy', () => {
  const emptyStore = {
    connectionMode: 'platform-gateway',
    hostCapabilities: { platform: 'web' },
    settings: null,
  } as unknown as OsmatProductStore;

  it('omits legacy AgentHub branding and tailors copy when onBindWorkstation is absent vs present', () => {
    for (const locale of ['en', 'zh'] as const) {
      mocks.locale = locale;
      const hInSettings = createHookHarness();
      const inSettingsTree = renderWithHarness(hInSettings, () =>
        ContextHostTelemetryCard({ store: emptyStore, variant: 'spacious' }),
      );
      const inSettingsCaptions = collectElements(inSettingsTree, (el) => el.props.className === 'ctx-section-caption');
      expect(inSettingsCaptions).toHaveLength(1);
      const inSettingsText = extractText(inSettingsCaptions[0]);
      expect(inSettingsText).not.toContain('AgentHub');
      if (locale === 'en') {
        expect(inSettingsText).toContain('Generate a binding code above');
        expect(inSettingsText).toContain('Osmat Desktop');
        expect(inSettingsText).not.toContain('in Settings');
      } else {
        expect(inSettingsText).toContain('在上方生成绑定码');
        expect(inSettingsText).toContain('Osmat');
      }
      unmountHarness(hInSettings);

      const hSidebar = createHookHarness();
      const sidebarTree = renderWithHarness(hSidebar, () =>
        ContextHostTelemetryCard({ store: emptyStore, onBindWorkstation: () => {} }),
      );
      const sidebarCaptions = collectElements(sidebarTree, (el) => el.props.className === 'ctx-section-caption');
      expect(sidebarCaptions).toHaveLength(1);
      const sidebarText = extractText(sidebarCaptions[0]);
      expect(sidebarText).not.toContain('AgentHub');
      if (locale === 'en') {
        expect(sidebarText).toContain('Osmat workstation');
        expect(sidebarText).toContain('in Settings');
      } else {
        expect(sidebarText).toContain('前往设置绑定 Osmat');
      }
      unmountHarness(hSidebar);
    }
  });
});

describe('formatArchiveSyncFailureToast — locale-aware messaging', () => {
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;

  afterEach(() => {
    Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true, writable: true });
  });

  it('returns exact Chinese copy for zh and English copy for en via explicit locale argument', () => {
    expect(formatArchiveSyncFailureToast('unsupported', 'zh')).toBe('当前网关不支持跨设备归档同步，归档仅保存在本机');
    expect(formatArchiveSyncFailureToast('failed', 'zh')).toBe('归档已保存在本机，稍后重试同步');
    expect(formatArchiveSyncFailureToast(undefined, 'zh')).toBe('归档已保存在本机，稍后重试同步');

    expect(formatArchiveSyncFailureToast('unsupported', 'en')).toBe(
      'This gateway does not support cross-device archive sync; archives are saved locally.',
    );
    expect(formatArchiveSyncFailureToast('failed', 'en')).toBe('Archive saved locally; sync will retry later.');
    expect(formatArchiveSyncFailureToast(undefined, 'en')).toBe('Archive saved locally; sync will retry later.');
  });

  it('resolves active locale from document.documentElement.lang and falls back to stored locale', () => {
    Object.defineProperty(globalThis, 'document', {
      value: { documentElement: { lang: 'en' } },
      configurable: true,
      writable: true,
    });
    expect(formatArchiveSyncFailureToast('unsupported')).toBe(
      'This gateway does not support cross-device archive sync; archives are saved locally.',
    );
    expect(formatArchiveSyncFailureToast('failed')).toBe('Archive saved locally; sync will retry later.');

    Object.defineProperty(globalThis, 'document', {
      value: { documentElement: { lang: 'zh-CN' } },
      configurable: true,
      writable: true,
    });
    expect(formatArchiveSyncFailureToast('unsupported')).toBe('当前网关不支持跨设备归档同步，归档仅保存在本机');

    // Without document.lang, falls back to localStorage stored locale
    Object.defineProperty(globalThis, 'document', { value: undefined, configurable: true, writable: true });
    const bag = new Map<string, string>([[UI_PREFS_STORAGE_KEY, JSON.stringify({ locale: 'en' })]]);
    Object.defineProperty(globalThis, 'window', {
      value: {
        location: { search: '' },
        localStorage: { getItem: (k: string) => bag.get(k) ?? null },
      },
      configurable: true,
      writable: true,
    });
    expect(formatArchiveSyncFailureToast('failed')).toBe('Archive saved locally; sync will retry later.');
  });
});
