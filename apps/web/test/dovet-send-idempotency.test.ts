/**
 * Regression tests for Web Dovet send idempotency, draft retention on failure, clear-after-confirm,
 * double-click/Enter guard, and multi-file partial failure retry (`dovet-send-idempotency.test.ts`).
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
  onStateChange?: () => void;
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
        h.onStateChange?.();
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
  };
});

vi.mock('../src/i18n/messages', () => ({
  useI18n: () => ({ locale: 'zh', setLocale: () => {} }),
}));

vi.mock('../src/utils/useChatViewportStage', () => ({
  useOsmatChatViewportStage: () => {},
}));

import { DovetStage, type DovetStageProps } from '../src/components/DovetStage';
import {
  DEFAULT_DOVET_PUBLIC_CONFIG,
  deliverWorkspaceFileRemote,
  sendDovetTextRemote,
  uploadDovetFileRemote,
} from '../src/lib/dovetPluginClient';
import {
  createDovetClientMessageId,
  useDovetPluginStore,
  type DovetPluginStore,
  type DovetUploadBatchResult,
} from '../src/state/useDovetPluginStore';
import type { OsmatProductStore } from '../src/types/product';

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) walk(item);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) results.push(el);
      walk(el.props?.children);
    }
  };
  walk(node);
  return results;
}

describe('Web Dovet idempotency client, store & DovetStage behavior', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    activeHarness = null;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('sends X-Dovet-Idempotency-Key and body clientMessageId for text, upload, and workspace deliver', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(input), headers, body: init?.body });
      return new Response(JSON.stringify({ ok: true, room: 'osmat', sender: 'osmat', senderName: 'Osma', textMessageId: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const textRes = await sendDovetTextRemote({ text: 'hello', room: 'osmat', clientMessageId: 'cmid-text-1' });
    expect(textRes.ok).toBe(true);
    expect(calls[0]?.headers['X-Dovet-Idempotency-Key']).toBe('cmid-text-1');
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({ text: 'hello', room: 'osmat', clientMessageId: 'cmid-text-1' });

    const blob = new Blob(['abc'], { type: 'text/plain' });
    const uploadRes = await uploadDovetFileRemote({ file: blob, fileName: 'a.txt', room: 'osmat', clientMessageId: 'cmid-upload-1' });
    expect(uploadRes.ok).toBe(true);
    expect(calls[1]?.headers['X-Dovet-Idempotency-Key']).toBe('cmid-upload-1');

    const wsRes = await deliverWorkspaceFileRemote({ path: 'out/app.apk', room: 'osmat', clientMessageId: 'cmid-ws-1' });
    expect(wsRes.ok).toBe(true);
    expect(calls[2]?.headers['X-Dovet-Idempotency-Key']).toBe('cmid-ws-1');
    expect(JSON.parse(String(calls[2]?.body))).toMatchObject({ path: 'out/app.apk', clientMessageId: 'cmid-ws-1' });
  });

  it('generates distinct non-empty clientMessageId values', () => {
    const a = createDovetClientMessageId();
    const b = createDovetClientMessageId();
    expect(a).toMatch(/^dovet-/);
    expect(b).toMatch(/^dovet-/);
    expect(a).not.toBe(b);
  });

  it('reuses clientMessageId across failed text/file retries and mints a fresh key after confirmation', async () => {
    const textKeys: string[] = [];
    const uploadCalls: Array<{ fileName: string; key: string }> = [];
    let failFirstText = true;
    let failSecondFile = true;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.includes('/v1/plugins/dovet/config')) {
        return new Response(
          JSON.stringify({
            ok: true,
            config: {
              enabled: true,
              serverUrl: 'https://relay.example.com',
              effectiveServerUrl: 'https://relay.example.com',
              hasAuthCode: false,
              authCodePreview: '',
              defaultRoom: 'osmat',
              senderId: 'osmat',
              senderName: 'Osma',
              autoDiscoverLocalConfig: true,
              enableAgentTools: true,
              configSource: 'saved',
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/v1/plugins/dovet/text')) {
        textKeys.push(headers['X-Dovet-Idempotency-Key'] ?? '');
        if (failFirstText) {
          failFirstText = false;
          return new Response(JSON.stringify({ ok: false, message: 'upstream 502' }), { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, room: 'osmat', sender: 'osmat', senderName: 'Osma', textMessageId: 11 }), { status: 200 });
      }
      if (url.includes('/v1/plugins/dovet/upload')) {
        const fileName = decodeURIComponent(headers['X-Dovet-Filename'] ?? '');
        uploadCalls.push({ fileName, key: headers['X-Dovet-Idempotency-Key'] ?? '' });
        if (fileName === 'b.png' && failSecondFile) {
          failSecondFile = false;
          return new Response(JSON.stringify({ ok: false, message: 'timeout' }), { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, room: 'osmat', sender: 'osmat', senderName: 'Osma', fileMessageId: 21 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, items: [], hasMore: false, total: 0 }), { status: 200 });
    }) as typeof fetch;

    const harness = createHookHarness();
    const renderStore = () => {
      harness.cursor = 0;
      activeHarness = harness;
      return useDovetPluginStore({
        connectionMode: 'direct',
        isDovetStageActive: true,
        onToast: () => {},
      });
    };

    let store = renderStore();
    await store.reloadConfig();
    store = renderStore();
    expect(await store.sendText('retry me', { room: 'osmat' })).toBe(false);
    expect(await store.sendText('retry me', { room: 'osmat' })).toBe(true);
    expect(await store.sendText('retry me', { room: 'osmat' })).toBe(true);
    expect(textKeys).toHaveLength(3);
    expect(textKeys[0]).toBeTruthy();
    expect(textKeys[1]).toBe(textKeys[0]);
    expect(textKeys[2]).not.toBe(textKeys[0]);

    const fileA = new File(['aaa'], 'a.png', { type: 'image/png', lastModified: 1001 });
    const fileB = new File(['bbb'], 'b.png', { type: 'image/png', lastModified: 1002 });
    const batch1 = await store.uploadFiles([fileA, fileB], { room: 'osmat' });
    expect(batch1.ok).toBe(false);
    expect(batch1.deliveredCount).toBe(1);
    expect(batch1.failedCount).toBe(1);
    expect(batch1.totalCount).toBe(2);
    expect(batch1.failed[0]?.fileName).toBe('b.png');

    const batch2 = await store.uploadFiles(batch1.failed.map((f) => f.file), { room: 'osmat' });
    expect(batch2.ok).toBe(true);
    expect(batch2.deliveredCount).toBe(1);
    expect(uploadCalls.map((c) => c.fileName)).toEqual(['a.png', 'b.png', 'b.png']);
    expect(uploadCalls[2]?.key).toBe(uploadCalls[1]?.key);
  });

  it('DovetStage blocks synchronous double-click/Enter, retains draft on failure, clears draft after confirm, and retries only failed files', async () => {
    const DovetStageInner = (DovetStage as unknown as { type: (p: DovetStageProps) => ReactElement }).type;
    const toasts: string[] = [];
    let resolveSend: ((ok: boolean) => void) | null = null;
    const sendTextMock = vi.fn(() => new Promise<boolean>((r) => { resolveSend = r; }));

    const fileOk = new File(['ok'], 'ok.png', { type: 'image/png', lastModified: 2001 });
    const fileBad = new File(['bad'], 'bad.png', { type: 'image/png', lastModified: 2002 });
    const uploadFilesMock = vi.fn<(files: File[]) => Promise<DovetUploadBatchResult>>();
    uploadFilesMock
      .mockResolvedValueOnce({
        ok: false,
        deliveredCount: 1,
        failedCount: 1,
        totalCount: 2,
        succeeded: [{ file: fileOk, fileName: 'ok.png', clientMessageId: 'k-ok' }],
        failed: [{ file: fileBad, fileName: 'bad.png', clientMessageId: 'k-bad', message: 'HTTP 502' }],
      })
      .mockResolvedValueOnce({
        ok: true,
        deliveredCount: 1,
        failedCount: 0,
        totalCount: 1,
        succeeded: [{ file: fileBad, fileName: 'bad.png', clientMessageId: 'k-bad' }],
        failed: [],
      });

    const dovetPlugin: DovetPluginStore = {
      config: { ...DEFAULT_DOVET_PUBLIC_CONFIG, enabled: true, effectiveServerUrl: 'https://relay.test' },
      channels: [{ room: 'osmat', title: 'Osmat', kind: 'agent', subtitle: '', accent: 'osmanthus', pinned: true, builtin: true }],
      activeRoom: 'osmat',
      serviceRevision: 0,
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
      sendText: sendTextMock,
      deliverFile: vi.fn(async () => true),
      uploadFiles: uploadFilesMock,
      pullMessageToWorkspace: vi.fn(async () => null),
      createChannel: vi.fn(async () => true),
      deleteChannel: vi.fn(async () => true),
      revokeMessage: vi.fn(async () => true),
      markRoomRead: vi.fn(),
    };

    const productStore = {
      pushToast: (msg: string) => toasts.push(msg),
      selectedWorkspacePath: '',
    } as unknown as OsmatProductStore;

    const harness = createHookHarness();
    const renderStage = () => {
      harness.cursor = 0;
      activeHarness = harness;
      return DovetStageInner({
        store: productStore,
        dovetPlugin,
        isMobile: false,
        onOpenSettings: () => {},
        onBringToChat: () => {},
      });
    };

    // 1. Type draft and fire double submit synchronously (before React re-renders)
    let tree = renderStage();
    const textarea = findElements(tree, (el) => el.type === 'textarea')[0]!;
    (textarea.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'hello dovet' } });
    tree = renderStage();
    expect(findElements(tree, (el) => el.type === 'textarea')[0]!.props.value).toBe('hello dovet');

    const form = findElements(tree, (el) => el.type === 'form')[0]!;
    const submitFn = form.props.onSubmit as (e: { preventDefault: () => void }) => void;
    submitFn({ preventDefault: () => {} });
    submitFn({ preventDefault: () => {} });
    expect(sendTextMock).toHaveBeenCalledTimes(1);

    // Draft stays intact while in-flight and remains intact if send fails
    tree = renderStage();
    expect(findElements(tree, (el) => el.type === 'textarea')[0]!.props.value).toBe('hello dovet');
    resolveSend!(false);
    await Promise.resolve();
    await Promise.resolve();
    tree = renderStage();
    expect(findElements(tree, (el) => el.type === 'textarea')[0]!.props.value).toBe('hello dovet');

    // 2. Retry succeeds -> draft clears only after confirmation
    const formRetry = findElements(tree, (el) => el.type === 'form')[0]!;
    (formRetry.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
    expect(sendTextMock).toHaveBeenCalledTimes(2);
    resolveSend!(true);
    await Promise.resolve();
    await Promise.resolve();
    tree = renderStage();
    expect(findElements(tree, (el) => el.type === 'textarea')[0]!.props.value).toBe('');

    // 3. Multi-file partial failure renders retry/dismiss bar and retries only failed file
    const fileInput = findElements(tree, (el) => el.type === 'input' && el.props.type === 'file')[0]!;
    (fileInput.props.onChange as (e: { target: { files: File[]; value: string } }) => void)({
      target: { files: [fileOk, fileBad], value: 'fakepath' },
    });
    await Promise.resolve();
    await Promise.resolve();
    tree = renderStage();

    const retryBar = findElements(tree, (el) => el.type === 'div' && el.props.role === 'status')[0];
    expect(retryBar).toBeDefined();
    expect(toasts.some((t) => t.includes('1/2') && t.includes('1 个失败'))).toBe(true);

    const retryButtons = findElements(retryBar, (el) => el.type === 'button');
    expect(retryButtons).toHaveLength(2);
    (retryButtons[0]!.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    tree = renderStage();

    expect(uploadFilesMock).toHaveBeenCalledTimes(2);
    expect(uploadFilesMock.mock.calls[1]?.[0]).toEqual([fileBad]);
    expect(findElements(tree, (el) => el.type === 'div' && el.props.role === 'status')).toHaveLength(0);
  });
});
