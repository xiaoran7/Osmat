/**
 * Behavioral regression tests for DovetStage upload queueing, cross-room scroll isolation,
 * failed-file preservation, and DovetComposerPicker dynamic channels & async pull guards.
 * Author: Tanner
 */
import { isValidElement, type Context, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
  locale: 'zh' | 'en';
};

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));
const viewportStageSpy = vi.hoisted(() => vi.fn());

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessRef.current;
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
      const h = harnessRef.current;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = harnessRef.current;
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
      const h = harnessRef.current;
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
      const h = harnessRef.current;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
    useId() {
      if (!harnessRef.current) return actual.useId();
      return ':r-dovet-race:';
    },
    useContext<T>(ctx: Context<T>) {
      const h = harnessRef.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('../src/utils/useChatViewportStage', () => ({
  useOsmatChatViewportStage: (args: unknown) => {
    viewportStageSpy(args);
    return {};
  },
}));

import { DovetComposerPicker } from '../src/components/DovetComposerPicker';
import { DovetStage, type DovetStageProps } from '../src/components/DovetStage';
import { DovetConfirmDialog, DovetLightboxDialog } from '../src/components/DovetStageModals';
import { I18nContext, getMessages, type OsmatLocale } from '../src/i18n/messages';
import { DEFAULT_DOVET_PUBLIC_CONFIG } from '../src/lib/dovetPluginClient';
import type { DovetPluginStore, DovetUploadBatchResult } from '../src/state/useDovetPluginStore';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function createHarness(locale: OsmatLocale = 'en'): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [], locale };
}

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      prev?.cleanup?.();
      h.effects[eff.index] = { deps: eff.deps, cleanup: eff.create() };
    }
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff?.cleanup?.();
  }
}

function renderWithHarness<T>(h: HookHarness, renderFn: () => T): T {
  const prev = harnessRef.current;
  harnessRef.current = h;
  h.cursor = 0;
  try {
    const res = renderFn();
    flushEffects(h);
    return res;
  } finally {
    harnessRef.current = prev;
  }
}

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as AnyEl;
  if (predicate(el)) out.push(el);
  if (el.props && 'children' in el.props) {
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeDovetPlugin(overrides: Partial<DovetPluginStore> = {}): DovetPluginStore {
  return {
    config: { ...DEFAULT_DOVET_PUBLIC_CONFIG, enabled: true, effectiveServerUrl: 'https://relay.test' },
    channels: [
      { room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: '', accent: 'osmanthus', pinned: true, builtin: true },
      { room: '', title: '设备互传', kind: 'device_pair', subtitle: '', accent: 'blue', pinned: true, builtin: true },
      { room: 'design-sync', title: 'Design Sync', kind: 'meeting', subtitle: 'UI', accent: 'emerald', pinned: false, builtin: false },
    ],
    activeRoom: 'osmat',
    serviceRevision: 1,
    roomScopeKey: 'dovet:osmat',
    roomPages: new Map(),
    unreadByRoom: new Map(),
    totalUnread: 0,
    osmatUnread: 0,
    streamState: 'live',
    loadingRoom: false,
    sending: false,
    sendingText: false,
    uploadingFiles: false,
    savingConfig: false,
    selectRoom: vi.fn(),
    reloadConfig: vi.fn(async () => {}),
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, serverUrl: 'https://relay.test', latencyMs: 1 })),
    refreshRoom: vi.fn(async () => {}),
    refreshChannels: vi.fn(async () => {}),
    loadOlderMessages: vi.fn(async () => {}),
    sendText: vi.fn(async () => true),
    deliverFile: vi.fn(async () => true),
    uploadFiles: vi.fn(async (files: File[]): Promise<DovetUploadBatchResult> => ({
      ok: true,
      deliveredCount: files.length,
      failedCount: 0,
      totalCount: files.length,
      succeeded: files.map((file, i) => ({ file, fileName: file.name, clientMessageId: `k-${i}` })),
      failed: [],
    })),
    pullMessageToWorkspace: vi.fn(async () => null),
    createChannel: vi.fn(async () => true),
    deleteChannel: vi.fn(async () => true),
    revokeMessage: vi.fn(async () => true),
    markRoomRead: vi.fn(),
    ...overrides,
  };
}

const DovetStageInner = (DovetStage as unknown as { type: (p: DovetStageProps) => ReactElement }).type;

describe('DovetStage upload queue, scroll isolation, and failed-file preservation', () => {
  afterEach(() => {
    harnessRef.current = null;
    viewportStageSpy.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('queues pasted and dropped files during an active upload and drains sequentially without duplicates', async () => {
    const d1 = createDeferred<DovetUploadBatchResult>();
    const d2 = createDeferred<DovetUploadBatchResult>();
    const d3 = createDeferred<DovetUploadBatchResult>();
    const uploadOrder: string[][] = [];
    const uploadFilesMock = vi.fn<(files: File[], opts?: { room?: string }) => Promise<DovetUploadBatchResult>>(
      (files) => {
        uploadOrder.push(files.map((f) => f.name));
        if (uploadOrder.length === 1) return d1.promise;
        if (uploadOrder.length === 2) return d2.promise;
        return d3.promise;
      },
    );
    const toasts: string[] = [];
    const dovetPlugin = makeDovetPlugin({ uploadFiles: uploadFilesMock });
    const store = { pushToast: (msg: string) => toasts.push(msg), selectedWorkspacePath: '' } as unknown as OsmatProductStore;
    const h = createHarness('en');
    const render = () =>
      renderWithHarness(h, () =>
        DovetStageInner({ store, dovetPlugin, isMobile: false, onOpenSettings: () => {}, onBringToChat: () => {} }),
      );

    const tree = render();
    const file1 = new File(['1'], 'shot-1.png', { type: 'image/png', lastModified: 1 });
    const file2 = new File(['2'], 'shot-2.png', { type: 'image/png', lastModified: 2 });
    const file3 = new File(['3'], 'shot-3.png', { type: 'image/png', lastModified: 3 });

    // Start upload #1 via file input
    const fileInput = collectElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    (fileInput.props.onChange as (e: { target: { files: File[]; value: string } }) => void)({
      target: { files: [file1], value: 'fakepath' },
    });
    expect(uploadFilesMock).toHaveBeenCalledTimes(1);

    // Paste file #2 while upload #1 is in flight -> must enqueue with toast, not silently drop
    const textarea = collectElements(tree, (el) => el.type === 'textarea')[0]!;
    const pastePreventDefault = vi.fn();
    (textarea.props.onPaste as (e: unknown) => void)({
      preventDefault: pastePreventDefault,
      clipboardData: { items: [{ kind: 'file', getAsFile: () => file2 }] },
    });
    expect(pastePreventDefault).toHaveBeenCalledTimes(1);
    expect(uploadFilesMock).toHaveBeenCalledTimes(1);
    expect(toasts.some((t) => /queued/i.test(t))).toBe(true);

    // Drop file #3 while upload #1 is still in flight -> must also enqueue sequentially
    const dropPreventDefault = vi.fn();
    (tree.props.onDrop as (e: unknown) => void)({
      preventDefault: dropPreventDefault,
      dataTransfer: { files: [file3] },
    });
    expect(dropPreventDefault).toHaveBeenCalledTimes(1);
    expect(uploadFilesMock).toHaveBeenCalledTimes(1);

    // Resolve batch #1 -> batch #2 starts automatically
    d1.resolve({
      ok: true,
      deliveredCount: 1,
      failedCount: 0,
      totalCount: 1,
      succeeded: [{ file: file1, fileName: file1.name, clientMessageId: 'k1' }],
      failed: [],
    });
    await flushMicrotasks();
    expect(uploadFilesMock).toHaveBeenCalledTimes(2);
    expect(uploadOrder[1]).toEqual(['shot-2.png']);

    // Resolve batch #2 -> batch #3 starts automatically
    d2.resolve({
      ok: true,
      deliveredCount: 1,
      failedCount: 0,
      totalCount: 1,
      succeeded: [{ file: file2, fileName: file2.name, clientMessageId: 'k2' }],
      failed: [],
    });
    await flushMicrotasks();
    expect(uploadFilesMock).toHaveBeenCalledTimes(3);
    expect(uploadOrder[2]).toEqual(['shot-3.png']);

    d3.resolve({
      ok: true,
      deliveredCount: 1,
      failedCount: 0,
      totalCount: 1,
      succeeded: [{ file: file3, fileName: file3.name, clientMessageId: 'k3' }],
      failed: [],
    });
    await flushMicrotasks();
    expect(uploadOrder).toEqual([['shot-1.png'], ['shot-2.png'], ['shot-3.png']]);
    unmountHarness(h);
  });

  it('enforces bounded per-room upload queue limit with explicit user feedback', async () => {
    const d1 = createDeferred<DovetUploadBatchResult>();
    const uploadFilesMock = vi.fn(() => d1.promise);
    const toasts: string[] = [];
    const dovetPlugin = makeDovetPlugin({ uploadFiles: uploadFilesMock });
    const store = { pushToast: (msg: string) => toasts.push(msg), selectedWorkspacePath: '' } as unknown as OsmatProductStore;
    const h = createHarness('en');
    const tree = renderWithHarness(h, () =>
      DovetStageInner({ store, dovetPlugin, isMobile: false, onOpenSettings: () => {}, onBringToChat: () => {} }),
    );
    const fileInput = collectElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    const first = new File(['0'], 'first.png', { type: 'image/png', lastModified: 1 });
    (fileInput.props.onChange as (e: { target: { files: File[]; value: string } }) => void)({
      target: { files: [first], value: '' },
    });

    const burst = Array.from({ length: 35 }, (_, i) => new File([String(i)], `f-${i}.png`, { type: 'image/png', lastModified: i + 2 }));
    (tree.props.onDrop as (e: unknown) => void)({
      preventDefault: vi.fn(),
      dataTransfer: { files: burst },
    });
    expect(toasts.some((t) => /queue limit/i.test(t) && /3 file\(s\) not queued/i.test(t))).toBe(true);
    unmountHarness(h);
  });

  it('skips setSubmission when user switches rooms before in-flight text send or file upload resolves', async () => {
    const textDeferred = createDeferred<boolean>();
    const uploadDeferred = createDeferred<DovetUploadBatchResult>();
    const dovetPlugin = makeDovetPlugin({
      activeRoom: 'osmat',
      sendText: vi.fn(() => textDeferred.promise),
      uploadFiles: vi.fn(() => uploadDeferred.promise),
    });
    const store = { pushToast: vi.fn(), selectedWorkspacePath: '' } as unknown as OsmatProductStore;
    const h = createHarness('en');
    const render = () =>
      renderWithHarness(h, () =>
        DovetStageInner({ store, dovetPlugin, isMobile: false, onOpenSettings: () => {}, onBringToChat: () => {} }),
      );

    let tree = render();
    const initialSubmission = (viewportStageSpy.mock.calls.at(-1)?.[0] as { submission: number }).submission;

    // Type draft and start text send + file upload in room 'osmat'
    const textarea = collectElements(tree, (el) => el.type === 'textarea')[0]!;
    (textarea.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'cross-room msg' } });
    tree = render();
    const form = collectElements(tree, (el) => el.type === 'form')[0]!;
    (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });

    const fileA = new File(['a'], 'a.png', { type: 'image/png', lastModified: 10 });
    const fileInput = collectElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    (fileInput.props.onChange as (e: { target: { files: File[]; value: string } }) => void)({
      target: { files: [fileA], value: '' },
    });

    // User switches to room 'design-sync' while both requests are still in flight
    dovetPlugin.activeRoom = 'design-sync';
    dovetPlugin.roomScopeKey = 'dovet:design-sync';
    render();

    // Both room 'osmat' requests complete -> must NOT bump submission in 'design-sync'
    textDeferred.resolve(true);
    uploadDeferred.resolve({
      ok: true,
      deliveredCount: 1,
      failedCount: 0,
      totalCount: 1,
      succeeded: [{ file: fileA, fileName: 'a.png', clientMessageId: 'k-a' }],
      failed: [],
    });
    await flushMicrotasks();
    render();

    const afterSubmission = (viewportStageSpy.mock.calls.at(-1)?.[0] as { submission: number }).submission;
    expect(afterSubmission).toBe(initialSubmission);
    unmountHarness(h);
  });

  it('preserves unrelated failed files in failedFilesByRoom across new uploads and removes only retried/succeeded files', async () => {
    const fileBad = new File(['bad'], 'bad.png', { type: 'image/png', lastModified: 101 });
    const fileNew = new File(['new'], 'new.png', { type: 'image/png', lastModified: 102 });
    const uploadFilesMock = vi.fn<(files: File[]) => Promise<DovetUploadBatchResult>>()
      .mockResolvedValueOnce({
        ok: false,
        deliveredCount: 0,
        failedCount: 1,
        totalCount: 1,
        succeeded: [],
        failed: [{ file: fileBad, fileName: 'bad.png', clientMessageId: 'k-bad', message: 'HTTP 502' }],
      })
      .mockResolvedValueOnce({
        ok: true,
        deliveredCount: 1,
        failedCount: 0,
        totalCount: 1,
        succeeded: [{ file: fileNew, fileName: 'new.png', clientMessageId: 'k-new' }],
        failed: [],
      })
      .mockResolvedValueOnce({
        ok: true,
        deliveredCount: 1,
        failedCount: 0,
        totalCount: 1,
        succeeded: [{ file: fileBad, fileName: 'bad.png', clientMessageId: 'k-bad' }],
        failed: [],
      });

    const dovetPlugin = makeDovetPlugin({ uploadFiles: uploadFilesMock });
    const store = { pushToast: vi.fn(), selectedWorkspacePath: '' } as unknown as OsmatProductStore;
    const h = createHarness('en');
    const render = () =>
      renderWithHarness(h, () =>
        DovetStageInner({ store, dovetPlugin, isMobile: false, onOpenSettings: () => {}, onBringToChat: () => {} }),
      );

    // 1. Upload fileBad -> fails
    let tree = render();
    let fileInput = collectElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    (fileInput.props.onChange as (e: { target: { files: File[]; value: string } }) => void)({
      target: { files: [fileBad], value: '' },
    });
    await flushMicrotasks();
    tree = render();
    expect(collectElements(tree, (el) => el.type === 'div' && el.props.role === 'status')).toHaveLength(1);

    // 2. Upload unrelated fileNew -> succeeds, must STILL preserve fileBad in retry bar
    fileInput = collectElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    (fileInput.props.onChange as (e: { target: { files: File[]; value: string } }) => void)({
      target: { files: [fileNew], value: '' },
    });
    await flushMicrotasks();
    tree = render();
    const retryBar = collectElements(tree, (el) => el.type === 'div' && el.props.role === 'status')[0];
    expect(retryBar).toBeDefined();

    // 3. Explicitly retry fileBad -> succeeds and clears retry bar
    const retryBtn = collectElements(retryBar!, (el) => el.type === 'button')[0]!;
    (retryBtn.props.onClick as () => void)();
    await flushMicrotasks();
    tree = render();
    expect(uploadFilesMock.mock.calls[2]?.[0]).toEqual([fileBad]);
    expect(collectElements(tree, (el) => el.type === 'div' && el.props.role === 'status')).toHaveLength(0);
    unmountHarness(h);
  });
});

describe('DovetComposerPicker dynamic channels and async pull guards', () => {
  afterEach(() => {
    harnessRef.current = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders dynamic custom channels from dovetPlugin.channels with valid ARIA tabs and arrow navigation', () => {
    const focusedIds: string[] = [];
    vi.stubGlobal('document', {
      getElementById: (id: string) => ({ focus: () => { focusedIds.push(id); } }),
    });

    const dovetPlugin = makeDovetPlugin({
      channels: [
        { room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: '', accent: 'osmanthus', pinned: true, builtin: true },
        { room: '', title: '设备互传', kind: 'device_pair', subtitle: '', accent: 'blue', pinned: true, builtin: true },
        { room: 'design-sync', title: 'Design Sync', kind: 'meeting', subtitle: '', accent: 'emerald', pinned: false, builtin: false },
      ],
      roomPages: new Map([
        ['design-sync', { items: [{ id: 9, room: 'design-sync', type: 'text', sender: 'phone', text: 'custom room note', time: 1 }], hasMore: false, total: 1 }],
      ]),
    });
    const store = { selectedWorkspacePath: '/ws', addQuote: vi.fn(), pushToast: vi.fn() } as unknown as OsmatProductStore;
    const h = createHarness('en');
    const render = () =>
      renderWithHarness(h, () =>
        DovetComposerPicker({ store, dovetPlugin, onBack: () => {}, onClose: () => {} }),
      );

    let tree = render();
    let tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    expect(tabs).toHaveLength(3);
    expect(tabs.map((t) => (t.props.children as AnyEl).props.children)).toEqual(['Osmat', 'Device Pair', 'Design Sync']);

    // Press End -> jumps to custom channel tab 'Design Sync'
    (tabs[0]!.props.onKeyDown as (e: unknown) => void)({ key: 'End', preventDefault: vi.fn() });
    expect(focusedIds.at(-1)).toBe(tabs[2]!.props.id);

    tree = render();
    tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    const panel = collectElements(tree, (el) => el.props.role === 'tabpanel')[0]!;
    expect(tabs.map((t) => t.props['aria-selected'])).toEqual([false, false, true]);
    expect(tabs.map((t) => t.props.tabIndex)).toEqual([-1, -1, 0]);
    expect(panel.props['aria-labelledby']).toBe(tabs[2]!.props.id);
    unmountHarness(h);
  });

  it('blocks concurrent pulls and skips addQuote/pushToast/onClose after unmount, room switch, or serviceRevision change', async () => {
    const fileItem1 = { id: 10, room: 'osmat', type: 'file' as const, sender: 'phone', name: 'a.png', size: 120, time: 1 };
    const fileItem2 = { id: 11, room: 'osmat', type: 'file' as const, sender: 'phone', name: 'b.png', size: 240, time: 2 };
    const pulledResult = { fileName: 'a.png', relativePath: '.dovet/a.png', bytesWritten: 120 };

    // Case 1: concurrent pull blocking + unmount guard
    {
      const pullDeferred = createDeferred<typeof pulledResult | null>();
      const pullMock = vi.fn(() => pullDeferred.promise);
      const dovetPlugin = makeDovetPlugin({
        serviceRevision: 1,
        roomPages: new Map([['osmat', { items: [fileItem1, fileItem2], hasMore: false, total: 2 }]]),
        pullMessageToWorkspace: pullMock,
      });
      const addQuote = vi.fn();
      const pushToast = vi.fn();
      const onClose = vi.fn();
      const store = { selectedWorkspacePath: '/ws', addQuote, pushToast } as unknown as OsmatProductStore;
      const h = createHarness('en');
      const render = () =>
        renderWithHarness(h, () =>
          DovetComposerPicker({ store, dovetPlugin, onBack: () => {}, onClose }),
        );

      const tree = render();
      const itemButtons = collectElements(tree, (el) => el.type === 'button' && el.props.className === 'composer-ws-item');
      expect(itemButtons).toHaveLength(2);

      // Click first item, then synchronously click second item -> second click must be blocked
      (itemButtons[0]!.props.onClick as () => void)();
      (itemButtons[1]!.props.onClick as () => void)();
      expect(pullMock).toHaveBeenCalledTimes(1);

      // Unmount picker before pull resolves -> must skip addQuote, pushToast, onClose
      unmountHarness(h);
      pullDeferred.resolve(pulledResult);
      await flushMicrotasks();
      expect(addQuote).not.toHaveBeenCalled();
      expect(pushToast).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    }

    // Case 2: room-switch guard
    {
      const pullDeferred = createDeferred<typeof pulledResult | null>();
      const dovetPlugin = makeDovetPlugin({
        serviceRevision: 1,
        roomPages: new Map([['osmat', { items: [fileItem1], hasMore: false, total: 1 }]]),
        pullMessageToWorkspace: vi.fn(() => pullDeferred.promise),
      });
      const addQuote = vi.fn();
      const pushToast = vi.fn();
      const onClose = vi.fn();
      const store = { selectedWorkspacePath: '/ws', addQuote, pushToast } as unknown as OsmatProductStore;
      const h = createHarness('en');
      const render = () =>
        renderWithHarness(h, () =>
          DovetComposerPicker({ store, dovetPlugin, onBack: () => {}, onClose }),
        );

      const tree = render();
      const itemBtn = collectElements(tree, (el) => el.type === 'button' && el.props.className === 'composer-ws-item')[0]!;
      const tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
      (itemBtn.props.onClick as () => void)();
      // Switch tab to another room while pull is in flight
      (tabs[1]!.props.onClick as () => void)();
      render();
      pullDeferred.resolve(pulledResult);
      await flushMicrotasks();
      expect(addQuote).not.toHaveBeenCalled();
      expect(pushToast).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      unmountHarness(h);
    }

    // Case 3: serviceRevision-switch guard
    {
      const pullDeferred = createDeferred<typeof pulledResult | null>();
      const dovetPlugin = makeDovetPlugin({
        serviceRevision: 1,
        roomPages: new Map([['osmat', { items: [fileItem1], hasMore: false, total: 1 }]]),
        pullMessageToWorkspace: vi.fn(() => pullDeferred.promise),
      });
      const addQuote = vi.fn();
      const pushToast = vi.fn();
      const onClose = vi.fn();
      const store = { selectedWorkspacePath: '/ws', addQuote, pushToast } as unknown as OsmatProductStore;
      const h = createHarness('en');
      const render = () =>
        renderWithHarness(h, () =>
          DovetComposerPicker({ store, dovetPlugin, onBack: () => {}, onClose }),
        );

      const tree = render();
      const itemBtn = collectElements(tree, (el) => el.type === 'button' && el.props.className === 'composer-ws-item')[0]!;
      (itemBtn.props.onClick as () => void)();
      // Relay switches -> serviceRevision bumps
      dovetPlugin.serviceRevision = 2;
      render();
      pullDeferred.resolve(pulledResult);
      await flushMicrotasks();
      expect(addQuote).not.toHaveBeenCalled();
      expect(pushToast).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      unmountHarness(h);
    }
  });

  it('reconciles selected room to osmat or first tab when the active custom room is removed remotely', () => {
    const refreshRoom = vi.fn(async () => {});
    const osmatItem = { id: 21, room: 'osmat', type: 'text' as const, sender: 'phone', text: 'osmat note', time: 2 };
    const dovetPlugin = makeDovetPlugin({
      refreshRoom,
      roomPages: new Map([
        ['osmat', { items: [osmatItem], hasMore: false }],
        ['design-sync', { items: [{ id: 9, room: 'design-sync', type: 'text', sender: 'phone', text: 'custom note', time: 1 }], hasMore: false }],
      ]),
    });
    const store = { selectedWorkspacePath: '/ws', addQuote: vi.fn(), pushToast: vi.fn() } as unknown as OsmatProductStore;
    const h = createHarness('en');
    const render = () =>
      renderWithHarness(h, () =>
        DovetComposerPicker({ store, dovetPlugin, onBack: () => {}, onClose: () => {} }),
      );

    let tree = render();
    let tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    // Select custom room 'design-sync'
    (tabs[2]!.props.onClick as () => void)();
    tree = render();
    tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    expect(tabs[2]!.props['aria-selected']).toBe(true);

    // Remote device deletes 'design-sync'
    refreshRoom.mockClear();
    dovetPlugin.channels = dovetPlugin.channels.filter((c) => c.room !== 'design-sync');
    dovetPlugin.roomPages = new Map([['osmat', { items: [osmatItem], hasMore: false }]]);
    tree = render();
    tree = render();

    tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    const selectedTabs = tabs.filter((t) => t.props['aria-selected'] === true);
    expect(selectedTabs).toHaveLength(1);
    expect((selectedTabs[0]!.props.children as AnyEl).props.children).toBe('Osmat');
    const itemButtons = collectElements(tree, (el) => el.type === 'button' && el.props.className === 'composer-ws-item');
    expect(itemButtons).toHaveLength(1);
    expect(refreshRoom).toHaveBeenCalledWith('osmat', { silent: true });

    // If 'osmat' is also absent, falls back to first available tab ('')
    dovetPlugin.channels = [{ room: '', title: '设备互传', kind: 'device_pair', subtitle: '', accent: 'blue', pinned: true, builtin: true }];
    tree = render();
    tree = render();
    tabs = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'tab');
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.props['aria-selected']).toBe(true);
    unmountHarness(h);
  });
});

describe('DovetStage modal reconciliation on remote removals and revision changes', () => {
  afterEach(() => {
    harnessRef.current = null;
    viewportStageSpy.mockReset();
    vi.restoreAllMocks();
  });

  it('closes confirmRevokeItem, lightboxItem, and confirmDeleteRoom when targets vanish, activeRoom switches, or serviceRevision changes', () => {
    const imgItem = {
      id: 42,
      room: 'design-sync',
      type: 'file' as const,
      sender: 'phone',
      name: 'shot.png',
      cache: 'cache-42',
      size: 1024,
      time: 10,
    };
    const dovetPlugin = makeDovetPlugin({
      activeRoom: 'design-sync',
      serviceRevision: 1,
      roomPages: new Map([['design-sync', { items: [imgItem], hasMore: false }]]),
    });
    const store = { pushToast: vi.fn(), selectedWorkspacePath: '' } as unknown as OsmatProductStore;
    const h = createHarness('en');
    const render = () =>
      renderWithHarness(h, () =>
        DovetStageInner({ store, dovetPlugin, isMobile: false, onOpenSettings: () => {}, onBringToChat: () => {} }),
      );

    let tree = render();
    // Open delete-room confirm, revoke confirm, and image lightbox
    const delBtn = collectElements(tree, (el) => el.type === 'button' && el.props.className === 'dovet-channel-del')[0]!;
    const thumbBtn = collectElements(tree, (el) => el.type === 'button' && el.props.className === 'dovet-thumb-btn')[0]!;
    const revokeBtn = collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('is-danger'))[0]!;
    (delBtn.props.onClick as () => void)();
    (thumbBtn.props.onClick as () => void)();
    (revokeBtn.props.onClick as () => void)();
    tree = render();

    let confirms = collectElements(tree, (el) => el.type === DovetConfirmDialog);
    let lightbox = collectElements(tree, (el) => el.type === DovetLightboxDialog)[0]!;
    expect(confirms[0]!.props.open).toBe(true);
    expect(confirms[1]!.props.open).toBe(true);
    expect(lightbox.props.item).toEqual(imgItem);

    // 1. Remote revoke removes imgItem -> revoke confirm & lightbox close, delete-room confirm stays open
    dovetPlugin.roomPages = new Map([['design-sync', { items: [], hasMore: false }]]);
    render();
    tree = render();
    confirms = collectElements(tree, (el) => el.type === DovetConfirmDialog);
    lightbox = collectElements(tree, (el) => el.type === DovetLightboxDialog)[0]!;
    expect(confirms[0]!.props.open).toBe(true);
    expect(confirms[1]!.props.open).toBe(false);
    expect(lightbox.props.item).toBeNull();

    // 2. Remote channelRemoved removes 'design-sync' -> delete-room confirm closes
    dovetPlugin.channels = dovetPlugin.channels.filter((c) => c.room !== 'design-sync');
    render();
    tree = render();
    confirms = collectElements(tree, (el) => el.type === DovetConfirmDialog);
    expect(confirms[0]!.props.open).toBe(false);

    // 3. Re-open all three, then increment serviceRevision -> all three close even if same IDs exist
    dovetPlugin.channels = makeDovetPlugin().channels;
    dovetPlugin.roomPages = new Map([['design-sync', { items: [imgItem], hasMore: false }]]);
    tree = render();
    (collectElements(tree, (el) => el.type === 'button' && el.props.className === 'dovet-channel-del')[0]!.props.onClick as () => void)();
    (collectElements(tree, (el) => el.type === 'button' && el.props.className === 'dovet-thumb-btn')[0]!.props.onClick as () => void)();
    (collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('is-danger'))[0]!.props.onClick as () => void)();
    tree = render();
    dovetPlugin.serviceRevision = 2;
    render();
    tree = render();
    confirms = collectElements(tree, (el) => el.type === DovetConfirmDialog);
    lightbox = collectElements(tree, (el) => el.type === DovetLightboxDialog)[0]!;
    expect(confirms[0]!.props.open).toBe(false);
    expect(confirms[1]!.props.open).toBe(false);
    expect(lightbox.props.item).toBeNull();

    // 4. Switching activeRoom closes message modals even if the new room has an item with the same numeric id
    (collectElements(tree, (el) => el.type === 'button' && el.props.className === 'dovet-thumb-btn')[0]!.props.onClick as () => void)();
    (collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('is-danger'))[0]!.props.onClick as () => void)();
    tree = render();
    dovetPlugin.activeRoom = 'osmat';
    dovetPlugin.roomPages = new Map([['osmat', { items: [{ ...imgItem, room: 'osmat' }], hasMore: false }]]);
    render();
    tree = render();
    confirms = collectElements(tree, (el) => el.type === DovetConfirmDialog);
    lightbox = collectElements(tree, (el) => el.type === DovetLightboxDialog)[0]!;
    expect(confirms[1]!.props.open).toBe(false);
    expect(lightbox.props.item).toBeNull();
    unmountHarness(h);
  });
});
