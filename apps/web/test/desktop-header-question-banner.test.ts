/**
 * Behavioral regression tests for OsmatRemoteHeader remote question fallback banner.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OsmatRemoteHeader } from '../src/components/OsmatRemoteHeader';
import { I18nProvider, type OsmatLocale } from '../src/i18n/messages';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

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

function renderHeaderTree(params: {
  locale?: OsmatLocale;
  store?: Partial<OsmatProductStore>;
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
      store: createHeaderStore(params.store),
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
      locale: params.locale ?? 'zh',
      setLocale: () => {},
      children: createElement(Capture),
    }),
  );

  return { html, tree: captured, onOpenRemoteSession };
}

describe('OsmatRemoteHeader remote question fallback banner', () => {
  it('renders a clickable banner for pending remote questions from other sessions (zh & en)', () => {
    const question = {
      questionId: 'q-101',
      hubSessionId: 'hub-other',
      runnerId: 'runner-1',
      hostGeneration: 'gen-1',
      turnId: 'turn-1',
      header: '确认发布分支',
      prompt: '是否合并到 main？',
      options: [],
      multiSelect: false,
      sessionTitle: '发布流水线',
    };

    const zh = renderHeaderTree({
      locale: 'zh',
      agentHub: { allPendingQuestions: [question] },
    });
    expect(zh.html).toContain('remote-mobile-attention-banner is-urgent');
    expect(zh.html).toContain('电脑工作站待回复：确认发布分支');
    expect(zh.html).toContain('前往回复');

    const btns = findReactElements(
      zh.tree,
      (el) => el.type === 'button' && el.props.className === 'remote-mobile-attention-btn',
    );
    expect(btns).toHaveLength(1);
    (btns[0]!.props.onClick as () => void)();
    expect(zh.onOpenRemoteSession).toHaveBeenCalledWith('runner-1', 'hub-other');

    const en = renderHeaderTree({
      locale: 'en',
      agentHub: { allPendingQuestions: [question] },
    });
    expect(en.html).toContain('Workstation question: 确认发布分支');
    expect(en.html).toContain('Answer');
  });

  it('hides the question banner when already viewing that session or when an approval banner takes priority', () => {
    const question = {
      questionId: 'q-102',
      hubSessionId: 'hub-active',
      runnerId: 'runner-1',
      hostGeneration: 'gen-1',
      turnId: 'turn-1',
      header: 'Confirm schema',
      prompt: 'Apply migration?',
      options: [],
      multiSelect: false,
    };

    const sameSession = renderHeaderTree({
      locale: 'en',
      agentHub: {
        activeSession: {
          runnerId: 'runner-1',
          hubSessionId: 'hub-active',
          title: 'Active Remote',
          agent: 'codex',
          online: true,
          executionState: 'waiting_input',
        } as unknown as AgentHubGlobalStore['activeSession'],
        allPendingQuestions: [question],
      },
    });
    expect(sameSession.html).not.toContain('remote-mobile-attention-banner');

    const approvalPriority = renderHeaderTree({
      locale: 'en',
      agentHub: {
        allPendingApprovals: [
          {
            approvalId: 'ap-9',
            hubSessionId: 'hub-other',
            runnerId: 'runner-1',
            toolName: 'run_shell',
            description: 'rm -rf dist',
          } as unknown as AgentHubGlobalStore['allPendingApprovals'][number],
        ],
        allPendingQuestions: [question],
      },
    });
    expect(approvalPriority.html).toContain('Workstation approval: run_shell');
    expect(approvalPriority.html).not.toContain('Workstation question:');
  });

  it('hides bannerRemoteQuestion when store.pendingApprovals has a native approval even if store.pendingApproval is null', () => {
    const question = {
      questionId: 'q-103',
      hubSessionId: 'hub-other',
      runnerId: 'runner-1',
      hostGeneration: 'gen-1',
      turnId: 'turn-1',
      header: 'Deploy target',
      prompt: 'Choose environment',
      options: [],
      multiSelect: false,
    };
    const nativeApproval = {
      id: 'native-app-1',
      runId: 'run-1',
      sessionId: 'local-sess-1',
      toolName: 'run_shell',
      title: 'Run shell command',
      description: 'npm run deploy',
      riskLevel: 'high',
      createdAt: 1_700_000_000_000,
    };

    const rendered = renderHeaderTree({
      locale: 'en',
      store: {
        pendingApproval: null,
        pendingApprovals: [nativeApproval] as unknown as OsmatProductStore['pendingApprovals'],
      },
      agentHub: {
        allPendingQuestions: [question],
      },
    });
    expect(rendered.html).not.toContain('Workstation question:');
    expect(rendered.html).not.toContain('remote-mobile-attention-banner');
  });
});
