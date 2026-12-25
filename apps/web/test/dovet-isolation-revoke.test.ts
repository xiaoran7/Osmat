/**
 * Regression tests for Web Dovet empty-room revoke query serialization,
 * composite key state isolation in DovetComposerPicker and DovetStage,
 * and serviceRevision remount keys (`dovet-isolation-revoke.test.ts`).
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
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
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useId() {
      const h = activeHarness;
      if (!h) return actual.useId();
      return `:r-${h.cursor++}:`;
    },
  };
});

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: 'en', t: { backToList: 'Back' }, setLocale: () => {} }),
}));

vi.mock('../src/utils/useChatViewportStage', () => ({
  useOsmatChatViewportStage: () => {},
}));

vi.mock('../src/utils/clipboard', () => ({
  copyTextUniversal: vi.fn(async () => true),
}));

import { DovetComposerPicker } from '../src/components/DovetComposerPicker';
import { DovetStage } from '../src/components/DovetStage';
import { revokeDovetMessageRemote } from '../src/lib/dovetPluginClient';
import type { DovetPluginStore } from '../src/state/useDovetPluginStore';
import type { OsmatProductStore } from '../src/types/product';

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects = [];
  try {
    return fn();
  } finally {
    activeHarness = null;
  }
}

function findAllElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAllElements(child, predicate, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if ('type' in el && 'props' in el) {
    if (predicate(el)) out.push(el);
    findAllElements(el.props?.children, predicate, out);
  }
  return out;
}

describe('Web Dovet revoke query serialization & composite UI key isolation', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    activeHarness = null;
    vi.restoreAllMocks();
  });

  it('revokeDovetMessageRemote always appends ?room= including for the empty default room', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(JSON.stringify({ ok: true, revoked: true, id: 99, room: '' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    await revokeDovetMessageRemote(99, '');
    await revokeDovetMessageRemote(99, 'osmat');
    await revokeDovetMessageRemote(99, 'team a');

    expect(calls[0]!.url).toMatch(/\/v1\/plugins\/dovet\/revoke\/99\?room=$/);
    expect(calls[0]!.method).toBe('DELETE');
    expect(calls[1]!.url).toMatch(/\/v1\/plugins\/dovet\/revoke\/99\?room=osmat$/);
    expect(calls[2]!.url).toMatch(/\/v1\/plugins\/dovet\/revoke\/99\?room=team%20a$/);
  });

  it('DovetComposerPicker scopes pullingId and item keys by serviceRevision:room:id', async () => {
    let resolvePull!: (v: null) => void;
    const pullPromise = new Promise<null>((r) => { resolvePull = r; });

    const roomPages = new Map([
      ['osmat', {
        items: [{ id: 99, type: 'file' as const, room: 'osmat', sender: 'phone', name: 'osmat.png', size: 100, time: 1 }],
        hasMore: false,
      }],
      ['', {
        items: [{ id: 99, type: 'file' as const, room: '', sender: 'phone', name: 'default.png', size: 100, time: 2 }],
        hasMore: false,
      }],
    ]);

    const dovetPlugin = {
      serviceRevision: 3,
      roomPages,
      refreshRoom: vi.fn(async () => {}),
      pullMessageToWorkspace: vi.fn(() => pullPromise),
    } as unknown as DovetPluginStore;

    const store = {
      selectedWorkspacePath: '/tmp/ws',
      addQuote: vi.fn(),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const h = createHookHarness();
    const renderPicker = () => renderWithHarness(h, () =>
      DovetComposerPicker({ store, dovetPlugin, onBack: () => {}, onClose: () => {} }),
    );

    const tree1 = renderPicker();
    const osmatBtn = findAllElements(tree1, (el) => el.type === 'button' && el.props.className === 'composer-ws-item')[0]!;
    expect(osmatBtn.key).toBe('3:osmat:99');

    // Start pulling item #99 in 'osmat'
    const pending = (osmatBtn.props.onClick as () => Promise<void>)();
    const treePullingOsmat = renderPicker();
    const osmatBtnBusy = findAllElements(treePullingOsmat, (el) => el.type === 'button' && el.props.className === 'composer-ws-item')[0]!;
    expect(osmatBtnBusy.props.disabled).toBe(true);

    // Switch tab to '' (Device Pair) where another item also has id=99
    const tabBtns = findAllElements(treePullingOsmat, (el) => el.type === 'button' && String(el.props.className ?? '').includes('dovet-picker-tab'));
    (tabBtns[1]!.props.onClick as () => void)();

    const treeDefaultRoom = renderPicker();
    const defaultBtn = findAllElements(treeDefaultRoom, (el) => el.type === 'button' && el.props.className === 'composer-ws-item')[0]!;
    expect(defaultBtn.key).toBe('3::99');
    expect(defaultBtn.props.disabled).toBe(false);

    resolvePull(null);
    await pending;
  });

  it('DovetStage scopes article keys, pullingId, and copiedId by serviceRevision:room:id', async () => {
    let resolvePull!: (v: null) => void;
    const pullPromise = new Promise<null>((r) => { resolvePull = r; });

    const roomPages = new Map([
      ['osmat', {
        items: [
          { id: 99, type: 'file' as const, room: 'osmat', sender: 'phone', name: 'doc.pdf', size: 200, time: 1 },
          { id: 100, type: 'text' as const, room: 'osmat', sender: 'phone', text: 'hello osmat', time: 2 },
        ],
        hasMore: false,
      }],
      ['', {
        items: [
          { id: 99, type: 'file' as const, room: '', sender: 'phone', name: 'pair.pdf', size: 200, time: 3 },
          { id: 100, type: 'text' as const, room: '', sender: 'phone', text: 'hello default', time: 4 },
        ],
        hasMore: false,
      }],
    ]);

    const dovetPlugin = {
      serviceRevision: 7,
      activeRoom: 'osmat',
      roomScopeKey: '7:osmat',
      config: { enabled: true, senderId: 'osmat' },
      channels: [
        { room: '', title: 'Device Pair', builtin: true, accent: 'slate' },
        { room: 'osmat', title: 'Osmat', builtin: true, accent: 'amber' },
      ],
      roomPages,
      unreadByRoom: new Map(),
      streamState: 'live',
      loadingRoom: false,
      sendingText: false,
      uploadingFiles: false,
      pullMessageToWorkspace: vi.fn(() => pullPromise),
    } as unknown as DovetPluginStore;

    const store = {
      selectedWorkspacePath: '/tmp/ws',
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const StageFn = (DovetStage as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
    const h = createHookHarness();
    const renderStage = () => renderWithHarness(h, () =>
      StageFn({ store, dovetPlugin, isMobile: false, onOpenSettings: () => {}, onBringToChat: () => {} }),
    );

    const tree1 = renderStage();
    const articlesOsmat = findAllElements(tree1, (el) => el.type === 'article');
    expect(articlesOsmat.map((a) => a.key)).toEqual(['7:osmat:99', '7:osmat:100']);

    // Click pull on file #99 in 'osmat'
    const pullBtnOsmat = findAllElements(articlesOsmat[0], (el) => el.type === 'button' && String(el.props.className ?? '').includes('is-primary'))[0]!;
    const pending = (pullBtnOsmat.props.onClick as () => Promise<void>)();

    const treeOsmatBusy = renderStage();
    const articlesOsmatBusy = findAllElements(treeOsmatBusy, (el) => el.type === 'article');
    const pullBtnOsmatBusy = findAllElements(articlesOsmatBusy[0], (el) => el.type === 'button' && String(el.props.className ?? '').includes('is-primary'))[0]!;
    expect(pullBtnOsmatBusy.props.disabled).toBe(true);

    // Switch activeRoom to '' where file #99 also exists: MUST NOT appear pulling
    dovetPlugin.activeRoom = '';
    const treeDefault = renderStage();
    const articlesDefault = findAllElements(treeDefault, (el) => el.type === 'article');
    expect(articlesDefault.map((a) => a.key)).toEqual(['7::99', '7::100']);
    const pullBtnDefault = findAllElements(articlesDefault[0], (el) => el.type === 'button' && String(el.props.className ?? '').includes('is-primary'))[0]!;
    expect(pullBtnDefault.props.disabled).toBe(false);

    resolvePull(null);
    await pending;
  });
});
