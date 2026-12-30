/**
 * Regression tests for online runner deduplication in ComposerRemoteTargetPicker and ComposerWorkspaceMenu.
 * Verifies badge counts, single-runner auto-delegation, verified localDirect precedence, and unique React keys.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  stateIdx: number;
  refs: Array<{ current: unknown }>;
  refIdx: number;
  idSeq: number;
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
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) {
      return harnessBox.current ? fn : actual.useCallback(fn, deps);
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useEffect() {},
    useLayoutEffect() {},
    useId() {
      const h = harnessBox.current;
      if (!h) return actual.useId();
      return `:r${h.idSeq++}:`;
    },
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n: () => ({
      locale: 'en' as const,
      setLocale: vi.fn(),
      t: actual.MESSAGES.en,
    }),
  };
});

import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { ComposerRemoteTargetPicker } from '../src/components/ComposerRemoteTargetPicker';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';

function createHarness(): HookHarness {
  return { states: [], stateIdx: 0, refs: [], refIdx: 0, idSeq: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  h.stateIdx = 0;
  h.refIdx = 0;
  h.idSeq = 0;
  harnessBox.current = h;
  try {
    return fn();
  } finally {
    harnessBox.current = null;
  }
}

function walkElements(node: ReactNode, visit: (el: ReactElement<Record<string, unknown>>) => void): void {
  if (!node) return;
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visit);
    return;
  }
  if (!isValidElement(node)) return;
  const el = node as ReactElement<Record<string, unknown>>;
  visit(el);
  if (el.props && 'children' in el.props) {
    walkElements(el.props.children as ReactNode, visit);
  }
}

function collectText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (isValidElement(node)) {
    return collectText((node.props as Record<string, unknown>).children as ReactNode);
  }
  return '';
}

function makeRunner(overrides: Partial<RemoteRunnerInfo> & { id: string; deviceName: string }): RemoteRunnerInfo {
  return {
    online: true,
    os: 'windows',
    runnerVersion: '2.10.9',
    remoteFsSupported: true,
    agents: [{ type: 'codex', available: true, canLaunch: true }],
    workspaces: ['ws-main'],
    workspaceLabels: { 'ws-main': '/work/project' },
    candidates: [],
    ...overrides,
  };
}

function makeStore(connectionMode: OsmatProductStore['connectionMode'] = 'server-hub'): OsmatProductStore {
  return {
    connectionMode,
    hostCapabilities: { platform: connectionMode === 'android-standalone' ? 'android' : 'linux', gitBranch: 'main', gitDirtyCount: 0 },
    workspaces: [],
    selectedWorkspacePath: '',
    selectWorkspacePath: vi.fn(),
    openContextSidebar: vi.fn(),
    setSettingsOpen: vi.fn(),
    agents: [],
  } as unknown as OsmatProductStore;
}

afterEach(() => {
  harnessBox.current = null;
});

describe('online runner deduplication in composer pickers', () => {
  it('ComposerRemoteTargetPicker shows deduplicated 1/1 online and 1/2 online counts', () => {
    const cloudStudio = makeRunner({ id: 'runner-studio', deviceName: 'Mac Studio', localDirect: false });
    const localStudio = makeRunner({ id: 'runner-studio', deviceName: 'Mac Studio', localDirect: true });
    const offlineLaptop = makeRunner({ id: 'runner-laptop', deviceName: 'Laptop', online: false });

    const singleTree = renderWithHarness(createHarness(), () =>
      ComposerRemoteTargetPicker({
        store: makeStore('platform-gateway'),
        agentHub: {
          configured: true,
          verifiedLocalRunnerId: 'runner-studio',
          runners: [cloudStudio, localStudio],
          onlineRunners: [cloudStudio, localStudio],
        } as unknown as AgentHubGlobalStore,
        currentTarget: null,
        isEn: true,
        onSelectTarget: vi.fn(),
        onBrowseRemoteFolder: vi.fn(),
        onOpenGatewaySettings: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    const singleText = collectText(singleTree);
    expect(singleText).toContain('1/1 online');
    expect(singleText).not.toContain('2/1 online');

    const chipKeys: Array<string | null> = [];
    walkElements(singleTree, (el) => {
      if (el.type === 'button' && el.props.role === 'radio' && String(el.props.className ?? '').includes('composer-remote-chip')) {
        chipKeys.push(el.key);
      }
    });
    expect(chipKeys).toEqual(['runner-studio']);

    const mixedTree = renderWithHarness(createHarness(), () =>
      ComposerRemoteTargetPicker({
        store: makeStore('platform-gateway'),
        agentHub: {
          configured: true,
          verifiedLocalRunnerId: 'runner-studio',
          runners: [cloudStudio, localStudio, offlineLaptop],
          onlineRunners: [cloudStudio, localStudio],
        } as unknown as AgentHubGlobalStore,
        currentTarget: null,
        isEn: true,
        onSelectTarget: vi.fn(),
        onBrowseRemoteFolder: vi.fn(),
        onOpenGatewaySettings: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    expect(collectText(mixedTree)).toContain('1/2 online');
  });

  it('ComposerWorkspaceMenu deduplicates single online runner badge and directly delegates preferred localDirect entry', () => {
    const cloudStudio = makeRunner({ id: 'runner-studio', deviceName: 'Mac Studio', localDirect: false });
    const localStudio = makeRunner({ id: 'runner-studio', deviceName: 'Mac Studio', localDirect: true });
    const onDelegateToRunner = vi.fn();

    const menuHarness = createHarness();
    const menuTree = renderWithHarness(menuHarness, () =>
      ComposerWorkspaceMenu({
        store: makeStore('server-hub'),
        agentHub: {
          configured: true,
          verifiedLocalRunnerId: 'runner-studio',
          runners: [cloudStudio, localStudio],
          onlineRunners: [cloudStudio, localStudio],
        } as unknown as AgentHubGlobalStore,
        currentWsPath: '',
        currentWsLabel: '',
        initialMode: 'menu',
        onDelegateToRunner,
        onClose: vi.fn(),
      }),
    );

    let handoffBtn: ReactElement<Record<string, unknown>> | null = null;
    walkElements(menuTree, (el) => {
      if (el.type === 'button' && collectText(el).includes('Hand off to PC Workstation')) {
        handoffBtn = el;
      }
    });
    expect(handoffBtn).not.toBeNull();
    expect(collectText(handoffBtn!)).toContain('1');
    expect(collectText(handoffBtn!)).not.toContain('2');

    (handoffBtn!.props.onClick as () => void)();
    expect(onDelegateToRunner).toHaveBeenCalledTimes(1);
    expect(onDelegateToRunner).toHaveBeenCalledWith(localStudio);

    // Workstations scope tab badge also displays 1
    const wsTree = renderWithHarness(createHarness(), () =>
      ComposerWorkspaceMenu({
        store: makeStore('server-hub'),
        agentHub: {
          configured: true,
          verifiedLocalRunnerId: 'runner-studio',
          runners: [cloudStudio, localStudio],
          onlineRunners: [cloudStudio, localStudio],
        } as unknown as AgentHubGlobalStore,
        currentWsPath: '',
        currentWsLabel: '',
        initialMode: 'workspaces',
        allowRemoteCreate: true,
        onSelectRemoteLaunchTarget: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    let wsTab: ReactElement<Record<string, unknown>> | null = null;
    walkElements(wsTree, (el) => {
      if (el.type === 'button' && el.props.role === 'tab' && collectText(el).includes('Workstations')) {
        wsTab = el;
      }
    });
    expect(wsTab).not.toBeNull();
    expect(collectText(wsTab!)).toContain('1');
    expect(collectText(wsTab!)).not.toContain('2');
  });

  it('ComposerWorkspaceMenu renders unique runner keys in multi-runner list and deduplicates android-standalone handoff', () => {
    const cloudStudio = makeRunner({ id: 'runner-studio', deviceName: 'Mac Studio', localDirect: false });
    const localStudio = makeRunner({ id: 'runner-studio', deviceName: 'Mac Studio', localDirect: true });
    const remoteBox = makeRunner({ id: 'runner-box', deviceName: 'Win Box', localDirect: false });
    const onDelegateToRunner = vi.fn();

    const h = createHarness();
    const renderMenu = () =>
      renderWithHarness(h, () =>
        ComposerWorkspaceMenu({
          store: makeStore('server-hub'),
          agentHub: {
            configured: true,
            verifiedLocalRunnerId: 'runner-studio',
            runners: [cloudStudio, localStudio, remoteBox],
            onlineRunners: [cloudStudio, localStudio, remoteBox],
          } as unknown as AgentHubGlobalStore,
          currentWsPath: '',
          currentWsLabel: '',
          initialMode: 'menu',
          onDelegateToRunner,
          onClose: vi.fn(),
        }),
      );

    let tree = renderMenu();
    let handoffBtn: ReactElement<Record<string, unknown>> | null = null;
    walkElements(tree, (el) => {
      if (el.type === 'button' && collectText(el).includes('Hand off to PC Workstation')) {
        handoffBtn = el;
      }
    });
    expect(collectText(handoffBtn!)).toContain('2');

    // Clicking with 2 unique runners opens the runners picker with unique keys
    (handoffBtn!.props.onClick as () => void)();
    tree = renderMenu();
    const rowKeys: Array<string | null> = [];
    const rowButtons: Array<ReactElement<Record<string, unknown>>> = [];
    walkElements(tree, (el) => {
      if (el.type === 'button' && String(el.props.className ?? '').includes('composer-ws-item')) {
        rowKeys.push(el.key);
        rowButtons.push(el);
      }
    });
    expect(rowKeys).toEqual(['runner-studio', 'runner-box']);
    expect(new Set(rowKeys).size).toBe(2);

    // Selecting first row delegates preferred localDirect entry
    (rowButtons[0]!.props.onClick as () => void)();
    expect(onDelegateToRunner).toHaveBeenCalledWith(localStudio);

    // Android standalone with 1 deduplicated runner displays "1 workstation(s) online" and delegates directly
    const onAndroidDelegate = vi.fn();
    const androidTree = renderWithHarness(createHarness(), () =>
      ComposerWorkspaceMenu({
        store: makeStore('android-standalone'),
        agentHub: {
          configured: true,
          verifiedLocalRunnerId: 'runner-studio',
          runners: [cloudStudio, localStudio],
          onlineRunners: [cloudStudio, localStudio],
        } as unknown as AgentHubGlobalStore,
        currentWsPath: '',
        currentWsLabel: '',
        initialMode: 'workspaces',
        allowRemoteCreate: false,
        onDelegateToRunner: onAndroidDelegate,
        onClose: vi.fn(),
      }),
    );

    let androidHandoffBtn: ReactElement<Record<string, unknown>> | null = null;
    walkElements(androidTree, (el) => {
      if (el.type === 'button' && collectText(el).includes('Hand off to PC Workstation')) {
        androidHandoffBtn = el;
      }
    });
    expect(androidHandoffBtn).not.toBeNull();
    expect(collectText(androidHandoffBtn!)).toContain('1 workstation(s) online');
    (androidHandoffBtn!.props.onClick as () => void)();
    expect(onAndroidDelegate).toHaveBeenCalledTimes(1);
    expect(onAndroidDelegate).toHaveBeenCalledWith(localStudio);
  });
});
