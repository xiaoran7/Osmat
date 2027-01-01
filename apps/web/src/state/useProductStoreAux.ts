/**
 * Osmat v2.4.4 — Auxiliary Store Slice & Pure Store Helpers (`useProductStoreAux.ts`).
 * - Sidebar localStorage readers, tool-arg summary & session-scoped queue resolver
 * - Skills, Declarative Memory, Built-in Terminal & Android Privilege/Media sub-hook
 * Author: Tanner
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { canAutoFocusInput } from '../utils/useImeCompositionGuard';
import { capturePendingSheetTrigger } from '../utils/useBottomSheetPhysics';
import { getActiveStoreMessages } from '../i18n/storeToastMessages';
import { isPlatformGatewayBuild } from '../lib/platformGateway';
import { composerKey } from './composerPreferences';
import { isBrowserOnline, OSMAT_POWER_RESUMED_EVENT, safeSetStorage } from '../utils/experienceContinuity';
import { ensureDesktopLocalHub, isTauriDesktopHost } from '../utils/tauriHostBridge';
import type {
  CompiledSystemPrompt,
  DeclarativeMemoryState,
  EmbeddedAgentDescriptor,
  MemoryMutationResult,
  MemoryTargetFile,
  NativeShizukuLiveStatus,
  NativeTermuxLiveStatus,
  PersistentChatSession,
  ProductHostCapabilities,
  SkillDocument,
  TerminalEngineKind,
  TerminalExecResult,
  WorkspaceDirectoryEntry,
} from '@osmat/protocol';
import type {
  ConnectionRuntimeMode,
  ProductSettingsState,
  RightSidebarTabId,
  ScopedQueuedPrompt,
  ShizukuControlAction,
  TerminalHistoryItem,
  TermuxControlAction,
  WorkspaceGitRefreshResult,
} from '../types/product';
import { isSameWorkspacePath, normalizeWorkspacePathKey } from '../components/composerWorkspaceSelection';
import {
  DEFAULT_PRODUCT_SETTINGS,
  browseProductDirectory,
  execProductTerminal,
  fetchAgentHubOverview,
  fetchHubSessionSummaries,
  fetchProductAndroidStatus,
  fetchProductWorkspaceFiles,
  fetchProductWorkspaceGit,
  invokeProductMedia,
  invokeProductShizuku,
  invokeProductTermux,
  mutateProductMemory,
  readProductWorkspaceFile,
  resolveHubApiUrl,
  selectProductWorkspace,
  sortSessionsList,
  updateProductSession,
} from './productApiClient';
import {
  EMPTY_DECLARATIVE_MEMORY,
  LS_PRODUCT_KEYS,
  type AndroidSessionOverlay,
  mapAndroidRecordToSession,
  readLocalJson,
  setDesktopHubToken,
} from './productSseClient';
import { fetchWithLoopbackTokenRetry } from './productSseReplayRecovery';
import { getBootstrapSwrScopeEpoch, resolveBootstrapSwrScopeKey } from './bootstrapSwrCache';
import { fetchProductSkills } from './productSkillsApi';
import { createBranchSwitcher, type BranchSwitcherHooks } from './productBranchSwitcher';
import { captureGatewayScopeGuard } from './productGatewaySwitch';
import { createProductSkillMutations } from './productSkillMutations';
import { useProductCommandsState } from './productCommandsApi';
import { useProductRulesState } from './productRulesApi';
import { useProductHooksState } from './productHooksApi';
import { pruneCachedSessionEntries, recordHydratedSession } from './productSessionTree';
import { asShizukuSnapshot } from './androidShizukuControl';
import {
  applyConfirmedSessionPatch,
  createSessionPatchSequence,
  mergeBootstrapSessionsPreservingEntries,
  shouldReloadActiveSessionOnWake,
  type MergeBootstrapSessionsOptions,
  type SessionPatchSequence,
} from './sessionPatchMerge';

export { upsertDeduplicatedToast, useProductToasts } from './useProductToasts';

export {
  createBranchSwitcher,
  mergeBootstrapSessionsPreservingEntries,
  pruneCachedSessionEntries,
  recordHydratedSession,
  shouldReloadActiveSessionOnWake,
  type BranchSwitcherHooks,
  type MergeBootstrapSessionsOptions,
};

export const SIDEBAR_WIDTH_KEY = 'osmat-sidebar-width';
export const SIDEBAR_COLLAPSED_KEY = 'osmat-sidebar-collapsed';
export const RIGHT_SIDEBAR_OPEN_KEY = 'osmat-right-sidebar-open';
export const RIGHT_SIDEBAR_WIDTH_KEY = 'osmat-right-sidebar-width';
export const RIGHT_SIDEBAR_MIN_WIDTH = 280;
export const RIGHT_SIDEBAR_MAX_WIDTH = 580;
export const RIGHT_SIDEBAR_DEFAULT_WIDTH = 356;

export function clampRightSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return RIGHT_SIDEBAR_DEFAULT_WIDTH;
  return Math.min(RIGHT_SIDEBAR_MAX_WIDTH, Math.max(RIGHT_SIDEBAR_MIN_WIDTH, Math.round(width)));
}

export function readInitialSidebarWidth(): number {
  try {
    const n = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(n) && n >= 220 && n <= 400) return Math.max(248, Math.round(n));
  } catch { /* ignore */ }
  return 268;
}

export function readInitialRightSidebarWidth(): number {
  try {
    const raw = localStorage.getItem(RIGHT_SIDEBAR_WIDTH_KEY);
    if (raw !== null) {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= RIGHT_SIDEBAR_MIN_WIDTH && n <= RIGHT_SIDEBAR_MAX_WIDTH) {
        return clampRightSidebarWidth(n);
      }
    }
  } catch { /* ignore */ }
  return RIGHT_SIDEBAR_DEFAULT_WIDTH;
}

export function readInitialSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

export function readInitialRightSidebarOpen(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia('(max-width: 1120px)').matches) return false;
  try {
    return localStorage.getItem(RIGHT_SIDEBAR_OPEN_KEY) === 'true';
  } catch {
    return false;
  }
}

export function summarizeToolArgs(input: Record<string, unknown>): string {
  for (const k of ['command', 'cmd', 'CommandLine', 'path', 'pattern', 'query', 'packageName', 'package_name', 'url', 'action']) {
    if (typeof input[k] === 'string' && String(input[k]).trim()) return String(input[k]).trim().slice(0, 80);
  }
  const raw = JSON.stringify(input);
  return raw === '{}' ? '' : raw.slice(0, 80);
}

export function resolveActiveQueuedPrompt(
  entry: ScopedQueuedPrompt | null,
  activeSessionId: string,
): string | null {
  if (!entry || !activeSessionId || entry.sessionId !== activeSessionId) return null;
  return entry.text;
}

export interface LocalSessionRestoreResolution {
  session: PersistentChatSession | null;
  source: 'query' | 'persisted' | null;
  keepPending: boolean;
}

export function shouldApplyBootstrapSkills(params: {
  startSkillsSeq: number;
  currentSkillsSeq: number;
  startConnectionMode: ConnectionRuntimeMode;
  bootConnectionMode: ConnectionRuntimeMode;
  selectedWorkspacePath: string;
  hydratedWorkspacePath: string | null;
}): boolean {
  if (params.bootConnectionMode !== params.startConnectionMode) return true;
  if (params.currentSkillsSeq !== params.startSkillsSeq) return false;
  const activeWorkspace = params.selectedWorkspacePath.trim();
  if (
    params.bootConnectionMode === 'server-hub'
    && activeWorkspace.length > 0
    && params.hydratedWorkspacePath === activeWorkspace
  ) {
    return false;
  }
  return true;
}

export function resolveBootstrapLocalSession(params: {
  sessions: readonly PersistentChatSession[];
  querySessionId?: string | null;
  pendingSessionId?: string | null;
  deletedSessionIds?: ReadonlySet<string>;
  connectionMode: ConnectionRuntimeMode;
  sessionsUnavailable?: boolean;
}): LocalSessionRestoreResolution {
  const { sessions, deletedSessionIds, connectionMode, sessionsUnavailable } = params;
  const queryId = params.querySessionId?.trim() || '';
  const pendingId = params.pendingSessionId?.trim() || '';
  const isDeleted = (id: string) => Boolean(deletedSessionIds?.has(id));
  const deferred = Boolean(sessionsUnavailable) || connectionMode === 'browser-local';
  if (queryId && !isDeleted(queryId)) {
    const found = sessions.find((s) => s.sessionId === queryId);
    if (found) return { session: found, source: 'query', keepPending: false };
    if (deferred) return { session: null, source: null, keepPending: Boolean(pendingId) };
  }
  if (pendingId && !isDeleted(pendingId)) {
    const found = sessions.find((s) => s.sessionId === pendingId);
    if (found) {
      return found.archived
        ? { session: null, source: null, keepPending: false }
        : { session: found, source: 'persisted', keepPending: false };
    }
    if (deferred) return { session: null, source: null, keepPending: true };
  }
  return { session: null, source: null, keepPending: false };
}

export function useDesktopLocalHubWakeup(
  connectionMode: ConnectionRuntimeMode,
  refreshBootstrap: () => Promise<unknown>,
): void {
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
}

export async function fetchWakeSessionSummaries(
  connectionMode: ConnectionRuntimeMode,
): Promise<PersistentChatSession[] | null> {
  if (connectionMode === 'server-hub') return fetchHubSessionSummaries();
  if (connectionMode !== 'android-standalone') return null;
  const url = resolveHubApiUrl('/v1/sessions?includeArchived=1&summary=1');
  try {
    const res = await fetchWithLoopbackTokenRetry(url, { signal: AbortSignal.timeout(3_500) });
    if (!res.ok || !(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) return null;
    const data = (await res.json()) as { sessions?: unknown };
    if (!Array.isArray(data?.sessions)) return null;
    const overlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    return sortSessionsList(
      data.sessions.map((record) => mapAndroidRecordToSession(record as Record<string, unknown>, overlay)),
    );
  } catch {
    return null;
  }
}

export function registerWakeFreshnessListeners(params: {
  connectionMode: ConnectionRuntimeMode;
  bootstrapped?: boolean;
  skipPeriodicReattach?: boolean;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  activeSessionIdRef: MutableRefObject<string>;
  streamingRunRef: MutableRefObject<unknown>;
  activeCompareRunRef?: MutableRefObject<unknown>;
  startingRunRef: MutableRefObject<boolean>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  reattachActiveSessionRun: (sessionId: string) => Promise<boolean>;
  loadHistory: (sessionId: string) => Promise<unknown>;
}): () => void {
  if (typeof window === 'undefined' || params.bootstrapped === false
    || (params.connectionMode !== 'server-hub' && params.connectionMode !== 'android-standalone')) {
    return () => {};
  }
  let refreshing = false;
  let disposed = false;
  let lastWakeAt = 0;
  const onWake = (ev?: Event) => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (ev?.type === OSMAT_POWER_RESUMED_EVENT && !isBrowserOnline()) return;
    const now = Date.now();
    if (ev?.type !== 'online' && ev?.type !== OSMAT_POWER_RESUMED_EVENT && now - lastWakeAt < 1_000) return;
    lastWakeAt = now;
    const sid = params.activeSessionIdRef.current;
    const hasLiveRun = Boolean(params.streamingRunRef.current || params.activeCompareRunRef?.current);
    const reattachPromise = !(!ev && params.skipPeriodicReattach) && sid && !hasLiveRun
      ? params.reattachActiveSessionRun(sid)
      : Promise.resolve(hasLiveRun);
    if (refreshing) return;
    refreshing = true;
    const before = params.sessionsRef.current;
    const beforeActive = sid ? before.find((s) => s.sessionId === sid) : undefined;
    void fetchWakeSessionSummaries(params.connectionMode)
      .finally(() => { refreshing = false; })
      .then(async (rows) => {
        if (disposed) return;
        if (rows) {
          params.setSessions((prev) => (prev === before && !params.streamingRunRef.current && !params.activeCompareRunRef?.current
            ? mergeBootstrapSessionsPreservingEntries(prev, rows, { preserveEntriesSessionId: sid, deletedSessionIds: params.deletedSessionIdsRef.current })
            : prev));
        }
        const attached = await reattachPromise;
        if (disposed || attached || !sid || params.activeSessionIdRef.current !== sid || params.deletedSessionIdsRef.current.has(sid)) return;
        if (params.streamingRunRef.current || params.startingRunRef.current || params.activeCompareRunRef?.current) return;
        const incomingActive = rows?.find((s) => s.sessionId === sid);
        const currentActive = params.sessionsRef.current.find((s) => s.sessionId === sid);
        if (shouldReloadActiveSessionOnWake(beforeActive, incomingActive, currentActive)) {
          void params.loadHistory(sid);
        }
      });
  };
  // Runs and conversations the hub starts itself reach an already focused window this way.
  const timer = params.connectionMode === 'server-hub' ? setInterval(() => onWake(), 30_000) : undefined;
  window.addEventListener('focus', onWake);
  window.addEventListener('online', onWake);
  window.addEventListener(OSMAT_POWER_RESUMED_EVENT, onWake);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onWake);
  return () => {
    disposed = true;
    clearInterval(timer);
    window.removeEventListener('focus', onWake);
    window.removeEventListener('online', onWake);
    window.removeEventListener(OSMAT_POWER_RESUMED_EVENT, onWake);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onWake);
  };
}

export function useProductStoreAux(params: {
  connectionMode: ConnectionRuntimeMode;
  bootstrapSeq?: number;
  hostPlatform?: string;
  selectedWorkspacePath: string;
  setSelectedWorkspacePathState: Dispatch<SetStateAction<string>>;
  workspaceExplicitlyClearedRef?: MutableRefObject<boolean>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  sessionsRef?: MutableRefObject<PersistentChatSession[]>;
  hydrateBranch?: BranchSwitcherHooks['hydrateBranch'];
  activeSessionIdRef: MutableRefObject<string>;
  gatewayScopeSeqRef?: MutableRefObject<number>;
  sessionPatchSeqRef?: MutableRefObject<SessionPatchSequence>;
  setCompiledPrompt?: Dispatch<SetStateAction<CompiledSystemPrompt | null>>;
  refreshCompiledPromptRef?: MutableRefObject<(invalidate?: boolean, overrideLeafId?: string | null) => Promise<void>>;
  setHostCapabilities: Dispatch<SetStateAction<ProductHostCapabilities>>;
  addQuote: (label: string, text: string) => void;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
}) {
  const {
    connectionMode, bootstrapSeq = 0, hostPlatform, selectedWorkspacePath, setSelectedWorkspacePathState, workspaceExplicitlyClearedRef,
    setSessions, sessionsRef, hydrateBranch, activeSessionIdRef, gatewayScopeSeqRef, sessionPatchSeqRef: externalPatchSeqRef, setCompiledPrompt, refreshCompiledPromptRef,
    setHostCapabilities, addQuote, pushToast,
  } = params;
  const localPatchSeqRef = useRef<SessionPatchSequence>(createSessionPatchSequence());
  const patchSeqRef = externalPatchSeqRef ?? localPatchSeqRef;

  const [agents, setAgents] = useState<EmbeddedAgentDescriptor[]>([]);
  const switchSessionBranchLeaf = useMemo(
    () =>
      createBranchSwitcher(setSessions, pushToast, {
        activeSessionIdRef,
        sessionsRef,
        hydrateBranch,
        setCompiledPrompt,
        refreshCompiledPrompt: (invalidate, overrideLeafId) => refreshCompiledPromptRef?.current(invalidate, overrideLeafId),
        captureGatewayScopeGuard: () => captureGatewayScopeGuard(gatewayScopeSeqRef),
      }),
    [setSessions, sessionsRef, hydrateBranch, pushToast, activeSessionIdRef, setCompiledPrompt, refreshCompiledPromptRef, gatewayScopeSeqRef],
  );
  const [workspaces, setWorkspaces] = useState<WorkspaceDirectoryEntry[]>([]);
  const [memory, setMemory] = useState<DeclarativeMemoryState>(EMPTY_DECLARATIVE_MEMORY);
  const [skills, setSkills] = useState<SkillDocument[]>([]);
  const [terminalEngine, setTerminalEngine] = useState<TerminalEngineKind>('host-shell');
  const [terminalCwd, setTerminalCwd] = useState<string>('');
  const [terminalBusy, setTerminalBusy] = useState<boolean>(false);
  const [terminalHistory, setTerminalHistory] = useState<TerminalHistoryItem[]>([]);
  const [commandHistoryRing, setCommandHistoryRing] = useState<string[]>([]);
  const [androidStatus, setAndroidStatus] = useState<Record<string, unknown> | null>(null);
  const terminalAbortRef = useRef<AbortController | null>(null);
  const terminalExecSeqRef = useRef(0);

  const cancelTerminalCommand = useCallback(() => {
    terminalAbortRef.current?.abort();
  }, []);

  useEffect(() => () => {
    terminalAbortRef.current?.abort();
  }, []);

  const refreshAgentHub = useCallback(async (force = false) => {
    const ov = await fetchAgentHubOverview(force);
    if (ov) { setAgents(ov.agents); setWorkspaces(ov.workspaces); }
  }, []);

  const selection = useRef(0);
  const selectWorkspacePath = useCallback(async (path: string, signal?: AbortSignal) => {
    const seq = ++selection.current;
    const sid = activeSessionIdRef.current;
    const clean = path.trim();
    if (!clean) {
      terminalExecSeqRef.current += 1;
      cancelTerminalCommand();
      if (workspaceExplicitlyClearedRef) workspaceExplicitlyClearedRef.current = true;
      setSelectedWorkspacePathState('');
      setTerminalCwd('');
      safeSetStorage('local', composerKey('workspace'), '');
      if (sid) {
        const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
        const token = patchSeqRef.current.next(sid);
        setSessions((prev) => prev.map((s) => (s.sessionId === sid ? { ...s, workspacePath: '', workspaceLabel: '' } : s)));
        void updateProductSession(sid, { workspacePath: '', workspaceLabel: '' }).then((updated) => {
          if (!updated || !scopeGuard.isCurrent() || !patchSeqRef.current.isCurrent(sid, token)) return;
          setSessions((prev) => applyConfirmedSessionPatch(prev, sid, updated));
        }).catch(() => {});
      }
      pushToast(getActiveStoreMessages().toastWorkspaceCleared);
      return { ok: true };
    }
    const res = await selectProductWorkspace(clean, signal);
    if (seq !== selection.current || sid !== activeSessionIdRef.current || signal?.aborted) return { ok: false };
    if (!res.ok || !res.workspace) {
      const error = res.error ?? getActiveStoreMessages().toastWorkspaceUnavailable;
      pushToast(error);
      return { ok: false, error };
    }
    terminalExecSeqRef.current += 1;
    cancelTerminalCommand();
    if (workspaceExplicitlyClearedRef) workspaceExplicitlyClearedRef.current = false;
    setSelectedWorkspacePathState(res.workspace.path);
    safeSetStorage('local', composerKey('workspace'), res.workspace.path);
    setTerminalCwd(res.workspace.path);
    if (res.workspaces) setWorkspaces(res.workspaces);
    if (sid) {
      const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
      const token = patchSeqRef.current.next(sid);
      setSessions((prev) => prev.map((s) => (s.sessionId === sid ? { ...s, workspacePath: res.workspace!.path, workspaceLabel: res.workspace!.label } : s)));
      void updateProductSession(sid, { workspacePath: res.workspace.path, workspaceLabel: res.workspace.label }).then((updated) => {
        if (!updated || !scopeGuard.isCurrent() || !patchSeqRef.current.isCurrent(sid, token)) return;
        setSessions((prev) => applyConfirmedSessionPatch(prev, sid, updated));
      }).catch(() => {});
    }
    const m = getActiveStoreMessages();
    pushToast(
      res.created
        ? m.toastWorkspaceCreatedAndSwitched(res.workspace.label, res.workspace.gitBranch)
        : m.toastWorkspaceSwitched(res.workspace.label, res.workspace.gitBranch),
    );
    return { ok: true };
  }, [activeSessionIdRef, cancelTerminalCommand, gatewayScopeSeqRef, pushToast, setSelectedWorkspacePathState, setSessions, workspaceExplicitlyClearedRef]);

  const gitRefreshSeqByWorkspaceRef = useRef<Map<string, number>>(new Map());
  const refreshWorkspaceGit = useCallback(async (path?: string, signal?: AbortSignal): Promise<WorkspaceGitRefreshResult> => {
    const target = path ?? selectedWorkspacePath;
    if (!target || !target.trim()) return { ok: false, error: '未选择工作区', aborted: false };
    if (signal?.aborted) return { ok: false, error: '', aborted: true };
    const scopeGuard = captureGatewayScopeGuard(gatewayScopeSeqRef);
    const wsKey = normalizeWorkspacePathKey(target, hostPlatform);
    const nextSeq = (gitRefreshSeqByWorkspaceRef.current.get(wsKey) ?? 0) + 1;
    gitRefreshSeqByWorkspaceRef.current.set(wsKey, nextSeq);
    const res = await fetchProductWorkspaceGit(target, true, signal);
    if ((!res.ok && res.aborted) || signal?.aborted) return { ok: false, error: '', aborted: true };
    if (!scopeGuard.isCurrent() || gitRefreshSeqByWorkspaceRef.current.get(wsKey) !== nextSeq) {
      return { ok: false, error: '', aborted: true };
    }
    if (res.ok) {
      const updated = res.workspace;
      setWorkspaces((prev) => {
        const idx = prev.findIndex((w) => w.id === updated.id || isSameWorkspacePath(w.path, updated.path, hostPlatform));
        if (idx === -1) return [updated, ...prev];
        return prev.map((w, i) => (i === idx ? updated : w));
      });
    }
    return res;
  }, [gatewayScopeSeqRef, hostPlatform, selectedWorkspacePath]);

  const browseWorkspaceDir = useCallback(
    (path?: string, signal?: AbortSignal) => browseProductDirectory(path, signal),
    [],
  );
  const listWorkspaceTree = useCallback(
    (subPath?: string, opts?: { recursive?: boolean; workspacePath?: string; onTruncated?: (truncated: boolean) => void; signal?: AbortSignal; throwOnError?: boolean }) =>
      fetchProductWorkspaceFiles(
        opts?.workspacePath !== undefined ? opts.workspacePath : selectedWorkspacePath,
        subPath,
        opts?.recursive,
        opts?.onTruncated,
        opts?.signal,
        opts?.throwOnError,
      ),
    [selectedWorkspacePath],
  );
  const readWorkspaceFile = useCallback(
    (relPath: string, signal?: AbortSignal) => readProductWorkspaceFile(selectedWorkspacePath, relPath, signal),
    [selectedWorkspacePath],
  );

  const mutateMemory = useCallback(
    async (input: {
      action: 'add' | 'patch' | 'remove';
      target: MemoryTargetFile;
      content?: string;
      oldText?: string;
    }): Promise<MemoryMutationResult> => {
      const res = await mutateProductMemory(input);
      if (res.state) setMemory(res.state);
      if (!res.ok && res.error) pushToast(res.error);
      return res;
    },
    [pushToast],
  );

  const skillsSyncSeqRef = useRef(0);
  const connectionModeRef = useRef(connectionMode);
  connectionModeRef.current = connectionMode;
  const selectedWorkspacePathRef = useRef(selectedWorkspacePath);
  selectedWorkspacePathRef.current = selectedWorkspacePath;
  const workspaceSkillsHydratedRef = useRef<string | null>(null);
  const skillMutations = useMemo(
    () =>
      createProductSkillMutations({
        skillsSyncSeqRef,
        setSkills,
        pushToast,
        getConnectionMode: () => connectionModeRef.current,
        getSelectedWorkspacePath: () => selectedWorkspacePathRef.current,
        getScopeKey: () =>
          `${connectionModeRef.current}\0${selectedWorkspacePathRef.current.trim()}\0${resolveBootstrapSwrScopeKey()}\0${getBootstrapSwrScopeEpoch()}`,
      }),
    [pushToast],
  );
  const { toggleSkill, createSkill, patchSkill, deleteSkill, reconcileSkills } = skillMutations;
  const { commands, refreshCommands, createCommand, patchCommand, deleteCommand } = useProductCommandsState({
    connectionMode, selectedWorkspacePath, bootstrapSeq, pushToast,
  });
  const { rulesSummary, refreshRules, createRule, patchRule, deleteRule } = useProductRulesState({
    connectionMode, selectedWorkspacePath, bootstrapSeq, pushToast, refreshCompiledPromptRef, gatewayScopeSeqRef,
  });
  const { hooksSummary, refreshHooks, createHook, patchHook, deleteHook, trustHook } = useProductHooksState({
    connectionMode, selectedWorkspacePath, bootstrapSeq, pushToast, gatewayScopeSeqRef,
  });

  useEffect(() => {
    skillMutations.syncScope();
    if (connectionMode !== 'server-hub') {
      workspaceSkillsHydratedRef.current = null;
      return;
    }
    const trimmedWorkspace = selectedWorkspacePath.trim();
    if (!trimmedWorkspace || workspaceSkillsHydratedRef.current !== trimmedWorkspace) {
      workspaceSkillsHydratedRef.current = null;
    }
    const seq = ++skillsSyncSeqRef.current;
    const ctrl = new AbortController();
    void fetchProductSkills(trimmedWorkspace || undefined, ctrl.signal).then((scoped) => {
      if (seq !== skillsSyncSeqRef.current || ctrl.signal.aborted || !scoped) return;
      if (trimmedWorkspace) workspaceSkillsHydratedRef.current = trimmedWorkspace;
      setSkills(skillMutations.reconcileSkills(scoped));
    });
    return () => {
      skillsSyncSeqRef.current += 1;
      ctrl.abort();
    };
  }, [connectionMode, selectedWorkspacePath, bootstrapSeq, skillMutations]);

  const execTerminalCommand = useCallback(
    async (command: string, engineOverride?: TerminalEngineKind): Promise<TerminalExecResult> => {
      const clean = command.trim();
      const engine = engineOverride ?? terminalEngine;
      if (!clean) {
        return { ok: false, engine, cwd: terminalCwd, exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false };
      }
      terminalAbortRef.current?.abort();
      const ctrl = new AbortController();
      terminalAbortRef.current = ctrl;
      const seq = ++terminalExecSeqRef.current;
      const startedCwd = terminalCwd;
      setTerminalBusy(true);
      setCommandHistoryRing((prev) => (prev[0] === clean ? prev : [clean, ...prev].slice(0, 50)));
      try {
        const res = await execProductTerminal({
          engine,
          command: clean,
          cwd: startedCwd,
          workspacePath: selectedWorkspacePath || undefined,
          sessionId: activeSessionIdRef.current || 'default',
          signal: ctrl.signal,
        });
        const isCurrent = seq === terminalExecSeqRef.current;
        if (isCurrent && !ctrl.signal.aborted && res.cwd) setTerminalCwd(res.cwd);
        if (isCurrent) {
          setTerminalHistory((prev) => [
            ...prev.slice(-99),
            {
              id: `term_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
              engine: res.engine,
              command: clean,
              cwd: res.cwd || startedCwd,
              exitCode: res.exitCode,
              stdout: res.stdout,
              stderr: res.stderr,
              durationMs: res.durationMs,
              timedOut: res.timedOut,
              timestamp: new Date().toISOString(),
            },
          ]);
        }
        return res;
      } finally {
        if (terminalAbortRef.current === ctrl) {
          terminalAbortRef.current = null;
          setTerminalBusy(false);
        }
      }
    },
    [terminalEngine, terminalCwd, selectedWorkspacePath, activeSessionIdRef],
  );

  const clearTerminalHistory = useCallback(() => setTerminalHistory([]), []);

  const sendTerminalToChat = useCallback(
    (item: TerminalHistoryItem) => {
      const output = [item.stdout.trim(), item.stderr.trim()].filter(Boolean).join('\n').slice(0, 1200);
      addQuote(
        `终端输出 (${item.exitCode === 0 ? '成功' : `退出码 ${item.exitCode}`})`,
        `$ ${item.command}${output ? `\n${output}` : ''}`,
      );
      window.requestAnimationFrame(() => {
        if (canAutoFocusInput()) document.getElementById('osmat-remote-prompt')?.focus();
      });
    },
    [addQuote],
  );

  const androidStatusSeqRef = useRef(0);

  const applyShizukuSnapshot = useCallback((snapshot: NativeShizukuLiveStatus) => {
    androidStatusSeqRef.current += 1;
    setHostCapabilities((prev) => ({ ...prev, shizuku: snapshot }));
    setAndroidStatus((prev) => ({ ...(prev ?? {}), shizuku: snapshot }));
  }, [setHostCapabilities]);

  const refreshAndroidStatus = useCallback(async () => {
    const seq = ++androidStatusSeqRef.current;
    const st = await fetchProductAndroidStatus();
    if (seq !== androidStatusSeqRef.current) return;
    setAndroidStatus(st);
    if (st) {
      setHostCapabilities((prev) => ({
        ...prev,
        ...(st.shizuku ? { shizuku: st.shizuku as NativeShizukuLiveStatus } : {}),
        ...(st.termux ? { termux: st.termux as NativeTermuxLiveStatus } : {}),
      }));
    }
  }, [setHostCapabilities]);

  const invokeShizukuAction = useCallback(
    async (action: ShizukuControlAction, payload?: Record<string, unknown>) => {
      const res = await invokeProductShizuku(action, payload);
      const snap = asShizukuSnapshot(res.shizuku);
      if (snap) applyShizukuSnapshot(snap);
      void refreshAndroidStatus();
      return res;
    },
    [applyShizukuSnapshot, refreshAndroidStatus],
  );

  const invokeTermuxAction = useCallback(
    async (action: TermuxControlAction, payload?: Record<string, unknown>) => {
      const res = await invokeProductTermux(action, payload);
      void refreshAndroidStatus();
      return res;
    },
    [refreshAndroidStatus],
  );

  const invokeMediaAction = useCallback(async (action: string) => invokeProductMedia(action), []);

  return {
    agents, setAgents, workspaces, setWorkspaces, switchSessionBranchLeaf,
    refreshAgentHub, selectWorkspacePath, refreshWorkspaceGit, browseWorkspaceDir, listWorkspaceTree, readWorkspaceFile,
    memory, setMemory, mutateMemory, skills, setSkills, skillsSyncSeqRef, connectionModeRef, selectedWorkspacePathRef, workspaceSkillsHydratedRef, reconcileSkills, toggleSkill, createSkill, patchSkill, deleteSkill,
    commands, refreshCommands, createCommand, patchCommand, deleteCommand,
    rulesSummary, refreshRules, createRule, patchRule, deleteRule,
    hooksSummary, refreshHooks, createHook, patchHook, deleteHook, trustHook,
    terminalEngine, setTerminalEngine, terminalCwd, setTerminalCwd, terminalBusy, terminalHistory,
    commandHistoryRing, execTerminalCommand, cancelTerminalCommand, clearTerminalHistory, sendTerminalToChat,
    androidStatus, setAndroidStatus, applyShizukuSnapshot, refreshAndroidStatus, invokeShizukuAction, invokeTermuxAction, invokeMediaAction,
  };
}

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

export function useProductLayoutState() {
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

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readInitialSidebarCollapsed);
  const [sidebarWidth, setSidebarWidthState] = useState<number>(readInitialSidebarWidth);
  const [rightSidebarOpen, setRightSidebarOpenState] = useState<boolean>(readInitialRightSidebarOpen);
  const [rightSidebarWidth, setRightSidebarWidthState] = useState<number>(readInitialRightSidebarWidth);
  const [rightSidebarTab, setRightSidebarTab] = useState<RightSidebarTabId>('review');
  const [subagentParentKey, setSubagentParentKey] = useState<string>();
  const sidebarCollapsedRef = useRef<boolean>(sidebarCollapsed);
  sidebarCollapsedRef.current = sidebarCollapsed;

  const setRightSidebarOpen = useCallback((open: boolean) => {
    if (open) capturePendingSheetTrigger();
    setRightSidebarOpenState(open);
    try { localStorage.setItem(RIGHT_SIDEBAR_OPEN_KEY, String(open)); } catch { /* ignore */ }
  }, []);
  const openContextSidebar = useCallback((tab: RightSidebarTabId, parentKey?: string) => {
    setRightSidebarTab(tab);
    setSubagentParentKey(tab === 'subagents' ? parentKey : undefined);
    if (tab === 'host' || tab === 'sidechat' || tab === 'subagents') setRightSidebarOpenState(true);
    else setRightSidebarOpen(true);
  }, [setRightSidebarOpen]);
  const setSidebarWidth = useCallback((width: number) => {
    const clamped = Math.min(400, Math.max(248, Math.round(width)));
    setSidebarWidthState(clamped);
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped)); } catch { /* ignore */ }
  }, []);
  const setRightSidebarWidth = useCallback((width: number) => {
    const clamped = clampRightSidebarWidth(width);
    setRightSidebarWidthState(clamped);
    try { localStorage.setItem(RIGHT_SIDEBAR_WIDTH_KEY, String(clamped)); } catch { /* ignore */ }
  }, []);
  const toggleSidebarCollapsed = useCallback(() => {
    const next = !sidebarCollapsedRef.current;
    sidebarCollapsedRef.current = next;
    setSidebarCollapsed(next);
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(next)); } catch { /* ignore */ }
  }, []);

  return {
    sidebarCollapsed, toggleSidebarCollapsed, sidebarWidth, setSidebarWidth,
    rightSidebarOpen, setRightSidebarOpen, rightSidebarWidth, setRightSidebarWidth,
    rightSidebarTab, subagentParentKey, openContextSidebar,
    modals, setDrawerOpen, setCommandPaletteOpen, setCheckpointsModalOpen, setSettingsOpen, setLaunchModalOpen,
    findInChatQuery, setFindInChatQuery, setFindInChatOpen,
  };
}
