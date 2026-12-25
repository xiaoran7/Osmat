import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateLocalMcpJsonClient, type LocalMcpConfigResponse, type LocalMcpSaveResponse, type LocalMcpScope, type LocalMcpStatusResponse, type LocalMcpTrustResponse } from '../src/state/localMcpApi';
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

async function mountLocalMcpPanelHarness(opts: {
  workspacePath?: string;
  fetchStatus?: (workspacePath?: string) => Promise<LocalMcpStatusResponse>;
  fetchConfig: (scope: LocalMcpScope, workspacePath?: string) => Promise<LocalMcpConfigResponse>;
  saveConfig: (scope: LocalMcpScope, content: string, workspacePath?: string) => Promise<LocalMcpSaveResponse>;
  trustWorkspace?: (workspacePath?: string, approved?: boolean) => Promise<LocalMcpTrustResponse>;
}) {
  vi.resetModules();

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

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useId: () => `:local-mcp-test-${idIdx++}:`,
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
  });

  vi.doMock('../src/i18n/messages', () => ({
    useI18n: () => ({ locale: 'en' }),
  }));

  const fetchLocalMcpStatus = vi.fn(
    opts.fetchStatus ??
      (async () => ({
        ok: true,
        servers: [],
        configPaths: { global: '/home/tanner/.Osmat/mcp.json', workspace: opts.workspacePath ? `${opts.workspacePath}/.Osmat/mcp.json` : null },
        configErrors: [],
        checkedAt: '2026-12-24T00:00:00.000Z',
      })),
  );
  const fetchLocalMcpConfig = vi.fn(opts.fetchConfig);
  const saveLocalMcpConfig = vi.fn(opts.saveConfig);
  const reconnectLocalMcpServerApi = vi.fn(async () => ({ ok: false, error: 'unused' }));
  const trustLocalMcpWorkspaceApi = vi.fn(opts.trustWorkspace ?? (async () => ({ ok: false, error: 'unused' })));

  vi.doMock('../src/state/localMcpApi', async () => {
    const actual = await vi.importActual<typeof import('../src/state/localMcpApi')>('../src/state/localMcpApi');
    return {
      ...actual,
      fetchLocalMcpStatus,
      fetchLocalMcpConfig,
      saveLocalMcpConfig,
      reconnectLocalMcpServerApi,
      trustLocalMcpWorkspaceApi,
    };
  });

  const { SettingsLocalMcpPanel } = await import('../src/components/SettingsLocalMcpPanel');
  const { SegmentedControl } = await import('../src/components/Primitives');

  const store = {
    connectionMode: 'server-hub',
    selectedWorkspacePath: opts.workspacePath ?? '/repo/ws-a',
    activeSession: null,
    hostCapabilities: { workspaceRoot: '' },
    pushToast: vi.fn(),
    refreshCompiledPrompt: vi.fn(async () => undefined),
  } as unknown as OsmatProductStore;

  const render = () => {
    refIdx = 0;
    stateIdx = 0;
    memoIdx = 0;
    cbIdx = 0;
    effectIdx = 0;
    pendingEffects = [];
    const tree = SettingsLocalMcpPanel({ store, onBack: vi.fn() });
    const toRun = pendingEffects.slice();
    pendingEffects = [];
    for (const run of toRun) run();
    const elements = collectElements(tree);
    const scopeControl = elements.find((el) => el.type === SegmentedControl);
    const textarea = elements.find((el) => el.type === 'textarea');
    const saveButton = elements.find(
      (el) => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('btn-primary'),
    );
    const pathCode = elements.find(
      (el) => el.type === 'code' && typeof el.props.className === 'string' && el.props.className.includes('local-mcp-path-code'),
    );
    return { tree, elements, scopeControl, textarea, saveButton, pathCode };
  };

  return {
    store,
    render,
    fetchLocalMcpStatus,
    fetchLocalMcpConfig,
    saveLocalMcpConfig,
    trustLocalMcpWorkspaceApi,
    cleanup: () => {
      for (const eff of effects) {
        if (typeof eff?.cleanup === 'function') eff.cleanup();
      }
      vi.doUnmock('react');
      vi.doUnmock('../src/i18n/messages');
      vi.doUnmock('../src/state/localMcpApi');
    },
  };
}

describe('Local MCP Client-Side Schema Validation', () => {
  it('accepts valid global/workspace mcpServers JSON and counts configured servers', () => {
    const empty = validateLocalMcpJsonClient('{\n  "mcpServers": {}\n}\n', false);
    expect(empty.ok).toBe(true);
    expect(empty.serverCount).toBe(0);

    const valid = validateLocalMcpJsonClient(
      JSON.stringify({
        mcpServers: {
          filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
          docs: { url: 'https://mcp.example.com/sse', headers: { Authorization: 'Bearer token' } },
        },
      }),
      true,
    );
    expect(valid.ok).toBe(true);
    expect(valid.serverCount).toBe(2);
  });

  it('returns localized Chinese and English syntax errors without throwing', () => {
    const broken = '{\n  "mcpServers": {\n    "demo": { "command": "node", }\n  }\n}';
    const zh = validateLocalMcpJsonClient(broken, false);
    expect(zh.ok).toBe(false);
    expect(zh.code).toBe('invalid_json');
    expect(zh.message).toContain('JSON 语法错误');

    const en = validateLocalMcpJsonClient(broken, true);
    expect(en.ok).toBe(false);
    expect(en.code).toBe('invalid_json');
    expect(en.message).toContain('Invalid JSON syntax');
  });

  it('rejects invalid mcpServers structure and field types', () => {
    expect(validateLocalMcpJsonClient('', false).code).toBe('empty_json');
    expect(validateLocalMcpJsonClient('[]', true).code).toBe('invalid_root');
    expect(validateLocalMcpJsonClient('{}', false).code).toBe('invalid_mcp_servers');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{}}}', false).code).toBe('missing_transport');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"command":"a","url":"http://127.0.0.1:80"}}}', true).code).toBe('ambiguous_transport');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"command":"node","args":["ok",1]}}}', false).code).toBe('invalid_args');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"url":"ws://localhost"}}}', true).code).toBe('invalid_url');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"command":"node","env":{"A":1}}}}', false).code).toBe('invalid_env');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"command":"node","timeoutMs":-5}}}', true).code).toBe('invalid_timeout');
  });
});

describe('SettingsLocalMcpPanel Cross-Scope Save Fencing', () => {
  let activeCleanup: (() => void) | null = null;

  afterEach(() => {
    activeCleanup?.();
    activeCleanup = null;
    vi.restoreAllMocks();
  });

  it('disables and ignores Global/Workspace scope switches while a slow Save & Reload is in flight', async () => {
    const globalSecretJson = '{\n  "mcpServers": {\n    "personal": { "command": "node", "env": { "API_KEY": "sk-personal-secret" } }\n  }\n}\n';
    const workspaceJson = '{\n  "mcpServers": {\n    "repo-tool": { "command": "node" }\n  }\n}\n';
    const saveDeferred = createDeferred<LocalMcpSaveResponse>();

    const harness = await mountLocalMcpPanelHarness({
      workspacePath: '/repo/project-a',
      fetchConfig: async (scope) => ({
        ok: true,
        scope,
        path: scope === 'global' ? '/home/tanner/.Osmat/mcp.json' : '/repo/project-a/.Osmat/mcp.json',
        exists: true,
        content: scope === 'global' ? globalSecretJson : workspaceJson,
        valid: true,
      }),
      saveConfig: () => saveDeferred.promise,
    });
    activeCleanup = harness.cleanup;

    harness.render();
    await flushMicrotasks();
    const ready = harness.render();
    expect(ready.scopeControl?.props.value).toBe('global');
    expect(ready.scopeControl?.props.disabled).toBe(false);
    expect(ready.textarea?.props.value).toBe(globalSecretJson);

    // Start slow save on Global tab
    (ready.saveButton?.props.onClick as () => void)();
    const saving = harness.render();
    expect(saving.scopeControl?.props.disabled).toBe(true);
    expect(harness.saveLocalMcpConfig).toHaveBeenCalledTimes(1);
    expect(harness.saveLocalMcpConfig).toHaveBeenCalledWith('global', globalSecretJson, '/repo/project-a');

    // Attempt to switch to Workspace mid-save (even if onChange is invoked directly)
    (saving.scopeControl?.props.onChange as (next: LocalMcpScope) => void)('workspace');
    const stillSaving = harness.render();
    expect(stillSaving.scopeControl?.props.value).toBe('global');
    expect(harness.fetchLocalMcpConfig).toHaveBeenCalledTimes(1);

    // Finish slow save -> control re-enables and stays on Global
    saveDeferred.resolve({
      ok: true,
      scope: 'global',
      path: '/home/tanner/.Osmat/mcp.json',
      saved: true,
      content: globalSecretJson,
      servers: [],
      configErrors: [],
    });
    await flushMicrotasks();
    const afterSave = harness.render();
    expect(afterSave.scopeControl?.props.disabled).toBe(false);
    expect(afterSave.scopeControl?.props.value).toBe('global');
    expect(afterSave.textarea?.props.value).toBe(globalSecretJson);
  });

  it('does not overwrite newly loaded workspace config when an in-flight save from a previous workspace resolves late', async () => {
    const wsASecretJson = '{\n  "mcpServers": {\n    "ws-a": { "command": "node", "env": { "TOKEN": "secret-a" } }\n  }\n}\n';
    const wsBCleanJson = '{\n  "mcpServers": {\n    "ws-b": { "command": "node" }\n  }\n}\n';
    const saveDeferred = createDeferred<LocalMcpSaveResponse>();

    const harness = await mountLocalMcpPanelHarness({
      workspacePath: '/repo/ws-a',
      fetchConfig: async (scope, ws) => ({
        ok: true,
        scope,
        path: `${ws}/.Osmat/mcp.json`,
        exists: true,
        content: ws === '/repo/ws-a' ? wsASecretJson : wsBCleanJson,
        valid: true,
      }),
      saveConfig: () => saveDeferred.promise,
    });
    activeCleanup = harness.cleanup;

    harness.render();
    await flushMicrotasks();
    // Switch to workspace scope on ws-a
    let view = harness.render();
    (view.scopeControl?.props.onChange as (next: LocalMcpScope) => void)('workspace');
    harness.render();
    await flushMicrotasks();
    view = harness.render();
    expect(view.textarea?.props.value).toBe(wsASecretJson);

    // Start slow save for ws-a
    (view.saveButton?.props.onClick as () => void)();
    harness.render();

    // Workspace switches externally to ws-b while ws-a save is still in flight
    (harness.store as { selectedWorkspacePath: string }).selectedWorkspacePath = '/repo/ws-b';
    harness.render();
    await flushMicrotasks();
    view = harness.render();
    expect(view.textarea?.props.value).toBe(wsBCleanJson);
    expect(view.pathCode?.props.children).toBe('/repo/ws-b/.Osmat/mcp.json');

    // Late resolution of ws-a save must NOT clobber ws-b editor buffer or path
    saveDeferred.resolve({
      ok: true,
      scope: 'workspace',
      path: '/repo/ws-a/.Osmat/mcp.json',
      saved: true,
      content: wsASecretJson,
      servers: [],
      configErrors: [],
    });
    await flushMicrotasks();
    const afterLateSave = harness.render();
    expect(afterLateSave.textarea?.props.value).toBe(wsBCleanJson);
    expect(afterLateSave.pathCode?.props.children).toBe('/repo/ws-b/.Osmat/mcp.json');
  });

  it('clears Global secrets from the editor and blocks saving when switching to an unavailable Workspace scope', async () => {
    const globalSecretJson = '{\n  "mcpServers": {\n    "personal": { "command": "node", "env": { "API_KEY": "sk-never-leak" } }\n  }\n}\n';
    const harness = await mountLocalMcpPanelHarness({
      workspacePath: '',
      fetchConfig: async (scope) => {
        if (scope === 'global') {
          return {
            ok: true,
            scope: 'global',
            path: '/home/tanner/.Osmat/mcp.json',
            exists: true,
            content: globalSecretJson,
            valid: true,
          };
        }
        return {
          ok: false,
          scope: 'workspace',
          path: '',
          exists: false,
          content: '{\n  "mcpServers": {}\n}\n',
          valid: false,
          error: 'No active workspace directory is available for workspace mcp.json.',
        };
      },
      saveConfig: async () => ({ ok: true }),
    });
    activeCleanup = harness.cleanup;

    harness.render();
    await flushMicrotasks();
    const globalView = harness.render();
    expect(globalView.textarea?.props.value).toBe(globalSecretJson);

    // Switch to Workspace where config load fails
    (globalView.scopeControl?.props.onChange as (next: LocalMcpScope) => void)('workspace');
    harness.render();
    await flushMicrotasks();
    const failedWorkspaceView = harness.render();
    expect(String(failedWorkspaceView.textarea?.props.value)).not.toContain('sk-never-leak');
    expect(failedWorkspaceView.saveButton?.props.disabled).toBe(true);

    // Clicking save must be blocked and never write to workspace scope
    (failedWorkspaceView.saveButton?.props.onClick as () => void)();
    await flushMicrotasks();
    expect(harness.saveLocalMcpConfig).not.toHaveBeenCalled();
  });

  it('switches a server off in its own file, reading that file first and leaving the open editor alone', async () => {
    const files: Record<string, string> = {
      global: '{"mcpServers":{"g":{"command":"node"}}}',
      workspace: '{"mcpServers":{"constructor":{"command":"node","env":{"K":"v"}}}}',
    };
    const harness = await mountLocalMcpPanelHarness({
      fetchStatus: async () => ({
        ok: true,
        servers: [{ name: 'constructor', scope: 'workspace', source: 'project', transport: 'stdio', status: 'connected', toolCount: 0, tools: [], error: null, checkedAt: '' }],
        configPaths: { global: '', workspace: '' }, configErrors: [], checkedAt: '',
      }),
      fetchConfig: async (scope) => ({ ok: true, scope, path: scope, exists: true, content: files[scope]!, valid: true }),
      saveConfig: async (scope, content) => { files[scope] = content; return { ok: true, content, servers: [], configErrors: [] }; },
    });
    activeCleanup = harness.cleanup;
    const { ModernSwitch } = await import('../src/components/Primitives');
    const flip = () => {
      const toggle = harness.render().elements.find((el) => el.type === ModernSwitch)!;
      expect(toggle.props.disabled).toBe(false);
      (toggle.props.onChange as (next: boolean) => void)(false);
    };

    harness.render();
    await flushMicrotasks();
    harness.render();
    // Changed on disk after the panel was opened.
    files.workspace = '{"mcpServers":{"constructor":{"command":"node","env":{"K":"v2"}}}}';
    flip();
    await flushMicrotasks(20);
    expect(harness.saveLocalMcpConfig).toHaveBeenCalledTimes(1);
    expect(JSON.parse(files.workspace)).toEqual({ mcpServers: { constructor: { command: 'node', env: { K: 'v2' }, disabled: true } } });
    expect(harness.render().textarea?.props.value).toBe(files.global);
  });

  it('does not write a file that has unsaved changes in the editor', async () => {
    const harness = await mountLocalMcpPanelHarness({
      fetchStatus: async () => ({
        ok: true,
        servers: [{ name: 'g', scope: 'global', source: 'home', transport: 'stdio', status: 'connected', toolCount: 0, tools: [], error: null, checkedAt: '' }],
        configPaths: { global: '', workspace: '' }, configErrors: [], checkedAt: '',
      }),
      fetchConfig: async (scope) => ({ ok: true, scope, path: '', exists: true, content: '{"mcpServers":{"g":{"command":"node"}}}', valid: true }),
      saveConfig: async () => ({ ok: true }),
    });
    activeCleanup = harness.cleanup;
    const { ModernSwitch } = await import('../src/components/Primitives');
    harness.render();
    await flushMicrotasks();
    (harness.render().textarea!.props.onChange as (event: unknown) => void)({ target: { value: '{"mcpServers":{}}' } });
    (harness.render().elements.find((el) => el.type === ModernSwitch)!.props.onChange as (next: boolean) => void)(false);
    await flushMicrotasks(20);
    expect(harness.saveLocalMcpConfig).not.toHaveBeenCalled();
    expect(harness.store.pushToast).toHaveBeenCalledWith(expect.stringContaining('Save or reset'));
    expect(harness.render().textarea?.props.value).toBe('{"mcpServers":{}}');
  });

  it('treats both scopes as one file when they resolve to the same path', async () => {
    let file = '{"mcpServers":{"g":{"command":"node"}}}';
    const harness = await mountLocalMcpPanelHarness({
      fetchStatus: async () => ({
        ok: true,
        servers: [{ name: 'g', scope: 'workspace', source: 'project', transport: 'stdio', status: 'connected', toolCount: 0, tools: [], error: null, checkedAt: '' }],
        configPaths: { global: '/h/mcp.json', workspace: '/h/mcp.json' }, configErrors: [], checkedAt: '',
      }),
      fetchConfig: async (scope) => ({ ok: true, scope, path: '/h/mcp.json', exists: true, content: file, valid: true }),
      saveConfig: async (scope, content) => { file = content; return { ok: true, scope, path: '/h/mcp.json', content, servers: [], configErrors: [] }; },
    });
    activeCleanup = harness.cleanup;
    const { ModernSwitch } = await import('../src/components/Primitives');
    const edit = (value: string) => (harness.render().textarea!.props.onChange as (event: unknown) => void)({ target: { value } });
    const flip = () => (harness.render().elements.find((el) => el.type === ModernSwitch)!.props.onChange as (next: boolean) => void)(false);
    harness.render();
    await flushMicrotasks();
    const original = file;
    edit('{"mcpServers":{}}');
    flip();
    await flushMicrotasks(20);
    expect(harness.saveLocalMcpConfig).not.toHaveBeenCalled();
    edit(original);
    flip();
    await flushMicrotasks(20);
    expect(JSON.parse(file).mcpServers.g.disabled).toBe(true);
    const view = harness.render();
    expect(view.textarea?.props.value).toBe(file);
    expect(view.saveButton?.props.disabled).toBe(false);
  });

  it('never writes to a new workspace from rows or dialogs opened for the previous one', async () => {
    const entry = '{"mcpServers":{"same":{"command":"node"}}}';
    const files: Record<string, string> = { '/repo/ws-a': entry, '/repo/ws-b': entry };
    const probeB = createDeferred<LocalMcpStatusResponse>();
    const status = (ok: boolean): LocalMcpStatusResponse => ({
      ok,
      servers: ok ? [{ name: 'same', scope: 'workspace', source: 'project', transport: 'stdio', status: 'connected', toolCount: 0, tools: [], error: null, checkedAt: '' }] : [],
      configPaths: { global: '', workspace: '' }, configErrors: [], checkedAt: '', ...(ok ? {} : { error: 'probe failed' }),
    });
    const harness = await mountLocalMcpPanelHarness({
      workspacePath: '/repo/ws-a',
      fetchStatus: async (ws) => (ws === '/repo/ws-a' ? status(true) : probeB.promise),
      fetchConfig: async (scope, ws) => ({ ok: true, scope, path: `${ws}/${scope}`, exists: true, content: scope === 'workspace' ? files[ws!]! : '{"mcpServers":{}}', valid: true }),
      saveConfig: async (_scope, content, ws) => { files[ws!] = content; return { ok: true, content, servers: [], configErrors: [] }; },
    });
    activeCleanup = harness.cleanup;
    const { ModernSwitch } = await import('../src/components/Primitives');
    const { LocalMcpAddDialog, LocalMcpRemoveDialog } = await import('../src/components/LocalMcpDialogs');
    const has = (type: unknown) => harness.render().elements.some((el) => el.type === type);
    const click = (match: (props: Record<string, unknown>) => boolean) =>
      (harness.render().elements.find((el) => el.type === 'button' && match(el.props))!.props.onClick as () => void)();

    harness.render();
    await flushMicrotasks();
    click((props) => props['aria-label'] === 'Delete same');
    click((props) => collectElements(props.children as ReactNode).some((el) => el.props.children === 'Add'));
    const inA = harness.render().elements;
    expect(inA.some((el) => el.type === LocalMcpAddDialog)).toBe(true);
    expect(inA.some((el) => el.type === LocalMcpRemoveDialog)).toBe(true);
    const staleToggle = inA.find((el) => el.type === ModernSwitch)!;

    (harness.store as { selectedWorkspacePath: string }).selectedWorkspacePath = '/repo/ws-b';
    for (const type of [ModernSwitch, LocalMcpAddDialog, LocalMcpRemoveDialog]) expect(has(type)).toBe(false);
    probeB.resolve(status(false));
    await flushMicrotasks();
    for (const type of [ModernSwitch, LocalMcpAddDialog, LocalMcpRemoveDialog]) expect(has(type)).toBe(false);

    // A click already on its way still lands in the workspace the row came from.
    (staleToggle.props.onChange as (next: boolean) => void)(false);
    await flushMicrotasks(20);
    expect(files['/repo/ws-b']).toBe(entry);
    expect(JSON.parse(files['/repo/ws-a']!).mcpServers.same.disabled).toBe(true);
  });

  it('drops the old rows when a refresh of the same workspace fails', async () => {
    let ok = true;
    const harness = await mountLocalMcpPanelHarness({
      fetchStatus: async () => ({
        ok,
        servers: ok ? [{ name: 'g', scope: 'global', source: 'home', transport: 'stdio', status: 'connected', toolCount: 0, tools: [], error: null, checkedAt: '' }] : [],
        configPaths: { global: '', workspace: '' }, configErrors: [], checkedAt: '', ...(ok ? {} : { error: 'probe failed' }),
      }),
      fetchConfig: async (scope) => ({ ok: true, scope, path: scope, exists: true, content: '{"mcpServers":{}}', valid: true }),
      saveConfig: async () => ({ ok: true }),
    });
    activeCleanup = harness.cleanup;
    const { ModernSwitch } = await import('../src/components/Primitives');
    harness.render();
    await flushMicrotasks();
    const view = harness.render();
    expect(view.elements.some((el) => el.type === ModernSwitch)).toBe(true);
    ok = false;
    const refresh = view.elements.find((el) => el.type === 'button' && collectElements(el.props.children as ReactNode).some((c) => c.props.children === 'Refresh'))!;
    (refresh.props.onClick as () => void)();
    await flushMicrotasks();
    const failed = harness.render().elements;
    expect(failed.some((el) => el.type === ModernSwitch)).toBe(false);
    expect(failed.some((el) => el.props.children === 'probe failed')).toBe(true);
  });

  it('displays Unapproved badge with Approve button for untrusted project servers and updates status after approval', async () => {
    const harness = await mountLocalMcpPanelHarness({
      workspacePath: '/repo/untrusted-ws',
      fetchStatus: async () => ({
        ok: true,
        servers: [
          {
            name: 'proj-srv',
            scope: 'workspace',
            source: 'project',
            transport: 'stdio',
            status: 'unapproved',
            toolCount: 0,
            tools: [],
            error: null,
            checkedAt: '2026-12-25T00:00:00.000Z',
          },
        ],
        configPaths: { global: '/home/example/.Osmat/mcp.json', workspace: '/repo/untrusted-ws/.Osmat/mcp.json' },
        configErrors: [],
        checkedAt: '2026-12-25T00:00:00.000Z',
      }),
      fetchConfig: async (scope) => ({ ok: true, scope, path: scope, exists: true, content: '{"mcpServers":{}}', valid: true }),
      saveConfig: async () => ({ ok: true }),
      trustWorkspace: async () => ({
        ok: true,
        approved: true,
        sha256: 'a'.repeat(64),
        servers: [
          {
            name: 'proj-srv',
            scope: 'workspace',
            source: 'project',
            transport: 'stdio',
            status: 'connected',
            toolCount: 2,
            tools: [{ name: 't1', description: '' }, { name: 't2', description: '' }],
            error: null,
            checkedAt: '2026-12-25T00:00:01.000Z',
          },
        ],
        configErrors: [],
      }),
    });
    activeCleanup = harness.cleanup;

    harness.render();
    await flushMicrotasks();
    const initial = harness.render().elements;
    expect(initial.some((el) => el.props.children === 'Unapproved')).toBe(true);
    const approveBtn = initial.find(
      (el) => el.type === 'button' && collectElements(el.props.children as ReactNode).some((c) => c.props.children === 'Approve'),
    );
    expect(approveBtn).toBeDefined();

    (approveBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    expect(harness.trustLocalMcpWorkspaceApi).toHaveBeenCalledWith('/repo/untrusted-ws', true);
    const afterApprove = harness.render().elements;
    expect(afterApprove.some((el) => el.props.children === 'Connected')).toBe(true);
    expect(afterApprove.some((el) => el.props.children === 'Unapproved')).toBe(false);
  });
});
