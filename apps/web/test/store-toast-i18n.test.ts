/**
 * Behavioral i18n tests for the modular store toast catalog, shared locale resolver,
 * seven core state modules, and `ContextWorkspaceFilesPanel` (`store-toast-i18n.test.ts`).
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession, SkillDocument } from '@osmat/protocol';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;
let mockI18nLocale: 'en' | 'zh' = 'en';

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

function flushEffects(h: HookHarness): void {
  const pending = h.pendingEffects.splice(0);
  for (const eff of pending) {
    const prev = h.effects[eff.index];
    if (!prev || depsChanged(prev.deps, eff.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      const cleanup = eff.create();
      h.effects[eff.index] = { deps: eff.deps, cleanup };
    }
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

const apiMocks = vi.hoisted(() => ({
  updateProductSession: vi.fn(),
  deleteProductSession: vi.fn(),
  exportProductSessionMarkdown: vi.fn(),
  branchProductSession: vi.fn(),
  createProductSession: vi.fn(),
  rollbackProductCheckpoint: vi.fn(),
  updateProductSettings: vi.fn(),
  selectProductWorkspace: vi.fn(),
  fetchProductBootstrap: vi.fn(),
  fetchSessionFiles: vi.fn(),
  abortActiveProductRun: vi.fn(),
  fetchActiveProductRuns: vi.fn(),
  steerActiveProductRun: vi.fn(),
  streamProductRun: vi.fn(),
}));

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
    useContext<T>(ctx: React.Context<T>) {
      if (!activeHarness) return actual.useContext(ctx);
      return null as unknown as T;
    },
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => {
      const catalog = actual.getMessages(mockI18nLocale);
      return { locale: mockI18nLocale, t: catalog, m: catalog, setLocale: () => {} };
    },
  };
});

vi.mock('../src/state/productApiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productApiClient')>();
  return {
    ...actual,
    updateProductSession: apiMocks.updateProductSession,
    deleteProductSession: apiMocks.deleteProductSession,
    exportProductSessionMarkdown: apiMocks.exportProductSessionMarkdown,
    branchProductSession: apiMocks.branchProductSession,
    createProductSession: apiMocks.createProductSession,
    rollbackProductCheckpoint: apiMocks.rollbackProductCheckpoint,
    updateProductSettings: apiMocks.updateProductSettings,
    selectProductWorkspace: apiMocks.selectProductWorkspace,
    fetchProductBootstrap: apiMocks.fetchProductBootstrap,
  };
});

vi.mock('../src/state/productSseClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/productSseClient')>();
  return {
    ...actual,
    abortActiveProductRun: apiMocks.abortActiveProductRun,
    fetchActiveProductRuns: apiMocks.fetchActiveProductRuns,
    steerActiveProductRun: apiMocks.steerActiveProductRun,
    streamProductRun: apiMocks.streamProductRun,
  };
});

vi.mock('../src/lib/agenthubRemoteClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/agenthubRemoteClient')>();
  return {
    ...actual,
    fetchSessionFiles: apiMocks.fetchSessionFiles,
  };
});

import { ContextWorkspaceFilesPanel } from '../src/components/ContextWorkspaceFilesPanel';
import {
  getActiveStoreMessages,
  resolveActiveLocale,
} from '../src/i18n/storeToastMessages';
import { createBranchSwitcher, runGuardedBranchFromEntry } from '../src/state/productBranchSwitcher';
import { useProductRunActions } from '../src/state/productRunActions';
import { reconcileDetachedRunDisconnect } from '../src/state/productRunDisconnectReconciler';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import { createProductSkillMutations } from '../src/state/productSkillMutations';
import { useProductSessionActions } from '../src/state/useProductSessionActions';
import { useProductStore } from '../src/state/useProductStore';
import { useProductStoreAux } from '../src/state/useProductStoreAux';
import type { OsmatProductStore } from '../src/types/product';

const CJK_RE = /[\u4e00-\u9fff]/;

function setDocumentLang(lang: string): void {
  vi.stubGlobal('document', {
    documentElement: { lang },
    hidden: false,
    createElement: () => ({ click: () => {}, remove: () => {} }),
    body: { appendChild: () => {} },
    getElementById: () => null,
  });
}

function collectElements(node: unknown, match: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const visit = (n: unknown) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const item of n) visit(item);
      return;
    }
    const el = n as ReactElement<Record<string, unknown>>;
    if (el.props) {
      if (match(el)) out.push(el);
      if ('children' in el.props) visit(el.props.children);
    }
  };
  visit(node);
  return out;
}

function collectText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(collectText).join('');
  const el = node as ReactElement<{ children?: unknown }>;
  return el.props && 'children' in el.props ? collectText(el.props.children) : '';
}

function makeSession(sessionId = 'sess-1'): PersistentChatSession {
  return {
    sessionId,
    title: 'Demo',
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
    entries: [],
    activeLeafId: null,
  };
}

describe('Shared locale resolver & modular store toast catalog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockI18nLocale = 'en';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves active locale from documentElement.lang and falls back to stored locale', () => {
    setDocumentLang('en');
    expect(resolveActiveLocale()).toBe('en');
    expect(getActiveStoreMessages().toastSettingsSaved).toBe('Settings saved');

    setDocumentLang('zh-CN');
    expect(resolveActiveLocale()).toBe('zh');
    expect(getActiveStoreMessages().toastSettingsSaved).toBe('设置已保存');

    expect(getActiveStoreMessages(() => 'en').toastUndoAction).toBe('Undo');
    expect(getActiveStoreMessages(() => 'zh').toastUndoAction).toBe('撤销');

    vi.stubGlobal('document', { documentElement: { lang: '' } });
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => (key === 'osmat.v24.ui-prefs' ? JSON.stringify({ locale: 'en' }) : null),
      },
    });
    expect(resolveActiveLocale()).toBe('en');
  });

  it('localizes productRunStreamProcessor compaction, steer, and run_error toasts in EN and ZH', () => {
    for (const locale of ['en', 'zh'] as const) {
      const toasts: string[] = [];
      const processor = createRunStreamEventProcessor(
        {
          sessionsRef: { current: [makeSession()] },
          activeSessionIdRef: { current: 'sess-1' },
          streamingRunRef: { current: null },
          liveEntriesRef: { current: [] },
          runEpochRef: { current: 1 },
          manualAbortedRef: { current: false },
          deletedSessionIdsRef: { current: new Set() },
          setSessions: vi.fn(),
          setStreamingRun: vi.fn(),
          setLastRunAborted: vi.fn(),
          setCheckpoints: vi.fn(),
          setCompiledPrompt: vi.fn(),
          setPendingApprovals: vi.fn(),
          pushToast: (msg) => toasts.push(msg),
          getLocale: () => locale,
        },
        {
          sid: 'sess-1',
          initialRunId: 'run-1',
          myEpoch: 1,
          initialModel: 'gpt-5',
          initialMode: 'pi-sovereign',
          initialEntries: [],
          promptScopeKey: 'scope-1',
        },
      );

      processor.handleEvent({
        type: 'compaction_done',
        trigger: 'auto',
        tokensBefore: 1000,
        tokensAfter: 400,
        summary: 'summary',
      });
      processor.handleEvent({ type: 'steer_applied' });
      processor.handleEvent({ type: 'run_error', message: 'HTTP 502 Bad Gateway' });

      expect(toasts).toHaveLength(3);
      expect(toasts[2]).toContain('HTTP 502 Bad Gateway');
      if (locale === 'en') {
        for (const msg of toasts) expect(msg).not.toMatch(CJK_RE);
      } else {
        for (const msg of toasts) expect(msg).toMatch(CJK_RE);
      }
    }
  });

  it('localizes productRunActions busy guards, queueing, stop confirmation, and steer fallback in EN and ZH', async () => {
    for (const locale of ['en', 'zh'] as const) {
      setDocumentLang(locale === 'en' ? 'en' : 'zh-CN');
      const toasts: string[] = [];
      const streamingRunRef = {
        current: {
          runId: 'run-1',
          sessionId: 'sess-1',
          startedAtMs: 1,
          thinkingText: '',
          assistantText: '',
          activeTools: [],
          todos: [],
        },
      };
      const h = createHookHarness();
      const actions = renderWithHarness(h, () =>
        useProductRunActions({
          connectionMode: 'server-hub',
          settings: {} as never,
          hostCapabilities: {} as never,
          models: [],
          selectedWorkspacePath: '/ws',
          selectedAgentId: 'osmat',
          strengthProfile: 'auto',
          selectedModelId: 'gpt-5',
          harnessMode: 'auto',
          executionPlane: 'server',
          effortLevel: 'medium',
          quotesByScopeRef: { current: {} },
          imagesByScopeRef: { current: {} },
          clearQuotes: vi.fn(),
          clearImageAttachments: vi.fn(),
          pendingApproval: null,
          pendingApprovals: {},
          setPendingApprovals: vi.fn(),
          setActivePageState: vi.fn(),
          setSessions: vi.fn(),
          setStreamingRun: vi.fn(),
          setLastRunAborted: vi.fn(),
          setQueuedBySession: vi.fn(),
          setCheckpoints: vi.fn(),
          setCompiledPrompt: vi.fn(),
          setActiveSessionId: vi.fn(),
          enqueuePrompt: vi.fn(),
          removeQueuedPrompt: vi.fn(),
          pushToast: (msg) => toasts.push(msg),
          refreshAgentHub: vi.fn(async () => {}),
          refreshBootstrap: vi.fn(async () => {}),
          activeSessionIdRef: { current: '' },
          sessionsRef: { current: [makeSession()] },
          streamingRunRef,
          queuedBySessionRef: { current: {} },
          runAbortRef: { current: null },
          manualAbortedRef: { current: false },
          startingRunRef: { current: false },
          runEpochRef: { current: 1 },
          activeRunSettledRef: { current: null },
          deletedSessionIdsRef: { current: new Set() },
          sendPromptRef: { current: vi.fn(async () => false) },
        }),
      );

      await actions.sendPrompt('Start new chat');
      await actions.sendPrompt('Queue this', 'sess-1');
      apiMocks.steerActiveProductRun.mockResolvedValueOnce(false);
      await actions.steerActiveRun('Steer now');
      apiMocks.abortActiveProductRun.mockResolvedValueOnce(true);
      await actions.abortRun();
      apiMocks.abortActiveProductRun.mockResolvedValueOnce(false);
      await actions.abortRun();

      expect(toasts).toHaveLength(5);
      if (locale === 'en') {
        for (const msg of toasts) expect(msg).not.toMatch(CJK_RE);
        expect(toasts[3]).toBe('Generation stopped');
      } else {
        for (const msg of toasts) expect(msg).toMatch(CJK_RE);
        expect(toasts[3]).toBe('已停止当前生成');
      }
    }
  });

  it('localizes useProductSessionActions toasts and archive Undo label in EN and ZH', async () => {
    for (const locale of ['en', 'zh'] as const) {
      setDocumentLang(locale === 'en' ? 'en' : 'zh-CN');
      const toasts: Array<{ message: string; actionLabel?: string }> = [];
      const h = createHookHarness();
      const session = makeSession('sess-1');
      const actions = renderWithHarness(h, () =>
        useProductSessionActions({
          connectionMode: 'server-hub',
          selectedWorkspacePath: '/ws',
          selectedAgentId: 'osmat',
          strengthProfile: 'auto',
          selectedModelId: 'gpt-5',
          effortLevel: 'medium',
          harnessMode: 'auto',
          executionPlane: 'server',
          sessionsRef: { current: [session] },
          activeSessionIdRef: { current: 'sess-1' },
          pendingRestoreSessionIdRef: { current: null },
          selectSessionSeqRef: { current: 0 },
          gatewayScopeSeqRef: { current: 0 },
          deletedSessionIdsRef: { current: new Set() },
          quotesByScopeRef: { current: {} },
          imagesByScopeRef: { current: {} },
          queuedBySessionRef: { current: {} },
          streamingRunRef: { current: null },
          runAbortRef: { current: null },
          manualAbortedRef: { current: false },
          runEpochRef: { current: 0 },
          activeRunSettledRef: { current: null },
          sendPromptRef: { current: vi.fn(async () => true) },
          setSessions: vi.fn(),
          setActiveSessionId: vi.fn(),
          setPendingRestoreSessionId: vi.fn(),
          setActivePageState: vi.fn(),
          setDrawerOpen: vi.fn(),
          setQuotesByScope: vi.fn(),
          setImagesByScope: vi.fn(),
          setQueuedBySession: vi.fn(),
          clearSessionApproval: vi.fn(),
          setLastRunAborted: vi.fn(),
          setStreamingRun: vi.fn(),
          clearQuotes: vi.fn(),
          clearImageAttachments: vi.fn(),
          pushToast: (message, actionLabel) => toasts.push({ message, actionLabel }),
        }),
      );

      apiMocks.updateProductSession.mockResolvedValueOnce(null);
      await actions.renameSession('sess-1', 'New Title');

      apiMocks.updateProductSession.mockResolvedValueOnce({ ...session, archived: true });
      await actions.archiveSession('sess-1', true);

      apiMocks.updateProductSession.mockResolvedValueOnce({ ...session, archived: false });
      await actions.archiveSession('sess-1', false);

      apiMocks.deleteProductSession.mockResolvedValueOnce(true);
      await actions.deleteSession('sess-1');

      vi.stubGlobal('URL', { createObjectURL: () => 'blob:1', revokeObjectURL: () => {} });
      apiMocks.exportProductSessionMarkdown.mockResolvedValueOnce({
        filename: 'chat-2026.md',
        markdown: '# Chat',
      });
      await actions.exportSessionMarkdown('sess-1');

      expect(toasts).toHaveLength(5);
      expect(toasts[4]!.message).toContain('chat-2026.md');
      if (locale === 'en') {
        for (const t of toasts) {
          expect(t.message).not.toMatch(CJK_RE);
          if (t.actionLabel) expect(t.actionLabel).not.toMatch(CJK_RE);
        }
        expect(toasts[1]!.actionLabel).toBe('Undo');
      } else {
        for (const t of toasts) expect(t.message).toMatch(CJK_RE);
        expect(toasts[1]!.actionLabel).toBe('撤销');
      }
    }
  });

  it('localizes branch switcher, skill mutations, and workspace selection toasts in EN and ZH', async () => {
    for (const locale of ['en', 'zh'] as const) {
      setDocumentLang(locale === 'en' ? 'en' : 'zh-CN');
      const toasts: string[] = [];

      // Branch creation & switching
      apiMocks.branchProductSession.mockResolvedValueOnce({ ...makeSession('sess-branch') });
      await runGuardedBranchFromEntry({
        sessionId: 'sess-1',
        entryId: 'e-1',
        sessionsRef: { current: [makeSession('sess-1')] },
        activeSessionIdRef: { current: 'sess-1' },
        selectSessionSeqRef: { current: 0 },
        gatewayScopeSeqRef: { current: 0 },
        captureGatewayScope: () => ({ scopeKey: 'k', scopeEpoch: 1, gatewayBaseUrl: '' }),
        setSessions: vi.fn(),
        setActiveSessionId: vi.fn(),
        setActivePageState: vi.fn(),
        pushToast: (m) => toasts.push(m),
      });

      apiMocks.updateProductSession.mockResolvedValueOnce(null);
      const switchBranch = createBranchSwitcher(vi.fn(), (m) => toasts.push(m));
      await switchBranch('sess-1', 'leaf-2');

      // Skill mutations (create, delete, fallback error, upstream error preservation)
      const skills: SkillDocument[] = [];
      const skillMutations = createProductSkillMutations({
        skillsSyncSeqRef: { current: 0 },
        setSkills: vi.fn(),
        pushToast: (m) => toasts.push(m),
        getConnectionMode: () => 'browser-local',
        getSelectedWorkspacePath: () => '',
        api: {
          createSkill: vi.fn(async () => ({ ok: true, skills })),
          deleteSkill: vi.fn(async () => ({ ok: true, skills })),
          toggleSkill: vi.fn(async () => ({ ok: false, skills })),
        },
      });
      await skillMutations.createSkill({
        name: 'my-lint-skill',
        category: 'coding',
        summary: 'Lint',
        content: 'Run lint',
      });
      await skillMutations.deleteSkill('skill-1');
      await skillMutations.toggleSkill('skill-1', true);

      // Workspace selection via useProductStoreAux
      const h = createHookHarness();
      const aux = renderWithHarness(h, () =>
        useProductStoreAux({
          connectionMode: 'server-hub',
          selectedWorkspacePath: '/ws',
          activeSessionIdRef: { current: '' },
          setSessions: vi.fn(),
          setSelectedWorkspacePathState: vi.fn(),
          setHostCapabilities: vi.fn(),
          addQuote: vi.fn(),
          pushToast: (m) => toasts.push(m),
        }),
      );
      await aux.selectWorkspacePath('');
      apiMocks.selectProductWorkspace.mockResolvedValueOnce({
        ok: true,
        created: false,
        workspace: { id: 'w1', label: 'Osmat', path: '/repo/Osmat', gitBranch: 'main' },
      });
      await aux.selectWorkspacePath('/repo/Osmat');

      expect(toasts).toHaveLength(7);
      expect(toasts[2]).toContain('my-lint-skill');
      expect(toasts[6]).toContain('Osmat (main)');
      if (locale === 'en') {
        for (const msg of toasts) expect(msg).not.toMatch(CJK_RE);
      } else {
        for (const msg of toasts) expect(msg).toMatch(CJK_RE);
      }
    }
  });

  it('localizes useProductStore checkpoint rollback and settings save toasts in EN and ZH', async () => {
    for (const locale of ['en', 'zh'] as const) {
      setDocumentLang(locale === 'en' ? 'en' : 'zh-CN');
      vi.stubGlobal('window', {
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({ matches: false }),
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        requestAnimationFrame: () => 1,
      });

      const h = createHookHarness();
      const store = renderWithHarness(h, () => useProductStore());

      apiMocks.rollbackProductCheckpoint.mockResolvedValueOnce({
        ok: true,
        checkpoint: { checkpointId: 'cp-1', filePath: 'apps/web/src/App.tsx' },
      });
      await store.rollbackCheckpoint('cp-1');

      apiMocks.rollbackProductCheckpoint.mockResolvedValueOnce({ ok: false });
      await store.rollbackCheckpoint('cp-2');

      const afterRollback = renderWithHarness(h, () => useProductStore()).toasts.map((t) => t.message);
      expect(afterRollback).toHaveLength(2);
      expect(afterRollback[0]).toContain('apps/web/src/App.tsx');

      apiMocks.updateProductSettings.mockResolvedValueOnce({ ok: true, settings: store.settings });
      await store.updateSettings({ defaultExecutionPlane: 'server' });

      apiMocks.updateProductSettings.mockResolvedValueOnce({ ok: false, settings: store.settings });
      await store.updateSettings({ defaultExecutionPlane: 'server' });

      const afterSettings = renderWithHarness(h, () => useProductStore()).toasts.map((t) => t.message);
      const allMessages = [...afterRollback, ...afterSettings];
      expect(afterSettings.length).toBeGreaterThanOrEqual(2);
      if (locale === 'en') {
        for (const msg of allMessages) expect(msg).not.toMatch(CJK_RE);
        expect(afterSettings).toContain('Settings saved');
      } else {
        for (const msg of allMessages) expect(msg).toMatch(CJK_RE);
        expect(afterSettings).toContain('设置已保存');
      }
    }
  });

  it('localizes ContextWorkspaceFilesPanel remote errors and file quote toast in EN and ZH', async () => {
    for (const locale of ['en', 'zh'] as const) {
      mockI18nLocale = locale;
      const toasts: string[] = [];

      // 1. Disconnected remote session directory error
      const h1 = createHookHarness();
      const store1 = {
        selectedWorkspacePath: '',
        listWorkspaceTree: vi.fn(),
        readWorkspaceFile: vi.fn(),
        addQuote: vi.fn(),
        pushToast: (m: string) => toasts.push(m),
        rightSidebarOpen: true,
        rightSidebarTab: 'files',
        settingsOpen: false,
      } as unknown as OsmatProductStore;
      const renderDisconnected = () =>
        renderWithHarness(h1, () =>
          ContextWorkspaceFilesPanel({
            store: store1,
            remote: { runnerId: '', hubSessionId: '' } as never,
            workspaceName: 'Remote',
          }),
        );
      renderDisconnected();
      flushEffects(h1);
      await flushMicrotasks();
      const tree1 = renderDisconnected();
      const alertP = collectElements(tree1, (el) => el.type === 'p')[0];
      const disconnectedMsg = collectText(alertP);

      // 2. Local file preview + quote toast preserving exact file path
      const h2 = createHookHarness();
      const store2 = {
        selectedWorkspacePath: '/repo/osmat',
        listWorkspaceTree: vi.fn(async () => [
          { name: 'README.md', path: 'docs/README.md', isDir: false, sizeBytes: 128 },
        ]),
        readWorkspaceFile: vi.fn(async (path: string) => ({
          ok: true,
          path,
          content: '# Hello',
          truncated: false,
        })),
        addQuote: vi.fn(),
        pushToast: (m: string) => toasts.push(m),
        rightSidebarOpen: true,
        rightSidebarTab: 'files',
        settingsOpen: false,
      } as unknown as OsmatProductStore;
      const renderLocal = () =>
        renderWithHarness(h2, () => ContextWorkspaceFilesPanel({ store: store2 }));
      renderLocal();
      flushEffects(h2);
      await flushMicrotasks();
      let tree2 = renderLocal();
      const fileTrigger = collectElements(
        tree2,
        (el) => el.type === 'button' && el.props.className === 'ctx-file-trigger',
      )[0];
      await (fileTrigger!.props.onClick as () => Promise<void>)();
      tree2 = renderLocal();
      const expectedQuoteLabel = locale === 'en' ? 'Quote in chat' : '引用到对话';
      const quoteBtn = collectElements(
        tree2,
        (el) => el.type === 'button' && collectText(el).includes(expectedQuoteLabel),
      )[0];
      expect(quoteBtn).toBeDefined();
      (quoteBtn!.props.onClick as () => void)();

      expect(toasts).toHaveLength(1);
      expect(toasts[0]).toContain('docs/README.md');
      if (locale === 'en') {
        expect(disconnectedMsg).toBe('Remote session is not connected');
        expect(disconnectedMsg).not.toMatch(CJK_RE);
        expect(toasts[0]).toBe('Quoted docs/README.md');
        expect(toasts[0]).not.toMatch(CJK_RE);
      } else {
        expect(disconnectedMsg).toBe('远端会话尚未连接');
        expect(toasts[0]).toBe('已引用 docs/README.md');
      }
    }
  });

  it('localizes productRunDisconnectReconciler background-running and connection-interrupted toasts in EN and ZH', async () => {
    for (const locale of ['en', 'zh'] as const) {
      setDocumentLang(locale === 'en' ? 'en' : 'zh-CN');
      const toasts: string[] = [];
      const appendedErrors: string[] = [];
      const baseParams = () => ({
        connectionMode: 'server-hub' as const,
        baseUrl: 'http://127.0.0.1:4310',
        sessionId: 'sess-1',
        runIds: ['run-1'],
        myEpoch: 1,
        runEpochRef: { current: 1 },
        manualAbortedRef: { current: false },
        deletedSessionIdsRef: { current: new Set<string>() },
        signal: new AbortController().signal,
        sawTerminal: false,
        processor: {
          cancelPendingDelta: vi.fn(),
          finalizeTail: vi.fn(),
          appendErrorTextIfEmpty: (msg: string) => appendedErrors.push(msg),
        },
        streamingRunRef: { current: null },
        runAbortRef: { current: null },
        setStreamingRun: vi.fn(),
        upsertApproval: vi.fn(),
        clearRunApproval: vi.fn(),
        pushToast: (msg: string) => toasts.push(msg),
      });

      apiMocks.fetchActiveProductRuns.mockResolvedValueOnce([
        { runId: 'run-1', sessionId: 'sess-1', finished: false, startedAt: '2026-12-25T00:00:00Z' },
      ]);
      const bgRes = await reconcileDetachedRunDisconnect(baseParams());
      expect(bgRes.keepActiveState).toBe(true);

      apiMocks.fetchActiveProductRuns.mockResolvedValueOnce([]);
      const errRes = await reconcileDetachedRunDisconnect({
        ...baseParams(),
        streamError: new Error('ECONNRESET'),
      });
      expect(errRes.keepActiveState).toBe(false);

      expect(toasts).toHaveLength(2);
      expect(appendedErrors).toEqual([toasts[1]]);
      expect(toasts[1]).toContain('ECONNRESET');
      if (locale === 'en') {
        expect(toasts[0]).not.toMatch(CJK_RE);
        expect(toasts[1]).toBe('Connection interrupted: ECONNRESET');
      } else {
        expect(toasts[0]).toMatch(CJK_RE);
        expect(toasts[1]).toBe('连接中断：ECONNRESET');
      }
    }
  });
});
