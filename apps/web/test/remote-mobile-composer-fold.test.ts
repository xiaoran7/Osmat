/**
 * Osmat — Shared Mobile Composer Fold & Remote Parity Tests (`remote-mobile-composer-fold.test.ts`).
 * Verifies useMobileComposerFold hysteresis/resets/focus guards, AgentHubComposer compact-floating guards,
 * .ah-interventions visibility, intervention focus handoff, and
 * reading anchor stability across dock height changes.
 * Author: Tanner
 */
import { createElement, type UIEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;
let mockedVoiceActive: boolean | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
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
      if (!h) return actual.useMemo(factory, deps ?? []);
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

vi.mock('../src/components/ComposerToolbar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ComposerToolbar')>();
  return {
    ...actual,
    useComposerVoice: (...args: Parameters<typeof actual.useComposerVoice>) => {
      if (mockedVoiceActive === null) return actual.useComposerVoice(...args);
      return {
        active: mockedVoiceActive,
        controls: createElement('div', { className: mockedVoiceActive ? 'composer-dictation' : 'composer-mic' }),
      };
    },
  };
});

import { AgentHubComposer, type AgentHubComposerProps } from '../src/components/AgentHubComposer';
import { AgentHubComposerDock } from '../src/components/AgentHubComposerDock';
import { AgentHubMainStage } from '../src/components/AgentHubMainStage';
import { I18nProvider } from '../src/i18n/messages';
import type { RemoteApproval, RemoteQuestion } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import { clearScrollPositions, readMessageAnchor, resetScrollMapCacheForTest } from '../src/utils/experienceContinuity';
import { markProgrammaticScrollTop } from '../src/utils/chatViewportStage';
import { INTERVENTION_ATTR, useRemoteInterventionFocusHandoff } from '../src/utils/interventionFocus';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';
import { isFocusedTextareaIn, useMobileComposerFold, type UseMobileComposerFoldOptions } from '../src/utils/useMobileComposerFold';
import { makeRemoteTestSession } from './helpers/agentHubActionsHarness';

function mountHook<P, R>(hookFn: (props: P) => R, initialProps: P) {
  const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
  let currentProps = initialProps;
  let result!: R;

  const render = (nextProps: P = currentProps) => {
    currentProps = nextProps;
    for (let pass = 0; pass < 4; pass += 1) {
      let stateChanged = false;
      const origStates = [...harness.states];
      harness.cursor = 0;
      harness.pendingEffects = [];
      activeHarness = harness;
      try {
        result = hookFn(currentProps);
      } finally {
        activeHarness = null;
      }
      for (const eff of harness.pendingEffects) {
        const prev = harness.effects[eff.index];
        if (!prev || depsChanged(prev.deps, eff.deps)) {
          prev?.cleanup?.();
          const cleanup = eff.create();
          harness.effects[eff.index] = {
            deps: eff.deps,
            cleanup: typeof cleanup === 'function' ? cleanup : undefined,
          };
        }
      }
      if (harness.states.some((val, idx) => !Object.is(val, origStates[idx]))) {
        stateChanged = true;
      }
      if (!stateChanged) break;
    }
    return result;
  };

  render(initialProps);
  return {
    get current() {
      return result;
    },
    rerender: render,
    unmount: () => {
      for (const eff of harness.effects) eff?.cleanup?.();
    },
  };
}

function makeScrollEvent(scrollTop: number, scrollHeight: number, clientHeight: number): UIEvent<HTMLDivElement> {
  return {
    currentTarget: { scrollTop, scrollHeight, clientHeight } as HTMLDivElement,
  } as UIEvent<HTMLDivElement>;
}

function baseComposerProps(overrides: Partial<AgentHubComposerProps> = {}): AgentHubComposerProps {
  return {
    session: makeRemoteTestSession(),
    runnerLabel: 'MacBook',
    isMobile: true,
    isEn: false,
    stageVisible: true,
    isRemoteRunning: false,
    cmdBusy: false,
    browserOnline: true,
    promptDraft: '',
    queuedPrompt: '',
    queuedAttachmentCount: 0,
    queueLength: 0,
    attachments: [],
    hasQuotes: false,
    folded: true,
    hasSharedDraftConflict: false,
    setAttachments: vi.fn(),
    onPromptDraftChange: vi.fn(),
    onSubmitPrompt: vi.fn(async () => {}),
    onInterrupt: vi.fn(),
    onFlushQueuedNow: vi.fn(),
    onEditQueued: vi.fn(),
    onCancelQueued: vi.fn(),
    onExpandFolded: vi.fn(),
    ...overrides,
  };
}

function renderComposer(overrides: Partial<AgentHubComposerProps> = {}): string {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: 'zh', setLocale: () => {} },
      createElement(AgentHubComposer, baseComposerProps(overrides)),
    ),
  );
}

afterEach(() => {
  activeHarness = null;
  mockedVoiceActive = null;
  vi.unstubAllGlobals();
  clearScrollPositions();
  resetScrollMapCacheForTest();
});

describe('useMobileComposerFold', () => {
  it('folds on upward scroll, unfolds on downward scroll, and avoids bounce across dock height delta', () => {
    const chainedOnScroll = vi.fn();
    const hook = mountHook(
      (props: UseMobileComposerFoldOptions) => useMobileComposerFold(props),
      { enabled: true, resetKey: 'ah:r1::s1', onScroll: chainedOnScroll },
    );

    expect(hook.current.folded).toBe(false);

    // First upward step establishes baseline scrollTop (curTop > prevTop=0).
    hook.current.onScroll(makeScrollEvent(1765, 2400, 635));
    hook.rerender();
    expect(hook.current.folded).toBe(false);
    expect(chainedOnScroll).toHaveBeenCalledTimes(1);

    // Scroll up 200px in 25px steps; once distToBottom >= 160 it folds and never bounces back.
    let top = 1765;
    let clientHeight = 635;
    let transitions = 0;
    let prevFolded = hook.current.folded;
    for (let i = 0; i < 10; i += 1) {
      top -= 25;
      hook.current.onScroll(makeScrollEvent(top, 2400, clientHeight));
      hook.rerender();
      if (hook.current.folded !== prevFolded) {
        transitions += 1;
        prevFolded = hook.current.folded;
        if (hook.current.folded) clientHeight = 693; // +58px dock collapse delta
      }
    }
    expect(hook.current.folded).toBe(true);
    expect(transitions).toBe(1);

    // Downward scroll past 20px unfolds cleanly.
    hook.current.onScroll(makeScrollEvent(top + 25, 2400, clientHeight));
    hook.rerender();
    expect(hook.current.folded).toBe(false);
    hook.unmount();
  });

  it('resets fold state and lastScrollTopRef on session switch or enabled toggle and still chains onScroll', () => {
    const chainedOnScroll = vi.fn();
    const hook = mountHook(
      (props: UseMobileComposerFoldOptions) => useMobileComposerFold(props),
      { enabled: true, resetKey: 'ah:r1::s1', onScroll: chainedOnScroll },
    );

    hook.current.onScroll(makeScrollEvent(1400, 2400, 635));
    hook.current.onScroll(makeScrollEvent(1350, 2400, 635));
    hook.rerender();
    expect(hook.current.folded).toBe(true);
    expect(hook.current.lastScrollTopRef.current).toBe(1350);

    // Session switch resets fold state and baseline.
    hook.rerender({ enabled: true, resetKey: 'ah:r1::s2', onScroll: chainedOnScroll });
    expect(hook.current.folded).toBe(false);
    expect(hook.current.lastScrollTopRef.current).toBe(0);

    // Fold again, then disable (e.g. switch to desktop or hide cached pane).
    hook.current.onScroll(makeScrollEvent(1400, 2400, 635));
    hook.current.onScroll(makeScrollEvent(1350, 2400, 635));
    hook.rerender();
    expect(hook.current.folded).toBe(true);

    hook.rerender({ enabled: false, resetKey: 'ah:r1::s2', onScroll: chainedOnScroll });
    expect(hook.current.folded).toBe(false);
    expect(hook.current.lastScrollTopRef.current).toBe(0);

    // While disabled, scrolling does not fold, but chained onScroll still receives events.
    const callsBefore = chainedOnScroll.mock.calls.length;
    hook.current.onScroll(makeScrollEvent(1400, 2400, 635));
    hook.current.onScroll(makeScrollEvent(1300, 2400, 635));
    hook.rerender();
    expect(hook.current.folded).toBe(false);
    expect(chainedOnScroll.mock.calls.length).toBe(callsBefore + 2);
    hook.unmount();
  });

  it('does not fold while the remote composer textarea is focused', () => {
    const textarea = { tagName: 'TEXTAREA' } as unknown as Element;
    const dock = { contains: (node: Node | null) => node === textarea } as unknown as ParentNode;
    vi.stubGlobal('document', { activeElement: textarea });

    expect(isFocusedTextareaIn(dock)).toBe(true);

    const hook = mountHook(
      (props: UseMobileComposerFoldOptions) => useMobileComposerFold(props),
      { enabled: true, resetKey: 'ah:r1::s1', isPromptFocused: () => isFocusedTextareaIn(dock) },
    );

    hook.current.onScroll(makeScrollEvent(1400, 2400, 635));
    hook.current.onScroll(makeScrollEvent(1300, 2400, 635));
    hook.rerender();
    expect(hook.current.folded).toBe(false);

    // Blur textarea -> upward scroll folds normally.
    vi.stubGlobal('document', { activeElement: null });
    hook.current.onScroll(makeScrollEvent(1250, 2400, 635));
    hook.rerender();
    expect(hook.current.folded).toBe(true);

    // expand() unfolds immediately.
    hook.current.expand();
    hook.rerender();
    expect(hook.current.folded).toBe(false);
    hook.unmount();
  });
});

describe('AgentHubComposer floating compact real composer and non-floating full composer', () => {
  it('renders a real single-row textarea and real + button inside .is-floating-compact when in compact floating mode', () => {
    const html = renderComposer({ folded: true, isMobile: true });
    expect(html).toContain('is-floating-compact');
    expect(html).toContain('<textarea');
    expect(html).toContain('is-add-plus');
    expect(html).toContain('composer-floating-actions');
    expect(html).not.toContain('remote-composer-folded');
    expect(html).not.toContain('remote-composer-toolbar');
  });

  it('always renders full composer toolbar in non-floating mode and keeps real textarea across all active states', () => {
    const regularMobileHtml = renderComposer({ folded: false, isMobile: true });
    expect(regularMobileHtml).toContain('<textarea');
    expect(regularMobileHtml).toContain('remote-composer-toolbar');
    expect(regularMobileHtml).not.toContain('is-floating-compact');

    const cases: Array<[string, Partial<AgentHubComposerProps>, boolean | null]> = [
      ['desktop viewport', { isMobile: false }, null],
      ['active draft', { promptDraft: '继续修复' }, null],
      ['active quote', { hasQuotes: true }, null],
      ['active attachment', { attachments: [{ name: 'a.png', media_type: 'image/png', data: 'AA==', encoding: 'base64' }] }, null],
      ['queued prompt', { queuedPrompt: 'next step', queueLength: 1 }, null],
      ['queued attachment', { queuedAttachmentCount: 1, queueLength: 1 }, null],
      ['queued state', { queuedState: 'waiting', queueLength: 1 }, null],
      ['shared-draft conflict', { hasSharedDraftConflict: true }, null],
      ['running turn', { isRemoteRunning: true }, null],
      ['turn transition', { turnTransition: 'starting' }, null],
      ['active voice dictation', {}, true],
    ];

    for (const [label, overrides, voiceActive] of cases) {
      mockedVoiceActive = voiceActive;
      const html = renderComposer({ folded: true, isMobile: true, ...overrides });
      expect(html, `${label} should render a real textarea`).toContain('<textarea');
      expect(html, `${label} should never render fake folded pill`).not.toContain('remote-composer-folded');
    }
  });

  it('keeps .ah-interventions visible above compact floating composer inside .ah-composer-dock', () => {
    const session = makeRemoteTestSession({ executionState: 'awaiting_approval' });
    const approval: RemoteApproval = {
      id: 'req-1',
      hubSessionId: session.hubSessionId,
      runnerId: session.runnerId,
      toolName: 'Bash',
      summary: 'Run tests',
      risk: 'medium',
      createdAtMs: Date.now(),
    };
    const question: RemoteQuestion = {
      id: 'q-1',
      hubSessionId: session.hubSessionId,
      runnerId: session.runnerId,
      question: 'Proceed with deploy?',
      options: [{ label: 'Yes' }],
      createdAtMs: Date.now(),
    };
    const agentHub = {
      activeItems: [],
      activePendingApprovals: [approval],
      activePendingQuestions: [question],
      activePlanSteps: [],
      activeNativeCommands: [],
      activeRunner: null,
      runners: [],
      sessions: [session],
      loadingHistory: false,
      historyFailed: false,
      controlPhase: 'controlled',
      resolvingIds: new Set<string>(),
      browserOnline: true,
      fromCache: false,
      streamState: 'connected',
      cmdBusy: false,
      startingTurn: false,
      hasPendingOptimisticPrompt: false,
      pendingCountForSession: 0,
      queue: {
        items: [],
        busy: false,
        attachments: [],
        setAttachments: () => {},
        enqueue: async () => true,
        remove: async () => true,
        steer: async () => true,
      },
      refreshSnapshot: async () => {},
      refreshActiveHistory: async () => {},
      answerQuestion: async () => true,
      resolveApproval: async () => true,
      sendSessionCommand: async () => true,
      sendOptimisticPrompt: async () => true,
    } as unknown as AgentHubGlobalStore;

    // Render AgentHubMainStage to confirm .ah-interventions is sibling above AgentHubComposerDock,
    // and render AgentHubComposerDock with folded=true to confirm compact floating textarea renders cleanly.
    const stageHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubMainStage, { agentHub, session, isMobile: true, stageVisible: true }),
      ),
    );
    expect(stageHtml).toContain('class="ah-interventions"');
    expect(stageHtml).toContain('class="ah-approval-card"');
    expect(stageHtml).toContain('class="ah-question-card"');

    const foldedDockHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubComposerDock, {
          queue: agentHub.queue,
          startingTurn: agentHub.startingTurn,
          controlPhase: agentHub.controlPhase,
          hasPendingOptimisticPrompt: agentHub.hasPendingOptimisticPrompt,
          pushToast: agentHub.pushToast,
          sendSessionCommand: agentHub.sendSessionCommand,
          session,
          sessionScopeKey: `ah:${session.runnerId}::${session.hubSessionId}`,
          runnerLabel: 'MacBook',
          modelOptions: [],
          codexGoal: false,
          canSendGoalNow: false,
          isMobile: true,
          isEn: false,
          isRemoteRunning: false,
          cmdBusy: false,
          controlPending: false,
          browserOnline: true,
          canDeliverNow: true,
          canSteer: false,
          syncDrafts: false,
          folded: true,
          onExpandFolded: () => {},
          onDispatchPayload: async () => true,
        }),
      ),
    );
    expect(foldedDockHtml).toContain('is-floating-compact');
    expect(foldedDockHtml).toContain('<textarea');
    expect(foldedDockHtml).toContain('is-add-plus');
    expect(foldedDockHtml).not.toContain('remote-composer-folded');
  });
});

describe('useRemoteInterventionFocusHandoff with live textarea composer', () => {
  it('hands focus directly to textarea when the last intervention resolves', () => {
    const focusListeners: Array<(event: FocusEvent) => void> = [];
    const inputFocus = vi.fn();
    const textareaEl = { focus: inputFocus } as unknown as HTMLElement;
    const cardButton = {
      closest: (sel: string) => (sel === `[${INTERVENTION_ATTR}]` ? ({} as Element) : null),
    } as unknown as HTMLElement;
    const body = {} as HTMLElement;
    const doc = {
      body,
      activeElement: body as Element | null,
      addEventListener: (type: string, fn: (event: FocusEvent) => void) => {
        if (type === 'focusin') focusListeners.push(fn);
      },
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('document', doc);

    const approval = {
      id: 'req-42',
      hubSessionId: 'hub-1',
      runnerId: 'runner-1',
      toolName: 'Bash',
      summary: 'Approve',
      createdAtMs: 1,
    } as RemoteApproval;

    const hook = mountHook(
      (props: { approvals: RemoteApproval[] }) => useRemoteInterventionFocusHandoff('runner-1', props.approvals, []),
      { approvals: [approval] },
    );

    (hook.current.interventionsRef as { current: unknown }).current = {
      contains: (target: Node | null) => target === cardButton,
      querySelector: () => null,
    };
    (hook.current.composerDockRef as { current: unknown }).current = {
      querySelector: (selector: string) => (selector.includes('textarea') ? textareaEl : null),
    };

    // Simulate user focusing a control inside the approval card.
    for (const listener of focusListeners) {
      listener({ target: cardButton } as unknown as FocusEvent);
    }

    // Approval resolves and unmounts, leaving document.activeElement at document.body.
    doc.activeElement = body;
    hook.rerender({ approvals: [] });

    expect(inputFocus).toHaveBeenCalledWith({ preventScroll: true });
    hook.unmount();
  });
});

describe('reading anchor stability across fold/unfold dock height changes', () => {
  it('preserves the visible message anchor without fold-unfold bounce when .ah-stage-scroll resizes', () => {
    let resizeCallback: (() => void) | null = null;
    class FakeResizeObserver {
      constructor(cb: () => void) {
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const listeners = new Map<string, Set<EventListener>>();
    let scrollTop = 1400;
    let clientHeight = 635;
    const scrollHeight = 2400;
    const cardTopInDoc = 1420; // Fixed document position of message card "msg-12"

    const card = {
      dataset: { messageId: 'msg-12' },
      offsetHeight: 80,
      getBoundingClientRect: () => ({
        top: cardTopInDoc - scrollTop,
        bottom: cardTopInDoc - scrollTop + 80,
        height: 80,
      }),
    } as unknown as HTMLElement;

    const host = {
      get scrollTop() { return scrollTop; },
      set scrollTop(v: number) { scrollTop = v; },
      get scrollHeight() { return scrollHeight; },
      get clientHeight() { return clientHeight; },
      offsetWidth: 390,
      clientWidth: 390,
      style: { overflowAnchor: '', setProperty: vi.fn() },
      getBoundingClientRect: () => ({ top: 0, bottom: clientHeight, height: clientHeight }),
      querySelector: (sel: string) => (sel.includes('msg-12') ? card : null),
      querySelectorAll: () => [card],
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
      scrollTo: vi.fn(),
    } as unknown as HTMLElement;

    const stage = mountHook(
      () =>
        useOsmatChatViewportStage({
          getScrollHost: () => host,
          sessionScopeKey: 'ah:r1::s1',
          hasItems: true,
          isLoading: false,
          contentVersion: 1,
        }),
      undefined,
    );

    const fold = mountHook(
      (props: UseMobileComposerFoldOptions) => useMobileComposerFold(props),
      { enabled: true, resetKey: 'ah:r1::s1' },
    );

    // User scrolls up from 1400 -> 1360 to trigger fold.
    scrollTop = 1400;
    fold.current.onScroll(makeScrollEvent(scrollTop, scrollHeight, clientHeight));
    scrollTop = 1360;
    for (const fn of listeners.get('scroll') ?? []) fn({ target: host } as unknown as Event);
    fold.current.onScroll(makeScrollEvent(scrollTop, scrollHeight, clientHeight));
    fold.rerender();

    expect(fold.current.folded).toBe(true);
    const anchorBeforeFold = readMessageAnchor('ah:r1::s1');
    expect(anchorBeforeFold).toEqual({ id: 'msg-12', offset: 60 });

    // Dock folds: .ah-stage-scroll grows by +58px, triggering ResizeObserver.
    clientHeight = 693;
    resizeCallback?.();
    expect(scrollTop).toBe(1360);
    expect(card.getBoundingClientRect().top).toBe(60);
    expect(fold.current.folded).toBe(true);

    // User expands folded pill: .ah-stage-scroll shrinks back by -58px, triggering ResizeObserver.
    fold.current.expand();
    fold.rerender();
    clientHeight = 635;
    resizeCallback?.();
    expect(scrollTop).toBe(1360);
    expect(card.getBoundingClientRect().top).toBe(60);
    expect(fold.current.folded).toBe(false);

    fold.unmount();
    stage.unmount();
  });
});

describe('programmatic scroll guard and cached stage baseline sync', () => {
  function createStageHost(initial: { scrollTop: number; scrollHeight: number; clientHeight: number; cardTop: number }) {
    const state = { ...initial, writes: 0 };
    const listeners = new Map<string, Set<EventListener>>();
    const card = {
      dataset: { messageId: 'msg-12' },
      offsetHeight: 80,
      getBoundingClientRect: () => ({ top: state.cardTop - state.scrollTop, bottom: state.cardTop - state.scrollTop + 80, height: 80 }),
    } as unknown as HTMLElement;
    const clamp = (v: number) => Math.max(0, Math.min(v, Math.max(0, state.scrollHeight - state.clientHeight)));
    const host = {
      get scrollTop() { return state.scrollTop; },
      set scrollTop(v: number) { state.writes += 1; state.scrollTop = clamp(v); },
      get scrollHeight() { return state.scrollHeight; },
      get clientHeight() { return state.clientHeight; },
      offsetWidth: 390,
      clientWidth: 390,
      style: { overflowAnchor: '', setProperty: vi.fn() },
      getBoundingClientRect: () => ({ top: 0, bottom: state.clientHeight, height: state.clientHeight }),
      querySelector: (sel: string) => (sel.includes('msg-12') || sel.includes('data-message-id') ? card : null),
      querySelectorAll: () => [card],
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => { listeners.get(type)?.delete(fn); },
      scrollTo: vi.fn((opts?: ScrollToOptions) => { if (typeof opts?.top === 'number') state.scrollTop = clamp(opts.top); }),
    } as unknown as HTMLElement;
    const fireNativeScroll = (foldOnScroll: (e: UIEvent<HTMLDivElement>) => void) => {
      foldOnScroll({ currentTarget: host as unknown as HTMLDivElement } as UIEvent<HTMLDivElement>);
      for (const fn of listeners.get('scroll') ?? []) fn({ target: host } as unknown as Event);
    };
    return { state, card, host, fireNativeScroll };
  }

  it('keeps composer folded and anchor stable during Load earlier programmatic jump', () => {
    const { state, card, host, fireNativeScroll } = createStageHost({ scrollTop: 1400, scrollHeight: 2400, clientHeight: 635, cardTop: 1460 });
    const stage = mountHook(
      (v: number) => useOsmatChatViewportStage({ getScrollHost: () => host, sessionScopeKey: 'ah:r1::load', hasItems: true, isLoading: false, contentVersion: v }),
      1,
    );
    const fold = mountHook(
      (props: UseMobileComposerFoldOptions) => useMobileComposerFold(props),
      { enabled: true, resetKey: 'ah:r1::load', getScrollHost: () => host },
    );
    state.scrollTop = 1340;
    fireNativeScroll(fold.current.onScroll);
    fold.rerender();
    expect(fold.current.folded).toBe(true);
    expect(card.getBoundingClientRect().top).toBe(120);

    // Load earlier prepends +600px above current anchor -> stage writes host.scrollTop = 1940.
    stage.current.keepHistoryPosition(0);
    state.scrollHeight = 3000;
    state.cardTop = 2060;
    stage.rerender(2);
    expect(state.scrollTop).toBe(1940);
    fireNativeScroll(fold.current.onScroll);
    fold.rerender();
    expect(fold.current.folded).toBe(true);
    expect(fold.current.lastScrollTopRef.current).toBe(1940);
    expect(card.getBoundingClientRect().top).toBe(120);
    fold.unmount();
    stage.unmount();
  });

  it('does not falsely fold on display-toggle collapse or browser shrink clamp without JS write', () => {
    const { state, host, fireNativeScroll } = createStageHost({ scrollTop: 1500, scrollHeight: 2400, clientHeight: 635, cardTop: 1560 });
    const stage = mountHook(
      (v: number) => useOsmatChatViewportStage({ getScrollHost: () => host, sessionScopeKey: 'local:collapse', hasItems: true, isLoading: false, contentVersion: v }),
      1,
    );
    const fold = mountHook(
      (props: UseMobileComposerFoldOptions) => useMobileComposerFold(props),
      { enabled: true, resetKey: 'local:collapse', getScrollHost: () => host },
    );
    state.scrollTop = 1500;
    fireNativeScroll(fold.current.onScroll);
    fold.rerender();
    expect(fold.current.folded).toBe(true);
    fold.current.expand();
    fold.rerender();
    expect(fold.current.folded).toBe(false);

    // Display toggle (e.g. showToolActivity off) shrinks content above -> stage writes smaller scrollTop (1300).
    state.scrollHeight = 2200;
    state.cardTop = 1360;
    stage.rerender(2);
    expect(state.scrollTop).toBe(1300);
    fireNativeScroll(fold.current.onScroll);
    fold.rerender();
    expect(fold.current.folded).toBe(false);

    // Browser shrink clamp without JS write: browser clamps scrollTop to maxTop before notifyStreamingFrame.
    const writesBefore = state.writes;
    state.scrollHeight = 1635;
    state.cardTop = 1080;
    state.scrollTop = 1000;
    stage.rerender(3);
    expect(state.writes).toBe(writesBefore);
    fireNativeScroll(fold.current.onScroll);
    fold.rerender();
    expect(fold.current.folded).toBe(false);
    fold.unmount();
    stage.unmount();
  });

  it('syncs baseline to host.scrollTop on cached stage return and folds on first upward scroll', () => {
    const { state, host, fireNativeScroll } = createStageHost({ scrollTop: 1500, scrollHeight: 2600, clientHeight: 635, cardTop: 1560 });
    markProgrammaticScrollTop(host, 1500);
    const fold = mountHook(
      (props: UseMobileComposerFoldOptions) => useMobileComposerFold(props),
      { enabled: false, resetKey: 'local:cached', getScrollHost: () => host },
    );
    fold.rerender({ enabled: true, resetKey: 'local:cached', getScrollHost: () => host });
    expect(fold.current.lastScrollTopRef.current).toBe(1500);
    state.scrollTop = 1300;
    fireNativeScroll(fold.current.onScroll);
    fold.rerender();
    expect(fold.current.folded).toBe(true);
    fold.unmount();
  });

  it('tolerates sub-pixel CSS zoom rounding, handles same-frame user scroll, and keeps Jump to latest unfolding', () => {
    vi.stubGlobal('document', { documentElement: { style: { zoom: '0.75' } } });
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      matchMedia: () => ({ matches: true }),
    });
    const { state, host, fireNativeScroll } = createStageHost({ scrollTop: 1600, scrollHeight: 2600, clientHeight: 635, cardTop: 1660 });
    const stage = mountHook(
      () => useOsmatChatViewportStage({ getScrollHost: () => host, sessionScopeKey: 'ah:r1::zoom', hasItems: true, isLoading: false, contentVersion: 1 }),
      undefined,
    );
    const fold = mountHook(
      (props: UseMobileComposerFoldOptions) => useMobileComposerFold(props),
      { enabled: true, resetKey: 'ah:r1::zoom', getScrollHost: () => host },
    );

    // Programmatic write at 1600 arrives with +2.5px sub-pixel zoom drift (within resolveBottomEpsilon(0.75) === 3).
    markProgrammaticScrollTop(host, 1600);
    state.scrollTop = 1602.5;
    fireNativeScroll(fold.current.onScroll);
    fold.rerender();
    expect(fold.current.folded).toBe(false);
    expect(fold.current.lastScrollTopRef.current).toBe(1602.5);

    // Same-frame user upward scroll coalesced with programmatic write uses programmaticTop (1600) as prevTop and folds.
    markProgrammaticScrollTop(host, 1600);
    state.scrollTop = 1540;
    fireNativeScroll(fold.current.onScroll);
    fold.rerender();
    expect(fold.current.folded).toBe(true);

    // Jump to latest (scrollToBottom) is NOT suppressed and unfolds the composer at the bottom.
    stage.current.scrollToBottom();
    fireNativeScroll(fold.current.onScroll);
    fold.rerender();
    expect(fold.current.folded).toBe(false);
    fold.unmount();
    stage.unmount();
  });
});
