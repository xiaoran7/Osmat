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
});
