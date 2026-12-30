import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillDocument } from '@osmat/protocol';
import { I18nProvider } from '../src/i18n/messages';
import { PromptSkillsMemoryPage } from '../src/components/PromptSkillsMemoryPage';
import { fetchProductSkills } from '../src/state/productSkillsApi';
import type { OsmatProductStore } from '../src/types/product';

const makeSkill = (overrides: Partial<SkillDocument>): SkillDocument => ({
  id: 'skill-1',
  name: 'Skill One',
  category: 'custom',
  summary: 'Summary text',
  enabled: true,
  autoLoad: false,
  builtin: false,
  source: 'global',
  requiresTools: [],
  content: '# Body',
  scanStatus: 'clean',
  scanFindings: [],
  updatedAt: '2026-12-23T00:00:00.000Z',
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('workspace skills API and PromptSkillsMemoryPage controls', () => {
  it('fetchProductSkills returns null when not in server-hub mode', async () => {
    const res = await fetchProductSkills('/tmp/project-a');
    expect(res).toBeNull();
  });

  it('renders scope pills for project/global/built-in skills and disables switches for project skills', () => {
    const skills: SkillDocument[] = [
      makeSkill({ id: 'proj-skill', name: 'Repo Rules', source: 'project', builtin: false }),
      makeSkill({ id: 'global-skill', name: 'Global Flow', source: 'global', builtin: false }),
      makeSkill({ id: 'builtin-skill', name: 'Core Skill', source: 'builtin', builtin: true }),
    ];

    const fakeStore = {
      connectionMode: 'server-hub',
      gatewayBaseUrl: '',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
      models: [],
      selectedModelId: 'default',
      skills,
      compiledPrompt: {
        compiledAt: '2026-12-23T00:00:00.000Z',
        layers: [],
        activeToolNames: ['read_file'],
        deferredToolNames: [],
        registeredTools: [{ name: 'read_file', description: 'Read file' }],
      },
      activeSession: null,
      refreshCompiledPrompt: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      toggleSkill: vi.fn(async () => {}),
      createSkill: vi.fn(async () => ({ ok: true })),
      patchSkill: vi.fn(async () => ({ ok: true })),
      deleteSkill: vi.fn(async () => ({ ok: true })),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const html = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(PromptSkillsMemoryPage, { store: fakeStore })),
    );

    expect(html).toContain('Repo Rules');
    expect(html).toContain('Global Flow');
    expect(html).toContain('Core Skill');
    // Scope pills present
    expect(html).toContain('项目');
    expect(html).toContain('全局');
    expect(html).toContain('内置');
    // Project skill switch is disabled
    expect(html).toMatch(/aria-label="启用 Repo Rules"[^>]*disabled/);
    // Global skill switch is not disabled
    expect(html).not.toMatch(/aria-label="启用 Global Flow"[^>]*disabled/);
    // Zero raw checkbox switches
    expect(html).not.toContain('type="checkbox" role="switch"');
  });

  it('excludes phone_assist_read alongside other mobile-only tools in non-mobile Tools tab', () => {
    const fakeStore = {
      connectionMode: 'server-hub',
      gatewayBaseUrl: '',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
      models: [],
      selectedModelId: 'default',
      skills: [],
      compiledPrompt: {
        compiledAt: '2026-12-23T00:00:00.000Z',
        layers: [],
        activeToolNames: ['read_file'],
        deferredToolNames: ['local_mcp'],
        registeredTools: [
          { name: 'read_file', description: 'Read file' },
          { name: 'local_mcp', description: 'Invoke local MCP server' },
          { name: 'phone_assist_read', description: 'Read Android foreground screen' },
          { name: 'phone_screen_observe', description: 'Observe phone screen' },
          { name: 'android_media_control', description: 'Control Android media' },
          { name: 'termux_exec', description: 'Run Termux shell' },
        ],
      },
      activeSession: null,
      refreshCompiledPrompt: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      toggleSkill: vi.fn(async () => {}),
      createSkill: vi.fn(async () => ({ ok: true })),
      patchSkill: vi.fn(async () => ({ ok: true })),
      deleteSkill: vi.fn(async () => ({ ok: true })),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const html = renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(PromptSkillsMemoryPage, { store: fakeStore, isMobile: false, initialTab: 'tools' })),
    );

    expect(html).toContain('read_file');
    expect(html).toContain('local_mcp');
    expect(html).not.toContain('phone_assist_read');
    expect(html).not.toContain('phone_screen_observe');
    expect(html).not.toContain('android_media_control');
    expect(html).not.toContain('termux_exec');
  });

  it('disables Revoke All while in flight, surfaces error toast on null response without refreshing, and refreshes only on success', async () => {
    vi.resetModules();

    type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void };
    const makeDeferred = <T,>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => { resolve = r; });
      return { promise, resolve };
    };

    const refs: Array<{ current: unknown }> = [];
    const states: Array<{ value: unknown }> = [];
    const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
    let refIdx = 0;
    let stateIdx = 0;
    let memoIdx = 0;
    const depsChanged = (prev?: unknown[], next?: unknown[]) =>
      !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useId: () => ':revoke-test:',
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
          if (!memos[idx] || depsChanged(memos[idx]!.deps, deps)) memos[idx] = { deps, value: factory() };
          return memos[idx]!.value as T;
        },
        useEffect: () => {},
      };
    });
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

    let pendingUpdate = makeDeferred<Record<string, unknown> | null>();
    const updateProductSessionMock = vi.fn(() => pendingUpdate.promise);
    vi.doMock('../src/state/productApiClient', () => ({
      loadSkillForEdit: vi.fn(async () => null),
      updateProductSession: updateProductSessionMock,
    }));

    const { PromptSkillsMemoryPage: MockedPage } = await import('../src/components/PromptSkillsMemoryPage');

    const pushToast = vi.fn();
    const refreshBootstrap = vi.fn(async () => {});
    const fakeStore = {
      connectionMode: 'server-hub',
      gatewayBaseUrl: '',
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/ws' },
      models: [],
      selectedModelId: 'default',
      skills: [],
      compiledPrompt: {
        compiledAt: '2026-12-25T00:00:00.000Z',
        layers: [],
        activeToolNames: ['read_file'],
        deferredToolNames: [],
        registeredTools: [{ name: 'read_file', description: 'Read file' }],
      },
      activeSession: { sessionId: 'sess-revoke-1', allowedTools: ['exec_shell', 'write_file'] },
      refreshCompiledPrompt: vi.fn(async () => {}),
      refreshBootstrap,
      toggleSkill: vi.fn(async () => {}),
      createSkill: vi.fn(async () => ({ ok: true })),
      patchSkill: vi.fn(async () => ({ ok: true })),
      deleteSkill: vi.fn(async () => ({ ok: true })),
      pushToast,
    } as unknown as OsmatProductStore;

    const collectButtons = (node: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
      if (!node || typeof node !== 'object') return out;
      if (Array.isArray(node)) {
        for (const child of node) collectButtons(child, out);
        return out;
      }
      const el = node as { type?: unknown; props?: Record<string, unknown> };
      if (el.type === 'button' && el.props) out.push(el.props);
      if (typeof el.props?.children === 'function') {
        collectButtons((el.props.children as (tab: string) => unknown)('tools'), out);
      } else if (el.props?.children !== undefined) {
        collectButtons(el.props.children, out);
      }
      return out;
    };

    const renderPage = () => {
      refIdx = 0;
      stateIdx = 0;
      memoIdx = 0;
      return MockedPage({ store: fakeStore, initialTab: 'tools' });
    };

    // Click Revoke All while pending -> button disables, duplicate click ignored
    const btn1 = collectButtons(renderPage()).find((b) => JSON.stringify(b.children).includes('Revoke All'));
    expect(btn1).toBeTruthy();
    expect(btn1?.disabled).toBe(false);
    (btn1!.onClick as () => void)();
    (btn1!.onClick as () => void)();
    expect(updateProductSessionMock).toHaveBeenCalledTimes(1);

    const btnInFlight = collectButtons(renderPage()).find((b) => JSON.stringify(b.children).includes('Revoking...'));
    expect(btnInFlight?.disabled).toBe(true);
    expect(btnInFlight?.['aria-busy']).toBe(true);

    // Null result -> error toast, no refreshBootstrap, badge remains visible, button re-enabled
    pendingUpdate.resolve(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(pushToast).toHaveBeenCalledWith('Failed to clear session pre-approved tools. Please retry.');
    expect(refreshBootstrap).not.toHaveBeenCalled();
    expect(fakeStore.activeSession?.allowedTools).toEqual(['exec_shell', 'write_file']);

    // Retry with valid session response -> success toast + refreshBootstrap
    pendingUpdate = makeDeferred<Record<string, unknown> | null>();
    const btnRetry = collectButtons(renderPage()).find((b) => JSON.stringify(b.children).includes('Revoke All'));
    expect(btnRetry?.disabled).toBe(false);
    (btnRetry!.onClick as () => void)();
    pendingUpdate.resolve({ sessionId: 'sess-revoke-1', allowedTools: [] });
    await Promise.resolve();
    await Promise.resolve();
    expect(updateProductSessionMock).toHaveBeenCalledTimes(2);
    expect(pushToast).toHaveBeenLastCalledWith('Cleared session pre-approved tools');
    expect(refreshBootstrap).toHaveBeenCalledTimes(1);

    vi.doUnmock('react');
    vi.doUnmock('../src/i18n/messages');
    vi.doUnmock('../src/state/productApiClient');
  });

  it('calls refreshCompiledPrompt(false) on Tools tab open and prefers selectedWorkspacePath over activeSession.workspacePath in Memory tab', async () => {
    vi.resetModules();

    const refs: Array<{ current: unknown }> = [];
    const states: Array<{ value: unknown }> = [];
    const memos: Array<{ deps?: unknown[]; value: unknown }> = [];
    const effectRecords: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }> = [];
    let pendingEffects: Array<() => void> = [];
    let refIdx = 0;
    let stateIdx = 0;
    let memoIdx = 0;
    let effectIdx = 0;
    const depsChanged = (prev?: unknown[], next?: unknown[]) =>
      !prev || !next || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useId: () => ':memory-root-test:',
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
          if (!memos[idx] || depsChanged(memos[idx]!.deps, deps)) memos[idx] = { deps, value: factory() };
          return memos[idx]!.value as T;
        },
        useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
          const idx = effectIdx++;
          const prev = effectRecords[idx];
          if (!prev || depsChanged(prev.deps, deps)) {
            pendingEffects.push(() => {
              prev?.cleanup?.();
              const cleanup = fn();
              effectRecords[idx] = { deps, cleanup };
            });
          }
        },
      };
    });
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

    const fetchedDreamUrls: string[] = [];
    vi.doMock('../src/state/productApiClient', () => ({
      loadSkillForEdit: vi.fn(async () => null),
      updateProductSession: vi.fn(async () => null),
      resolveHubApiUrl: (path: string) => `http://127.0.0.1:4391${path}`,
      fetchProductJson: vi.fn(async (url: string) => {
        fetchedDreamUrls.push(url);
        return {
          ok: true,
          data: {
            memory: {
              automatic: true,
              recall: true,
              updatedAt: '2026-12-29T00:00:00.000Z',
              topics: [],
              revision: 1,
              text: '',
              sources: [],
              running: false,
            },
          },
        };
      }),
    }));

    const [{ PromptSkillsMemoryPage: MockedPage }, { WorkspaceMemoryPanel }, { ZeroShiftTabs }] = await Promise.all([
      import('../src/components/PromptSkillsMemoryPage'),
      import('../src/components/WorkspaceMemoryPanel'),
      import('../src/components/Primitives'),
    ]);

    const runRender = <T,>(renderFn: () => T): T => {
      refIdx = 0;
      stateIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      const tree = renderFn();
      const effects = pendingEffects.slice();
      pendingEffects = [];
      for (const eff of effects) eff();
      return tree;
    };

    const findElement = (node: unknown, targetType: unknown): { key?: string | null; props: Record<string, unknown> } | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findElement(child, targetType);
          if (hit) return hit;
        }
        return null;
      }
      const el = node as { type?: unknown; key?: string | null; props?: Record<string, unknown> };
      if (el.type === targetType && el.props) return { key: el.key, props: el.props };
      if (el.props?.children !== undefined) return findElement(el.props.children, targetType);
      return null;
    };

    const refreshCompiledPrompt = vi.fn(async () => {});
    const store = {
      connectionMode: 'server-hub',
      gatewayBaseUrl: 'http://127.0.0.1:4391',
      selectedWorkspacePath: '/tmp/project-b',
      activeSession: { sessionId: 'sess-a', workspacePath: '/tmp/project-a' },
      hostCapabilities: { platform: 'linux', workspaceRoot: '/tmp/default-ws' },
      models: [],
      selectedModelId: 'default',
      skills: [],
      commands: [],
      compiledPrompt: {
        compiledAt: '2026-12-29T00:00:00.000Z',
        layers: [],
        activeToolNames: ['read_file'],
        deferredToolNames: [],
        registeredTools: [{ name: 'read_file', description: 'Read file' }],
      },
      refreshCompiledPrompt,
      refreshBootstrap: vi.fn(async () => {}),
      toggleSkill: vi.fn(async () => {}),
      createSkill: vi.fn(async () => ({ ok: true })),
      patchSkill: vi.fn(async () => ({ ok: true })),
      deleteSkill: vi.fn(async () => ({ ok: true })),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    // 1. Opening Tools tab calls refreshCompiledPrompt(false) (read-only, never invalidate: true)
    runRender(() => MockedPage({ store, initialTab: 'tools' }));
    expect(refreshCompiledPrompt).toHaveBeenCalledTimes(1);
    expect(refreshCompiledPrompt).toHaveBeenCalledWith(false);

    // 2. Switching to Memory tab resolves selectedWorkspacePath ('/tmp/project-b') before activeSession.workspacePath ('/tmp/project-a')
    refs.length = 0;
    states.length = 0;
    memos.length = 0;
    effectRecords.length = 0;
    const renderMemoryTab = () => {
      const root = runRender(() => MockedPage({ store, initialTab: 'memory' }));
      const tabsEl = findElement(root, ZeroShiftTabs);
      expect(tabsEl).not.toBeNull();
      return (tabsEl!.props.children as (tab: string) => unknown)('memory');
    };

    const panelB = findElement(renderMemoryTab(), WorkspaceMemoryPanel);
    expect(panelB?.props.root).toBe('/tmp/project-b');
    expect(panelB?.key).toBe(JSON.stringify(['http://127.0.0.1:4391', '/tmp/project-b']));

    // Mounting WorkspaceMemoryPanel with resolved root fetches /v1/memory/dream for project-b
    refs.length = 0;
    states.length = 0;
    memos.length = 0;
    effectRecords.length = 0;
    runRender(() => WorkspaceMemoryPanel({ store, root: String(panelB!.props.root), en: true }));
    expect(fetchedDreamUrls.at(-1)).toBe('http://127.0.0.1:4391/v1/memory/dream?workspacePath=%2Ftmp%2Fproject-b');

    // 3. Switching selectedWorkspacePath to project-c while activeSession stays on project-a updates root & dream fetch immediately
    store.selectedWorkspacePath = '/tmp/project-c';
    refs.length = 0;
    states.length = 0;
    memos.length = 0;
    effectRecords.length = 0;
    const panelC = findElement(renderMemoryTab(), WorkspaceMemoryPanel);
    expect(panelC?.props.root).toBe('/tmp/project-c');
    expect(panelC?.key).toBe(JSON.stringify(['http://127.0.0.1:4391', '/tmp/project-c']));

    refs.length = 0;
    states.length = 0;
    memos.length = 0;
    effectRecords.length = 0;
    runRender(() => WorkspaceMemoryPanel({ store, root: String(panelC!.props.root), en: true }));
    expect(fetchedDreamUrls.at(-1)).toBe('http://127.0.0.1:4391/v1/memory/dream?workspacePath=%2Ftmp%2Fproject-c');

    // 4. Clearing selectedWorkspacePath falls back to activeSession.workspacePath
    store.selectedWorkspacePath = '';
    refs.length = 0;
    states.length = 0;
    memos.length = 0;
    effectRecords.length = 0;
    const panelFallback = findElement(renderMemoryTab(), WorkspaceMemoryPanel);
    expect(panelFallback?.props.root).toBe('/tmp/project-a');

    vi.doUnmock('react');
    vi.doUnmock('../src/i18n/messages');
    vi.doUnmock('../src/state/productApiClient');
  });
});
