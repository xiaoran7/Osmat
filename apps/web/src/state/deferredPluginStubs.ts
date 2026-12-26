/**
 * Lightweight dormant stubs for optional Dovet & Magpie plugins (`deferredPluginStubs.ts`).
 * Keeps `useDovetPluginStore`, `useMagpiePluginStore`, and their API clients out of the
 * initial entry bundle when plugins are disabled or inactive on first paint.
 * Author: Tanner
 */
import type { PublicDovetPluginConfig, PublicMagpiePluginConfig } from '@osmat/protocol';
import type { DovetPluginStore } from './useDovetPluginStore';
import type { MagpiePluginStore } from './useMagpiePluginStore';

const DORMANT_DOVET_CONFIG: PublicDovetPluginConfig = {
  enabled: false,
  serverUrl: '',
  effectiveServerUrl: '',
  hasAuthCode: false,
  authCodePreview: '',
  defaultRoom: 'osmat',
  senderId: 'osmat',
  senderName: 'Osma',
  autoDiscoverLocalConfig: true,
  enableAgentTools: true,
  configSource: 'default',
};

const DORMANT_MAGPIE_CONFIG: PublicMagpiePluginConfig = {
  enabled: false,
  reusePrimaryEndpoint: true,
  baseUrl: '',
  effectiveBaseUrl: '',
  hasApiKey: false,
  apiKeyMasked: '',
  cfClientId: '',
  hasCfSecret: false,
  pinnedAccount: '',
  enabledMcpServers: [],
};

const EMPTY_MAP = new Map<string, never>();
const EMPTY_SET = new Set<string>();
const NOOP = () => {};
const NOOP_ASYNC = async () => {};
const FALSE_ASYNC = async () => false;

export function createDormantDovetPluginStore(
  connectionMode: string,
  onActivateRuntime: () => void,
): DovetPluginStore {
  return {
    config: DORMANT_DOVET_CONFIG,
    configLoaded: connectionMode === 'platform-gateway' || connectionMode === 'browser-local',
    channels: [],
    activeRoom: 'osmat',
    serviceRevision: 0,
    roomScopeKey: '',
    roomPages: EMPTY_MAP,
    roomErrors: EMPTY_MAP,
    unreadByRoom: EMPTY_MAP,
    totalUnread: 0,
    osmatUnread: 0,
    streamState: 'idle',
    streamNonce: 0,
    loadingRoom: false,
    loadingOlderRooms: EMPTY_SET,
    sending: false,
    sendingText: false,
    uploadingFiles: false,
    savingConfig: false,
    selectRoom: NOOP,
    reloadConfig: async () => { onActivateRuntime(); },
    saveConfig: async () => { onActivateRuntime(); return false; },
    probeConnection: async () => ({
      ok: false,
      status: 503,
      latencyMs: 0,
      serverUrl: '',
      rooms: [],
      error: 'Plugin runtime loading',
    }),
    refreshRoom: NOOP_ASYNC,
    refreshChannels: NOOP_ASYNC,
    reconnectStream: NOOP,
    loadOlderMessages: NOOP_ASYNC,
    sendText: FALSE_ASYNC,
    deliverFile: FALSE_ASYNC,
    uploadFiles: async (files) => ({
      ok: false,
      deliveredCount: 0,
      failedCount: files.length,
      totalCount: files.length,
      succeeded: [],
      failed: [],
    }),
    pullMessageToWorkspace: async () => null,
    createChannel: FALSE_ASYNC,
    deleteChannel: FALSE_ASYNC,
    revokeMessage: FALSE_ASYNC,
    markRoomRead: NOOP,
  };
}

export function createDormantMagpiePluginStore(
  connectionMode: string,
  onActivateRuntime: () => void,
): MagpiePluginStore {
  return {
    config: DORMANT_MAGPIE_CONFIG,
    configLoaded: connectionMode === 'platform-gateway' || connectionMode === 'browser-local',
    statusline: null,
    dashboard: null,
    statuslineError: null,
    dashboardError: null,
    telemetryVersion: 0,
    window: '24h',
    setWindow: NOOP,
    sheetOpen: false,
    setSheetOpen: NOOP,
    loadingDashboard: false,
    refreshingQuotas: false,
    savingConfig: false,
    reloadConfig: async () => { onActivateRuntime(); },
    saveConfig: async () => { onActivateRuntime(); return false; },
    probeConnection: async () => ({
      ok: false,
      status: 503,
      latencyMs: 0,
      error: 'Plugin runtime loading',
    }),
    refreshDashboard: NOOP_ASYNC,
    refreshQuotas: NOOP_ASYNC,
    toggleMcpServer: NOOP_ASYNC,
    listMcpTools: async (server) => ({ ok: false, server, tools: [] }),
    invokeMcpTool: async (server, tool) => ({
      ok: false,
      server,
      tool,
      contentText: '',
      error: 'Plugin runtime loading',
    }),
    fetchSessionRoute: async () => null,
  };
}
