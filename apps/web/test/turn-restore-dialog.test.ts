/**
 * Unit tests for turn-level restore UI (`MessageMoreMenu`, `TurnRestoreDialog`, `CheckpointsModal`).
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileCheckpointRecord, PersistentChatSession, TurnRestoreResponse } from '@osmat/protocol';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[] }>;
  prevDeps: Array<unknown[] | undefined>;
  cleanups: Array<(() => void) | undefined>;
  effectIdx: number;
  locale: 'zh' | 'en';
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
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
      return fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      return fn();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      h.effects[idx] = { fn, deps };
    },
    useContext(ctx: { _currentValue?: unknown }) {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx as never);
      if (ctx._currentValue === null) {
        return { locale: h.locale, t: {}, m: {}, setLocale: () => {} };
      }
      return ctx._currentValue;
    },
  };
});

import { I18nProvider } from '../src/i18n/messages';
import { MessageActionRow } from '../src/components/TimelineMessageActions';
import { TurnRestoreDialog, type TurnRestoreDialogProps } from '../src/components/TurnRestoreDialog';
import { CheckpointsModal } from '../src/components/CommandPaletteAndCheckpoints';
import { requestTurnRestore, useTurnRestoreActions } from '../src/state/turnRestoreApi';
import { resetActiveConnectionInfo, setActiveConnectionInfo } from '../src/state/productBootstrapConn';
import type { OsmatProductStore } from '../src/types/product';

function createHarness(locale: 'zh' | 'en' = 'en'): HookHarness {
  return {
    states: [],
    refs: [],
    stateIdx: 0,
    refIdx: 0,
    effects: [],
    prevDeps: [],
    cleanups: [],
    effectIdx: 0,
    locale,
  };
}

function flushEffects(h: HookHarness): void {
  for (let i = 0; i < h.effects.length; i += 1) {
    const entry = h.effects[i];
    if (!entry) continue;
    const prev = h.prevDeps[i];
    const changed =
      !prev ||
      !entry.deps ||
      prev.length !== entry.deps.length ||
      entry.deps.some((v, idx) => !Object.is(v, prev[idx]));
    if (changed) {
      h.cleanups[i]?.();
      const cleanup = entry.fn();
      h.cleanups[i] = typeof cleanup === 'function' ? cleanup : undefined;
      h.prevDeps[i] = entry.deps ? [...entry.deps] : undefined;
    }
  }
}

function renderDialogWithHarness(h: HookHarness, props: TurnRestoreDialogProps): ReactNode {
  harnessBox.current = h;
  h.stateIdx = 0;
  h.refIdx = 0;
  h.effectIdx = 0;
  const tree = TurnRestoreDialog(props);
  flushEffects(h);
  harnessBox.current = null;
  return tree;
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (cur === null || cur === undefined || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if (isValidElement(cur)) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      if (el.props && 'children' in el.props) visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return out;
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    return 'children' in props ? textOf(props.children as ReactNode) : '';
  }
  return '';
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function makePreviewResponse(overrides: Partial<TurnRestoreResponse> = {}): TurnRestoreResponse {
  return {
    ok: true,
    preview: true,
    mode: 'both',
    sessionId: 'sess_1',
    turnId: 'turn_1',
    targetLeafId: 'turn_1',
    previewToken: 'tok_1',
    affectedFiles: [],
    checkpointIds: [],
    conflicts: [],
    ...overrides,
  };
}

const originalFetch = globalThis.fetch;
const originalDocument = globalThis.document;

function setDocLang(lang: 'zh-CN' | 'en-US'): void {
  (globalThis as unknown as { document: { documentElement: { lang: string } } }).document = {
    documentElement: { lang },
  };
}

afterEach(() => {
  harnessBox.current = null;
  globalThis.fetch = originalFetch;
  if (originalDocument === undefined) {
    delete (globalThis as unknown as { document?: unknown }).document;
  } else {
    globalThis.document = originalDocument;
  }
  resetActiveConnectionInfo();
});

function renderZh(node: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, { locale: 'zh', setLocale: () => {}, children: node }),
  );
}

function renderEn(node: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, { locale: 'en', setLocale: () => {}, children: node }),
  );
}

describe('Turn restore UI components', () => {
  it('renders MessageActionRow with more-menu trigger when onRestoreEntry is provided', () => {
    const html = renderEn(
      createElement(MessageActionRow, {
        content: 'Apply multi-file refactor',
        quoteLabel: 'User',
        entryId: 'entry_u1',
        onRestoreEntry: vi.fn(),
        isEn: true,
      }),
    );
    expect(html).toContain('More message actions');
  });

  it('renders TurnRestoreDialog with all 3 restore modes and streaming guard in zh and en', () => {
    const mockStore: Pick<OsmatProductStore, 'previewTurnRestore' | 'restoreTurn'> = {
      previewTurnRestore: vi.fn(async (): Promise<TurnRestoreResponse> => ({
        ok: true,
        preview: true,
        mode: 'both',
        sessionId: 'sess_1',
        turnId: 'turn_1',
        targetLeafId: null,
        affectedFiles: [],
        checkpointIds: [],
        conflicts: [],
      })),
      restoreTurn: vi.fn(),
    };

    const zhHtml = renderZh(
      createElement(TurnRestoreDialog, {
        open: true,
        sessionId: 'sess_1',
        turnId: 'turn_1',
        turnLabel: '重构模块接口',
        isStreaming: true,
        store: mockStore,
        onClose: () => {},
      }),
    );
    expect(zhHtml).toContain('恢复到此步');
    expect(zhHtml).toContain('重构模块接口');
    expect(zhHtml).toContain('恢复文件与对话');
    expect(zhHtml).toContain('仅恢复文件');
    expect(zhHtml).toContain('仅恢复对话');
    expect(zhHtml).toContain('当前会话正在输出');

    const enHtml = renderEn(
      createElement(TurnRestoreDialog, {
        open: true,
        sessionId: 'sess_1',
        turnId: 'turn_1',
        turnLabel: 'Refactor API',
        isStreaming: false,
        store: mockStore,
        onClose: () => {},
      }),
    );
    expect(enHtml).toContain('Restore to this step');
    expect(enHtml).toContain('Restore files &amp; conversation');
    expect(enHtml).toContain('Restore files only');
    expect(enHtml).toContain('Restore conversation only');
  });

  it('groups linked checkpoints by turn in CheckpointsModal while preserving per-file rollback and unlinked legacy items', () => {
    const session: PersistentChatSession = {
      sessionId: 'sess_cp_1',
      title: 'Session 1',
      pinned: false,
      archived: false,
      workspaceLabel: 'ws',
      modelId: 'm1',
      harnessMode: 'auto',
      executionPlane: 'hybrid-auto',
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
      entries: [
        {
          id: 'turn_u1',
          parentId: null,
          timestamp: '2026-12-26T00:00:00.000Z',
          kind: 'user',
          title: 'User Prompt',
          content: 'Update header and footer',
          harnessMode: 'pi-sovereign',
        },
      ],
      todos: [],
    };
    const checkpoints: FileCheckpointRecord[] = [
      {
        checkpointId: 'cp_linked_1',
        sessionId: 'sess_cp_1',
        turnId: 'turn_u1',
        entryId: 'entry_tc1',
        filePath: 'src/header.ts',
        existedBefore: true,
        existsAfter: true,
        beforeContent: '',
        afterContent: '',
        additions: 3,
        deletions: 1,
        diffPatch: '@@ -1 +1 @@\n-a\n+b',
        createdAt: '2026-12-26T00:00:01.000Z',
        rolledBack: false,
      },
      {
        checkpointId: 'cp_legacy_1',
        sessionId: 'sess_cp_1',
        filePath: 'src/legacy.ts',
        existedBefore: true,
        existsAfter: true,
        beforeContent: '',
        afterContent: '',
        additions: 1,
        deletions: 0,
        diffPatch: '',
        createdAt: '2026-12-26T00:00:00.000Z',
        rolledBack: false,
      },
    ];

    const store = {
      checkpointsModalOpen: true,
      setCheckpointsModalOpen: vi.fn(),
      activeSession: session,
      sessions: [session],
      checkpoints,
      rollbackCheckpoint: vi.fn(),
      previewTurnRestore: vi.fn(),
      restoreTurn: vi.fn(),
      connectionMode: 'server-hub',
      streamingRun: null,
    } as unknown as OsmatProductStore;

    const html = renderEn(createElement(CheckpointsModal, { store }));
    expect(html).toContain('Grouped by turn');
    expect(html).toContain('Update header and footer');
    expect(html).toContain('Restore turn');
    expect(html).toContain('Unlinked checkpoints');
    expect(html).toContain('src/header.ts');
    expect(html).toContain('src/legacy.ts');
  });
});

describe('TurnRestoreDialog preview retry & abort behavior', () => {
  it('exposes inline Refresh preview button when preview fails (ok: false) and recovers on retry', async () => {
    const h = createHarness('en');
    const previewTurnRestore = vi.fn()
      .mockResolvedValueOnce(makePreviewResponse({
        ok: false,
        error: 'http_503',
        message: 'Hub temporarily unavailable',
      }))
      .mockResolvedValueOnce(makePreviewResponse({
        ok: true,
        previewToken: 'tok_2',
      }));
    const props: TurnRestoreDialogProps = {
      open: true,
      sessionId: 'sess_1',
      turnId: 'turn_1',
      store: { previewTurnRestore, restoreTurn: vi.fn() },
      onClose: vi.fn(),
    };

    renderDialogWithHarness(h, props);
    await flushMicrotasks();
    let tree = renderDialogWithHarness(h, props);

    const alerts = findElements(tree, (el) => el.props.role === 'alert');
    expect(alerts.map((el) => textOf(el))).toContain('Hub temporarily unavailable');

    const buttons = findElements(tree, (el) => el.type === 'button');
    const refreshBtn = buttons.find((el) => textOf(el) === 'Refresh preview');
    expect(refreshBtn).toBeDefined();
    expect(refreshBtn?.props.disabled).toBe(false);
    expect(buttons.find((el) => textOf(el) === 'Confirm restore')).toBeUndefined();

    (refreshBtn!.props.onClick as () => void)();
    renderDialogWithHarness(h, props);
    await flushMicrotasks();
    tree = renderDialogWithHarness(h, props);

    expect(previewTurnRestore).toHaveBeenCalledTimes(2);
    const recoveredButtons = findElements(tree, (el) => el.type === 'button');
    const confirmBtn = recoveredButtons.find((el) => textOf(el) === 'Confirm restore');
    expect(confirmBtn).toBeDefined();
    expect(confirmBtn?.props.disabled).toBe(false);
    expect(findElements(tree, (el) => el.props.role === 'alert')).toHaveLength(0);
  });

  it('catches rejected previewTurnRestore promises, clears loading, shows localized fallback, and retries', async () => {
    const h = createHarness('zh');
    const previewTurnRestore = vi.fn()
      .mockRejectedValueOnce(new Error(''))
      .mockResolvedValueOnce(makePreviewResponse({ ok: true }));
    const props: TurnRestoreDialogProps = {
      open: true,
      sessionId: 'sess_1',
      turnId: 'turn_1',
      store: { previewTurnRestore, restoreTurn: vi.fn() },
      onClose: vi.fn(),
    };

    renderDialogWithHarness(h, props);
    await flushMicrotasks();
    let tree = renderDialogWithHarness(h, props);

    expect(findElements(tree, (el) => el.props.role === 'status')).toHaveLength(0);
    expect(findElements(tree, (el) => el.props.role === 'alert').map(textOf)).toContain('加载恢复预览失败。');

    const refreshBtn = findElements(tree, (el) => el.type === 'button').find((el) => textOf(el) === '重新预览');
    expect(refreshBtn).toBeDefined();
    expect(refreshBtn?.props.disabled).toBe(false);

    (refreshBtn!.props.onClick as () => void)();
    renderDialogWithHarness(h, props);
    await flushMicrotasks();
    tree = renderDialogWithHarness(h, props);

    expect(previewTurnRestore).toHaveBeenCalledTimes(2);
    const confirmBtn = findElements(tree, (el) => el.type === 'button').find((el) => textOf(el) === '确认恢复');
    expect(confirmBtn).toBeDefined();
    expect(confirmBtn?.props.disabled).toBe(false);
  });

  it('preserves AbortController cleanup on close or retry so stale preview responses never overwrite newer state', async () => {
    const h = createHarness('en');
    const signals: Array<AbortSignal | undefined> = [];
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (res: TurnRestoreResponse) => void;

    const previewTurnRestore = vi.fn((_sid: string, _tid: string, _mode?: unknown, signal?: AbortSignal) => {
      signals.push(signal);
      if (signals.length === 1) {
        return new Promise<TurnRestoreResponse>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise<TurnRestoreResponse>((resolve) => {
        resolveSecond = resolve;
      });
    });

    const props: TurnRestoreDialogProps = {
      open: true,
      sessionId: 'sess_1',
      turnId: 'turn_1',
      store: { previewTurnRestore, restoreTurn: vi.fn() },
      onClose: vi.fn(),
    };

    renderDialogWithHarness(h, props);
    expect(signals[0]?.aborted).toBe(false);

    // Close mid-request -> aborts first controller
    renderDialogWithHarness(h, { ...props, open: false });
    expect(signals[0]?.aborted).toBe(true);

    // Reopen -> starts second request
    renderDialogWithHarness(h, props);
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);

    // Resolve second request cleanly, then reject the stale first request
    resolveSecond(makePreviewResponse({ ok: true, previewToken: 'tok_new' }));
    await flushMicrotasks();
    rejectFirst(new Error('Stale network failure'));
    await flushMicrotasks();

    const tree = renderDialogWithHarness(h, props);
    expect(findElements(tree, (el) => el.props.role === 'alert')).toHaveLength(0);
    const confirmBtn = findElements(tree, (el) => el.type === 'button').find((el) => textOf(el) === 'Confirm restore');
    expect(confirmBtn).toBeDefined();
    expect(confirmBtn?.props.disabled).toBe(false);
  });

  it('shows Refresh preview after stale_preview restore error and recovers on click', async () => {
    const h = createHarness('en');
    const previewTurnRestore = vi.fn()
      .mockResolvedValueOnce(makePreviewResponse({ ok: true, previewToken: 'tok_old' }))
      .mockResolvedValueOnce(makePreviewResponse({ ok: true, previewToken: 'tok_fresh' }));
    const restoreTurn = vi.fn().mockResolvedValueOnce(makePreviewResponse({
      ok: false,
      preview: false,
      error: 'stale_preview',
    }));
    const props: TurnRestoreDialogProps = {
      open: true,
      sessionId: 'sess_1',
      turnId: 'turn_1',
      store: { previewTurnRestore, restoreTurn },
      onClose: vi.fn(),
    };

    renderDialogWithHarness(h, props);
    await flushMicrotasks();
    let tree = renderDialogWithHarness(h, props);

    const confirmBtn = findElements(tree, (el) => el.type === 'button').find((el) => textOf(el) === 'Confirm restore');
    expect(confirmBtn?.props.disabled).toBe(false);
    (confirmBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderDialogWithHarness(h, props);

    expect(restoreTurn).toHaveBeenCalledWith('sess_1', 'turn_1', 'conversation', 'tok_old');
    const refreshBtn = findElements(tree, (el) => el.type === 'button').find((el) => textOf(el) === 'Refresh preview');
    expect(refreshBtn).toBeDefined();
    expect(refreshBtn?.props.disabled).toBe(false);

    (refreshBtn!.props.onClick as () => void)();
    renderDialogWithHarness(h, props);
    await flushMicrotasks();
    tree = renderDialogWithHarness(h, props);

    expect(previewTurnRestore).toHaveBeenCalledTimes(2);
    const nextConfirmBtn = findElements(tree, (el) => el.type === 'button').find((el) => textOf(el) === 'Confirm restore');
    expect(nextConfirmBtn).toBeDefined();
    expect(nextConfirmBtn?.props.disabled).toBe(false);
  });
});

describe('Turn restore API & toast localization (zh / en)', () => {
  it('localizes unsupported_mode and HTTP fallback errors while preserving non-empty statusText', async () => {
    resetActiveConnectionInfo();

    setDocLang('zh-CN');
    const zhUnsupported = await requestTurnRestore('sess_1', 'turn_1', { mode: 'both', preview: true });
    expect(zhUnsupported.error).toBe('unsupported_mode');
    expect(zhUnsupported.message).toBe('连接本机服务后方可执行按轮次恢复。');

    setDocLang('en-US');
    const enUnsupported = await requestTurnRestore('sess_1', 'turn_1', { mode: 'both', preview: true });
    expect(enUnsupported.error).toBe('unsupported_mode');
    expect(enUnsupported.message).toBe('Connect to the local server hub to restore by turn.');

    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390', androidOrigin: null });

    globalThis.fetch = vi.fn(async () => new Response('not json', { status: 502, statusText: 'Bad Gateway' })) as typeof fetch;
    const withStatusText = await requestTurnRestore('sess_1', 'turn_1', { mode: 'both', preview: true });
    expect(withStatusText.error).toBe('http_502');
    expect(withStatusText.message).toBe('Bad Gateway');

    globalThis.fetch = vi.fn(async () => new Response('not json', { status: 500, statusText: '' })) as typeof fetch;
    setDocLang('zh-CN');
    const zhHttpFallback = await requestTurnRestore('sess_1', 'turn_1', { mode: 'both', preview: true });
    expect(zhHttpFallback.error).toBe('http_500');
    expect(zhHttpFallback.message).toBe('恢复请求失败');

    setDocLang('en-US');
    const enHttpFallback = await requestTurnRestore('sess_1', 'turn_1', { mode: 'both', preview: true });
    expect(enHttpFallback.error).toBe('http_500');
    expect(enHttpFallback.message).toBe('Restore request failed');
  });

  it('pushes localized ZH and EN restore summary toasts with singular/plural English counts', async () => {
    setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390', androidOrigin: null });
    const toasts: string[] = [];
    let rolledBackIds: string[] = [];

    globalThis.fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { mode: 'both' | 'files' | 'conversation' };
      return Response.json(makePreviewResponse({
        ok: true,
        preview: false,
        mode: body.mode,
        rolledBackIds,
      }));
    }) as typeof fetch;

    const h = createHarness('en');
    harnessBox.current = h;
    const { restoreTurn } = useTurnRestoreActions({
      gatewayScopeSeqRef: { current: 1 },
      streamingRunRef: { current: null },
      setSessions: vi.fn(),
      setCheckpoints: vi.fn(),
      pushToast: (msg) => toasts.push(msg),
    });
    harnessBox.current = null;

    setDocLang('zh-CN');
    rolledBackIds = [];
    await restoreTurn('sess_1', 'turn_1', 'conversation');
    rolledBackIds = ['cp_1'];
    await restoreTurn('sess_1', 'turn_1', 'files');
    rolledBackIds = ['cp_1', 'cp_2'];
    await restoreTurn('sess_1', 'turn_1', 'both');

    setDocLang('en-US');
    rolledBackIds = [];
    await restoreTurn('sess_1', 'turn_1', 'conversation');
    rolledBackIds = ['cp_1'];
    await restoreTurn('sess_1', 'turn_1', 'files');
    rolledBackIds = ['cp_1', 'cp_2'];
    await restoreTurn('sess_1', 'turn_1', 'files');
    rolledBackIds = ['cp_1'];
    await restoreTurn('sess_1', 'turn_1', 'both');
    rolledBackIds = ['cp_1', 'cp_2', 'cp_3'];
    await restoreTurn('sess_1', 'turn_1', 'both');

    expect(toasts).toEqual([
      '已恢复对话到所选节点',
      '已恢复 1 个文件变更',
      '已恢复对话与 2 个文件变更',
      'Restored conversation to the selected step',
      'Restored 1 file change',
      'Restored 2 file changes',
      'Restored conversation and 1 file change',
      'Restored conversation and 3 file changes',
    ]);
  });
});
