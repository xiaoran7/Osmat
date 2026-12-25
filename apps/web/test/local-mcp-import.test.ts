import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LocalMcpConfigResponse,
  LocalMcpDiscoverResponse,
  LocalMcpImportResponse,
  LocalMcpImportSelection,
  LocalMcpScope,
  LocalMcpStatusResponse,
} from '../src/state/localMcpApi';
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

async function flushMicrotasks(ticks = 6): Promise<void> {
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
        useId: () => `:import-test-${idIdx++}:`,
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

describe('LocalMcpImportDialog & SettingsLocalMcpPanel Import Flow', () => {
  afterEach(() => {
    vi.doUnmock('react');
    vi.doUnmock('../src/i18n/messages');
    vi.doUnmock('../src/state/localMcpApi');
    vi.restoreAllMocks();
  });

  it('scans candidates, displays masked key counts, and toggles conflict Skip/Overwrite', async () => {
    vi.resetModules();
    const hooks = createHookHarness();
    vi.doMock('react', hooks.mockReact);
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

    const discoverLocalMcpConfigs = vi.fn(async (): Promise<LocalMcpDiscoverResponse> => ({
      ok: true,
      sources: [{ sourceId: 'cursor', sourceLabel: 'Cursor', found: true, serverCount: 2 }],
      candidates: [
        {
          sourceId: 'cursor',
          sourceLabel: 'Cursor',
          name: 'filesystem',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
          envKeys: ['FS_TOKEN', 'MODE'],
          headerKeys: [],
          disabled: false,
          conflict: { global: false, workspace: false },
        },
        {
          sourceId: 'cursor',
          sourceLabel: 'Cursor',
          name: 'docs',
          transport: 'http',
          url: 'https://mcp.example.com/sse',
          envKeys: [],
          headerKeys: ['Authorization'],
          disabled: false,
          conflict: { global: true, workspace: false },
        },
      ],
      checkedAt: '2026-12-25T00:00:00.000Z',
    }));

    vi.doMock('../src/state/localMcpApi', async () => {
      const actual = await vi.importActual<typeof import('../src/state/localMcpApi')>('../src/state/localMcpApi');
      return { ...actual, discoverLocalMcpConfigs };
    });

    const { LocalMcpImportDialog } = await import('../src/components/LocalMcpDialogs');
    const { SegmentedControl } = await import('../src/components/Primitives');
    const onClose = vi.fn();
    const onImport = vi.fn(async (_scope: LocalMcpScope, _selections: LocalMcpImportSelection[]) => '');

    const renderDialog = () => {
      const tree = hooks.runRender(() =>
        LocalMcpImportDialog({
          canUseWorkspace: true,
          workspacePath: '/repo/app',
          initialScope: 'global',
          onClose,
          onImport,
        }),
      );
      return { tree, elements: collectElements(tree) };
    };

    renderDialog();
    await flushMicrotasks();
    let { elements } = renderDialog();

    expect(discoverLocalMcpConfigs).toHaveBeenCalledTimes(1);
    const rows = elements.filter((el) => typeof el.props['data-import-candidate'] === 'string');
    expect(rows).toHaveLength(2);
    expect(textContent(rows[0])).toContain('2 env vars');
    expect(textContent(rows[1])).toContain('1 header');
    expect(textContent(rows[1])).toContain('Exists');

    // Non-conflicting candidate is checked by default; conflicting candidate is unchecked by default
    const checkboxes = elements.filter((el) => el.type === 'input' && el.props.type === 'checkbox');
    expect(checkboxes[0]?.props.checked).toBe(true);
    expect(checkboxes[1]?.props.checked).toBe(false);

    // Check the conflicting candidate and switch its conflict action to Overwrite
    (checkboxes[1]!.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
    ({ elements } = renderDialog());
    const conflictControl = elements.find(
      (el) => el.type === SegmentedControl && el.props.ariaLabel === 'Conflict action for docs',
    );
    expect(conflictControl).toBeTruthy();
    expect(conflictControl?.props.value).toBe('skip');
    (conflictControl!.props.onChange as (next: 'skip' | 'overwrite') => void)('overwrite');
    ({ elements } = renderDialog());

    // Submit form
    const form = elements.find((el) => el.type === 'form');
    await (form!.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });

    expect(onImport).toHaveBeenCalledWith('global', [
      { sourceId: 'cursor', serverName: 'filesystem' },
      { sourceId: 'cursor', serverName: 'docs', conflictAction: 'overwrite' },
    ]);
    expect(onClose).toHaveBeenCalledTimes(1);
    hooks.cleanupEffects();
  });

  it('blocks import when the raw JSON editor is dirty and reloads status and editor after successful import', async () => {
    vi.resetModules();
    const hooks = createHookHarness();
    vi.doMock('react', hooks.mockReact);
    vi.doMock('../src/i18n/messages', () => ({ useI18n: () => ({ locale: 'en' }) }));

    const initialJson = '{\n  "mcpServers": {}\n}\n';
    const importedJson = '{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx"\n    }\n  }\n}\n';

    const fetchLocalMcpStatus = vi.fn(async (): Promise<LocalMcpStatusResponse> => ({
      ok: true,
      servers: [],
      configPaths: { global: '/home/example/.Osmat/mcp.json', workspace: '/repo/app/.Osmat/mcp.json' },
      configErrors: [],
      checkedAt: '2026-12-25T00:00:00.000Z',
    }));
    const fetchLocalMcpConfig = vi.fn(async (scope: LocalMcpScope): Promise<LocalMcpConfigResponse> => ({
      ok: true,
      scope,
      path: scope === 'global' ? '/home/example/.Osmat/mcp.json' : '/repo/app/.Osmat/mcp.json',
      exists: true,
      content: initialJson,
      valid: true,
    }));
    const importLocalMcpServers = vi.fn(async (): Promise<LocalMcpImportResponse> => ({
      ok: true,
      scope: 'global',
      path: '/home/example/.Osmat/mcp.json',
      saved: true,
      imported: ['filesystem'],
      overwritten: [],
      skipped: [],
      content: importedJson,
      servers: [
        {
          name: 'filesystem',
          scope: 'global',
          source: 'home',
          transport: 'stdio',
          status: 'connected',
          toolCount: 3,
          tools: [],
          error: null,
          checkedAt: '2026-12-25T00:01:00.000Z',
        },
      ],
      configErrors: [],
      checkedAt: '2026-12-25T00:01:00.000Z',
    }));

    vi.doMock('../src/state/localMcpApi', async () => {
      const actual = await vi.importActual<typeof import('../src/state/localMcpApi')>('../src/state/localMcpApi');
      return {
        ...actual,
        fetchLocalMcpStatus,
        fetchLocalMcpConfig,
        importLocalMcpServers,
      };
    });

    const { SettingsLocalMcpPanel } = await import('../src/components/SettingsLocalMcpPanel');
    const { LocalMcpImportDialog } = await import('../src/components/LocalMcpDialogs');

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

    // Open Import dialog
    const importBtn = elements.find((el) => el.type === 'button' && textContent(el).trim() === 'Import');
    expect(importBtn).toBeTruthy();
    (importBtn!.props.onClick as () => void)();
    ({ elements } = renderPanel());

    // Make the raw JSON editor dirty
    const textarea = elements.find((el) => el.type === 'textarea');
    (textarea!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '{ "mcpServers": { "unsaved": {} } }' } });
    ({ elements } = renderPanel());

    let dialog = elements.find((el) => el.type === LocalMcpImportDialog);
    expect(dialog).toBeTruthy();
    const dirtyError = await (dialog!.props.onImport as (scope: LocalMcpScope, selections: LocalMcpImportSelection[]) => Promise<string>)(
      'global',
      [{ sourceId: 'cursor', serverName: 'filesystem' }],
    );
    expect(dirtyError).toContain('Save or reset your changes');
    expect(importLocalMcpServers).not.toHaveBeenCalled();

    // Reset editor back to saved text and import again
    (textarea!.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: initialJson } });
    ({ elements } = renderPanel());
    dialog = elements.find((el) => el.type === LocalMcpImportDialog);
    const okResult = await (dialog!.props.onImport as (scope: LocalMcpScope, selections: LocalMcpImportSelection[]) => Promise<string>)(
      'global',
      [{ sourceId: 'cursor', serverName: 'filesystem' }],
    );
    expect(okResult).toBe('');
    expect(importLocalMcpServers).toHaveBeenCalledTimes(1);

    ({ elements } = renderPanel());
    const updatedTextarea = elements.find((el) => el.type === 'textarea');
    expect(updatedTextarea?.props.value).toBe(importedJson);
    const serverRow = elements.find((el) => el.props['data-mcp-server'] === 'filesystem');
    expect(serverRow).toBeTruthy();
    expect(store.refreshCompiledPrompt).toHaveBeenCalledWith(true);
    hooks.cleanupEffects();
  });
});
