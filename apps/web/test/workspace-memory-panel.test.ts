import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OsmatProductStore } from '../src/types/product';

function collectElements(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return textContent((node as ReactElement<{ children?: ReactNode }>).props.children);
  }
  return '';
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

interface MockMemory {
  automatic: boolean;
  recall: boolean;
  updatedAt: string;
  topics: { fact: string; keys: string[] }[];
  revision: number;
  text: string;
  sources: { sessionId: string; title: string }[];
  running: boolean;
}

function makeMemory(overrides?: Partial<MockMemory>): MockMemory {
  return {
    automatic: false,
    recall: true,
    updatedAt: '2026-12-25T00:00:00.000Z',
    topics: [
      { fact: 'Always use pure LF line endings.', keys: ['lf'] },
      { fact: 'Prefer vitest for unit tests.', keys: ['vitest'] },
    ],
    revision: 1,
    text: 'Initial workspace summary',
    sources: [],
    running: false,
    ...overrides,
  };
}

async function mountWorkspaceMemoryPanel(opts: {
  en?: boolean;
  fetchProductJson?: ReturnType<typeof vi.fn>;
  mutateMemory?: ReturnType<typeof vi.fn>;
}) {
  vi.resetModules();
  const states: Array<{ value: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let stateIdx = 0;
  let effectIdx = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useEffect: (effect: () => (() => void) | void, deps?: unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push(() => {
            if (typeof prev?.cleanup === 'function') prev.cleanup();
            const cleanup = effect();
            effects[idx] = { deps, cleanup };
          });
        }
      },
    };
  });

  const fetchProductJson =
    opts.fetchProductJson ??
    vi.fn(async () => ({
      ok: true,
      status: 200,
      data: { ok: true, memory: makeMemory() },
    }));

  vi.doMock('../src/state/productApiClient', () => ({
    fetchProductJson,
    resolveHubApiUrl: (path: string) => `http://127.0.0.1:4391${path}`,
  }));

  const [{ WorkspaceMemoryPanel }, { InlineErrorBanner, ModernSwitch }, { DetailHelpToggletip }] = await Promise.all([
    import('../src/components/WorkspaceMemoryPanel'),
    import('../src/components/Primitives'),
    import('../src/components/DetailHelpTip'),
  ]);

  const store = {
    connectionMode: 'server-hub',
    hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
    selectedModelId: 'gpt-5.4',
    selectSession: vi.fn(),
    mutateMemory: opts.mutateMemory ?? vi.fn(async () => ({ ok: true })),
  } as unknown as OsmatProductStore;

  const render = () => {
    stateIdx = 0;
    effectIdx = 0;
    pendingEffects = [];
    const tree = WorkspaceMemoryPanel({ store, root: '/tmp/ws', en: opts.en ?? true });
    const toRun = pendingEffects.slice();
    pendingEffects = [];
    for (const fn of toRun) fn();
    return tree;
  };

  return { render, fetchProductJson, InlineErrorBanner, ModernSwitch, DetailHelpToggletip };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('WorkspaceMemoryPanel plain-language copy and edit UX', () => {
  it('renders plain-language copy without internal jargon in English and Chinese', async () => {
    for (const en of [true, false]) {
      const { render, DetailHelpToggletip } = await mountWorkspaceMemoryPanel({ en });
      render();
      await flushMicrotasks();
      let tree = render();

      const useBtn = collectElements(tree).find(
        (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes(en ? 'Use across projects' : '设为通用偏好'),
      );
      expect(useBtn).toBeDefined();
      (useBtn!.props.onClick as () => void)();
      tree = render();

      const helpDetails = collectElements(tree)
        .filter((el) => el.type === DetailHelpToggletip)
        .map((el) => `${String(el.props.title ?? '')} ${String(el.props.detail ?? '')}`)
        .join(' ');
      const fullText = `${textContent(tree)} ${helpDetails}`;

      expect(fullText).not.toContain('Automatic dreaming');
      expect(fullText).not.toContain('自动梦游');
      expect(fullText).not.toContain('USER.md');
      if (en) {
        expect(fullText).toContain('Auto-summarize memory');
        expect(fullText).toContain('shared preferences');
      } else {
        expect(fullText).toContain('自动整理记忆');
        expect(fullText).toContain('通用偏好');
      }
    }
  });

  it('allows saving an empty summary when draft is cleared', async () => {
    const fetchProductJson = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { action?: string; text?: string };
        return {
          ok: true,
          status: 200,
          data: { ok: true, memory: makeMemory({ revision: 2, text: body.text ?? '' }) },
        };
      }
      return { ok: true, status: 200, data: { ok: true, memory: makeMemory() } };
    });

    const { render } = await mountWorkspaceMemoryPanel({ en: true, fetchProductJson });
    render();
    await flushMicrotasks();
    let tree = render();

    const textarea = collectElements(tree).find((el) => el.type === 'textarea');
    expect(textarea).toBeDefined();
    (textarea!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '' } });

    tree = render();
    const saveBtn = collectElements(tree).find(
      (el) => el.type === 'button' && textContent(el.props.children as ReactNode) === 'Save',
    );
    expect(saveBtn).toBeDefined();
    expect(saveBtn!.props.disabled).toBe(false);

    (saveBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = render();

    expect(fetchProductJson).toHaveBeenCalledTimes(2);
    const postInit = fetchProductJson.mock.calls[1]?.[1] as RequestInit;
    expect(JSON.parse(String(postInit.body))).toMatchObject({ action: 'edit', revision: 1, text: '' });
    const statusEl = collectElements(tree).find((el) => el.props.role === 'status');
    expect(textContent(statusEl?.props.children as ReactNode)).toBe('Saved.');
  });

  it('restores local memory.text on Cancel without issuing a network read', async () => {
    const { render, fetchProductJson } = await mountWorkspaceMemoryPanel({ en: true });
    render();
    await flushMicrotasks();
    let tree = render();
    expect(fetchProductJson).toHaveBeenCalledTimes(1);

    const textarea = collectElements(tree).find((el) => el.type === 'textarea');
    (textarea!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Unsaved local draft' },
    });
    tree = render();

    const cancelBtn = collectElements(tree).find(
      (el) => el.type === 'button' && textContent(el.props.children as ReactNode) === 'Cancel',
    );
    expect(cancelBtn).toBeDefined();
    (cancelBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = render();

    expect(fetchProductJson).toHaveBeenCalledTimes(1);
    const restoredTextarea = collectElements(tree).find((el) => el.type === 'textarea');
    expect(restoredTextarea?.props.value).toBe('Initial workspace summary');
  });

  it('keeps automatic and recall switches enabled while editing and preserves unsaved draft', async () => {
    let current = makeMemory({ automatic: false, recall: true, revision: 1 });
    const fetchProductJson = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          action?: string;
          automatic?: boolean;
          recall?: boolean;
        };
        if (body.action === 'automatic') {
          current = { ...current, automatic: Boolean(body.automatic), revision: current.revision + 1 };
        } else if (body.action === 'recall') {
          current = { ...current, recall: Boolean(body.recall), revision: current.revision + 1 };
        }
        return { ok: true, status: 200, data: { ok: true, memory: current } };
      }
      return { ok: true, status: 200, data: { ok: true, memory: current } };
    });

    const { render, ModernSwitch } = await mountWorkspaceMemoryPanel({ en: true, fetchProductJson });
    render();
    await flushMicrotasks();
    let tree = render();

    const textarea = collectElements(tree).find((el) => el.type === 'textarea');
    (textarea!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Work in progress summary' },
    });
    tree = render();

    const switches = collectElements(tree).filter((el) => el.type === ModernSwitch);
    expect(switches).toHaveLength(2);
    expect(switches[0]!.props.disabled).toBe(false);
    expect(switches[1]!.props.disabled).toBe(false);

    (switches[0]!.props.onChange as (next: boolean) => void)(true);
    await flushMicrotasks();
    tree = render();

    const switchesAfterAuto = collectElements(tree).filter((el) => el.type === ModernSwitch);
    expect(switchesAfterAuto[0]!.props.checked).toBe(true);
    expect(collectElements(tree).find((el) => el.type === 'textarea')?.props.value).toBe('Work in progress summary');

    (switchesAfterAuto[1]!.props.onChange as (next: boolean) => void)(false);
    await flushMicrotasks();
    tree = render();

    const switchesAfterRecall = collectElements(tree).filter((el) => el.type === ModernSwitch);
    expect(switchesAfterRecall[1]!.props.checked).toBe(false);
    expect(collectElements(tree).find((el) => el.type === 'textarea')?.props.value).toBe('Work in progress summary');
  });

  it('renders InlineErrorBanner on initial load failure and recovers when Retry succeeds', async () => {
    const fetchProductJson = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, data: null })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true, memory: makeMemory() } });

    const { render, InlineErrorBanner } = await mountWorkspaceMemoryPanel({ en: true, fetchProductJson });
    render();
    await flushMicrotasks();
    let tree = render();

    const bannerEl = collectElements(tree).find((el) => el.type === InlineErrorBanner);
    expect(bannerEl).toBeDefined();
    expect(bannerEl!.props.message).toBe('Workspace memory unavailable.');
    expect(bannerEl!.props.retrying).toBe(false);

    const renderedBanner = InlineErrorBanner(
      bannerEl!.props as Parameters<typeof InlineErrorBanner>[0],
    );
    expect(renderedBanner.props.role).toBe('alert');

    (bannerEl!.props.onRetry as () => void)();
    await flushMicrotasks();
    tree = render();

    expect(fetchProductJson).toHaveBeenCalledTimes(2);
    expect(collectElements(tree).find((el) => el.type === InlineErrorBanner)).toBeUndefined();
    expect(collectElements(tree).find((el) => el.type === 'textarea')?.props.value).toBe('Initial workspace summary');
  });

  it('disables InlineErrorBanner Retry while unsaved draft exists after refresh failure and re-enables after Cancel', async () => {
    const fetchProductJson = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true, memory: makeMemory({ text: 'Alpha' }) } })
      .mockResolvedValueOnce({ ok: false, status: 503, data: null })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { ok: true, memory: makeMemory({ revision: 2, text: 'Alpha (server)' }) } });

    const { render, InlineErrorBanner } = await mountWorkspaceMemoryPanel({ en: true, fetchProductJson });
    render();
    await flushMicrotasks();
    let tree = render();

    // Explicit refresh fails while existing memory remains editable.
    const refreshBtn = collectElements(tree).find(
      (el) => el.type === 'button' && textContent(el.props.children as ReactNode) === 'Refresh',
    );
    expect(refreshBtn).toBeDefined();
    expect(refreshBtn!.props.disabled).toBe(false);
    (refreshBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = render();

    expect(fetchProductJson).toHaveBeenCalledTimes(2);
    expect(collectElements(tree).find((el) => el.type === InlineErrorBanner)).toBeDefined();

    // User edits the summary draft.
    const textarea = collectElements(tree).find((el) => el.type === 'textarea');
    (textarea!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Edited Alpha' },
    });
    tree = render();

    // Both Refresh and InlineErrorBanner Retry must be disabled to protect unsaved edits.
    const refreshAfterEdit = collectElements(tree).find(
      (el) => el.type === 'button' && textContent(el.props.children as ReactNode) === 'Refresh',
    );
    expect(refreshAfterEdit?.props.disabled).toBe(true);

    const bannerAfterEdit = collectElements(tree).find((el) => el.type === InlineErrorBanner);
    expect(bannerAfterEdit).toBeDefined();
    expect(bannerAfterEdit!.props.retrying).toBe(false);
    expect(bannerAfterEdit!.props.disabled).toBe(true);

    const renderedBannerDisabled = InlineErrorBanner(
      bannerAfterEdit!.props as Parameters<typeof InlineErrorBanner>[0],
    );
    const retryBtnDisabled = collectElements(renderedBannerDisabled).find((el) => el.type === 'button');
    expect(retryBtnDisabled?.props.disabled).toBe(true);
    expect(textContent(retryBtnDisabled?.props.children as ReactNode)).toBe('Retry');

    // Even direct invocation of onRetry while dirty must not issue a read or overwrite draft.
    (bannerAfterEdit!.props.onRetry as () => void)();
    await flushMicrotasks();
    tree = render();
    expect(fetchProductJson).toHaveBeenCalledTimes(2);
    expect(collectElements(tree).find((el) => el.type === 'textarea')?.props.value).toBe('Edited Alpha');

    // Discarding edits via Cancel re-enables Retry so the user can recover.
    const cancelBtn = collectElements(tree).find(
      (el) => el.type === 'button' && textContent(el.props.children as ReactNode) === 'Cancel',
    );
    expect(cancelBtn).toBeDefined();
    (cancelBtn!.props.onClick as () => void)();
    tree = render();

    const bannerAfterCancel = collectElements(tree).find((el) => el.type === InlineErrorBanner);
    expect(bannerAfterCancel?.props.disabled).toBe(false);
    const renderedBannerEnabled = InlineErrorBanner(
      bannerAfterCancel!.props as Parameters<typeof InlineErrorBanner>[0],
    );
    const retryBtnEnabled = collectElements(renderedBannerEnabled).find((el) => el.type === 'button');
    expect(retryBtnEnabled?.props.disabled).toBe(false);

    (bannerAfterCancel!.props.onRetry as () => void)();
    await flushMicrotasks();
    tree = render();

    expect(fetchProductJson).toHaveBeenCalledTimes(3);
    expect(collectElements(tree).find((el) => el.type === InlineErrorBanner)).toBeUndefined();
    expect(collectElements(tree).find((el) => el.type === 'textarea')?.props.value).toBe('Alpha (server)');
  });

  it('renders topic promotion confirmation inline inside the triggering topic row', async () => {
    const { render } = await mountWorkspaceMemoryPanel({ en: true });
    render();
    await flushMicrotasks();
    let tree = render();

    const useButtons = collectElements(tree).filter(
      (el) => el.type === 'button' && textContent(el.props.children as ReactNode) === 'Use across projects',
    );
    expect(useButtons).toHaveLength(2);

    (useButtons[1]!.props.onClick as () => void)();
    tree = render();

    const detailsEl = collectElements(tree).find((el) => el.type === 'details');
    expect(detailsEl).toBeDefined();
    const topicRows = collectElements(detailsEl!).filter(
      (el) => el.type === 'div' && el.key !== null && el.key !== undefined,
    );
    expect(topicRows).toHaveLength(2);
    expect(textContent(topicRows[0])).not.toContain('Save preference');
    expect(textContent(topicRows[1])).toContain('Prefer vitest for unit tests.');
    expect(textContent(topicRows[1])).toContain('Save this fact to shared preferences');
    expect(textContent(topicRows[1])).toContain('Save preference');
  });

  it('uses plain-language Chinese copy in SettingsChatAndNotifPanels Skills & Tools row', async () => {
    vi.resetModules();
    vi.doUnmock('react');
    const [React, { renderToStaticMarkup }, { SettingsChatPanel }] = await Promise.all([
      import('react'),
      import('react-dom/server'),
      import('../src/components/SettingsChatAndNotifPanels'),
    ]);
    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
      settings: { startInstruction: '' },
      skills: [{ id: 's1', enabled: true }],
      activeSession: null,
    } as unknown as OsmatProductStore;
    const html = renderToStaticMarkup(
      React.createElement(SettingsChatPanel, {
        store,
        prefs: {
          chat: {
            showReasoning: true,
            showToolActivity: true,
            mergeAdjacentTools: true,
            showTimestamps: true,
            wrapCodeBlocks: true,
            showFollowUpSuggestions: true,
            syncDrafts: false,
            runningSend: 'queue',
            enterToSend: true,
            autoFollowStreaming: true,
          },
          keybindings: {},
        } as unknown as Parameters<typeof SettingsChatPanel>[0]['prefs'],
        t: {
          tabChat: '对话与交互',
          rowRunningSend: '运行中发送',
          rowRunningSendDetail: '',
          sendQueue: '排队',
          sendSteer: '插话',
          shortcutsTitle: '快捷键',
          shortcutsDisabledBadge: '未启用',
        } as unknown as Parameters<typeof SettingsChatPanel>[0]['t'],
        isEn: false,
        updateUiPrefs: vi.fn(),
        setSubView: vi.fn(),
        captureOpener: vi.fn(),
      }),
    );

    expect(html).toContain('管理技能、工具范围、工作区记忆和自动整理记忆');
    expect(html).not.toContain('自动梦游');
  });
});
