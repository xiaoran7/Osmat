/**
 * Shared test fixtures for `agenthub-ux-and-stability.test.ts`.
 * Extracted to keep the main regression suite comfortably below the 800-line cap.
 * Author: Tanner
 */
import type { RemoteRunnerInfo } from '../../src/lib/agenthubRemoteFold';
import type { OsmatProductStore } from '../../src/types/product';

export function createStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
  return {
    activePage: 'chat',
    sidebarCollapsed: false,
    sidebarWidth: 280,
    drawerOpen: false,
    sessions: [],
    activeSessionId: null,
    activeSession: null,
    sessionSearchQuery: '',
    setSessionSearchQuery: () => {},
    sessionFilter: 'all',
    setSessionFilter: () => {},
    models: [{ id: 'openai/codex-fast', displayName: 'Codex Business Fast', provider: 'openai' }],
    selectedModelId: 'openai/codex-fast',
    agents: [{ id: 'osmat', label: 'Osmat', available: true }],
    selectedAgentId: 'osmat',
    strengthProfile: 'auto',
    effortLevel: 'high',
    harnessMode: 'auto',
    workspaces: [],
    selectedWorkspacePath: '',
    quotes: [],
    queuedPrompt: null,
    pendingApproval: null,
    streamingRun: null,
    skills: [],
    memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '' },
    settings: {
      agentHubBaseUrl: 'https://platform.example.com',
      hasAgentHubAuth: true,
      startInstruction: '',
      defaultModelId: 'openai/codex-fast',
    },
    hostCapabilities: { platform: 'windows', workspaceRoot: 'D:/DemoSpace' },
    connectionMode: 'server-hub',
    connectionLabel: '本机服务已就绪',
    magpieConnected: false,
    setComposerText: () => {},
    openWelcome: () => {},
    selectSession: () => {},
    setDrawerOpen: () => {},
    setSettingsOpen: () => {},
    setCommandPaletteOpen: () => {},
    toggleSidebarCollapsed: () => {},
    setSidebarWidth: () => {},
    refreshBootstrap: async () => {},
    pushToast: () => {},
    ...overrides,
  } as unknown as OsmatProductStore;
}

export function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'dev_demo-pc',
    deviceName: 'demo-pc',
    online: true,
    hostGeneration: 'gen-live-2',
    remoteFsSupported: true,
    universalPreview: true,
    codexSessionControl: true,
    availableAgents: [
      { id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true },
      { id: 'claude_code', label: 'Claude Code', kind: 'native', available: true, launchable: true },
      { id: 'antigravity', label: 'Antigravity', kind: 'native', available: true, launchable: true },
    ],
    workspaces: [
      'ws-2026-04-22-new-chat-71cd92cb5901dead',
      'ws-Agent-Nexus-c3fb77078ae87450',
      'ws-AgentHub-QA-20261202-a432d5c895bccc4c',
      'ws-AgentHub-QA-20261202_-21f6b74536abcdef',
      'ws-_tmp-9988776655',
      'ws-TempDir-1122334455',
    ],
    workspaceLabels: {
      'ws-Agent-Nexus-c3fb77078ae87450': 'D: Demospace/Project/Agent-Nexus',
      'ws-AgentHub-QA-20261202-a432d5c895bccc4c': '~/Desktop/AgentHub-QA-20261202',
      'ws-AgentHub-QA-20261202_-21f6b74536abcdef': '~/Desktop/AgentHub-QA-20261202',
      'ws-TempDir-1122334455': 'C:/Users/tanner/AppData/Local/Temp/qa-run',
    },
    candidates: [
      {
        providerSessionId: 'antigravity_042eee58-1111-2222-3333-444455556666',
        provider: 'antigravity',
        title: '正在执行的桌面端活跃会话',
        workspacePath: 'D:/DemoSpace/Project/Agent-Nexus',
        executionState: 'running',
        resumable: false,
        lastActivityAtMs: 1_700_000_000_000,
      },
      {
        providerSessionId: 'antigravity_old-hist-1',
        provider: 'antigravity',
        title: '很早以前的历史会话',
        workspacePath: 'D:/DemoSpace/Project/Agent-Nexus',
        executionState: 'idle',
        resumable: true,
        lastActivityAtMs: 1_799_000_000_000,
      },
    ],
    hasFullDiscovery: true,
    ...overrides,
  };
}
