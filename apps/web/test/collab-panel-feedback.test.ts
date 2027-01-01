/**
 * Behavioral regression tests for ContextCollabPanel error-state isolation,
 * polling persistence, HTTP error feedback, and network rejection handling.
 * Author: Tanner
 */
import { type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepoCollabOverview, WorktreeSlotRecord } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';

interface EffectRecord {
  fn: () => void | (() => void);
  deps?: unknown[];
  cleanup?: () => void;
}

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effectIdx: number;
  effectRecords: EffectRecord[];
  pendingEffectIndices: number[];
  callbackIdx: number;
  callbackRecords: Array<{ fn: unknown; deps?: unknown[] }>;
}

function depsEqual(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const hooks = {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      const idx = h.callbackIdx++;
      const prev = h.callbackRecords[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        h.callbackRecords[idx] = { fn, deps };
      }
      return h.callbackRecords[idx].fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
    useId() {
      return harnessBox.current ? 'collab-feedback-test-id' : actual.useId();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effectRecords[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        h.effectRecords[idx] = { fn, deps, cleanup: prev?.cleanup };
        h.pendingEffectIndices.push(idx);
      }
    },
  };
  return { ...hooks, useLayoutEffect: hooks.useEffect };
});

import { ContextCollabPanel } from '../src/components/ContextCollabPanel';
import { MESSAGES } from '../src/i18n/messages';

function makeStore(overrides?: Partial<OsmatProductStore>): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/repo',
    selectedAgentId: 'osmat',
    hostCapabilities: { workspaceRoot: '/repo' },
    pushToast: vi.fn(),
    selectWorkspacePath: vi.fn(),
    createNewSession: vi.fn(),
    refreshWorkspaceGit: vi.fn(),
    ...overrides,
  } as unknown as OsmatProductStore;
}

function makeSlot(overrides?: Partial<WorktreeSlotRecord>): WorktreeSlotRecord {
  return {
    slotId: 'slot_1',
    repoKey: 'repo-1',
    mainRepoPath: '/repo',
    worktreePath: '/wt/slot_1',
    branchName: 'osmat/slot/slot-1',
    baseBranch: 'main',
    taskTitle: 'Slot 1 Auth',
    intentSummary: 'Update auth flow',
    status: 'active',
    portOffset: 10,
    linkedNodeModules: true,
    copiedIncludes: [],
    changedFiles: ['src/auth.ts'],
    additions: 12,
    deletions: 3,
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    ...overrides,
  };
}

function makeOverview(overrides?: Partial<RepoCollabOverview>): RepoCollabOverview {
  return {
    repoKey: 'repo-1',
    repoRoot: '/repo',
    isGitRepo: true,
    baseBranch: 'main',
    mainDirtyFiles: [],
    recommendation: {
      recommendedMode: 'isolated_worktree',
      reason: 'Use isolated worktree',
      activeWriterCount: 1,
      conflictingRunIds: [],
    },
    leases: [],
    slots: [makeSlot()],
    overlaps: [],
    decisions: [
      {
        decisionId: 'dec_1',
        repoKey: 'repo-1',
        summary: 'Keep PKCE verifier flow',
        doNotRevert: true,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    ],
    recentChanges: [],
    resourceLocks: [],
    defaultHotspots: [],
    ...overrides,
  };
}

function createHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    stateIdx: 0,
    refIdx: 0,
    effectIdx: 0,
    effectRecords: [],
    pendingEffectIndices: [],
    callbackIdx: 0,
    callbackRecords: [],
  };
}

function renderPanel(
  harness: HookHarness,
  props: { store: OsmatProductStore; active?: boolean; refresh?: number },
): ReactElement {
  harnessBox.current = harness;
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.effectIdx = 0;
  harness.callbackIdx = 0;
  const out = ContextCollabPanel(props) as ReactElement;
  const pending = harness.pendingEffectIndices.splice(0);
  for (const idx of pending) {
    const rec = harness.effectRecords[idx];
    rec.cleanup?.();
    const nextCleanup = rec.fn();
    rec.cleanup = typeof nextCleanup === 'function' ? nextCleanup : undefined;
  }
  return out;
}

function unmountHarness(harness: HookHarness | null) {
  if (!harness) return;
  for (const rec of harness.effectRecords) {
    rec?.cleanup?.();
    if (rec) rec.cleanup = undefined;
  }
}

function findElement(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props && predicate(el)) return el;
  return findElement(el.props?.children, predicate);
}

function findButtonByText(
  node: unknown,
  label: string,
): ReactElement<{ onClick?: () => Promise<void> | void; disabled?: boolean }> | null {
  return findElement(
    node,
    (el) => el.type === 'button' && renderToStaticMarkup(el).includes(label),
  ) as ReactElement<{ onClick?: () => Promise<void> | void; disabled?: boolean }> | null;
}

function getAlertText(tree: ReactElement): string | null {
  const alertEl = findElement(tree, (el) => el.props?.role === 'alert');
  return alertEl ? renderToStaticMarkup(alertEl) : null;
}

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  unmountHarness(harnessBox.current);
  harnessBox.current = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('ContextCollabPanel error-state isolation & mutation feedback', () => {
  it('keeps merge conflict role="alert" across 3s background polls and clears only on dismiss, manual refresh, workspace switch, or retry success', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { hidden: false });

    let mergeShouldFail = true;
    let overviewCalls = 0;
    const conflictMsg = 'Rebase onto main conflicted on: src/auth.ts.';

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v1/collab/overview')) {
        overviewCalls += 1;
        return { ok: true, status: 200, json: async () => ({ ok: true, overview: makeOverview() }) };
      }
      if (url.includes('/merge')) {
        if (mergeShouldFail) {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              ok: false,
              slotId: 'slot_1',
              code: 'REBASE_CONFLICT',
              error: conflictMsg,
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, slotId: 'slot_1', baseBranch: 'main', mergedCommit: 'abc1234' }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const harness = createHarness();
    const store = makeStore();

    renderPanel(harness, { store, active: true, refresh: 0 });
    await flushMicrotasks();

    // 1. Trigger failing merge -> alert appears
    let tree = renderPanel(harness, { store, active: true, refresh: 0 });
    findButtonByText(tree, MESSAGES.zh.collabSequentialMerge)!.props.onClick?.();
    await flushMicrotasks();

    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain(conflictMsg);

    // 2. Advance across two 3-second background polls -> alert MUST persist
    const callsBeforePoll = overviewCalls;
    await vi.advanceTimersByTimeAsync(6_000);
    await flushMicrotasks();
    expect(overviewCalls).toBeGreaterThanOrEqual(callsBeforePoll + 2);

    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain(conflictMsg);

    // 3. Explicit dismiss button clears alert
    const dismissBtn = findElement(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.collabDismissAlertAria,
    );
    expect(dismissBtn).not.toBeNull();
    (dismissBtn!.props.onClick as () => void)();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toBeNull();

    // 4. Trigger conflict again -> manual refresh button clears alert
    findButtonByText(tree, MESSAGES.zh.collabSequentialMerge)!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain(conflictMsg);

    const refreshBtn = findElement(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.collabRefreshAria,
    );
    (refreshBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toBeNull();

    // 5. Trigger conflict again -> sidebar refresh prop increment clears alert
    findButtonByText(tree, MESSAGES.zh.collabSequentialMerge)!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain(conflictMsg);

    renderPanel(harness, { store, active: true, refresh: 1 });
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 1 });
    expect(getAlertText(tree)).toBeNull();

    // 6. Trigger conflict again -> workspace switch clears alert
    findButtonByText(tree, MESSAGES.zh.collabSequentialMerge)!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 1 });
    expect(getAlertText(tree)).toContain(conflictMsg);

    const storeB = makeStore({ selectedWorkspacePath: '/repo-b' });
    renderPanel(harness, { store: storeB, active: true, refresh: 1 });
    await flushMicrotasks();
    tree = renderPanel(harness, { store: storeB, active: true, refresh: 1 });
    expect(getAlertText(tree)).toBeNull();

    // 7. Trigger conflict again -> successful retry clears alert
    findButtonByText(tree, MESSAGES.zh.collabSequentialMerge)!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel(harness, { store: storeB, active: true, refresh: 1 });
    expect(getAlertText(tree)).toContain(conflictMsg);

    mergeShouldFail = false;
    findButtonByText(tree, MESSAGES.zh.collabSequentialMerge)!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel(harness, { store: storeB, active: true, refresh: 1 });
    expect(getAlertText(tree)).toBeNull();
  });

  it('auto-clears background loadError when a subsequent overview poll succeeds', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { hidden: false });

    let overviewAttempt = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      overviewAttempt += 1;
      if (overviewAttempt === 1) {
        return { ok: false, status: 503, json: async () => ({ ok: false, error: 'Hub temporarily busy' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, overview: makeOverview() }) };
    }));

    const harness = createHarness();
    const store = makeStore();

    renderPanel(harness, { store, active: true, refresh: 0 });
    await flushMicrotasks();
    let tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain('Hub temporarily busy');

    await vi.advanceTimersByTimeAsync(3_000);
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toBeNull();
  });

  it('surfaces !res.ok HTTP errors and bilingual fallbacks for add/remove decisions while preserving draft input', async () => {
    expect(MESSAGES.zh.collabDecisionRecordFailed).toBeTruthy();
    expect(MESSAGES.en.collabDecisionRecordFailed).toBeTruthy();
    expect(MESSAGES.zh.collabDecisionRemoveFailed).toBeTruthy();
    expect(MESSAGES.en.collabDecisionRemoveFailed).toBeTruthy();

    const addResponses = [
      { ok: false, status: 500, json: async () => ({ ok: false, error: 'Decision ledger locked' }) },
      { ok: false, status: 403, json: async () => ({ ok: false, message: 'Read-only workspace' }) },
      { ok: false, status: 500, json: async () => ({}) },
    ];
    const removeResponses = [
      { ok: false, status: 403, json: async () => ({ ok: false, error: 'Pinned decision cannot be removed' }) },
      { ok: false, status: 500, json: async () => ({}) },
    ];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/collab/overview')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, overview: makeOverview() }) };
      }
      if (url.includes('/v1/collab/decisions') && init?.method === 'POST') {
        return addResponses.shift()!;
      }
      if (url.includes('/v1/collab/decisions/') && init?.method === 'DELETE') {
        return removeResponses.shift()!;
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    const harness = createHarness();
    const store = makeStore();

    renderPanel(harness, { store, active: true, refresh: 0 });
    await flushMicrotasks();

    let tree = renderPanel(harness, { store, active: true, refresh: 0 });
    const decisionInput = findElement(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === MESSAGES.zh.collabDecisionAria,
    );
    expect(decisionInput).not.toBeNull();
    (decisionInput!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Never downgrade TLS 1.3' },
    });

    // 1. POST returns 500 with error field -> shown in alert, draft preserved
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    findButtonByText(tree, MESSAGES.zh.collabDecisionAddBtn)!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain('Decision ledger locked');
    expect(store.pushToast).not.toHaveBeenCalled();
    const retainedInput = findElement(
      tree,
      (el) => el.type === 'input' && el.props['aria-label'] === MESSAGES.zh.collabDecisionAria,
    );
    expect(retainedInput?.props.value).toBe('Never downgrade TLS 1.3');

    // 2. POST returns 403 with message field
    findButtonByText(tree, MESSAGES.zh.collabDecisionAddBtn)!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain('Read-only workspace');

    // 3. POST returns 500 with empty body -> bilingual fallback
    findButtonByText(tree, MESSAGES.zh.collabDecisionAddBtn)!.props.onClick?.();
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain(MESSAGES.zh.collabDecisionRecordFailed);

    // 4. DELETE returns 403 with error field
    const removeBtn = findElement(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.collabDecisionRemoveAria,
    );
    expect(removeBtn).not.toBeNull();
    (removeBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain('Pinned decision cannot be removed');

    // 5. DELETE returns 500 with empty body -> bilingual fallback
    const removeBtn2 = findElement(
      tree,
      (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.collabDecisionRemoveAria,
    );
    (removeBtn2!.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderPanel(harness, { store, active: true, refresh: 0 });
    expect(getAlertText(tree)).toContain(MESSAGES.zh.collabDecisionRemoveFailed);
  });

  it('catches network fetch rejections without unhandled rejections across create, merge, discard, and decision mutations', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const rafStub = vi.fn();
    vi.stubGlobal('window', {
      requestAnimationFrame: rafStub,
      location: {
        origin: 'http://localhost:3430',
        href: 'http://localhost:3430/',
        protocol: 'http:',
        hostname: 'localhost',
        port: '3430',
        pathname: '/',
        search: '',
      },
    });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/collab/overview')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, overview: makeOverview() }) };
      }
      if (url.endsWith('/v1/collab/slots') && init?.method === 'POST') {
        throw new Error('Create network offline');
      }
      if (url.includes('/merge')) {
        throw new Error('Merge socket reset');
      }
      if (url.includes('/v1/collab/slots/slot_1') && init?.method === 'DELETE') {
        throw new Error('Discard connection refused');
      }
      if (url.endsWith('/v1/collab/decisions') && init?.method === 'POST') {
        throw new Error('Add decision timeout');
      }
      if (url.includes('/v1/collab/decisions/') && init?.method === 'DELETE') {
        throw 'non-error-rejection';
      }
      throw new Error(`Unexpected URL: ${url}`);
    }));

    try {
      const harness = createHarness();
      const store = makeStore();

      renderPanel(harness, { store, active: true, refresh: 0 });
      await flushMicrotasks();

      // 1. handleCreateSlot network failure preserves inputs and resets creating state
      let tree = renderPanel(harness, { store, active: true, refresh: 0 });
      const titleInput = findElement(
        tree,
        (el) => el.type === 'input' && el.props['aria-label'] === MESSAGES.zh.collabTaskTitleAria,
      );
      const intentInput = findElement(
        tree,
        (el) => el.type === 'input' && el.props['aria-label'] === MESSAGES.zh.collabIntentAria,
      );
      (titleInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Fix login race' } });
      (intentInput!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Keep session cookie' } });

      tree = renderPanel(harness, { store, active: true, refresh: 0 });
      findButtonByText(tree, MESSAGES.zh.collabCreateSlotBtn)!.props.onClick?.();
      await flushMicrotasks();
      tree = renderPanel(harness, { store, active: true, refresh: 0 });
      expect(getAlertText(tree)).toContain('Create network offline');
      expect(findButtonByText(tree, MESSAGES.zh.collabCreateSlotBtn)?.props.disabled).toBe(false);
      expect(
        findElement(tree, (el) => el.type === 'input' && el.props['aria-label'] === MESSAGES.zh.collabTaskTitleAria)?.props.value,
      ).toBe('Fix login race');
      expect(
        findElement(tree, (el) => el.type === 'input' && el.props['aria-label'] === MESSAGES.zh.collabIntentAria)?.props.value,
      ).toBe('Keep session cookie');

      // 2. handleMergeSlot network failure surfaces error and resets mergingId
      findButtonByText(tree, MESSAGES.zh.collabSequentialMerge)!.props.onClick?.();
      await flushMicrotasks();
      tree = renderPanel(harness, { store, active: true, refresh: 0 });
      expect(getAlertText(tree)).toContain('Merge socket reset');
      expect(findButtonByText(tree, MESSAGES.zh.collabSequentialMerge)?.props.disabled).toBe(false);

      // 3. handleDiscardDialogClose network failure surfaces error
      findButtonByText(tree, MESSAGES.zh.collabDiscardBtn)!.props.onClick?.();
      tree = renderPanel(harness, { store, active: true, refresh: 0 });
      const dialogEl = findElement(tree, (el) => el.type === 'dialog');
      expect(dialogEl).not.toBeNull();
      // Attach mock dialog ref (index 0 in harness.refs is discardDialogRef)
      harness.refs[0].current = { returnValue: 'discard', open: false, showModal: vi.fn() };
      (dialogEl!.props.onClose as () => void)();
      await flushMicrotasks();
      tree = renderPanel(harness, { store, active: true, refresh: 0 });
      expect(getAlertText(tree)).toContain('Discard connection refused');

      // 4. handleAddDecision network failure surfaces error and keeps draft
      const decisionInput = findElement(
        tree,
        (el) => el.type === 'input' && el.props['aria-label'] === MESSAGES.zh.collabDecisionAria,
      );
      (decisionInput!.props.onChange as (e: { target: { value: string } }) => void)({
        target: { value: 'Keep OAuth PKCE' },
      });
      tree = renderPanel(harness, { store, active: true, refresh: 0 });
      findButtonByText(tree, MESSAGES.zh.collabDecisionAddBtn)!.props.onClick?.();
      await flushMicrotasks();
      tree = renderPanel(harness, { store, active: true, refresh: 0 });
      expect(getAlertText(tree)).toContain('Add decision timeout');
      expect(
        findElement(tree, (el) => el.type === 'input' && el.props['aria-label'] === MESSAGES.zh.collabDecisionAria)?.props.value,
      ).toBe('Keep OAuth PKCE');

      // 5. handleRemoveDecision non-Error rejection falls back to collabRequestFailed
      const removeBtn = findElement(
        tree,
        (el) => el.type === 'button' && el.props['aria-label'] === MESSAGES.zh.collabDecisionRemoveAria,
      );
      (removeBtn!.props.onClick as () => void)();
      await flushMicrotasks();
      tree = renderPanel(harness, { store, active: true, refresh: 0 });
      expect(getAlertText(tree)).toContain(MESSAGES.zh.collabRequestFailed);

      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
