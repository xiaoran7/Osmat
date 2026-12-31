/**
 * Osmat — High-Risk Approval Two-Step Guard & Shared Risk Badge Policy Tests.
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
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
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
      const cleanup = item.create();
      harness.effects[item.index] = { deps: item.deps, cleanup };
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

import { AgentHubApprovalCard } from '../src/components/AgentHubApprovalCard';
import { approvalRiskBadgeMeta, isHighRiskApproval, resolveApprovalApproveClick } from '../src/lib/approvalReview';
import type { RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { GlobalRemoteApproval } from '../src/state/agentHubFsm';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) walk(item);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if ('type' in el && 'props' in el) {
      if (predicate(el)) results.push(el);
      walk(el.props?.children);
    }
  };
  walk(node);
  return results;
}

function collectText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(collectText).join('');
  const el = node as ReactElement<Record<string, unknown>>;
  return collectText(el.props?.children);
}

function makeSession(overrides: Partial<RemoteSessionInfo> = {}): RemoteSessionInfo {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    title: 'Test Session',
    agent: 'claude',
    workspacePath: '/srv/app/web-console',
    executionState: 'waiting_approval',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    currentTurnId: 'turn-1',
    ...overrides,
  };
}

function makeApproval(overrides: Partial<GlobalRemoteApproval> = {}): GlobalRemoteApproval {
  return {
    runnerId: 'runner-1',
    hubSessionId: 'hub-1',
    hostGeneration: 'gen-1',
    turnId: 'turn-1',
    approvalId: 'appr-high-1',
    toolName: 'Bash',
    description: 'Clean dist directory and untracked files',
    path: '/srv/app/web-console',
    commandPreview: 'rm -rf dist && git clean -fd',
    diff: '- old\n+ new',
    riskLevel: 'high',
    ...overrides,
  };
}

function makeAgentHub(overrides: Partial<AgentHubGlobalStore> = {}): AgentHubGlobalStore {
  return {
    browserOnline: true,
    cmdBusy: false,
    resolvingIds: new Set<string>(),
    refreshSnapshot: vi.fn(async () => {}),
    refreshActiveHistory: vi.fn(async () => {}),
    sendSessionCommand: vi.fn(async () => true),
    resolveApproval: vi.fn(async () => 'confirmed' as const),
    ...overrides,
  } as unknown as AgentHubGlobalStore;
}

describe('approvalReview shared policy', () => {
  it('requires two-step confirmation for high-risk approvals and dispatches immediately otherwise', () => {
    expect(isHighRiskApproval('high')).toBe(true);
    expect(isHighRiskApproval(' HIGH ')).toBe(true);
    expect(isHighRiskApproval('medium')).toBe(false);
    expect(isHighRiskApproval('low')).toBe(false);
    expect(isHighRiskApproval(undefined)).toBe(false);

    expect(resolveApprovalApproveClick('high', false)).toBe('enter_confirmation');
    expect(resolveApprovalApproveClick(' HIGH ', false)).toBe('enter_confirmation');
    expect(resolveApprovalApproveClick('high', true)).toBe('dispatch');
    expect(resolveApprovalApproveClick('medium', false)).toBe('dispatch');
    expect(resolveApprovalApproveClick('low', false)).toBe('dispatch');
    expect(resolveApprovalApproveClick(undefined, false)).toBe('dispatch');
  });

  it('maps risk levels to unified badge metadata with fallback controlled label', () => {
    expect(approvalRiskBadgeMeta('high', false)).toEqual({ level: 'high', label: '高风险', tone: 'danger' });
    expect(approvalRiskBadgeMeta('medium', false)).toEqual({ level: 'medium', label: '中风险', tone: 'warn' });
    expect(approvalRiskBadgeMeta('low', false)).toEqual({ level: 'low', label: '低风险', tone: 'muted' });
    expect(approvalRiskBadgeMeta(undefined, false)).toEqual({ level: 'controlled', label: '受控操作', tone: 'muted' });
    expect(approvalRiskBadgeMeta('', true)).toEqual({ level: 'controlled', label: 'Controlled', tone: 'muted' });
    expect(approvalRiskBadgeMeta('high', true)).toEqual({ level: 'high', label: 'High risk', tone: 'danger' });
  });
});

describe('AgentHubApprovalCard high-risk two-step guard', () => {
  afterEach(() => {
    activeHarness = null;
  });

  it('requires two deliberate clicks for high-risk approvals, preserves command/path/diff, and uses solid danger styling', async () => {
    let finishResolve!: (value: 'confirmed' | 'pending' | 'already_resolved' | false) => void;
    const resolveApproval = vi.fn(
      () => new Promise<'confirmed' | 'pending' | 'already_resolved' | false>((resolve) => { finishResolve = resolve; }),
    );
    const harness = createHookHarness();
    const approval = makeApproval({ riskLevel: 'high' });
    const props = {
      approval,
      session: makeSession(),
      agentHub: makeAgentHub({ resolveApproval }),
      isEn: false,
    };

    const renderCard = () => {
      activeHarness = harness;
      harness.cursor = 0;
      const tree = AgentHubApprovalCard(props);
      flushEffects(harness);
      activeHarness = null;
      return tree;
    };

    // Initial state: standard primary approve button + high-risk badge
    const initialTree = renderCard();
    const badge = findElements(initialTree, (el) => el.type === 'span' && String(el.props.className).includes('pill-danger'))[0]!;
    expect(collectText(badge)).toBe('高风险');

    const allowBtn = findElements(initialTree, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
    expect(collectText(allowBtn)).toContain('允许一次');

    // First click: enters confirmation state without dispatching resolveApproval
    (allowBtn.props.onClick as () => void)();
    expect(resolveApproval).not.toHaveBeenCalled();

    const confirmTree = renderCard();
    expect(findElements(confirmTree, (el) => el.type === 'section')[0]?.props['data-confirming-high-risk']).toBe('true');

    // Command preview, path, and diff remain unobstructed during confirmation
    const confirmText = collectText(confirmTree);
    expect(confirmText).toContain('rm -rf dist && git clean -fd');
    expect(confirmText).toContain('/srv/app/web-console');
    expect(confirmText).toContain('- old\n+ new');
    expect(confirmText).toContain('高风险操作，请再次确认后执行');

    const confirmButtons = findElements(confirmTree, (el) => el.type === 'button');
    expect(confirmButtons).toHaveLength(2);
    expect(collectText(confirmButtons[0])).toBe('取消');
    expect(collectText(confirmButtons[1])).toContain('确认批准');
    expect(String(confirmButtons[1]?.props.className)).toContain('btn-danger');
    expect(String(confirmButtons[1]?.props.className)).toContain('is-solid');

    // Second click on Confirm approve dispatches once and enters submitting state
    (confirmButtons[1]!.props.onClick as () => void)();
    expect(resolveApproval).toHaveBeenCalledTimes(1);
    expect(resolveApproval).toHaveBeenCalledWith(approval, true, 'runner-1');

    const submittingTree = renderCard();
    expect(findElements(submittingTree, (el) => el.type === 'section')[0]?.props['aria-busy']).toBe(true);

    finishResolve('confirmed');
    await Promise.resolve();
    await Promise.resolve();
    expect(renderCard()).toBeNull();
    unmountHarness(harness);
  });

  it('dispatches low-risk, medium-risk, and unspecified-risk approvals on first click and renders fallback badge', () => {
    for (const [riskLevel, expectedLabel, expectedPill] of [
      ['low', '低风险', 'pill-muted'],
      ['medium', '中风险', 'pill-warn'],
      [undefined, '受控操作', 'pill-muted'],
    ] as const) {
      const resolveApproval = vi.fn(async () => 'confirmed' as const);
      const harness = createHookHarness();
      const approval = makeApproval({ riskLevel });
      const props = {
        approval,
        session: makeSession(),
        agentHub: makeAgentHub({ resolveApproval }),
        isEn: false,
      };

      activeHarness = harness;
      harness.cursor = 0;
      const tree = AgentHubApprovalCard(props);
      flushEffects(harness);
      activeHarness = null;

      const badge = findElements(tree, (el) => el.type === 'span' && String(el.props.className).includes(expectedPill))[0]!;
      expect(collectText(badge)).toBe(expectedLabel);

      const allowBtn = findElements(tree, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
      (allowBtn.props.onClick as () => void)();
      expect(resolveApproval).toHaveBeenCalledTimes(1);
      expect(resolveApproval).toHaveBeenCalledWith(approval, true, 'runner-1');
      unmountHarness(harness);
    }
  });

  it('resets confirmation on Cancel click, Escape key, approvalId change, and session disconnect, and restores focus', () => {
    const resolveApproval = vi.fn(async () => 'confirmed' as const);
    const harness = createHookHarness();
    let currentApproval = makeApproval({ approvalId: 'appr-1', riskLevel: 'high' });
    let currentSession = makeSession({ online: true });
    const agentHub = makeAgentHub({ resolveApproval });

    const approveFocus = vi.fn();
    const cancelFocus = vi.fn();

    const renderCard = () => {
      activeHarness = harness;
      harness.cursor = 0;
      const tree = AgentHubApprovalCard({
        approval: currentApproval,
        session: currentSession,
        agentHub,
        isEn: false,
      });
      // Wire button refs before flushing focus effect
      const buttons = findElements(tree, (el) => el.type === 'button');
      for (const btn of buttons) {
        const ref = btn.props.ref as { current: unknown } | undefined;
        if (!ref) continue;
        const label = collectText(btn);
        if (label.includes('取消')) ref.current = { focus: cancelFocus };
        if (label.includes('允许一次')) ref.current = { focus: approveFocus };
      }
      flushEffects(harness);
      activeHarness = null;
      return tree;
    };

    const enterConfirmation = () => {
      const tree = renderCard();
      const allowBtn = findElements(tree, (el) => el.type === 'button' && String(el.props.className).includes('btn-primary'))[0]!;
      (allowBtn.props.onClick as () => void)();
      const confirming = renderCard();
      expect(findElements(confirming, (el) => el.type === 'section')[0]?.props['data-confirming-high-risk']).toBe('true');
      return confirming;
    };

    // 1. Cancel button exits confirmation and moves focus back to approve button
    const confirm1 = enterConfirmation();
    expect(cancelFocus).toHaveBeenCalledTimes(1);
    const cancelBtn = findElements(confirm1, (el) => el.type === 'button')[0]!;
    (cancelBtn.props.onClick as () => void)();
    const afterCancel = renderCard();
    expect(findElements(afterCancel, (el) => el.type === 'section')[0]?.props['data-confirming-high-risk']).toBeUndefined();
    expect(approveFocus).toHaveBeenCalledTimes(1);
    expect(resolveApproval).not.toHaveBeenCalled();

    // 2. Escape key exits confirmation and prevents default
    const confirm2 = enterConfirmation();
    const section = findElements(confirm2, (el) => el.type === 'section')[0]!;
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    (section.props.onKeyDown as (ev: { key: string; preventDefault: () => void; stopPropagation: () => void }) => void)({
      key: 'Escape',
      preventDefault,
      stopPropagation,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    const afterEscape = renderCard();
    expect(findElements(afterEscape, (el) => el.type === 'section')[0]?.props['data-confirming-high-risk']).toBeUndefined();
    expect(approveFocus).toHaveBeenCalledTimes(2);

    // 3. Changing approvalId resets confirmation immediately
    enterConfirmation();
    currentApproval = makeApproval({ approvalId: 'appr-2', riskLevel: 'high' });
    const afterApprovalChange = renderCard();
    expect(findElements(afterApprovalChange, (el) => el.type === 'section')[0]?.props['data-confirming-high-risk']).toBeUndefined();

    // 4. Session disconnect clears confirmation and does not resurrect it on reconnect
    enterConfirmation();
    currentSession = makeSession({ online: false });
    const offlineTree = renderCard();
    expect(findElements(offlineTree, (el) => el.type === 'section')[0]?.props['data-confirming-high-risk']).toBeUndefined();
    currentSession = makeSession({ online: true });
    const reconnectedTree = renderCard();
    expect(findElements(reconnectedTree, (el) => el.type === 'section')[0]?.props['data-confirming-high-risk']).toBeUndefined();

    expect(resolveApproval).not.toHaveBeenCalled();
    unmountHarness(harness);
  });
});
