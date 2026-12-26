/**
 * Behavioral regression tests for deterministic remote intervention queue ordering,
 * order-normalized runner stabilization, and sidebar/welcome remote question strips.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OsmatWelcome } from '../src/components/OsmatWelcome';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { I18nProvider, type OsmatLocale } from '../src/i18n/messages';
import type { RemotePendingApproval, RemotePendingQuestion, RemoteRunnerInfo } from '../src/lib/agenthubRemoteFold';
import { reconcileRunnerInterventions, stabilizeRunners } from '../src/state/agentHubDiff';
import {
  interventionKey,
  mergeGlobalPendingApprovals,
  mergeGlobalPendingQuestions,
  questionKey,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from '../src/state/agentHubInterventions';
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

function makeRunner(
  id: string,
  pendingApprovals: RemotePendingApproval[] = [],
  pendingQuestions: RemotePendingQuestion[] = [],
): RemoteRunnerInfo {
  return {
    id,
    online: true,
    hostGeneration: 'gen-1',
    deviceName: `Device-${id}`,
    workspaces: ['/repo'],
    workspaceLabels: { '/repo': 'repo' },
    remoteFsSupported: true,
    candidates: [],
    pendingApprovals,
    pendingQuestions,
    hasFullDiscovery: true,
  };
}

function makeApproval(
  approvalId: string,
  hubSessionId: string,
  extra: Partial<RemotePendingApproval> = {},
): RemotePendingApproval {
  return {
    approvalId,
    hubSessionId,
    hostGeneration: 'gen-1',
    turnId: 'turn-1',
    toolName: `tool-${approvalId}`,
    ...extra,
  };
}

function makeQuestion(
  questionId: string,
  hubSessionId: string,
  extra: Partial<RemotePendingQuestion> = {},
): RemotePendingQuestion {
  return {
    questionId,
    hubSessionId,
    hostGeneration: 'gen-1',
    turnId: 'turn-1',
    prompt: `Prompt for ${questionId}`,
    header: `Header ${questionId}`,
    options: [],
    multiSelect: false,
    ...extra,
  };
}

describe('remote intervention deterministic ordering and runner diff normalization', () => {
  it('preserves arrival order across runner refreshes without rotating runner-a behind runner-b', () => {
    const appA1: GlobalRemoteApproval = { ...makeApproval('app-a1', 'hub-a'), runnerId: 'runner-a', firstSeenAtMs: 100 };
    const appB1: GlobalRemoteApproval = { ...makeApproval('app-b1', 'hub-b'), runnerId: 'runner-b', firstSeenAtMs: 200 };
    const appA2: GlobalRemoteApproval = { ...makeApproval('app-a2', 'hub-a'), runnerId: 'runner-a', firstSeenAtMs: 300 };
    const prevApprovals: Record<string, GlobalRemoteApproval> = {
      [interventionKey('runner-a', 'hub-a', 'app-a1')]: appA1,
      [interventionKey('runner-b', 'hub-b', 'app-b1')]: appB1,
      [interventionKey('runner-a', 'hub-a', 'app-a2')]: appA2,
    };

    // Simulate runner-a refreshing with reversed HashMap order and an updated description on app-a2.
    const refreshedRunnerA = makeRunner(
      'runner-a',
      [makeApproval('app-a2', 'hub-a', { description: 'updated' }), makeApproval('app-a1', 'hub-a')],
      [makeQuestion('q-a2', 'hub-a', { prompt: 'updated' }), makeQuestion('q-a1', 'hub-a')],
    );
    const updatedById = new Map([['runner-a', refreshedRunnerA]]);

    const nextApprovals = reconcileRunnerInterventions(prevApprovals, updatedById, (fresh) =>
      (fresh.pendingApprovals ?? []).map((app) => [
        interventionKey(fresh.id, app.hubSessionId, app.approvalId),
        { ...app, runnerId: fresh.id },
      ]),
    );
    const mergedApprovals = mergeGlobalPendingApprovals(nextApprovals, null, [], new Map());
    expect(mergedApprovals.map((a) => a.approvalId)).toEqual(['app-a1', 'app-b1', 'app-a2']);

    const qA1: GlobalRemoteQuestion = { ...makeQuestion('q-a1', 'hub-a'), runnerId: 'runner-a', firstSeenAtMs: 100 };
    const qB1: GlobalRemoteQuestion = { ...makeQuestion('q-b1', 'hub-b'), runnerId: 'runner-b', firstSeenAtMs: 200 };
    const qA2: GlobalRemoteQuestion = { ...makeQuestion('q-a2', 'hub-a'), runnerId: 'runner-a', firstSeenAtMs: 300 };
    const prevQuestions: Record<string, GlobalRemoteQuestion> = {
      [questionKey('runner-a', qA1)]: qA1,
      [questionKey('runner-b', qB1)]: qB1,
      [questionKey('runner-a', qA2)]: qA2,
    };
    const nextQuestions = reconcileRunnerInterventions(prevQuestions, updatedById, (fresh) =>
      (fresh.pendingQuestions ?? []).map((q) => [questionKey(fresh.id, q), { ...q, runnerId: fresh.id }]),
    );
    const mergedQuestions = mergeGlobalPendingQuestions(nextQuestions, null, [], new Map());
    expect(mergedQuestions.map((q) => q.questionId)).toEqual(['q-a1', 'q-b1', 'q-a2']);
  });

  it('sorts by createdAtMs when present and breaks ties deterministically by runnerId, hubSessionId, and id', () => {
    const approvals: Record<string, GlobalRemoteApproval> = {
      k3: { ...makeApproval('app-2', 'hub-b', { createdAtMs: 2000 }), runnerId: 'runner-b', firstSeenAtMs: 1 },
      k2: { ...makeApproval('app-2', 'hub-a', { createdAtMs: 1000 }), runnerId: 'runner-a', firstSeenAtMs: 2 },
      k1: { ...makeApproval('app-1', 'hub-a', { createdAtMs: 1000 }), runnerId: 'runner-a', firstSeenAtMs: 3 },
      k0: { ...makeApproval('app-9', 'hub-a', { createdAtMs: 1000 }), runnerId: 'runner-0', firstSeenAtMs: 4 },
    };
    const sorted = mergeGlobalPendingApprovals(approvals, null, [], new Map());
    expect(sorted.map((a) => `${a.runnerId}:${a.hubSessionId}:${a.approvalId}`)).toEqual([
      'runner-0:hub-a:app-9',
      'runner-a:hub-a:app-1',
      'runner-a:hub-a:app-2',
      'runner-b:hub-b:app-2',
    ]);
  });

  it('returns the exact previous runner reference in stabilizeRunners when only approval/question order changes', () => {
    const app1 = makeApproval('app-1', 'hub-1');
    const app2 = makeApproval('app-2', 'hub-1');
    const q1 = makeQuestion('q-1', 'hub-1');
    const q2 = makeQuestion('q-2', 'hub-1');

    const prevRunners = [makeRunner('runner-1', [app1, app2], [q1, q2])];
    const reversedOrder = [makeRunner('runner-1', [app2, app1], [q2, q1])];

    const stabilized = stabilizeRunners(prevRunners, reversedOrder);
    expect(stabilized).toBe(prevRunners);
    expect(stabilized[0]).toBe(prevRunners[0]);
  });
});

describe('SidebarAgentHubPanel and OsmatWelcome remote question urgent strips', () => {
  it('renders ah-sb-attention-strip in SidebarAgentHubPanel for question-only queues and jumps on click', () => {
    const SidebarInner = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const onOpenRemoteSession = vi.fn();
    const setDrawerOpen = vi.fn();
    const question: GlobalRemoteQuestion = {
      ...makeQuestion('q-side-1', 'hub-q1', { header: 'Confirm deploy', prompt: 'Ship to prod?' }),
      runnerId: 'runner-1',
      sessionTitle: 'Deploy pipeline',
    };

    const renderSidebar = (locale: OsmatLocale, extraAgentHub: Partial<AgentHubGlobalStore> = {}) => {
      let captured: ReactNode = null;
      const store = {
        sessions: [],
        sessionsUnavailable: false,
        sessionSearchQuery: '',
        setSessionSearchQuery: vi.fn(),
        sessionFilter: 'all',
        setSessionFilter: vi.fn(),
        activeSessionId: null,
        pendingApproval: null,
        pendingApprovals: [],
        streamingRun: null,
        connectionMode: 'server-hub',
        selectSession: vi.fn(),
        setDrawerOpen,
        renameSession: vi.fn(),
        togglePinSession: vi.fn(),
        exportSessionMarkdown: vi.fn(),
        archiveSession: vi.fn(),
        deleteSession: vi.fn(),
        pushToast: vi.fn(),
      } as unknown as OsmatProductStore;

      const agentHub = {
        runners: [makeRunner('runner-1')],
        onlineRunners: [makeRunner('runner-1')],
        sessions: [],
        loading: false,
        error: '',
        activeTarget: null,
        activeSession: null,
        allPendingApprovals: [],
        allPendingQuestions: [question],
        pendingCountForSession: () => 0,
        selectRemoteSession: vi.fn(),
        clearRemoteTarget: vi.fn(),
        resumeCandidate: vi.fn(),
        ...extraAgentHub,
      } as unknown as AgentHubGlobalStore;

      function Capture() {
        captured = SidebarInner({
          store,
          agentHub,
          isMobile: true,
          onOpenRemoteSession,
        });
        return captured;
      }

      const html = renderToStaticMarkup(
        createElement(I18nProvider, {
          locale,
          setLocale: () => {},
          children: createElement(Capture),
        }),
      );
      return { html, tree: captured };
    };

    const en = renderSidebar('en');
    expect(en.html).toContain('ah-sb-attention-strip');
    expect(en.html).toContain('tabular');
    expect(en.html).toContain('pending question');
    expect(en.html).toContain('Confirm deploy');
    expect(en.html).toContain('Answer');

    const zh = renderSidebar('zh');
    expect(zh.html).toContain('ah-sb-attention-strip');
    expect(zh.html).toContain('项待回复');
    expect(zh.html).toContain('去回复');

    const strip = findReactElements(en.tree, (el) => typeof el.props.onJump === 'function');
    expect(strip).toHaveLength(1);
    (strip[0]!.props.onJump as (runnerId: string, hubSessionId: string) => void)('runner-1', 'hub-q1');
    expect(onOpenRemoteSession).toHaveBeenCalledWith('runner-1', 'hub-q1');
    expect(setDrawerOpen).toHaveBeenCalledWith(false);

    const mixed = renderSidebar('en', {
      allPendingApprovals: [{ ...makeApproval('app-1', 'hub-a1', { toolName: 'run_shell' }), runnerId: 'runner-1' }],
      allPendingQuestions: [question],
    });
    expect(mixed.html).toContain('run_shell');
    expect(mixed.html).toContain('Review');
    expect(mixed.html).toContain('2');
  });

  it('renders welcome-urgent-inline in OsmatWelcome for question-only queues and opens remote session on click', () => {
    const WelcomeInner = (OsmatWelcome as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const onOpenRemoteSession = vi.fn();
    const question: GlobalRemoteQuestion = {
      ...makeQuestion('q-welcome-1', 'hub-w1', { header: 'Migration approval', prompt: 'Run DB migration?' }),
      runnerId: 'runner-2',
      sessionTitle: 'DB upgrade',
    };

    const renderWelcome = (locale: OsmatLocale) => {
      let captured: ReactNode = null;
      const store = {
        connectionMode: 'server-hub',
        bootstrapped: true,
        models: [{ id: 'gpt-5' }],
        settings: { upstreamBaseUrl: 'https://api.example.com', upstreamApiKey: '', hasUpstreamApiKey: true },
        magpieConnected: false,
        setSettingsOpen: vi.fn(),
      } as unknown as OsmatProductStore;

      const agentHub = {
        loading: false,
        runners: [makeRunner('runner-2')],
        onlineRunners: [makeRunner('runner-2')],
        allPendingApprovals: [],
        allPendingQuestions: [question],
      } as unknown as AgentHubGlobalStore;

      function Capture() {
        captured = WelcomeInner({
          store,
          agentHub,
          isMobile: false,
          onOpenRemoteSession,
        });
        return captured;
      }

      const html = renderToStaticMarkup(
        createElement(I18nProvider, {
          locale,
          setLocale: () => {},
          children: createElement(Capture),
        }),
      );
      return { html, tree: captured };
    };

    const en = renderWelcome('en');
    expect(en.html).toContain('welcome-urgent-inline');
    expect(en.html).toContain('Migration approval');
    expect(en.html).toContain('Run DB migration?');
    expect(en.html).toContain('Answer');

    const zh = renderWelcome('zh');
    expect(zh.html).toContain('welcome-urgent-inline');
    expect(zh.html).toContain('立即回复');

    const btns = findReactElements(
      en.tree,
      (el) => el.type === 'button' && el.props.className === 'btn btn-compact btn-primary',
    );
    expect(btns).toHaveLength(1);
    (btns[0]!.props.onClick as () => void)();
    expect(onOpenRemoteSession).toHaveBeenCalledWith('runner-2', 'hub-w1');
  });
});
