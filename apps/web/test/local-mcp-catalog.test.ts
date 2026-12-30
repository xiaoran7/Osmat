/**
 * Osmat — Unit tests for `LocalMcpCatalogDialog`, `LocalMcpAddDialog` initialDraft prefill,
 * and `SettingsLocalMcpPanel` catalog integration (`local-mcp-catalog.test.ts`).
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_MCP_CATALOG } from '@osmat/protocol';
import type {
  LocalMcpConfigResponse,
  LocalMcpSaveResponse,
  LocalMcpScope,
  LocalMcpStatusResponse,
} from '../src/state/localMcpApi';
import { buildLocalMcpEntry, editLocalMcpJson } from '../src/state/localMcpEdit';
import type { OsmatProductStore } from '../src/types/product';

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
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(textContent).join('');
  const el = node as ReactElement<Record<string, unknown>>;
  return el.props ? textContent(el.props.children as ReactNode) : '';
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

function createHookHarness() {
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
        useId: () => `:catalog-test-${idIdx++}:`,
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
    runRender: <T,>(fn: () => T): T => {
      refIdx = 0;
      stateIdx = 0;
      memoIdx = 0;
      cbIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      const tree = fn();
      const toRun = pendingEffects.slice();
      pendingEffects = [];
      for (const run of toRun) run();
      return tree;
    },
    cleanupEffects: () => {
      for (const eff of effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
    },
  };
}

describe('LocalMcpCatalogDialog & LocalMcpAddDialog initialDraft', () => {
  afterEach(() => {
    vi.doUnmock('react');
    vi.doUnmock('../src/i18n/messages');
    vi.doUnmock('../src/state/localMcpApi');
    vi.restoreAllMocks();
  });

  it('filters by keyword and category, blocks empty required env vars, and installs after filling required fields', async () => {
    vi.resetModules();
    const hooks = createHookHarness();
    vi.doMock('react', hooks.mockReact);
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

    const { LocalMcpCatalogDialog } = await import('../src/components/LocalMcpCatalogDialog');
    const onClose = vi.fn();
    const onInstall = vi.fn(async (_scope: LocalMcpScope, _name: string, _entry: Record<string, unknown>) => '');
    const onCustomize = vi.fn();

    const renderDialog = () => {
      const tree = hooks.runRender(() =>
        LocalMcpCatalogDialog({
          canUseWorkspace: true,
          initialScope: 'global',
          existingNamesByScope: { global: new Set(['filesystem']), workspace: new Set() },
          onClose,
          onInstall,
          onCustomize,
        }),
      );
      return { tree, elements: collectElements(tree) };
    };

    let { elements } = renderDialog();
    const allCards = elements.filter((el) => typeof el.props['data-catalog-entry'] === 'string');
    expect(allCards).toHaveLength(LOCAL_MCP_CATALOG.length);

    // Existing server is marked "Exists"
    const fsCard = allCards.find((el) => el.props['data-catalog-entry'] === 'filesystem')!;
    expect(textContent(fsCard)).toContain('Exists');

    // Filter by "Developer" category
    const devPill = elements.find((el) => el.type === 'button' && textContent(el).trim() === 'Developer')!;
    (devPill.props.onClick as () => void)();
    ({ elements } = renderDialog());
    const devCards = elements.filter((el) => typeof el.props['data-catalog-entry'] === 'string');
    expect(devCards.map((el) => el.props['data-catalog-entry'])).toContain('github');
    expect(devCards.map((el) => el.props['data-catalog-entry'])).not.toContain('filesystem');

    // Search specifically for "github"
    const searchInput = elements.find((el) => el.type === 'input' && el.props.type === 'search')!;
    (searchInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'github' } });
    ({ elements } = renderDialog());

    // Selecting github never triggers install automatically
    expect(onInstall).not.toHaveBeenCalled();
    const warning = elements.find((el) => el.props['data-testid'] === 'local-mcp-catalog-warning');
    expect(textContent(warning)).toContain('unencrypted in mcp.json');

    // Submitting with empty GITHUB_PERSONAL_ACCESS_TOKEN blocks install and shows inline validation error
    const form = elements.find((el) => el.type === 'form')!;
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });
    ({ elements } = renderDialog());
    expect(onInstall).not.toHaveBeenCalled();
    const errBox = elements.find((el) => el.props['data-testid'] === 'local-mcp-catalog-error');
    expect(textContent(errBox)).toContain('GITHUB_PERSONAL_ACCESS_TOKEN');

    // Fill required token and submit
    const tokenInput = elements.find((el) => el.type === 'input' && el.props.type === 'password')!;
    (tokenInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'ghp_test123' } });
    ({ elements } = renderDialog());
    const form2 = elements.find((el) => el.type === 'form')!;
    await (form2.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });

    expect(onInstall).toHaveBeenCalledWith('global', 'github', {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_test123' },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    hooks.cleanupEffects();
  });

  it('prefills LocalMcpAddDialog via initialDraft without leaking secrets and produces valid mcp.json after re-entry', async () => {
    vi.resetModules();
    const hooks = createHookHarness();
    vi.doMock('react', hooks.mockReact);
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

    const { catalogEntryToDraft } = await import('../src/components/LocalMcpCatalogDialog');
    const { LocalMcpAddDialog } = await import('../src/components/LocalMcpDialogs');

    const github = LOCAL_MCP_CATALOG.find((e) => e.id === 'github')!;
    const draft = catalogEntryToDraft(github, { GITHUB_PERSONAL_ACCESS_TOKEN: 'SYNTH_SECRET_GITHUB_01' });
    expect(draft).toEqual({
      name: 'github',
      transport: 'stdio',
      command: 'npx',
      args: '-y\n@modelcontextprotocol/server-github',
      url: '',
      pairs: 'GITHUB_PERSONAL_ACCESS_TOKEN=',
    });

    const onClose = vi.fn();
    const onAdd = vi.fn(async () => '');
    const renderAdd = () => {
      const tree = hooks.runRender(() =>
        LocalMcpAddDialog({
          canUseWorkspace: true,
          initialScope: 'workspace',
          initialDraft: draft,
          onClose,
          onAdd,
        }),
      );
      return { tree, elements: collectElements(tree) };
    };

    let { elements } = renderAdd();
    const pairsArea = elements.find((el) => el.type === 'textarea' && el.props.value === 'GITHUB_PERSONAL_ACCESS_TOKEN=')!;
    expect(pairsArea).toBeTruthy();

    // User re-enters token in LocalMcpAddDialog before saving
    (pairsArea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'GITHUB_PERSONAL_ACCESS_TOKEN=ghp_custom' },
    });
    ({ elements } = renderAdd());

    // Verify editLocalMcpJson integration directly with user-entered value
    const built = buildLocalMcpEntry({ ...draft, pairs: 'GITHUB_PERSONAL_ACCESS_TOKEN=ghp_custom' }, true);
    expect(built.ok).toBe(true);
    if (built.ok) {
      const merged = editLocalMcpJson('{\n  "mcpServers": {}\n}\n', { type: 'add', name: draft.name, entry: built.entry }, true);
      expect(merged.ok).toBe(true);
      if (merged.ok) {
        expect(JSON.parse(merged.content).mcpServers.github).toEqual({
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_custom' },
        });
      }
    }

    const form = elements.find((el) => el.type === 'form')!;
    await (form.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });

    expect(onAdd).toHaveBeenCalledWith('workspace', 'github', {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_custom' },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    hooks.cleanupEffects();
  });

  it('redacts secret values across all secret-bearing catalog entries on Customize while preserving non-sensitive fields in plain text controls', async () => {
    vi.resetModules();
    const catalogHooks = createHookHarness();
    vi.doMock('react', catalogHooks.mockReact);
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

    const { catalogEntryToDraft, LocalMcpCatalogDialog } = await import('../src/components/LocalMcpCatalogDialog');

    const secretMarker = 'SYNTH_SECRET_MARKER_9F2A';
    const nonSecretTeamId = 'T01234567';

    for (const entryId of ['github', 'context7', 'brave-search', 'slack'] as const) {
      const entry = LOCAL_MCP_CATALOG.find((item) => item.id === entryId)!;
      const fields = entry.transport === 'http' ? (entry.headerFields ?? []) : (entry.envFields ?? []);
      const injected: Record<string, string> = {};
      for (const field of fields) {
        injected[field.key] = field.secret ? secretMarker : nonSecretTeamId;
      }
      const draft = catalogEntryToDraft(entry, injected);
      expect(draft.pairs).not.toContain(secretMarker);
      for (const field of fields) {
        const sep = entry.transport === 'http' ? ': ' : '=';
        if (field.secret) {
          expect(draft.pairs).toContain(`${field.key}${sep}`);
        } else {
          expect(draft.pairs).toContain(`${field.key}${sep}${nonSecretTeamId}`);
        }
      }
    }

    // Full Customize handoff from LocalMcpCatalogDialog -> LocalMcpAddDialog using Slack (1 secret + 1 non-secret)
    let handedOff: { scope: LocalMcpScope; draft: ReturnType<typeof catalogEntryToDraft> } | null = null;
    const renderCatalog = () => {
      const tree = catalogHooks.runRender(() =>
        LocalMcpCatalogDialog({
          canUseWorkspace: true,
          initialScope: 'global',
          existingNamesByScope: { global: new Set(), workspace: new Set() },
          onClose: vi.fn(),
          onInstall: vi.fn(async () => ''),
          onCustomize: (scope, draft) => {
            handedOff = { scope, draft };
          },
        }),
      );
      return { tree, elements: collectElements(tree) };
    };

    let { elements } = renderCatalog();
    const slackCard = elements.find((el) => el.props['data-catalog-entry'] === 'slack')!;
    (slackCard.props.onClick as () => void)();
    ({ elements } = renderCatalog());

    const secretInput = elements.find((el) => el.type === 'input' && el.props.type === 'password')!;
    const teamIdInput = elements.find((el) => el.type === 'input' && el.props.type === 'text')!;
    (secretInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: secretMarker } });
    (teamIdInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: nonSecretTeamId } });
    ({ elements } = renderCatalog());

    const customizeBtn = elements.find((el) => el.type === 'button' && textContent(el).trim() === 'Customize')!;
    (customizeBtn.props.onClick as () => void)();
    catalogHooks.cleanupEffects();

    expect(handedOff).not.toBeNull();

    vi.resetModules();
    const addHooks = createHookHarness();
    vi.doMock('react', addHooks.mockReact);
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));
    const { LocalMcpAddDialog } = await import('../src/components/LocalMcpDialogs');

    const addTree = addHooks.runRender(() =>
      LocalMcpAddDialog({
        canUseWorkspace: true,
        initialScope: handedOff!.scope,
        initialDraft: handedOff!.draft,
        onClose: vi.fn(),
        onAdd: vi.fn(async () => ''),
      }),
    );
    const addElements = collectElements(addTree);
    const plainTextControls = addElements.filter(
      (el) => (el.type === 'input' && el.props.type !== 'password') || el.type === 'textarea',
    );
    expect(plainTextControls.length).toBeGreaterThan(0);
    for (const control of plainTextControls) {
      expect(String(control.props.value ?? '')).not.toContain(secretMarker);
    }

    const pairsControl = addElements.find(
      (el) => el.type === 'textarea' && String(el.props.value ?? '').includes('SLACK_BOT_TOKEN='),
    );
    expect(pairsControl).toBeTruthy();
    expect(String(pairsControl!.props.value)).toBe(`SLACK_BOT_TOKEN=\nSLACK_TEAM_ID=${nonSecretTeamId}`);
    addHooks.cleanupEffects();
  });

  it('shows Browse Catalog in header and empty state, supports direct install and Customize handoff in SettingsLocalMcpPanel', async () => {
    vi.resetModules();
    const hooks = createHookHarness();
    vi.doMock('react', hooks.mockReact);
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

    let savedJson = '{\n  "mcpServers": {}\n}\n';
    const fetchLocalMcpStatus = vi.fn(async (): Promise<LocalMcpStatusResponse> => ({
      ok: true,
      servers: [],
      configPaths: { global: '/home/example/.Osmat/mcp.json', workspace: '/repo/app/.Osmat/mcp.json' },
      configErrors: [],
      checkedAt: '2026-12-26T00:00:00.000Z',
    }));
    const fetchLocalMcpConfig = vi.fn(async (scope: LocalMcpScope): Promise<LocalMcpConfigResponse> => ({
      ok: true,
      scope,
      path: scope === 'global' ? '/home/example/.Osmat/mcp.json' : '/repo/app/.Osmat/mcp.json',
      exists: true,
      content: savedJson,
      valid: true,
    }));
    const saveLocalMcpConfig = vi.fn(async (scope: LocalMcpScope, content: string): Promise<LocalMcpSaveResponse> => {
      savedJson = content;
      return {
        ok: true,
        scope,
        path: scope === 'global' ? '/home/example/.Osmat/mcp.json' : '/repo/app/.Osmat/mcp.json',
        saved: true,
        content,
        servers: [
          {
            name: 'filesystem',
            scope,
            source: scope === 'workspace' ? 'project' : 'home',
            transport: 'stdio',
            status: scope === 'workspace' ? 'unapproved' : 'connected',
            toolCount: scope === 'workspace' ? 0 : 4,
            tools: [],
            error: null,
            checkedAt: '2026-12-26T00:01:00.000Z',
          },
        ],
        configErrors: [],
      };
    });

    vi.doMock('../src/state/localMcpApi', async () => {
      const actual = await vi.importActual<typeof import('../src/state/localMcpApi')>('../src/state/localMcpApi');
      return { ...actual, fetchLocalMcpStatus, fetchLocalMcpConfig, saveLocalMcpConfig };
    });

    const { SettingsLocalMcpPanel } = await import('../src/components/SettingsLocalMcpPanel');
    const { LocalMcpCatalogDialog } = await import('../src/components/LocalMcpCatalogDialog');
    const { LocalMcpAddDialog } = await import('../src/components/LocalMcpDialogs');

    const store = {
      connectionMode: 'server-hub',
      selectedWorkspacePath: '/repo/app',
      activeSession: null,
      hostCapabilities: { workspaceRoot: '' },
      pushToast: vi.fn(),
      refreshCompiledPrompt: vi.fn(async () => undefined),
    } as unknown as OsmatProductStore;

    const renderPanel = () => {
      const tree = hooks.runRender(() => SettingsLocalMcpPanel({ store, onBack: vi.fn() }));
      return { tree, elements: collectElements(tree) };
    };

    renderPanel();
    await flushMicrotasks();
    let { elements } = renderPanel();

    // Both header and empty state render "Browse Catalog"
    const browseButtons = elements.filter((el) => el.type === 'button' && textContent(el).trim() === 'Browse Catalog');
    expect(browseButtons).toHaveLength(2);

    // Open catalog dialog
    (browseButtons[0]!.props.onClick as () => void)();
    ({ elements } = renderPanel());
    const catalogDialog = elements.find((el) => el.type === LocalMcpCatalogDialog);
    expect(catalogDialog).toBeTruthy();

    // Trigger Customize handoff -> closes catalog and opens LocalMcpAddDialog with initialDraft
    (catalogDialog!.props.onCustomize as (scope: LocalMcpScope, draft: Record<string, string>) => void)('workspace', {
      name: 'filesystem',
      transport: 'stdio',
      command: 'npx',
      args: '-y\n@modelcontextprotocol/server-filesystem\n.',
      url: '',
      pairs: '',
    });
    ({ elements } = renderPanel());
    expect(elements.some((el) => el.type === LocalMcpCatalogDialog)).toBe(false);
    const addDialog = elements.find((el) => el.type === LocalMcpAddDialog);
    expect(addDialog).toBeTruthy();
    expect(addDialog?.props.initialScope).toBe('workspace');
    expect(addDialog?.props.initialDraft).toMatchObject({ name: 'filesystem', command: 'npx' });

    // Close add dialog, reopen catalog, and install directly
    (addDialog!.props.onClose as () => void)();
    ({ elements } = renderPanel());
    const browseBtnAgain = elements.find((el) => el.type === 'button' && textContent(el).trim() === 'Browse Catalog')!;
    (browseBtnAgain.props.onClick as () => void)();
    ({ elements } = renderPanel());
    const catalogAgain = elements.find((el) => el.type === LocalMcpCatalogDialog)!;
    const problem = await (catalogAgain.props.onInstall as (scope: LocalMcpScope, name: string, entry: Record<string, unknown>) => Promise<string>)(
      'global',
      'filesystem',
      { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
    );
    expect(problem).toBe('');
    expect(saveLocalMcpConfig).toHaveBeenCalledTimes(1);
    expect(JSON.parse(savedJson).mcpServers.filesystem).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    });
    expect(store.refreshCompiledPrompt).toHaveBeenCalledWith(true);
    hooks.cleanupEffects();
  });

  it('synchronizes selectedId and clears secret fieldValues when search or category filters hide the selected entry', async () => {
    vi.resetModules();
    const hooks = createHookHarness();
    vi.doMock('react', hooks.mockReact);
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

    const { LocalMcpCatalogDialog } = await import('../src/components/LocalMcpCatalogDialog');

    const renderCatalog = () => {
      const tree = hooks.runRender(() =>
        LocalMcpCatalogDialog({
          canUseWorkspace: true,
          initialScope: 'global',
          existingNamesByScope: { global: new Set(), workspace: new Set() },
          onClose: vi.fn(),
          onInstall: vi.fn(async () => ''),
          onCustomize: vi.fn(),
        }),
      );
      return { tree, elements: collectElements(tree) };
    };

    let { elements } = renderCatalog();

    // 1. Select github and type a secret token
    const githubCard = elements.find((el) => el.props['data-catalog-entry'] === 'github')!;
    (githubCard.props.onClick as () => void)();
    ({ elements } = renderCatalog());

    const secretInput = elements.find((el) => el.type === 'input' && el.props.type === 'password')!;
    (secretInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'ghp_filter_secret_123' } });
    ({ elements } = renderCatalog());
    expect(elements.find((el) => el.type === 'input' && el.props.type === 'password')?.props.value).toBe('ghp_filter_secret_123');

    // 2. Filter by search query that hides github -> selectedId syncs to filesystem and clears fieldValues
    const searchInput = elements.find((el) => el.type === 'input' && el.props.type === 'search')!;
    (searchInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'filesystem' } });
    ({ elements } = renderCatalog());
    expect(elements.find((el) => el.props['data-catalog-entry'] === 'filesystem')?.props['aria-pressed']).toBe(true);

    // 3. Clearing the search filter keeps filesystem selected (does not snap back to github)
    const searchAfter = elements.find((el) => el.type === 'input' && el.props.type === 'search')!;
    (searchAfter.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '' } });
    ({ elements } = renderCatalog());
    expect(elements.find((el) => el.props['data-catalog-entry'] === 'filesystem')?.props['aria-pressed']).toBe(true);

    // 4. Re-selecting github has an empty password field (no stale secret retained)
    const githubAgain = elements.find((el) => el.props['data-catalog-entry'] === 'github')!;
    (githubAgain.props.onClick as () => void)();
    ({ elements } = renderCatalog());
    expect(elements.find((el) => el.type === 'input' && el.props.type === 'password')?.props.value).toBe('');

    // 5. Type secret again and filter to empty result, then switch category -> secret cleared and fallback selectable
    const secretAgain = elements.find((el) => el.type === 'input' && el.props.type === 'password')!;
    (secretAgain.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'ghp_category_secret_456' } });
    ({ elements } = renderCatalog());

    const categoryPills = elements.filter((el) => el.type === 'button' && String(el.props.className ?? '').includes('local-mcp-catalog-pill'));
    const githubEntry = LOCAL_MCP_CATALOG.find((item) => item.id === 'github')!;
    const otherCategoryPill = categoryPills.find((pill) => {
      const label = textContent(pill).trim();
      return label !== 'All' && !label.toLowerCase().includes(githubEntry.category.toLowerCase());
    })!;
    expect(otherCategoryPill).toBeTruthy();
    (otherCategoryPill.props.onClick as () => void)();
    ({ elements } = renderCatalog());

    const allPill = elements.find((el) => el.type === 'button' && textContent(el).trim() === 'All')!;
    (allPill.props.onClick as () => void)();
    ({ elements } = renderCatalog());

    // Must not snap back to github; clicking github again shows empty secret
    expect(elements.find((el) => el.props['data-catalog-entry'] === 'github')?.props['aria-pressed']).toBe(false);
    (elements.find((el) => el.props['data-catalog-entry'] === 'github')!.props.onClick as () => void)();
    ({ elements } = renderCatalog());
    expect(elements.find((el) => el.type === 'input' && el.props.type === 'password')?.props.value).toBe('');

    hooks.cleanupEffects();
  });

  it('displays matching bilingual SHA-256 trust warnings in LocalMcpAddDialog for workspace stdio servers', async () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      vi.resetModules();
      const hooks = createHookHarness();
      vi.doMock('react', hooks.mockReact);
      vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale }) }));

      const { LocalMcpAddDialog } = await import('../src/components/LocalMcpDialogs');
      const { LocalMcpCatalogDialog } = await import('../src/components/LocalMcpCatalogDialog');
      const { SegmentedControl } = await import('../src/components/Primitives');

      const renderAdd = (initialScope: LocalMcpScope) => {
        const tree = hooks.runRender(() =>
          LocalMcpAddDialog({
            canUseWorkspace: true,
            initialScope,
            onClose: vi.fn(),
            onAdd: vi.fn(async () => ''),
          }),
        );
        return collectElements(tree);
      };

      let addEls = renderAdd('workspace');
      const addWsWarning = textContent(addEls.find((el) => el.props['data-testid'] === 'local-mcp-add-warning'));

      // Compare against LocalMcpCatalogDialog for workspace stdio
      const catalogHooks = createHookHarness();
      vi.doMock('react', catalogHooks.mockReact);
      const catalogTree = catalogHooks.runRender(() =>
        LocalMcpCatalogDialog({
          canUseWorkspace: true,
          initialScope: 'workspace',
          existingNamesByScope: { global: new Set(), workspace: new Set() },
          onClose: vi.fn(),
          onInstall: vi.fn(async () => ''),
          onCustomize: vi.fn(),
        }),
      );
      const catalogEls = collectElements(catalogTree);
      const catalogWsWarning = textContent(catalogEls.find((el) => el.props['data-testid'] === 'local-mcp-catalog-warning'));
      expect(addWsWarning).toBe(catalogWsWarning);
      expect(addWsWarning).toContain('SHA-256');
      if (locale === 'en') {
        expect(addWsWarning).toContain('explicit SHA-256 trust approval');
      } else {
        expect(addWsWarning).toContain('工作区服务需先通过 SHA-256 信任授权才会执行');
      }

      // Switching scope to global shows the global stdio warning instead of workspace trust text
      vi.doMock('react', hooks.mockReact);
      const scopeControl = addEls.find(
        (el) => el.type === SegmentedControl && el.props.ariaLabel === (locale === 'en' ? 'Save to' : '保存到'),
      );
      expect(scopeControl).toBeTruthy();
      (scopeControl!.props.onChange as (next: LocalMcpScope) => void)('global');
      addEls = renderAdd('workspace');
      const addGlobalWarning = textContent(addEls.find((el) => el.props['data-testid'] === 'local-mcp-add-warning'));
      expect(addGlobalWarning).not.toContain('SHA-256');

      hooks.cleanupEffects();
      catalogHooks.cleanupEffects();
    }
  });
});
