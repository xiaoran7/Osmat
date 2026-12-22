/**
 * Osmat v2.1.1 Production React Store (`useProductStore.ts`).
 * - Conversation-first workflow: zero-modal New Session, inline Agent / Workspace / Strength Profile selection
 * - Embedded AgentHub CLI process manager (`spawn`, `interrupt`, `release`, `detach`, `release-idle`)
 * - Collapsible Right Context Sidebar (`Overview`, `Review`, `Files`, `Terminal`, `Prompts`, `Devices`, `Processes`)
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { firstPromptTitle } from '../lib/codexTranscript';
import { supportedReasoningEffort } from '@osmat/protocol';
import type {
  CompiledSystemPrompt, ExecutionPlane, FileCheckpointRecord,
  HarnessMode, ModelDescriptor, ModelStrengthProfile,
  PersistentChatSession, ProductHostCapabilities, WireImageAttachment,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, ComposerImageAttachment, ConnectionRuntimeMode, MainPageId, OsmatHomeMetadata, OsmatProductStore,
  PendingRuntimeApproval, ProductEffortLevel, ProductSettingsPatch, ProductSettingsState, ProductToast,
  QueuedFollowUpItem, QuotedSnippet, RightSidebarTabId, ScopedQueuedPrompt, SessionFilterKind,
} from '../types/product';
import {
  appendQueuedItemToRecord, clearSessionQueueInRecord, createQueuedFollowUpItem,
  mergeSessionEntriesPreservingLive, removeQueuedItemFromRecord, resolveAttachmentScopeKey,
  WELCOME_ATTACHMENT_SCOPE,
} from './productSessionTree';
import { ensureDesktopLocalHub, isTauriDesktopHost } from '../utils/tauriHostBridge';
import {
  DEFAULT_BUILTIN_AGENTS, DEFAULT_HOST_CAPABILITIES, DEFAULT_PRODUCT_SETTINGS,
  branchProductSession, compileProductPrompt, createProductSession, deleteProductSession,
  exportProductSessionMarkdown, fetchProductBootstrap, fetchProductCheckpoints, fetchHubSessionSummaries, fetchProductSession, getActiveConnectionInfo,
  getStoredGatewayBaseUrl, readCachedProductBootstrap, resolveHubApiUrl,
  rollbackProductCheckpoint, setStoredGatewayBaseUrl, sortSessionsList,
  updateProductSession, updateProductSettings,
} from './productApiClient';
import { abortActiveProductRun, fetchActiveProductRuns, setDesktopHubToken } from './productSseClient';
import { useProductRunActions } from './productRunActions';
import { safeSetStorage } from '../utils/experienceContinuity';
import {
  composerKey, localComposerDefaults, readLocalMode, rememberLocalMode, rememberLocalModel,
} from './composerPreferences';
import { lastUsageBySession, getComposerText, setComposerTextValue, setStreamingDeltaSnapshot } from './ephemeralStores';
import {
  RIGHT_SIDEBAR_OPEN_KEY, RIGHT_SIDEBAR_WIDTH_KEY, SIDEBAR_COLLAPSED_KEY, SIDEBAR_WIDTH_KEY,
  clampRightSidebarWidth, mergeBootstrapSessionsPreservingEntries, mergeCheckpointsPreservingDiffs, mergeFetchedCheckpoints, mergeSkillsPreservingContent, pruneCachedSessionEntries, recordHydratedSession, readInitialRightSidebarOpen,
  readInitialRightSidebarWidth, readInitialSidebarCollapsed, readInitialSidebarWidth,
  resolveActiveQueuedPrompt, upsertDeduplicatedToast,
  useProductStoreAux,
} from './useProductStoreAux';
import { useVisibleApprovals } from './useVisibleApprovals';

export { resolveActiveQueuedPrompt };

export function useProductStore(): OsmatProductStore {
  const [activePageState, setActivePageState] = useState<MainPageId>('chat');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readInitialSidebarCollapsed);
  const [sidebarWidth, setSidebarWidthState] = useState<number>(readInitialSidebarWidth);
  const [rightSidebarOpen, setRightSidebarOpenState] = useState<boolean>(readInitialRightSidebarOpen);
  const [rightSidebarWidth, setRightSidebarWidthState] = useState<number>(readInitialRightSidebarWidth);
  const [rightSidebarTab, setRightSidebarTab] = useState<RightSidebarTabId>('overview');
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

  const setRightSidebarOpen = useCallback((open: boolean) => {
    setRightSidebarOpenState(open);
    try { localStorage.setItem(RIGHT_SIDEBAR_OPEN_KEY, String(open)); } catch { /* ignore */ }
  }, []);

  const openContextSidebar = useCallback((tab?: RightSidebarTabId) => {
    if (tab) setRightSidebarTab(tab);
    setRightSidebarOpen(true);
  }, [setRightSidebarOpen]);

  // Route legacy page switches (`terminal` / `prompts` / `devices`) smoothly into the Right Context Sidebar
  const setActivePage = useCallback((page: MainPageId) => {
    if (page === 'chat') {
      setActivePageState('chat');
      return;
    }
    setActivePageState('chat');
    setRightSidebarTab(page);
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
  const [selectedAgentId, setSelectedAgentIdState] = useState(initialComposer?.agentId ?? 'osmat');
  const [selectedWorkspacePath, setSelectedWorkspacePathState] = useState(initialComposer?.workspacePath ?? '');

  const [sessions, setSessions] = useState<PersistentChatSession[]>(initialBoot?.sessions ?? []);
  // Until the first live list arrives, cached sessions are for display only.
  const [sessionsUnavailable, setSessionsUnavailable] = useState<boolean>();
  const [history, setHistory] = useState<{ id: string; state: 'loading' | 'failed' } | null>(null);
  const [activeSessionId, setActiveSessionIdState] = useState<string>('');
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
  const [toasts, setToasts] = useState<ProductToast[]>([]);

  const activeSessionIdRef = useRef<string>('');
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
  const settingsRef = useRef<ProductSettingsState>(DEFAULT_PRODUCT_SETTINGS);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const liveToastIdsRef = useRef<Set<string>>(new Set());
  const toastsRef = useRef<ProductToast[]>([]);
  const sidebarCollapsedRef = useRef<boolean>(sidebarCollapsed);
  const workspaceExplicitlyClearedRef = useRef<boolean>(false);
  const sendPromptRef = useRef<
    (overrideText?: string, targetSessionId?: string, opts?: { queuedId?: string; images?: WireImageAttachment[]; truncateBeforeEntryId?: string; branchParentId?: string | null }) => Promise<void>
  >(async () => {});
  const reattachActiveSessionRunRef = useRef<(sessionId: string) => Promise<void>>(async () => {});

  sessionsRef.current = sessions;
  settingsRef.current = settings;
  toastsRef.current = toasts;
  sidebarCollapsedRef.current = sidebarCollapsed;
  quotesByScopeRef.current = quotesByScope;
  imagesByScopeRef.current = imagesByScope;
  queuedBySessionRef.current = queuedBySession;
  const setActiveSessionId = useCallback((id: string) => { activeSessionIdRef.current = id; setActiveSessionIdState(id); }, []);

  const dismissToast = useCallback((id: string) => {
    liveToastIdsRef.current.delete(id);
    const t = toastTimersRef.current.get(id); if (t) { clearTimeout(t); toastTimersRef.current.delete(id); }
    const next = toastsRef.current.filter((item) => item.id !== id);
    toastsRef.current = next;
    setToasts(next);
  }, []);
  const pauseToast = useCallback((id: string) => {
    const t = toastTimersRef.current.get(id);
    if (t) { clearTimeout(t); toastTimersRef.current.delete(id); }
  }, []);
  const resumeToast = useCallback((id: string) => {
    if (!liveToastIdsRef.current.has(id) || toastTimersRef.current.has(id)) return;
    toastTimersRef.current.set(id, setTimeout(() => dismissToast(id), 1_800));
  }, [dismissToast]);
  const pushToast = useCallback((message: string, actionLabel?: string, onAction?: () => void) => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const incoming: ProductToast = { id, message, ...(actionLabel ? { actionLabel } : {}), ...(onAction ? { onAction } : {}) };
    const { next, activeId, evictedIds } = upsertDeduplicatedToast(toastsRef.current, incoming, 3);
    for (const evictedId of evictedIds) {
      liveToastIdsRef.current.delete(evictedId);
      const et = toastTimersRef.current.get(evictedId);
      if (et) { clearTimeout(et); toastTimersRef.current.delete(evictedId); }
    }
    const existingTimer = toastTimersRef.current.get(activeId);
    if (existingTimer) { clearTimeout(existingTimer); toastTimersRef.current.delete(activeId); }
    liveToastIdsRef.current.add(activeId);
    toastsRef.current = next;
    setToasts(next);
    toastTimersRef.current.set(activeId, setTimeout(() => dismissToast(activeId), actionLabel ? 5_500 : 3_400));
  }, [dismissToast]);
  useEffect(() => () => { for (const timer of toastTimersRef.current.values()) clearTimeout(timer); toastTimersRef.current.clear(); liveToastIdsRef.current.clear(); runAbortRef.current?.abort(); }, []);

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
  const clearQuotes = useCallback((scopeSessionId?: string) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId ?? activeSessionIdRef.current);
    setQuotesByScope((prev) => { if (!(scope in prev)) return prev; const next = { ...prev }; delete next[scope]; return next; });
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
  const clearImageAttachments = useCallback((scopeSessionId?: string) => {
    const scope = resolveAttachmentScopeKey(scopeSessionId ?? activeSessionIdRef.current);
    setImagesByScope((prev) => { if (!(scope in prev)) return prev; const next = { ...prev }; delete next[scope]; return next; });
  }, []);

  const {
    agents: rawAgents, setAgents, workspaces, setWorkspaces,
    refreshAgentHub, selectWorkspacePath, refreshWorkspaceGit, browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile,
    memory, setMemory, mutateMemory, skills, setSkills, refreshSkills, toggleSkill, createSkill, patchSkill, deleteSkill,
    terminalEngine, setTerminalEngine, terminalCwd, setTerminalCwd, terminalBusy, terminalHistory,
    commandHistoryRing, execTerminalCommand, clearTerminalHistory, sendTerminalToChat,
    androidStatus, setAndroidStatus, refreshAndroidStatus, invokeShizukuAction, invokeTermuxAction, invokeMediaAction,
  } = useProductStoreAux({
    selectedWorkspacePath, setSelectedWorkspacePathState, workspaceExplicitlyClearedRef,
    setSessions, activeSessionIdRef, setHostCapabilities, addQuote, pushToast,
  });
  const agents = rawAgents.length > 0 ? rawAgents : DEFAULT_BUILTIN_AGENTS;
  useEffect(() => {
    if (activeSessionId) return;
    const mode = readLocalMode(selectedAgentId, selectedWorkspacePath, settings.defaultHarnessMode);
    setHarnessModeState(mode.harnessMode);
    setStrengthProfileState(mode.strengthProfile);
  }, [activeSessionId, selectedAgentId, selectedWorkspacePath, settings.defaultHarnessMode]);

  const setSidebarWidth = useCallback((width: number) => {
    const clamped = Math.min(400, Math.max(248, Math.round(width))); setSidebarWidthState(clamped);
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped)); } catch { /* ignore */ }
  }, []);
  const setRightSidebarWidth = useCallback((width: number) => {
    const clamped = clampRightSidebarWidth(width); setRightSidebarWidthState(clamped);
    try { localStorage.setItem(RIGHT_SIDEBAR_WIDTH_KEY, String(clamped)); } catch { /* ignore */ }
  }, []);
  const toggleSidebarCollapsed = useCallback(() => {
    const next = !sidebarCollapsedRef.current;
    sidebarCollapsedRef.current = next;
    setSidebarCollapsed(next);
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(next)); } catch { /* ignore */ }
  }, []);

  const selectSessionAbortRef = useRef<AbortController | null>(null);
  const hydratedSessionLruRef = useRef<string[]>([]);
  const loadHistory = useCallback(async (id: string) => {
    const seq = ++selectSessionSeqRef.current;
    selectSessionAbortRef.current?.abort();
    const ctrl = new AbortController();
    selectSessionAbortRef.current = ctrl;
    setHistory({ id, state: 'loading' });
    const fresh = await fetchProductSession(id, ctrl.signal).catch(() => null);
    if (seq !== selectSessionSeqRef.current || activeSessionIdRef.current !== id || deletedSessionIdsRef.current.has(id)) return;
    if (!fresh || fresh.sessionId !== id || !Array.isArray(fresh.entries)) {
      setHistory({ id, state: 'failed' });
      return;
    }
    setHistory(null);
    recordHydratedSession(hydratedSessionLruRef.current, id);
    setSessions(previous => pruneCachedSessionEntries(hydratedSessionLruRef.current, sortSessionsList(previous.map(session => {
      if (session.sessionId !== id) return session;
      return streamingRunRef.current?.sessionId === id
        ? { ...fresh, entries: mergeSessionEntriesPreservingLive(fresh.entries, session.entries) } : fresh;
    })), id, streamingRunRef.current?.sessionId ?? null, getActiveConnectionInfo().mode !== 'browser-local'));
  }, []);

  const refreshBootstrap = useCallback(async () => {
    const boot = await fetchProductBootstrap();
    setServerVersion(boot.serverVersion);
    setConnectionMode(boot.connectionMode); setConnectionLabel(boot.connectionLabel);
    setSessionsUnavailable(Boolean(boot.sessionsUnavailable));
    if (!boot.sessionsUnavailable) setSessions((prev) => mergeBootstrapSessionsPreservingEntries(prev, boot.sessions));
    setMemory(boot.memory); setSkills((prev) => mergeSkillsPreservingContent(prev, boot.skills));
    setCheckpoints((prev) => mergeCheckpointsPreservingDiffs(prev, boot.checkpoints)); setSettings(boot.settings); setHostCapabilities(boot.hostCapabilities);
    setOsmatHome(boot.osmatHome ?? null);
    setModels(boot.models); setMagpieConnected(boot.magpieConnected); setAndroidStatus(boot.androidStatus);
    setAgents(boot.agents); setWorkspaces(boot.workspaces);
    const defaults = localComposerDefaults(boot);
    const defaultWs = defaults.workspacePath;
    if (defaultWs) setTerminalCwd(defaultWs);
    setSelectedModelIdState(prev => boot.models.some(model => model.id === prev) ? prev : defaults.modelId);
    if (!bootstrappedOnceRef.current) {
      bootstrappedOnceRef.current = true;
      restoreComposer(defaults);
      setExecutionPlaneState(boot.settings.defaultExecutionPlane);
      setSelectedWorkspacePathState(defaultWs);
      if (boot.hostCapabilities.platform === 'android') setTerminalEngine('builtin-shell');
      try {
        const qSession = new URLSearchParams(window.location.search).get('session')?.trim();
        const found = qSession ? boot.sessions.find((s) => s.sessionId === qSession) : undefined;
        if (found) {
          setActiveSessionId(found.sessionId);
          setEffortLevelState(found.effort ?? '');
          if (found.modelId) setSelectedModelIdState(found.modelId);
          setHarnessModeState(found.harnessMode);
          setExecutionPlaneState(found.executionPlane);
          setSelectedAgentIdState(found.agentId || 'osmat');
          setStrengthProfileState(found.strengthProfile ?? 'auto');
          if (found.workspacePath) {
            setSelectedWorkspacePathState(found.workspacePath);
            setTerminalCwd(found.workspacePath);
          }
          if (found.entries.length === 0) void loadHistory(found.sessionId);
        } else if (boot.connectionMode === 'android-standalone' || boot.connectionMode === 'server-hub') {
          const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
          void fetchActiveProductRuns(base).then((runs) => {
            const live = runs.find((r) => !r.finished && r.sessionId);
            if (!live || activeSessionIdRef.current || deletedSessionIdsRef.current.has(live.sessionId)) return;
            const liveSession = sessionsRef.current.find((s) => s.sessionId === live.sessionId)
              ?? boot.sessions.find((s) => s.sessionId === live.sessionId);
            if (!liveSession) {
              const nowIso = live.startedAt || new Date().toISOString();
              const placeholder: PersistentChatSession = {
                sessionId: live.sessionId, title: '正在执行的对话', createdAt: nowIso, updatedAt: nowIso,
                pinned: false, archived: false, workspaceLabel: '',
                modelId: boot.settings.defaultModelId || boot.models[0]?.id || '', agentId: 'osmat',
                strengthProfile: 'auto', harnessMode: boot.settings.defaultHarnessMode,
                executionPlane: boot.settings.defaultExecutionPlane, entries: [], todos: [],
              };
              setSessions((prev) => (prev.some((s) => s.sessionId === live.sessionId) ? prev : sortSessionsList([placeholder, ...prev])));
            } else {
              if (liveSession.modelId) setSelectedModelIdState(liveSession.modelId);
              setHarnessModeState(liveSession.harnessMode);
              setExecutionPlaneState(liveSession.executionPlane);
              setSelectedAgentIdState(liveSession.agentId || 'osmat');
              setStrengthProfileState(liveSession.strengthProfile ?? 'auto');
              if (liveSession.workspacePath) {
                setSelectedWorkspacePathState(liveSession.workspacePath);
                setTerminalCwd(liveSession.workspacePath);
              }
            }
            setEffortLevelState(liveSession?.effort ?? '');
            setActiveSessionId(live.sessionId);
            if (!liveSession?.entries.length) void loadHistory(live.sessionId);
          });
        }
      } catch { /* ignore */ }
    } else if (defaultWs && !workspaceExplicitlyClearedRef.current) {
      setSelectedWorkspacePathState((prev) => prev || defaultWs);
    }
  }, [loadHistory, restoreComposer, setActiveSessionId]);
  useEffect(() => { void refreshBootstrap(); }, [refreshBootstrap]);
  useEffect(() => {
    if (!isTauriDesktopHost() || connectionMode !== 'browser-local') return;
    let cancelled = false;
    const wakeAndRefresh = async () => {
      const st = await ensureDesktopLocalHub();
      const tok = st?.apiToken || st?.api_token;
      if (tok) setDesktopHubToken(tok);
      if (!cancelled) await refreshBootstrap();
    };
    const timers = [400, 1_100, 2_400, 4_800].map((delay) => window.setTimeout(() => { void wakeAndRefresh(); }, delay));
    return () => {
      cancelled = true;
      for (const id of timers) window.clearTimeout(id);
    };
  }, [connectionMode, refreshBootstrap]);

  const refreshCompiledPrompt = useCallback(async (invalidate = false) => {
    const seq = ++promptCompileSeqRef.current;
    const compiled = await compileProductPrompt({
      sessionId: activeSessionId || undefined, modelId: selectedModelId, strengthProfile,
      workspacePath: selectedWorkspacePath || undefined, harnessMode, executionPlane,
      startInstruction: settings.startInstruction, memory, skills, hostCapabilities, models, invalidate,
    });
    if (seq === promptCompileSeqRef.current) setCompiledPrompt(compiled);
  }, [activeSessionId, selectedModelId, strengthProfile, selectedWorkspacePath, harnessMode, executionPlane, settings.startInstruction, memory, skills, hostCapabilities, models]);
  useEffect(() => {
    if ((!rightSidebarOpen || rightSidebarTab !== 'prompts') && !modals.settings) return;
    const timer = setTimeout(() => { void refreshCompiledPrompt(false); }, 180);
    return () => clearTimeout(timer);
  }, [refreshCompiledPrompt, rightSidebarOpen, rightSidebarTab, modals.settings]);

  const saveGatewayBaseUrl = useCallback(async (url: string) => {
    setStoredGatewayBaseUrl(url); setGatewayBaseUrl(getStoredGatewayBaseUrl());
    await refreshBootstrap();
    pushToast(url.trim() ? '已保存服务地址并重新连接' : '已恢复默认本机自动连接');
  }, [refreshBootstrap, pushToast]);

  const activeSession = useMemo(() => sessions.find((s) => s.sessionId === activeSessionId) ?? null, [sessions, activeSessionId]);

  const selectSession = useCallback((id: string) => {
    const alreadyActive = activeSessionIdRef.current === id;
    setActiveSessionId(id); setActivePageState('chat'); setDrawerOpen(false);
    const found = sessionsRef.current.find((s) => s.sessionId === id);
    if (found) {
      setSelectedModelIdState(found.modelId);
      setEffortLevelState(found.effort ?? '');
      setHarnessModeState(found.harnessMode);
      setExecutionPlaneState(found.executionPlane);
      setSelectedAgentIdState(found.agentId || 'osmat');
      setStrengthProfileState(found.strengthProfile ?? 'auto');
      if (found.workspacePath) {
        workspaceExplicitlyClearedRef.current = false;
        setSelectedWorkspacePathState(found.workspacePath);
        setTerminalCwd(found.workspacePath);
      } else if (found.workspaceLabel === '') {
        workspaceExplicitlyClearedRef.current = true;
        setSelectedWorkspacePathState('');
      }
    }
    void loadHistory(id);
    if (alreadyActive) void reattachActiveSessionRunRef.current(id);
  }, [loadHistory, setActiveSessionId, setDrawerOpen]);

  const openWelcome = useCallback(() => {
    selectSessionSeqRef.current += 1;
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
    setEffortLevelState(effort);
    rememberLocalModel(selectedAgentId, selectedModelId, effort);
    syncActiveSessionConfig({ effort });
  }, [selectedAgentId, selectedModelId, syncActiveSessionConfig]);
  const setSelectedModelId = useCallback((modelId: string) => {
    const effort = supportedReasoningEffort(effortLevel, models.find(model => model.id === modelId)?.supportedEfforts);
    rememberLocalModel(selectedAgentId, modelId, effort);
    setEffortLevelState(effort);
    setSelectedModelIdState(modelId);
    syncActiveSessionConfig({ modelId, effort });
  }, [selectedAgentId, models, effortLevel, syncActiveSessionConfig]);
  const setSelectedAgentId = useCallback((agentId: string) => {
    const next = localComposerDefaults({ agents, models, workspaces, hostCapabilities, settings }, agentId, selectedWorkspacePath);
    safeSetStorage('local', composerKey('agent'), next.agentId);
    restoreComposer(next);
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
    refreshBootstrap, activeSessionIdRef, sessionsRef, streamingRunRef, queuedBySessionRef,
    runAbortRef, manualAbortedRef, startingRunRef, runEpochRef, activeRunSettledRef,
    deletedSessionIdsRef, sendPromptRef,
  });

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
  }, [connectionMode, activeSessionId, reattachActiveSessionRun]);

  useEffect(() => {
    if (typeof window === 'undefined' || (connectionMode !== 'server-hub' && connectionMode !== 'android-standalone')) return;
    let refreshing = false;
    let disposed = false;
    let lastWakeAt = 0;
    const onWake = (ev?: Event) => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (ev?.type !== 'online' && now - lastWakeAt < 1_000) return;
      lastWakeAt = now;
      if (connectionMode === 'server-hub' && !refreshing) {
        refreshing = true;
        const before = sessionsRef.current;
        void fetchHubSessionSummaries().then(rows => {
          if (!rows || disposed) return;
          setSessions(prev => prev === before && !streamingRunRef.current
            ? mergeBootstrapSessionsPreservingEntries(prev, rows) : prev);
        }).finally(() => { refreshing = false; });
      }
      const sid = activeSessionIdRef.current;
      if (sid && !streamingRunRef.current) void reattachActiveSessionRunRef.current(sid);
    };
    window.addEventListener('focus', onWake);
    window.addEventListener('online', onWake);
    document.addEventListener('visibilitychange', onWake);
    return () => {
      disposed = true;
      window.removeEventListener('focus', onWake);
      window.removeEventListener('online', onWake);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, [connectionMode]);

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
      const welcomeQuotes = quotesByScopeRef.current[WELCOME_ATTACHMENT_SCOPE];
      if (welcomeQuotes && welcomeQuotes.length > 0) {
        setQuotesByScope((prev) => {
          const next = { ...prev, [created.sessionId]: [...(prev[created.sessionId] ?? []), ...welcomeQuotes] };
          delete next[WELCOME_ATTACHMENT_SCOPE];
          return next;
        });
      }
      const welcomeImages = imagesByScopeRef.current[WELCOME_ATTACHMENT_SCOPE];
      if (welcomeImages && welcomeImages.length > 0) {
        setImagesByScope((prev) => {
          const next = { ...prev, [created.sessionId]: [...(prev[created.sessionId] ?? []), ...welcomeImages] };
          delete next[WELCOME_ATTACHMENT_SCOPE];
          return next;
        });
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
    if (archived) pushToast('对话已移入归档', '撤销', () => { void archiveSession(id, false); });
    else pushToast('已恢复对话');
    return true;
  }, [pushToast, setActiveSessionId]);
  const deleteSession = useCallback(async (id: string) => {
    const snapshot = sessionsRef.current.find((s) => s.sessionId === id);
    const wasActive = activeSessionIdRef.current === id;
    deletedSessionIdsRef.current.add(id);
    lastUsageBySession.delete(id);
    const nextQ = clearSessionQueueInRecord(queuedBySessionRef.current, id);
    queuedBySessionRef.current = nextQ;
    setQueuedBySession(nextQ);
    clearQuotes(id);
    clearImageAttachments(id);
    setPendingApproval((prev) => (prev?.sessionId === id ? null : prev));
    setSessions((prev) => prev.filter((s) => s.sessionId !== id));
    if (wasActive) setActiveSessionId('');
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
  }, [connectionMode, pushToast, setActiveSessionId]);
  const branchFromEntry = useCallback(async (sessionId: string, entryId: string) => {
    const branched = await branchProductSession(sessionId, entryId, sessionsRef.current.find((s) => s.sessionId === sessionId));
    if (!branched) { pushToast('无法从此处创建分支'); return; }
    setSessions((prev) => sortSessionsList([branched, ...prev.filter((s) => s.sessionId !== branched.sessionId)]));
    setActiveSessionId(branched.sessionId); setActivePageState('chat'); pushToast('已创建分支对话');
  }, [pushToast, setActiveSessionId]);
  const switchSessionBranchLeaf = useCallback(async (sessionId: string, leafId: string) => {
    const cleanSid = sessionId.trim(), cleanLeaf = leafId.trim();
    if (!cleanSid || !cleanLeaf) return;
    const hasLeaf = Boolean(sessionsRef.current.find((s) => s.sessionId === cleanSid)?.entries.some((e) => e.id === cleanLeaf));
    setSessions((prev) => prev.map((s) => (s.sessionId === cleanSid ? { ...s, activeLeafId: cleanLeaf } : s)));
    await updateProductSession(cleanSid, { activeLeafId: cleanLeaf }).catch(() => null);
    if (!hasLeaf && activeSessionIdRef.current === cleanSid) await loadHistory(cleanSid);
  }, [loadHistory]);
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

  const refreshCheckpoints = useCallback(async (sessionId?: string): Promise<FileCheckpointRecord[]> => {
    const fetched = await fetchProductCheckpoints(sessionId).catch(() => null);
    if (fetched) setCheckpoints((prev) => mergeFetchedCheckpoints(prev, fetched, sessionId));
    return fetched ?? [];
  }, []);
  const rollbackCheckpoint = useCallback(async (checkpointId: string) => {
    const res = await rollbackProductCheckpoint(checkpointId);
    if (!res.ok || !res.checkpoint) { pushToast(res.error ?? '回滚失败'); return; }
    setCheckpoints((prev) => prev.map((c) => (c.checkpointId === checkpointId ? res.checkpoint! : c)));
    pushToast(`已恢复文件 ${res.checkpoint.filePath}`);
  }, [pushToast]);
  const updateSettings = useCallback(async (patch: ProductSettingsPatch): Promise<boolean> => {
    const outcome = await updateProductSettings(patch, settingsRef.current);
    setSettings(outcome.settings);
    pushToast(outcome.ok ? '设置已保存' : (outcome.error ?? '保存设置失败，请检查服务连接'));
    return outcome.ok;
  }, [pushToast]);

  return useMemo<OsmatProductStore>(() => ({
    activePage: activePageState, setActivePage, sidebarCollapsed, toggleSidebarCollapsed, sidebarWidth, setSidebarWidth,
    drawerOpen: modals.drawer, setDrawerOpen, rightSidebarOpen, setRightSidebarOpen, rightSidebarWidth, setRightSidebarWidth, rightSidebarTab, setRightSidebarTab,
    openContextSidebar, commandPaletteOpen: modals.palette, setCommandPaletteOpen,
    checkpointsModalOpen: modals.checkpoints, setCheckpointsModalOpen, settingsOpen: modals.settings, setSettingsOpen,
    launchModalOpen: modals.launch, setLaunchModalOpen, findInChatOpen: modals.find, setFindInChatOpen,
    findInChatQuery, setFindInChatQuery, serverVersion, connectionMode, connectionLabel, gatewayBaseUrl, saveGatewayBaseUrl,
    hostCapabilities, osmatHome, models, magpieConnected, refreshBootstrap, agents, selectedAgentId, setSelectedAgentId,
    workspaces, selectedWorkspacePath, selectWorkspacePath, refreshWorkspaceGit, browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile,
    refreshAgentHub,
    sessions, sessionsUnavailable, activeSessionId, activeSession, sessionFilter, setSessionFilter, sessionSearchQuery,
    sessionHistory: history?.id === activeSessionId ? history.state : undefined,
    setSessionSearchQuery, selectSession, openWelcome, createNewSession, renameSession, togglePinSession,
    archiveSession, deleteSession, branchFromEntry, switchSessionBranchLeaf, exportSessionMarkdown, selectedModelId, setSelectedModelId,
    strengthProfile, setStrengthProfile, harnessMode, setHarnessMode, executionPlane, setExecutionPlane,
    effortLevel, setEffortLevel,
    get composerText() { return getComposerText(); },
    setComposerText: setComposerTextValue,
    quotes, addQuote, removeQuote, clearQuotes,
    attachedImages, addImageAttachments, removeImageAttachment, clearImageAttachments,
    streamingRun, lastRunAborted, queuedPrompt, queuedPromptEntry, queuedPrompts, sendPrompt, steerActiveRun,
    enqueuePrompt, removeQueuedPrompt, promoteQueuedPromptToSteer, abortRun, pendingApproval,
    resolvePendingApproval, retryLastTurn, regenerateFromEntry, editUserEntryAndRerun, checkpoints, refreshCheckpoints, rollbackCheckpoint, settings, updateSettings, compiledPrompt,
    refreshCompiledPrompt, memory, mutateMemory, skills, refreshSkills, toggleSkill, createSkill, patchSkill, deleteSkill,
    terminalEngine, setTerminalEngine, terminalCwd, terminalBusy, terminalHistory, commandHistoryRing,
    execTerminalCommand, clearTerminalHistory, sendTerminalToChat, androidStatus, refreshAndroidStatus,
    invokeShizukuAction, invokeTermuxAction, invokeMediaAction, toasts, pushToast, dismissToast, pauseToast, resumeToast,
  }), [
    activePageState, setActivePage, sidebarCollapsed, toggleSidebarCollapsed, sidebarWidth, setSidebarWidth,
    modals.drawer, setDrawerOpen, rightSidebarOpen, setRightSidebarOpen, rightSidebarWidth, setRightSidebarWidth, rightSidebarTab, openContextSidebar,
    modals.palette, setCommandPaletteOpen, modals.checkpoints, setCheckpointsModalOpen, modals.settings, setSettingsOpen,
    modals.launch, setLaunchModalOpen, modals.find, setFindInChatOpen, findInChatQuery, serverVersion, connectionMode,
    connectionLabel, gatewayBaseUrl, saveGatewayBaseUrl, hostCapabilities, osmatHome, models, magpieConnected, refreshBootstrap,
    agents, selectedAgentId, setSelectedAgentId, workspaces, selectedWorkspacePath, selectWorkspacePath, refreshWorkspaceGit,
    browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile, refreshAgentHub,
    sessions, sessionsUnavailable, activeSessionId, activeSession, sessionFilter, history,
    sessionSearchQuery, selectSession, openWelcome, createNewSession, renameSession, togglePinSession, archiveSession,
    deleteSession, branchFromEntry, switchSessionBranchLeaf, exportSessionMarkdown, selectedModelId, setSelectedModelId, strengthProfile,
    setStrengthProfile, harnessMode, setHarnessMode, executionPlane, setExecutionPlane, effortLevel,
    quotes, addQuote, removeQuote, clearQuotes, attachedImages, addImageAttachments, removeImageAttachment, clearImageAttachments,
    streamingRun, lastRunAborted, queuedPrompt, queuedPromptEntry, queuedPrompts,
    sendPrompt, steerActiveRun, enqueuePrompt, removeQueuedPrompt, promoteQueuedPromptToSteer, abortRun, pendingApproval, resolvePendingApproval,
    retryLastTurn, regenerateFromEntry, editUserEntryAndRerun, checkpoints, refreshCheckpoints,
    rollbackCheckpoint, settings, updateSettings, compiledPrompt, refreshCompiledPrompt, memory, mutateMemory, skills, refreshSkills,
    toggleSkill, createSkill, patchSkill, deleteSkill, terminalEngine, terminalCwd, terminalBusy, terminalHistory,
    commandHistoryRing, execTerminalCommand, clearTerminalHistory, sendTerminalToChat, androidStatus,
    refreshAndroidStatus, invokeShizukuAction, invokeTermuxAction, invokeMediaAction, toasts, pushToast, dismissToast, pauseToast, resumeToast,
  ]);
}
