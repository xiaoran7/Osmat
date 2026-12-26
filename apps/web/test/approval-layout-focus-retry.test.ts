/**
 * Behavioral regression tests for approval/question pending retry cooldown,
 * intervention focus handoff, and localized remote approval banner focus.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import { AgentHubQuestionCard } from '../src/components/AgentHubQuestionCard';
import { ComposerApprovalBanner } from '../src/components/ComposerAuxiliaryBars';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { I18nProvider, type OsmatLocale } from '../src/i18n/messages';
import type { RemotePendingApproval, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { RemotePendingQuestion } from '../src/lib/agenthubRemoteFold';
import { getOrCreateApprovalCmdId, settleApprovalDispatch } from '../src/lib/remoteCommandRetry';
import { approvalAttemptKey, questionAttemptKey } from '../src/state/agentHubFsm';
import {
  clearAllQuestionDrafts,
  getOrCreateQuestionCmdId,
  setQuestionDraft,
  settleQuestionDispatch,
} from '../src/state/questionDraftStore';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { createIdempotencyGuard } from '../src/utils/experienceContinuity';
import {
  focusRemoteInterventionCard,
  handoffInterventionFocus,
  INTERVENTION_ATTR,
  INTERVENTION_KEY_ATTR,
  scheduleRemoteInterventionFocus,
} from '../src/utils/interventionFocus';

function findReactElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const found: ReactElement<Record<string, unknown>>[] = [];
  const visit = (cur: ReactNode) => {
    if (!cur || typeof cur === 'boolean' || typeof cur === 'string' || typeof cur === 'number') return;
    if (Array.isArray(cur)) {
      cur.forEach(visit);
      return;
    }
    if (isValidElement<Record<string, unknown>>(cur)) {
      if (predicate(cur)) found.push(cur);
      visit(cur.props.children as ReactNode);
    }
  };
  visit(node);
  return found;
}

function createFakeElement(attrs: Record<string, string> = {}) {
  const focus = vi.fn();
  const scrollIntoView = vi.fn();
  return {
    attrs,
    isConnected: true,
    focus,
    scrollIntoView,
  } as unknown as HTMLElement & { focus: ReturnType<typeof vi.fn>; scrollIntoView: ReturnType<typeof vi.fn> };
}

function createHeaderStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    drawerOpen: false,
    sidebarCollapsed: false,
    rightSidebarOpen: false,
    rightSidebarTab: 'overview',
    findInChatOpen: false,
    checkpoints: [],
    pendingApproval: null,
    activeSession: null,
    streamingRun: null,
    connectionMode: 'browser-local',
    hostCapabilities: { platform: 'win32', workspaceRoot: '/workspace' },
    setDrawerOpen: vi.fn(),
    toggleSidebarCollapsed: vi.fn(),
    setFindInChatOpen: vi.fn(),
    setRightSidebarOpen: vi.fn(),
    openContextSidebar: vi.fn(),
    openWelcome: vi.fn(),
    selectSession: vi.fn(),
    renameSession: vi.fn(),
    exportSessionMarkdown: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function renderHeader(params: {
  locale: OsmatLocale;
  agentHub?: Partial<AgentHubGlobalStore>;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
}) {
  const HeaderInner = (OsmatRemoteHeader as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
  let captured: ReactNode = null;
  const onOpenRemoteSession = params.onOpenRemoteSession ?? vi.fn();
  const fakeAgentHub = {
    activeSession: null,
    activeRunner: null,
    runners: [{ id: 'runner-1', deviceName: 'Workstation-A', online: true }],
    allPendingApprovals: [],
    allPendingQuestions: [],
    ...params.agentHub,
  } as unknown as AgentHubGlobalStore;

  function Capture() {
    captured = HeaderInner({
      store: createHeaderStore(),
      agentHub: fakeAgentHub,
      primaryStage: 'local',
      onSwitchStage: vi.fn(),
      onOpenRemoteSession,
      isMobile: false,
      inTauriHost: false,
      themeMode: 'light',
      showInAppBanner: true,
      onToggleQuickTheme: vi.fn(),
    });
    return captured;
  }

  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      locale: params.locale,
      setLocale: () => {},
      children: createElement(Capture),
    }),
  );

  return { html, tree: captured, onOpenRemoteSession };
}

afterEach(() => {
  clearAllQuestionDrafts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('pending retry cooldown settlement', () => {
  it('allows immediate approval retry within 1200ms after pending receipt across N=20 trials while reusing clientCmdId', () => {
    const guard = createIdempotencyGuard(1200);
    const cmdIds = new Map<string, string>();
    let seq = 0;
    const makeId = () => `cmd-ap-${++seq}`;
    let blockedRetries = 0;
    let duplicateWhileInFlight = 0;

    for (let i = 0; i < 20; i += 1) {
      const key = `r1:hub-1:g1:t1:ap-${i}`;
      const guardKey = `approval:${key}`;
      const t0 = 10_000 + i * 2_000;

      expect(guard.tryAcquire(guardKey, t0)).toBe(true);
      // Concurrent double-click while in-flight is still deduplicated.
      if (guard.tryAcquire(guardKey, t0 + 10)) duplicateWhileInFlight += 1;

      const firstCmdId = getOrCreateApprovalCmdId(cmdIds, key, true, makeId);
      const pendingSettled = settleApprovalDispatch(cmdIds, key, true, {
        ok: false,
        errorCode: 'command_outcome_unknown',
      });
      expect(pendingSettled.outcome).toBe('pending');
      expect(pendingSettled.succeeded).toBe(false);
      guard.release(guardKey, pendingSettled.succeeded, t0 + 50);

      // Projected failure arrives 150ms later (< 1200ms): immediate retry must NOT be blocked.
      const acquiredRetry = guard.tryAcquire(guardKey, t0 + 150);
      if (!acquiredRetry) blockedRetries += 1;
      const retryCmdId = getOrCreateApprovalCmdId(cmdIds, key, true, makeId);
      expect(retryCmdId).toBe(firstCmdId);

      // Confirmed retry arms cooldown and clears cmdId.
      const confirmed = settleApprovalDispatch(cmdIds, key, true, {
        ok: true,
        data: { receipt: { status: 'accepted' } },
      } as Parameters<typeof settleApprovalDispatch>[3]);
      expect(confirmed.outcome).toBe('confirmed');
      expect(confirmed.succeeded).toBe(true);
      expect(confirmed.removeApproval).toBe(true);
      guard.release(guardKey, confirmed.succeeded, t0 + 220);

      // Duplicate click within 1200ms after confirmation is still blocked.
      expect(guard.tryAcquire(guardKey, t0 + 400)).toBe(false);
    }

    expect(blockedRetries).toBe(0);
    expect(duplicateWhileInFlight).toBe(0);
    expect(cmdIds.size).toBe(0);
  });

  it('retains 1200ms cooldown on already_resolved approval outcome', () => {
    const guard = createIdempotencyGuard(1200);
    const cmdIds = new Map<string, string>();
    const key = 'r1:hub-1:g1:t1:ap-resolved';
    const guardKey = `approval:${key}`;

    expect(guard.tryAcquire(guardKey, 1_000)).toBe(true);
    getOrCreateApprovalCmdId(cmdIds, key, false, () => 'cmd-1');
    const settled = settleApprovalDispatch(cmdIds, key, false, {
      ok: false,
      errorCode: 'approval_not_pending',
    });
    expect(settled.outcome).toBe('already_resolved');
    expect(settled.succeeded).toBe(true);
    expect(settled.removeApproval).toBe(true);
    guard.release(guardKey, settled.succeeded, 1_050);

    expect(guard.tryAcquire(guardKey, 1_500)).toBe(false);
    expect(guard.tryAcquire(guardKey, 2_300)).toBe(true);
  });

  it('allows immediate question retry within 1200ms after pending receipt across N=20 trials while reusing clientCmdId', () => {
    const guard = createIdempotencyGuard(1200);
    let seq = 0;
    const makeId = () => `cmd-q-${++seq}`;
    let blockedRetries = 0;

    for (let i = 0; i < 20; i += 1) {
      const attemptKey = `r1:hub-1:g1:t1:q-${i}`;
      const t0 = 50_000 + i * 2_000;
      setQuestionDraft(attemptKey, { picked: ['Yes'], custom: '', preferCustom: false });

      expect(guard.tryAcquire(attemptKey, t0)).toBe(true);
      const firstCmdId = getOrCreateQuestionCmdId(attemptKey, 'Yes', makeId);
      const pendingSettled = settleQuestionDispatch(attemptKey, {
        ok: false,
        errorCode: 'indeterminate',
      });
      expect(pendingSettled.outcome).toBe('pending');
      expect(pendingSettled.succeeded).toBe(false);
      guard.release(attemptKey, pendingSettled.succeeded, t0 + 40);

      // Immediate retry at +120ms (< 1200ms) succeeds and reuses clientCmdId.
      if (!guard.tryAcquire(attemptKey, t0 + 120)) blockedRetries += 1;
      expect(getOrCreateQuestionCmdId(attemptKey, 'Yes', makeId)).toBe(firstCmdId);

      // Confirmed or already_resolved retains 1200ms cooldown.
      const finalSettled = settleQuestionDispatch(
        attemptKey,
        i % 2 === 0 ? { ok: true } : { ok: false, errorCode: 'question_not_pending' },
      );
      expect(finalSettled.succeeded).toBe(true);
      expect(finalSettled.removeQuestion).toBe(true);
      guard.release(attemptKey, finalSettled.succeeded, t0 + 200);
      expect(guard.tryAcquire(attemptKey, t0 + 500)).toBe(false);
    }

    expect(blockedRetries).toBe(0);
  });
});

describe('intervention focus handoff and remote banner accessibility', () => {
  it('moves focus to the next pending intervention card or composer textarea with preventScroll when active card unmounts', () => {
    const body = createFakeElement();
    const nextCard = createFakeElement({ [INTERVENTION_ATTR]: 'approval' });
    const composer = createFakeElement();
    const otherButton = createFakeElement();

    const containerWithNext = {
      querySelector: vi.fn((selector: string) => (selector === `[${INTERVENTION_ATTR}]` ? nextCard : null)),
    } as unknown as ParentNode;
    const emptyContainer = {
      querySelector: vi.fn(() => null),
    } as unknown as ParentNode;

    // 1. Focus dropped to document.body while another intervention card exists -> focuses next card.
    const movedToCard = handoffInterventionFocus({
      container: containerWithNext,
      fallbackTarget: composer,
      hadInterventionFocus: true,
      doc: { activeElement: body, body },
    });
    expect(movedToCard).toBe('intervention');
    expect(nextCard.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(composer.focus).not.toHaveBeenCalled();

    // 2. Last card unmounts -> focuses composer textarea with preventScroll: true.
    const movedToComposer = handoffInterventionFocus({
      container: emptyContainer,
      fallbackTarget: composer,
      hadInterventionFocus: true,
      doc: { activeElement: body, body },
    });
    expect(movedToComposer).toBe('composer');
    expect(composer.focus).toHaveBeenCalledWith({ preventScroll: true });

    // 3. Does not steal focus when user focus was elsewhere (not inside intervention or still on another control).
    composer.focus.mockClear();
    expect(handoffInterventionFocus({
      container: emptyContainer,
      fallbackTarget: composer,
      hadInterventionFocus: false,
      doc: { activeElement: body, body },
    })).toBe('none');
    expect(handoffInterventionFocus({
      container: emptyContainer,
      fallbackTarget: composer,
      hadInterventionFocus: true,
      doc: { activeElement: otherButton, body },
    })).toBe('none');
    expect(composer.focus).not.toHaveBeenCalled();
  });

  it('localizes remote approval banner aria-label (EN & ZH) and focuses target remote card on Review/Answer', () => {
    const approval = {
      approvalId: 'ap-77',
      hubSessionId: 'hub-other',
      runnerId: 'runner-1',
      hostGeneration: 'gen-1',
      turnId: 'turn-2',
      toolName: 'run_shell',
      description: 'npm run build',
    } as unknown as AgentHubGlobalStore['allPendingApprovals'][number];

    const en = renderHeader({
      locale: 'en',
      agentHub: { allPendingApprovals: [approval] },
    });
    expect(en.html).toContain('aria-label="Workstation approval pending"');

    const zh = renderHeader({
      locale: 'zh',
      agentHub: { allPendingApprovals: [approval] },
    });
    expect(zh.html).toContain('aria-label="电脑工作站待审批"');

    // Simulate DOM with target remote approval card and rAF execution.
    const card = createFakeElement({
      [INTERVENTION_ATTR]: 'approval',
      [INTERVENTION_KEY_ATTR]: approvalAttemptKey('runner-1', approval),
    });
    const fakeDocument = {
      querySelector: vi.fn((selector: string) => (selector.includes('ap-77') ? card : null)),
    };
    const raf = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('document', fakeDocument);
    vi.stubGlobal('window', { requestAnimationFrame: raf });

    const reviewBtn = findReactElements(
      en.tree,
      (el) => el.type === 'button' && el.props.className === 'remote-mobile-attention-btn',
    )[0];
    expect(reviewBtn).toBeDefined();
    (reviewBtn!.props.onClick as () => void)();

    expect(en.onOpenRemoteSession).toHaveBeenCalledWith('runner-1', 'hub-other');
    expect(card.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    expect(card.focus).toHaveBeenCalledWith({ preventScroll: true });

    // Direct helper fallback when exact key is absent.
    const fallbackCard = createFakeElement({ [INTERVENTION_ATTR]: 'question' });
    const root = {
      querySelector: vi.fn((selector: string) => (selector === `[${INTERVENTION_ATTR}="question"]` ? fallbackCard : null)),
    } as unknown as ParentNode;
    expect(focusRemoteInterventionCard('question', 'missing-key', root)).toBe(true);
    expect(fallbackCard.focus).toHaveBeenCalledWith({ preventScroll: true });

    // Schedule helper runs cleanly when window is available.
    scheduleRemoteInterventionFocus('approval', approvalAttemptKey('runner-1', approval));
    expect(card.focus).toHaveBeenCalledTimes(2);
  });

  it('renders tabIndex=-1 and shared intervention markers on approval, question, and native banner cards', () => {
    const session: RemoteSessionInfo = {
      runnerId: 'r1',
      hubSessionId: 'hub-1',
      title: 'Session 1',
      agent: 'codex',
      workspacePath: '/work',
      executionState: 'awaiting_permission',
      controlConnected: true,
      hostGeneration: 'g1',
      currentTurnId: 't1',
      online: true,
    };
    const approval: RemotePendingApproval = {
      hubSessionId: 'hub-1',
      approvalId: 'ap-1',
      hostGeneration: 'g1',
      turnId: 't1',
      canApprove: true,
      canDecline: true,
      toolName: 'Bash',
      commandPreview: 'npm test',
    };
    const question: RemotePendingQuestion = {
      hubSessionId: 'hub-1',
      questionId: 'q-1',
      hostGeneration: 'g1',
      turnId: 't1',
      prompt: 'Continue?',
      options: [{ label: 'Yes' }],
      multiSelect: false,
    };
    const fakeAgentHub = {
      browserOnline: true,
      cmdBusy: false,
      resolvingIds: new Set<string>(),
      resolveApproval: vi.fn(),
      sendSessionCommand: vi.fn(),
      refreshSnapshot: vi.fn(),
      refreshActiveHistory: vi.fn(),
    } as unknown as AgentHubGlobalStore;

    const escapeAttr = (value: string) => value.replaceAll('"', '&quot;');
    const approvalHtml = renderToStaticMarkup(
      createElement(AgentHubApprovalCard, { approval, session, agentHub: fakeAgentHub, isEn: true }),
    );
    expect(approvalHtml).toContain('tabindex="-1"');
    expect(approvalHtml).toContain(`${INTERVENTION_ATTR}="approval"`);
    expect(approvalHtml).toContain(`${INTERVENTION_KEY_ATTR}="${escapeAttr(approvalAttemptKey('r1', approval))}"`);

    const questionHtml = renderToStaticMarkup(
      createElement(AgentHubQuestionCard, {
        question,
        session,
        busy: false,
        isEn: true,
        onAnswer: async () => 'confirmed',
      }),
    );
    expect(questionHtml).toContain('tabindex="-1"');
    expect(questionHtml).toContain(`${INTERVENTION_ATTR}="question"`);
    expect(questionHtml).toContain(`${INTERVENTION_KEY_ATTR}="${escapeAttr(questionAttemptKey('r1', question))}"`);

    const nativeBannerHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'en',
        setLocale: () => {},
        children: createElement(ComposerApprovalBanner, {
          approval: {
            id: 'native-ap-1',
            sessionId: 's1',
            toolName: 'shell',
            title: 'Run tests',
            detail: 'npm test',
            risk: 'medium',
          },
          onResolve: () => {},
        }),
      }),
    );
    expect(nativeBannerHtml).toContain('tabindex="-1"');
    expect(nativeBannerHtml).toContain(`${INTERVENTION_ATTR}="native-approval"`);
    expect(nativeBannerHtml).toContain(`${INTERVENTION_KEY_ATTR}="native-ap-1"`);
  });
});
