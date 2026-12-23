/**
 * Behavioral regression suite for AgentHub UX & Stability fixes (Issues #1, #4 UI, #5, #7, #8, #9):
 * - #1 Active `resumable: false` desktop sessions pinned at top, live state promotion, connect plan & take-control parity
 * - #4 UI Overflow-safe error banner formatting & collapsible detail
 * - #5 Zero-flash hot-update stabilization (`mergeSlimRunnersWithoutFlash`, structural equality, backoff, cache flags)
 * - #7 Multi-device selector (online + offline) & removal of redundant manual refresh buttons
 * - #8 Unified New Chat button across Osmat & AgentHub sidebar tabs (no duplicate `+ 新建`)
 * - #9 Clean human-readable workspace dedup/filtering, removal of `自动`, and explicit composer Agent feedback
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import { AgentHubComposer } from '../src/components/AgentHubComposer';
import { AgentHubControlStrip } from '../src/components/AgentHubControlStrip';
import { AgentHubRemoteCard } from '../src/components/AgentHubRemoteCard';
import { ComposerRemoteTargetPicker } from '../src/components/ComposerRemoteTargetPicker';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { OsmatRemoteSidebar } from '../src/components/OsmatRemoteSidebar';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { I18nProvider } from '../src/i18n/messages';
import {
  mergeBootstrapSessionsPreservingEntries,
  upsertDeduplicatedToast,
} from '../src/state/useProductStoreAux';
import {
  parseRunnerHelloData,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../src/lib/agenthubRemoteFold';
import {
  buildAgentHubSidebarModel,
  buildTakeControlCommand,
  enrichSessionsWithRunners,
  resolveCandidateConnectPlan,
} from '../src/lib/agenthubSessionTree';
import { resolveCodexControlView } from '../src/lib/codexControlView';
import {
  buildCleanRunnerWorkspaces,
  formatAgentHubBannerError,
  resolveEffectiveRemoteAgent,
  resolveRunnerRemoteAgents,
} from '../src/lib/agenthubWorkspaceFormat';
import {
  computeAgentHubBackoffMs,
  mergeHelloRunners,
  mergeSlimRunnersWithoutFlash,
  resolveAutoPreviewPlan,
  stabilizeCommands,
  stabilizeEvents,
  stabilizeRecordMap,
  stabilizeRunners,
  stabilizeSessions,
} from '../src/state/agentHubDiff';
import { writeCachedAgentHubSnapshot } from '../src/state/agentHubFsm';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';

function createStubStore(overrides: Partial<OsmatProductStore> = {}): OsmatProductStore {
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

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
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

describe('AgentHub UX, Multi-Device, Anti-Flash & Issue #1/#4/#5/#7/#8/#9 Regressions', () => {
  it('#1: parses runner capabilities, pins running resumable=false sessions at top, promotes live state, and builds accurate connect/take-control commands', () => {
    const parsedHello = parseRunnerHelloData({
      host_generation: 'g-live',
      device_name: 'demo-pc',
      universal_preview: true,
      codex_session_control: true,
      attach_running: true,
      available_agents: [
        { id: 'claude_code', label: 'Claude Code', kind: 'native', available: true, launchable: true },
        { id: 'codex', label: 'Codex', kind: 'native', available: true, launchable: true },
      ],
      workspaces: ['ws-Agent-Nexus-c3fb77078ae87450'],
      workspace_labels: { 'ws-Agent-Nexus-c3fb77078ae87450': 'D: Demospace/Project/Agent-Nexus' },
      discovery: {
        candidates: [
          {
            provider_session_id: 'antigravity_live_1',
            workspace_path: 'ws-Agent-Nexus-c3fb77078ae87450',
            title: 'Live Active Session',
            provider: 'antigravity',
            execution_state: 'running',
            resumable: false,
          },
          {
            provider_session_id: 'antigravity_archived_1',
            workspace_path: 'ws-Agent-Nexus-c3fb77078ae87450',
            title: 'Archived Old Session',
            provider: 'antigravity',
            execution_state: 'idle',
            archived: true,
          },
        ],
      },
    });
    expect(parsedHello.universalPreview).toBe(true);
    expect(parsedHello.codexSessionControl).toBe(true);
    expect(parsedHello.availableAgents?.map((a) => a.id)).toEqual(['claude_code', 'codex']);
    expect(parsedHello.candidates[1]?.archived).toBe(true);

    const runner = makeRunner();
    // Bound session with stale `unknown`/`idle` state gets promoted to live `running` from discovery candidate
    const boundWithStaleState: RemoteSessionInfo = {
      runnerId: runner.id,
      hubSessionId: 'hub_existing_1',
      providerSessionId: 'antigravity_042eee58-1111-2222-3333-444455556666',
      title: 'ws-Agent-Nexus-c3fb77078ae87450',
      agent: 'antigravity',
      workspacePath: 'ws-Agent-Nexus-c3fb77078ae87450',
      executionState: 'idle',
      controlConnected: false,
      hostGeneration: 'gen-stale-1',
      online: true,
    };
    const enriched = enrichSessionsWithRunners([boundWithStaleState], [runner]);
    expect(enriched[0]?.executionState).toBe('running');
    expect(enriched[0]?.desktopActive).toBe(true);
    expect(enriched[0]?.title).toBe('正在执行的桌面端活跃会话');

    // Unbound running candidate with resumable=false MUST appear pinned at index 0 ahead of newer idle sessions
    const model = buildAgentHubSidebarModel({
      runners: [runner],
      sessions: [],
      selectedRunnerId: '',
      selectedAgentId: 'all',
      searchQuery: '',
      pendingCountForSession: () => 0,
      isEn: false,
    });
    expect(model.activeCount).toBe(1);
    expect(model.items[0]?.title).toBe('正在执行的桌面端活跃会话');
    expect(model.items[0]?.status.badgeKind).toBe('shimmer');
    expect(model.items[0]?.canOpen).toBe(true);
    expect(model.items[0]?.workspaceLeaf).toBe('Agent-Nexus');

    // Existing bound session is reused instead of spawning a duplicate connect
    const reusePlan = resolveCandidateConnectPlan({
      runner,
      candidate: runner.candidates[0]!,
      sessions: [boundWithStaleState],
      makeFallbackHubId: () => 'fallback-uuid',
    });
    expect(reusePlan).toEqual({ kind: 'existing', hubSessionId: 'hub_existing_1' });

    // Codex native UUID candidate uses `preview` + native UUID as `hubSessionId` + omits `agent_type`
    const codexUuid = '11112222-3333-4444-5555-666677778888';
    const codexPlan = resolveCandidateConnectPlan({
      runner,
      candidate: {
        providerSessionId: codexUuid,
        provider: 'codex',
        title: 'Codex Task',
        workspacePath: 'ws-Agent-Nexus-c3fb77078ae87450',
        resumable: true,
      },
      sessions: [],
      makeFallbackHubId: () => 'fallback-uuid',
    });
    expect(codexPlan.kind).toBe('connect');
    expect(codexPlan.hubSessionId).toBe(codexUuid);
    expect(codexPlan.mode).toBe('preview');
    expect(codexPlan.command).toMatchObject({
      action: 'connect',
      mode: 'preview',
      provider_session_id: codexUuid,
      sandbox: 'read-only',
      approval_policy: 'untrusted',
    });
    expect('agent_type' in (codexPlan.command ?? {})).toBe(false);

    // Take-control command includes provider_session_id and differentiates Codex vs Claude/Antigravity
    expect(
      buildTakeControlCommand({
        agent: 'codex',
        workspacePath: 'ws-Agent-Nexus-c3fb77078ae87450',
        providerSessionId: codexUuid,
      }),
    ).toEqual({
      action: 'connect',
      mode: 'take_control',
      workspace_path: 'ws-Agent-Nexus-c3fb77078ae87450',
      provider_session_id: codexUuid,
    });
    expect(
      buildTakeControlCommand({
        agent: 'claude_code',
        workspacePath: 'ws-Agent-Nexus-c3fb77078ae87450',
        providerSessionId: 'claude_abc123',
      }),
    ).toEqual({
      action: 'connect',
      mode: 'resume',
      workspace_path: 'ws-Agent-Nexus-c3fb77078ae87450',
      provider_session_id: 'claude_abc123',
    });

    // Auto-preview triggers once for empty online bound sessions and never repeats for the same hostGeneration
    const previewed = new Set<string>();
    const autoPlan1 = resolveAutoPreviewPlan({
      target: { runnerId: runner.id, hubSessionId: 'hub_existing_1' },
      mergedCount: 0,
      runners: [runner],
      sessions: [boundWithStaleState],
      detail: null,
      alreadyPreviewed: previewed,
    });
    expect(autoPlan1?.hostGen).toBe('gen-live-2');
    expect(autoPlan1?.command).toMatchObject({ action: 'connect', mode: 'preview', provider_session_id: boundWithStaleState.providerSessionId });
    previewed.add(autoPlan1!.previewKey);
    expect(
      resolveAutoPreviewPlan({
        target: { runnerId: runner.id, hubSessionId: 'hub_existing_1' },
        mergedCount: 0,
        runners: [runner],
        sessions: [boundWithStaleState],
        detail: null,
        alreadyPreviewed: previewed,
      }),
    ).toBeNull();
  });

  it('#5: stabilizes runners/sessions/events/commands without flicker on background refresh and resets cached hasFullDiscovery', () => {
    const fullRunner = makeRunner({
      connectInitialPrompt: true,
      universalPreview: true,
      codexSessionControl: true,
      sessionRelease: true,
    });
    const slimIncoming: RemoteRunnerInfo = {
      ...fullRunner,
      candidates: [],
      workspaces: [],
      workspaceLabels: {},
      availableAgents: undefined,
      connectInitialPrompt: undefined,
      universalPreview: undefined,
      codexSessionControl: undefined,
      sessionRelease: undefined,
      hasFullDiscovery: false,
    };

    // Slim /sessions refresh omitting capability flags preserves universalPreview & returns identical ref
    const prevRunners = [fullRunner];
    const mergedSameGen = mergeSlimRunnersWithoutFlash(prevRunners, [slimIncoming]);
    expect(mergedSameGen[0]?.candidates).toHaveLength(2);
    expect(mergedSameGen[0]?.hasFullDiscovery).toBe(true);
    expect(mergedSameGen[0]?.universalPreview).toBe(true);
    expect(mergedSameGen[0]?.codexSessionControl).toBe(true);
    expect(mergedSameGen[0]?.sessionRelease).toBe(true);
    expect(mergedSameGen[0]?.connectInitialPrompt).toBe(true);
    expect(stabilizeRunners(prevRunners, mergedSameGen)).toBe(prevRunners);

    const awaitingHello = mergeSlimRunnersWithoutFlash(prevRunners, [{ ...slimIncoming, hostGeneration: '' }]);
    expect(awaitingHello[0]?.candidates).toEqual(fullRunner.candidates);
    expect(awaitingHello[0]?.hasFullDiscovery).toBe(false);

    // Slim refresh with NEW hostGeneration still preserves visible candidates & capability flags while allowing background /hello
    const slimNewGen = { ...slimIncoming, hostGeneration: 'gen-live-3' };
    const mergedNewGen = mergeSlimRunnersWithoutFlash(prevRunners, [slimNewGen]);
    expect(mergedNewGen[0]?.candidates).toHaveLength(2);
    expect(mergedNewGen[0]?.candidates[0]?.executionState).toBeUndefined();
    expect(mergedNewGen[0]?.universalPreview).toBe(true);
    expect(mergedNewGen[0]?.hasFullDiscovery).toBe(false);

    // Capability flag change on /hello is NOT silently discarded by stabilizeRunners
    const runnerWithoutPreview = makeRunner({ universalPreview: false });
    const upgradedHello = mergeHelloRunners(
      [runnerWithoutPreview],
      new Map([[runnerWithoutPreview.id, makeRunner({ universalPreview: true })]]),
    );
    expect(upgradedHello[0]?.universalPreview).toBe(true);

    // Identical /hello merge returns previous reference (0 re-render)
    expect(mergeHelloRunners(prevRunners, new Map([[fullRunner.id, { ...fullRunner }]]))).toBe(prevRunners);

    // Enriching slim incoming sessions against nextRunners before stabilizeSessions yields exact prevSessions ref (0 churn)
    const rawSlimBound: RemoteSessionInfo = {
      runnerId: fullRunner.id,
      hubSessionId: 'hub_live_1',
      providerSessionId: fullRunner.candidates[0]!.providerSessionId,
      title: 'ws-Agent-Nexus-c3fb77078ae87450',
      agent: 'antigravity',
      workspacePath: 'ws-Agent-Nexus-c3fb77078ae87450',
      executionState: 'unknown',
      controlConnected: false,
      hostGeneration: 'gen-live-2',
      online: true,
    };
    const prevHydratedSessions = enrichSessionsWithRunners([rawSlimBound], prevRunners);
    const repolledEnriched = enrichSessionsWithRunners([{ ...rawSlimBound }], mergedSameGen);
    expect(stabilizeSessions(prevHydratedSessions, repolledEnriched)).toBe(prevHydratedSessions);

    const prevSessions: RemoteSessionInfo[] = prevHydratedSessions;

    const prevEvents = [{ cursor: 5, runner_id: 'r1', payload: { type: 'event', ok: true } }];
    expect(stabilizeEvents(prevEvents, [{ cursor: 5, runner_id: 'r1', payload: { type: 'event', ok: true } }])).toBe(prevEvents);

    const prevCmds = [{ command: { client_cmd_id: 'c1', hub_session_id: 'h1', host_generation: 'g1', command: { action: 'interrupt' as const } }, receipt: null }];
    expect(stabilizeCommands(prevCmds, [{ ...prevCmds[0]! }])).toBe(prevCmds);

    const prevMap = { a: { id: 'a', v: 1 } };
    expect(stabilizeRecordMap(prevMap, { a: { id: 'a', v: 1 } })).toBe(prevMap);

    expect(computeAgentHubBackoffMs(1)).toBe(3_000);
    expect(computeAgentHubBackoffMs(2)).toBe(6_000);
    expect(computeAgentHubBackoffMs(3)).toBe(12_000);
    expect(computeAgentHubBackoffMs(5)).toBe(30_000);

    // Local cache writer must mark sliced runners hasFullDiscovery=false so cold boot hydrates full discovery
    const ls = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => ls.get(k) ?? null,
        setItem: (k: string, v: string) => { ls.set(k, v); },
      },
    };
    try {
      writeCachedAgentHubSnapshot({
        cachedAt: Date.now(),
        configured: true,
        cursor: 10,
        runners: [fullRunner],
        sessions: prevSessions,
      });
      const stored = JSON.parse(ls.get('osmat.v25.agenthub-snapshot-cache') ?? '{}') as { runners: RemoteRunnerInfo[] };
      expect(stored.runners[0]?.hasFullDiscovery).toBe(false);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it('#4 UI, #7, #8: formats overflow-safe error banners, supports multi-device switching, removes manual refresh & unifies New Chat', () => {
    const rawErr = 'AgentHub Gateway unreachable (https://platform.example.com/v3/remote/sessions): fetch failed';
    const formatted = formatAgentHubBannerError(rawErr, false);
    expect(formatted.summary).toBe('AgentHub 网关暂时不可达，正在后台重试');
    expect(formatted.detail).toContain('platform.example.com');

    const r1 = makeRunner({ id: 'dev_demo-pc', deviceName: 'demo-pc', online: true });
    const r2 = makeRunner({ id: 'dev_office', deviceName: 'office-pc', online: false, candidates: [] });
    const stubHub = {
      configured: true,
      loading: false,
      error: rawErr,
      runners: [r1, r2],
      onlineRunners: [r1],
      sessions: [],
      activeTarget: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      refreshSnapshot: async () => {},
      clearRemoteTarget: () => {},
    } as unknown as AgentHubGlobalStore;

    // AgentHub sidebar panel renders multi-device switcher, active badge, safe error card, and ZERO manual refresh / "+ 新建" buttons
    const panelHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, {
          store: createStubStore(),
          agentHub: stubHub,
          isMobile: false,
        }),
      ),
    );
    expect(panelHtml).toContain('全部设备');
    expect(panelHtml).toContain('ah-sb-error-card');
    expect(panelHtml).toContain('ah-sb-error-details');
    expect(panelHtml).toContain('is-running-shimmer');
    expect(panelHtml).not.toContain('活跃会话 (1)');
    expect(panelHtml).not.toContain('ah-sb-new-btn');
    expect(panelHtml).not.toContain('ah-sb-icon-btn');
    expect(panelHtml).not.toContain('刷新同步会话');

    // Unified sidebar keeps the single `新建对话` button visible even while viewing AgentHub tab
    const unifiedSidebarHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteSidebar, {
          store: createStubStore(),
          agentHub: stubHub,
          isMobile: false,
        }),
      ),
    );
    expect(unifiedSidebarHtml).toMatch(/<aside [^>]*id="osmat-remote-sidebar"[\s\S]*role="separator"[^>]*aria-label="调整侧栏宽度"[^>]*>[\s\S]*<\/aside>/);
    expect(unifiedSidebarHtml).toContain('sidebar-new-chat-btn');
    expect(unifiedSidebarHtml).toContain('新建对话');
    expect(unifiedSidebarHtml).not.toContain('ah-sb-new-btn');

    // CSS overflow guards stay present
    const stageCss = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/agenthub-stage.css'), 'utf8');
    expect(stageCss).toContain('overflow-wrap: anywhere');
  });

  it('#9: cleans & deduplicates workspaces (zero ws-* clutter), removes 自动, and shows unmistakable explicit Agent feedback on composer', () => {
    const r1 = makeRunner();
    const r2 = makeRunner({ id: 'dev_office', deviceName: 'office-pc', online: false, candidates: [] });

    const cleanWs = buildCleanRunnerWorkspaces(r1, 'ws-AgentHub-QA-20261202_-21f6b74536abcdef');
    expect(cleanWs).toHaveLength(2);
    expect(cleanWs[0]).toEqual({
      wireWorkspaceId: 'ws-Agent-Nexus-c3fb77078ae87450',
      name: 'Agent-Nexus',
      displayPath: 'D:/DemoSpace/Project/Agent-Nexus',
    });
    expect(cleanWs[1]).toEqual({
      wireWorkspaceId: 'ws-AgentHub-QA-20261202_-21f6b74536abcdef',
      name: 'AgentHub-QA-20261202',
      displayPath: '~/Desktop/AgentHub-QA-20261202',
    });

    const agents = resolveRunnerRemoteAgents(r1);
    expect(agents.some((a) => a.id === 'auto')).toBe(false);
    expect(agents[0]?.id).toBe('claude_code');
    expect(resolveEffectiveRemoteAgent('auto', r1)).toBe('claude_code');
    expect(resolveEffectiveRemoteAgent('claude', r1)).toBe('claude_code');

    const stubHub = {
      configured: true,
      loading: false,
      error: '',
      runners: [r1, r2],
      onlineRunners: [r1],
      sessions: [],
      activeTarget: null,
      allPendingApprovals: [],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      refreshSnapshot: async () => {},
    } as unknown as AgentHubGlobalStore;

    // Popover shows BOTH online & offline devices, NO "自动", NO manual refresh button, and ZERO raw `ws-...` strings
    const pickerHtml = renderToStaticMarkup(
      createElement(ComposerRemoteTargetPicker, {
        store: createStubStore(),
        agentHub: stubHub,
        currentTarget: {
          runnerId: r1.id,
          runnerName: 'demo-pc',
          workspacePath: 'ws-Agent-Nexus-c3fb77078ae87450',
          displayPath: 'D:/DemoSpace/Project/Agent-Nexus',
          label: 'Agent-Nexus',
          agentType: 'claude_code',
          agentLabel: 'Claude',
        },
        isEn: false,
        onSelectTarget: () => {},
        onBrowseRemoteFolder: () => {},
        onOpenGatewaySettings: () => {},
        onClose: () => {},
      }),
    );
    expect(pickerHtml).toContain('demo-pc');
    expect(pickerHtml).toContain('office-pc');
    expect(pickerHtml).toContain('离线');
    expect(pickerHtml).toContain('Agent-Nexus');
    expect(pickerHtml).toContain('D:/DemoSpace/Project/Agent-Nexus');
    expect(pickerHtml).not.toContain('自动');
    expect(pickerHtml).not.toContain('ws-Agent-Nexus-c3fb77078ae87450');
    expect(pickerHtml).not.toContain('ws-2026-04-22-new-chat-71cd92cb5901dead');
    expect(pickerHtml).not.toContain('ws-AgentHub-QA-20261202');
    expect(pickerHtml.match(/class="composer-ws-item(?:"|\s)/g)?.length).toBe(2); // exactly 2 deduplicated workspace rows
    expect(pickerHtml.match(/<strong>AgentHub-QA-20261202<\/strong>/g)?.length).toBe(1);

    const composerHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(OsmatRemoteComposer, {
          store: createStubStore(),
          agentHub: stubHub,
          isMobile: false,
          initialRemoteLaunchTarget: {
            runnerId: r1.id,
            runnerName: 'demo-pc',
            workspacePath: 'ws-Agent-Nexus-c3fb77078ae87450',
            displayPath: 'D:/DemoSpace/Project/Agent-Nexus',
            label: 'Agent-Nexus',
            agentType: 'claude_code',
            agentLabel: 'Claude',
          },
        }),
      ),
    );
    expect(composerHtml).toContain('demo-pc · Agent-Nexus');
    expect(composerHtml).toContain('placeholder="输入消息，按 / 查看命令"');
    expect(composerHtml).toContain('aria-label="语音输入"');
    expect(composerHtml).toContain('>Claude</span>');
    expect(composerHtml).toContain('is-remote-agent-trigger');
    expect(composerHtml).not.toContain('Codex Business Fast');
    expect(composerHtml).not.toContain('ws-Agent-Nexus-c3fb77078ae87450');
  });

  it('Phase 1 sibling-bug sweep: global toast dedup, zero-flash bootstrap merge & runner deviceName resolution', () => {
    // 1. Global pushToast deduplication & clean eviction
    const t1 = upsertDeduplicatedToast([], { id: 't1', message: '拉取失败：连接超时' }, 3);
    expect(t1.next).toHaveLength(1);
    expect(t1.deduplicated).toBe(false);
    const t1Dup = upsertDeduplicatedToast(t1.next, { id: 't2', message: ' 拉取失败：连接超时 ' }, 3);
    expect(t1Dup.next).toHaveLength(1);
    expect(t1Dup.activeId).toBe('t1');
    expect(t1Dup.deduplicated).toBe(true);
    const t2 = upsertDeduplicatedToast(t1Dup.next, { id: 't3', message: '已保存配置' }, 3);
    const t3 = upsertDeduplicatedToast(t2.next, { id: 't4', message: '已切换工作区' }, 3);
    const t4 = upsertDeduplicatedToast(t3.next, { id: 't5', message: '第四条提醒' }, 3);
    expect(t4.next.map((t) => t.id)).toEqual(['t3', 't4', 't5']);
    expect(t4.evictedIds).toEqual(['t1']);

    // 2. Zero-flash bootstrap session merge preserves hydrated entries even when server returns summaryOnly
    const hydratedSession = {
      sessionId: 'sess-1',
      title: '代码排查',
      updatedAt: '2026-12-09T12:00:00Z',
      pinned: false,
      archived: false,
      modelId: 'gpt-5.4',
      agentId: 'osmat',
      workspacePath: 'D:/DemoSpace/Osmat',
      workspaceLabel: 'Osmat',
      harnessMode: 'full',
      executionPlane: 'local',
      strengthProfile: 'auto',
      entries: [{ id: 'e1', parentId: null, timestamp: '2026-12-09T12:00:00Z', kind: 'user', text: 'hello' }],
    } as unknown as PersistentChatSession;
    const prevList = [hydratedSession];
    const unchangedSlim = [{ ...hydratedSession, entries: [] }];
    expect(mergeBootstrapSessionsPreservingEntries(prevList, unchangedSlim)).toBe(prevList);
    const bumpedSlim = [{ ...hydratedSession, updatedAt: '2026-12-09T12:01:00Z', entries: [] }];
    const mergedBumped = mergeBootstrapSessionsPreservingEntries(prevList, bumpedSlim);
    expect(mergedBumped[0]?.entries).toBe(hydratedSession.entries);
    expect(mergedBumped[0]?.updatedAt).toBe('2026-12-09T12:01:00Z');

    // 3. AgentHubRemoteCard & SidebarAgentHubPanel resolve deviceName instead of raw dev_... runnerId
    const runner = makeRunner({ id: 'dev_68f670f32263c1ca7dfcef21ca50793a', deviceName: 'demo-pc' });
    const session: RemoteSessionInfo = {
      runnerId: runner.id,
      hubSessionId: 'hub_abc',
      title: '构建验证',
      agent: 'codex',
      workspacePath: 'D:/DemoSpace/Project/Agent-Nexus',
      executionState: 'unknown',
      controlConnected: false,
      online: true,
      hostGeneration: 'gen-live-2',
      currentTurnId: null,
      providerSessionId: '019d7000-0000-7000-8000-000000000001',
      model: 'gpt-5.4',
      totalTokens: 12000,
      lastEventAtMs: 1_700_000_000_000,
    };
    const stubHub = {
      configured: true,
      loading: false,
      error: '',
      runners: [runner],
      onlineRunners: [runner],
      sessions: [session],
      activeTarget: null,
      allPendingApprovals: [
        { approvalId: 'ap1', runnerId: runner.id, hubSessionId: 'hub_abc', toolName: '', sessionTitle: '' },
      ],
      allPendingQuestions: [],
      pendingCountForSession: () => 0,
      refreshSnapshot: async () => {},
      selectRemoteSession: () => {},
    } as unknown as AgentHubGlobalStore;

    const sidebarHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SidebarAgentHubPanel, { store: createStubStore(), agentHub: stubHub, isMobile: false }),
      ),
    );
    expect(sidebarHtml).toContain('demo-pc');
    expect(sidebarHtml).not.toContain('dev_68f670f32263c1ca7dfcef21ca50793a');

    // Verify AgentHubRemoteCard renders deviceName (zero raw dev_... in visible text)
    const cardHtml = renderToStaticMarkup(
      createElement(AgentHubRemoteCard, { store: createStubStore(), agentHub: stubHub }),
    );
    const cardVisibleText = cardHtml.replace(/<[^>]+>/g, ' ');
    expect(cardVisibleText).toContain('AgentHub 洞察与执行器');
    expect(cardVisibleText).toContain('demo-pc (在线)');
    expect(cardVisibleText).not.toContain('dev_68f670f32263c1ca7dfcef21ca50793a');

    // 4. Codex Desktop-occupied preview keeps AgentHubControlStrip mounted with muted pill and no takeover button
    const codexId = '019d7000-0000-7000-8000-000000000001';
    const desktopRunner = makeRunner({
      id: 'pc-codex',
      candidates: [{
        provider: 'codex',
        providerSessionId: codexId,
        title: 'Desktop Active Task',
        workspacePath: 'osmat/apps/web',
        executionState: 'running',
        desktopActive: true,
      }],
    });
    const prevDesktopSession: RemoteSessionInfo = {
      ...session,
      runnerId: desktopRunner.id,
      providerSessionId: codexId,
      bindingStateAtMs: 100,
      desktopActive: false,
    };
    const syncedDesktop = stabilizeSessions(
      [prevDesktopSession],
      [{ ...prevDesktopSession, desktopActive: true, executionState: 'running' }],
      200,
    );
    expect(syncedDesktop[0]?.desktopActive).toBe(true);
    const occupiedView = resolveCodexControlView({
      session: syncedDesktop[0]!,
      runner: desktopRunner,
      sessions: syncedDesktop,
      controlPhase: 'readonly',
      browserOnline: true,
      fromCache: false,
      isEn: true,
      waiting: false,
      isRemoteRunning: true,
      releasing: false,
      hasQueued: false,
      hasPendingOptimisticPrompt: false,
      cmdBusy: false,
      controlPending: false,
      controlNotice: '',
      controlReleased: false,
    });
    expect(occupiedView.showContext).toBe(true);
    expect(occupiedView.desktopOccupied).toBe(true);
    expect(occupiedView.canTakeoverIdleCodex).toBe(false);
    const stripHtml = renderToStaticMarkup(
      createElement(AgentHubControlStrip, {
        control: {
          start: async () => {},
          stop: () => {},
          pending: false,
          notice: '',
          label: null,
          writerStatus: '',
          released: false,
          stopLabel: 'Stop waiting',
          takeoverLabel: 'Take over',
        },
        canRelease: occupiedView.canRelease,
        canAcquire: occupiedView.canTakeoverIdleCodex,
        busy: false,
        statusNote: occupiedView.slimStatusNote,
        workspace: 'osmat/apps/web',
        isEn: true,
        connected: true,
        offline: false,
      }),
    );
    expect(stripHtml).toContain('pill-muted');
    expect(stripHtml).toContain('Active in Codex Desktop');
    expect(stripHtml).not.toContain('Take over');
    expect(stripHtml).not.toContain('Release control');

    // Idle desktop-occupied Codex session blocks all remote writes while keeping draft editable with Chinese feedback
    const idleOccupied = resolveCodexControlView({
      session: { ...syncedDesktop[0]!, executionState: 'idle', desktopActive: true, controlConnected: false },
      runner: desktopRunner, sessions: syncedDesktop, controlPhase: 'readonly', browserOnline: true, fromCache: false,
      isEn: false, waiting: false, isRemoteRunning: false, releasing: false, hasQueued: false,
      hasPendingOptimisticPrompt: false, cmdBusy: false, controlPending: false, controlNotice: '', controlReleased: false,
    });
    expect(idleOccupied).toMatchObject({
      desktopOccupied: true, canDeliverNow: false, canEnqueuePrompt: false, retryBlocked: true, canContinueStep: false, interventionsBlocked: true,
    });
    const composerHtml = renderToStaticMarkup(createElement(AgentHubComposer, {
      session: { ...syncedDesktop[0]!, executionState: 'idle', desktopActive: true, controlConnected: false },
      runnerLabel: 'demo-pc', isMobile: false, isEn: false, isRemoteRunning: false, cmdBusy: false, browserOnline: true,
      desktopOccupied: idleOccupied.desktopOccupied, canDeliverNow: idleOccupied.canDeliverNow,
      canEnqueuePrompt: idleOccupied.canEnqueuePrompt, writeBlockedReason: idleOccupied.writeBlockedReason,
      promptDraft: '草稿保留测试', queuedPrompt: '', attachments: [], setAttachments: () => {},
      onPromptDraftChange: () => {}, onSubmitPrompt: async () => {}, onInterrupt: () => {},
      onFlushQueuedNow: () => {}, onEditQueued: () => {}, onCancelQueued: () => {},
    }));
    expect(composerHtml).toContain('草稿保留测试');
    expect(composerHtml).toContain('Codex 桌面端');
    expect(composerHtml).toMatch(/<button[^>]*class="remote-send-btn"[^>]*disabled=""/);
  });
});
