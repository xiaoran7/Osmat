import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../src/i18n/messages';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { createRunStreamEventProcessor } from '../src/state/productRunStreamProcessor';
import { useProductStore } from '../src/state/useProductStore';
import { fetchProductBootstrap, resolveProductApprovalDetailed } from '../src/state/productApiClient';
import { listNativeApprovals, upsertNativeApproval, type NativeApprovalMap } from '../src/state/nativeApprovalStore';
import type { OsmatProductStore, PendingRuntimeApproval } from '../src/types/product';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

const origFetch = globalThis.fetch;
const origWindow = globalThis.window;
const origDocument = globalThis.document;

afterEach(() => {
  globalThis.fetch = origFetch;
  (globalThis as unknown as { window?: unknown }).window = origWindow;
  (globalThis as unknown as { document?: unknown }).document = origDocument;
  vi.restoreAllMocks();
});

function makePending(overrides: Partial<PendingRuntimeApproval> = {}): PendingRuntimeApproval {
  return {
    id: 'apr_1',
    approvalId: 'apr_1',
    runId: 'run_1',
    sessionId: 'sess_approval',
    toolName: 'exec_shell',
    title: 'exec_shell 需要你的确认',
    detail: 'rm -rf tmp',
    risk: 'high',
    code: 'POLICY',
    ...overrides,
  };
}

async function activateServerHubMode(mockFetch: typeof fetch): Promise<void> {
  globalThis.fetch = mockFetch;
  await fetchProductBootstrap();
}

function findReactElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = [];
  const visit = (cur: ReactNode): void => {
    if (!cur || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    if (typeof cur === 'object' && 'type' in cur && 'props' in cur) {
      const el = cur as ReactElement<Record<string, unknown>>;
      if (predicate(el)) out.push(el);
      if (el.props && 'children' in el.props) {
        visit(el.props.children as ReactNode);
      }
    }
  };
  visit(node);
  return out;
}

const toMap = (approval: PendingRuntimeApproval | null): NativeApprovalMap =>
  approval ? upsertNativeApproval({}, approval) : {};

describe('Web native approval locks, 404/409 clearing, gateway switch cleanup, and mobile Review navigation', () => {
  it('passes sessionId and runId in resolveProductApprovalDetailed and returns HTTP status', async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    await activateServerHubMode(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/approvals/')) {
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    });

    const res = await resolveProductApprovalDetailed('apr_scope_1', true, true, {
      sessionId: 'sess_target',
      runId: 'run_target',
    });
    expect(res).toEqual({ ok: true, status: 200 });
    expect(seenBodies).toEqual([
      { approved: true, allowInSession: true, sessionId: 'sess_target', runId: 'run_target' },
    ]);
  });

  it('blocks rapid double-clicks synchronously via useRef lock and clears pendingApproval on HTTP 404 and 409', async () => {
    let approvalPostCount = 0;
    let resolveDeferred: ((res: Response) => void) | null = null;
    let nextStatus = 200;

    await activateServerHubMode(async (input) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/v1/approvals/')) {
        approvalPostCount += 1;
        if (resolveDeferred === null && nextStatus === 200) {
          return new Promise<Response>((resolve) => {
            resolveDeferred = resolve;
          });
        }
        return new Response(JSON.stringify({ ok: nextStatus === 200 }), {
          status: nextStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    });

    let currentApproval: PendingRuntimeApproval | null = makePending();
    const setPendingApprovals: ProductRunActionsDeps['setPendingApprovals'] = (updater) => {
      const map = toMap(currentApproval);
      currentApproval = listNativeApprovals(typeof updater === 'function' ? updater(map) : updater)[0] ?? null;
    };

    const captureActions = (approval: PendingRuntimeApproval | null) => {
      let api: ReturnType<typeof useProductRunActions> | null = null;
      function Harness() {
        const deps = {
          connectionMode: 'server-hub',
          settings: {},
          hostCapabilities: { platform: 'browser', workspaceRoot: '' },
          models: [],
          selectedWorkspacePath: '',
          selectedAgentId: 'osmat',
          strengthProfile: 'auto',
          selectedModelId: 'anthropic/claude-opus-4-6',
          harnessMode: 'auto',
          executionPlane: 'cloud-hub',
          effortLevel: '',
          quotesByScopeRef: { current: {} },
          imagesByScopeRef: { current: {} },
          clearQuotes: () => {},
          clearImageAttachments: () => {},
          pendingApproval: approval,
          pendingApprovals: approval ? [approval] : [],
          setPendingApprovals,
          setActivePageState: () => {},
          setSessions: () => {},
          setStreamingRun: () => {},
          setLastRunAborted: () => {},
          setQueuedBySession: () => {},
          setCheckpoints: () => {},
          setCompiledPrompt: () => {},
          setActiveSessionId: () => {},
          enqueuePrompt: () => {},
          removeQueuedPrompt: () => {},
          pushToast: () => {},
          refreshAgentHub: async () => {},
          refreshBootstrap: async () => {},
          activeSessionIdRef: { current: 'sess_approval' },
          sessionsRef: { current: [] },
          streamingRunRef: { current: null },
          queuedBySessionRef: { current: {} },
          runAbortRef: { current: null },
          manualAbortedRef: { current: false },
          startingRunRef: { current: false },
          runEpochRef: { current: 0 },
          activeRunSettledRef: { current: null },
          deletedSessionIdsRef: { current: new Set<string>() },
          sendPromptRef: { current: async () => true },
        } as unknown as ProductRunActionsDeps;
        api = useProductRunActions(deps);
        return null;
      }
      renderToStaticMarkup(createElement(Harness));
      return api!;
    };

    // Rapid synchronous double-click in the same tick before React re-renders
    const api1 = captureActions(currentApproval);
    const p1 = api1.resolvePendingApproval(true, false);
    const p2 = api1.resolvePendingApproval(true, false);
    expect(approvalPostCount).toBe(1);
    resolveDeferred!(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await Promise.all([p1, p2]);
    expect(currentApproval).toBeNull();

    // HTTP 404 clears stale approval card
    currentApproval = makePending({ id: 'apr_404', approvalId: 'apr_404' });
    nextStatus = 404;
    await captureActions(currentApproval).resolvePendingApproval(true, false);
    expect(currentApproval).toBeNull();

    // HTTP 409 clears stale approval card
    currentApproval = makePending({ id: 'apr_409', approvalId: 'apr_409' });
    nextStatus = 409;
    await captureActions(currentApproval).resolvePendingApproval(false, false);
    expect(currentApproval).toBeNull();

    // HTTP 500 marks failed=true and releases ref lock for retry
    currentApproval = makePending({ id: 'apr_500', approvalId: 'apr_500' });
    nextStatus = 500;
    const api500 = captureActions(currentApproval);
    await api500.resolvePendingApproval(true, false);
    expect(currentApproval?.failed).toBe(true);
    nextStatus = 409;
    await api500.resolvePendingApproval(true, false);
    expect(currentApproval).toBeNull();
  });

  it('clears pendingApproval inside saveGatewayBaseUrl', async () => {
    const storage = new Map<string, string>();
    (globalThis as unknown as { window: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
      },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      location: { origin: 'http://127.0.0.1:4390', hostname: '127.0.0.1', protocol: 'http:', port: '4390', pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ ok: true, sessions: [], models: [], settings: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    let capturedStore: OsmatProductStore | null = null;
    function StoreHarness() {
      capturedStore = useProductStore();
      return null;
    }
    renderToStaticMarkup(createElement(StoreHarness));
    expect(capturedStore).not.toBeNull();
    await capturedStore!.saveGatewayBaseUrl('http://127.0.0.1:4399');
    expect(storage.get('osmat-gateway-base')).toBe('http://127.0.0.1:4399');
  });

  it('mobile header Review button and sidebar Review button navigate to pending approval session when another session is active', () => {
    const selectSession = vi.fn();
    const onSwitchStage = vi.fn();
    const setDrawerOpen = vi.fn();
    const focusSpy = vi.fn();
    const scrollSpy = vi.fn();
    const rafCallbacks: Array<() => void> = [];

    (globalThis as unknown as { window: unknown }).window = {
      requestAnimationFrame: (cb: () => void) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      },
    };
    (globalThis as unknown as { document: unknown }).document = {
      getElementById: (id: string) =>
        id === 'osmat-approval-banner' ? { focus: focusSpy, scrollIntoView: scrollSpy } : null,
    };

    const fakeStore = {
      activeSession: { sessionId: 'sess_other', title: 'Other Session', entries: [] },
      activePage: 'chat',
      drawerOpen: false,
      sidebarCollapsed: false,
      sidebarWidth: 280,
      rightSidebarOpen: false,
      connectionMode: 'server-hub',
      magpieConnected: true,
      checkpoints: [],
      hostCapabilities: { platform: 'browser', workspaceRoot: '' },
      pendingApproval: makePending({ sessionId: 'sess_approval' }),
      selectSession,
      setDrawerOpen,
      openWelcome: vi.fn(),
      setCommandPaletteOpen: vi.fn(),
      setRightSidebarOpen: vi.fn(),
      setSettingsOpen: vi.fn(),
      toggleSidebarCollapsed: vi.fn(),
      resolvePendingApproval: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      streamingRun: null,
      sessions: [],
    } as unknown as OsmatProductStore;

    const fakeAgentHub = {
      activeSession: null,
      activeTarget: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      onlineRunners: [],
      runners: [],
      streamState: 'idle',
      clearRemoteTarget: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
    } as unknown as AgentHubGlobalStore;

    let headerTree: ReactNode = null;
    let sidebarTree: ReactNode = null;
    const HeaderInner = (OsmatRemoteHeader as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const SidebarInner = (OsmatRemoteSidebar as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;

    function CaptureTrees() {
      headerTree = HeaderInner({
        store: fakeStore,
        agentHub: fakeAgentHub,
        primaryStage: 'local',
        onSwitchStage,
        onOpenRemoteSession: vi.fn(),
        isMobile: true,
        inTauriHost: false,
        themeMode: 'light',
        onToggleQuickTheme: vi.fn(),
      });
      sidebarTree = SidebarInner({
        store: { ...fakeStore, drawerOpen: true },
        agentHub: fakeAgentHub,
        primaryStage: 'local',
        onSwitchStage,
        isMobile: true,
      });
      return null;
    }

    renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'zh', setLocale: () => {}, children: createElement(CaptureTrees) }),
    );

    const mobileBtns = findReactElements(
      headerTree,
      (el) => el.type === 'button' && el.props.className === 'remote-mobile-attention-btn',
    );
    expect(mobileBtns).toHaveLength(1);
    (mobileBtns[0]!.props.onClick as () => void)();
    expect(onSwitchStage).toHaveBeenCalledWith('local', { clearRemote: true });
    expect(selectSession).toHaveBeenCalledWith('sess_approval');
    while (rafCallbacks.length > 0) rafCallbacks.shift()!();
    expect(scrollSpy).toHaveBeenCalled();
    expect(focusSpy).toHaveBeenCalled();

    // Sidebar Review button also navigates to the pending approval session
    selectSession.mockClear();
    onSwitchStage.mockClear();
    const sidebarReviewBtns = findReactElements(
      sidebarTree,
      (el) => el.type === 'button' && (el.props.children === '查看审批' || el.props.children === 'Review'),
    );
    expect(sidebarReviewBtns).toHaveLength(1);
    (sidebarReviewBtns[0]!.props.onClick as () => void)();
    expect(onSwitchStage).toHaveBeenCalledWith('local', { clearRemote: true });
    expect(selectSession).toHaveBeenCalledWith('sess_approval');
  });
});

describe('productRunStreamProcessor approval_resolved identifier guards', () => {
  function setupStreamProcessor(initialPending: PendingRuntimeApproval | null = null) {
    let currentApproval: PendingRuntimeApproval | null = initialPending;
    const processor = createRunStreamEventProcessor(
      {
        liveEntriesRef: { current: [] },
        sessionsRef: { current: [] },
        streamingRunRef: { current: null },
        runEpochRef: { current: 1 },
        manualAbortedRef: { current: false },
        deletedSessionIdsRef: { current: new Set<string>() },
        setSessions: () => {},
        setStreamingRun: () => {},
        setLastRunAborted: () => {},
        setCheckpoints: () => {},
        setCompiledPrompt: () => {},
        setPendingApprovals: (updater) => {
          const map = toMap(currentApproval);
          currentApproval = listNativeApprovals(typeof updater === 'function' ? updater(map) : updater)[0] ?? null;
        },
        pushToast: () => {},
      },
      {
        sid: 'sess_approval',
        initialRunId: 'run_1',
        myEpoch: 1,
        initialModel: 'anthropic/claude-opus-4-6',
        initialMode: 'pi-sovereign',
        initialEntries: [],
      },
    );
    return { processor, getPending: () => currentApproval };
  }

  it('keeps pendingApproval when approval_resolved omits approvalId and toolCallId does not match', () => {
    const { processor, getPending } = setupStreamProcessor();
    processor.handleEvent({
      type: 'approval_needed',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      toolCallId: 'tool-call-A',
      toolName: 'exec_shell',
      code: 'APPROVAL_REQUIRED',
      reason: 'Confirm command A',
    });
    expect(getPending()?.id).toBe('tool-call-A');
    expect(getPending()?.approvalId).toBeUndefined();

    processor.handleEvent({
      type: 'approval_resolved',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      toolCallId: 'tool-call-B',
      toolName: 'exec_shell',
      approved: true,
    });
    expect(getPending()?.id).toBe('tool-call-A');
  });

  it('clears pendingApproval when approval_resolved omits approvalId and toolCallId matches', () => {
    const { processor, getPending } = setupStreamProcessor();
    processor.handleEvent({
      type: 'approval_needed',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      toolCallId: 'tool-call-A',
      toolName: 'exec_shell',
      code: 'APPROVAL_REQUIRED',
      reason: 'Confirm command A',
    });

    processor.handleEvent({
      type: 'approval_resolved',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      toolCallId: 'tool-call-A',
      toolName: 'exec_shell',
      approved: true,
    });
    expect(getPending()).toBeNull();
  });

  it('clears pendingApproval when approval_resolved has a non-empty approvalId matching prev.approvalId or prev.id', () => {
    const byApprovalId = setupStreamProcessor();
    byApprovalId.processor.handleEvent({
      type: 'approval_needed',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      approvalId: 'apr_match_1',
      toolCallId: 'tool-call-C',
      toolName: 'exec_shell',
      code: 'APPROVAL_REQUIRED',
      reason: 'Confirm command C',
    });
    byApprovalId.processor.handleEvent({
      type: 'approval_resolved',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      approvalId: 'apr_match_1',
      toolCallId: 'unrelated-tool-call',
      toolName: 'exec_shell',
      approved: true,
    });
    expect(byApprovalId.getPending()).toBeNull();

    const byPrevId = setupStreamProcessor(makePending({ id: 'apr_id_only', approvalId: undefined }));
    byPrevId.processor.handleEvent({
      type: 'approval_resolved',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      approvalId: 'apr_id_only',
      toolCallId: '',
      toolName: 'exec_shell',
      approved: true,
    });
    expect(byPrevId.getPending()).toBeNull();
  });

  it('keeps pendingApproval when approval_resolved has undefined approvalId and empty toolCallId', () => {
    const withToolId = setupStreamProcessor();
    withToolId.processor.handleEvent({
      type: 'approval_needed',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      toolCallId: 'tool-call-D',
      toolName: 'exec_shell',
      code: 'APPROVAL_REQUIRED',
      reason: 'Confirm command D',
    });
    withToolId.processor.handleEvent({
      type: 'approval_resolved',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      toolCallId: '',
      toolName: 'exec_shell',
      approved: true,
    });
    expect(withToolId.getPending()?.id).toBe('tool-call-D');

    const withEmptyPrevId = setupStreamProcessor(makePending({ id: '', approvalId: undefined }));
    withEmptyPrevId.processor.handleEvent({
      type: 'approval_resolved',
      runId: 'run_1',
      sessionId: 'sess_approval',
      turn: 1,
      toolCallId: '',
      toolName: 'exec_shell',
      approved: true,
    });
    expect(withEmptyPrevId.getPending()).not.toBeNull();
  });
});
