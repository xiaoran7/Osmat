/**
 * Shared React hook harness and mock store builders for Settings plugin navigation tests
 * (`apps/web/test/helpers/settings-plugin-nav-harness.ts`).
 * Author: Tanner
 */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { vi } from 'vitest';
import type { PublicDovetPluginConfig, PublicMagpiePluginConfig } from '@osmat/protocol';
import { DEFAULT_MAGPIE_PUBLIC_CONFIG } from '../../src/lib/magpiePluginClient';
import type { HostPluginEntry } from '../../src/plugins';
import type { DovetPluginStore } from '../../src/state/useDovetPluginStore';
import type { MagpiePluginStore } from '../../src/state/useMagpiePluginStore';
import type { OsmatProductStore } from '../../src/types/product';

export interface MockHookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ deps?: unknown[]; value: unknown }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[] }>;
  prevDeps: Array<unknown[] | undefined>;
  cleanups: Array<(() => void) | undefined>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effectIdx: number;
  idIdx: number;
}

function createHarness(): MockHookHarness {
  return {
    states: [],
    refs: [],
    memos: [],
    effects: [],
    prevDeps: [],
    cleanups: [],
    stateIdx: 0,
    refIdx: 0,
    memoIdx: 0,
    effectIdx: 0,
    idIdx: 0,
  };
}

function flushEffects(h: MockHookHarness): void {
  for (let i = 0; i < h.effects.length; i += 1) {
    const entry = h.effects[i];
    if (!entry) continue;
    const prev = h.prevDeps[i];
    const changed =
      !prev ||
      !entry.deps ||
      prev.length !== entry.deps.length ||
      entry.deps.some((v, idx) => !Object.is(v, prev[idx]));
    if (changed) {
      h.cleanups[i]?.();
      const cleanup = entry.fn();
      h.cleanups[i] = typeof cleanup === 'function' ? cleanup : undefined;
      h.prevDeps[i] = entry.deps ? [...entry.deps] : undefined;
    }
  }
}

function unmountHarness(h: MockHookHarness): void {
  for (const cleanup of h.cleanups) cleanup?.();
  h.cleanups = [];
}

export function collectText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (typeof node === 'object' && 'props' in node) {
    const props = (node as ReactElement<{ children?: ReactNode; title?: unknown }>).props;
    const titlePart = typeof props?.title === 'string' ? `${props.title} ` : '';
    return `${titlePart}${collectText(props?.children)}`;
  }
  return '';
}

export function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) return el;
  return findElement(el.props?.children as ReactNode, predicate);
}

export function makeProductStore(
  connectionMode: OsmatProductStore['connectionMode'] = 'server-hub',
): OsmatProductStore {
  return {
    settingsOpen: true,
    setSettingsOpen: vi.fn(),
    connectionMode,
    hostCapabilities: { platform: 'linux' },
    settings: {
      hasAgentHubAuth: false,
      agentHubBaseUrl: '',
    },
    sessions: [],
    checkpoints: [],
    models: [],
    serverVersion: '2.11.7',
    gatewayBaseUrl: '',
    osmatHome: { rootDir: '~/.Osmat' },
    pushToast: vi.fn(),
    refreshAndroidStatus: vi.fn(async () => {}),
    invokeShizukuAction: vi.fn(async () => ({ ok: false })),
  } as unknown as OsmatProductStore;
}

export function makeMagpieStore(
  overrides: Partial<PublicMagpiePluginConfig> = {},
  stateOverrides: Partial<Pick<MagpiePluginStore, 'configLoaded' | 'lifecycle'>> = {},
): MagpiePluginStore {
  return {
    config: {
      ...DEFAULT_MAGPIE_PUBLIC_CONFIG,
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl: 'https://magpie.example.test',
      effectiveBaseUrl: 'https://magpie.example.test',
      hasApiKey: true,
      apiKeyMasked: 'mp-***9',
      ...overrides,
    },
    configLoaded: stateOverrides.configLoaded ?? true,
    lifecycle: stateOverrides.lifecycle,
    statusline: null,
    dashboard: null,
    statuslineError: null,
    dashboardError: null,
    window: '24h',
    setWindow: () => {},
    sheetOpen: false,
    setSheetOpen: () => {},
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => {},
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({ ok: true, modelsCount: 1, baseUrl: 'https://magpie.example.test' })),
    refreshDashboard: async () => {},
    refreshQuotas: async () => {},
    toggleMcpServer: async () => {},
    listMcpTools: async () => ({ ok: true, server: '', tools: [] }),
    invokeMcpTool: async () => ({ ok: true, server: '', tool: '', contentText: '' }),
    fetchSessionRoute: async () => null,
  };
}

export function makeDovetStore(
  overrides: Partial<PublicDovetPluginConfig> = {},
  stateOverrides: Partial<Pick<DovetPluginStore, 'configLoaded'>> = {},
): DovetPluginStore {
  return {
    config: {
      enabled: true,
      serverUrl: 'https://dovet.example.test',
      effectiveServerUrl: 'https://dovet.example.test',
      hasAuthCode: true,
      authCodePreview: 'dv-***1',
      defaultRoom: 'osmat',
      senderId: 'osmat',
      senderName: 'Osma',
      autoDiscoverLocalConfig: true,
      enableAgentTools: true,
      configSource: 'file',
      ...overrides,
    },
    configLoaded: stateOverrides.configLoaded ?? true,
    channels: [],
    activeRoom: 'osmat',
    serviceRevision: 0,
    roomScopeKey: '',
    roomPages: new Map(),
    roomErrors: new Map(),
    unreadByRoom: new Map(),
    totalUnread: 0,
    osmatUnread: 0,
    streamState: 'idle',
    streamNonce: 0,
    loadingRoom: false,
    loadingOlderRooms: new Set(),
    sending: false,
    sendingText: false,
    uploadingFiles: false,
    savingConfig: false,
    selectRoom: () => {},
    reloadConfig: async () => {},
    saveConfig: vi.fn(async () => true),
    probeConnection: vi.fn(async () => ({
      ok: true,
      status: 200,
      latencyMs: 5,
      serverUrl: 'https://dovet.example.test',
      rooms: ['osmat'],
    })),
    refreshRoom: async () => {},
    refreshChannels: async () => {},
    reconnectStream: () => {},
    loadOlderMessages: async () => {},
    sendText: async () => true,
    deliverFile: async () => true,
    uploadFiles: async () => ({ ok: true, deliveredCount: 0, failedCount: 0, totalCount: 0, succeeded: [], failed: [] }),
    pullMessageToWorkspace: async () => null,
    createChannel: async () => true,
    deleteChannel: async () => true,
    revokeMessage: async () => true,
    markRoomRead: () => {},
  };
}

export function makeCustomPlugin(opts?: {
  id?: string;
  installed?: boolean;
  enabled?: boolean;
  withUsage?: boolean;
  nestedRequiresEnabled?: boolean;
  keywords?: string[];
}): HostPluginEntry {
  const id = opts?.id ?? 'acme-radar';
  const enabled = opts?.enabled ?? true;
  const installed = opts?.installed ?? true;
  const withUsage = opts?.withUsage ?? true;
  return {
    id,
    configLoaded: true,
    keywords: opts?.keywords ?? ['quartz-beacon', 'observability'],
    manifest: {
      id,
      name: 'Acme Radar Plugin',
      version: '1.0.0',
      category: 'observability',
      installed,
      enabled,
      status: enabled ? 'ready' : 'disabled',
      description: 'Custom observability plugin',
      capabilities: ['telemetry'],
      uiSlots: [
        {
          slot: 'settings',
          label: 'Acme Radar 插件',
          labelEn: 'Acme Radar Plugin',
          description: '自定义观测插件配置',
          descriptionEn: 'Custom observability settings',
          requiresEnabled: false,
          order: 30,
        },
        ...(withUsage
          ? [
              {
                slot: 'usage' as const,
                label: 'Acme Radar 用量',
                labelEn: 'Acme Radar Usage',
                description: '查看 Acme Radar 指标',
                descriptionEn: 'Inspect Acme Radar metrics',
                requiresEnabled: false,
                order: 30,
              },
            ]
          : []),
      ],
    },
    settings: {
      title: 'Acme Radar 插件',
      titleEn: 'Acme Radar Plugin',
      renderCustom: () => createElement('div', null, 'ACME_ROOT_BODY'),
      subViews: [
        {
          id: `${id}-audit`,
          parentId: id,
          title: 'Acme Radar 审计',
          titleEn: 'Acme Radar Audit',
          requiresEnabled: opts?.nestedRequiresEnabled,
          render: () => createElement('div', null, 'ACME_NESTED_AUDIT_BODY'),
        },
      ],
    },
    usage: withUsage
      ? {
          title: 'Acme Radar 用量',
          titleEn: 'Acme Radar Usage',
          render: () => createElement('div', null, 'ACME_USAGE_BODY'),
        }
      : undefined,
  };
}

export async function setupHookTestEnv(locale: 'zh' | 'en' = 'zh') {
  vi.resetModules();
  const h = createHarness();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origHTMLElement = globalThis.HTMLElement;
  if (typeof globalThis.HTMLElement === 'undefined') {
    Object.defineProperty(globalThis, 'HTMLElement', {
      value: class FakeHTMLElement {},
      configurable: true,
    });
  }
  Object.defineProperty(globalThis, 'document', {
    value: {
      body: {},
      activeElement: null,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'window', {
    value: {
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    },
    configurable: true,
  });

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      memo: <T,>(fn: T) => fn,
      useId: () => `test-id-${h.idIdx++}`,
      useState: <T,>(init: T | (() => T)) => {
        const idx = h.stateIdx++;
        if (!(idx in h.states)) {
          h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          h.states[idx] = typeof next === 'function'
            ? (next as (prev: T) => T)(h.states[idx] as T)
            : next;
        };
        return [h.states[idx] as T, setState] as const;
      },
      useRef: <T,>(init: T) => {
        const idx = h.refIdx++;
        if (!(idx in h.refs)) h.refs[idx] = { current: init };
        return h.refs[idx] as { current: T };
      },
      useMemo: <T,>(fn: () => T, deps?: unknown[]) => {
        const idx = h.memoIdx++;
        const prev = h.memos[idx];
        const same =
          prev &&
          deps &&
          prev.deps &&
          deps.length === prev.deps.length &&
          deps.every((v, i) => Object.is(v, prev.deps![i]));
        if (same) return prev.value as T;
        const value = fn();
        h.memos[idx] = { deps: deps ? [...deps] : undefined, value };
        return value;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = h.effectIdx++;
        h.effects[idx] = { fn, deps };
      },
      useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = h.effectIdx++;
        h.effects[idx] = { fn, deps };
      },
    };
  });

  vi.doMock('react-dom', async () => {
    const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
    return {
      ...actual,
      createPortal: (node: ReactNode) => node,
    };
  });

  vi.doMock('../../src/i18n/messages', async () => {
    const actual = await vi.importActual<typeof import('../../src/i18n/messages')>('../../src/i18n/messages');
    return {
      ...actual,
      useI18n: () => ({
        locale,
        t: actual.MESSAGES[locale],
        m: actual.MESSAGES[locale],
      }),
    };
  });

  vi.doMock('../../src/lib/platformGateway', async () => {
    const actual = await vi.importActual<typeof import('../../src/lib/platformGateway')>('../../src/lib/platformGateway');
    return {
      ...actual,
      usePlatformGateway: () => ({ account: null }),
    };
  });

  const renderWithHarness = <T,>(renderFn: () => T): T => {
    h.stateIdx = 0;
    h.refIdx = 0;
    h.memoIdx = 0;
    h.effectIdx = 0;
    h.idIdx = 0;
    h.effects = [];
    const tree = renderFn();
    flushEffects(h);
    return tree;
  };

  return {
    renderWithHarness,
    cleanup: () => {
      unmountHarness(h);
      Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true });
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'HTMLElement', { value: origHTMLElement, configurable: true });
      vi.doUnmock('react');
      vi.doUnmock('react-dom');
      vi.doUnmock('../../src/i18n/messages');
      vi.doUnmock('../../src/lib/platformGateway');
    },
  };
}
