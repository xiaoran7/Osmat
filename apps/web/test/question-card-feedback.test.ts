/**
 * Osmat — AgentHubQuestionCard Store-backed Drafts, Offline Gating, Pending Polling & Inline Error Regressions.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]) {
  if (!prev || !next || prev.length !== next.length) return true;
  return prev.some((v, i) => !Object.is(v, next[i]));
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], effects: [], pendingEffects: [] };
}

function flushEffects(harness: HookHarness) {
  const queue = harness.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = harness.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      harness.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(harness: HookHarness) {
  for (const effect of harness.effects) {
    if (typeof effect?.cleanup === 'function') effect.cleanup();
  }
  harness.effects = [];
  harness.pendingEffects = [];
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId: () => (activeHarness ? 'q-card-id' : actual.useId()),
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
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import { AgentHubQuestionCard } from '../src/components/AgentHubQuestionCard';
import type { RemotePendingQuestion } from '../src/lib/agenthubRemoteFold';
import { questionAttemptKey } from '../src/state/agentHubFsm';
import {
  clearAllQuestionDrafts,
  getQuestionDraft,
  setQuestionDraft,
  type QuestionAnswerOutcome,
} from '../src/state/questionDraftStore';

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const out: ReactElement<Record<string, unknown>>[] = [];
  const visit = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) visit(item);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) out.push(el);
      visit(el.props?.children);
    }
  };
  visit(node);
  return out;
}

const sampleQuestion: RemotePendingQuestion = {
  questionId: 'q-42',
  hubSessionId: 'hub-1',
  hostGeneration: 'gen-1',
  turnId: 'turn-1',
  prompt: 'Which rollout strategy?',
  options: [{ label: 'Canary' }, { label: 'Blue-Green' }],
  multiSelect: false,
};

afterEach(() => {
  activeHarness = null;
  clearAllQuestionDrafts();
  vi.useRealTimers();
});

describe('AgentHubQuestionCard feedback, polling, and store-backed drafts', () => {
  it('polls every 3s up to 15s on pending outcome, transitions to inline alert preserving draft, and allows retry', async () => {
    vi.useFakeTimers();
    const attemptKey = questionAttemptKey('runner-1', sampleQuestion);
    const refreshSnapshot = vi.fn(async () => {});
    const refreshActiveHistory = vi.fn(async () => {});
    const onAnswer = vi
      .fn<() => Promise<QuestionAnswerOutcome>>()
      .mockResolvedValueOnce('pending')
      .mockResolvedValueOnce('confirmed');

    const harness = createHookHarness();
    const renderCard = (offline = false) => {
      activeHarness = harness;
      harness.cursor = 0;
      const tree = AgentHubQuestionCard({
        question: sampleQuestion,
        busy: false,
        offline,
        isEn: true,
        draft: getQuestionDraft(attemptKey),
        onDraftChange: next => setQuestionDraft(attemptKey, next),
        onAnswer,
        refreshSnapshot,
        refreshActiveHistory,
      });
      flushEffects(harness);
      activeHarness = null;
      return tree;
    };

    // Type custom answer and submit -> enters pending reconciliation.
    const tree1 = renderCard();
    const input1 = findElements(tree1, el => el.type === 'input' && el.props.type === 'text')[0]!;
    (input1.props.onChange as (ev: { target: { value: string } }) => void)({ target: { value: 'canary 10%' } });

    const tree2 = renderCard();
    const form = findElements(tree2, el => el.type === 'form')[0]!;
    (form.props.onSubmit as (ev: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
    await Promise.resolve();
    await Promise.resolve();

    const pendingTree = renderCard();
    const statusNodes = findElements(pendingTree, el => el.props.role === 'status');
    expect(statusNodes).toHaveLength(1);
    expect(String(statusNodes[0]?.props.className)).toContain('osmat-text-shimmer');
    expect(findElements(pendingTree, el => el.props.role === 'alert')).toHaveLength(0);
    expect(findElements(pendingTree, el => el.type === 'button' && el.props.type === 'submit')[0]?.props.disabled).toBe(true);

    // 3s tick polls snapshot and active history.
    vi.advanceTimersByTime(3000);
    expect(refreshSnapshot).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).toHaveBeenCalledWith({ silent: true, forceHello: true });
    expect(refreshActiveHistory).toHaveBeenCalledTimes(1);
    expect(refreshActiveHistory).toHaveBeenCalledWith(false, { background: true });

    // 15s deadline transitions to inline error alert while preserving the typed draft.
    vi.advanceTimersByTime(12000);
    const failedTree = renderCard();
    const alerts = findElements(failedTree, el => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(String(alerts[0]?.props.className)).toContain('ah-opt-failed');
    expect(findElements(failedTree, el => el.type === 'input' && el.props.type === 'text')[0]?.props.value).toBe('canary 10%');
    expect(findElements(failedTree, el => el.type === 'button' && el.props.type === 'submit')[0]?.props.disabled).toBe(false);

    // Unmount and remount card -> draft still intact from questionDraftStore.
    unmountHarness(harness);
    const remountHarness = createHookHarness();
    activeHarness = remountHarness;
    remountHarness.cursor = 0;
    const remountedTree = AgentHubQuestionCard({
      question: sampleQuestion,
      busy: false,
      offline: false,
      isEn: true,
      draft: getQuestionDraft(attemptKey),
      onDraftChange: next => setQuestionDraft(attemptKey, next),
      onAnswer,
      refreshSnapshot,
      refreshActiveHistory,
    });
    flushEffects(remountHarness);
    activeHarness = null;
    expect(findElements(remountedTree, el => el.type === 'input' && el.props.type === 'text')[0]?.props.value).toBe('canary 10%');
    unmountHarness(remountHarness);
  });
});
