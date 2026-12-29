/**
 * Behavioral regression tests for contextual suggested follow-up chips in AgentHubMainStage
 * (`remote-followups.test.ts`).
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubMainStage, type AgentHubMainStageProps } from '../src/components/AgentHubMainStage';
import { AgentHubTurnItem, AgentHubTurnList } from '../src/components/AgentHubTurnList';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { MergedRemoteTranscriptItem } from '../src/state/agentHubFsm';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, acc: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, acc);
    return acc;
  }
  if (!isValidElement(node)) return acc;
  const el = node as AnyEl;
  if (predicate(el)) acc.push(el);
  if (el.type === AgentHubTurnList || el.type === AgentHubTurnItem) {
    const raw = (el.type as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    collectElements(raw(el.props), predicate, acc);
  }
  if (el.props && 'children' in el.props) {
    collectElements(el.props.children as ReactNode, predicate, acc);
  }
  return acc;
}

function makeHub(
  activeItems: MergedRemoteTranscriptItem[],
  overrides: Partial<AgentHubGlobalStore> = {},
): { hub: AgentHubGlobalStore; sendOptimisticPrompt: ReturnType<typeof vi.fn> } {
  const sendOptimisticPrompt = vi.fn(async () => true);
  const hub = {
    configured: true,
    browserOnline: true,
    streamState: 'connected',
    controlPhase: 'controlled',
    cmdBusy: false,
    loadingHistory: false,
    hasPendingOptimisticPrompt: false,
    activeRunner: { id: 'r1', deviceName: 'demo-pc', online: true, hostGeneration: 'g1' },
    activeItems,
    activePlanSteps: [],
    activePendingApprovals: [],
    activePendingQuestions: [],
    queue: { items: [], attachments: [], setAttachments: () => {} },
    resolvingIds: new Set<string>(),
    pendingCountForSession: () => 0,
    runners: [{ id: 'r1', deviceName: 'demo-pc', online: true, hostGeneration: 'g1' }],
    sessions: [],
    refreshActiveHistory: async () => {},
    sendOptimisticPrompt,
    sendSessionCommand: async () => true,
    resolveApproval: async () => true,
    answerQuestion: async () => true,
    retryOptimisticPrompt: async () => true,
    dismissOptimisticPrompt: () => {},
    ...overrides,
  } as unknown as AgentHubGlobalStore;
  return { hub, sendOptimisticPrompt };
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'r1',
    hubSessionId: 's1',
    title: 'Follow-up Test',
    agent: 'codex',
    workspacePath: 'D:/DemoSpace',
    executionState: 'idle',
    controlConnected: true,
    hostGeneration: 'g1',
    online: true,
    ...overrides,
  };
}

const RawMainStage = (AgentHubMainStage as unknown as { type: (props: AgentHubMainStageProps) => ReactNode }).type;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AgentHubMainStage suggested follow-up chips', () => {
  it('renders contextual follow-up chips only on the last completed assistant turn when enabled', () => {
    const { hub } = makeHub([
      { id: 'u1', kind: 'user', text: 'First question' },
      { id: 'a1', kind: 'assistant', text: 'First answer.' },
      { id: 'u2', kind: 'user', text: 'Fix the crash' },
      { id: 'a2', kind: 'assistant', text: 'Found an error in the stack trace.' },
    ]);
    const session = makeSession();

    const htmlOn = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: hub,
          session,
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, suggestedReplies: true },
        }),
      ),
    );
    expect(htmlOn.match(/class="timeline-followup-row"/g)).toHaveLength(1);
    expect(htmlOn).toContain('Pinpoint the root cause and apply the minimal fix');
    expect(htmlOn).toContain('Add a regression test covering this failure');
    expect(htmlOn).toContain('Explain how to verify the fix');

    const htmlOff = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: hub,
          session,
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, suggestedReplies: false },
        }),
      ),
    );
    expect(htmlOff).not.toContain('timeline-followup-row');
    expect(htmlOff).not.toContain('timeline-followup-chip');
  });

  it('hides follow-up chips while running/streaming, when canOfferContinue is true, or when clean text is empty', () => {
    const items: MergedRemoteTranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Run build' },
      { id: 'a1', kind: 'assistant', text: '```ts\nconst ok = true;\n```' },
    ];

    const { hub: runningHub } = makeHub(items);
    const runningHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: runningHub,
          session: makeSession({ executionState: 'running', currentTurnId: 't1' }),
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, suggestedReplies: true },
        }),
      ),
    );
    expect(runningHtml).not.toContain('timeline-followup-row');

    const { hub: interruptedHub } = makeHub([
      ...items,
      { id: 'sys1', kind: 'system', text: 'Run interrupted by user' },
    ]);
    const continueHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: interruptedHub,
          session: makeSession({ executionState: 'idle' }),
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, suggestedReplies: true },
        }),
      ),
    );
    expect(continueHtml).toContain('ah-continue-chip');
    expect(continueHtml).not.toContain('timeline-followup-row');

    const quota = makeHub([...items, { id: 'err:t1', kind: 'system', text: 'Usage limit reached' }]);
    const stoppedHtml = renderToStaticMarkup(createElement(I18nProvider, { locale: 'zh', setLocale: () => {} },
      createElement(AgentHubMainStage, { agentHub: quota.hub, session: makeSession({ executionState: 'idle' }), isMobile: true })));
    expect(stoppedHtml).toContain('额度已用尽，本轮已停止');
    expect(stoppedHtml).toContain('Usage limit reached');
    expect(stoppedHtml).toContain('ah-continue-chip');

    const { hub: thinkingOnlyHub } = makeHub([
      { id: 'u1', kind: 'user', text: 'Think only' },
      { id: 'a1', kind: 'assistant', text: '<thinking>internal reasoning</thinking>' },
    ]);
    const thinkingOnlyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(AgentHubMainStage, {
          agentHub: thinkingOnlyHub,
          session: makeSession(),
          isMobile: false,
          chatPrefs: { ...DEFAULT_UI_PREFS.chat, suggestedReplies: true, showReasoning: true },
        }),
      ),
    );
    expect(thinkingOnlyHtml).not.toContain('timeline-followup-row');
  });

  it('dispatches prompt via sendOptimisticPrompt on click when canDeliverNow is true and disables chips when false', () => {
    const items: MergedRemoteTranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Refactor module' },
      { id: 'a1', kind: 'assistant', text: '```ts\nexport const x = 1;\n```' },
    ];

    const { hub: onlineHub, sendOptimisticPrompt: sendOnline } = makeHub(items);
    let onlineTree: ReactNode = null;
    function OnlineInspector() {
      onlineTree = RawMainStage({
        agentHub: onlineHub,
        session: makeSession(),
        isMobile: false,
        chatPrefs: { ...DEFAULT_UI_PREFS.chat, suggestedReplies: true },
      });
      return null;
    }
    renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(OnlineInspector)),
    );
    const chips = collectElements(
      onlineTree,
      (el) => el.type === 'button' && el.props.className === 'timeline-followup-chip',
    );
    expect(chips).toHaveLength(3);
    expect(chips.every((btn) => btn.props.disabled === false)).toBe(true);

    (chips[0]!.props.onClick as () => void)();
    expect(sendOnline).toHaveBeenCalledTimes(1);
    expect(sendOnline).toHaveBeenCalledWith(
      'Review edge cases and add unit tests',
      expect.objectContaining({ acquireControl: true }),
    );

    const { hub: offlineHub, sendOptimisticPrompt: sendOffline } = makeHub(items, { browserOnline: false });
    let offlineTree: ReactNode = null;
    function OfflineInspector() {
      offlineTree = RawMainStage({
        agentHub: offlineHub,
        session: makeSession({ online: false }),
        isMobile: false,
        chatPrefs: { ...DEFAULT_UI_PREFS.chat, suggestedReplies: true },
      });
      return null;
    }
    renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(OfflineInspector)),
    );
    const disabledChips = collectElements(
      offlineTree,
      (el) => el.type === 'button' && el.props.className === 'timeline-followup-chip',
    );
    expect(disabledChips).toHaveLength(3);
    expect(disabledChips.every((btn) => btn.props.disabled === true)).toBe(true);
    (disabledChips[0]!.props.onClick as () => void)();
    expect(sendOffline).not.toHaveBeenCalled();
  });
});
