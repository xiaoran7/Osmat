/**
 * Verifies inline two-step delete confirmation, disarm triggers, and inline error display
 * for custom skills (`PromptSkillsMemoryPage`) and global slash commands (`CommandsHubTab`).
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillDocument, SlashCommandDocument } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object') {
    const el = node as AnyEl;
    if (typeof el.type === 'function') {
      return extractText((el.type as (props: Record<string, unknown>) => ReactNode)(el.props));
    }
    return extractText(el.props?.children as ReactNode);
  }
  return '';
}

function collectElements(node: ReactNode, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as AnyEl;
  if (typeof el.type === 'function') {
    const rendered = (el.type as (props: Record<string, unknown>) => ReactNode)(el.props);
    collectElements(rendered, out);
    return out;
  }
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function findButton(tree: ReactNode, label: string): AnyEl | undefined {
  return collectElements(tree).find(
    (el) => el.type === 'button' && extractText(el.props.children as ReactNode).trim() === label,
  );
}

function findAlerts(tree: ReactNode): string[] {
  return collectElements(tree)
    .filter((el) => el.props.role === 'alert')
    .map((el) => extractText(el.props.children as ReactNode).trim());
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
}

function createHookRuntime() {
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
  const callbacks: Array<{ deps?: unknown[]; fn: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
  let pendingEffects: Array<() => void> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let memoIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;
  let idIdx = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

  return {
    mockReact: async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useId: () => `:inline-delete-test-${idIdx++}:`,
        useRef: <T,>(init: T) => {
          const idx = refIdx++;
          if (!refs[idx]) refs[idx] = { current: init };
          return refs[idx];
        },
        useState: <T,>(init: T | (() => T)) => {
          const idx = stateIdx++;
          if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
          return [
            states[idx]!.value as T,
            (next: T | ((prev: T) => T)) => {
              states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
            },
          ] as const;
        },
        useMemo: <T,>(factory: () => T, deps?: unknown[]) => {
          const idx = memoIdx++;
          if (!memos[idx] || depsChanged(memos[idx]!.deps, deps)) {
            memos[idx] = { deps, value: factory() };
          }
          return memos[idx]!.value as T;
        },
        useCallback: <T,>(fn: T, deps?: unknown[]) => {
          const idx = cbIdx++;
          if (!callbacks[idx] || depsChanged(callbacks[idx]!.deps, deps)) {
            callbacks[idx] = { deps, fn };
          }
          return callbacks[idx]!.fn as T;
        },
        useEffect: (effect: () => (() => void) | void, deps?: unknown[]) => {
          const idx = effectIdx++;
          const prev = effects[idx];
          if (!prev || depsChanged(prev.deps, deps)) {
            pendingEffects.push(() => {
              if (typeof prev?.cleanup === 'function') prev.cleanup();
              effects[idx] = { deps, cleanup: effect() };
            });
          }
        },
      };
    },
    render: <T,>(fn: () => T): T => {
      refIdx = 0;
      stateIdx = 0;
      memoIdx = 0;
      cbIdx = 0;
      effectIdx = 0;
      idIdx = 0;
      pendingEffects = [];
      const tree = fn();
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const run of toRun) run();
      return tree;
    },
    unmount: () => {
      for (const eff of effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
    },
  };
}

const makeSkill = (overrides: Partial<SkillDocument>): SkillDocument => ({
  id: 'custom-1',
  name: 'Custom Flow',
  category: 'custom',
  summary: 'Custom summary',
  enabled: true,
  autoLoad: false,
  builtin: false,
  source: 'global',
  requiresTools: [],
  content: '# Skill body',
  scanStatus: 'clean',
  scanFindings: [],
  updatedAt: '2026-12-25T00:00:00.000Z',
  ...overrides,
});

const makeCommand = (overrides: Partial<SlashCommandDocument>): SlashCommandDocument => ({
  id: 'review-pr',
  scope: 'global',
  description: 'Review current PR',
  body: 'Review all changes carefully.',
  filePath: '/home/tanner/.Osmat/commands/review-pr.md',
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('InlineConfirmDelete in PromptSkillsMemoryPage (custom skills)', () => {
  async function mountSkillsPage(opts?: {
    locale?: 'en' | 'zh';
    skills?: SkillDocument[];
    deleteSkill?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  }) {
    vi.resetModules();
    const rt = createHookRuntime();
    vi.doMock('react', rt.mockReact);
    vi.doMock('../src/i18n/messages', () => ({
      useI18n: () => ({ locale: opts?.locale ?? 'en' }),
    }));
    vi.doMock('../src/state/productApiClient', () => ({
      loadSkillForEdit: vi.fn(async (skill: SkillDocument) => skill),
      updateProductSession: vi.fn(async () => ({ ok: true })),
    }));
    vi.doMock('../src/components/SkillInstallPanel', () => ({
      SkillInstallPanel: () => null,
    }));
    vi.doMock('../src/components/CommandsHubTab', () => ({
      CommandsHubTab: () => null,
    }));
    vi.doMock('../src/components/WorkspaceMemoryPanel', () => ({
      WorkspaceMemoryPanel: () => null,
    }));
    vi.doMock('../src/components/Primitives', async () => {
      const overlay = await vi.importActual<typeof import('../src/utils/overlayBackStack')>('../src/utils/overlayBackStack');
      return {
        ...overlay,
        ModernSwitch: () => null,
        ZeroShiftTabs: ({ tabs, activeTab, onSelect, children }: {
          tabs: Array<{ id: string; label: string }>;
          activeTab: string;
          onSelect: (id: string) => void;
          children: (tab: string) => ReactNode;
        }) => ({
          type: 'div',
          props: {
            children: [
              ...tabs.map((t) => ({
                type: 'button',
                key: t.id,
                props: { onClick: () => onSelect(t.id), children: t.label },
              })),
              children(activeTab),
            ],
          },
        }),
      };
    });

    const { PromptSkillsMemoryPage } = await import('../src/components/PromptSkillsMemoryPage');
    const { consumeTopOverlayBack } = await import('../src/utils/overlayBackStack');

    const deleteSkill = vi.fn(opts?.deleteSkill ?? (async () => ({ ok: true })));
    const store = {
      connectionMode: 'server-hub',
      gatewayBaseUrl: '',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
      models: [],
      selectedModelId: 'default',
      skills: opts?.skills ?? [
        makeSkill({ id: 'custom-1', name: 'Custom Flow', source: 'global', builtin: false }),
        makeSkill({ id: 'custom-2', name: 'Second Flow', source: 'global', builtin: false }),
        makeSkill({ id: 'proj-1', name: 'Project Rules', source: 'project', builtin: false }),
        makeSkill({ id: 'builtin-1', name: 'Core Skill', source: 'builtin', builtin: true }),
      ],
      commands: [],
      compiledPrompt: {
        compiledAt: '2026-12-25T00:00:00.000Z',
        layers: [],
        activeToolNames: [],
        deferredToolNames: [],
        registeredTools: [],
      },
      activeSession: null,
      refreshCompiledPrompt: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      toggleSkill: vi.fn(async () => {}),
      createSkill: vi.fn(async () => ({ ok: true })),
      patchSkill: vi.fn(async () => ({ ok: true })),
      deleteSkill,
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const render = () => rt.render(() => PromptSkillsMemoryPage({ store }));
    return { render, unmount: rt.unmount, deleteSkill, consumeTopOverlayBack };
  }

  it('requires two clicks to delete a custom skill and disarms on Cancel, Edit, Back, and tab switch', async () => {
    const { render, unmount, deleteSkill, consumeTopOverlayBack } = await mountSkillsPage({ locale: 'en' });
    try {
      let tree = render();
      // Open Custom Flow detail
      const openBtn = collectElements(tree).find(
        (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes('Custom Flow'),
      );
      expect(openBtn).toBeDefined();
      (openBtn!.props.onClick as () => void)();
      tree = render();

      // First click arms inline confirm without calling deleteSkill
      const deleteBtn = findButton(tree, 'Delete');
      expect(deleteBtn).toBeDefined();
      expect(deleteBtn!.props.className).toContain('btn-danger');
      expect(findButton(tree, 'Confirm delete')).toBeUndefined();
      (deleteBtn!.props.onClick as () => void)();
      tree = render();

      expect(deleteSkill).not.toHaveBeenCalled();
      expect(findButton(tree, 'Confirm delete')).toBeDefined();
      expect(findButton(tree, 'Cancel')).toBeDefined();

      // Cancel disarms
      (findButton(tree, 'Cancel')!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Delete')).toBeDefined();
      expect(findButton(tree, 'Confirm delete')).toBeUndefined();

      // Re-arm then trigger overlay back handler -> disarms while keeping detail open
      (findButton(tree, 'Delete')!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Confirm delete')).toBeDefined();
      expect(consumeTopOverlayBack()).toBe(true);
      tree = render();
      expect(findButton(tree, 'Delete')).toBeDefined();
      expect(findButton(tree, 'Confirm delete')).toBeUndefined();

      // Re-arm then click Edit -> disarms
      (findButton(tree, 'Delete')!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Confirm delete')).toBeDefined();
      (findButton(tree, 'Edit')!.props.onClick as () => void)();
      await flushMicrotasks();
      tree = render();
      expect(findButton(tree, 'Confirm delete')).toBeUndefined();
      expect(findButton(tree, 'Delete')).toBeDefined();

      // Re-arm then switch tab -> disarms and clears detail
      (findButton(tree, 'Delete')!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Confirm delete')).toBeDefined();
      (findButton(tree, 'Tools')!.props.onClick as () => void)();
      tree = render();
      (findButton(tree, 'Skills')!.props.onClick as () => void)();
      tree = render();
      const openSecond = collectElements(tree).find(
        (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes('Second Flow'),
      );
      (openSecond!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Delete')).toBeDefined();
      expect(findButton(tree, 'Confirm delete')).toBeUndefined();

      // Confirm delete executes deleteSkill and returns to list
      (findButton(tree, 'Delete')!.props.onClick as () => void)();
      tree = render();
      (findButton(tree, 'Confirm delete')!.props.onClick as () => void)();
      await flushMicrotasks();
      tree = render();
      expect(deleteSkill).toHaveBeenCalledTimes(1);
      expect(deleteSkill).toHaveBeenCalledWith('custom-2');
      expect(findButton(tree, 'Back to Skills')).toBeUndefined();
    } finally {
      unmount();
    }
  });

  it('keeps custom skill detail open and shows inline error banner outside edit form on delete failure', async () => {
    const { render, unmount, deleteSkill } = await mountSkillsPage({
      locale: 'zh',
      deleteSkill: async () => ({ ok: false, error: '无法删除：文件只读' }),
    });
    try {
      let tree = render();
      const openBtn = collectElements(tree).find(
        (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes('Custom Flow'),
      );
      (openBtn!.props.onClick as () => void)();
      tree = render();

      // Localized ZH labels
      (findButton(tree, '删除')!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, '确认删除')).toBeDefined();
      expect(findButton(tree, '取消')).toBeDefined();

      (findButton(tree, '确认删除')!.props.onClick as () => void)();
      await flushMicrotasks();
      tree = render();

      expect(deleteSkill).toHaveBeenCalledWith('custom-1');
      // Detail view stays open and inline error banner is rendered outside edit form
      expect(findButton(tree, '返回技能列表')).toBeDefined();
      expect(findAlerts(tree)).toContain('无法删除：文件只读');
      // Confirmation disarms back to initial Delete button
      expect(findButton(tree, '删除')).toBeDefined();
      expect(findButton(tree, '确认删除')).toBeUndefined();
    } finally {
      unmount();
    }
  });

  it('does not render delete controls for built-in or project skills', async () => {
    const { render, unmount } = await mountSkillsPage({ locale: 'en' });
    try {
      let tree = render();
      for (const name of ['Project Rules', 'Core Skill']) {
        const openBtn = collectElements(tree).find(
          (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes(name),
        );
        (openBtn!.props.onClick as () => void)();
        tree = render();
        expect(findButton(tree, 'Delete')).toBeUndefined();
        expect(findButton(tree, 'Confirm delete')).toBeUndefined();
        (findButton(tree, 'Back to Skills')!.props.onClick as () => void)();
        tree = render();
      }
    } finally {
      unmount();
    }
  });
});

describe('InlineConfirmDelete in CommandsHubTab (global slash commands)', () => {
  async function mountCommandsTab(opts?: {
    isEn?: boolean;
    commands?: SlashCommandDocument[];
    deleteCommand?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  }) {
    vi.resetModules();
    vi.doUnmock('../src/components/CommandsHubTab');
    vi.doUnmock('../src/components/Primitives');
    const rt = createHookRuntime();
    vi.doMock('react', rt.mockReact);

    const { CommandsHubTab } = await import('../src/components/CommandsHubTab');
    const { consumeTopOverlayBack } = await import('../src/utils/overlayBackStack');

    const deleteCommand = vi.fn(opts?.deleteCommand ?? (async () => ({ ok: true })));
    const store = {
      connectionMode: 'server-hub',
      gatewayBaseUrl: '',
      selectedWorkspacePath: '/tmp/ws',
      commands: opts?.commands ?? [
        makeCommand({ id: 'review-pr', scope: 'global', description: 'Review PR' }),
        makeCommand({ id: 'standup', scope: 'global', description: 'Daily standup' }),
        makeCommand({ id: 'repo-check', scope: 'project', description: 'Project check' }),
      ],
      refreshCommands: vi.fn(async () => {}),
      createCommand: vi.fn(async () => ({ ok: true })),
      patchCommand: vi.fn(async () => ({ ok: true })),
      deleteCommand,
    } as unknown as OsmatProductStore;

    const render = () => rt.render(() => CommandsHubTab({ store, isEn: opts?.isEn ?? true }));
    return { render, unmount: rt.unmount, deleteCommand, consumeTopOverlayBack };
  }

  it('requires two clicks to delete a global command and disarms on Cancel, Edit, Back, and item switch', async () => {
    const { render, unmount, deleteCommand, consumeTopOverlayBack } = await mountCommandsTab({ isEn: true });
    try {
      let tree = render();
      const openCmd = collectElements(tree).find(
        (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes('/review-pr'),
      );
      (openCmd!.props.onClick as () => void)();
      tree = render();

      // First click arms inline confirm without calling deleteCommand
      const deleteBtn = findButton(tree, 'Delete');
      expect(deleteBtn).toBeDefined();
      expect(deleteBtn!.props.className).toContain('btn-danger');
      (deleteBtn!.props.onClick as () => void)();
      tree = render();

      expect(deleteCommand).not.toHaveBeenCalled();
      expect(findButton(tree, 'Confirm delete')).toBeDefined();
      expect(findButton(tree, 'Cancel')).toBeDefined();

      // Cancel disarms
      (findButton(tree, 'Cancel')!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Delete')).toBeDefined();
      expect(findButton(tree, 'Confirm delete')).toBeUndefined();

      // Re-arm then trigger overlay back handler -> disarms while keeping detail open
      (findButton(tree, 'Delete')!.props.onClick as () => void)();
      tree = render();
      expect(consumeTopOverlayBack()).toBe(true);
      tree = render();
      expect(findButton(tree, 'Delete')).toBeDefined();
      expect(findButton(tree, 'Confirm delete')).toBeUndefined();

      // Re-arm then click Edit -> disarms and enters edit form
      (findButton(tree, 'Delete')!.props.onClick as () => void)();
      tree = render();
      (findButton(tree, 'Edit')!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Save Changes')).toBeDefined();
      // Cancel edit returns to detail view with Delete disarmed
      (findButton(tree, 'Cancel')!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Delete')).toBeDefined();
      expect(findButton(tree, 'Confirm delete')).toBeUndefined();

      // Back to list and select another command -> starts disarmed
      (findButton(tree, 'Back to Commands')!.props.onClick as () => void)();
      tree = render();
      const openStandup = collectElements(tree).find(
        (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes('/standup'),
      );
      (openStandup!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Delete')).toBeDefined();

      // Confirm delete executes deleteCommand and returns to list
      (findButton(tree, 'Delete')!.props.onClick as () => void)();
      tree = render();
      (findButton(tree, 'Confirm delete')!.props.onClick as () => void)();
      await flushMicrotasks();
      tree = render();
      expect(deleteCommand).toHaveBeenCalledTimes(1);
      expect(deleteCommand).toHaveBeenCalledWith('standup');
      expect(findButton(tree, 'Back to Commands')).toBeUndefined();
    } finally {
      unmount();
    }
  });

  it('keeps global command detail open and renders res.error inline on delete failure', async () => {
    const { render, unmount, deleteCommand } = await mountCommandsTab({
      isEn: false,
      deleteCommand: async () => ({ ok: false, error: '命令文件被占用' }),
    });
    try {
      let tree = render();
      const openCmd = collectElements(tree).find(
        (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes('/review-pr'),
      );
      (openCmd!.props.onClick as () => void)();
      tree = render();

      (findButton(tree, '删除')!.props.onClick as () => void)();
      tree = render();
      (findButton(tree, '确认删除')!.props.onClick as () => void)();
      await flushMicrotasks();
      tree = render();

      expect(deleteCommand).toHaveBeenCalledWith('review-pr');
      expect(findButton(tree, '返回命令列表')).toBeDefined();
      expect(findAlerts(tree)).toContain('命令文件被占用');
      expect(findButton(tree, '删除')).toBeDefined();
      expect(findButton(tree, '确认删除')).toBeUndefined();
    } finally {
      unmount();
    }
  });

  it('does not render delete controls for read-only project commands', async () => {
    const { render, unmount } = await mountCommandsTab({ isEn: true });
    try {
      let tree = render();
      const openProj = collectElements(tree).find(
        (el) => el.type === 'button' && extractText(el.props.children as ReactNode).includes('/repo-check'),
      );
      (openProj!.props.onClick as () => void)();
      tree = render();
      expect(findButton(tree, 'Delete')).toBeUndefined();
      expect(findButton(tree, 'Confirm delete')).toBeUndefined();
    } finally {
      unmount();
    }
  });
});
