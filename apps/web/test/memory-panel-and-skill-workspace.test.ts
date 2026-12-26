import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryMutationResult, SkillDocument } from '@osmat/protocol';
import {
  createProductSkill,
  deleteProductSkill,
  loadSkillForEdit,
  patchProductSkill,
  toggleProductSkill,
} from '../src/state/productSkillsApi';
import { createProductSkillMutations, type ProductSkillMutationsApi } from '../src/state/productSkillMutations';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import type { ConnectionRuntimeMode, OsmatProductStore } from '../src/types/product';

function makeSkill(id: string, overrides?: Partial<SkillDocument>): SkillDocument {
  return {
    id,
    name: `Skill ${id}`,
    category: 'custom',
    summary: `Summary ${id}`,
    enabled: true,
    autoLoad: false,
    builtin: false,
    source: 'global',
    requiresTools: [],
    content: '# Body',
    scanStatus: 'clean',
    scanFindings: [],
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

function collectElements(node: ReactNode, out: ReactElement<Record<string, unknown>>[] = []): ReactElement<Record<string, unknown>>[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    out.push(el);
    collectElements(el.props.children as ReactNode, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return textContent((node as ReactElement<{ children?: ReactNode }>).props.children);
  }
  return '';
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

async function connectServerHub(): Promise<void> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ok: true, sessions: [], memory: {}, skills: [], settings: {} })),
  );
  expect((await fetchProductBootstrap()).connectionMode).toBe('server-hub');
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('WorkspaceMemoryPanel.savePreference', () => {
  async function mountWorkspaceMemoryPanel(opts: {
    connectionMode: ConnectionRuntimeMode;
    mutateMemory: ReturnType<typeof vi.fn>;
    en?: boolean;
  }) {
    vi.resetModules();
    const states: Array<{ value: unknown }> = [];
    const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
    let pendingEffects: Array<() => void> = [];
    let stateIdx = 0;
    let effectIdx = 0;

    const depsChanged = (prev?: unknown[], next?: unknown[]) =>
      !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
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
        useEffect: (effect: () => (() => void) | void, deps?: unknown[]) => {
          const idx = effectIdx++;
          const prev = effects[idx];
          if (!prev || depsChanged(prev.deps, deps)) {
            pendingEffects.push(() => {
              if (typeof prev?.cleanup === 'function') prev.cleanup();
              const cleanup = effect();
              effects[idx] = { deps, cleanup };
            });
          }
        },
      };
    });

    const fetchProductJson = vi.fn(async () => ({
      ok: true,
      status: 200,
      data: {
        ok: true,
        memory: {
          automatic: true,
          recall: true,
          updatedAt: '2026-12-25T00:00:00.000Z',
          topics: [{ fact: 'Always use pure LF line endings.', keys: ['lf'] }],
          revision: 1,
          text: 'Workspace summary',
          sources: [],
          running: false,
        },
      },
    }));

    vi.doMock('../src/state/productApiClient', () => ({
      fetchProductJson,
      resolveHubApiUrl: (path: string) => `http://127.0.0.1:4391${path}`,
    }));

    const { WorkspaceMemoryPanel } = await import('../src/components/WorkspaceMemoryPanel');
    const store = {
      connectionMode: opts.connectionMode,
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
      selectedModelId: 'gpt-5.4',
      selectSession: vi.fn(),
      mutateMemory: opts.mutateMemory,
    } as unknown as OsmatProductStore;

    const render = () => {
      stateIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      const tree = WorkspaceMemoryPanel({ store, root: '/tmp/ws', en: opts.en ?? true });
      const toRun = pendingEffects.slice();
      pendingEffects = [];
      for (const fn of toRun) fn();
      return tree;
    };

    return { render, fetchProductJson };
  }

  it('routes preference saves through store.mutateMemory without direct /v1/memory posts in both server-hub and android-standalone modes', async () => {
    for (const mode of ['server-hub', 'android-standalone'] as const) {
      const mutateMemory = vi.fn(async (): Promise<MemoryMutationResult> => ({
        ok: true,
        action: 'add',
        target: 'USER.md',
        state: {
          memoryEntries: [],
          userEntries: ['Always use pure LF line endings.'],
          memoryChars: 0,
          userChars: 33,
          memoryMaxChars: 2200,
          userMaxChars: 1375,
        },
      }));

      const { render, fetchProductJson } = await mountWorkspaceMemoryPanel({
        connectionMode: mode,
        mutateMemory,
        en: true,
      });

      render();
      await flushMicrotasks();
      let tree = render();

      const useBtn = collectElements(tree).find(
        (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes('Use across projects'),
      );
      expect(useBtn).toBeDefined();
      (useBtn!.props.onClick as () => void)();

      tree = render();
      const saveBtn = collectElements(tree).find(
        (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes('Save preference'),
      );
      expect(saveBtn).toBeDefined();
      (saveBtn!.props.onClick as () => void)();
      await flushMicrotasks();

      tree = render();
      expect(mutateMemory).toHaveBeenCalledTimes(1);
      expect(mutateMemory).toHaveBeenCalledWith({
        action: 'add',
        target: 'USER.md',
        content: 'Always use pure LF line endings.',
      });
      // Only the initial /v1/memory/dream read should have used fetchProductJson; never /v1/memory directly.
      expect(fetchProductJson).toHaveBeenCalledTimes(1);
      expect(String(fetchProductJson.mock.calls[0]?.[0] ?? '')).toContain('/v1/memory/dream');

      const statusEl = collectElements(tree).find((el) => el.props.role === 'status');
      expect(textContent(statusEl?.props.children as ReactNode)).toBe('Saved in USER.md.');
      // Preference confirmation box is cleared after success.
      const saveBtnAfter = collectElements(tree).find(
        (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes('Save preference'),
      );
      expect(saveBtnAfter).toBeUndefined();
    }
  });

  it('shows localized error status and preserves preference draft when store.mutateMemory fails', async () => {
    const mutateMemory = vi.fn(async (): Promise<MemoryMutationResult> => ({
      ok: false,
      action: 'add',
      target: 'USER.md',
      error: 'USER.md capacity exceeded',
      state: {
        memoryEntries: [],
        userEntries: [],
        memoryChars: 0,
        userChars: 0,
        memoryMaxChars: 2200,
        userMaxChars: 1375,
      },
    }));

    const { render } = await mountWorkspaceMemoryPanel({
      connectionMode: 'server-hub',
      mutateMemory,
      en: false,
    });

    render();
    await flushMicrotasks();
    let tree = render();

    const useBtn = collectElements(tree).find(
      (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes('设为通用偏好'),
    );
    (useBtn!.props.onClick as () => void)();

    tree = render();
    const saveBtn = collectElements(tree).find(
      (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes('保存偏好'),
    );
    (saveBtn!.props.onClick as () => void)();
    await flushMicrotasks();

    tree = render();
    const statusEl = collectElements(tree).find((el) => el.props.role === 'status');
    expect(textContent(statusEl?.props.children as ReactNode)).toBe('保存失败，请检查 USER.md 的剩余容量');
    const saveBtnAfter = collectElements(tree).find(
      (el) => el.type === 'button' && textContent(el.props.children as ReactNode).includes('保存偏好'),
    );
    expect(saveBtnAfter).toBeDefined();
  });
});

describe('productSkillsApi workspacePath forwarding and HTTP 409 error propagation', () => {
  it('appends encoded workspacePath to loadSkillForEdit and all four skill mutations, and omits it when empty', async () => {
    await connectServerHub();
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      return new Response(JSON.stringify({ ok: true, skills: [makeSkill('s1', { content: 'Loaded body' })] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const ws = '  /tmp/my workspace/repo  ';
    const expectedQuery = `?workspacePath=${encodeURIComponent('/tmp/my workspace/repo')}`;

    const loaded = await loadSkillForEdit(makeSkill('s1', { content: '' }), new AbortController().signal, ws);
    expect(loaded?.content).toBe('Loaded body');
    await toggleProductSkill('s1', false, ws);
    await createProductSkill({ name: 'New', category: 'custom', summary: 'Sum', content: 'Body' }, ws);
    await patchProductSkill('s1', { summary: 'Updated' }, ws);
    await deleteProductSkill('s1', ws);
    await deleteProductSkill('s1', '   ');

    expect(requestedUrls).toEqual([
      `/v1/skills${expectedQuery}`,
      `/v1/skills/s1${expectedQuery}`,
      `/v1/skills${expectedQuery}`,
      `/v1/skills/s1${expectedQuery}`,
      `/v1/skills/s1${expectedQuery}`,
      '/v1/skills/s1',
    ]);
  });

  it('preserves server message or error on HTTP 409 responses both without and with a skills array', async () => {
    await connectServerHub();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error: 'project_skill_read_only',
            message: 'Project-scoped skills in <workspace>/.Osmat/skills/ are read-only.',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error: 'Skill "repo-rule" is project-scoped in .Osmat/skills/.',
            skills: [makeSkill('repo-rule', { source: 'project' })],
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const resWithoutSkills = await createProductSkill(
      { name: 'repo-rule', category: 'custom', summary: 's', content: 'body' },
      '/tmp/repo',
    );
    expect(resWithoutSkills).toEqual({
      ok: false,
      skills: [],
      error: 'Project-scoped skills in <workspace>/.Osmat/skills/ are read-only.',
    });

    const resWithSkills = await patchProductSkill('repo-rule', { summary: 'edited' }, '/tmp/repo');
    expect(resWithSkills.ok).toBe(false);
    expect(resWithSkills.error).toBe('Skill "repo-rule" is project-scoped in .Osmat/skills/.');
    expect(resWithSkills.skills).toHaveLength(1);
  });
});

describe('createProductSkillMutations workspacePath forwarding', () => {
  it('forwards trimmed selected workspacePath to toggle/create/patch/delete and surfaces 409 conflict errors', async () => {
    const forwarded: Array<[string, string | undefined]> = [];
    const toasts: string[] = [];
    let skills = [makeSkill('a')];
    let workspacePath = '  /tmp/project-alpha  ';

    const api: Partial<ProductSkillMutationsApi> = {
      fetchSkills: vi.fn(async () => skills),
      toggleSkill: vi.fn(async (_id, _enabled, ws) => {
        forwarded.push(['toggle', ws]);
        return { ok: true, skills };
      }),
      createSkill: vi.fn(async (_input, ws) => {
        forwarded.push(['create', ws]);
        return { ok: false, skills: [], error: 'Project skill collision (409)' };
      }),
      patchSkill: vi.fn(async (_id, _patch, ws) => {
        forwarded.push(['patch', ws]);
        return { ok: true, skills };
      }),
      deleteSkill: vi.fn(async (_id, ws) => {
        forwarded.push(['delete', ws]);
        return { ok: true, skills };
      }),
    };

    const mutations = createProductSkillMutations({
      skillsSyncSeqRef: { current: 1 },
      setSkills: (next) => {
        skills = typeof next === 'function' ? next(skills) : next;
      },
      pushToast: (msg) => toasts.push(msg),
      getConnectionMode: () => 'server-hub',
      getSelectedWorkspacePath: () => workspacePath,
      api,
    });

    await mutations.toggleSkill('a', false);
    const createRes = await mutations.createSkill({ name: 'dup', category: 'custom', summary: 's', content: 'b' });
    await mutations.patchSkill('a', { summary: 'updated' });
    await mutations.deleteSkill('a');

    workspacePath = '   ';
    await mutations.deleteSkill('a');

    expect(forwarded).toEqual([
      ['toggle', '/tmp/project-alpha'],
      ['create', '/tmp/project-alpha'],
      ['patch', '/tmp/project-alpha'],
      ['delete', '/tmp/project-alpha'],
      ['delete', undefined],
    ]);
    expect(createRes).toEqual({ ok: false, error: 'Project skill collision (409)' });
    expect(toasts).toContain('Project skill collision (409)');
  });
});
