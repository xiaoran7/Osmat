/**
 * Osmat v2.1.1 Production React Store (`useProductStore.ts`).
 * - Conversation-first workflow: zero-modal New Session, inline Agent / Workspace / Strength Profile selection
 * - Embedded AgentHub CLI process manager (`spawn`, `interrupt`, `release`, `detach`, `release-idle`)
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { getActiveStoreMessages, resolveActiveLocale } from '../i18n/storeToastMessages';
import {
  composeEffectiveSystemInstruction, resolveSessionAssistantInstruction,
  type CompiledSystemPrompt, type ExecutionPlane, type FileCheckpointRecord,
  type HarnessMode, type ModelDescriptor, type ModelGenerationParams, type ModelStrengthProfile, type PermissionPolicy,
  type PersistentChatSession, type ProductHostCapabilities, type WebSearchMode, type WireDocumentAttachment, type WireImageAttachment,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, BootstrapRefreshResult, ConnectionRuntimeMode, LastRunOutcome, MainPageId,
  OsmatHomeMetadata, OsmatProductStore, ProductEffortLevel, ProductSettingsPatch, ProductSettingsState,
  QueuedFollowUpItem, ScopedQueuedPrompt, SessionFilterKind, UseProductStoreOptions,
} from '../types/product';
import {
  appendQueuedItemToRecord, buildLiveRunPlaceholderSession, clearSessionQueueInRecord,
  createQueuedFollowUpItem, knownSessionEntryCount, removeQueuedItemFromRecord,
} from './productSessionTree';
import { useProductSessionPagination } from './productSessionPagination';
import { useSessionSearchJump } from './useSessionSearchJump';
import { getBootstrapSwrScopeEpoch, resolveBootstrapSwrScopeKey } from './productAndroidBridge';
import { resetActiveConnectionInfo } from './productBootstrapConn';
import {
  DEFAULT_BUILTIN_AGENTS, DEFAULT_HOST_CAPABILITIES, DEFAULT_PRODUCT_SETTINGS, fetchProductBootstrap,
  getActiveConnectionInfo, getStoredGatewayBaseUrl, readCachedProductBootstrap, resolveHubApiUrl,
  rollbackProductCheckpoint, sortSessionsList, updateProductSettings,
} from './productApiClient';
import { useCompiledPromptSync } from './useCompiledPromptSync';
import { fetchActiveProductRuns, getStandaloneMemoryStore, getStandaloneSkillsRegistry } from './productSseClient';
import { captureGatewayScopeGuard, resetStateForGatewaySwitch, subscribeGatewayBaseStorage } from './productGatewaySwitch';
import { useProductRunActions, type ReattachActiveSessionRunOptions, type SendPromptOptions } from './productRunActions';
import { useCompareRunActions } from './compareRunActions';
import { useActiveSessionConfig, useProductSessionActions } from './useProductSessionActions';
import { useScopedAttachments } from './useScopedAttachments';
import { useTurnRestoreActions } from './turnRestoreApi';
import {
  applyBootstrapModelReconciliation, applySelectedAgentChange, localComposerDefaults, readLocalMode,
  readLocalPermissionPolicy, readLocalWebSearchMode, rememberLocalMode, rememberLocalModel, rememberLocalPermissionPolicy, rememberLocalWebSearchMode, resolveBootstrapModelCatalog, resolveInitialCatalogSourceBaseUrl,
  createModelEffortMemory, resolveRestoredSessionModelAndEffort,
} from './composerPreferences';
import { lastUsageBySession, getComposerText, setComposerTextValue } from './ephemeralStores';
import { prepareLocalQueuedEdit } from '../lib/composerQueueEdit';
import {
  mergeBootstrapSessionsPreservingEntries, registerWakeFreshnessListeners, resolveActiveQueuedPrompt,
  resolveBootstrapLocalSession, resolveInitialProductBootDefaults, shouldApplyBootstrapSkills, useDesktopLocalHubWakeup,
  useProductLayoutState, useProductStoreAux, useProductToasts,
} from './useProductStoreAux';
import { handoffActiveRunsSnapshot, pollActiveRunsApprovals, useBackgroundApprovalRefresh, useNativeApprovalState } from './nativeApprovalStore';
import { createSessionPatchSequence, shouldReloadActiveSessionAfterBootstrap, type SessionPatchSequence } from './sessionPatchMerge';

export { resolveActiveQueuedPrompt, resolveInitialProductBootDefaults };

export function useProductStore(options?: UseProductStoreOptions): OsmatProductStore {
  const [activePageState, setActivePageState] = useState<MainPageId>('chat');
  const {
    sidebarCollapsed, toggleSidebarCollapsed, sidebarWidth, setSidebarWidth,
    rightSidebarOpen, setRightSidebarOpen, rightSidebarWidth, setRightSidebarWidth,
    rightSidebarTab, subagentParentKey, openContextSidebar,
    modals, setDrawerOpen, setCommandPaletteOpen, setCheckpointsModalOpen, setSettingsOpen, setLaunchModalOpen,
    findInChatQuery, setFindInChatQuery, setFindInChatOpen,
  } = useProductLayoutState();
  const setActivePage = useCallback((page: MainPageId) => {
    setActivePageState('chat');
    if (page === 'chat') return;
    openContextSidebar(page === 'terminal' ? 'host' : page);
  }, [openContextSidebar]);

  const [initialBoot] = useState(readCachedProductBootstrap);
  const [initialDefaults] = useState(() => initialBoot ?? resolveInitialProductBootDefaults());
  const [initialComposer] = useState(() => initialBoot && localComposerDefaults(initialBoot));

  const [serverVersion, setServerVersion] = useState<string>(initialBoot?.serverVersion ?? '');
  const [connectionMode, setConnectionMode] = useState<ConnectionRuntimeMode>(initialDefaults.connectionMode);
  const [connectionLabel, setConnectionLabel] = useState<string>(initialDefaults.connectionLabel);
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
  const [localNavigationSeq, setLocalNavigationSeq] = useState<number>(0);
  const [pendingRestoreSessionId, setPendingRestoreSessionIdState] = useState<string | null>(initialLocalSessionId);
  const [sessionFilter, setSessionFilter] = useState<SessionFilterKind>('all');
  const [sessionSearchQuery, setSessionSearchQuery] = useState<string>('');
  const [settings, setSettings] = useState<ProductSettingsState>(initialDefaults.settings);
  const [selectedModelId, setSelectedModelIdState] = useState(initialComposer?.modelId ?? DEFAULT_PRODUCT_SETTINGS.defaultModelId);
  const [strengthProfile, setStrengthProfileState] = useState<ModelStrengthProfile>(initialComposer?.strengthProfile ?? 'auto');
  const [harnessMode, setHarnessModeState] = useState<HarnessMode>(initialComposer?.harnessMode ?? DEFAULT_PRODUCT_SETTINGS.defaultHarnessMode);
  const [permissionPolicy, setPermissionPolicyState] = useState<PermissionPolicy | null>(initialComposer?.permissionPolicy ?? null);
  const [webSearchMode, setWebSearchModeState] = useState<WebSearchMode>(readLocalWebSearchMode);
  const setWebSearchMode = useCallback((mode: WebSearchMode) => { setWebSearchModeState(mode); rememberLocalWebSearchMode(mode); }, []);
  const [executionPlane, setExecutionPlaneState] = useState<ExecutionPlane>(DEFAULT_PRODUCT_SETTINGS.defaultExecutionPlane);
  const [effortLevel, setEffortLevelState] = useState<ProductEffortLevel>(initialComposer?.effort ?? '');
  const [draftGenerationParams, setDraftGenerationParams] = useState<ModelGenerationParams | undefined>(undefined);
  const [draftAssistantId, setDraftAssistantId] = useState<string>('');
  const restoreComposer = useCallback((next: ReturnType<typeof localComposerDefaults>) => {
    setSelectedAgentIdState(next.agentId);
    setSelectedModelIdState(next.modelId);
    setEffortLevelState(next.effort);
    setHarnessModeState(next.harnessMode);
    setPermissionPolicyState(next.permissionPolicy);
    setStrengthProfileState(next.strengthProfile);
  }, []);
  const [streamingRun, setStreamingRun] = useState<ActiveStreamingRun | null>(null);
  const [lastRunAborted, setLastRunAborted] = useState<boolean>(false);
  const [lastRunOutcome, setLastRunOutcome] = useState<LastRunOutcome | undefined>(undefined);
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedFollowUpItem[]>>({});
  const { pendingApprovals, pendingApproval, setPendingApprovals, clearAllApprovals, clearSessionApproval, approvalSnapshotRef, submittingApprovalIdsRef } = useNativeApprovalState(activeSessionId);
  const [checkpoints, setCheckpoints] = useState<FileCheckpointRecord[]>([]);
  const [bootstrapSeq, setBootstrapSeq] = useState<number>(0);
  const { toasts, pushToast, dismissToast, pauseToast, resumeToast } = useProductToasts();

  const optionsRef = useRef(options);
  optionsRef.current = options;
  const openModelSettings = useCallback(() => {
    if (optionsRef.current?.onOpenModelSettings) optionsRef.current.onOpenModelSettings();
    else if (optionsRef.current?.onOpenSettings) optionsRef.current.onOpenSettings('connection', 'model');
    else setSettingsOpen(true);
  }, [setSettingsOpen]);
  const openWebSearchSettings = useCallback(() => {
    if (optionsRef.current?.onOpenSettings) optionsRef.current.onOpenSettings('chat', 'web-search');
    else setSettingsOpen(true);
  }, [setSettingsOpen]);
  const activeSessionIdRef = useRef<string>('');
  const pendingRestoreSessionIdRef = useRef<string | null>(initialLocalSessionId);
  const sessionsRef = useRef<PersistentChatSession[]>([]);
  const streamingRunRef = useRef<ActiveStreamingRun | null>(null);
  const queuedBySessionRef = useRef<Record<string, QueuedFollowUpItem[]>>({});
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
  const catalogSourceBaseUrlRef = useRef<string | null>(resolveInitialCatalogSourceBaseUrl(initialBoot));
  const workspaceExplicitlyClearedRef = useRef<boolean>(false);
  const sendPromptRef = useRef<
    (overrideText?: string, targetSessionId?: string, opts?: SendPromptOptions) => Promise<boolean>
  >(async () => false);
  const reattachActiveSessionRunRef = useRef<(sessionId: string, opts?: ReattachActiveSessionRunOptions) => Promise<boolean>>(async () => false);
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
  queuedBySessionRef.current = queuedBySession;
  const setPendingRestoreSessionId = useCallback((id: string | null) => {
    const next = id?.trim() || null;
    pendingRestoreSessionIdRef.current = next;
    setPendingRestoreSessionIdState(next);
  }, []);
  const setActiveSessionId = useCallback((id: string, opts?: { automatic?: boolean }) => {
    const changed = activeSessionIdRef.current !== id;
    activeSessionIdRef.current = id;
    setActiveSessionIdState(id);
    if (!opts?.automatic) setLocalNavigationSeq((n) => n + 1);
    if (changed) resetCompiledPromptRef.current();
    if (pendingRestoreSessionIdRef.current !== null) setPendingRestoreSessionId(null);
  }, [setPendingRestoreSessionId]);
  useEffect(() => () => { runAbortRef.current?.abort(); }, []);

  const {
    quotesByScopeRef, imagesByScopeRef, documentsByScopeRef,
    setQuotesByScope, setImagesByScope, setDocumentsByScope,
    quotes, addQuote, removeQuote, clearQuotes,
    attachedImages, addImageAttachments, removeImageAttachment, clearImageAttachments,
    attachedDocuments, addDocumentAttachments, removeDocumentAttachment, clearDocumentAttachments,
  } = useScopedAttachments(activeSessionId, activeSessionIdRef, deletedSessionIdsRef);

  const {
    selectSessionAbortRef, hydratedSessionLruRef, paginationBySession,
    loadHistory, loadFullHistory, loadOlderHistory, refreshContextSummary, markSessionHistoryComplete, resetPagination, captureRunPage,
  } = useProductSessionPagination({
    sessionsRef, setSessions, activeSessionIdRef, selectSessionSeqRef, gatewayScopeSeqRef,
    deletedSessionIdsRef, streamingRunRef, getLiveEntries: () => liveEntriesRef.current, setHistory,
  });

  const {
    agents: rawAgents, setAgents, workspaces, setWorkspaces, switchSessionBranchLeaf,
    refreshAgentHub, selectWorkspacePath, refreshWorkspaceGit, browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile,
    memory, setMemory, mutateMemory, skills, setSkills, skillsSyncSeqRef, connectionModeRef, selectedWorkspacePathRef, workspaceSkillsHydratedRef, reconcileSkills, toggleSkill, createSkill, patchSkill, deleteSkill,
    commands, refreshCommands, createCommand, patchCommand, deleteCommand,
    rulesSummary, refreshRules, createRule, patchRule, deleteRule, hooksSummary, refreshHooks, createHook, patchHook, deleteHook, trustHook,
    terminalEngine, setTerminalEngine, terminalCwd, setTerminalCwd, terminalBusy, terminalHistory,
    commandHistoryRing, execTerminalCommand, cancelTerminalCommand, clearTerminalHistory, sendTerminalToChat,
    androidStatus, setAndroidStatus, applyShizukuSnapshot, refreshAndroidStatus, invokeShizukuAction, invokeTermuxAction, invokeMediaAction,
  } = useProductStoreAux({
    connectionMode, bootstrapSeq, hostPlatform: hostCapabilities.platform, selectedWorkspacePath, setSelectedWorkspacePathState, workspaceExplicitlyClearedRef,
    setSessions, sessionsRef, hydrateBranch: loadHistory, activeSessionIdRef, gatewayScopeSeqRef, sessionPatchSeqRef, setCompiledPrompt: setCompiledPromptProxy, refreshCompiledPromptRef, setHostCapabilities, addQuote, pushToast,
  });
  const agents = rawAgents.length > 0 ? rawAgents : DEFAULT_BUILTIN_AGENTS;
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  useEffect(() => {
    if (activeSessionId) return;
    const mode = readLocalMode(selectedAgentId, selectedWorkspacePath, settings.defaultHarnessMode);
    setHarnessModeState(mode.harnessMode);
    setPermissionPolicyState(readLocalPermissionPolicy(selectedAgentId, selectedWorkspacePath));
    setStrengthProfileState(mode.strengthProfile);
  }, [activeSessionId, selectedAgentId, selectedWorkspacePath, settings.defaultHarnessMode]);

  const syncActiveSessionConfig = useActiveSessionConfig({
    activeSessionIdRef, gatewayScopeSeqRef, sessionPatchSeqRef, setSessions,
  });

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
    setPermissionPolicyState(s.permissionPolicy ?? null);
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
    const beforeSessionIds = new Set(sessionsRef.current.map((s) => s.sessionId));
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
        knownSessionIdsBeforeFetch: beforeSessionIds,
      }));
    }
    setMemory(boot.memory);
    if (shouldApplyBootstrapSkills({ startSkillsSeq, currentSkillsSeq: skillsSyncSeqRef.current, startConnectionMode, bootConnectionMode: boot.connectionMode, selectedWorkspacePath: selectedWorkspacePathRef.current, hydratedWorkspacePath: workspaceSkillsHydratedRef.current })) {
      setSkills(reconcileSkills(boot.skills));
    }
    setBootstrapSeq((n) => n + 1);
    setCheckpoints(boot.checkpoints); setSettings(boot.settings); setHostCapabilities(boot.hostCapabilities);
    setOsmatHome(boot.osmatHome ?? null);
    const { effectiveModels, keepPriorCatalog, nextCatalogSourceBaseUrl } = resolveBootstrapModelCatalog({
      incomingModels: boot.models, priorModels: composerRef.current.models, discoveryErrorCode: boot.discoveryErrorCode,
      incomingUpstreamBaseUrl: boot.settings.upstreamBaseUrl, catalogSourceBaseUrl: catalogSourceBaseUrlRef.current,
    });
    catalogSourceBaseUrlRef.current = nextCatalogSourceBaseUrl;
    composerRef.current.models = effectiveModels;
    setModels(effectiveModels);
    if (!keepPriorCatalog) setMagpieConnected(boot.magpieConnected);
    setAndroidStatus(boot.androidStatus);
    setAgents(boot.agents); setWorkspaces(boot.workspaces);
    const defaults = localComposerDefaults(
      { ...boot, models: effectiveModels },
      undefined,
      undefined,
      { preserveOnEmptyCatalog: keepPriorCatalog },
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
        preserveOnEmptyCatalog: keepPriorCatalog,
        composerRef,
        activeSessionId: activeId,
        activeSession: activeSess,
        lastUsageBySession, setSelectedModelIdState, setEffortLevelState, syncActiveSessionConfig,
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
          setActiveSessionId(resolved.session.sessionId, { automatic: true });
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
              setActiveSessionId(live.sessionId, { automatic: true });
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
  }, [applyRestoredSessionConfig, connectionModeRef, loadHistory, pushToast, reconcileSkills, restoreComposer, selectedWorkspacePathRef, setActiveSessionId, setPendingRestoreSessionId, skillsSyncSeqRef, syncActiveSessionConfig, workspaceSkillsHydratedRef]);
  useEffect(() => { void refreshBootstrap(); }, [refreshBootstrap]);
  useDesktopLocalHubWakeup(connectionMode, refreshBootstrap);

  const gatewayStandaloneLoadedRef = useRef<number>(-1);
  useEffect(() => {
    if (connectionMode !== 'platform-gateway' || !rightSidebarOpen || rightSidebarTab !== 'prompts') return;
    if (gatewayStandaloneLoadedRef.current === bootstrapSeq) return;
    let cancelled = false;
    void Promise.all([getStandaloneMemoryStore(), getStandaloneSkillsRegistry()]).then(([mem, reg]) => {
      if (cancelled || connectionModeRef.current !== 'platform-gateway') return;
      gatewayStandaloneLoadedRef.current = bootstrapSeq;
      setMemory(mem.getState());
      setSkills(reconcileSkills(reg.list()));
    });
    return () => { cancelled = true; };
  }, [connectionMode, rightSidebarOpen, rightSidebarTab, bootstrapSeq, connectionModeRef, reconcileSkills, setMemory, setSkills]);

  const activeSession = useMemo(() => sessions.find((s) => s.sessionId === activeSessionId) ?? null, [sessions, activeSessionId]);
  const selectedAssistantId = activeSession ? (activeSession.assistantId ?? '') : draftAssistantId;
  const effectivePreviewStartInstruction = useMemo(() => composeEffectiveSystemInstruction({
    assistantInstruction: resolveSessionAssistantInstruction(activeSession ?? (draftAssistantId ? { assistantId: draftAssistantId } : null), settings.assistantPersonas),
    startInstruction: settings.startInstruction,
  }), [activeSession, draftAssistantId, settings.assistantPersonas, settings.startInstruction]);
  const sessionHistory = history?.id === activeSessionId ? history.state : undefined;
  const activeSessionPagination = activeSessionId ? paginationBySession[activeSessionId] ?? null : null;
  const summaryOnly = activeSession?.entries.length === 0 && knownSessionEntryCount(activeSession) > 0;
  const { compiledPrompt, setCompiledPrompt, promptCompileSeqRef, refreshCompiledPrompt, resetCompiledPrompt } = useCompiledPromptSync({
    bootstrapped: bootstrapped && connectionMode !== 'platform-gateway' && !sessionHistory && !summaryOnly,
    activeSessionId, activeLeafId: activeSession?.activeLeafId,
    deferInitialPreview: activeSessionPagination?.hasMoreOlder, sessionsRef,
    isActiveSessionRunning: Boolean(activeSessionId && streamingRun?.sessionId === activeSessionId),
    selectedModelId, strengthProfile, selectedWorkspacePath, harnessMode, permissionPolicy, executionPlane,
    startInstruction: effectivePreviewStartInstruction, memory, skills, hostCapabilities, models, refreshCompiledPromptRef,
  });
  setCompiledPromptRef.current = setCompiledPrompt;
  resetCompiledPromptRef.current = resetCompiledPrompt;

  const applySessionSelection = useCallback((id: string) => {
    setActiveSessionId(id); setActivePageState('chat'); setDrawerOpen(false);
    const found = sessionsRef.current.find((s) => s.sessionId === id);
    if (found) applyRestoredSessionConfig(found, true);
  }, [applyRestoredSessionConfig, setActiveSessionId, setDrawerOpen]);

  const { searchJumpTarget, clearSearchJumpTarget, jumpToSessionEntry } = useSessionSearchJump({
    applySessionSelection, loadHistory, loadFullHistory, switchSessionBranchLeaf, sessionsRef, activeSessionIdRef, streamingRunRef,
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
    setDraftGenerationParams(undefined);
    setDraftAssistantId('');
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

  const generationParams = activeSession ? activeSession.generationParams : draftGenerationParams;
  const setGenerationParams = useCallback((next: ModelGenerationParams | undefined) => {
    if (!activeSessionIdRef.current) setDraftGenerationParams(next);
    else syncActiveSessionConfig({ generationParams: next ?? null });
  }, [syncActiveSessionConfig]);
  const setSelectedAssistantId = useCallback((nextId: string) => {
    const persona = settingsRef.current.assistantPersonas?.find((entry) => entry.id === nextId.trim());
    if (!activeSessionIdRef.current) {
      setDraftAssistantId(persona ? persona.id : '');
      if (persona?.modelId) { composerRef.current.modelId = persona.modelId; setSelectedModelIdState(persona.modelId); }
      if (persona?.effort !== undefined) { composerRef.current.effort = persona.effort; setEffortLevelState(persona.effort); }
      setDraftGenerationParams(persona?.generationParams ? { ...persona.generationParams } : undefined);
      return;
    }
    syncActiveSessionConfig({ assistantId: persona ? persona.id : null, assistantInstruction: persona ? persona.systemInstruction : null });
  }, [syncActiveSessionConfig]);
  const [effortForModel] = useState(() => createModelEffortMemory<ProductEffortLevel>());
  const setEffortLevel = useCallback((effort: ProductEffortLevel) => {
    composerRef.current.effort = effort;
    setEffortLevelState(effort);
    rememberLocalModel(composerRef.current.agentId, composerRef.current.modelId, effort);
    syncActiveSessionConfig({ modelId: composerRef.current.modelId, effort });
  }, [syncActiveSessionConfig]);
  const setSelectedModelId = useCallback((modelId: string) => {
    const { modelId: prevModelId, effort: prevEffort, models: curModels, agentId } = composerRef.current;
    const scope = JSON.stringify([gatewayScopeSeqRef.current, activeSessionIdRef.current, agentId,
      settingsRef.current.activeModelProfileId, catalogSourceBaseUrlRef.current]);
    const effort = effortForModel(scope, prevModelId, prevEffort, modelId, curModels.find(model => model.id === modelId)?.supportedEfforts);
    if (modelId !== prevModelId && activeSessionIdRef.current) {
      lastUsageBySession.delete(activeSessionIdRef.current);
    }
    Object.assign(composerRef.current, { modelId, effort });
    rememberLocalModel(agentId, modelId, effort);
    setEffortLevelState(effort);
    setSelectedModelIdState(modelId);
    syncActiveSessionConfig({ modelId, effort });
  }, [effortForModel, syncActiveSessionConfig]);
  const setSelectedAgentId = useCallback((agentId: string) => {
    const next = applySelectedAgentChange({
      catalog: { agents, models, workspaces, hostCapabilities, settings },
      agentId, workspacePath: selectedWorkspacePath, composerRef,
      activeSessionId: activeSessionIdRef.current, lastUsageBySession, restoreComposer,
    });
    const { modelId, harnessMode, strengthProfile } = next;
    syncActiveSessionConfig({ agentId: next.agentId, modelId, effort: next.effort, harnessMode, strengthProfile });
  }, [agents, models, workspaces, hostCapabilities, settings, selectedWorkspacePath, restoreComposer, syncActiveSessionConfig]);
  const applyLocalModeAndClearPlan = useCallback((mode: HarnessMode, profile: ModelStrengthProfile) => {
    setHarnessModeState(mode);
    setStrengthProfileState(profile);
    rememberLocalMode(selectedAgentId, selectedWorkspacePath, mode, profile);
    const clearingPlan = permissionPolicy === 'plan';
    if (clearingPlan) {
      setPermissionPolicyState(null);
      if (!activeSessionIdRef.current) rememberLocalPermissionPolicy(selectedAgentId, selectedWorkspacePath, null);
    }
    syncActiveSessionConfig({ harnessMode: mode, strengthProfile: profile, ...(clearingPlan ? { permissionPolicy: null } : {}) });
  }, [permissionPolicy, selectedAgentId, selectedWorkspacePath, syncActiveSessionConfig]);
  const setStrengthProfile = useCallback((profile: ModelStrengthProfile) => {
    const nextMode: HarnessMode = profile === 'strong-pi' ? 'pi-sovereign' : profile === 'weak-omo' ? 'omo-guarded' : 'auto';
    applyLocalModeAndClearPlan(nextMode, profile);
  }, [applyLocalModeAndClearPlan]);
  const setHarnessMode = useCallback((mode: HarnessMode) => {
    applyLocalModeAndClearPlan(mode, 'auto');
  }, [applyLocalModeAndClearPlan]);
  const setPermissionPolicy = useCallback((policy: PermissionPolicy | null) => {
    setPermissionPolicyState(policy);
    if (activeSessionIdRef.current) syncActiveSessionConfig({ permissionPolicy: policy });
    else rememberLocalPermissionPolicy(selectedAgentId, selectedWorkspacePath, policy);
  }, [selectedAgentId, selectedWorkspacePath, syncActiveSessionConfig]);
  const setExecutionPlane = useCallback((plane: ExecutionPlane) => { setExecutionPlaneState(plane); syncActiveSessionConfig({ executionPlane: plane }); }, [syncActiveSessionConfig]);

  const queuedPrompts = useMemo(() => (activeSessionId ? (queuedBySession[activeSessionId] ?? []) : []), [queuedBySession, activeSessionId]);
  const queuedPromptEntry = useMemo<ScopedQueuedPrompt | null>(
    () => (queuedPrompts[0] ? { sessionId: queuedPrompts[0].sessionId, text: queuedPrompts[0].text } : null),
    [queuedPrompts],
  );
  const queuedPrompt = useMemo(() => resolveActiveQueuedPrompt(queuedPromptEntry, activeSessionId), [queuedPromptEntry, activeSessionId]);
  const enqueuePrompt = useCallback((text: string, targetSessionId?: string, images?: WireImageAttachment[], documents?: WireDocumentAttachment[]) => {
    const clean = text.trim();
    const sid = targetSessionId || activeSessionIdRef.current || streamingRunRef.current?.sessionId || '';
    if (!clean && (!images || images.length === 0) && (!documents || documents.length === 0)) {
      const next = clearSessionQueueInRecord(queuedBySessionRef.current, targetSessionId ? sid : (sid || undefined));
      queuedBySessionRef.current = next;
      setQueuedBySession(next);
      return;
    }
    if (!sid) return;
    const fallback = documents?.length && !images?.length ? '请分析附带的文档。' : '请分析附带的图片。';
    const item = createQueuedFollowUpItem(sid, clean || fallback, images, documents);
    const next = appendQueuedItemToRecord(queuedBySessionRef.current, item);
    queuedBySessionRef.current = next;
    setQueuedBySession(next);
  }, []);
  const removeQueuedPrompt = useCallback((itemId: string) => {
    const { next } = removeQueuedItemFromRecord(queuedBySessionRef.current, itemId);
    queuedBySessionRef.current = next;
    setQueuedBySession(next);
  }, []);
  const editQueuedPrompt = useCallback((itemId: string): boolean => {
    const { next, removed } = removeQueuedItemFromRecord(queuedBySessionRef.current, itemId);
    if (!removed || removed.sessionId !== activeSessionIdRef.current || removed.sessionId !== activeSessionId ||
        (removed.steerRunId && !removed.paused)) return false;
    const prepared = prepareLocalQueuedEdit(
      removed, imagesByScopeRef.current, documentsByScopeRef.current, resolveActiveLocale() === 'en',
    );
    if (!prepared.ok) { pushToast(prepared.errorMessage); return false; }
    setComposerTextValue([getComposerText(), removed.text].filter(Boolean).join('\n\n'));
    addImageAttachments(prepared.images);
    addDocumentAttachments(prepared.documents);
    queuedBySessionRef.current = next;
    setQueuedBySession(next);
    return true;
  }, [activeSessionId, addImageAttachments, addDocumentAttachments, documentsByScopeRef, imagesByScopeRef, pushToast]);

  const { resetCompareRun, reconcileCompareModels, activeCompareRunRef, reattachCompareGroup, ...compareActions } = useCompareRunActions({
    connectionMode, models, selectedWorkspacePath, selectedAgentId, selectedAssistantId, assistantPersonas: settings.assistantPersonas,
    strengthProfile, selectedModelId, harnessMode, permissionPolicy, executionPlane, effortLevel, generationParams, setDraftGenerationParams,
    quotesByScopeRef, imagesByScopeRef, clearQuotes, clearImageAttachments, setActivePageState, setSessions, setActiveSessionId, pushToast,
    activeSessionIdRef, sessionsRef, streamingRunRef, startingRunRef, runEpochRef, deletedSessionIdsRef, commandsRef,
  });
  useEffect(() => {
    if (models.length > 0) reconcileCompareModels(models);
  }, [models, reconcileCompareModels]);

  const {
    liveEntriesRef, promptSuggestion, clearPromptSuggestion, sendPrompt,
    reattachActiveSessionRun, steerActiveRun, abortRun, resolvePendingApproval,
    regenerateFromEntry, editUserEntryAndRerun, retryLastTurn,
  } = useProductRunActions({
    captureRunPage: connectionMode === 'server-hub' ? captureRunPage : undefined,
    connectionMode, settings, hostCapabilities, models, selectedWorkspacePath, selectedAgentId, selectedAssistantId,
    strengthProfile, selectedModelId, harnessMode, permissionPolicy, webSearchMode, executionPlane, effortLevel,
    generationParams, setDraftGenerationParams,
    quotesByScopeRef, imagesByScopeRef, documentsByScopeRef, clearQuotes, clearImageAttachments, clearDocumentAttachments,
    pendingApproval, pendingApprovals, setPendingApprovals, approvalSnapshotRef, submittingApprovalIdsRef, setActivePageState,
    setSessions, setStreamingRun, setLastRunAborted, setLastRunOutcome, setQueuedBySession, setCheckpoints,
    setCompiledPrompt, setActiveSessionId, enqueuePrompt, removeQueuedPrompt, pushToast, refreshAgentHub,
    onOpenModelSettings: openModelSettings,
    refreshBootstrap, activeSessionIdRef, promptCompileSeqRef, sessionsRef, streamingRunRef, activeCompareRunRef, reattachCompareGroup, queuedBySessionRef,
    runAbortRef, manualAbortedRef, startingRunRef, runEpochRef, gatewayScopeSeqRef, activeRunSettledRef,
    deletedSessionIdsRef, sendPromptRef, commandsRef, markSessionHistoryComplete, suggestedReplies: options?.suggestedReplies,
  });

  const applyGatewaySwitch = useCallback((url: string, persistStorage: boolean) => {
    gatewayScopeSeqRef.current += 1;
    clearPromptSuggestion();
    documentsByScopeRef.current = {};
    setDocumentsByScope({});
    resetPagination();
    resetStateForGatewaySwitch({
      runEpochRef, runAbortRef, resetCompareRun, manualAbortedRef, setLastRunAborted, streamingRunRef, setStreamingRun,
      liveEntriesRef, activeRunSettledRef, queuedBySessionRef, setQueuedBySession, clearAllApprovals,
      submittingApprovalIdsRef, approvalSnapshotRef, selectSessionAbortRef, selectSessionSeqRef, promptCompileSeqRef,
      setActiveSessionId, sessionsRef, setSessions, setSessionsUnavailable, settingsRef, setSettings, setWorkspaces,
      setSelectedWorkspacePathState, workspaceExplicitlyClearedRef, setHistory, setCheckpoints, setMemory, setSkills,
      setModels, catalogSourceBaseUrlRef, composerRef, imagesByScopeRef, setImagesByScope, quotesByScopeRef, setQuotesByScope, bootstrappedOnceRef,
      setSelectedAgentIdState, setSelectedModelIdState, setEffortLevelState, setDraftGenerationParams, setHarnessModeState, setPermissionPolicyState, setStrengthProfileState,
      setExecutionPlaneState, setOsmatHome, setCompiledPrompt, setServerVersion, setHostCapabilities, setMagpieConnected,
      setAgents, setAndroidStatus, hydratedSessionLruRef, deletedSessionIdsRef, setGatewayBaseUrl,
    }, url, { persistStorage });
  }, [clearAllApprovals, clearPromptSuggestion, resetCompareRun, resetPagination, setActiveSessionId, setAgents, setAndroidStatus, setMemory, setSkills, setWorkspaces]);
  const saveGatewayBaseUrl = useCallback(async (url: string) => {
    applyGatewaySwitch(url, true);
    await refreshBootstrap();
    const m = getActiveStoreMessages();
    pushToast(url.trim() ? m.toastGatewayUrlSaved : m.toastGatewayUrlReset);
  }, [applyGatewaySwitch, pushToast, refreshBootstrap]);
  useEffect(() => subscribeGatewayBaseStorage((nextUrl) => {
    if (nextUrl === gatewayBaseUrl) return;
    applyGatewaySwitch(nextUrl, false);
    void refreshBootstrap();
  }), [applyGatewaySwitch, gatewayBaseUrl, refreshBootstrap]);

  const promoteQueuedPromptToSteer = useCallback(async (itemId: string) => {
    const target = Object.values(queuedBySessionRef.current).flat().find((it) => it.id === itemId);
    if (!target || (target.steerRunId && !target.paused) || activeSessionIdRef.current !== target.sessionId) return;
    const running = streamingRunRef.current;
    if (!running) {
      await sendPromptRef.current(target.text, target.sessionId, { queuedId: itemId, images: target.images, documents: target.documents });
      return;
    }
    if (running.sessionId !== target.sessionId) return;
    await steerActiveRun(target.text, target.images, { queuedId: itemId, documents: target.documents });
  }, [steerActiveRun]);

  sendPromptRef.current = sendPrompt;
  reattachActiveSessionRunRef.current = reattachActiveSessionRun;

  useEffect(() => {
    if ((connectionMode !== 'server-hub' && connectionMode !== 'android-standalone') || !activeSessionId) return;
    void reattachActiveSessionRun(activeSessionId);
  }, [connectionMode, activeSessionId, reattachActiveSessionRun]);

  const refreshAllActiveRunApprovals = useCallback(() => pollActiveRunsApprovals({
    connectionMode, runEpochRef, streamingRunRef, deletedSessionIdsRef, approvalSnapshotRef, setPendingApprovals,
    onActiveRunsSnapshot: (runs) => handoffActiveRunsSnapshot(runs, {
      connectionMode, activeSessionIdRef, streamingRunRef, activeCompareRunRef, startingRunRef, deletedSessionIdsRef,
      reattachWithSnapshot: (sid, prefetchedRuns) => reattachActiveSessionRunRef.current(sid, { prefetchedRuns, approvalsAlreadyReconciled: true }),
    }),
  }), [activeCompareRunRef, approvalSnapshotRef, connectionMode, setPendingApprovals]);

  useBackgroundApprovalRefresh(connectionMode === 'server-hub' || connectionMode === 'android-standalone', refreshAllActiveRunApprovals);

  useEffect(() => registerWakeFreshnessListeners({
    connectionMode, bootstrapped, skipPeriodicReattach: connectionMode === 'server-hub',
    sessionsRef, activeSessionIdRef, streamingRunRef, activeCompareRunRef, startingRunRef, deletedSessionIdsRef,
    setSessions, loadHistory,
    reattachActiveSessionRun: (sid) => reattachActiveSessionRunRef.current(sid),
  }), [activeCompareRunRef, bootstrapped, connectionMode, loadHistory]);

  const {
    createNewSession, renameSession, applySessionPatch, togglePinSession, archiveSession, assignSessionGroup, deleteSession,
    branchFromEntry, forkSession, exportSessionMarkdown, exportSession,
  } = useProductSessionActions({
    connectionMode, selectedWorkspacePath, selectedAgentId, selectedAssistantId, assistantPersonas: settings.assistantPersonas, generationParams, strengthProfile,
    selectedModelId, effortLevel, harnessMode, permissionPolicy, executionPlane,
    sessionsRef, activeSessionIdRef, pendingRestoreSessionIdRef, selectSessionSeqRef,
    gatewayScopeSeqRef, deletedSessionIdsRef, quotesByScopeRef, imagesByScopeRef, documentsByScopeRef,
    queuedBySessionRef, streamingRunRef, runAbortRef, manualAbortedRef, runEpochRef,
    activeRunSettledRef, sendPromptRef, setSessions, setActiveSessionId,
    setPendingRestoreSessionId, setActivePageState, setDrawerOpen, setQuotesByScope,
    setImagesByScope, setDocumentsByScope, setDraftGenerationParams, setQueuedBySession, clearSessionApproval, setLastRunAborted,
    setStreamingRun, clearQuotes, clearImageAttachments, clearDocumentAttachments, pushToast,
  });

  const { previewTurnRestore, restoreTurn } = useTurnRestoreActions({
    gatewayScopeSeqRef, streamingRunRef, activeSessionIdRef, setSessions, setCheckpoints,
    setCompiledPrompt, refreshCompiledPromptRef, pushToast,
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

  const updateSettings = useCallback(async (patch: ProductSettingsPatch, opts?: { silent?: boolean }): Promise<boolean> => {
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const outcome = await updateProductSettings(patch, settingsRef.current, scopeGuard.isCurrent);
    if (!scopeGuard.isCurrent()) return false;
    setSettings(outcome.settings);
    const m = getActiveStoreMessages();
    if (outcome.ok) {
      if (!opts?.silent) pushToast(m.toastSettingsSaved);
      return true;
    }
    if (!opts?.silent) pushToast(outcome.error ?? m.toastSettingsSaveFailed);
    return false;
  }, [pushToast]);

  const persistedLocalSessionId = activeSessionId || pendingRestoreSessionId || null;

  return useMemo<OsmatProductStore>(() => ({
    activePage: activePageState, setActivePage, sidebarCollapsed, toggleSidebarCollapsed, sidebarWidth, setSidebarWidth,
    drawerOpen: modals.drawer, setDrawerOpen, rightSidebarOpen, setRightSidebarOpen, rightSidebarWidth, setRightSidebarWidth, rightSidebarTab,
    openContextSidebar, subagentParentKey, commandPaletteOpen: modals.palette, setCommandPaletteOpen,
    checkpointsModalOpen: modals.checkpoints, setCheckpointsModalOpen, settingsOpen: modals.settings, setSettingsOpen,
    launchModalOpen: modals.launch, setLaunchModalOpen, findInChatOpen: modals.find, setFindInChatOpen,
    findInChatQuery, setFindInChatQuery, serverVersion, connectionMode, connectionLabel, gatewayBaseUrl, saveGatewayBaseUrl,
    hostCapabilities, osmatHome, models, magpieConnected, bootstrapped, refreshBootstrap, agents, selectedAgentId, setSelectedAgentId, selectedAssistantId, setSelectedAssistantId,
    workspaces, selectedWorkspacePath, selectWorkspacePath, refreshWorkspaceGit, browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile, refreshAgentHub,
    sessions, sessionsUnavailable, activeSessionId, localNavigationSeq, persistedLocalSessionId, activeSession, sessionFilter, setSessionFilter, sessionSearchQuery,
    sessionHistory, activeSessionPagination, loadOlderHistory, loadFullHistory, refreshContextSummary,
    setSessionSearchQuery, selectSession, openWelcome, createNewSession, renameSession, applySessionPatch, togglePinSession,
    archiveSession, assignSessionGroup, deleteSession, branchFromEntry, forkSession, switchSessionBranchLeaf,
    searchJumpTarget, clearSearchJumpTarget, jumpToSessionEntry, exportSessionMarkdown, exportSession, selectedModelId, setSelectedModelId,
    strengthProfile, setStrengthProfile, harnessMode, setHarnessMode, permissionPolicy, setPermissionPolicy, executionPlane, setExecutionPlane,
    effortLevel, setEffortLevel, generationParams, setGenerationParams,
    get composerText() { return getComposerText(); },
    setComposerText: setComposerTextValue,
    quotes, addQuote, removeQuote, clearQuotes,
    attachedImages, addImageAttachments, removeImageAttachment, clearImageAttachments,
    attachedDocuments, addDocumentAttachments, removeDocumentAttachment, clearDocumentAttachments,
    streamingRun, ...compareActions, lastRunAborted, lastRunOutcome, queuedPrompt, queuedPromptEntry, queuedPrompts, sendPrompt, steerActiveRun, promptSuggestion, clearPromptSuggestion,
    enqueuePrompt, removeQueuedPrompt, editQueuedPrompt, promoteQueuedPromptToSteer, abortRun, pendingApproval, pendingApprovals,
    resolvePendingApproval, retryLastTurn, regenerateFromEntry, editUserEntryAndRerun, checkpoints, rollbackCheckpoint, previewTurnRestore, restoreTurn, settings, updateSettings, webSearchMode, setWebSearchMode, openWebSearchSettings, compiledPrompt,
    refreshCompiledPrompt, memory, mutateMemory, skills, toggleSkill, createSkill, patchSkill, deleteSkill,
    commands, refreshCommands, createCommand, patchCommand, deleteCommand, rulesSummary, refreshRules, createRule, patchRule, deleteRule, hooksSummary, refreshHooks, createHook, patchHook, deleteHook, trustHook,
    terminalEngine, setTerminalEngine, terminalCwd, terminalBusy, terminalHistory, commandHistoryRing,
    execTerminalCommand, cancelTerminalCommand, clearTerminalHistory, sendTerminalToChat, androidStatus, applyShizukuSnapshot, refreshAndroidStatus,
    invokeShizukuAction, invokeTermuxAction, invokeMediaAction, toasts, pushToast, dismissToast, pauseToast, resumeToast,
  }), [
    activePageState, setActivePage, sidebarCollapsed, toggleSidebarCollapsed, sidebarWidth, setSidebarWidth,
    modals.drawer, setDrawerOpen, rightSidebarOpen, setRightSidebarOpen, rightSidebarWidth, setRightSidebarWidth, rightSidebarTab, subagentParentKey, openContextSidebar,
    modals.palette, setCommandPaletteOpen, modals.checkpoints, setCheckpointsModalOpen, modals.settings, setSettingsOpen,
    modals.launch, setLaunchModalOpen, modals.find, setFindInChatOpen, findInChatQuery, serverVersion, connectionMode,
    connectionLabel, gatewayBaseUrl, saveGatewayBaseUrl, hostCapabilities, osmatHome, models, magpieConnected, bootstrapped, refreshBootstrap,
    agents, selectedAgentId, setSelectedAgentId, selectedAssistantId, setSelectedAssistantId, workspaces, selectedWorkspacePath, selectWorkspacePath, refreshWorkspaceGit,
    browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile, refreshAgentHub,
    sessions, sessionsUnavailable, activeSessionId, localNavigationSeq, persistedLocalSessionId, activeSession, sessionFilter, history, paginationBySession, loadOlderHistory, loadFullHistory, refreshContextSummary,
    sessionSearchQuery, selectSession, openWelcome, createNewSession, renameSession, applySessionPatch, togglePinSession, archiveSession, assignSessionGroup,
    deleteSession, branchFromEntry, forkSession, switchSessionBranchLeaf,
    searchJumpTarget, clearSearchJumpTarget, jumpToSessionEntry, exportSessionMarkdown, exportSession, selectedModelId, setSelectedModelId, strengthProfile,
    setStrengthProfile, harnessMode, setHarnessMode, permissionPolicy, setPermissionPolicy, executionPlane, setExecutionPlane, effortLevel, generationParams, setGenerationParams,
    quotes, addQuote, removeQuote, clearQuotes, attachedImages, addImageAttachments, removeImageAttachment, clearImageAttachments,
    attachedDocuments, addDocumentAttachments, removeDocumentAttachment, clearDocumentAttachments,
    streamingRun, compareActions, lastRunAborted, lastRunOutcome, queuedPrompt, queuedPromptEntry, queuedPrompts, promptSuggestion, clearPromptSuggestion,
    sendPrompt, steerActiveRun, enqueuePrompt, removeQueuedPrompt, editQueuedPrompt, promoteQueuedPromptToSteer, abortRun, pendingApproval, pendingApprovals, resolvePendingApproval,
    retryLastTurn, regenerateFromEntry, editUserEntryAndRerun, checkpoints, rollbackCheckpoint, previewTurnRestore, restoreTurn,
    settings, updateSettings, webSearchMode, setWebSearchMode, openWebSearchSettings, compiledPrompt, refreshCompiledPrompt, memory, mutateMemory, skills, toggleSkill, createSkill, patchSkill, deleteSkill,
    commands, refreshCommands, createCommand, patchCommand, deleteCommand, rulesSummary, refreshRules, createRule, patchRule, deleteRule, hooksSummary, refreshHooks, createHook, patchHook, deleteHook, trustHook,
    terminalEngine, terminalCwd, terminalBusy, terminalHistory, commandHistoryRing, execTerminalCommand, cancelTerminalCommand, clearTerminalHistory,
    sendTerminalToChat, androidStatus, applyShizukuSnapshot, refreshAndroidStatus, invokeShizukuAction, invokeTermuxAction, invokeMediaAction, toasts, pushToast, dismissToast, pauseToast, resumeToast,
  ]);
}
