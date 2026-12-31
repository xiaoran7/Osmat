import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessMode, PermissionPolicy } from '@osmat/protocol';

let mockHookActive = false;

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!mockHookActive) return actual.useState(initial);
      const val = typeof initial === 'function' ? (initial as () => T)() : initial;
      return [val, () => {}] as const;
    },
    useRef<T>(initial: T) {
      if (!mockHookActive) return actual.useRef(initial);
      return { current: initial };
    },
    useEffect() {
      if (!mockHookActive) return actual.useEffect(...(arguments as unknown as Parameters<typeof actual.useEffect>));
    },
    useLayoutEffect() {
      if (!mockHookActive) return actual.useLayoutEffect(...(arguments as unknown as Parameters<typeof actual.useLayoutEffect>));
    },
    useMemo<T>(factory: () => T) {
      if (!mockHookActive) return actual.useMemo(...(arguments as unknown as Parameters<typeof actual.useMemo>));
      return factory();
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      if (!mockHookActive) return actual.useCallback(...(arguments as unknown as Parameters<typeof actual.useCallback>));
      return fn;
    },
    useContext<T>(ctx: React.Context<T>) {
      if (!mockHookActive) return actual.useContext(ctx);
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal: (node: unknown) => node,
  };
});

import {
  COMPOSER_PERMISSIONS,
  isComposerPermission,
  localComposerPermission,
  remotePermissionSettings,
  remotePermissionToComposer,
} from '../src/lib/composerPermissions';
import {
  readLocalMode,
  readLocalPermissionPolicy,
  rememberLocalMode,
  rememberLocalPermissionPolicy,
} from '../src/state/composerPreferences';
import { ComposerPermissionButton } from '../src/components/ComposerToolbar';
import { ComposerPermissionPopover } from '../src/components/ComposerToolsPopovers';
import {
  AgentHubComposerPopover,
  ComposerRemoteLaunchPermissionControl,
} from '../src/components/ComposerRemoteControls';
import { PromptSkillsMemoryPage } from '../src/components/PromptSkillsMemoryPage';
import { compileProductPrompt } from '../src/state/productApiClient';
import { resetActiveConnectionInfo, setActiveConnectionInfo } from '../src/state/productBootstrapConn';
import { compileStandalonePrompt } from '../src/state/productSseClient';
import type { OsmatProductStore } from '../src/types/product';

/**
 * Unit tests for read-only `plan` permission policy across local and remote web composers:
 * - `COMPOSER_PERMISSIONS` exposes `plan` and `remotePermissionSettings('plan')` maps to read-only sandbox
 * - Independent local `permissionPolicy` persistence without mutating `harnessMode`
 * - Local (`ComposerPermissionPopover`) and remote (`ComposerRemoteLaunchPermissionControl`, `AgentHubComposerPopover`)
 *   menus allow selecting Plan mode and switching back out
 * Author: Tanner
 */

const origWindow = (globalThis as { window?: unknown }).window;
const origDocument = (globalThis as { document?: unknown }).document;

function installMemoryStorage() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => { data.set(k, String(v)); },
    removeItem: (k: string) => { data.delete(k); },
    clear: () => { data.clear(); },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: storage, sessionStorage: storage },
  });
  return data;
}

function walkElements(node: unknown, visit: (el: ReactElement<Record<string, unknown>>) => void): void {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visit);
    return;
  }
  if (typeof node === 'object' && 'type' in (node as Record<string, unknown>) && 'props' in (node as Record<string, unknown>)) {
    const el = node as ReactElement<Record<string, unknown>>;
    visit(el);
    walkElements(el.props.children, visit);
  }
}

function withMockHooks<T>(fn: () => T): T {
  mockHookActive = true;
  try {
    return fn();
  } finally {
    mockHookActive = false;
  }
}

afterEach(() => {
  mockHookActive = false;
  vi.restoreAllMocks();
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
  if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
});

describe('@osmat/web — plan permission policy across local & remote composers', () => {
  it('exposes plan in COMPOSER_PERMISSIONS and maps remotePermissionSettings("plan") to read-only', () => {
    expect(isComposerPermission('plan')).toBe(true);
    const planItem = COMPOSER_PERMISSIONS.find((item) => item.id === 'plan');
    expect(planItem).toBeDefined();
    expect(planItem?.en).toBe('Plan Mode');
    expect(planItem?.zh).toBe('规划模式');

    expect(remotePermissionSettings('plan')).toEqual({
      permission_mode: 'plan',
      sandbox: 'read-only',
      approval_policy: 'untrusted',
    });
    expect(remotePermissionToComposer('plan')).toBe('plan');
    expect(localComposerPermission('pi-sovereign', 'plan').id).toBe('plan');
    expect(localComposerPermission('pi-sovereign', null).id).toBe('bypassPermissions');
    expect(localComposerPermission('omo-guarded', null).id).toBe('strict');
  });

  it('persists local permissionPolicy independently from harnessMode', () => {
    installMemoryStorage();
    rememberLocalMode('osmat', '/ws/demo', 'pi-sovereign', 'strong-pi');
    rememberLocalPermissionPolicy('osmat', '/ws/demo', 'plan');

    expect(readLocalPermissionPolicy('osmat', '/ws/demo')).toBe('plan');
    expect(readLocalMode('osmat', '/ws/demo', 'auto')).toEqual({
      harnessMode: 'pi-sovereign',
      strengthProfile: 'strong-pi',
    });

    rememberLocalPermissionPolicy('osmat', '/ws/demo', null);
    expect(readLocalPermissionPolicy('osmat', '/ws/demo')).toBeNull();
    expect(readLocalMode('osmat', '/ws/demo', 'auto')).toEqual({
      harnessMode: 'pi-sovereign',
      strengthProfile: 'strong-pi',
    });
  });

  it('renders Plan Mode button with SVG icon and no native emoji', () => {
    const html = renderToStaticMarkup(
      createElement(ComposerPermissionButton, {
        mode: 'plan',
        isEn: true,
        open: false,
        onClick: () => {},
      }),
    );
    expect(html).toContain('Plan');
    expect(html).toContain('<svg');
  });

  it('allows selecting and switching out of Plan mode in remote launch and active AgentHub permission menus', () => {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: {} } });
    const launchSelections: string[] = [];
    const activeSelections: string[] = [];

    const launchTree = withMockHooks(() =>
      ComposerRemoteLaunchPermissionControl({
        permissionMode: 'auto',
        openMenu: 'remote-permission',
        isEn: true,
        isMobile: false,
        composerCardRef: { current: null },
        onToggleMenu: () => {},
        onSelectPermission: (mode) => launchSelections.push(mode),
        onCloseMenu: () => {},
      }),
    );
    const launchButtons: ReactElement<Record<string, unknown>>[] = [];
    walkElements(launchTree, (el) => {
      if (el.type === 'button' && el.props.role === 'menuitemradio') launchButtons.push(el);
    });
    expect(launchButtons.length).toBe(COMPOSER_PERMISSIONS.length);
    (launchButtons[0]!.props.onClick as () => void)();
    (launchButtons[2]!.props.onClick as () => void)();
    expect(launchSelections).toEqual(['plan', 'auto']);

    const activePortal = withMockHooks(() =>
      AgentHubComposerPopover({
        openPopover: 'perm',
        popoverRef: { current: null },
        triggerRef: { current: null },
        popoverStyle: { position: 'fixed', left: 0, bottom: 0 },
        isEn: true,
        permissionMode: 'plan',
        onUploadImages: () => {},
        onUploadFiles: () => {},
        onSelectPermission: (mode) => activeSelections.push(mode),
        onClose: () => {},
      }),
    );
    const activeButtons: ReactElement<Record<string, unknown>>[] = [];
    walkElements(activePortal, (el) => {
      if (el.type === 'button' && el.props.role === 'menuitemradio') activeButtons.push(el);
    });
    expect(activeButtons.length).toBe(COMPOSER_PERMISSIONS.length);
    expect(activeButtons[0]!.props['aria-checked']).toBe(true);
    (activeButtons[1]!.props.onClick as () => void)();
    expect(activeSelections).toEqual(['strict']);
  });

  it('selects Plan without mutating harnessMode and switches out cleanly in local ComposerPermissionPopover', () => {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: {} } });
    let harnessMode: HarnessMode = 'pi-sovereign';
    let permissionPolicy: PermissionPolicy | null = null;
    const setHarnessMode = vi.fn((next: HarnessMode) => { harnessMode = next; });
    const setPermissionPolicy = vi.fn((next: PermissionPolicy | null) => { permissionPolicy = next; });
    const onClose = vi.fn();

    const makeStore = (): OsmatProductStore =>
      ({
        harnessMode,
        permissionPolicy,
        setHarnessMode,
        setPermissionPolicy,
        settings: { autoApprove: undefined },
        updateSettings: vi.fn(async () => true),
        gatewayBaseUrl: '',
      }) as unknown as OsmatProductStore;

    const firstTree = withMockHooks(() =>
      ComposerPermissionPopover({
        store: makeStore(),
        isMobile: false,
        anchorRef: { current: null },
        composerCardRef: { current: null },
        onClose,
      }),
    );
    const buttons: ReactElement<Record<string, unknown>>[] = [];
    walkElements(firstTree, (el) => {
      if (el.type === 'button' && typeof el.props['data-permission'] === 'string') buttons.push(el);
    });
    const planBtn = buttons.find((b) => b.props['data-permission'] === 'plan')!;
    const strictBtn = buttons.find((b) => b.props['data-permission'] === 'strict')!;
    expect(planBtn).toBeDefined();

    (planBtn.props.onClick as () => void)();
    expect(permissionPolicy).toBe('plan');
    expect(harnessMode).toBe('pi-sovereign');
    expect(setHarnessMode).not.toHaveBeenCalled();

    (strictBtn.props.onClick as () => void)();
    expect(permissionPolicy).toBeNull();
    expect(harnessMode).toBe('omo-guarded');
  });

  it('forwards permissionPolicy in compileProductPrompt POST body and enforces Plan Mode in standalone prompt compilation', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    try {
      setActiveConnectionInfo({ mode: 'server-hub', hubOrigin: 'http://127.0.0.1:4390' });
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({
          ok: true,
          prompt: {
            layers: [], combinedText: '', systemBlocks: [], totalTokens: 100, toolSchemaTokens: 20,
            stablePrefixHash: 'h1', cachePrefixPreserved: true, compiledAt: '2026-12-29T00:00:00Z',
            activeSkillIds: [], activeToolNames: ['read_file'],
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;

      const baseReq = {
        sessionId: 'sess-plan-api',
        modelId: 'anthropic/claude-opus-4-6',
        strengthProfile: 'strong-pi' as const,
        harnessMode: 'pi-sovereign' as const,
        executionPlane: 'cloud-hub' as const,
        startInstruction: '',
        memory: {
          memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200,
          userChars: 0, userLimit: 1375, updatedAt: '',
        },
        skills: [],
        hostCapabilities: { platform: 'browser' as const, workspaceRoot: '/ws' },
        models: [],
      };

      await compileProductPrompt({ ...baseReq, permissionPolicy: 'plan' });
      await compileProductPrompt({ ...baseReq, permissionPolicy: null });
      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[0]!.permissionPolicy).toBe('plan');
      expect('permissionPolicy' in capturedBodies[1]!).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      resetActiveConnectionInfo();
    }

    const memory = {
      memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200,
      userChars: 0, userLimit: 1375, updatedAt: '',
    };
    const standalonePlan = await compileStandalonePrompt({
      modelId: 'anthropic/claude-opus-4-6',
      strengthProfile: 'strong-pi',
      harnessMode: 'pi-sovereign',
      permissionPolicy: 'plan',
      executionPlane: 'cloud-hub',
      startInstruction: '',
      memory,
      skills: [],
      hostCapabilities: { platform: 'browser', workspaceRoot: '/ws' },
      models: [],
    });
    const standaloneDefault = await compileStandalonePrompt({
      modelId: 'anthropic/claude-opus-4-6',
      strengthProfile: 'strong-pi',
      harnessMode: 'pi-sovereign',
      executionPlane: 'cloud-hub',
      startInstruction: '',
      memory,
      skills: [],
      hostCapabilities: { platform: 'browser', workspaceRoot: '/ws' },
      models: [],
    });

    expect(standalonePlan.combinedText).toContain('<plan_mode_readonly>');
    expect(standalonePlan.activeToolNames).toContain('read_file');
    expect(standalonePlan.activeToolNames).toContain('todo_write');
    expect(standalonePlan.activeToolNames).not.toContain('write_file');
    expect(standalonePlan.activeToolNames).not.toContain('edit_file');
    expect(standalonePlan.activeToolNames).not.toContain('exec_shell');

    expect(standaloneDefault.combinedText).not.toContain('<plan_mode_readonly>');
    expect(standaloneDefault.activeToolNames).toContain('write_file');
    expect(standaloneDefault.activeToolNames).toContain('exec_shell');
  });

  it('renders PromptSkillsMemoryPage Tools tab in Plan Mode with read-only pill and no mutating tools', () => {
    const store = {
      connectionMode: 'standalone',
      gatewayBaseUrl: '',
      hostCapabilities: { platform: 'browser', workspaceRoot: '/ws', adbDevicesCount: 0 },
      selectedModelId: 'claude-opus-4.6',
      selectedWorkspacePath: '/ws',
      models: [],
      skills: [],
      commands: [],
      settings: { promptSnippets: [] },
      rulesSummary: { enabledCount: 0 },
      permissionPolicy: 'plan',
      compiledPrompt: {
        layers: [],
        combinedText: '<plan_mode_readonly>',
        systemBlocks: [],
        totalTokens: 100,
        toolSchemaTokens: 50,
        stablePrefixHash: 'plan-prefix',
        cachePrefixPreserved: true,
        compiledAt: '2026-12-28T00:00:00Z',
        activeSkillIds: [],
        activeToolNames: ['read_file', 'todo_write'],
      },
      activeSession: null,
      refreshCompiledPrompt: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const html = renderToStaticMarkup(
      createElement(PromptSkillsMemoryPage, { store, initialTab: 'tools' }),
    );
    expect(html).toContain('data-plan-mode-readonly="true"');
    expect(html).toContain('read_file');
    expect(html).not.toContain('>write_file<');
    expect(html).not.toContain('>edit_file<');
    expect(html).not.toContain('>exec_shell<');
  });
});
