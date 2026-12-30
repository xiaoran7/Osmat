/**
 * Behavioral regression tests for composite-keyed native approval banner,
 * sequential keyboard focus handoff, exact per-session pending counts,
 * and cross-stage sidebar Review focus handoff.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { ComposerApprovalBanner } from '../src/components/ComposerAuxiliaryBars';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { SidebarSessionRow } from '../src/components/SidebarSessionRow';
import { I18nProvider, type OsmatLocale } from '../src/i18n/messages';
import { combineConversations } from '../src/lib/conversationList';
import {
  countNativeApprovalsBySession,
  countSessionNativeApprovals,
  nativeApprovalKey,
  selectSessionNativeApproval,
  setReviewedNativeApprovalKey,
} from '../src/state/nativeApprovalStore';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore, PendingRuntimeApproval } from '../src/types/product';
import {
  findRemoteInterventionCard,
  focusRemoteInterventionCard,
  handoffInterventionFocus,
  INTERVENTION_ATTR,
  INTERVENTION_KEY_ATTR,
  scheduleRemoteInterventionFocus,
} from '../src/utils/interventionFocus';

function makeApproval(overrides: Partial<PendingRuntimeApproval> = {}): PendingRuntimeApproval {
  return {
    id: 'tc_shared',
    runId: 'run_1',
    sessionId: 'sess_1',
    toolName: 'exec_shell',
    title: 'exec_shell 需要你的确认',
    detail: 'Run verification command',
    risk: 'high',
    ...overrides,
  };
}

function makeSession(sessionId: string, title: string): PersistentChatSession {
  return {
    sessionId,
    title,
    agentId: 'osmat',
    modelId: 'anthropic/claude-opus-4-6',
    harnessMode: 'auto',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-24T00:00:00Z',
    updatedAt: '2026-12-24T00:00:00Z',
    pinned: false,
    archived: false,
    workspaceLabel: 'workspace',
    todos: [],
    entries: [],
  };
}

function findReactElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return out;
  if (Array.isArray(node)) {
    for (const child of node) findReactElements(child, predicate, out);
    return out;
  }
  if (isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) out.push(node);
    findReactElements(node.props.children as ReactNode, predicate, out);
  }
  return out;
}

function escapeAttr(value: string): string {
  return value.replaceAll('"', '&quot;');
}

function createMockStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activeSession: makeSession('sess_1', 'Build Release Pipeline'),
    sessions: [
      makeSession('sess_1', 'Build Release Pipeline'),
      makeSession('sess_2', 'Fix Database Migration'),
    ],
    pendingApproval: null,
    pendingApprovals: [],
    streamingRun: null,
    streamingSessionId: null,
    connectionMode: 'server-hub',
    magpieConnected: false,
    drawerOpen: false,
    sidebarCollapsed: false,
    sidebarWidth: 280,
    settingsOpen: false,
    commandPaletteOpen: false,
    rightSidebarOpen: false,
    quotes: [],
    queuedPrompt: null,
    queuedPrompts: [],
    commands: [],
    agents: [{ id: 'osmat', label: 'Osmat', available: true }],
    models: [],
    workspaces: [],
    selectedAgentId: 'osmat',
    selectedModelId: 'anthropic/claude-opus-4-6',
    selectedWorkspacePath: '/workspace',
    harnessMode: 'auto',
    strengthProfile: 'auto',
    effortLevel: '',
    settings: {},
    hostCapabilities: { platform: 'browser', workspaceRoot: '/workspace' },
    selectSession: vi.fn(),
    openWelcome: vi.fn(),
    setDrawerOpen: vi.fn(),
    toggleSidebarCollapsed: vi.fn(),
    setSidebarWidth: vi.fn(),
    setCommandPaletteOpen: vi.fn(),
    setSettingsOpen: vi.fn(),
    resolvePendingApproval: vi.fn(async () => {}),
    refreshBootstrap: vi.fn(async () => {}),
    setComposerText: vi.fn(),
    sendPrompt: vi.fn(async () => true),
    steerActiveRun: vi.fn(async () => {}),
    enqueuePrompt: vi.fn(),
    removeQuote: vi.fn(),
    clearQuotes: vi.fn(),
    getImageAttachments: () => [],
    clearImageAttachments: vi.fn(),
    pushToast: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function createMockAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
  return {
    activeSession: null,
    activeRunner: null,
    activeTarget: null,
    allPendingApprovals: [],
    allPendingQuestions: [],
    onlineRunners: [],
    runners: [],
    sessions: [],
    streamState: 'idle',
    gatewayPhase: 'idle',
    endpointKey: 'local',
    clearRemoteTarget: vi.fn(),
    refreshSnapshot: vi.fn(async () => {}),
    pendingCountForSession: () => 0,
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

function renderComposerTree(params: {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  collapsed?: boolean;
  locale?: OsmatLocale;
}) {
  const ComposerInner = (OsmatRemoteComposer as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
  let captured: ReactNode = null;
  function Capture() {
    captured = ComposerInner({
      store: params.store,
      agentHub: params.agentHub ?? createMockAgentHub(),
      isMobile: false,
      collapsed: params.collapsed ?? false,
      stageVisible: true,
    });
    return null;
  }
  renderToStaticMarkup(
    createElement(I18nProvider, {
      locale: params.locale ?? 'en',
      setLocale: () => {},
      children: createElement(Capture),
    }),
  );
  return captured;
}

function renderSidebarTree(params: {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  primaryStage?: 'local' | 'remote';
  isMobile?: boolean;
  locale?: OsmatLocale;
  onSwitchStage?: (next: 'local' | 'remote', opts?: { clearRemote?: boolean }) => void;
}) {
  const SidebarInner = (OsmatRemoteSidebar as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
  let captured: ReactNode = null;
  const onSwitchStage = params.onSwitchStage ?? vi.fn();
  function Capture() {
    captured = SidebarInner({
      store: params.store,
      agentHub: params.agentHub ?? createMockAgentHub(),
      primaryStage: params.primaryStage ?? 'local',
      onSwitchStage,
      isMobile: params.isMobile ?? false,
    });
    return null;
  }
  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      locale: params.locale ?? 'en',
      setLocale: () => {},
      children: createElement(Capture),
    }),
  );
  return { tree: captured, html, onSwitchStage };
}

afterEach(() => {
  setReviewedNativeApprovalKey(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('native approval banner keying and sequential keyboard focus handoff', () => {
  it('keys ComposerApprovalBanner on composite nativeApprovalKey in both expanded and collapsed modes and resets focus across N=20 sequential trials', () => {
    let safeFocusResets = 0;
    let accidentalApprovals = 0;

    for (let i = 0; i < 20; i += 1) {
      const first = makeApproval({ id: 'tc_shared', runId: `run_${i}_a`, sessionId: 'sess_1', toolName: 'exec_shell' });
      const second = makeApproval({ id: 'tc_shared', runId: `run_${i}_b`, sessionId: 'sess_1', toolName: 'file_write' });
      const firstKey = nativeApprovalKey(first);
      const secondKey = nativeApprovalKey(second);
      expect(firstKey).not.toBe(secondKey);

      const firstHtml = renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: 'en',
          setLocale: () => {},
          children: createElement(ComposerApprovalBanner, {
            approval: first,
            queueCount: 2,
            onResolve: () => {},
          }),
        }),
      );

      expect(firstHtml).toContain('id="osmat-approval-banner"');
      expect(firstHtml).toContain('tabindex="-1"');
      expect(firstHtml).toContain(`${INTERVENTION_ATTR}="native-approval"`);
      expect(firstHtml).toContain(`${INTERVENTION_KEY_ATTR}="${escapeAttr(firstKey)}"`);
      expect(firstHtml).toContain('data-approval-queue-count="2"');
      expect(firstHtml).toContain('2 pending');

      const collapsed = i % 2 === 1;
      const treeBefore = renderComposerTree({
        store: createMockStore({ pendingApproval: first, pendingApprovals: [first, second] }),
        collapsed,
      });
      const treeAfter = renderComposerTree({
        store: createMockStore({ pendingApproval: second, pendingApprovals: [second] }),
        collapsed,
      });

      const bannerBefore = findReactElements(treeBefore, (el) => el.type === ComposerApprovalBanner)[0];
      const bannerAfter = findReactElements(treeAfter, (el) => el.type === ComposerApprovalBanner)[0];
      expect(bannerBefore?.key).toBe(firstKey);
      expect(bannerBefore?.props.queueCount).toBe(2);
      expect(bannerAfter?.key).toBe(secondKey);
      expect(bannerAfter?.props.queueCount).toBe(1);
      expect(bannerBefore?.key).not.toBe(bannerAfter?.key);

      // Because React key changed, the previous Approve button unmounts (isConnected = false)
      // and handoffInterventionFocus moves focus to the newly mounted #osmat-approval-banner.
      const detachedApproveBtn = { isConnected: false, tagName: 'BUTTON' } as unknown as HTMLElement;
      const bodyEl = { isConnected: true, tagName: 'BODY' } as unknown as HTMLElement;
      let activeElement: Element = detachedApproveBtn;
      const nextBannerEl = {
        id: 'osmat-approval-banner',
        tabIndex: -1,
        isConnected: true,
        focus: vi.fn(() => {
          activeElement = nextBannerEl as unknown as Element;
        }),
      } as unknown as HTMLElement & { focus: ReturnType<typeof vi.fn> };

      const container = {
        querySelector: (selector: string) => (selector === `[${INTERVENTION_ATTR}]` ? nextBannerEl : null),
      } as unknown as ParentNode;

      const movedTo = handoffInterventionFocus({
        container,
        fallbackTarget: null,
        hadInterventionFocus: true,
        doc: { activeElement, body: bodyEl },
      });

      expect(movedTo).toBe('intervention');
      expect(nextBannerEl.focus).toHaveBeenCalledWith({ preventScroll: true });
      if (activeElement === (nextBannerEl as unknown as Element)) {
        safeFocusResets += 1;
      }
      // Pressing Enter or Space on the container (tabIndex=-1, not a button) does not trigger approval.
      const isFocusedOnActionButton = (activeElement as { tagName?: string }).tagName === 'BUTTON';
      if (isFocusedOnActionButton) {
        accidentalApprovals += 1;
      }
    }

    expect(safeFocusResets).toBe(20);
    expect(accidentalApprovals).toBe(0);
  });

  it('hides queueCount badge when <= 1 and shows localized tabular-nums badge when > 1', () => {
    const approval = makeApproval();
    const singleHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'zh',
        setLocale: () => {},
        children: createElement(ComposerApprovalBanner, { approval, queueCount: 1, onResolve: () => {} }),
      }),
    );
    expect(singleHtml).not.toContain('data-approval-queue-count');

    const multiZhHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'zh',
        setLocale: () => {},
        children: createElement(ComposerApprovalBanner, { approval, queueCount: 3, onResolve: () => {} }),
      }),
    );
    expect(multiZhHtml).toContain('class="pill tabular"');
    expect(multiZhHtml).toContain('data-approval-queue-count="3"');
    expect(multiZhHtml).toContain('3 项待审批');
  });
});

describe('per-session native approval counts and combineConversations', () => {
  it('computes exact per-session counts across N=20 multi-approval runs and preserves backward compatibility', () => {
    const sessA = makeSession('sess_a', 'Session A');
    const sessB = makeSession('sess_b', 'Session B');
    const sessC = makeSession('sess_c', 'Session C');

    let exactCountMatches = 0;
    for (let i = 0; i < 20; i += 1) {
      const countA = (i % 4) + 2; // 2..5
      const countB = (i % 3) + 1; // 1..3
      const approvals: PendingRuntimeApproval[] = [
        ...Array.from({ length: countA }, (_, idx) =>
          makeApproval({ id: `apr_a_${idx}`, runId: `run_a_${idx}`, sessionId: 'sess_a' }),
        ),
        ...Array.from({ length: countB }, (_, idx) =>
          makeApproval({ id: `apr_b_${idx}`, runId: `run_b_${idx}`, sessionId: 'sess_b' }),
        ),
      ];

      const countsMap = countNativeApprovalsBySession(approvals);
      expect(countsMap.get('sess_a')).toBe(countA);
      expect(countsMap.get('sess_b')).toBe(countB);
      expect(countSessionNativeApprovals(approvals, 'sess_a')).toBe(countA);
      expect(countSessionNativeApprovals(approvals, 'sess_b')).toBe(countB);
      expect(countSessionNativeApprovals(approvals, 'sess_c')).toBe(0);

      const combined = combineConversations([sessA, sessB, sessC], [], undefined, undefined, countsMap, true);
      const rowA = combined.find((item) => item.key === 'local:sess_a');
      const rowB = combined.find((item) => item.key === 'local:sess_b');
      const rowC = combined.find((item) => item.key === 'local:sess_c');

      if (rowA?.pendingCount === countA && rowB?.pendingCount === countB && rowC?.pendingCount === 0) {
        exactCountMatches += 1;
      }
      expect(rowA?.status.badgeKind).toBe('waiting');
      expect(rowB?.status.badgeKind).toBe('waiting');
      expect(rowC?.status.badgeKind).not.toBe('waiting');
    }
    expect(exactCountMatches).toBe(20);

    // Backward compatibility: string, ReadonlySet<string>, and undefined
    const byString = combineConversations([sessA, sessB], [], undefined, undefined, 'sess_a', true);
    expect(byString.find((item) => item.key === 'local:sess_a')?.pendingCount).toBe(1);
    expect(byString.find((item) => item.key === 'local:sess_b')?.pendingCount).toBe(0);

    const bySet = combineConversations([sessA, sessB], [], undefined, undefined, new Set(['sess_b']), true);
    expect(bySet.find((item) => item.key === 'local:sess_a')?.pendingCount).toBe(0);
    expect(bySet.find((item) => item.key === 'local:sess_b')?.pendingCount).toBe(1);

    const byUndef = combineConversations([sessA], [], undefined, undefined, undefined, true);
    expect(byUndef[0]?.pendingCount).toBe(0);
  });

  it('keeps the approval status without a red count or border on the session row', () => {
    const sessA = makeSession('sess_a', 'Session A');
    const sessB = makeSession('sess_b', 'Session B');
    const counts = new Map([['sess_a', 3]]);
    const combined = combineConversations([sessA, sessB], [], undefined, undefined, counts, true);
    const rowA = combined.find((item) => item.key === 'local:sess_a')!;
    const rowB = combined.find((item) => item.key === 'local:sess_b')!;
    const localActions = {
      renameSession: vi.fn(async () => {}),
      togglePinSession: vi.fn(async () => {}),
      exportSessionMarkdown: vi.fn(),
      exportSession: vi.fn(),
      archiveSession: vi.fn(async () => {}),
      deleteSession: vi.fn(async () => {}),
    };
    const renderRow = (item: typeof rowA) =>
      renderToStaticMarkup(
        createElement(I18nProvider, {
          locale: 'en',
          setLocale: () => {},
          children: createElement(SidebarSessionRow, {
            item,
            isSelected: false,
            isChecked: false,
            reconnecting: false,
            isRenaming: false,
            batchMode: false,
            showArchived: false,
            showDeviceTagOnRow: false,
            isEn: true,
            filterPinnedLabel: 'Pinned',
            localActions,
            onOpen: vi.fn(),
            onWarm: vi.fn(),
            onCancelWarm: vi.fn(),
            onToggleArchive: vi.fn(),
            onStartRename: vi.fn(),
            onCloseRename: vi.fn(),
          }),
        }),
      );

    const htmlA = renderRow(rowA);
    expect(rowA.pendingCount).toBe(3);
    expect(htmlA).toContain('ah-tree-badge is-waiting');
    expect(htmlA).not.toContain('has-pending');
    expect(htmlA).not.toContain('ah-tree-pending-dot');

    const htmlB = renderRow(rowB);
    expect(htmlB).not.toContain('ah-tree-badge is-waiting');
  });
});

describe('sidebar native approval session title and remote-stage Review focus handoff', () => {
  it('supports native-approval lookup and scheduled double-rAF focus in interventionFocus', () => {
    const approval = makeApproval({ id: 'tc_shared', runId: 'run_42', sessionId: 'sess_1' });
    const key = nativeApprovalKey(approval);
    const focus = vi.fn();
    const scrollIntoView = vi.fn();
    const bannerEl = { focus, scrollIntoView } as unknown as HTMLElement;
    const queries: string[] = [];
    const fakeDoc = {
      querySelector: (selector: string) => {
        queries.push(selector);
        return selector.includes('data-osmat-intervention="native-approval"') && selector.includes('run_42')
          ? bannerEl
          : null;
      },
    } as unknown as Document;

    expect(findRemoteInterventionCard('native-approval', key, fakeDoc)).toBe(bannerEl);
    expect(focusRemoteInterventionCard('native-approval', key, fakeDoc)).toBe(true);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });

    // Keyed native-approval lookup must never fall back to a different approval card.
    const otherFocus = vi.fn();
    const otherBannerEl = { focus: otherFocus, scrollIntoView: vi.fn() } as unknown as HTMLElement;
    const missQueries: string[] = [];
    const strictDoc = {
      querySelector: (selector: string) => {
        missQueries.push(selector);
        if (selector === `[${INTERVENTION_ATTR}="native-approval"]`) return otherBannerEl;
        return null;
      },
    } as unknown as Document;
    expect(findRemoteInterventionCard('native-approval', key, strictDoc)).toBeNull();
    expect(focusRemoteInterventionCard('native-approval', key, strictDoc)).toBe(false);
    expect(missQueries).toHaveLength(2);
    expect(missQueries.every((q) => q.includes(INTERVENTION_KEY_ATTR))).toBe(true);
    expect(otherFocus).not.toHaveBeenCalled();

    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    });

    focus.mockClear();
    scheduleRemoteInterventionFocus('native-approval', key);
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!(16);
    expect(rafQueue).toHaveLength(1);
    expect(focus).not.toHaveBeenCalled();
    rafQueue.shift()!(32);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(queries.some((q) => q.includes('data-osmat-intervention="native-approval"'))).toBe(true);
  });

  it('displays owning session titles, renders Review on remote stages even for activeSession, and focuses #osmat-approval-banner on click', () => {
    const appr1 = makeApproval({ id: 'tc_shared', runId: 'run_1', sessionId: 'sess_1', toolName: 'exec_shell' });
    const appr2 = makeApproval({ id: 'tc_shared', runId: 'run_2', sessionId: 'sess_2', toolName: 'exec_shell' });
    const selectSession = vi.fn();
    const setDrawerOpen = vi.fn();
    const store = createMockStore({
      activeSession: makeSession('sess_1', 'Build Release Pipeline'),
      pendingApproval: appr1,
      pendingApprovals: [appr1, appr2],
      selectSession,
      setDrawerOpen,
    });
    const remoteTargetHub = createMockAgentHub({
      activeTarget: { runnerId: 'runner-1', hubSessionId: 'hub-9' },
    });

    const bannerFocus = vi.fn();
    const fakeDoc = {
      querySelector: (selector: string) =>
        selector.includes('data-osmat-intervention="native-approval"')
          ? ({ focus: bannerFocus, scrollIntoView: vi.fn() } as unknown as HTMLElement)
          : null,
    } as unknown as Document;
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    });

    const { tree, onSwitchStage } = renderSidebarTree({
      store,
      agentHub: remoteTargetHub,
      primaryStage: 'remote',
      isMobile: true,
      locale: 'en',
    });

    const sessionLabels = findReactElements(tree, (el) => el.props.className === 'remote-attention-item-session');
    expect(sessionLabels.map((el) => el.props.children)).toEqual([
      'Build Release Pipeline',
      'Fix Database Migration',
    ]);

    const reviewButtons = findReactElements(
      tree,
      (el) => el.type === 'button' && el.props.children === 'Review',
    );
    // Both cards get Review because user is currently viewing a remote stage!
    expect(reviewButtons).toHaveLength(2);

    (reviewButtons[0]!.props.onClick as () => void)();
    expect(onSwitchStage).toHaveBeenCalledWith('local', { clearRemote: true });
    expect(selectSession).toHaveBeenCalledWith('sess_1');
    expect(setDrawerOpen).toHaveBeenCalledWith(false);

    // Flush double-rAF scheduled focus handoff
    while (rafQueue.length > 0) rafQueue.shift()!(16);
    expect(bannerFocus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('selects and focuses run_2 when clicking Review on the second card of the same session under remote stage, without focusing run_1', () => {
    const apprRun1 = makeApproval({
      id: 'tc_shared',
      runId: 'run_1',
      sessionId: 'sess_1',
      toolName: 'exec_shell',
      title: 'exec_shell 需要你的确认',
      detail: 'Run 1 command',
    });
    const apprRun2 = makeApproval({
      id: 'tc_shared',
      runId: 'run_2',
      sessionId: 'sess_1',
      toolName: 'file_write',
      title: 'file_write 需要你的确认',
      detail: 'Run 2 write',
    });
    const keyRun1 = nativeApprovalKey(apprRun1);
    const keyRun2 = nativeApprovalKey(apprRun2);
    const selectSession = vi.fn();
    const store = createMockStore({
      activeSession: makeSession('sess_1', 'Build Release Pipeline'),
      pendingApproval: apprRun1,
      pendingApprovals: [apprRun1, apprRun2],
      selectSession,
    });
    const remoteTargetHub = createMockAgentHub({
      activeTarget: { runnerId: 'runner-1', hubSessionId: 'hub-9' },
    });

    const run1Focus = vi.fn();
    const run2Focus = vi.fn();
    const run1El = { focus: run1Focus, scrollIntoView: vi.fn() } as unknown as HTMLElement;
    const run2El = { focus: run2Focus, scrollIntoView: vi.fn() } as unknown as HTMLElement;
    let renderedBannerKey = '';
    const queries: string[] = [];
    const fakeDoc = {
      querySelector: (selector: string) => {
        queries.push(selector);
        const activeEl = renderedBannerKey === keyRun2 ? run2El : renderedBannerKey === keyRun1 ? run1El : null;
        if (!activeEl) return null;
        if (selector === `[${INTERVENTION_ATTR}="native-approval"]`) return activeEl;
        if (selector.includes(INTERVENTION_KEY_ATTR)) {
          if (renderedBannerKey === keyRun2 && selector.includes('run_2')) return run2El;
          if (renderedBannerKey === keyRun1 && selector.includes('run_1')) return run1El;
        }
        return null;
      },
    } as unknown as Document;

    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    });

    const { tree, onSwitchStage } = renderSidebarTree({
      store,
      agentHub: remoteTargetHub,
      primaryStage: 'remote',
      locale: 'zh',
    });
    const reviewButtons = findReactElements(
      tree,
      (el) => el.type === 'button' && el.props.children === '查看审批',
    );
    expect(reviewButtons).toHaveLength(2);

    // Click Review on the second card (run_2)
    (reviewButtons[1]!.props.onClick as () => void)();
    expect(onSwitchStage).toHaveBeenCalledWith('local', { clearRemote: true });
    expect(selectSession).toHaveBeenCalledWith('sess_1');

    // Composer now renders run_2 (not queue head run_1) with exact composite key and queueCount=2
    const composerTree = renderComposerTree({ store });
    const banner = findReactElements(composerTree, (el) => el.type === ComposerApprovalBanner)[0];
    expect(banner?.key).toBe(keyRun2);
    expect((banner?.props.approval as PendingRuntimeApproval | undefined)?.runId).toBe('run_2');
    expect(banner?.props.queueCount).toBe(2);
    renderedBannerKey = String(banner?.key ?? '');

    while (rafQueue.length > 0) rafQueue.shift()!(16);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain(INTERVENTION_KEY_ATTR);
    expect(queries[0]).toContain('run_2');
    expect(run2Focus).toHaveBeenCalledTimes(1);
    expect(run2Focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(run1Focus).not.toHaveBeenCalled();

    // On local stage, run_2 is now displayed so only run_1 offers Review
    const localSidebar = renderSidebarTree({ store, primaryStage: 'local', locale: 'zh' });
    const localReviewButtons = findReactElements(
      localSidebar.tree,
      (el) => el.type === 'button' && el.props.children === '查看审批',
    );
    expect(localReviewButtons).toHaveLength(1);
  });

  it('does not fall back to focusing run_1 when the reviewed run_2 approval disappears before focus runs', () => {
    const apprRun1 = makeApproval({ id: 'tc_shared', runId: 'run_1', sessionId: 'sess_1', toolName: 'exec_shell' });
    const apprRun2 = makeApproval({ id: 'tc_shared', runId: 'run_2', sessionId: 'sess_1', toolName: 'file_write' });
    const keyRun1 = nativeApprovalKey(apprRun1);
    const keyRun2 = nativeApprovalKey(apprRun2);

    const storeBefore = createMockStore({
      activeSession: makeSession('sess_1', 'Build Release Pipeline'),
      pendingApproval: apprRun1,
      pendingApprovals: [apprRun1, apprRun2],
    });
    const remoteTargetHub = createMockAgentHub({
      activeTarget: { runnerId: 'runner-1', hubSessionId: 'hub-9' },
    });

    const run1Focus = vi.fn();
    const run1El = { focus: run1Focus, scrollIntoView: vi.fn() } as unknown as HTMLElement;
    const queries: string[] = [];
    const fakeDoc = {
      querySelector: (selector: string) => {
        queries.push(selector);
        // Only run_1 is mounted in DOM after run_2 disappears
        if (selector === `[${INTERVENTION_ATTR}="native-approval"]`) return run1El;
        if (selector.includes(INTERVENTION_KEY_ATTR) && selector.includes('run_1')) return run1El;
        return null;
      },
    } as unknown as Document;

    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    });

    const { tree } = renderSidebarTree({
      store: storeBefore,
      agentHub: remoteTargetHub,
      primaryStage: 'remote',
      locale: 'zh',
    });
    const reviewButtons = findReactElements(
      tree,
      (el) => el.type === 'button' && el.props.children === '查看审批',
    );
    (reviewButtons[1]!.props.onClick as () => void)();

    // run_2 disappears before composer renders / focus executes; only run_1 remains
    const storeAfterDisappear = createMockStore({
      activeSession: makeSession('sess_1', 'Build Release Pipeline'),
      pendingApproval: apprRun1,
      pendingApprovals: [apprRun1],
    });
    expect(selectSessionNativeApproval([apprRun1], 'sess_1', apprRun1, keyRun2)?.runId).toBe('run_1');
    const composerTree = renderComposerTree({ store: storeAfterDisappear });
    const banner = findReactElements(composerTree, (el) => el.type === ComposerApprovalBanner)[0];
    expect(banner?.key).toBe(keyRun1);

    // Flushing double-rAF queries ONLY for run_2 with exact key and never focuses run_1
    while (rafQueue.length > 0) rafQueue.shift()!(16);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain(INTERVENTION_KEY_ATTR);
    expect(queries[0]).toContain('run_2');
    expect(run1Focus).not.toHaveBeenCalled();
  });
});
