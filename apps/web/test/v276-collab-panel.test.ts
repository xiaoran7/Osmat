/**
 * Frontend structure & behavioral regression suite for Multi-Agent Collaboration Panel (`v276-collab-panel.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement } from 'react';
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
  effects: Array<() => void | (() => void)>;
  effectIdx?: number;
  effectRecords?: EffectRecord[];
  pendingEffectIndices?: number[];
  callbackIdx?: number;
  callbackRecords?: Array<{ fn: unknown; deps?: unknown[] }>;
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
      if (h.callbackRecords) {
        const idx = h.callbackIdx ?? 0;
        h.callbackIdx = idx + 1;
        const prev = h.callbackRecords[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          h.callbackRecords[idx] = { fn, deps };
        }
        return h.callbackRecords[idx].fn;
      }
      return fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
    useId() {
      return harnessBox.current ? 'collab-test-id' : actual.useId();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      if (h.effectRecords && h.pendingEffectIndices) {
        const idx = h.effectIdx ?? 0;
        h.effectIdx = idx + 1;
        const prev = h.effectRecords[idx];
        if (!prev || !depsEqual(prev.deps, deps)) {
          h.effectRecords[idx] = { fn, deps, cleanup: prev?.cleanup };
          h.pendingEffectIndices.push(idx);
        }
        return;
      }
      h.effects.push(fn);
    },
  };
  return { ...hooks, useLayoutEffect: hooks.useEffect };
});

import { ContextCollabPanel } from '../src/components/ContextCollabPanel';
import { OsmatContextSidebar } from '../src/components/OsmatContextSidebar';
import { MESSAGES } from '../src/i18n/messages';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

const REPO_ROOT = resolve(__dirname, '../../..');

function readRepo(rel: string): string {
  return readFileSync(resolve(REPO_ROOT, rel), 'utf8');
}

function makeStore(): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    selectedWorkspacePath: '/repo',
    selectedAgentId: 'osmat',
    hostCapabilities: { workspaceRoot: '/repo' },
    pushToast: vi.fn(),
    selectWorkspacePath: vi.fn(),
    createNewSession: vi.fn(),
    refreshWorkspaceGit: vi.fn(),
  } as unknown as OsmatProductStore;
}

function makeConflictSlot(overrides?: Partial<WorktreeSlotRecord>): WorktreeSlotRecord {
  return {
    slotId: 'slot_auth2',
    repoKey: 'repo-1',
    mainRepoPath: '/repo',
    worktreePath: '/wt/slot_auth2',
    branchName: 'osmat/slot/slot-2-auth-v3',
    baseBranch: 'main',
    taskTitle: 'Slot 2 Auth V3',
    intentSummary: 'Add SAML SSO handler',
    status: 'conflict',
    portOffset: 10,
    linkedNodeModules: true,
    copiedIncludes: [],
    changedFiles: ['src/auth.ts'],
    additions: 18,
    deletions: 4,
    conflictFiles: ['src/auth.ts'],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    ...overrides,
  };
}

function makeOverview(slots: WorktreeSlotRecord[]): RepoCollabOverview {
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
    slots,
    overlaps: [],
    decisions: [],
    recentChanges: [],
    resourceLocks: [],
    defaultHotspots: [],
  };
}

function findButtonByText(node: unknown, label: string): ReactElement<{ onClick?: () => Promise<void> | void }> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButtonByText(child, label);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<{ children?: unknown; onClick?: () => Promise<void> | void }>;
  if (el.type === 'button' && renderToStaticMarkup(el).includes(label)) return el;
  return findButtonByText(el.props?.children, label);
}

function createLifecycleHarness(): HookHarness {
  return {
    states: [],
    refs: [],
    stateIdx: 0,
    refIdx: 0,
    effects: [],
    effectIdx: 0,
    effectRecords: [],
    pendingEffectIndices: [],
    callbackIdx: 0,
    callbackRecords: [],
  };
}

function renderWithHarness<T>(harness: HookHarness, renderFn: () => T): T {
  harnessBox.current = harness;
  harness.stateIdx = 0;
  harness.refIdx = 0;
  harness.effectIdx = 0;
  harness.callbackIdx = 0;
  const out = renderFn();
  if (harness.effectRecords && harness.pendingEffectIndices) {
    const pending = harness.pendingEffectIndices.splice(0);
    for (const idx of pending) {
      const rec = harness.effectRecords[idx];
      rec.cleanup?.();
      const nextCleanup = rec.fn();
      rec.cleanup = typeof nextCleanup === 'function' ? nextCleanup : undefined;
    }
  }
  return out;
}

function unmountHarness(harness: HookHarness | null) {
  if (!harness?.effectRecords) return;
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

afterEach(() => {
  unmountHarness(harnessBox.current);
  harnessBox.current = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('ContextCollabPanel & Right Sidebar Collaboration Integration', () => {
  it('registers bilingual collab tab labels and wires ContextCollabPanel into OsmatContextSidebar + viewPreloader', () => {
    expect(MESSAGES.zh.tabCollab).toBe('并行协作');
    expect(MESSAGES.en.tabCollab).toBe('Parallel Collab');

    const sidebar = readRepo('apps/web/src/components/OsmatContextSidebar.tsx');
    expect(sidebar).toContain("preloadContextPanel('collab')");
    expect(sidebar).toContain("tab === 'collab' && <ContextCollabPanel");

    const preloader = readRepo('apps/web/src/utils/viewPreloader.ts');
    expect(preloader).toContain("if (tab === 'collab')");
    expect(preloader).toContain("import('../components/ContextCollabPanel')");
  });

  it('follows modern-web-guidance (native <dialog>/<details>), ui-design anti-emoji policy, and zero added CSS !important', () => {
    const panel = readRepo('apps/web/src/components/ContextCollabPanel.tsx');
    expect(panel).toContain('<dialog');
    expect(panel).toContain('showModal()');
    expect(panel).toContain('returnValue = \'\'');
    expect(panel).not.toContain('role="dialog"');
    expect(panel).not.toContain('aria-modal');
    expect(panel).toContain('<details');
    expect(panel).toContain('<summary');
    // No native colorful emoji
    expect(panel).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);

    const css = readRepo('apps/web/src/styles/context-sidebar.css');
    const collabSection = css.slice(css.indexOf('/* Right Sidebar Multi-Agent Parallel Collaboration Panel'));
    expect(collabSection).toContain('.ctx-collab-dialog:modal');
    expect(collabSection).toContain('.ctx-collab-dialog::backdrop');
    expect(collabSection).toContain('overscroll-behavior: contain');
    expect(collabSection).toContain('interpolate-size: allow-keywords');
    expect(collabSection).not.toContain('!important');
    expect(collabSection).not.toContain('in oklch');
  });

  it('renders persisted slot.conflictIntents and recovery hint after refreshOverview', async () => {
    const slot = makeConflictSlot({
      conflictIntents: [
        {
          relPath: 'src/auth.ts',
          summaries: [
            '[Merged a1b2c3d] Slot 1 OAuth2 — Add OAuth2 PKCE login flow',
            '[Agent-Slot2: Slot 2 Auth V3] Add SAML SSO handler',
          ],
        },
      ],
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, overview: makeOverview([slot]) }),
    })));

    const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
    harnessBox.current = harness;
    const store = makeStore();

    ContextCollabPanel({ store });
    for (const eff of harness.effects.splice(0)) eff();
    await new Promise((r) => setTimeout(r, 0));

    harness.stateIdx = 0;
    harness.refIdx = 0;
    const tree = ContextCollabPanel({ store });
    const html = renderToStaticMarkup(tree as ReactElement);

    expect(html).toContain('查看冲突意图 (1)');
    expect(html).toContain('[Merged a1b2c3d] Slot 1 OAuth2 — Add OAuth2 PKCE login flow');
    expect(html).toContain('[Agent-Slot2: Slot 2 Auth V3] Add SAML SSO handler');
    expect(html).toContain('在槽位内执行 <code>git merge main</code> 解决冲突后，再次点击顺序合并');
  });

  it('retains HTTP 409 conflictIntents immediately when merge returns REBASE_CONFLICT', async () => {
    const activeSlot = makeConflictSlot({ status: 'active', conflictFiles: undefined, conflictIntents: undefined });
    const conflictSlotNoPersisted = makeConflictSlot({ status: 'conflict', conflictFiles: ['src/auth.ts'], conflictIntents: undefined });
    let overviewCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v1/collab/overview')) {
        overviewCalls += 1;
        const slot = overviewCalls === 1 ? activeSlot : conflictSlotNoPersisted;
        return { ok: true, status: 200, json: async () => ({ ok: true, overview: makeOverview([slot]) }) };
      }
      if (url.includes('/merge')) {
        return {
          ok: false,
          status: 409,
          json: async () => ({
            ok: false,
            slotId: 'slot_auth2',
            code: 'REBASE_CONFLICT',
            conflictFiles: ['src/auth.ts'],
            conflictIntents: [
              {
                relPath: 'src/auth.ts',
                summaries: ['[Merged deadbeef] Slot 1 OAuth2 — Preserve PKCE'],
              },
            ],
            error: 'Rebase onto main conflicted on: src/auth.ts.',
          }),
        };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }));

    const harness: HookHarness = { states: [], refs: [], stateIdx: 0, refIdx: 0, effects: [] };
    harnessBox.current = harness;
    const store = makeStore();

    ContextCollabPanel({ store });
    for (const eff of harness.effects.splice(0)) eff();
    await new Promise((r) => setTimeout(r, 0));

    harness.stateIdx = 0;
    harness.refIdx = 0;
    const beforeMergeTree = ContextCollabPanel({ store });
    const mergeBtn = findButtonByText(beforeMergeTree, '顺序合并');
    expect(mergeBtn).not.toBeNull();
    mergeBtn!.props.onClick?.();
    await new Promise((r) => setTimeout(r, 0));

    harness.stateIdx = 0;
    harness.refIdx = 0;
    const afterMergeTree = ContextCollabPanel({ store });
    const html = renderToStaticMarkup(createElement('div', null, afterMergeTree));

    expect(html).toContain('Rebase onto main conflicted on: src/auth.ts.');
    expect(html).toContain('查看冲突意图 (1)');
    expect(html).toContain('[Merged deadbeef] Slot 1 OAuth2 — Preserve PKCE');
    expect(html).toContain('在槽位内执行 <code>git merge main</code> 解决冲突后，再次点击顺序合并');
  });

  it('polls every 3s with AbortController only while active and visible, and reloads on refresh increment', async () => {
    vi.useFakeTimers();
    const doc = { hidden: false };
    vi.stubGlobal('document', doc);

    const signals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return { ok: true, status: 200, json: async () => ({ ok: true, overview: makeOverview([]) }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const harness = createLifecycleHarness();
    const store = makeStore();

    // Inactive: no fetch and no polling
    renderWithHarness(harness, () =>
      (ContextCollabPanel as (props: { store: OsmatProductStore; active?: boolean; refresh?: number }) => ReactElement)({
        store,
        active: false,
        refresh: 0,
      }),
    );
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Active: immediate fetch with AbortSignal
    renderWithHarness(harness, () =>
      (ContextCollabPanel as (props: { store: OsmatProductStore; active?: boolean; refresh?: number }) => ReactElement)({
        store,
        active: true,
        refresh: 0,
      }),
    );
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]?.aborted).toBe(false);

    // 3,000 ms tick while visible -> polls
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 3,000 ms tick while document.hidden -> skipped
    doc.hidden = true;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Increment refresh -> aborts previous controller and refetches immediately
    doc.hidden = false;
    const prevSignal = signals[0];
    renderWithHarness(harness, () =>
      (ContextCollabPanel as (props: { store: OsmatProductStore; active?: boolean; refresh?: number }) => ReactElement)({
        store,
        active: true,
        refresh: 1,
      }),
    );
    await Promise.resolve();
    expect(prevSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Deactivate -> aborts active controller and stops polling
    const activeSignal = signals[2];
    renderWithHarness(harness, () =>
      (ContextCollabPanel as (props: { store: OsmatProductStore; active?: boolean; refresh?: number }) => ReactElement)({
        store,
        active: false,
        refresh: 1,
      }),
    );
    expect(activeSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('refreshes the collaboration tool and unmounts it when switching to a remote session', () => {
    const baseStore = {
      ...makeStore(),
      rightSidebarOpen: true,
      rightSidebarTab: 'collab' as const,
      rightSidebarWidth: 356,
      checkpoints: [],
      streamingRun: null,
      activeSession: null,
      hostCapabilities: { workspaceRoot: '/repo', platform: 'win32' },
      setRightSidebarOpen: vi.fn(),
      refreshAgentHub: vi.fn(),
      refreshCompiledPrompt: vi.fn(),
    } as unknown as OsmatProductStore;

    const harness = createLifecycleHarness();
    const localTree = renderWithHarness(harness, () =>
      OsmatContextSidebar({ store: baseStore, isMobile: false }),
    );
    const collabEl0 = findElement(localTree, (el) => el.props && 'store' in el.props && el.props.active === true && el.props.refresh === 0);
    expect(collabEl0).not.toBeNull();

    // Clicking sidebar header refresh increments refresh prop without calling refreshAgentHub
    const refreshBtn = findElement(
      localTree,
      (el) => el.type === 'button' && (el.props['aria-label'] === '刷新' || el.props['aria-label'] === 'Refresh'),
    );
    expect(refreshBtn).not.toBeNull();
    (refreshBtn!.props.onClick as () => void)();

    const refreshedTree = renderWithHarness(harness, () =>
      OsmatContextSidebar({ store: baseStore, isMobile: false }),
    );
    const collabEl1 = findElement(refreshedTree, (el) => el.props && 'store' in el.props && el.props.active === true && el.props.refresh === 1);
    expect(collabEl1).not.toBeNull();
    expect(baseStore.refreshAgentHub).not.toHaveBeenCalled();

    const remoteAgentHub = {
      activeSession: {
        runnerId: 'runner-1',
        hubSessionId: 'hub-1',
        workspacePath: '/remote/repo',
      },
      activeItems: [],
      runners: [],
      activeRunner: null,
    } as unknown as AgentHubGlobalStore;

    const remoteTree = renderWithHarness(harness, () =>
      OsmatContextSidebar({ store: baseStore, agentHub: remoteAgentHub, isMobile: false }),
    );
    expect(findElement(remoteTree, el => el.props && 'store' in el.props && 'refresh' in el.props)).toBeNull();
    expect(findElement(remoteTree, el => el.type === 'nav')).toBeNull();
    expect(findElement(remoteTree, el => el.props && 'remoteSessionDiffs' in el.props)).not.toBeNull();
  });

  it('clears stale overview/diffs/intents on workspace switch and shows loading instead of Non-Git flash', async () => {
    const slotA = makeConflictSlot({ slotId: 'slot_a', taskTitle: 'Workspace A Slot' });
    let resolveSecond!: (value: unknown) => void;
    let callCount = 0;

    vi.stubGlobal('fetch', vi.fn((input: string | URL) => {
      callCount += 1;
      const url = String(input);
      if (callCount === 1 && url.includes(encodeURIComponent('/repo-a'))) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, overview: makeOverview([slotA]) }),
        });
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    }));

    const harness = createLifecycleHarness();
    const storeA = { ...makeStore(), selectedWorkspacePath: '/repo-a' } as OsmatProductStore;

    // Initial render while loading: must NOT flash Non-Git Directory
    const initialTree = renderWithHarness(harness, () => ContextCollabPanel({ store: storeA }));
    const loadingTree = renderWithHarness(harness, () => ContextCollabPanel({ store: storeA }));
    const initialHtml = renderToStaticMarkup(initialTree as ReactElement);
    const loadingHtml = renderToStaticMarkup(loadingTree as ReactElement);
    expect(initialHtml).not.toContain(MESSAGES.zh.collabNonGitDir);
    expect(loadingHtml).not.toContain(MESSAGES.zh.collabNonGitDir);

    await new Promise((r) => setTimeout(r, 0));
    const loadedA = renderToStaticMarkup(renderWithHarness(harness, () => ContextCollabPanel({ store: storeA })) as ReactElement);
    expect(loadedA).toContain('Workspace A Slot');

    // Switch to /repo-b where fetch fails: prior-workspace slots must disappear immediately and stay cleared
    const storeB = { ...makeStore(), selectedWorkspacePath: '/repo-b' } as OsmatProductStore;
    renderWithHarness(harness, () => ContextCollabPanel({ store: storeB }));
    const switchingHtml = renderToStaticMarkup(renderWithHarness(harness, () => ContextCollabPanel({ store: storeB })) as ReactElement);
    expect(switchingHtml).not.toContain('Workspace A Slot');
    expect(switchingHtml).not.toContain(MESSAGES.zh.collabNonGitDir);

    resolveSecond({ ok: false, status: 500, json: async () => ({ ok: false, error: 'Repo B unavailable' }) });
    await new Promise((r) => setTimeout(r, 0));
    const failedBHtml = renderToStaticMarkup(renderWithHarness(harness, () => ContextCollabPanel({ store: storeB })) as ReactElement);
    expect(failedBHtml).not.toContain('Workspace A Slot');
    expect(failedBHtml).not.toContain(MESSAGES.zh.collabNonGitDir);
    expect(failedBHtml).toContain('Repo B unavailable');
  });

  it('shows Non-Git Directory only when resolved overview confirms isGitRepo === false', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        overview: { ...makeOverview([]), isGitRepo: false, baseBranch: undefined },
      }),
    })));

    const harness = createLifecycleHarness();
    const store = makeStore();
    renderWithHarness(harness, () => ContextCollabPanel({ store }));
    await new Promise((r) => setTimeout(r, 0));

    const html = renderToStaticMarkup(renderWithHarness(harness, () => ContextCollabPanel({ store })) as ReactElement);
    expect(html).toContain(MESSAGES.zh.collabNonGitDir);
  });

  it('styles error/status pills cleanly, renders slot.lastError, and disables non-runnable slot actions while keeping Discard enabled on error slots', async () => {
    const errorSlot = makeConflictSlot({
      slotId: 'slot_err',
      taskTitle: 'Broken Slot',
      status: 'error',
      conflictFiles: undefined,
      conflictIntents: undefined,
      lastError: 'git worktree add failed: branch already checked out',
    });
    const mergedSlot = makeConflictSlot({
      slotId: 'slot_merged',
      taskTitle: 'Merged Slot',
      status: 'merged',
      conflictFiles: undefined,
      conflictIntents: undefined,
    });
    const creatingSlot = makeConflictSlot({
      slotId: 'slot_creating',
      taskTitle: 'Creating Slot',
      status: 'creating',
      conflictFiles: undefined,
      conflictIntents: undefined,
    });
    const mergingSlot = makeConflictSlot({
      slotId: 'slot_merging',
      taskTitle: 'Merging Slot',
      status: 'merging',
      conflictFiles: undefined,
      conflictIntents: undefined,
    });
    const activeSlot = makeConflictSlot({
      slotId: 'slot_ok',
      taskTitle: 'Healthy Slot',
      status: 'active',
      conflictFiles: undefined,
      conflictIntents: undefined,
    });

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        overview: makeOverview([errorSlot, mergedSlot, creatingSlot, mergingSlot, activeSlot]),
      }),
    })));

    const harness = createLifecycleHarness();
    const store = makeStore();
    renderWithHarness(harness, () => ContextCollabPanel({ store }));
    await new Promise((r) => setTimeout(r, 0));

    const tree = renderWithHarness(harness, () => ContextCollabPanel({ store })) as ReactElement;
    const html = renderToStaticMarkup(tree);

    // Error slot: danger card border, danger pill, lastError rendered
    expect(html).toContain('ctx-collab-slot-card is-error');
    expect(html).toContain('<p class="ctx-collab-conflict-line">git worktree add failed: branch already checked out</p>');

    // Inspect each slot card individually
    const findCard = (title: string) =>
      findElement(
        tree,
        (el) =>
          el.type === 'div' &&
          typeof el.props.className === 'string' &&
          el.props.className.includes('ctx-collab-slot-card') &&
          renderToStaticMarkup(el).includes(title),
      );

    const errCard = findCard('Broken Slot')!;
    const errHtml = renderToStaticMarkup(errCard);
    expect(errHtml).toContain('ctx-collab-pill is-danger');
    expect(errHtml).not.toContain('ctx-collab-pill is-ok');
    expect(findButtonByText(errCard, '切入对话')?.props).toMatchObject({ disabled: true });
    expect(findButtonByText(errCard, '顺序合并')?.props).toMatchObject({ disabled: true });
    expect(findButtonByText(errCard, '放弃')?.props).toMatchObject({ disabled: false });

    const mergedCard = findCard('Merged Slot')!;
    expect(renderToStaticMarkup(mergedCard)).not.toContain('ctx-collab-pill is-ok');
    expect(findButtonByText(mergedCard, '切入对话')?.props).toMatchObject({ disabled: true });
    expect(findButtonByText(mergedCard, '顺序合并')?.props).toMatchObject({ disabled: true });

    const creatingCard = findCard('Creating Slot')!;
    expect(renderToStaticMarkup(creatingCard)).toContain('ctx-collab-pill is-warn');
    expect(findButtonByText(creatingCard, '切入对话')?.props).toMatchObject({ disabled: true });
    expect(findButtonByText(creatingCard, '顺序合并')?.props).toMatchObject({ disabled: true });

    const mergingCard = findCard('Merging Slot')!;
    expect(renderToStaticMarkup(mergingCard)).toContain('ctx-collab-pill is-warn');
    expect(findButtonByText(mergingCard, '合并中…')?.props).toMatchObject({ disabled: true });

    const activeCard = findCard('Healthy Slot')!;
    expect(renderToStaticMarkup(activeCard)).toContain('ctx-collab-pill is-ok');
    expect(findButtonByText(activeCard, '切入对话')?.props).toMatchObject({ disabled: false });
    expect(findButtonByText(activeCard, '顺序合并')?.props).toMatchObject({ disabled: false });
  });

  it('renders diff fetch error message instead of collabDiffEmpty when slot diff returns HTTP 500', async () => {
    const activeSlot = makeConflictSlot({
      slotId: 'slot_diff_err',
      taskTitle: 'Diff Error Slot',
      status: 'active',
      conflictFiles: undefined,
      conflictIntents: undefined,
    });

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v1/collab/overview')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, overview: makeOverview([activeSlot]) }) };
      }
      if (url.includes('/v1/collab/slots/slot_diff_err/diff')) {
        return {
          ok: false,
          status: 500,
          json: async () => ({
            ok: false,
            error: 'git_diff_failed',
            message: 'fatal: ambiguous argument main...HEAD',
          }),
        };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }));

    const harness = createLifecycleHarness();
    const store = makeStore();
    renderWithHarness(harness, () => ContextCollabPanel({ store }));
    await new Promise((r) => setTimeout(r, 0));

    const treeBefore = renderWithHarness(harness, () => ContextCollabPanel({ store })) as ReactElement;
    const detailsEl = findElement(
      treeBefore,
      (el) => el.type === 'details' && typeof el.props.className === 'string' && el.props.className.includes('ctx-collab-details'),
    );
    expect(detailsEl).not.toBeNull();
    (detailsEl!.props.onToggle as (e: { currentTarget: { open: boolean } }) => void)({ currentTarget: { open: true } });
    await new Promise((r) => setTimeout(r, 0));

    const htmlAfter = renderToStaticMarkup(renderWithHarness(harness, () => ContextCollabPanel({ store })) as ReactElement);
    expect(htmlAfter).toContain('<p class="ctx-collab-conflict-line">fatal: ambiguous argument main...HEAD</p>');
    expect(htmlAfter).not.toContain(MESSAGES.zh.collabDiffEmpty);
  });

  it('enables merge cleanup retry and discard on merged slots with lastError while keeping Open Slot Chat disabled', async () => {
    const cleanupPendingSlot = makeConflictSlot({
      slotId: 'slot_cleanup_retry',
      taskTitle: 'Cleanup Pending Merged Slot',
      status: 'merged',
      conflictFiles: undefined,
      conflictIntents: undefined,
      lastError: 'EBUSY: transient file lock',
    });
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/v1/collab/overview')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, overview: makeOverview([cleanupPendingSlot]) }) };
      }
      if (url.includes('/v1/collab/slots/slot_cleanup_retry/merge')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, slotId: 'slot_cleanup_retry', baseBranch: 'main', cleanedUp: true }) };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const harness = createLifecycleHarness();
    const store = makeStore();
    renderWithHarness(harness, () => ContextCollabPanel({ store }));
    await new Promise((r) => setTimeout(r, 0));

    const tree = renderWithHarness(harness, () => ContextCollabPanel({ store })) as ReactElement;
    expect(renderToStaticMarkup(tree)).toContain('EBUSY: transient file lock');
    expect(findButtonByText(tree, '切入对话')?.props).toMatchObject({ disabled: true });
    const mergeBtn = findButtonByText(tree, '顺序合并');
    expect(mergeBtn?.props).toMatchObject({ disabled: false });
    expect(findButtonByText(tree, '放弃')?.props).toMatchObject({ disabled: false });

    await mergeBtn!.props.onClick?.();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/v1/collab/slots/slot_cleanup_retry/merge'),
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
