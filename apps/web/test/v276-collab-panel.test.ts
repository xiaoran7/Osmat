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

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  stateIdx: number;
  refIdx: number;
  effects: Array<() => void | (() => void)>;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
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
      return harnessBox.current ? fn : actual.useCallback(fn as never, deps);
    },
    useId() {
      return harnessBox.current ? 'collab-test-id' : actual.useId();
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      h.effects.push(fn);
    },
  };
});

import { ContextCollabPanel } from '../src/components/ContextCollabPanel';
import { MESSAGES } from '../src/i18n/messages';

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

afterEach(() => {
  harnessBox.current = null;
  vi.unstubAllGlobals();
});

describe('ContextCollabPanel & Right Sidebar Collaboration Integration', () => {
  it('registers bilingual collab tab labels and wires ContextCollabPanel into OsmatContextSidebar + viewPreloader', () => {
    expect(MESSAGES.zh.tabCollab).toBe('并行协作');
    expect(MESSAGES.en.tabCollab).toBe('Parallel Collab');

    const sidebar = readRepo('apps/web/src/components/OsmatContextSidebar.tsx');
    expect(sidebar).toContain("preloadContextPanel('collab')");
    expect(sidebar).toContain("mountedTab === 'collab'");
    expect(sidebar).toContain('ContextCollabPanel');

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
});
