/**
 * Behavioral Regression Suite for Collision-Safe Device Labels (`collision-safe-device-labels.test.ts`).
 * Covers `buildDeviceDisplayLabelMap`, `buildDeviceDisambiguatorMap`, `AgentHubRemoteCard`,
 * `PlatformDevicesPanel` (rows + Revoke dialog metadata), `SidebarAgentHubPanel`,
 * `ComposerRemoteTargetPicker` / `ComposerRemoteAgentPopover`, `ComposerWorkspaceMenu`,
 * `SettingsCrossDevicePanel` (PCs + phones), `ContextHostTelemetryCard`, and
 * `RemoteDesktopOverlayHost.resolveLiveDeviceDetailTarget`.
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  stateIdx: number;
  refs: Array<{ current: unknown }>;
  refIdx: number;
  effects: Array<() => void>;
  idSeq: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const platformDevicesMock = vi.hoisted(() => ({
  fetchPlatformDevices: vi.fn(async () => [] as Array<{
    device_id: string;
    display_name?: string;
    os?: string;
    runner_version?: string;
    online: boolean;
    revoked: boolean;
  }>),
}));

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
    useEffect(fn: () => void, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      h.effects.push(fn);
    },
    useLayoutEffect(fn: () => void, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useLayoutEffect(fn, deps);
      h.effects.push(fn);
    },
    useId() {
      const h = harnessBox.current;
      if (!h) return actual.useId();
      return `:r${h.idSeq++}:`;
    },
    useDeferredValue<T>(value: T) {
      return harnessBox.current ? value : actual.useDeferredValue(value);
    },
    useSyncExternalStore<T>(sub: () => () => void, getSnap: () => T, getServerSnap?: () => T) {
      return harnessBox.current ? getSnap() : actual.useSyncExternalStore(sub, getSnap, getServerSnap);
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

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    fetchPlatformDevices: () => platformDevicesMock.fetchPlatformDevices(),
  };
});

import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import {
  buildDeviceDisambiguatorMap,
  buildDeviceDisplayLabelMap,
  buildRunnerDeviceLabelMap,
  verifiedLocalDeviceId,
} from '../src/lib/agenthubRunnerLabels';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { DEFAULT_UI_PREFS } from '../src/state/uiPreferences';
import { buildRunnerDisplayLabelMap } from '../src/components/AgentHubRemoteCard';
import { CdsSelect, type CdsSelectOption } from '../src/components/CdsSelect';
import {
  ComposerRemoteAgentPopover,
  ComposerRemoteTargetPicker,
} from '../src/components/ComposerRemoteTargetPicker';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';
import { buildHostTelemetryTargets } from '../src/components/ContextHostTelemetryCard';
import { PlatformDevicesPanel } from '../src/components/PlatformDevicesAndAuditPanels';
import { SettingsInfoRow } from '../src/components/Primitives';
import { resolveLiveDeviceDetailTarget } from '../src/components/RemoteDesktopOverlayHost';
import { SettingsCrossDevicePanel } from '../src/components/SettingsCrossDevicePanel';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';

function createHarness(): HookHarness {
  return { states: [], stateIdx: 0, refs: [], refIdx: 0, effects: [], idSeq: 0 };
}

function renderWithHarness<T>(h: HookHarness, renderFn: () => T): T {
  h.stateIdx = 0;
  h.refIdx = 0;
  h.effects = [];
  h.idSeq = 0;
  harnessBox.current = h;
  try {
    return renderFn();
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
    const props = node.props as Record<string, unknown>;
    return collectText(props.children as ReactNode);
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
    workspaceLabels: { 'ws-main': '/work/project-alpha' },
    candidates: [],
    ...overrides,
  };
}

function makeStubStore(): OsmatProductStore {
  return {
    settings: { agentHubBaseUrl: 'https://hub.example.test' },
    connectionMode: 'platform-gateway',
    hostCapabilities: { platform: 'linux', gitBranch: 'main', gitDirtyCount: 0 },
    sessions: [],
    sessionsUnavailable: true,
    sessionFilter: 'all',
    sessionSearchQuery: '',
    setSessionSearchQuery: vi.fn(),
    selectSession: vi.fn(),
    setDrawerOpen: vi.fn(),
    archiveSession: vi.fn(),
    openContextSidebar: vi.fn(),
    workspaces: [],
    selectedWorkspacePath: '',
    selectWorkspacePath: vi.fn(),
    pushToast: vi.fn(),
    agents: [],
  } as unknown as OsmatProductStore;
}

const origFetch = globalThis.fetch;

afterEach(() => {
  harnessBox.current = null;
  globalThis.fetch = origFetch;
  platformDevicesMock.fetchPlatformDevices.mockReset();
});

describe('collision-safe device label helpers', () => {
  it('handles unique names, 6-character suffix disambiguation, and full-ID fallback on suffix collision', () => {
    const map = buildDeviceDisplayLabelMap([
      { id: 'runner-a-123456', name: 'DESKTOP-WORK' },
      { id: 'runner-b-123456', name: 'desktop-work' },
      { id: 'runner-c-999999', name: 'DESKTOP-WORK' },
      { id: 'runner-solo-777777', name: 'LAPTOP-HOME' },
    ]);

    expect(map.get('runner-a-123456')).toBe('DESKTOP-WORK (runner-a-123456)');
    expect(map.get('runner-b-123456')).toBe('desktop-work (runner-b-123456)');
    expect(map.get('runner-c-999999')).toBe('DESKTOP-WORK (999999)');
    expect(map.get('runner-solo-777777')).toBe('LAPTOP-HOME');
  });

  it('delegates AgentHubRemoteCard buildRunnerDisplayLabelMap to buildDeviceDisplayLabelMap', () => {
    const map = buildRunnerDisplayLabelMap([
      { id: 'runner-a-123456', deviceName: 'DESKTOP-WORK' },
      { id: 'runner-b-123456', deviceName: 'DESKTOP-WORK' },
      { id: 'runner-c-999999', deviceName: 'DESKTOP-WORK' },
      { id: 'runner-solo-777777', deviceName: 'LAPTOP-HOME' },
    ]);

    expect(map.get('runner-a-123456')).toBe('DESKTOP-WORK (runner-a-123456)');
    expect(map.get('runner-b-123456')).toBe('DESKTOP-WORK (runner-b-123456)');
    expect(map.get('runner-c-999999')).toBe('DESKTOP-WORK (999999)');
    expect(map.get('runner-solo-777777')).toBe('LAPTOP-HOME');
  });

  it('resolves collision-safe disambiguators while preserving Local / 本机 for local hosts', () => {
    const enMap = buildDeviceDisambiguatorMap(
      [
        { id: 'local-host', name: 'DESKTOP-WORK', isLocalHost: true },
        { id: 'runner-a-123456', name: 'DESKTOP-WORK' },
        { id: 'runner-b-123456', name: 'DESKTOP-WORK' },
        { id: 'runner-c-999999', name: 'DESKTOP-WORK' },
        { id: 'runner-solo-777777', name: 'LAPTOP-HOME' },
      ],
      true,
    );
    expect(enMap.get('local-host')).toBe('Local');
    expect(enMap.get('runner-a-123456')).toBe('runner-a-123456');
    expect(enMap.get('runner-b-123456')).toBe('runner-b-123456');
    expect(enMap.get('runner-c-999999')).toBe('999999');
    expect(enMap.get('runner-solo-777777')).toBeUndefined();

    const zhMap = buildDeviceDisambiguatorMap(
      [
        { id: 'local-host', name: 'DESKTOP-WORK', isLocalHost: true },
        { id: 'runner-a-123456', name: 'DESKTOP-WORK' },
      ],
      false,
    );
    expect(zhMap.get('local-host')).toBe('本机');
    expect(zhMap.get('runner-a-123456')).toBe('123456');
  });
});

describe('Verified local device labels', () => {
  it('discards a verified identity on the render that switches endpoint scope', () => {
    const proof = { endpointKey: 'old-scope', id: 'local-id' };
    expect(verifiedLocalDeviceId(proof, 'old-scope')).toBe('local-id');
    expect(verifiedLocalDeviceId(proof, 'new-scope')).toBeNull();
  });

  it('marks only the exact verified ID and falls back safely without a name', () => {
    const runners = [{ id: 'a', deviceName: 'PC', localDirect: true }, { id: 'b', deviceName: 'PC' }, { id: 'c', deviceName: 'PC（本机）' }];
    const zh = buildRunnerDeviceLabelMap(runners, false, 'a');
    expect(zh.get('a')).not.toBe(zh.get('c'));
    expect(zh.get('a')).toContain('（本机）');
    expect(zh.get('b')).toBe('PC');
    expect(buildRunnerDeviceLabelMap(runners, true, 'a').get('a')).toBe('PC (This device)');
    expect(buildRunnerDeviceLabelMap(runners, true, null).get('a')).not.toContain('This device');
    expect(buildRunnerDeviceLabelMap([{ id: 'a' }], false, 'a').get('a')).toBe('本机');
    expect(buildRunnerDeviceLabelMap([{ id: 'a' }], true, 'a').get('a')).toBe('This device');
  });
});

describe('PlatformDevicesPanel disambiguation & Revoke dialog metadata', () => {
  it('renders disambiguated row labels and shows disambiguated label, compact device ID, and OS in Revoke dialog', async () => {
    platformDevicesMock.fetchPlatformDevices.mockResolvedValue([
      {
        device_id: 'runner-a-123456',
        display_name: 'DESKTOP-WORK',
        os: 'Windows 11',
        runner_version: '2.10.9',
        online: true,
        revoked: false,
      },
      {
        device_id: 'runner-b-123456',
        display_name: 'DESKTOP-WORK',
        os: 'Ubuntu 24.04',
        runner_version: '2.10.8',
        online: false,
        revoked: false,
      },
    ]);

    const h = createHarness();
    const store = makeStubStore();
    renderWithHarness(h, () => PlatformDevicesPanel({ store }));
    for (const effect of h.effects) effect();
    await new Promise((r) => setTimeout(r, 0));

    const loadedTree = renderWithHarness(h, () => PlatformDevicesPanel({ store }));
    const rowTitles: string[] = [];
    const revokeButtons: Array<ReactElement<Record<string, unknown>>> = [];
    walkElements(loadedTree, (el) => {
      if (el.type === 'span' && el.props.className === 'platform-list-title') {
        rowTitles.push(collectText(el));
      }
      if (el.type === 'button' && collectText(el).trim() === 'Revoke') {
        revokeButtons.push(el);
      }
    });

    expect(rowTitles).toContain('DESKTOP-WORK (runner-a-123456)');
    expect(rowTitles).toContain('DESKTOP-WORK (runner-b-123456)');
    expect(revokeButtons).toHaveLength(2);

    // Trigger Revoke for the second workstation
    (revokeButtons[1]!.props.onClick as () => void)();
    const dialogTree = renderWithHarness(h, () => PlatformDevicesPanel({ store }));

    let dialogEl: ReactElement<Record<string, unknown>> | null = null;
    walkElements(dialogTree, (el) => {
      if (el.type === 'dialog' && el.props.className === 'platform-confirm-dialog') {
        dialogEl = el;
      }
    });
    expect(dialogEl).not.toBeNull();
    const dialogText = collectText(dialogEl!);
    expect(dialogText).toContain('Revoke "DESKTOP-WORK (runner-b-123456)"?');
    expect(dialogText).toContain('runner-b-123456');
    expect(dialogText).toContain('Ubuntu 24.04');
    expect(dialogText).toContain('v2.10.8');

    let idEl: ReactElement<Record<string, unknown>> | null = null;
    walkElements(dialogEl!, (el) => {
      if (el.type === 'span' && typeof el.props.className === 'string' && el.props.className.includes('platform-confirm-id')) {
        idEl = el;
      }
    });
    expect(idEl).not.toBeNull();
    expect(collectText(idEl!)).toBe('runner-b-123456');
  });
});

describe('Routing & Settings surfaces disambiguation', () => {
  it('keeps cold-cache native sessions separate, then combines only the verified exact ID', () => {
    const cachedLocal = makeRunner({ id: 'local-id', deviceName: 'Fixture PC', online: true, localDirect: true });
    const sameNameRemote = makeRunner({ id: 'remote-id', deviceName: 'Fixture PC', online: false });
    const duplicate = makeRunner({ id: 'local-id', deviceName: 'Old listing', online: false });
    const runners = [cachedLocal, sameNameRemote, duplicate];
    const agentHub = {
      configured: true, loading: false, error: '', fromCache: true, verifiedLocalRunnerId: null,
      runners, onlineRunners: [cachedLocal], sessions: [], hydratingRunnerIds: new Set<string>(),
      pendingCountForSession: () => 0, selectRemoteSession: vi.fn(), resumeCandidate: vi.fn(),
      allPendingApprovals: [], allPendingQuestions: [],
    } as unknown as AgentHubGlobalStore;
    const store = { ...makeStubStore(), sessions: [{ sessionId: 'native-fixture', title: 'Native fixture',
      updatedAt: '2026-01-01T00:00:00Z', agentId: 'osmat', entries: [] }] } as unknown as OsmatProductStore;
    const h = createHarness();
    const SidebarFn = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const render = () => renderWithHarness(h, () => SidebarFn({ store, agentHub }));
    const select = (tree: ReactNode) => {
      let result: Record<string, unknown> | undefined;
      walkElements(tree, el => {
        if (el.type === CdsSelect && el.props.label === 'Filter by device') result = el.props;
      });
      expect(result).toBeDefined();
      return result!;
    };
    const cold = select(render());
    const coldOptions = cold.options as CdsSelectOption[];
    expect(coldOptions.find(o => o.value === 'local:')?.label).toBe('This device');
    expect(coldOptions.filter(o => o.value === 'local-id')).toHaveLength(1);
    expect(coldOptions.find(o => o.value === 'local-id')?.label).not.toContain('This device');
    (cold.onChange as (value: string) => void)('local:');
    expect(select(render()).value).toBe('local:');

    agentHub.fromCache = false;
    agentHub.verifiedLocalRunnerId = 'local-id';
    const freshTree = render();
    const fresh = select(freshTree);
    const freshOptions = fresh.options as CdsSelectOption[];
    expect(freshOptions.some(o => o.value === 'local:')).toBe(false);
    expect(freshOptions.filter(o => o.value === 'local-id')).toHaveLength(1);
    expect(freshOptions.find(o => o.value === 'local-id')?.label).toBe('Fixture PC (This device)');
    expect(freshOptions.find(o => o.value === 'remote-id')?.label).toBe('Fixture PC');
    expect(freshOptions.find(o => o.value === 'remote-id')?.badge).toBe('Offline');
    expect(fresh.value).toBe('local-id');
    let nativeVisible = false;
    walkElements(freshTree, el => {
      if ((el.props.item as { key?: string } | undefined)?.key === 'local:native-fixture') nativeVisible = true;
      if (Array.isArray(el.props.items) && (el.props.items as Array<{ key?: string }>).some(it => it?.key === 'local:native-fixture')) {
        nativeVisible = true;
      }
    });
    expect(nativeVisible).toBe(true);
  });

  it('uses a verified local heading in the agent picker even without native agent options', () => {
    const runners = [
      makeRunner({ id: 'local-id', deviceName: 'Fixture PC', localDirect: true,
        availableAgents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }] }),
      makeRunner({ id: 'remote-id', deviceName: 'Fixture PC', online: false }),
    ];
    const tree = renderWithHarness(createHarness(), () => ComposerRemoteAgentPopover({
      runners, verifiedLocalRunnerId: 'local-id', localAgents: [], hideLocalAgents: true, currentAgentId: 'codex',
      desktop: true, isEn: false, isMobile: false, anchorRef: { current: null },
      onSelectRemote: vi.fn(), onSelectLocal: vi.fn(),
    }));
    const labels: string[] = [];
    walkElements(tree, el => {
      if (el.type === 'div' && el.props.className === 'composer-tier-section-label') labels.push(collectText(el));
    });
    expect(labels).toContain('Fixture PC（本机）');
    expect(labels).toContain('Fixture PC');
  });


  it('keeps the exact verified Agent group adjacent to native options despite stale localDirect flags', () => {
    const runners = [
      makeRunner({ id: 'old-id', deviceName: 'Old device', localDirect: true, online: true,
        availableAgents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }] }),
      makeRunner({ id: 'verified-id', deviceName: 'Current PC', localDirect: true, online: true,
        availableAgents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }] }),
    ];
    const tree = renderWithHarness(createHarness(), () => ComposerRemoteAgentPopover({
      runners, verifiedLocalRunnerId: 'verified-id',
      localAgents: [{ id: 'osmat', label: 'Osmat', available: true }] as OsmatProductStore['agents'],
      currentAgentId: 'codex', desktop: true, isEn: true, isMobile: false, anchorRef: { current: null },
      onSelectRemote: vi.fn(), onSelectLocal: vi.fn(),
    }));
    const groups: Array<{ label: unknown; text: string }> = [];
    walkElements(tree, el => {
      if (el.props.role === 'group') groups.push({ label: el.props['aria-label'], text: collectText(el) });
    });
    expect(groups).toHaveLength(3);
    expect(groups[0]?.text).toContain('Current PC (This device)');
    expect(groups[1]?.label).toBe('Current PC (This device)');
    expect(groups[1]?.text).not.toContain('Old device');
    expect(groups[2]?.text).toContain('Old device');
  });


  it('labels an empty verified device section even if native options and another populated runner exist', () => {
    const runners = [
      makeRunner({ id: 'verified-id', deviceName: 'Current PC', online: true, availableAgents: [] }),
      makeRunner({ id: 'other-id', deviceName: 'Other PC', online: true,
        availableAgents: [{ id: 'codex', label: 'Codex', available: true, launchable: true }] }),
    ];
    const tree = renderWithHarness(createHarness(), () => ComposerRemoteAgentPopover({
      runners, verifiedLocalRunnerId: 'verified-id',
      localAgents: [{ id: 'osmat', label: 'Osmat', available: true }] as OsmatProductStore['agents'],
      currentAgentId: 'codex', desktop: true, isEn: true, isMobile: false, anchorRef: { current: null },
      onSelectRemote: vi.fn(), onSelectLocal: vi.fn(),
    }));
    const sections: string[] = [];
    walkElements(tree, el => {
      if (el.props.className === 'composer-tier-section-label') sections.push(collectText(el));
    });
    expect(sections).toEqual(['Current PC (This device)', 'Other PC', 'Current PC (This device)']);
  });

  it('disambiguates SidebarAgentHubPanel device filter options', () => {
    const runners = [
      makeRunner({ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK', online: true }),
      makeRunner({ id: 'runner-b-123456', deviceName: 'DESKTOP-WORK', online: false }),
      makeRunner({ id: 'runner-c-999999', deviceName: 'DESKTOP-WORK', online: true }),
    ];
    const agentHub = {
      configured: true,
      loading: false,
      error: '',
      runners,
      onlineRunners: runners.filter((r) => r.online),
      sessions: [],
      hydratingRunnerIds: new Set<string>(),
      pendingCountForSession: () => 0,
      selectRemoteSession: vi.fn(),
      resumeCandidate: vi.fn(),
    } as unknown as AgentHubGlobalStore;

    const h = createHarness();
    const SidebarFn = (SidebarAgentHubPanel as unknown as { type: (p: Record<string, unknown>) => ReactNode }).type;
    const tree = renderWithHarness(h, () => SidebarFn({ store: makeStubStore(), agentHub }));

    let deviceOptions: CdsSelectOption[] = [];
    walkElements(tree, (el) => {
      if (el.type === CdsSelect && el.props.label === 'Filter by device') {
        deviceOptions = el.props.options as CdsSelectOption[];
      }
    });

    const byValue = new Map(deviceOptions.map((opt) => [opt.value, opt.label]));
    expect(byValue.get('runner-a-123456')).toBe('DESKTOP-WORK (runner-a-123456)');
    expect(byValue.get('runner-b-123456')).toBe('DESKTOP-WORK (runner-b-123456)');
    expect(byValue.get('runner-c-999999')).toBe('DESKTOP-WORK (999999)');
  });

  it('disambiguates ComposerRemoteTargetPicker chips, offline notice, and ComposerRemoteAgentPopover headers', () => {
    const runners = [
      makeRunner({ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK', online: false }),
      makeRunner({ id: 'runner-b-123456', deviceName: 'DESKTOP-WORK', online: false, agents: [] }),
    ];
    const agentHub = {
      configured: true,
      runners,
      onlineRunners: [],
    } as unknown as AgentHubGlobalStore;

    const h1 = createHarness();
    const pickerTree = renderWithHarness(h1, () =>
      ComposerRemoteTargetPicker({
        store: makeStubStore(),
        agentHub,
        currentTarget: null,
        isEn: true,
        onSelectTarget: vi.fn(),
        onBrowseRemoteFolder: vi.fn(),
        onOpenGatewaySettings: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    const chipLabels: string[] = [];
    let offlineNotice = '';
    walkElements(pickerTree, (el) => {
      if (el.type === 'button' && el.props.role === 'radio' && String(el.props.className ?? '').includes('composer-remote-chip')) {
        chipLabels.push(collectText(el));
      }
      if (el.type === 'div' && el.props.className === 'composer-remote-offline-note') {
        offlineNotice = collectText(el);
      }
    });

    expect(chipLabels.some((label) => label.includes('DESKTOP-WORK (runner-a-123456)'))).toBe(true);
    expect(chipLabels.some((label) => label.includes('DESKTOP-WORK (runner-b-123456)'))).toBe(true);
    expect(offlineNotice).toContain('DESKTOP-WORK (runner-a-123456)');

    const h2 = createHarness();
    const popoverTree = renderWithHarness(h2, () =>
      ComposerRemoteAgentPopover({
        runners,
        localAgents: [],
        hideLocalAgents: true,
        currentAgentId: 'codex',
        desktop: true,
        isEn: true,
        isMobile: false,
        anchorRef: { current: null },
        onSelectRemote: vi.fn(),
        onSelectLocal: vi.fn(),
      }),
    );

    const sectionLabels: string[] = [];
    walkElements(popoverTree, (el) => {
      if (el.type === 'div' && el.props.className === 'composer-tier-section-label') {
        sectionLabels.push(collectText(el));
      }
    });
    expect(sectionLabels).toContain('DESKTOP-WORK (runner-a-123456)');
    expect(sectionLabels).toContain('DESKTOP-WORK (runner-b-123456)');
  });

  it('disambiguates ComposerWorkspaceMenu workstation chooser list', () => {
    const runners = [
      makeRunner({ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK', online: true }),
      makeRunner({ id: 'runner-b-123456', deviceName: 'DESKTOP-WORK', online: true }),
    ];
    const agentHub = {
      configured: true,
      runners,
      onlineRunners: runners,
    } as unknown as AgentHubGlobalStore;

    const h = createHarness();
    const props = {
      store: makeStubStore(),
      agentHub,
      currentWsPath: '',
      currentWsLabel: '',
      initialMode: 'menu' as const,
      onDelegateToRunner: vi.fn(),
      onClose: vi.fn(),
    };

    const menuTree = renderWithHarness(h, () => ComposerWorkspaceMenu(props));
    let handoffBtn: ReactElement<Record<string, unknown>> | null = null;
    walkElements(menuTree, (el) => {
      if (el.type === 'button' && collectText(el).includes('Hand off to PC Workstation')) {
        handoffBtn = el;
      }
    });
    expect(handoffBtn).not.toBeNull();
    (handoffBtn!.props.onClick as () => void)();

    const runnersTree = renderWithHarness(h, () => ComposerWorkspaceMenu(props));
    const titles: string[] = [];
    walkElements(runnersTree, (el) => {
      if (el.type === 'strong') titles.push(collectText(el));
    });
    expect(titles).toContain('DESKTOP-WORK (runner-a-123456)');
    expect(titles).toContain('DESKTOP-WORK (runner-b-123456)');
  });

  it('disambiguates SettingsCrossDevicePanel online PCs and online phones', async () => {
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/v1/cross-device/peers')) {
        return Response.json({
          phones: [
            { id: 'phone-a-123456', name: 'PIXEL-WORK', online: true },
            { id: 'phone-b-123456', name: 'PIXEL-WORK', online: true },
          ],
        });
      }
      return Response.json({ ok: true, config: {} });
    }) as typeof fetch;

    const runners = [
      makeRunner({ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK', online: true }),
      makeRunner({ id: 'runner-b-123456', deviceName: 'DESKTOP-WORK', online: true }),
    ];
    const agentHub = { runners, onlineRunners: runners } as unknown as AgentHubGlobalStore;
    const h = createHarness();
    const props = {
      store: makeStubStore(),
      agentHub,
      prefs: DEFAULT_UI_PREFS,
      updateUiPrefs: vi.fn(),
      onBack: vi.fn(),
    };

    renderWithHarness(h, () => SettingsCrossDevicePanel(props));
    for (const effect of h.effects) effect();
    await new Promise((r) => setTimeout(r, 0));

    const tree = renderWithHarness(h, () => SettingsCrossDevicePanel(props));
    const infoRows = new Map<string, string>();
    walkElements(tree, (el) => {
      if (el.type === SettingsInfoRow) {
        infoRows.set(String(el.props.title), String(el.props.value));
      }
    });

    expect(infoRows.get('Online Same-Account PCs')).toBe(
      'DESKTOP-WORK (runner-a-123456) · DESKTOP-WORK (runner-b-123456)',
    );
    expect(infoRows.get('Online Same-Account Phones')).toBe(
      'PIXEL-WORK (phone-a-123456) · PIXEL-WORK (phone-b-123456)',
    );
  });
});

describe('ContextHostTelemetryCard & RemoteDesktopOverlayHost disambiguators', () => {
  it('resolves 6-character suffix collisions in buildHostTelemetryTargets while preserving Local / 本机', () => {
    const targetsEn = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: true,
      localHostname: 'DESKTOP-WORK',
      runners: [
        { id: 'runner-a-123456', deviceName: 'DESKTOP-WORK', online: true },
        { id: 'runner-b-123456', deviceName: 'DESKTOP-WORK', online: true },
        { id: 'runner-c-999999', deviceName: 'DESKTOP-WORK', online: false },
      ],
      sessions: [],
    });

    expect(targetsEn[0]).toMatchObject({ deviceKey: 'local-host', isLocalHost: true, disambiguator: 'Local' });
    expect(targetsEn[1]).toMatchObject({ deviceKey: 'runner-a-123456', disambiguator: 'runner-a-123456' });
    expect(targetsEn[2]).toMatchObject({ deviceKey: 'runner-b-123456', disambiguator: 'runner-b-123456' });
    expect(targetsEn[3]).toMatchObject({ deviceKey: 'runner-c-999999', disambiguator: '999999' });

    const targetsZh = buildHostTelemetryTargets({
      canQueryLocalHost: true,
      isEn: false,
      localHostname: 'DESKTOP-WORK',
      runners: [{ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK', online: true }],
      sessions: [],
    });
    expect(targetsZh[0]).toMatchObject({ deviceKey: 'local-host', disambiguator: '本机' });
    expect(targetsZh[1]).toMatchObject({ deviceKey: 'runner-a-123456', disambiguator: '123456' });
  });

  it('recomputes disambiguator dynamically in resolveLiveDeviceDetailTarget when duplicates arrive, collide, or clear', () => {
    const initialTarget = {
      deviceKey: 'runner-a-123456',
      deviceName: 'DESKTOP-WORK',
      runnerId: 'runner-a-123456',
      online: true,
      runningTaskCount: 0,
    };

    // 1. Single runner: no disambiguator
    const solo = resolveLiveDeviceDetailTarget(
      initialTarget,
      {
        runners: [makeRunner({ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK' })],
        sessions: [],
      },
      true,
    );
    expect(solo).toBe(initialTarget);
    expect(solo?.disambiguator).toBeUndefined();

    // 2. Second same-name runner with distinct 6-char suffix arrives
    const withDistinctDup = resolveLiveDeviceDetailTarget(
      initialTarget,
      {
        runners: [
          makeRunner({ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK' }),
          makeRunner({ id: 'runner-c-999999', deviceName: 'DESKTOP-WORK' }),
        ],
        sessions: [],
      },
      true,
    );
    expect(withDistinctDup?.disambiguator).toBe('123456');

    // 3. Colliding 6-char suffix runner arrives -> escalates to full ID
    const withCollidingDup = resolveLiveDeviceDetailTarget(
      withDistinctDup!,
      {
        runners: [
          makeRunner({ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK' }),
          makeRunner({ id: 'runner-b-123456', deviceName: 'DESKTOP-WORK' }),
        ],
        sessions: [],
      },
      true,
    );
    expect(withCollidingDup?.disambiguator).toBe('runner-a-123456');

    // 4. Duplicate disappears -> clears stale disambiguator
    const cleared = resolveLiveDeviceDetailTarget(
      withCollidingDup!,
      {
        runners: [makeRunner({ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK' })],
        sessions: [],
      },
      true,
    );
    expect(cleared?.disambiguator).toBeUndefined();

    // 5. Unbound local host gets Local disambiguator when a same-name remote runner arrives
    const unboundLocal = {
      deviceKey: 'local-host',
      deviceName: 'DESKTOP-WORK',
      isLocalHost: true,
      online: true,
      runningTaskCount: 0,
    };
    const localWithRemoteDup = resolveLiveDeviceDetailTarget(
      unboundLocal,
      {
        runners: [makeRunner({ id: 'runner-a-123456', deviceName: 'DESKTOP-WORK' })],
        sessions: [],
      },
      true,
    );
    expect(localWithRemoteDup?.disambiguator).toBe('Local');
  });
});
