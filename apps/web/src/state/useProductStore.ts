/**
 * Osmat v2.1.1 Production React Store (`useProductStore.ts`).
 * - Conversation-first workflow: zero-modal New Session, inline Agent / Workspace / Strength Profile selection
 * - Embedded AgentHub CLI process manager (`spawn`, `interrupt`, `release`, `detach`, `release-idle`)
 * - Collapsible Right Context Sidebar (`Overview`, `Review`, `Files`, `Terminal`, `Prompts`, `Devices`, `Processes`)
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import type {
  CompiledSystemPrompt, ExecutionPlane, FileCheckpointRecord,
  HarnessMode, ModelDescriptor, ModelStrengthProfile,
  PersistentChatSession, ProductHostCapabilities, WireImageAttachment,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, BootstrapRefreshResult, ComposerImageAttachment, ConnectionRuntimeMode, MainPageId,
  OsmatHomeMetadata, OsmatProductStore, ProductEffortLevel, ProductSettingsPatch, ProductSettingsState,
  QueuedFollowUpItem, QuotedSnippet, ScopedQueuedPrompt, SessionFilterKind,
} from '../types/product';
import {
  appendQueuedItemToRecord, buildLiveRunPlaceholderSession, clearScopedItemsInRecord, clearSessionQueueInRecord,
  createQueuedFollowUpItem, mergeLoadedSessionIntoList, removeQueuedItemFromRecord,
  resolveAttachmentScopeKey,
} from './productSessionTree';
import { useSessionSearchJump } from './useSessionSearchJump';
import { getBootstrapSwrScopeEpoch, resolveBootstrapSwrScopeKey } from './productAndroidBridge';
import { resetActiveConnectionInfo } from './productBootstrapConn';
import {
  DEFAULT_BUILTIN_AGENTS, DEFAULT_HOST_CAPABILITIES, DEFAULT_PRODUCT_SETTINGS,
  fetchProductBootstrap, fetchProductSession, getActiveConnectionInfo,
  getStoredGatewayBaseUrl, readCachedProductBootstrap, resolveHubApiUrl,
  rollbackProductCheckpoint, sortSessionsList,
  updateProductSession, updateProductSettings,
} from './productApiClient';
import { useCompiledPromptSync } from './useCompiledPromptSync';
import { fetchActiveProductRuns, getStandaloneMemoryStore, getStandaloneSkillsRegistry } from './productSseClient';
import { captureGatewayScopeGuard, resetStateForGatewaySwitch } from './productGatewaySwitch';
import { useProductRunActions, type SendPromptOptions } from './productRunActions';
import { useProductSessionActions } from './useProductSessionActions';
import {
  applyBootstrapModelReconciliation, applySelectedAgentChange, localComposerDefaults, readLocalMode,
  rememberLocalMode, rememberLocalModel, resolveRestoredSessionModelAndEffort, resolveSelectedModelEffort,
} from './composerPreferences';
import { clearSessionRunUsage, lastUsageBySession, getComposerText, setComposerTextValue } from './ephemeralStores';
import {
  mergeBootstrapSessionsPreservingEntries, pruneCachedSessionEntries, recordHydratedSession,
  registerWakeFreshnessListeners, resolveActiveQueuedPrompt, resolveBootstrapLocalSession,
  useDesktopLocalHubWakeup, useProductLayoutState, useProductStoreAux, useProductToasts,
} from './useProductStoreAux';
import { pollActiveRunsApprovals, useBackgroundApprovalRefresh, useNativeApprovalState } from './nativeApprovalStore';
import { applyConfirmedSessionPatch, createSessionPatchSequence, isHydratedEntriesStale, shouldReloadActiveSessionAfterBootstrap, type SessionPatchSequence } from './sessionPatchMerge';
import { isPlatformGatewayBuild } from '../lib/platformGateway';

export { resolveActiveQueuedPrompt };

export function resolveInitialProductBootDefaults(): {
  connectionMode: ConnectionRuntimeMode;
  connectionLabel: string;
  settings: ProductSettingsState;
} {
  if (!isPlatformGatewayBuild()) {
    return { connectionMode: 'browser-local', connectionLabel: '正在连接服务…', settings: DEFAULT_PRODUCT_SETTINGS };
  }
  const origin = typeof window !== 'undefined' ? (window.location?.origin ?? '') : '';
  return {
    connectionMode: 'platform-gateway',
    connectionLabel: '云端网关已连接',
    settings: { ...DEFAULT_PRODUCT_SETTINGS, agentHubBaseUrl: origin, hasAgentHubAuth: true },
  };
}

export function useProductStore(options?: {
  onOpenModelSettings?: () => void;
  initialLocalSessionId?: string | null;
}): OsmatProductStore {
  const [activePageState, setActivePageState] = useState<MainPageId>('chat');
  const {
    sidebarCollapsed, toggleSidebarCollapsed, sidebarWidth, setSidebarWidth,
    rightSidebarOpen, setRightSidebarOpen, rightSidebarWidth, setRightSidebarWidth,
    rightSidebarTab, setRightSidebarTab, openContextSidebar,
  } = useProductLayoutState();
  const [modals, setModals] = useState({ drawer: false, palette: false, checkpoints: false, settings: false, launch: false, find: false });
  const [findInChatQuery, setFindInChatQuery] = useState<string>('');

  const setDrawerOpen = useCallback((open: boolean) => setModals((m) => ({ ...m, drawer: open })), []);
  const setCommandPaletteOpen = useCallback((open: boolean) => setModals((m) => ({ ...m, palette: open })), []);
  const setCheckpointsModalOpen = useCallback((open: boolean) => setModals((m) => ({ ...m, checkpoints: open })), []);
  const setSettingsOpen = useCallback((open: boolean) => setModals((m) => ({ ...m, settings: open })), []);
  const setLaunchModalOpen = useCallback((open: boolean) => setModals((m) => ({ ...m, launch: open })), []);
  const setFindInChatOpen = useCallback((open: boolean) => {
    if (!open) setFindInChatQuery('');
    setModals(m => m.find === open ? m : { ...m, find: open });
  }, []);

  // Route legacy page switches (`prompts` / `devices`; retired `terminal` -> `overview`) into the Right Context Sidebar
  const setActivePage = useCallback((page: MainPageId) => {
    if (page === 'chat') {
      setActivePageState('chat');
      return;
    }
    setActivePageState('chat');
    setRightSidebarTab(page === 'terminal' ? 'overview' : page);
    setRightSidebarOpen(true);
  }, [setRightSidebarOpen]);

  const initialBootCacheRef = useRef<ReturnType<typeof readCachedProductBootstrap> | undefined>(undefined);
  if (initialBootCacheRef.current === undefined) {
    initialBootCacheRef.current = readCachedProductBootstrap();
  }
  const initialBoot = initialBootCacheRef.current;
  const initialDefaultsRef = useRef<ReturnType<typeof resolveInitialProductBootDefaults> | null>(null);
  if (!initialBoot && !initialDefaultsRef.current) {
    initialDefaultsRef.current = resolveInitialProductBootDefaults();
  }
  const initialDefaults = initialDefaultsRef.current;
  const [initialComposer] = useState(() => initialBoot && localComposerDefaults(initialBoot));

  const [serverVersion, setServerVersion] = useState<string>(initialBoot?.serverVersion ?? '');
  const [connectionMode, setConnectionMode] = useState<ConnectionRuntimeMode>(initialBoot?.connectionMode ?? initialDefaults!.connectionMode);
  const [connectionLabel, setConnectionLabel] = useState<string>(initialBoot?.connectionLabel ?? initialDefaults!.connectionLabel);
  const [gatewayBaseUrl, setGatewayBaseUrl] = useState<string>(getStoredGatewayBaseUrl);
  const [hostCapabilities, setHostCapabilities] = useState<ProductHostCapabilities>(initialBoot?.hostCapabilities ?? DEFAULT_HOST_CAPABILITIES);
  const [osmatHome, setOsmatHome] = useState<OsmatHomeMetadata | null>(initialBoot?.osmatHome ?? null);
  const [models, setModels] = useState<ModelDescriptor[]>(initialBoot?.models ?? []);
  const [magpieConnected, setMagpieConnected] = useState<boolean>(initialBoot?.magpieConnected ?? false);
  const [bootstrapped, setBootstrapped] = useState<boolean>(false);
  const [selectedAgentId, setSelectedAgentIdState] = useState(initialComposer?.agentId ?? 'osmat');
  const [selectedWorkspacePath, setSelectedWorkspacePathState] = useState(initialComposer?.workspacePath ?? '');

  const [sessions, setSessions] = useState<PersistentChatSession[]>(initialBoot?.sessions ?? []);
  // Until the first live list arrives, cached sessions are for display only.
  const [sessionsUnavailable, setSessionsUnavailable] = useState<boolean>();
  const [history, setHistoryState] = useState<{ id: string; state: 'loading' | 'failed' } | null>(null);
  const historyRef = useRef<{ id: string; state: 'loading' | 'failed' } | null>(null);
  const setHistory = useCallback<Dispatch<SetStateAction<{ id: string; state: 'loading' | 'failed' } | null>>>((next) => {
    const resolved = typeof next === 'function' ? next(historyRef.current) : next;
    historyRef.current = resolved;
    setHistoryState(resolved);
  }, []);
  const initialLocalSessionId = options?.initialLocalSessionId?.trim() || null;
  const [activeSessionId, setActiveSessionIdState] = useState<string>('');
  const [pendingRestoreSessionId, setPendingRestoreSessionIdState] = useState<string | null>(initialLocalSessionId);
  const [sessionFilter, setSessionFilter] = useState<SessionFilterKind>('all');
  const [sessionSearchQuery, setSessionSearchQuery] = useState<string>('');
  const [settings, setSettings] = useState<ProductSettingsState>(initialBoot?.settings ?? initialDefaults!.settings);
  const [selectedModelId, setSelectedModelIdState] = useState(initialComposer?.modelId ?? DEFAULT_PRODUCT_SETTINGS.defaultModelId);
  const [strengthProfile, setStrengthProfileState] = useState<ModelStrengthProfile>(initialComposer?.strengthProfile ?? 'auto');
  const [harnessMode, setHarnessModeState] = useState<HarnessMode>(initialComposer?.harnessMode ?? DEFAULT_PRODUCT_SETTINGS.defaultHarnessMode);
  const [executionPlane, setExecutionPlaneState] = useState<ExecutionPlane>(DEFAULT_PRODUCT_SETTINGS.defaultExecutionPlane);
  const [effortLevel, setEffortLevelState] = useState<ProductEffortLevel>(initialComposer?.effort ?? '');
  const restoreComposer = useCallback((next: ReturnType<typeof localComposerDefaults>) => {
    setSelectedAgentIdState(next.agentId);
    setSelectedModelIdState(next.modelId);
    setEffortLevelState(next.effort);
    setHarnessModeState(next.harnessMode);
    setStrengthProfileState(next.strengthProfile);
  }, []);
  const [quotesByScope, setQuotesByScope] = useState<Record<string, QuotedSnippet[]>>({});
  const [imagesByScope, setImagesByScope] = useState<Record<string, ComposerImageAttachment[]>>({});
  const [streamingRun, setStreamingRun] = useState<ActiveStreamingRun | null>(null);
  const [lastRunAborted, setLastRunAborted] = useState<boolean>(false);
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedFollowUpItem[]>>({});
  const {
    pendingApprovals, pendingApproval, setPendingApprovals, clearAllApprovals, clearSessionApproval,
    approvalSnapshotRef, submittingApprovalIdsRef,
  } = useNativeApprovalState(activeSessionId);
  const [checkpoints, setCheckpoints] = useState<FileCheckpointRecord[]>([]);
  const [bootstrapSeq, setBootstrapSeq] = useState<number>(0);
  const { toasts, pushToast, dismissToast, pauseToast, resumeToast } = useProductToasts();

  const onOpenModelSettingsRef = useRef(options?.onOpenModelSettings);
  onOpenModelSettingsRef.current = options?.onOpenModelSettings;
  const openModelSettings = useCallback(() => {
    if (onOpenModelSettingsRef.current) onOpenModelSettingsRef.current();
    else setSettingsOpen(true);
  }, [setSettingsOpen]);
  const activeSessionIdRef = useRef<string>('');
  const pendingRestoreSessionIdRef = useRef<string | null>(initialLocalSessionId);
  const sessionsRef = useRef<PersistentChatSession[]>([]);
  const streamingRunRef = useRef<ActiveStreamingRun | null>(null);
  const queuedBySessionRef = useRef<Record<string, QueuedFollowUpItem[]>>({});
  const quotesByScopeRef = useRef<Record<string, QuotedSnippet[]>>({});
  const imagesByScopeRef = useRef<Record<string, ComposerImageAttachment[]>>({});
  const runAbortRef = useRef<AbortController | null>(null);
  const manualAbortedRef = useRef<boolean>(false);
  const startingRunRef = useRef<boolean>(false);
  const runEpochRef = useRef<number>(0);
  const activeRunSettledRef = useRef<Promise<void> | null>(null);
  const deletedSessionIdsRef = useRef<Set<string>>(new Set());
  const bootstrappedOnceRef = useRef<boolean>(false);
  const selectSessionSeqRef = useRef<number>(0);
  const gatewayScopeSeqRef = useRef<number>(0);
  const bootstrapSeqRef = useRef<number>(0);
  const sessionPatchSeqRef = useRef<SessionPatchSequence>(createSessionPatchSequence());
  const settingsRef = useRef<ProductSettingsState>(settings);
  const workspaceExplicitlyClearedRef = useRef<boolean>(false);
  const sendPromptRef = useRef<
    (overrideText?: string, targetSessionId?: string, opts?: SendPromptOptions) => Promise<boolean>
  >(async () => false);
  const reattachActiveSessionRunRef = useRef<(sessionId: string) => Promise<boolean>>(async () => false);
  const refreshCompiledPromptRef = useRef<(invalidate?: boolean, overrideLeafId?: string | null) => Promise<void>>(async () => {});
  const setCompiledPromptRef = useRef<Dispatch<SetStateAction<CompiledSystemPrompt | null>>>(() => {});
  const resetCompiledPromptRef = useRef<() => void>(() => {});
  const setCompiledPromptProxy = useCallback<Dispatch<SetStateAction<CompiledSystemPrompt | null>>>((next) => {
    setCompiledPromptRef.current(next);
  }, []);
  const composerRef = useRef({ agentId: selectedAgentId, modelId: selectedModelId, effort: effortLevel, models });

  composerRef.current = { agentId: selectedAgentId, modelId: selectedModelId, effort: effortLevel, models };
  sessionsRef.current = sessions;
  settingsRef.current = settings;
  quotesByScopeRef.current = quotesByScope;
  imagesByScopeRef.current = imagesByScope;
  queuedBySessionRef.current = queuedBySession;
  const setPendingRestoreSessionId = useCallback((id: string | null) => {
    const next = id?.trim() || null;
    pendingRestoreSessionIdRef.current = next;
    setPendingRestoreSessionIdState(next);
  }, []);
  const setActiveSessionId = useCallback((id: string) => {
    const changed = activeSessionIdRef.current !== id;
    activeSessionIdRef.current = id;
    setActiveSessionIdState(id);
    if (changed) resetCompiledPromptRef.current();
    if (pendingRestoreSessionIdRef.current !== null) setPendingRestoreSessionId(null);
  }, [setPendingRestoreSessionId]);
  useEffect(() => () => { runAbortRef.current?.abort(); }, []);

  const activeAttachmentScope = resolveAttachmentScopeKey(activeSessionId);
  const quotes = useMemo(() => quotesByScope[activeAttachmentScope] ?? [], [quotesByScope, activeAttachmentScope]);
  const attachedImages = useMemo(() => imagesByScope[activeAttachmentScope] ?? [], [imagesByScope, activeAttachmentScope]);

  const addQuote = useCallback((label: string, text: string) => {
    const clean = text.trim();
    if (!clean || deletedSessionIdsRef.current.has(activeAttachmentScope)) return;
    const scope = activeAttachmentScope;
    const nextItem: QuotedSnippet = { id: `qt_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, label: label.trim() || '引用片段', text: clean };
    setQuotesByScope((prev) => ({ ...prev, [scope]: [...(prev[scope] ?? []), nextItem] }));
  }, [activeAttachmentScope]);
  const removeQuote = useCallback((id: string) => {
    const scope = resolveAttachmentScopeKey(activeSessionIdRef.current);
    setQuotesByScope((prev) => ({ ...prev, [scope]: (prev[scope] ?? []).filter((q) => q.id !== id) }));
  }, []);
  const clearQuotes = useCallback((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId ?? activeSessionIdRef.current);
    setQuotesByScope((prev) => clearScopedItemsInRecord(prev, scope, onlyIds));
  }, []);
  const addImageAttachments = useCallback((images: ComposerImageAttachment[]) => {
    if (!images.length || deletedSessionIdsRef.current.has(activeAttachmentScope)) return;
    const scope = activeAttachmentScope;
    setImagesByScope((prev) => ({ ...prev, [scope]: [...(prev[scope] ?? []), ...images] }));
  }, [activeAttachmentScope]);
  const removeImageAttachment = useCallback((id: string) => {
    const scope = activeAttachmentScope;
    setImagesByScope((prev) => ({ ...prev, [scope]: (prev[scope] ?? []).filter((img) => img.id !== id) }));
  }, [activeAttachmentScope]);
  const clearImageAttachments = useCallback((scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId ?? activeSessionIdRef.current);
    setImagesByScope((prev) => clearScopedItemsInRecord(prev, scope, onlyIds));
  }, []);

  const {
    agents: rawAgents, setAgents, workspaces, setWorkspaces, switchSessionBranchLeaf,
    refreshAgentHub, selectWorkspacePath, refreshWorkspaceGit, browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile,
    memory, setMemory, mutateMemory, skills, setSkills, skillsSyncSeqRef, connectionModeRef, reconcileSkills, toggleSkill, createSkill, patchSkill, deleteSkill,
    commands, refreshCommands, createCommand, patchCommand, deleteCommand,
    terminalEngine, setTerminalEngine, terminalCwd, setTerminalCwd, terminalBusy, terminalHistory,
    commandHistoryRing, execTerminalCommand, cancelTerminalCommand, clearTerminalHistory, sendTerminalToChat,
    androidStatus, setAndroidStatus, applyShizukuSnapshot, refreshAndroidStatus, invokeShizukuAction, invokeTermuxAction, invokeMediaAction,
  } = useProductStoreAux({
    connectionMode, bootstrapSeq, selectedWorkspacePath, setSelectedWorkspacePathState, workspaceExplicitlyClearedRef,
    setSessions, activeSessionIdRef, gatewayScopeSeqRef, sessionPatchSeqRef, setCompiledPrompt: setCompiledPromptProxy, refreshCompiledPromptRef, setHostCapabilities, addQuote, pushToast,
  });
  const agents = rawAgents.length > 0 ? rawAgents : DEFAULT_BUILTIN_AGENTS;
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  useEffect(() => {
    if (activeSessionId) return;
    const mode = readLocalMode(selectedAgentId, selectedWorkspacePath, settings.defaultHarnessMode);
    setHarnessModeState(mode.harnessMode);
    setStrengthProfileState(mode.strengthProfile);
  }, [activeSessionId, selectedAgentId, selectedWorkspacePath, settings.defaultHarnessMode]);

  const selectSessionAbortRef = useRef<AbortController | null>(null);
  const hydratedSessionLruRef = useRef<string[]>([]);
  const loadHistory = useCallback(async (id: string): Promise<PersistentChatSession | null> => {
    const seq = ++selectSessionSeqRef.current;
    selectSessionAbortRef.current?.abort();
    const ctrl = new AbortController();
    selectSessionAbortRef.current = ctrl;
    setHistory({ id, state: 'loading' });
    const before = sessionsRef.current.find(s => s.sessionId === id);
    const fresh = await fetchProductSession(id, ctrl.signal).catch(() => null);
    if (seq !== selectSessionSeqRef.current || activeSessionIdRef.current !== id || deletedSessionIdsRef.current.has(id)) return null;
    if (!fresh || fresh.sessionId !== id || !Array.isArray(fresh.entries)) {
      setHistory({ id, state: 'failed' });
      return null;
    }
    setHistory(null);
    recordHydratedSession(hydratedSessionLruRef.current, id);
    const live = streamingRunRef.current?.sessionId === id ? liveEntriesRef.current : null;
    const resolvedSession = mergeLoadedSessionIntoList(sessionsRef.current, fresh, before, live, isHydratedEntriesStale).resolved;
    setSessions(previous => {
      const merged = mergeLoadedSessionIntoList(previous, fresh, before, live, isHydratedEntriesStale);
      return pruneCachedSessionEntries(hydratedSessionLruRef.current, sortSessionsList(merged.sessions), id, streamingRunRef.current?.sessionId ?? null, getActiveConnectionInfo().mode !== 'browser-local');
    });
    return resolvedSession;
  }, []);

  const syncActiveSessionConfig = useCallback((patch: Partial<Pick<PersistentChatSession, 'modelId' | 'effort' | 'agentId' | 'strengthProfile' | 'harnessMode' | 'executionPlane'>>) => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const token = sessionPatchSeqRef.current.next(sid);
    setSessions((prev) => prev.map((s) => (s.sessionId === sid ? { ...s, ...patch } : s)));
    void updateProductSession(sid, patch)
      .then((updated) => {
        if (!updated || !scopeGuard.isCurrent() || !sessionPatchSeqRef.current.isCurrent(sid, token)) return;
        setSessions((prev) => applyConfirmedSessionPatch(prev, sid, updated));
      })
      .catch(() => {});
  }, []);

  const applyRestoredSessionConfig = useCallback((s: PersistentChatSession, trackClearedWorkspace = false) => {
    const { modelId: nextModelId, effort: nextEffort, shouldUpdateSelectedModel } = resolveRestoredSessionModelAndEffort({
      models: composerRef.current.models,
      sessionModelId: s.modelId,
      sessionEffort: s.effort ?? '',
      currentModelId: composerRef.current.modelId,
      defaultModelId: settingsRef.current.defaultModelId,
      trackClearedWorkspace,
    });
    const nextAgentId = s.agentId || 'osmat';
    Object.assign(composerRef.current, { agentId: nextAgentId, modelId: nextModelId, effort: nextEffort });
    if (shouldUpdateSelectedModel) setSelectedModelIdState(nextModelId);
    setEffortLevelState(nextEffort);
    setHarnessModeState(s.harnessMode);
    setExecutionPlaneState(s.executionPlane);
    setSelectedAgentIdState(nextAgentId);
    setStrengthProfileState(s.strengthProfile ?? 'auto');
    if (s.workspacePath) {
      if (trackClearedWorkspace) workspaceExplicitlyClearedRef.current = false;
      setSelectedWorkspacePathState(s.workspacePath);
      setTerminalCwd(s.workspacePath);
    } else if (trackClearedWorkspace && s.workspaceLabel === '') {
      workspaceExplicitlyClearedRef.current = true;
      setSelectedWorkspacePathState('');
    }
  }, [setTerminalCwd]);

  const refreshBootstrap = useCallback(async (): Promise<BootstrapRefreshResult> => {
    const seq = ++bootstrapSeqRef.current;
    const requestScope = resolveBootstrapSwrScopeKey();
    const requestEpoch = getBootstrapSwrScopeEpoch();
    const startSkillsSeq = skillsSyncSeqRef.current;
    const startConnectionMode = connectionModeRef.current;
    const isCurrentBootstrap = () =>
      seq === bootstrapSeqRef.current
      && resolveBootstrapSwrScopeKey() === requestScope
      && getBootstrapSwrScopeEpoch() === requestEpoch;
    try {
      const boot = await fetchProductBootstrap();
      if (!isCurrentBootstrap()) return { ok: false, models: [] };
    setServerVersion(boot.serverVersion);
    connectionModeRef.current = boot.connectionMode;
    setConnectionMode(boot.connectionMode); setConnectionLabel(boot.connectionLabel);
    const currentActiveId = activeSessionIdRef.current;
    const beforeActive = currentActiveId ? sessionsRef.current.find((s) => s.sessionId === currentActiveId) : undefined;
    setSessionsUnavailable(Boolean(boot.sessionsUnavailable));
    if (!boot.sessionsUnavailable) {
      setSessions((prev) => mergeBootstrapSessionsPreservingEntries(prev, boot.sessions, {
        preserveEntriesSessionId: currentActiveId || undefined,
        streamingSessionId: streamingRunRef.current?.sessionId,
        deletedSessionIds: deletedSessionIdsRef.current,
      }));
    }
    setMemory(boot.memory);
    if (skillsSyncSeqRef.current === startSkillsSeq || boot.connectionMode !== startConnectionMode) {
      setSkills(reconcileSkills(boot.skills));
    }
    setBootstrapSeq((n) => n + 1);
    setCheckpoints(boot.checkpoints); setSettings(boot.settings); setHostCapabilities(boot.hostCapabilities);
    setOsmatHome(boot.osmatHome ?? null);
    const isTransientTimeout = boot.models.length === 0 && boot.discoveryErrorCode === 'UPSTREAM_TIMEOUT';
    const keepPriorCatalog = isTransientTimeout
      && composerRef.current.models.length > 0
      && boot.settings.upstreamBaseUrl === settingsRef.current.upstreamBaseUrl;
    const effectiveModels = keepPriorCatalog ? composerRef.current.models : boot.models;
    composerRef.current.models = effectiveModels;
    setModels(effectiveModels);
    if (!keepPriorCatalog) setMagpieConnected(boot.magpieConnected);
    setAndroidStatus(boot.androidStatus);
    setAgents(boot.agents); setWorkspaces(boot.workspaces);
    const defaults = localComposerDefaults(
      { ...boot, models: effectiveModels },
      undefined,
      undefined,
      { preserveOnEmptyCatalog: isTransientTimeout },
    );
    const defaultWs = defaults.workspacePath;
    if (defaultWs) setTerminalCwd(defaultWs);
    const firstBootstrap = !bootstrappedOnceRef.current;
    if (firstBootstrap) {
      bootstrappedOnceRef.current = true;
      setBootstrapped(true);
      composerRef.current = { ...composerRef.current, agentId: defaults.agentId, modelId: defaults.modelId, effort: defaults.effort };
      restoreComposer(defaults);
      setExecutionPlaneState(boot.settings.defaultExecutionPlane);
      setSelectedWorkspacePathState(defaultWs);
      if (boot.hostCapabilities.platform === 'android') setTerminalEngine('builtin-shell');
    } else {
      const activeId = activeSessionIdRef.current;
      const activeSess = activeId ? (sessionsRef.current.find((s) => s.sessionId === activeId) ?? null) : null;
      applyBootstrapModelReconciliation({
        models: effectiveModels,
        fallbackModelId: defaults.modelId,
        preserveOnEmptyCatalog: isTransientTimeout,
        composerRef,
        activeSessionId: activeId,
        activeSession: activeSess,
        lastUsageBySession,
        setSelectedModelIdState,
        setEffortLevelState,
        syncActiveSessionConfig,
      });
      if (defaultWs && !workspaceExplicitlyClearedRef.current) {
        setSelectedWorkspacePathState((prev) => prev || defaultWs);
      }
    }
    if (shouldReloadActiveSessionAfterBootstrap({
      activeSessionId: currentActiveId,
      sessionsUnavailable: boot.sessionsUnavailable,
      deletedSessionIds: deletedSessionIdsRef.current,
      streamingSessionId: streamingRunRef.current?.sessionId,
      startingRun: startingRunRef.current,
      historyFailed: historyRef.current?.id === currentActiveId && historyRef.current.state === 'failed',
      beforeActive,
      incomingActive: currentActiveId ? boot.sessions.find((s) => s.sessionId === currentActiveId) : undefined,
      currentActive: beforeActive,
    })) {
      void loadHistory(currentActiveId);
    } else if ((firstBootstrap || pendingRestoreSessionIdRef.current) && !currentActiveId) {
      try {
        const qSession = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('session')?.trim() : null;
        const resolved = resolveBootstrapLocalSession({
          sessions: boot.sessions,
          querySessionId: qSession,
          pendingSessionId: pendingRestoreSessionIdRef.current,
          deletedSessionIds: deletedSessionIdsRef.current,
          connectionMode: boot.connectionMode,
          sessionsUnavailable: boot.sessionsUnavailable,
        });
        if (resolved.session) {
          setActiveSessionId(resolved.session.sessionId);
          applyRestoredSessionConfig(resolved.session);
          if (resolved.session.entries.length === 0) void loadHistory(resolved.session.sessionId);
        } else {
          if (!resolved.keepPending && pendingRestoreSessionIdRef.current !== null) setPendingRestoreSessionId(null);
          if (firstBootstrap && (boot.connectionMode === 'android-standalone' || boot.connectionMode === 'server-hub')) {
            const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
            void fetchActiveProductRuns(base).then((runs) => {
              if (!isCurrentBootstrap()) return;
              const live = runs.find((r) => !r.finished && r.sessionId);
              if (!live || activeSessionIdRef.current || deletedSessionIdsRef.current.has(live.sessionId)) return;
              const liveSession = sessionsRef.current.find((s) => s.sessionId === live.sessionId)
                ?? boot.sessions.find((s) => s.sessionId === live.sessionId);
              if (!liveSession) {
                const placeholder = buildLiveRunPlaceholderSession(live, {
                  modelId: boot.settings.defaultModelId || boot.models[0]?.id || '',
                  harnessMode: boot.settings.defaultHarnessMode,
                  executionPlane: boot.settings.defaultExecutionPlane,
                });
                setSessions((prev) => (prev.some((s) => s.sessionId === live.sessionId) ? prev : sortSessionsList([placeholder, ...prev])));
                setEffortLevelState('');
              } else {
                applyRestoredSessionConfig(liveSession);
              }
              setActiveSessionId(live.sessionId);
              if (!liveSession?.entries.length) void loadHistory(live.sessionId);
            });
          }
        }
      } catch { /* ignore */ }
    }
    return { ok: true, models: effectiveModels };
    } catch (err) {
      if (!isCurrentBootstrap()) return { ok: false, models: [] };
      console.warn('[osmat] Failed to refresh bootstrap:', err);
      resetActiveConnectionInfo();
      setConnectionMode('browser-local');
      setConnectionLabel('未连接本机服务');
      if (!bootstrappedOnceRef.current) {
        bootstrappedOnceRef.current = true;
        setBootstrapped(true);
      }
      pushToast(getActiveStoreMessages().toastBootstrapFallbackLocal);
      return { ok: false, models: [] };
    }
  }, [applyRestoredSessionConfig, connectionModeRef, loadHistory, pushToast, reconcileSkills, restoreComposer, setActiveSessionId, setPendingRestoreSessionId, skillsSyncSeqRef, syncActiveSessionConfig]);
  useEffect(() => { void refreshBootstrap(); }, [refreshBootstrap]);
  useDesktopLocalHubWakeup(connectionMode, refreshBootstrap);

  const gatewayStandaloneLoadedRef = useRef<number>(-1);
  useEffect(() => {
    if (connectionMode !== 'platform-gateway' || !rightSidebarOpen || rightSidebarTab !== 'prompts') return;
    if (gatewayStandaloneLoadedRef.current === bootstrapSeq) return;
    gatewayStandaloneLoadedRef.current = bootstrapSeq;
    let cancelled = false;
    void Promise.all([getStandaloneMemoryStore(), getStandaloneSkillsRegistry()]).then(([mem, reg]) => {
      if (cancelled || connectionModeRef.current !== 'platform-gateway') return;
      setMemory(mem.getState());
      setSkills(reconcileSkills(reg.list()));
    });
    return () => { cancelled = true; };
  }, [connectionMode, rightSidebarOpen, rightSidebarTab, bootstrapSeq, connectionModeRef, reconcileSkills, setMemory, setSkills]);

  const activeSession = useMemo(() => sessions.find((s) => s.sessionId === activeSessionId) ?? null, [sessions, activeSessionId]);
  const { compiledPrompt, setCompiledPrompt, promptCompileSeqRef, refreshCompiledPrompt, resetCompiledPrompt } = useCompiledPromptSync({
    bootstrapped: bootstrapped && connectionMode !== 'platform-gateway', activeSessionId, activeLeafId: activeSession?.activeLeafId,
    isActiveSessionRunning: Boolean(activeSessionId && streamingRun?.sessionId === activeSessionId),
    sessionsRef,
    selectedModelId, strengthProfile, selectedWorkspacePath, harnessMode, executionPlane,
    startInstruction: settings.startInstruction, memory, skills, hostCapabilities, models,
    refreshCompiledPromptRef,
  });
  setCompiledPromptRef.current = setCompiledPrompt;
  resetCompiledPromptRef.current = resetCompiledPrompt;

  const applySessionSelection = useCallback((id: string) => {
    setActiveSessionId(id); setActivePageState('chat'); setDrawerOpen(false);
    const found = sessionsRef.current.find((s) => s.sessionId === id);
    if (found) applyRestoredSessionConfig(found, true);
  }, [applyRestoredSessionConfig, setActiveSessionId, setDrawerOpen]);

  const { searchJumpTarget, clearSearchJumpTarget, jumpToSessionEntry } = useSessionSearchJump({
    applySessionSelection, loadHistory, switchSessionBranchLeaf, sessionsRef, activeSessionIdRef, streamingRunRef,
  });

  const selectSession = useCallback((id: string) => {
    const alreadyActive = activeSessionIdRef.current === id;
    if (!alreadyActive) clearSearchJumpTarget();
    applySessionSelection(id);
    void loadHistory(id);
    if (alreadyActive) void reattachActiveSessionRunRef.current(id);
  }, [applySessionSelection, clearSearchJumpTarget, loadHistory]);

  const openWelcome = useCallback(() => {
    selectSessionSeqRef.current += 1;
    clearSearchJumpTarget();
    const defaults = localComposerDefaults({ agents, models, workspaces, hostCapabilities, settings });
    restoreComposer(defaults);
    setExecutionPlaneState(settings.defaultExecutionPlane);
    setSelectedWorkspacePathState(defaults.workspacePath);
    workspaceExplicitlyClearedRef.current = !defaults.workspacePath;
    if (defaults.workspacePath) setTerminalCwd(defaults.workspacePath);
    setActiveSessionId(''); setActivePageState('chat'); setDrawerOpen(false);
    // Only auto-focus on desktop pointer devices; never force the soft keyboard up on mobile New Chat.
    const isTouchOrNarrow =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(max-width: 700px), (pointer: coarse)').matches;
    if (!isTouchOrNarrow) {
      window.requestAnimationFrame(() => { document.getElementById('osmat-remote-prompt')?.focus(); });
    }
  }, [agents, models, workspaces, hostCapabilities, settings, restoreComposer, setActiveSessionId, setDrawerOpen]);

  const setEffortLevel = useCallback((effort: ProductEffortLevel) => {
    composerRef.current.effort = effort;
    setEffortLevelState(effort);
    rememberLocalModel(composerRef.current.agentId, composerRef.current.modelId, effort);
    syncActiveSessionConfig({ effort });
  }, [syncActiveSessionConfig]);
  const setSelectedModelId = useCallback((modelId: string) => {
    const { modelId: prevModelId, effort: prevEffort, models: curModels, agentId } = composerRef.current;
    const effort = resolveSelectedModelEffort(curModels, modelId, prevEffort);
    if (modelId !== prevModelId && activeSessionIdRef.current) {
      clearSessionRunUsage(activeSessionIdRef.current);
    }
    Object.assign(composerRef.current, { modelId, effort });
    rememberLocalModel(agentId, modelId, effort);
    setEffortLevelState(effort);
    setSelectedModelIdState(modelId);
    syncActiveSessionConfig({ modelId, effort });
  }, [syncActiveSessionConfig]);
  const setSelectedAgentId = useCallback((agentId: string) => {
    const next = applySelectedAgentChange({
      catalog: { agents, models, workspaces, hostCapabilities, settings },
      agentId,
      workspacePath: selectedWorkspacePath,
      composerRef,
      activeSessionId: activeSessionIdRef.current,
      lastUsageBySession,
      restoreComposer,
    });
    const { modelId, harnessMode, strengthProfile } = next;
    syncActiveSessionConfig({ agentId: next.agentId, modelId, effort: next.effort, harnessMode, strengthProfile });
  }, [agents, models, workspaces, hostCapabilities, settings, selectedWorkspacePath, restoreComposer, syncActiveSessionConfig]);
  const setStrengthProfile = useCallback((profile: ModelStrengthProfile) => {
    setStrengthProfileState(profile);
    const nextMode: HarnessMode = profile === 'strong-pi' ? 'pi-sovereign' : profile === 'weak-omo' ? 'omo-guarded' : 'auto';
    rememberLocalMode(selectedAgentId, selectedWorkspacePath, nextMode, profile);
    setHarnessModeState(nextMode);
    syncActiveSessionConfig({ strengthProfile: profile, harnessMode: nextMode });
  }, [selectedAgentId, selectedWorkspacePath, syncActiveSessionConfig]);
  const setHarnessMode = useCallback((mode: HarnessMode) => {
    setHarnessModeState(mode);
    setStrengthProfileState('auto');
    rememberLocalMode(selectedAgentId, selectedWorkspacePath, mode, 'auto');
    syncActiveSessionConfig({ harnessMode: mode, strengthProfile: 'auto' });
  }, [selectedAgentId, selectedWorkspacePath, syncActiveSessionConfig]);
  const setExecutionPlane = useCallback((plane: ExecutionPlane) => { setExecutionPlaneState(plane); syncActiveSessionConfig({ executionPlane: plane }); }, [syncActiveSessionConfig]);

  const queuedPrompts = useMemo(() => (activeSessionId ? (queuedBySession[activeSessionId] ?? []) : []), [queuedBySession, activeSessionId]);
  const queuedPromptEntry = useMemo<ScopedQueuedPrompt | null>(
    () => (queuedPrompts[0] ? { sessionId: queuedPrompts[0].sessionId, text: queuedPrompts[0].text } : null),
    [queuedPrompts],
  );
  const queuedPrompt = useMemo(() => resolveActiveQueuedPrompt(queuedPromptEntry, activeSessionId), [queuedPromptEntry, activeSessionId]);
  const enqueuePrompt = useCallback((text: string, targetSessionId?: string, images?: WireImageAttachment[]) => {
    const clean = text.trim();
    const sid = targetSessionId || activeSessionIdRef.current || streamingRunRef.current?.sessionId || '';
    if (!clean && (!images || images.length === 0)) {
      const next = clearSessionQueueInRecord(queuedBySessionRef.current, targetSessionId ? sid : (sid || undefined));
      queuedBySessionRef.current = next;
      setQueuedBySession(next);
      return;
    }
    if (!sid) return;
    const item = createQueuedFollowUpItem(sid, clean || '请分析附带的图片。', images);
    const next = appendQueuedItemToRecord(queuedBySessionRef.current, item);
    queuedBySessionRef.current = next;
    setQueuedBySession(next);
  }, []);
  const removeQueuedPrompt = useCallback((itemId: string) => {
    const { next } = removeQueuedItemFromRecord(queuedBySessionRef.current, itemId);
    queuedBySessionRef.current = next;
    setQueuedBySession(next);
  }, []);

  const {
    liveEntriesRef,
    sendPrompt,
    reattachActiveSessionRun,
    steerActiveRun,
    abortRun,
    resolvePendingApproval,
    regenerateFromEntry,
    editUserEntryAndRerun,
    retryLastTurn,
  } = useProductRunActions({
    connectionMode, settings, hostCapabilities, models, selectedWorkspacePath, selectedAgentId,
    strengthProfile, selectedModelId, harnessMode, executionPlane, effortLevel,
    quotesByScopeRef, imagesByScopeRef, clearQuotes, clearImageAttachments,
    pendingApproval, pendingApprovals, setPendingApprovals, approvalSnapshotRef, submittingApprovalIdsRef, setActivePageState,
    setSessions, setStreamingRun, setLastRunAborted, setQueuedBySession, setCheckpoints,
    setCompiledPrompt, setActiveSessionId, enqueuePrompt, removeQueuedPrompt, pushToast, refreshAgentHub,
    onOpenModelSettings: openModelSettings,
    refreshBootstrap, activeSessionIdRef, promptCompileSeqRef, sessionsRef, streamingRunRef, queuedBySessionRef,
    runAbortRef, manualAbortedRef, startingRunRef, runEpochRef, activeRunSettledRef,
    deletedSessionIdsRef, sendPromptRef, commandsRef,
  });

  const saveGatewayBaseUrl = useCallback(async (url: string) => {
    gatewayScopeSeqRef.current += 1;
    resetStateForGatewaySwitch({
      runEpochRef, runAbortRef, manualAbortedRef, setLastRunAborted, streamingRunRef, setStreamingRun,
      liveEntriesRef, activeRunSettledRef, queuedBySessionRef, setQueuedBySession, clearAllApprovals,
      submittingApprovalIdsRef, approvalSnapshotRef,
      selectSessionAbortRef, selectSessionSeqRef, promptCompileSeqRef, setActiveSessionId, sessionsRef,
      setSessions, setSessionsUnavailable, settingsRef, setSettings, setWorkspaces, setSelectedWorkspacePathState,
      workspaceExplicitlyClearedRef, setHistory, setCheckpoints, setMemory, setSkills, setModels, composerRef,
      imagesByScopeRef, setImagesByScope, quotesByScopeRef, setQuotesByScope, bootstrappedOnceRef,
      setSelectedAgentIdState, setSelectedModelIdState, setEffortLevelState, setHarnessModeState,
      setStrengthProfileState, setExecutionPlaneState,
      setOsmatHome, setCompiledPrompt, setServerVersion, setHostCapabilities, setMagpieConnected, setAgents,
      setAndroidStatus, hydratedSessionLruRef, deletedSessionIdsRef, setGatewayBaseUrl,
    }, url);
    await refreshBootstrap();
    const m = getActiveStoreMessages();
    pushToast(url.trim() ? m.toastGatewayUrlSaved : m.toastGatewayUrlReset);
  }, [clearAllApprovals, refreshBootstrap, pushToast, setActiveSessionId, setAgents, setAndroidStatus, setMemory, setSkills, setWorkspaces]);

  const promoteQueuedPromptToSteer = useCallback(async (itemId: string) => {
    const target = Object.values(queuedBySessionRef.current).flat().find((it) => it.id === itemId);
    if (!target || activeSessionIdRef.current !== target.sessionId) return;
    const running = streamingRunRef.current;
    if (!running) {
      await sendPromptRef.current(target.text, target.sessionId, { queuedId: itemId, images: target.images });
      return;
    }
    if (running.sessionId !== target.sessionId) return;
    await steerActiveRun(target.text, target.images, itemId);
  }, [steerActiveRun]);

  sendPromptRef.current = sendPrompt;
  reattachActiveSessionRunRef.current = reattachActiveSessionRun;

  useEffect(() => {
    if ((connectionMode !== 'server-hub' && connectionMode !== 'android-standalone') || !activeSessionId) return;
    void reattachActiveSessionRun(activeSessionId);
    if (connectionMode !== 'server-hub') return;
    // The hub also starts runs itself (schedules, team wake-ups); show them and keep a send from replacing them.
    const timer = window.setInterval(() => { if (!document.hidden) void reattachActiveSessionRun(activeSessionId); }, 4_000);
    return () => window.clearInterval(timer);
  }, [connectionMode, activeSessionId, reattachActiveSessionRun]);

  const refreshAllActiveRunApprovals = useCallback(() => pollActiveRunsApprovals({
    connectionMode, runEpochRef, streamingRunRef, deletedSessionIdsRef, approvalSnapshotRef, setPendingApprovals,
  }), [approvalSnapshotRef, connectionMode, setPendingApprovals]);

  useBackgroundApprovalRefresh(
    connectionMode === 'server-hub' || connectionMode === 'android-standalone',
    refreshAllActiveRunApprovals,
  );

  useEffect(() => registerWakeFreshnessListeners({
    connectionMode,
    bootstrapped,
    sessionsRef,
    activeSessionIdRef,
    streamingRunRef,
    startingRunRef,
    deletedSessionIdsRef,
    setSessions,
    reattachActiveSessionRun: (sid) => reattachActiveSessionRunRef.current(sid),
    loadHistory,
  }), [bootstrapped, connectionMode, loadHistory]);

  const {
    createNewSession,
    renameSession,
    togglePinSession,
    archiveSession,
    deleteSession,
    branchFromEntry,
    exportSessionMarkdown,
    exportSession,
  } = useProductSessionActions({
    connectionMode, selectedWorkspacePath, selectedAgentId, strengthProfile,
    selectedModelId, effortLevel, harnessMode, executionPlane,
    sessionsRef, activeSessionIdRef, pendingRestoreSessionIdRef, selectSessionSeqRef,
    gatewayScopeSeqRef, deletedSessionIdsRef, quotesByScopeRef, imagesByScopeRef,
    queuedBySessionRef, streamingRunRef, runAbortRef, manualAbortedRef, runEpochRef,
    activeRunSettledRef, sendPromptRef, setSessions, setActiveSessionId,
    setPendingRestoreSessionId, setActivePageState, setDrawerOpen, setQuotesByScope,
    setImagesByScope, setQueuedBySession, clearSessionApproval, setLastRunAborted,
    setStreamingRun, clearQuotes, clearImageAttachments, pushToast,
  });

  const rollbackCheckpoint = useCallback(async (checkpointId: string) => {
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const res = await rollbackProductCheckpoint(checkpointId);
    if (!scopeGuard.isCurrent()) return;
    const m = getActiveStoreMessages();
    if (!res.ok || !res.checkpoint) { pushToast(res.error ?? m.toastRollbackFailed); return; }
    setCheckpoints((prev) => prev.map((c) => (c.checkpointId === checkpointId ? res.checkpoint! : c)));
    pushToast(m.toastCheckpointRestored(res.checkpoint.filePath));
  }, [pushToast]);

  const updateSettings = useCallback(async (patch: ProductSettingsPatch): Promise<boolean> => {
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const outcome = await updateProductSettings(patch, settingsRef.current, scopeGuard.isCurrent);
    if (!scopeGuard.isCurrent()) return false;
    setSettings(outcome.settings);
    const m = getActiveStoreMessages();
    if (outcome.ok) {
      pushToast(m.toastSettingsSaved);
      return true;
    }
    pushToast(outcome.error ?? m.toastSettingsSaveFailed);
    return false;
  }, [pushToast]);

  const persistedLocalSessionId = activeSessionId || pendingRestoreSessionId || null;

  return useMemo<OsmatProductStore>(() => ({
    activePage: activePageState, setActivePage, sidebarCollapsed, toggleSidebarCollapsed, sidebarWidth, setSidebarWidth,
    drawerOpen: modals.drawer, setDrawerOpen, rightSidebarOpen, setRightSidebarOpen, rightSidebarWidth, setRightSidebarWidth, rightSidebarTab, setRightSidebarTab,
    openContextSidebar, commandPaletteOpen: modals.palette, setCommandPaletteOpen,
    checkpointsModalOpen: modals.checkpoints, setCheckpointsModalOpen, settingsOpen: modals.settings, setSettingsOpen,
    launchModalOpen: modals.launch, setLaunchModalOpen, findInChatOpen: modals.find, setFindInChatOpen,
    findInChatQuery, setFindInChatQuery, serverVersion, connectionMode, connectionLabel, gatewayBaseUrl, saveGatewayBaseUrl,
    hostCapabilities, osmatHome, models, magpieConnected, bootstrapped, refreshBootstrap, agents, selectedAgentId, setSelectedAgentId,
    workspaces, selectedWorkspacePath, selectWorkspacePath, refreshWorkspaceGit, browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile,
    refreshAgentHub,
    sessions, sessionsUnavailable, activeSessionId, persistedLocalSessionId, activeSession, sessionFilter, setSessionFilter, sessionSearchQuery,
    sessionHistory: history?.id === activeSessionId ? history.state : undefined,
    setSessionSearchQuery, selectSession, openWelcome, createNewSession, renameSession, togglePinSession,
    archiveSession, deleteSession, branchFromEntry, switchSessionBranchLeaf,
    searchJumpTarget, clearSearchJumpTarget, jumpToSessionEntry, exportSessionMarkdown, exportSession, selectedModelId, setSelectedModelId,
    strengthProfile, setStrengthProfile, harnessMode, setHarnessMode, executionPlane, setExecutionPlane,
    effortLevel, setEffortLevel,
    get composerText() { return getComposerText(); },
    setComposerText: setComposerTextValue,
    quotes, addQuote, removeQuote, clearQuotes,
    attachedImages, addImageAttachments, removeImageAttachment, clearImageAttachments,
    streamingRun, lastRunAborted, queuedPrompt, queuedPromptEntry, queuedPrompts, sendPrompt, steerActiveRun,
    enqueuePrompt, removeQueuedPrompt, promoteQueuedPromptToSteer, abortRun, pendingApproval, pendingApprovals,
    resolvePendingApproval, retryLastTurn, regenerateFromEntry, editUserEntryAndRerun, checkpoints, rollbackCheckpoint, settings, updateSettings, compiledPrompt,
    refreshCompiledPrompt, memory, mutateMemory, skills, toggleSkill, createSkill, patchSkill, deleteSkill,
    commands, refreshCommands, createCommand, patchCommand, deleteCommand,
    terminalEngine, setTerminalEngine, terminalCwd, terminalBusy, terminalHistory, commandHistoryRing,
    execTerminalCommand, cancelTerminalCommand, clearTerminalHistory, sendTerminalToChat, androidStatus, applyShizukuSnapshot, refreshAndroidStatus,
    invokeShizukuAction, invokeTermuxAction, invokeMediaAction, toasts, pushToast, dismissToast, pauseToast, resumeToast,
  }), [
    activePageState, setActivePage, sidebarCollapsed, toggleSidebarCollapsed, sidebarWidth, setSidebarWidth,
    modals.drawer, setDrawerOpen, rightSidebarOpen, setRightSidebarOpen, rightSidebarWidth, setRightSidebarWidth, rightSidebarTab, openContextSidebar,
    modals.palette, setCommandPaletteOpen, modals.checkpoints, setCheckpointsModalOpen, modals.settings, setSettingsOpen,
    modals.launch, setLaunchModalOpen, modals.find, setFindInChatOpen, findInChatQuery, serverVersion, connectionMode,
    connectionLabel, gatewayBaseUrl, saveGatewayBaseUrl, hostCapabilities, osmatHome, models, magpieConnected, bootstrapped, refreshBootstrap,
    agents, selectedAgentId, setSelectedAgentId, workspaces, selectedWorkspacePath, selectWorkspacePath, refreshWorkspaceGit,
    browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile, refreshAgentHub,
    sessions, sessionsUnavailable, activeSessionId, persistedLocalSessionId, activeSession, sessionFilter, history,
    sessionSearchQuery, selectSession, openWelcome, createNewSession, renameSession, togglePinSession, archiveSession,
    deleteSession, branchFromEntry, switchSessionBranchLeaf,
    searchJumpTarget, clearSearchJumpTarget, jumpToSessionEntry, exportSessionMarkdown, exportSession, selectedModelId, setSelectedModelId, strengthProfile,
    setStrengthProfile, harnessMode, setHarnessMode, executionPlane, setExecutionPlane, effortLevel,
    quotes, addQuote, removeQuote, clearQuotes, attachedImages, addImageAttachments, removeImageAttachment, clearImageAttachments,
    streamingRun, lastRunAborted, queuedPrompt, queuedPromptEntry, queuedPrompts,
    sendPrompt, steerActiveRun, enqueuePrompt, removeQueuedPrompt, promoteQueuedPromptToSteer, abortRun, pendingApproval, pendingApprovals, resolvePendingApproval,
    retryLastTurn, regenerateFromEntry, editUserEntryAndRerun, checkpoints,
    rollbackCheckpoint, settings, updateSettings, compiledPrompt, refreshCompiledPrompt, memory, mutateMemory, skills,
    toggleSkill, createSkill, patchSkill, deleteSkill, commands, refreshCommands, createCommand, patchCommand, deleteCommand, terminalEngine, terminalCwd, terminalBusy, terminalHistory,
    commandHistoryRing, execTerminalCommand, cancelTerminalCommand, clearTerminalHistory, sendTerminalToChat, androidStatus, applyShizukuSnapshot,
    refreshAndroidStatus, invokeShizukuAction, invokeTermuxAction, invokeMediaAction, toasts, pushToast, dismissToast, pauseToast, resumeToast,
  ]);
}
