/**
 * Osmat v2.1.1 Production React Store (`useProductStore.ts`).
 * - Conversation-first workflow: zero-modal New Session, inline Agent / Workspace / Strength Profile selection
 * - Embedded AgentHub CLI process manager (`spawn`, `interrupt`, `release`, `detach`, `release-idle`)
 * - Collapsible Right Context Sidebar (`Overview`, `Review`, `Files`, `Terminal`, `Prompts`, `Devices`, `Processes`)
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { firstPromptTitle } from '../lib/codexTranscript';
import type {
  CompiledSystemPrompt, ExecutionPlane, FileCheckpointRecord,
  HarnessMode, ModelDescriptor, ModelStrengthProfile,
  PersistentChatSession, ProductHostCapabilities, WireImageAttachment,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, ComposerImageAttachment, ConnectionRuntimeMode, MainPageId, OsmatHomeMetadata, OsmatProductStore,
  PendingRuntimeApproval, ProductEffortLevel, ProductSettingsPatch, ProductSettingsState,
  QueuedFollowUpItem, QuotedSnippet, ScopedQueuedPrompt, SessionFilterKind,
} from '../types/product';
import {
  appendQueuedItemToRecord, buildLiveRunPlaceholderSession, clearScopedItemsInRecord, clearSessionQueueInRecord,
  createQueuedFollowUpItem, mergeLoadedSessionIntoList, migrateScopedItemsInRecord, removeQueuedItemFromRecord,
  resolveAttachmentScopeKey, WELCOME_ATTACHMENT_SCOPE,
} from './productSessionTree';
import { useSessionSearchJump } from './useSessionSearchJump';
import { getBootstrapSwrScopeEpoch, resolveBootstrapSwrScopeKey } from './productAndroidBridge';
import {
  DEFAULT_BUILTIN_AGENTS, DEFAULT_HOST_CAPABILITIES, DEFAULT_PRODUCT_SETTINGS,
  branchProductSession, compileProductPrompt, createProductSession, deleteProductSession,
  exportProductSessionMarkdown, fetchProductBootstrap, fetchProductSession, getActiveConnectionInfo,
  getStoredGatewayBaseUrl, readCachedProductBootstrap, resolveHubApiUrl,
  rollbackProductCheckpoint, sortSessionsList,
  updateProductSession, updateProductSettings,
} from './productApiClient';
import { abortActiveProductRun, fetchActiveProductRuns } from './productSseClient';
import { resetStateForGatewaySwitch } from './productGatewaySwitch';
import { tagCompiledPromptPreview, useProductRunActions, type SendPromptOptions } from './productRunActions';
import {
  applyBootstrapModelReconciliation, applySelectedAgentChange, localComposerDefaults, readLocalMode,
  rememberLocalMode, rememberLocalModel, resolveSelectedModelEffort,
} from './composerPreferences';
import { clearSessionRunUsage, lastUsageBySession, getComposerText, setComposerTextValue, setStreamingDeltaSnapshot } from './ephemeralStores';
import {
  mergeBootstrapSessionsPreservingEntries, pruneCachedSessionEntries, recordHydratedSession,
  registerWakeFreshnessListeners, resolveActiveQueuedPrompt, resolveBootstrapLocalSession,
  useDesktopLocalHubWakeup, useProductLayoutState, useProductStoreAux, useProductToasts,
} from './useProductStoreAux';
import { useVisibleApprovals } from './useVisibleApprovals';

export { resolveActiveQueuedPrompt };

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
  const [initialComposer] = useState(() => initialBoot && localComposerDefaults(initialBoot));

  const [serverVersion, setServerVersion] = useState<string>(initialBoot?.serverVersion ?? '');
  const [connectionMode, setConnectionMode] = useState<ConnectionRuntimeMode>(initialBoot?.connectionMode ?? 'browser-local');
  const [connectionLabel, setConnectionLabel] = useState<string>(initialBoot?.connectionLabel ?? '正在连接服务…');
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
  const [history, setHistory] = useState<{ id: string; state: 'loading' | 'failed' } | null>(null);
  const initialLocalSessionId = options?.initialLocalSessionId?.trim() || null;
  const [activeSessionId, setActiveSessionIdState] = useState<string>('');
  const [pendingRestoreSessionId, setPendingRestoreSessionIdState] = useState<string | null>(initialLocalSessionId);
  const [sessionFilter, setSessionFilter] = useState<SessionFilterKind>('all');
  const [sessionSearchQuery, setSessionSearchQuery] = useState<string>('');
  const [settings, setSettings] = useState<ProductSettingsState>(initialBoot?.settings ?? DEFAULT_PRODUCT_SETTINGS);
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
  const [requestedApproval, setPendingApproval] = useState<PendingRuntimeApproval | null>(null);
  const pendingApproval = useVisibleApprovals(requestedApproval ? [requestedApproval] : [])[0] ?? null;
  const [checkpoints, setCheckpoints] = useState<FileCheckpointRecord[]>([]);
  const [compiledPrompt, setCompiledPrompt] = useState<CompiledSystemPrompt | null>(null);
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
  const promptCompileSeqRef = useRef<number>(0);
  const selectSessionSeqRef = useRef<number>(0);
  const bootstrapSeqRef = useRef<number>(0);
  const settingsRef = useRef<ProductSettingsState>(DEFAULT_PRODUCT_SETTINGS);
  const workspaceExplicitlyClearedRef = useRef<boolean>(false);
  const sendPromptRef = useRef<
    (overrideText?: string, targetSessionId?: string, opts?: SendPromptOptions) => Promise<boolean>
  >(async () => false);
  const reattachActiveSessionRunRef = useRef<(sessionId: string) => Promise<boolean>>(async () => false);
  const refreshCompiledPromptRef = useRef<(invalidate?: boolean, overrideLeafId?: string | null) => Promise<void>>(async () => {});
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
    activeSessionIdRef.current = id;
    setActiveSessionIdState(id);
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
    terminalEngine, setTerminalEngine, terminalCwd, setTerminalCwd, terminalBusy, terminalHistory,
    commandHistoryRing, execTerminalCommand, cancelTerminalCommand, clearTerminalHistory, sendTerminalToChat,
    androidStatus, setAndroidStatus, refreshAndroidStatus, invokeShizukuAction, invokeTermuxAction, invokeMediaAction,
  } = useProductStoreAux({
    connectionMode, bootstrapSeq, selectedWorkspacePath, setSelectedWorkspacePathState, workspaceExplicitlyClearedRef,
    setSessions, activeSessionIdRef, setCompiledPrompt, refreshCompiledPromptRef, setHostCapabilities, addQuote, pushToast,
  });
  const agents = rawAgents.length > 0 ? rawAgents : DEFAULT_BUILTIN_AGENTS;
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
    const resolvedSession = mergeLoadedSessionIntoList(sessionsRef.current, fresh, before, live).resolved;
    setSessions(previous => {
      const merged = mergeLoadedSessionIntoList(previous, fresh, before, live);
      return pruneCachedSessionEntries(hydratedSessionLruRef.current, sortSessionsList(merged.sessions), id, streamingRunRef.current?.sessionId ?? null, getActiveConnectionInfo().mode !== 'browser-local');
    });
    return resolvedSession;
  }, []);

  const applyRestoredSessionConfig = useCallback((s: PersistentChatSession, trackClearedWorkspace = false) => {
    if (s.modelId || trackClearedWorkspace) setSelectedModelIdState(s.modelId);
    setEffortLevelState(s.effort ?? '');
    setHarnessModeState(s.harnessMode);
    setExecutionPlaneState(s.executionPlane);
    setSelectedAgentIdState(s.agentId || 'osmat');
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

  const refreshBootstrap = useCallback(async () => {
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
      if (!isCurrentBootstrap()) return;
    setServerVersion(boot.serverVersion);
    connectionModeRef.current = boot.connectionMode;
    setConnectionMode(boot.connectionMode); setConnectionLabel(boot.connectionLabel);
    setSessionsUnavailable(Boolean(boot.sessionsUnavailable));
    if (!boot.sessionsUnavailable) setSessions((prev) => mergeBootstrapSessionsPreservingEntries(prev, boot.sessions));
    setMemory(boot.memory);
    if (skillsSyncSeqRef.current === startSkillsSeq || boot.connectionMode !== startConnectionMode) {
      setSkills(reconcileSkills(boot.skills));
    }
    setBootstrapSeq((n) => n + 1);
    setCheckpoints(boot.checkpoints); setSettings(boot.settings); setHostCapabilities(boot.hostCapabilities);
    setOsmatHome(boot.osmatHome ?? null);
    composerRef.current.models = boot.models;
    setModels(boot.models); setMagpieConnected(boot.magpieConnected); setAndroidStatus(boot.androidStatus);
    setAgents(boot.agents); setWorkspaces(boot.workspaces);
    const defaults = localComposerDefaults(boot);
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
      applyBootstrapModelReconciliation({
        models: boot.models,
        fallbackModelId: defaults.modelId,
        composerRef,
        activeSessionId: activeSessionIdRef.current,
        lastUsageBySession,
        setSelectedModelIdState,
        setEffortLevelState,
      });
      if (defaultWs && !workspaceExplicitlyClearedRef.current) {
        setSelectedWorkspacePathState((prev) => prev || defaultWs);
      }
    }
    if ((firstBootstrap || pendingRestoreSessionIdRef.current) && !activeSessionIdRef.current) {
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
    } catch (err) {
      if (!isCurrentBootstrap()) return;
      console.warn('[osmat] Failed to refresh bootstrap:', err);
      setConnectionMode('browser-local');
      setConnectionLabel('未连接本机服务');
      if (!bootstrappedOnceRef.current) {
        bootstrappedOnceRef.current = true;
        setBootstrapped(true);
      }
      pushToast('初始化连接失败，已切换到本地模式');
    }
  }, [applyRestoredSessionConfig, connectionModeRef, loadHistory, pushToast, reconcileSkills, restoreComposer, setActiveSessionId, setPendingRestoreSessionId, skillsSyncSeqRef]);
  useEffect(() => { void refreshBootstrap(); }, [refreshBootstrap]);
  useDesktopLocalHubWakeup(connectionMode, refreshBootstrap);

  const refreshCompiledPrompt = useCallback(async (invalidate = false, overrideLeafId?: string | null) => {
    const seq = ++promptCompileSeqRef.current;
    const targetLeafId = overrideLeafId !== undefined
      ? overrideLeafId
      : sessionsRef.current.find((s) => s.sessionId === activeSessionId)?.activeLeafId;
    const compiled = await compileProductPrompt({
      sessionId: activeSessionId || undefined,
      ...(targetLeafId !== undefined ? { activeLeafId: targetLeafId } : {}),
      modelId: selectedModelId, strengthProfile,
      workspacePath: selectedWorkspacePath || undefined, harnessMode, executionPlane,
      startInstruction: settings.startInstruction, memory, skills, hostCapabilities, models, invalidate,
    });
    if (seq === promptCompileSeqRef.current) setCompiledPrompt(tagCompiledPromptPreview(compiled, { sessionId: activeSessionId, modelId: selectedModelId, strengthProfile, harnessMode, executionPlane, workspacePath: selectedWorkspacePath || undefined }));
  }, [activeSessionId, selectedModelId, strengthProfile, selectedWorkspacePath, harnessMode, executionPlane, settings.startInstruction, memory, skills, hostCapabilities, models]);
  refreshCompiledPromptRef.current = refreshCompiledPrompt;
  useEffect(() => {
    if ((!rightSidebarOpen || rightSidebarTab !== 'prompts') && !modals.settings) return;
    const timer = setTimeout(() => { void refreshCompiledPrompt(false); }, 180);
    return () => clearTimeout(timer);
  }, [refreshCompiledPrompt, rightSidebarOpen, rightSidebarTab, modals.settings]);

  const activeSession = useMemo(() => sessions.find((s) => s.sessionId === activeSessionId) ?? null, [sessions, activeSessionId]);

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

  const syncActiveSessionConfig = useCallback((patch: Partial<Pick<PersistentChatSession, 'modelId' | 'effort' | 'agentId' | 'strengthProfile' | 'harnessMode' | 'executionPlane'>>) => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    setSessions((prev) => prev.map((s) => (s.sessionId === sid ? { ...s, ...patch } : s)));
    void updateProductSession(sid, patch);
  }, []);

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
    pendingApproval, setPendingApproval, setActivePageState,
    setSessions, setStreamingRun, setLastRunAborted, setQueuedBySession, setCheckpoints,
    setCompiledPrompt, setActiveSessionId, enqueuePrompt, removeQueuedPrompt, pushToast, refreshAgentHub,
    onOpenModelSettings: openModelSettings,
    refreshBootstrap, activeSessionIdRef, sessionsRef, streamingRunRef, queuedBySessionRef,
    runAbortRef, manualAbortedRef, startingRunRef, runEpochRef, activeRunSettledRef,
    deletedSessionIdsRef, sendPromptRef,
  });

  const saveGatewayBaseUrl = useCallback(async (url: string) => {
    resetStateForGatewaySwitch({
      runEpochRef, runAbortRef, manualAbortedRef, setLastRunAborted, streamingRunRef, setStreamingRun,
      liveEntriesRef, activeRunSettledRef, queuedBySessionRef, setQueuedBySession, setPendingApproval,
      selectSessionAbortRef, selectSessionSeqRef, promptCompileSeqRef, setActiveSessionId, sessionsRef,
      setSessions, setSessionsUnavailable, settingsRef, setSettings, setWorkspaces, setSelectedWorkspacePathState,
      workspaceExplicitlyClearedRef, setHistory, setCheckpoints, setMemory, setSkills, setModels, composerRef,
      setOsmatHome, setCompiledPrompt, setServerVersion, setHostCapabilities, setMagpieConnected, setAgents,
      setAndroidStatus, hydratedSessionLruRef, deletedSessionIdsRef, setGatewayBaseUrl,
    }, url);
    await refreshBootstrap();
    pushToast(url.trim() ? '已保存服务地址并重新连接' : '已恢复默认本机自动连接');
  }, [refreshBootstrap, pushToast, setActiveSessionId, setAgents, setAndroidStatus, setMemory, setSkills, setWorkspaces]);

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

  useEffect(() => registerWakeFreshnessListeners({
    connectionMode,
    sessionsRef,
    activeSessionIdRef,
    streamingRunRef,
    startingRunRef,
    deletedSessionIdsRef,
    setSessions,
    reattachActiveSessionRun: (sid) => reattachActiveSessionRunRef.current(sid),
    loadHistory,
  }), [connectionMode, loadHistory]);

  const createNewSession = useCallback(async (opts?: {
    title?: string; workspacePath?: string; agentId?: string; strengthProfile?: ModelStrengthProfile;
    modelId?: string; harnessMode?: HarnessMode; executionPlane?: ExecutionPlane; initialPrompt?: string;
  }) => {
    const created = await createProductSession({
      title: opts?.title ?? (firstPromptTitle(opts?.initialPrompt ?? '') || '新建对话'),
      workspacePath: opts?.workspacePath ?? (selectedWorkspacePath || undefined),
      agentId: opts?.agentId ?? (selectedAgentId || 'osmat'),
      strengthProfile: opts?.strengthProfile ?? strengthProfile,
      effort: effortLevel,
      modelId: opts?.modelId ?? selectedModelId, harnessMode: opts?.harnessMode ?? harnessMode, executionPlane: opts?.executionPlane ?? executionPlane,
    });
    deletedSessionIdsRef.current.delete(created.sessionId);
    if (!activeSessionIdRef.current) {
      if (quotesByScopeRef.current[WELCOME_ATTACHMENT_SCOPE]?.length) {
        setQuotesByScope((prev) => migrateScopedItemsInRecord(prev, WELCOME_ATTACHMENT_SCOPE, created.sessionId));
      }
      if (imagesByScopeRef.current[WELCOME_ATTACHMENT_SCOPE]?.length) {
        setImagesByScope((prev) => migrateScopedItemsInRecord(prev, WELCOME_ATTACHMENT_SCOPE, created.sessionId));
      }
    }
    setSessions((prev) => sortSessionsList([created, ...prev.filter((s) => s.sessionId !== created.sessionId)]));
    setActiveSessionId(created.sessionId); setActivePageState('chat'); setDrawerOpen(false);
    if (opts?.initialPrompt?.trim()) void sendPromptRef.current(opts.initialPrompt.trim(), created.sessionId);
    return created.sessionId;
  }, [selectedWorkspacePath, selectedAgentId, strengthProfile, selectedModelId, effortLevel, harnessMode, executionPlane, setActiveSessionId, setDrawerOpen]);

  const renameSession = useCallback(async (id: string, title: string) => {
    const clean = title.trim(); if (!clean) return;
    const prevTitle = sessionsRef.current.find((s) => s.sessionId === id)?.title;
    setSessions((prev) => prev.map((s) => (s.sessionId === id ? { ...s, title: clean } : s)));
    const updated = await updateProductSession(id, { title: clean }).catch(() => null);
    if (!updated) {
      if (prevTitle !== undefined) setSessions((prev) => prev.map((s) => (s.sessionId === id ? { ...s, title: prevTitle } : s)));
      pushToast('重命名对话失败，请检查服务连接');
    }
  }, [pushToast]);
  const togglePinSession = useCallback(async (id: string) => {
    const target = sessionsRef.current.find((s) => s.sessionId === id); if (!target) return;
    const prevPinned = Boolean(target.pinned);
    const pinned = !prevPinned;
    setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === id ? { ...s, pinned } : s))));
    const updated = await updateProductSession(id, { pinned }).catch(() => null);
    if (!updated) {
      setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === id ? { ...s, pinned: prevPinned } : s))));
      pushToast('更新置顶状态失败，请检查服务连接');
    }
  }, [pushToast]);
  const archiveSession = useCallback(async (id: string, archived = true, fromMirror = false) => {
    const updated = await updateProductSession(id, { archived }).catch(() => null);
    if (!updated) {
      if (!fromMirror) pushToast(archived ? '归档对话失败，请检查服务连接' : '恢复对话失败，请检查服务连接');
      return false;
    }
    setSessions(prev => sortSessionsList(prev.map(s => s.sessionId === id ? { ...s, archived } : s)));
    if (fromMirror) return true;
    if (archived && activeSessionIdRef.current === id) setActiveSessionId('');
    else if (archived && pendingRestoreSessionIdRef.current === id) setPendingRestoreSessionId(null);
    if (archived) pushToast('对话已移入归档', '撤销', () => { void archiveSession(id, false); });
    else pushToast('已恢复对话');
    return true;
  }, [pushToast, setActiveSessionId, setPendingRestoreSessionId]);
  const deleteSession = useCallback(async (id: string) => {
    const snapshot = sessionsRef.current.find((s) => s.sessionId === id);
    const wasActive = activeSessionIdRef.current === id;
    deletedSessionIdsRef.current.add(id);
    clearSessionRunUsage(id);
    const nextQ = clearSessionQueueInRecord(queuedBySessionRef.current, id);
    queuedBySessionRef.current = nextQ;
    setQueuedBySession(nextQ);
    clearQuotes(id);
    clearImageAttachments(id);
    setPendingApproval((prev) => (prev?.sessionId === id ? null : prev));
    setSessions((prev) => prev.filter((s) => s.sessionId !== id));
    if (wasActive) setActiveSessionId('');
    else if (pendingRestoreSessionIdRef.current === id) setPendingRestoreSessionId(null);
    if (streamingRunRef.current?.sessionId === id) {
      const cur = streamingRunRef.current;
      const settling = activeRunSettledRef.current;
      runEpochRef.current += 1; manualAbortedRef.current = true; setLastRunAborted(true);
      runAbortRef.current?.abort(); streamingRunRef.current = null; runAbortRef.current = null;
      setStreamingDeltaSnapshot(null); setStreamingRun(null);
      const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
      await abortActiveProductRun(base, connectionMode, cur.runId);
      if (settling) await settling;
    }
    const ok = await deleteProductSession(id).catch(() => false);
    if (!ok) {
      deletedSessionIdsRef.current.delete(id);
      if (snapshot) setSessions((prev) => sortSessionsList([snapshot, ...prev.filter((s) => s.sessionId !== id)]));
      if (wasActive && !activeSessionIdRef.current) setActiveSessionId(id);
      pushToast('删除对话失败，已恢复本地列表');
      return;
    }
    pushToast('已删除该对话');
  }, [connectionMode, pushToast, setActiveSessionId, setPendingRestoreSessionId]);
  const branchFromEntry = useCallback(async (sessionId: string, entryId: string) => {
    const branched = await branchProductSession(sessionId, entryId, sessionsRef.current.find((s) => s.sessionId === sessionId));
    if (!branched) { pushToast('无法从此处创建分支'); return; }
    setSessions((prev) => sortSessionsList([branched, ...prev.filter((s) => s.sessionId !== branched.sessionId)]));
    setActiveSessionId(branched.sessionId); setActivePageState('chat'); pushToast('已创建分支对话');
  }, [pushToast, setActiveSessionId]);
  const exportSessionMarkdown = useCallback(async (sessionId: string) => {
    const out = await exportProductSessionMarkdown(sessionId, sessionsRef.current.find((s) => s.sessionId === sessionId));
    if (!out) { pushToast('未找到可导出的对话'); return; }
    if (typeof document !== 'undefined') {
      const url = URL.createObjectURL(new Blob([out.markdown], { type: 'text/markdown;charset=utf-8' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: out.filename });
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    }
    pushToast(`已导出 ${out.filename}`);
  }, [pushToast]);

  const rollbackCheckpoint = useCallback(async (checkpointId: string) => {
    const res = await rollbackProductCheckpoint(checkpointId);
    if (!res.ok || !res.checkpoint) { pushToast(res.error ?? '回滚失败'); return; }
    setCheckpoints((prev) => prev.map((c) => (c.checkpointId === checkpointId ? res.checkpoint! : c)));
    pushToast(`已恢复文件 ${res.checkpoint.filePath}`);
  }, [pushToast]);

  const updateSettings = useCallback(async (patch: ProductSettingsPatch): Promise<boolean> => {
    const outcome = await updateProductSettings(patch, settingsRef.current);
    setSettings(outcome.settings);
    if (outcome.ok) {
      pushToast('设置已保存');
      return true;
    }
    pushToast(outcome.error ?? '保存设置失败，请检查服务连接');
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
    searchJumpTarget, clearSearchJumpTarget, jumpToSessionEntry, exportSessionMarkdown, selectedModelId, setSelectedModelId,
    strengthProfile, setStrengthProfile, harnessMode, setHarnessMode, executionPlane, setExecutionPlane,
    effortLevel, setEffortLevel,
    get composerText() { return getComposerText(); },
    setComposerText: setComposerTextValue,
    quotes, addQuote, removeQuote, clearQuotes,
    attachedImages, addImageAttachments, removeImageAttachment, clearImageAttachments,
    streamingRun, lastRunAborted, queuedPrompt, queuedPromptEntry, queuedPrompts, sendPrompt, steerActiveRun,
    enqueuePrompt, removeQueuedPrompt, promoteQueuedPromptToSteer, abortRun, pendingApproval,
    resolvePendingApproval, retryLastTurn, regenerateFromEntry, editUserEntryAndRerun, checkpoints, rollbackCheckpoint, settings, updateSettings, compiledPrompt,
    refreshCompiledPrompt, memory, mutateMemory, skills, toggleSkill, createSkill, patchSkill, deleteSkill,
    terminalEngine, setTerminalEngine, terminalCwd, terminalBusy, terminalHistory, commandHistoryRing,
    execTerminalCommand, cancelTerminalCommand, clearTerminalHistory, sendTerminalToChat, androidStatus, refreshAndroidStatus,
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
    searchJumpTarget, clearSearchJumpTarget, jumpToSessionEntry, exportSessionMarkdown, selectedModelId, setSelectedModelId, strengthProfile,
    setStrengthProfile, harnessMode, setHarnessMode, executionPlane, setExecutionPlane, effortLevel,
    quotes, addQuote, removeQuote, clearQuotes, attachedImages, addImageAttachments, removeImageAttachment, clearImageAttachments,
    streamingRun, lastRunAborted, queuedPrompt, queuedPromptEntry, queuedPrompts,
    sendPrompt, steerActiveRun, enqueuePrompt, removeQueuedPrompt, promoteQueuedPromptToSteer, abortRun, pendingApproval, resolvePendingApproval,
    retryLastTurn, regenerateFromEntry, editUserEntryAndRerun, checkpoints,
    rollbackCheckpoint, settings, updateSettings, compiledPrompt, refreshCompiledPrompt, memory, mutateMemory, skills,
    toggleSkill, createSkill, patchSkill, deleteSkill, terminalEngine, terminalCwd, terminalBusy, terminalHistory,
    commandHistoryRing, execTerminalCommand, cancelTerminalCommand, clearTerminalHistory, sendTerminalToChat, androidStatus,
    refreshAndroidStatus, invokeShizukuAction, invokeTermuxAction, invokeMediaAction, toasts, pushToast, dismissToast, pauseToast, resumeToast,
  ]);
}
