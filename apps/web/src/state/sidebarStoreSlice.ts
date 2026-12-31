/**
 * Narrow sidebar store slice adapter (`sidebarStoreSlice.ts`).
 * Decouples `SidebarAgentHubPanel` from monolithic `OsmatProductStore` and `AgentHubGlobalStore`
 * references so high-frequency streaming updates (`activeItems`, `activeContext`, `streamingRun.assistantText`)
 * do not invalidate memoized sidebar props.
 * Author: Tanner
 */
import { useMemo, useRef } from 'react';
import { runningActivity, type TurnActivity } from '../lib/turnActivity';
import type { PersistentChatSession, SessionGroup } from '@osmat/protocol';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import type { SessionExportAction } from '../lib/sessionExport';
import type { AgentHubGatewayPhase } from './agentHubFsm';
import type { ActiveRemoteTarget, AgentHubGlobalStore, GlobalRemoteApproval, GlobalRemoteQuestion } from './useAgentHubStore';
import type { ConnectionRuntimeMode, OsmatProductStore, PendingRuntimeApproval, ProductSettingsPatch, SessionFilterKind } from '../types/product';

const EMPTY_SESSIONS: readonly PersistentChatSession[] = [];
const EMPTY_SESSION_GROUPS: readonly SessionGroup[] = [];
const EMPTY_REMOTE_RUNNERS: readonly RemoteRunnerInfo[] = [];
const EMPTY_REMOTE_SESSIONS: readonly RemoteSessionInfo[] = [];
const EMPTY_APPROVALS: PendingRuntimeApproval[] = [];
const EMPTY_REMOTE_APPROVALS: readonly GlobalRemoteApproval[] = [];
const EMPTY_REMOTE_QUESTIONS: readonly GlobalRemoteQuestion[] = [];
const NOOP = () => {};
const ASYNC_NOOP = async () => {};
const ASYNC_NULL = async () => null;
const ASYNC_FALSE = async () => false;
const ZERO_PENDING = () => 0;

export interface SidebarProductSlice {
  getPreviewContext?: () => Pick<OsmatProductStore, 'workspaces' | 'streamingRun'>;
  sessions: readonly PersistentChatSession[];
  sessionGroups: readonly SessionGroup[];
  sessionsUnavailable?: boolean;
  activeSessionId: string;
  sessionFilter: SessionFilterKind;
  sessionSearchQuery: string;
  gatewayBaseUrl?: string;
  hostPlatform?: string;
  connectionMode: ConnectionRuntimeMode;
  streamingSessionId?: string;
  streamingActivity?: TurnActivity;
  pendingApproval: PendingRuntimeApproval | null;
  pendingApprovals: PendingRuntimeApproval[];
  searchJumpEntryId?: string;
  hasJumpToSessionEntry: boolean;
  setSessionSearchQuery: (query: string) => void;
  setSessionFilter: (filter: SessionFilterKind) => void;
  selectSession: (id: string) => void;
  setDrawerOpen: (open: boolean) => void;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
  archiveSession: (id: string, archived?: boolean, fromMirror?: boolean) => Promise<boolean>;
  assignSessionGroup: (id: string, groupId: string | null, opts?: { silent?: boolean }) => Promise<boolean>;
  updateSettings: (patch: ProductSettingsPatch, opts?: { silent?: boolean }) => Promise<boolean>;
  renameSession: (id: string, title: string) => Promise<void>;
  togglePinSession: (id: string) => Promise<void>;
  exportSessionMarkdown: (sessionId: string) => Promise<void>;
  exportSession: (sessionId: string, action: SessionExportAction) => Promise<void>;
  deleteSession: (id: string, opts?: { silent?: boolean }) => Promise<boolean>;
  refreshBootstrap: OsmatProductStore['refreshBootstrap'];
  jumpToSessionEntry: (sessionId: string, entryId?: string, query?: string) => Promise<void>;
}

export interface SidebarAgentHubSlice {
  endpointKey?: string;
  loading: boolean;
  hydratingRunnerIds?: ReadonlySet<string>;
  error: string;
  gatewayPhase?: AgentHubGatewayPhase;
  runners: readonly RemoteRunnerInfo[];
  verifiedLocalRunnerId: string | null;
  sessions: readonly RemoteSessionInfo[];
  activeTarget: ActiveRemoteTarget | null;
  activeSessionProviderId?: string;
  activeActivity?: TurnActivity;
  activeSessionAgent?: string;
  streamConnected?: boolean;
  getActiveRemoteExportContext?: () => {
    activeTarget: ActiveRemoteTarget | null;
    activeItems: AgentHubGlobalStore['activeItems'];
    activePlanSteps: AgentHubGlobalStore['activePlanSteps'];
  };
  hasActiveRetry: boolean;
  allPendingApprovals: readonly GlobalRemoteApproval[];
  allPendingQuestions: readonly GlobalRemoteQuestion[];
  pendingCountForSession: (runnerId: string, hubSessionId: string) => number;
  warmRemoteSession: (runnerId: string, hubSessionId: string) => void;
  selectRemoteSession: (runnerId: string, hubSessionId: string) => void;
  resumeCandidate: AgentHubGlobalStore['resumeCandidate'];
  refreshSnapshot?: AgentHubGlobalStore['refreshSnapshot'];
  clearRemoteTarget: () => void;
}

export function extractSidebarProductSlice(store: OsmatProductStore): SidebarProductSlice {
  return {
    getPreviewContext: () => ({ workspaces: store.workspaces, streamingRun: store.streamingRun }),
    sessions: store.sessions ?? EMPTY_SESSIONS,
    sessionGroups: store.settings?.sessionGroups ?? EMPTY_SESSION_GROUPS,
    sessionsUnavailable: store.sessionsUnavailable,
    activeSessionId: store.activeSessionId ?? '',
    sessionFilter: store.sessionFilter ?? 'all',
    sessionSearchQuery: store.sessionSearchQuery ?? '',
    gatewayBaseUrl: store.gatewayBaseUrl,
    hostPlatform: store.hostCapabilities?.platform,
    connectionMode: store.connectionMode ?? 'browser-local',
    streamingSessionId: store.streamingRun?.sessionId,
    streamingActivity: runningActivity(store.streamingRun?.activeTools),
    pendingApproval: store.pendingApproval ?? null,
    pendingApprovals: store.pendingApprovals ?? EMPTY_APPROVALS,
    searchJumpEntryId: store.searchJumpTarget?.entryId,
    hasJumpToSessionEntry: typeof store.jumpToSessionEntry === 'function',
    setSessionSearchQuery: store.setSessionSearchQuery ?? NOOP,
    setSessionFilter: store.setSessionFilter ?? NOOP,
    selectSession: store.selectSession ?? NOOP,
    setDrawerOpen: store.setDrawerOpen ?? NOOP,
    pushToast: store.pushToast ?? NOOP,
    archiveSession: store.archiveSession ?? ASYNC_FALSE,
    assignSessionGroup: store.assignSessionGroup ?? ASYNC_FALSE,
    updateSettings: store.updateSettings ?? ASYNC_FALSE,
    renameSession: store.renameSession ?? ASYNC_NOOP,
    togglePinSession: store.togglePinSession ?? ASYNC_NOOP,
    exportSessionMarkdown: store.exportSessionMarkdown ?? ASYNC_NOOP,
    exportSession: store.exportSession ?? ((id) => (store.exportSessionMarkdown ?? ASYNC_NOOP)(id)),
    deleteSession: store.deleteSession ?? ASYNC_FALSE,
    refreshBootstrap: store.refreshBootstrap ?? ASYNC_NOOP,
    jumpToSessionEntry: store.jumpToSessionEntry ?? (async (id: string) => { store.selectSession?.(id); }),
  };
}

export function extractSidebarAgentHubSlice(agentHub: AgentHubGlobalStore): SidebarAgentHubSlice {
  return {
    endpointKey: agentHub.endpointKey,
    loading: Boolean(agentHub.loading),
    hydratingRunnerIds: agentHub.hydratingRunnerIds,
    error: agentHub.error ?? '',
    gatewayPhase: agentHub.gatewayPhase,
    runners: agentHub.runners ?? EMPTY_REMOTE_RUNNERS,
    verifiedLocalRunnerId: agentHub.verifiedLocalRunnerId ?? null,
    sessions: agentHub.sessions ?? EMPTY_REMOTE_SESSIONS,
    activeTarget: agentHub.activeTarget ?? null,
    activeActivity: runningActivity(agentHub.activeItems, agentHub.activeSession?.currentTurnId),
    activeSessionProviderId: agentHub.activeSession?.providerSessionId,
    activeSessionAgent: agentHub.activeSession?.agent,
    streamConnected: agentHub.streamState === 'connected',
    getActiveRemoteExportContext: () => ({
      activeTarget: agentHub.activeTarget ?? null,
      activeItems: agentHub.activeItems ?? [],
      activePlanSteps: agentHub.activePlanSteps ?? [],
    }),
    hasActiveRetry: agentHub.activeRetry?.sinceMs !== undefined,
    allPendingApprovals: agentHub.allPendingApprovals ?? EMPTY_REMOTE_APPROVALS,
    allPendingQuestions: agentHub.allPendingQuestions ?? EMPTY_REMOTE_QUESTIONS,
    pendingCountForSession: agentHub.pendingCountForSession ?? ZERO_PENDING,
    warmRemoteSession: agentHub.warmRemoteSession ?? NOOP,
    selectRemoteSession: agentHub.selectRemoteSession ?? NOOP,
    resumeCandidate: agentHub.resumeCandidate ?? ASYNC_NULL,
    refreshSnapshot: agentHub.refreshSnapshot ?? ASYNC_NOOP,
    clearRemoteTarget: agentHub.clearRemoteTarget ?? NOOP,
  };
}

export function useSidebarStoreSlice(
  store: OsmatProductStore,
  agentHub: AgentHubGlobalStore,
): { productSlice: SidebarProductSlice; agentHubSlice: SidebarAgentHubSlice } {
  const storeRef = useRef(store);
  storeRef.current = store;
  const agentHubRef = useRef(agentHub);
  agentHubRef.current = agentHub;

  const productActions = useMemo(
    () => ({
      getPreviewContext: () => ({ workspaces: storeRef.current.workspaces, streamingRun: storeRef.current.streamingRun }),
      setSessionSearchQuery: (query: string) => storeRef.current.setSessionSearchQuery?.(query),
      setSessionFilter: (filter: SessionFilterKind) => storeRef.current.setSessionFilter?.(filter),
      selectSession: (id: string) => storeRef.current.selectSession?.(id),
      setDrawerOpen: (open: boolean) => storeRef.current.setDrawerOpen?.(open),
      pushToast: (message: string, actionLabel?: string, onAction?: () => void) =>
        storeRef.current.pushToast?.(message, actionLabel, onAction),
      archiveSession: (id: string, archived?: boolean, fromMirror?: boolean) =>
        storeRef.current.archiveSession ? storeRef.current.archiveSession(id, archived, fromMirror) : Promise.resolve(false),
      assignSessionGroup: (id: string, groupId: string | null, opts?: { silent?: boolean }) =>
        storeRef.current.assignSessionGroup ? storeRef.current.assignSessionGroup(id, groupId, opts) : Promise.resolve(false),
      updateSettings: (patch: ProductSettingsPatch, opts?: { silent?: boolean }) =>
        storeRef.current.updateSettings ? storeRef.current.updateSettings(patch, opts) : Promise.resolve(false),
      renameSession: (id: string, title: string) =>
        storeRef.current.renameSession ? storeRef.current.renameSession(id, title) : Promise.resolve(),
      togglePinSession: (id: string) =>
        storeRef.current.togglePinSession ? storeRef.current.togglePinSession(id) : Promise.resolve(),
      exportSessionMarkdown: (sessionId: string) =>
        storeRef.current.exportSessionMarkdown ? storeRef.current.exportSessionMarkdown(sessionId) : Promise.resolve(),
      exportSession: (sessionId: string, action: SessionExportAction) =>
        storeRef.current.exportSession
          ? storeRef.current.exportSession(sessionId, action)
          : storeRef.current.exportSessionMarkdown
            ? storeRef.current.exportSessionMarkdown(sessionId)
            : Promise.resolve(),
      deleteSession: (id: string, opts?: { silent?: boolean }) =>
        storeRef.current.deleteSession ? storeRef.current.deleteSession(id, opts) : Promise.resolve(false),
      refreshBootstrap: () =>
        storeRef.current.refreshBootstrap ? storeRef.current.refreshBootstrap() : Promise.resolve(),
      jumpToSessionEntry: (sessionId: string, entryId?: string, query?: string) =>
        storeRef.current.jumpToSessionEntry
          ? storeRef.current.jumpToSessionEntry(sessionId, entryId, query)
          : (storeRef.current.selectSession?.(sessionId), Promise.resolve()),
    }),
    [],
  );

  const hubActions = useMemo(
    () => ({
      warmRemoteSession: (runnerId: string, hubSessionId: string) =>
        agentHubRef.current.warmRemoteSession?.(runnerId, hubSessionId),
      selectRemoteSession: (runnerId: string, hubSessionId: string) =>
        agentHubRef.current.selectRemoteSession?.(runnerId, hubSessionId),
      resumeCandidate: ((...args: Parameters<AgentHubGlobalStore['resumeCandidate']>) =>
        agentHubRef.current.resumeCandidate
          ? agentHubRef.current.resumeCandidate(...args)
          : Promise.resolve(null)) as AgentHubGlobalStore['resumeCandidate'],
      refreshSnapshot: ((...args: Parameters<AgentHubGlobalStore['refreshSnapshot']>) =>
        agentHubRef.current.refreshSnapshot
          ? agentHubRef.current.refreshSnapshot(...args)
          : Promise.resolve()) as AgentHubGlobalStore['refreshSnapshot'],
      clearRemoteTarget: () => agentHubRef.current.clearRemoteTarget?.(),
      getActiveRemoteExportContext: () => ({
        activeTarget: agentHubRef.current.activeTarget ?? null,
        activeItems: agentHubRef.current.activeItems ?? [],
        activePlanSteps: agentHubRef.current.activePlanSteps ?? [],
      }),
    }),
    [],
  );

  const sessions = store.sessions ?? EMPTY_SESSIONS;
  const sessionGroups = store.settings?.sessionGroups ?? EMPTY_SESSION_GROUPS;
  const sessionsUnavailable = store.sessionsUnavailable;
  const activeSessionId = store.activeSessionId ?? '';
  const sessionFilter = store.sessionFilter ?? 'all';
  const sessionSearchQuery = store.sessionSearchQuery ?? '';
  const gatewayBaseUrl = store.gatewayBaseUrl;
  const hostPlatform = store.hostCapabilities?.platform;
  const connectionMode = store.connectionMode ?? 'browser-local';
  const streamingSessionId = store.streamingRun?.sessionId;
  const streamingActivity = runningActivity(store.streamingRun?.activeTools);
  const pendingApproval = store.pendingApproval ?? null;
  const pendingApprovals = store.pendingApprovals ?? EMPTY_APPROVALS;
  const searchJumpEntryId = store.searchJumpTarget?.entryId;
  const hasJumpToSessionEntry = typeof store.jumpToSessionEntry === 'function';

  const productSlice = useMemo<SidebarProductSlice>(
    () => ({
      sessions,
      sessionGroups,
      sessionsUnavailable,
      activeSessionId,
      sessionFilter,
      sessionSearchQuery,
      gatewayBaseUrl,
      hostPlatform,
      connectionMode,
      streamingSessionId,
      streamingActivity,
      pendingApproval,
      pendingApprovals,
      searchJumpEntryId,
      hasJumpToSessionEntry,
      ...productActions,
    }),
    [
      sessions,
      sessionGroups,
      sessionsUnavailable,
      activeSessionId,
      sessionFilter,
      sessionSearchQuery,
      gatewayBaseUrl,
      hostPlatform,
      connectionMode,
      streamingSessionId,
      streamingActivity,
      pendingApproval,
      pendingApprovals,
      searchJumpEntryId,
      hasJumpToSessionEntry,
      productActions,
    ],
  );

  const endpointKey = agentHub.endpointKey;
  const loading = Boolean(agentHub.loading);
  const hydratingRunnerIds = agentHub.hydratingRunnerIds;
  const error = agentHub.error ?? '';
  const gatewayPhase = agentHub.gatewayPhase;
  const runners = agentHub.runners ?? EMPTY_REMOTE_RUNNERS;
  const verifiedLocalRunnerId = agentHub.verifiedLocalRunnerId ?? null;
  const remoteSessions = agentHub.sessions ?? EMPTY_REMOTE_SESSIONS;
  const activeTarget = agentHub.activeTarget ?? null;
  const activeActivity = runningActivity(agentHub.activeItems, agentHub.activeSession?.currentTurnId);
  const activeSessionProviderId = agentHub.activeSession?.providerSessionId;
  const activeSessionAgent = agentHub.activeSession?.agent;
  const streamConnected = agentHub.streamState === 'connected';
  const hasActiveRetry = agentHub.activeRetry?.sinceMs !== undefined;
  const allPendingApprovals = agentHub.allPendingApprovals ?? EMPTY_REMOTE_APPROVALS;
  const allPendingQuestions = agentHub.allPendingQuestions ?? EMPTY_REMOTE_QUESTIONS;
  const pendingCountForSession = agentHub.pendingCountForSession ?? ZERO_PENDING;

  const agentHubSlice = useMemo<SidebarAgentHubSlice>(
    () => ({
      endpointKey,
      loading,
      hydratingRunnerIds,
      error,
      gatewayPhase,
      runners,
      verifiedLocalRunnerId,
      sessions: remoteSessions,
      activeTarget,
      activeActivity,
      activeSessionProviderId,
      activeSessionAgent,
      streamConnected,
      hasActiveRetry,
      allPendingApprovals,
      allPendingQuestions,
      pendingCountForSession,
      ...hubActions,
    }),
    [
      endpointKey,
      loading,
      hydratingRunnerIds,
      error,
      gatewayPhase,
      runners,
      verifiedLocalRunnerId,
      remoteSessions,
      activeTarget,
      activeActivity,
      activeSessionProviderId,
      activeSessionAgent,
      streamConnected,
      hasActiveRetry,
      allPendingApprovals,
      allPendingQuestions,
      pendingCountForSession,
      hubActions,
    ],
  );

  return { productSlice, agentHubSlice };
}
