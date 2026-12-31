import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { clearAgentHubInsightsCache, preloadRemoteUsageSummary } from '../lib/agenthubInsightsCache';
import { enrichSessionsWithRunners, isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { useDesktopPreviews } from './desktopPreviewActivity';
import { remoteRequestSignal } from '../lib/agenthubRemoteFetch';
import { settleFailedTurn, type FailedRemoteTurn } from '../lib/remoteTurnRetry';
import { syncControlPhaseForSession } from '../lib/codexControlView';
import { nativeSessionId } from '../lib/conversationList';
import type { OsmatProductStore } from '../types/product';
import { latestRemotePromptSuggestion, resolveRemotePromptSuggestionState } from '../lib/promptSuggestion';
import {
  requestRemoteV3Json, mergeTranscriptEvents, resetRemoteStreamAuthBlocks, reviveRemoteStreams,
  type RemoteCommandRecord, type RemoteEventEnvelope, type RemoteRunnerInfo, type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import {
  applyTitlesToRunners, buildConnectingSessionPlaceholder, buildSessionTitleMap, computeAgentHubBackoffMs,
  includePendingLaunches, mergeSlimRunnersWithoutFlash,
  resolveInitialStreamAfterCursor, sanitizeColdCachedRunners, sanitizeColdCachedSessions, selectOnlineRunners,
  stabilizeCommands, stabilizeEvents, stabilizeRecordMap, stabilizeRunners, stabilizeSessions, stabilizeTranscriptItems,
  type AgentHubGlobalStore,
} from './agentHubDiff';
import { createIdempotencyGuard, useNetworkStatus } from '../utils/experienceContinuity';
import { syncRemoteArchives, formatArchiveSyncFailureToast } from './archivedSessionsStore';
import { syncRemoteGroupScope } from './sessionGroupsStore';
import { resetRemoteComposerCapabilities, syncPendingChoices } from './remoteSessionPreferences';
import {
  applyBindingUpdatesToSessions, interventionKey, questionKey,
  deriveGatewayPhase, mergeGlobalPendingApprovals, mergeGlobalPendingQuestions,
  mergeOptimisticTranscript, pruneReconciledOptimisticPrompts, reconcileSnapshotInterventions,
  type AgentHubControlPhase, type AgentHubGatewayPhase, type GlobalRemoteApproval,
  type GlobalRemoteQuestion, type MergedRemoteTranscriptItem, type OptimisticRemotePrompt,
} from './agentHubFsm';
import {
  createRemotePreloader, getCachedRemoteSessionEvents, peekRemoteSession, remoteSessionCacheKey, remoteTargetCacheKey,
  resolveActiveEventsOwnerKey, setActiveRemoteCacheKey, setCachedRemoteSessionEvents, syncActiveEventsRefs,
} from './agentHubPreload';
import {
  applyHistoryRetryDecision, cancelPendingHistoryOnAuthPause, canReadPureLocalHistory, hasLoadedHistory, reconcileHistoryRefresh,
  readRemoteHistory, settleHistoryFailure, resolveActiveContextUsage, resolveActiveFoldedTranscript, resolveBackgroundHistoryGate,
  resolveFailedHistoryRetry, resolveLoadedHistoryRetry, resolvePreloadedAdoption, shouldPreferLocalBackgroundPoll,
  type HistoryRetryDecision,
} from './agentHubHistory';
import { createTimerBag } from './ephemeralStores';
import { verifiedLocalDeviceId } from '../lib/agenthubRunnerLabels';
import { canReadLocalRunner, createSnapshotRequestRunner, resolveVerifiedLocalDeviceProof, type VerifiedLocalDeviceProof } from './agentHubSnapshot';
import { resolveGatewaySnapshotFeedback } from './agentHubGatewayFeedback';
import { createAuthPauseGuard, startAuthGuardedInterval, startAuthGuardedPoller, subscribeAuthUnpause } from '../lib/remoteStreamGuard';
import { createAgentHubPollerGate } from './agentHubPollerGate';
import { bindRateLimitCooldown, createRateLimitCooldownTracker, resolveRateLimitedPollDelayMs, syncRateLimitFromFeedback } from '../lib/rateLimitCooldown';
import { createRunnerHelloTracker } from './agentHubHelloTracker';
import { hydrateRunnersHello, selectRunnersNeedingHello } from './agentHubRunnerHello';
import { isSameDraftScope, resetRemoteConnectionCaches, useAgentHubEndpoint } from './useAgentHubEndpoint';
import { androidWorkBridge, isAppInBackground } from './notificationsBridge';
import { useStablePendingCount, useVisibleApprovals } from './useVisibleApprovals';
import { titleKey, usePromptTitleVersion, useRemoteSessionTitles } from './remoteSessionTitles';
import { useRemotePromptQueue } from './useRemotePromptQueue';
import {
  useAgentHubActions, type ActiveRemoteTarget, type LaunchWorkspaceOptions, type SendRemotePromptOptions,
} from './useAgentHubActions';
import { startAgentHubStreamSync } from './agentHubStreamSync';
import { applyExplicitRemoteSelection, resolveVerifiedLocalRunnerId } from './agentHubNativeHandoff';
import { pruneQuestionDraftsForRunners } from './questionDraftStore';
import { syncDraftEndpointCapabilityFromSnapshot } from './useSharedDraft';

export type {
  ActiveRemoteTarget, AgentHubControlPhase, AgentHubGatewayPhase, AgentHubGlobalStore,
  GlobalRemoteApproval, GlobalRemoteQuestion, LaunchWorkspaceOptions,
  MergedRemoteTranscriptItem, SendRemotePromptOptions,
};

const VISIBLE_SYNC_INTERVAL_MS = 20_000;

export function useAgentHubStore(params: {
  native?: Pick<OsmatProductStore, 'sessions' | 'selectSession'>;
  fallbackOsmatModels?: OsmatProductStore['models'];
  gatewayBaseUrl?: string;
  agentHubBaseUrl?: string;
  hasAgentHubAuth?: boolean;
  agentHubTokenMasked?: string; agentHubAuthFingerprint?: string;
  initialTarget?: ActiveRemoteTarget | null;
  isEn?: boolean;
  onToast: (message: string) => void;
}): AgentHubGlobalStore {
  const { agentHubBaseUrl, initialTarget = null, onToast } = params;
  const network = useNetworkStatus();
  const connectionEpochRef = useRef<number>(0);
  const helloEpochRef = useRef<number>(0);
  const snapshotRunner = useRef(createSnapshotRequestRunner(() => connectionEpochRef.current));
  const authGuardRef = useRef(createAuthPauseGuard());
  const authPaused = useSyncExternalStore(authGuardRef.current.subscribe, authGuardRef.current.isPaused);
  const rateLimitRef = useRef(createRateLimitCooldownTracker());
  const { initial, endpointKey, draftScope, writeCache, platformTenantScope } = useAgentHubEndpoint(params, () => {
    connectionEpochRef.current += 1;
    helloEpochRef.current += 1;
    snapshotRunner.current.abort();
    resetRemoteStreamAuthBlocks();
    rateLimitRef.current.clear();
    clearAgentHubInsightsCache();
  });
  const activeEndpointKeyRef = useRef(endpointKey);
  activeEndpointKeyRef.current = endpointKey;
  const draftScopeRef = useRef(draftScope); draftScopeRef.current = draftScope;
  const platformTenantScopeRef = useRef(platformTenantScope); platformTenantScopeRef.current = platformTenantScope;
  const cached = initial.cache;

  const [configured, setConfigured] = useState<boolean>(
    () => Boolean(agentHubBaseUrl?.trim()) || Boolean(cached?.configured),
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [hydratingRunnerIds, setHydratingRunnerIds] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string>('');
  const [streamState, setStreamState] = useState<'connected' | 'disconnected'>('disconnected');
  const [runners, setRunners] = useState(() => sanitizeColdCachedRunners(cached?.cachedAt, cached?.runners));
  const [sessions, setSessions] = useState<RemoteSessionInfo[]>(() => sanitizeColdCachedSessions(cached?.cachedAt, cached?.sessions));
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(() => cached?.cachedAt ?? null);
  const [fromCache, setFromCache] = useState<boolean>(() => Boolean(cached));
  const [verifiedLocalDevice, setVerifiedLocalDevice] = useState<VerifiedLocalDeviceProof | null>(null);
  const verifiedLocalRunnerId = verifiedLocalDeviceId(verifiedLocalDevice, endpointKey);
  const [snapshotPartial, setSnapshotPartial] = useState<boolean>(false);
  const [activeTarget, setActiveTarget] = useState<ActiveRemoteTarget | null>(initial.changed ? null : initialTarget);
  const nativeIds = useMemo(() => new Set(params.native?.sessions.map(session => session.sessionId)), [params.native?.sessions]);
  const nativeRef = useRef({ ids: nativeIds, select: params.native?.selectSession, verifiedLocalRunnerId });
  nativeRef.current = { ids: nativeIds, select: params.native?.selectSession, verifiedLocalRunnerId };
  const localId = resolveVerifiedLocalRunnerId(runners, verifiedLocalRunnerId, fromCache);
  const [loadedEvents, setActiveEvents] = useState<RemoteEventEnvelope[]>([]);
  const [loadedCommands, setActiveCommands] = useState<RemoteCommandRecord[]>([]);
  const [optimisticPrompts, setOptimisticPrompts] = useState<OptimisticRemotePrompt[]>([]);
  const [controlPhase, setControlPhase] = useState<AgentHubControlPhase>('readonly');
  const [historyOwner, setHistoryOwner] = useState<ActiveRemoteTarget | null>(null);
  const [historyVerified, setHistoryVerified] = useState(false);
  const [historyState, setHistoryState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [historyError, setHistoryError] = useState<string>('');
  const switching = activeTarget !== historyOwner;
  const selectedCache = switching && activeTarget ? peekRemoteSession(activeTarget) : undefined;
  const activeEvents = selectedCache?.events ?? loadedEvents;
  const activeCommands = selectedCache?.commands ?? loadedCommands;
  const activeEventsOwnerKey = resolveActiveEventsOwnerKey(activeTarget, historyOwner, Boolean(selectedCache));
  const historyVisible = !switching || Boolean(selectedCache);
  const loadingHistory = Boolean(activeTarget && (switching
    ? !selectedCache || !hasLoadedHistory(selectedCache.events)
    : historyState === 'loading'));
  const [globalApprovals, setGlobalApprovals] = useState<Record<string, GlobalRemoteApproval>>({});
  const [globalQuestions, setGlobalQuestions] = useState<Record<string, GlobalRemoteQuestion>>({});

  const globalCursorRef = useRef<number>(resolveInitialStreamAfterCursor(cached?.cachedAt, cached?.cursor));
  const snapshotCursorRef = useRef<number>(0);
  const cursorRegressionRef = useRef<{ armed: boolean; regressedWatermark: number | null }>({ armed: false, regressedWatermark: null });
  useEffect(() => () => snapshotRunner.current.abort(), []);
  const historyRequest = useRef<AbortController | null>(null);
  const pendingRefresh = useRef<{ background: true; preferLocal?: boolean; reconcileGap?: boolean } | null>(null);
  const navigationEpochRef = useRef<number>(0);
  const resetActionsRef = useRef<() => void>(() => {});
  const autoPreviewedKeysRef = useRef<Set<string>>(new Set());
  const backoffAttemptRef = useRef<number>(0);
  const pendingHistoryRetryRef = useRef<{ key: string; count: number }>({ key: '', count: 0 });
  const helloTrackerRef = useRef(createRunnerHelloTracker(undefined, undefined, setHydratingRunnerIds));
  const idempotencyRef = useRef(createIdempotencyGuard(1200));
  const timersRef = useRef(createTimerBag());
  useEffect(() => () => timersRef.current.clearAll(), []);
  const activeTargetRef = useRef<ActiveRemoteTarget | null>(activeTarget);
  activeTargetRef.current = activeTarget;
  const activeEventsRef = useRef<RemoteEventEnvelope[]>(activeEvents);
  activeEventsRef.current = activeEvents;
  const activeEventsOwnerKeyRef = useRef<string | null>(activeEventsOwnerKey);
  activeEventsOwnerKeyRef.current = activeEventsOwnerKey;
  const commitActiveEvents = useCallback((events: RemoteEventEnvelope[], ownerKey: string | null) => {
    activeEventsRef.current = events;
    activeEventsOwnerKeyRef.current = ownerKey;
    setActiveEvents(events);
  }, []);
  const activeItemsRef = useRef<MergedRemoteTranscriptItem[]>([]);
  const runnersRef = useRef<RemoteRunnerInfo[]>(runners);
  runnersRef.current = runners;
  const sessionsRef = useRef<RemoteSessionInfo[]>(sessions);
  sessionsRef.current = sessions;
  const errorRef = useRef<string>(error);
  errorRef.current = error;
  const fromCacheRef = useRef<boolean>(fromCache);
  fromCacheRef.current = fromCache;
  const lastSyncedAtRef = useRef<number | null>(lastSyncedAt);
  lastSyncedAtRef.current = lastSyncedAt;
  const streamStateRef = useRef<'connected' | 'disconnected'>(streamState);
  streamStateRef.current = streamState;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const pauseAuth = useCallback(() => {
    cancelPendingHistoryOnAuthPause({
      authGuard: authGuardRef.current, pendingHistoryRetryRef, timers: timersRef.current,
      hasActiveRequest: historyRequest.current !== null, activeEvents: activeEventsRef.current, setHistoryState,
    });
  }, []);
  const recordRateLimit = useCallback((retryAfterMs?: number) => {
    bindRateLimitCooldown(rateLimitRef.current, endpointKey).onRateLimited(retryAfterMs);
  }, [endpointKey]);
  const pollerGate = useMemo(() => createAgentHubPollerGate({
    endpointKey, authGuard: authGuardRef.current, rateLimit: rateLimitRef.current,
    onAuthError: pauseAuth, onRateLimited: recordRateLimit,
  }), [endpointKey, pauseAuth, recordRateLimit]);
  const onTurnFailed = useCallback((failure: FailedRemoteTurn) => {
    const now = Date.now();
    setSessions(prev => {
      const next = settleFailedTurn(prev, failure, now);
      sessionsRef.current = next;
      return next;
    });
  }, []);
  const historySource = useCallback(() => ({
    sessions: sessionsRef.current, runners: runnersRef.current, alreadyPreviewed: autoPreviewedKeysRef.current,
    streamConnected: streamStateRef.current === 'connected', onTurnFailed,
  }), [onTurnFailed]);
  const preloader = useMemo(() => createRemotePreloader(historySource, {
    ...bindRateLimitCooldown(rateLimitRef.current, endpointKey),
    isAuthPaused: () => authGuardRef.current.isPaused(),
    onAuthError: pauseAuth,
  }), [endpointKey, historySource, pauseAuth]);
  useEffect(() => preloader.clear, [preloader, endpointKey]);

  const resetConnection = useCallback((opts?: { preserveInsightsScope?: string }) => {
    resetRemoteConnectionCaches(opts);
    resetRemoteComposerCapabilities();
    connectionEpochRef.current += 1;
    navigationEpochRef.current += 1;
    helloEpochRef.current += 1;
    helloTrackerRef.current.clear();
    autoPreviewedKeysRef.current.clear();
    idempotencyRef.current.clear();
    resetActionsRef.current();
    timersRef.current.clearAll();
    snapshotRunner.current.abort();
    historyRequest.current?.abort();
    pendingRefresh.current = null;
    backoffAttemptRef.current = 0;
    globalCursorRef.current = 0;
    snapshotCursorRef.current = 0;
    cursorRegressionRef.current = { armed: false, regressedWatermark: null };
    activeTargetRef.current = null;
    lastSyncedAtRef.current = null;
    runnersRef.current = [];
    sessionsRef.current = [];
    streamStateRef.current = 'disconnected';
    setActiveTarget(null);
    setStreamState('disconnected');
    setLastSyncedAt(null);
    setLoading(false);
    setError('');
    authGuardRef.current.setPaused(false, { silent: true });
    resetRemoteStreamAuthBlocks();
    rateLimitRef.current.clear();
    setRunners([]);
    setSessions([]);
    commitActiveEvents([], null);
    setActiveCommands([]);
    setGlobalApprovals({});
    setGlobalQuestions({});
    setOptimisticPrompts([]);
    setFromCache(false);
    setVerifiedLocalDevice(null);
    setSnapshotPartial(false);
    writeCache({ cachedAt: Date.now(), configured: false, cursor: 0, runners: [], sessions: [] });
  }, [commitActiveEvents, writeCache]);

  const hydrateRunnerHello = useCallback((runnerIds: readonly string[], force = false, localOnly = false) => {
    hydrateRunnersHello(runnerIds, force, localOnly, {
      helloEpochRef, helloTrackerRef, timersRef, runnersRef, sessionsRef,
      globalCursorRef, fromCacheRef,
      shouldSkipRemote: () => authGuardRef.current.isPaused() || rateLimitRef.current.isCoolingDown(endpointKey),
      onAuthError: pauseAuth,
      onRateLimited: recordRateLimit,
      onHeaderlessRateLimited: () => recordRateLimit(undefined),
      setRunners, setGlobalApprovals, setGlobalQuestions, writeCache,
    });
  }, [endpointKey, pauseAuth, recordRateLimit, writeCache]);

  const refreshSnapshot = useCallback(async (opts?: { silent?: boolean; forceHello?: boolean; forceLocalRefresh?: boolean }) => {
    const scope = draftScopeRef.current;
    const hasData = runnersRef.current.length > 0 || sessionsRef.current.length > 0;
    if (!(opts?.silent ?? hasData)) setLoading(true);
    const snapshotStartedAt = Date.now();
    const localFirst = (!hasData || opts?.forceHello === true || opts?.forceLocalRefresh === true) && canReadLocalRunner();
    const current = () => ({
      cursor: globalCursorRef.current, runners: runnersRef.current, sessions: sessionsRef.current,
    });
    await snapshotRunner.current.read(localFirst, current, snap => {
      if (!snap.configured) {
        setConfigured(false);
        resetConnection();
        return;
      }
      setConfigured(true);
      setLoading(false);
      setSnapshotPartial(Boolean(snap.gateway));
      const localProof = resolveVerifiedLocalDeviceProof(endpointKey, snap);
      if (localProof) setVerifiedLocalDevice(localProof);
      const feedback = resolveGatewaySnapshotFeedback({
        gateway: snap.gateway, error: snap.error, currentBackoffAttempt: backoffAttemptRef.current,
        currentGlobalCursor: globalCursorRef.current, currentSnapshotCursor: snapshotCursorRef.current,
        incomingCursor: snap.cursor, regression: cursorRegressionRef.current,
      });
      const { pending, offline } = feedback;
      if (feedback.nextError !== null) {
        backoffAttemptRef.current = feedback.nextBackoffAttempt;
        const wasAuthPaused = authGuardRef.current.isPaused();
        syncRateLimitFromFeedback(rateLimitRef.current, endpointKey, feedback);
        if (feedback.authError) pauseAuth();
        else if (!offline && !pending) authGuardRef.current.setPaused(false);
        setError(feedback.nextError);
        if (wasAuthPaused && !feedback.authError && !offline && !pending) {
          resetRemoteStreamAuthBlocks();
          reviveRemoteStreams(0);
        }
      }
      if (snap.archives !== undefined) {
        void syncRemoteArchives(snap.archives, snap.runners,
          (archiveScope, changes) => requestRemoteV3Json('/archives', { scope: archiveScope, changes }, undefined, undefined, AbortSignal.timeout(12_000)),
          (kind) => onToastRef.current(formatArchiveSyncFailureToast(kind)), scope.endpoint, scope.account);
      }
      syncRemoteGroupScope(snap.archives?.scope, scope.endpoint, scope.account);
      if (!snap.gateway && isSameDraftScope(scope, draftScopeRef.current)) syncPendingChoices(snap.sessions, scope);
      syncDraftEndpointCapabilityFromSnapshot(scope.endpoint, snap);
      const prevRunners = runnersRef.current;
      const merged = mergeSlimRunnersWithoutFlash(prevRunners, snap.runners);
      const nextRunners = stabilizeRunners(prevRunners, merged);
      const prevSessions = sessionsRef.current;
      const previewSessions = stabilizeSessions(prevSessions, snap.sessions, snapshotStartedAt, snap.cursor, feedback.cursorReset, snap.retainedSessionKeys, snap.localDirectSessionKeys);
      const runnersChanged = nextRunners !== prevRunners;
      let sessionsChanged = previewSessions !== prevSessions;
      let committedSessions = previewSessions;
      if (runnersChanged) {
        runnersRef.current = nextRunners;
        setRunners(nextRunners);
        pruneQuestionDraftsForRunners(nextRunners);
      }
      setSessions((prev) => {
        const next = prev === prevSessions ? previewSessions : stabilizeSessions(prev, snap.sessions, snapshotStartedAt, snap.cursor, feedback.cursorReset, snap.retainedSessionKeys, snap.localDirectSessionKeys);
        if (next !== prev) sessionsChanged = true;
        committedSessions = next;
        sessionsRef.current = next;
        return next;
      });

      if (feedback.cursorReset) globalCursorRef.current = feedback.nextGlobalCursor;
      const snapOpts = { snapshotStale: snap.cursor < globalCursorRef.current, gatewayPartial: Boolean(snap.gateway) };
      setGlobalApprovals((prev) => stabilizeRecordMap(prev, reconcileSnapshotInterventions(prev, prevRunners, snap.runners, nextRunners, snapOpts,
        (r) => (r.pendingApprovals ?? []).map((app) => [interventionKey(r.id, app.hubSessionId, app.approvalId), { ...app, runnerId: r.id }]))));
      setGlobalQuestions((prev) => stabilizeRecordMap(prev, reconcileSnapshotInterventions(prev, prevRunners, snap.runners, nextRunners, snapOpts,
        (r) => (r.pendingQuestions ?? []).map((q) => [questionKey(r.id, q), { ...q, runnerId: r.id }]))));

      const now = Date.now();
      const completeLiveSnapshot = !snap.gateway && !snap.error;
      if (completeLiveSnapshot && (runnersChanged || sessionsChanged || errorRef.current !== '' || fromCacheRef.current || lastSyncedAtRef.current === null)) {
        lastSyncedAtRef.current = now;
        setLastSyncedAt(now);
        if (fromCacheRef.current) setFromCache(false);
      }
      globalCursorRef.current = feedback.nextGlobalCursor;
      snapshotCursorRef.current = feedback.nextSnapshotCursor;
      if (completeLiveSnapshot && (runnersChanged || sessionsChanged || fromCacheRef.current || feedback.cursorReset)) {
        writeCache({
          cachedAt: now, configured: snap.configured, cursor: feedback.cacheCursor,
          runners: nextRunners, sessions: committedSessions,
        });
      }
      if (!snap.gateway && nextRunners.some((r) => r.online)) {
        preloadRemoteUsageSummary('7d', endpointKey);
      }
      const forceHello = opts?.forceHello === true;
      const needHelloIds = selectRunnersNeedingHello(nextRunners, helloTrackerRef.current, now, forceHello, pending);
      timersRef.current.cancel('local-preview-hello');
      if (!needHelloIds.length) return;
      if (pending) {
        const epoch = helloEpochRef.current;
        timersRef.current.schedule('local-preview-hello', () => {
          if (epoch === helloEpochRef.current) hydrateRunnerHello(needHelloIds, forceHello, true);
        }, 100);
      } else hydrateRunnerHello(needHelloIds, forceHello, offline);
    }, () => setLoading(false), platformTenantScopeRef.current, opts?.forceLocalRefresh === true);
  }, [endpointKey, hydrateRunnerHello, pauseAuth, resetConnection, writeCache]);

  const applyBindings = useCallback((updates: Parameters<typeof applyBindingUpdatesToSessions>[1], observedAtMs?: number) => {
    setSessions((prev) => {
      const next = applyBindingUpdatesToSessions(prev, updates, runnersRef.current, observedAtMs);
      sessionsRef.current = next;
      return next;
    });
  }, []);

  const refreshActiveHistory = useCallback(async (forceFull = false, opts?: { background?: boolean; preferLocal?: boolean; reconcileGap?: boolean; opening?: boolean }) => {
    const target = activeTargetRef.current;
    if (!target) return;
    const currentSession = () => sessionsRef.current.find(item => item.runnerId === target.runnerId && item.hubSessionId === target.hubSessionId);
    const selected = currentSession();
    if (!forceFull && selected?.providerSessionId && idempotencyRef.current.isBusy(`resume:${target.runnerId}:${selected.providerSessionId}`)) {
      autoPreviewedKeysRef.current.add(`${target.runnerId}::${target.hubSessionId}::${selected.hostGeneration}`);
      return;
    }
    const resolveHistoryGate = () => resolveBackgroundHistoryGate({
      background: opts?.background,
      forceFull,
      authPaused: authGuardRef.current.isPaused(),
      rateLimited: rateLimitRef.current.isCoolingDown(endpointKey),
      target,
      runners: runnersRef.current,
      sessions: sessionsRef.current,
    });
    if (resolveHistoryGate().blocked) return;
    if (opts?.background && historyRequest.current) {
      pendingRefresh.current = { background: true, preferLocal: opts.preferLocal || pendingRefresh.current?.preferLocal, reconcileGap: opts.reconcileGap || pendingRefresh.current?.reconcileGap };
      return;
    }
    pendingRefresh.current = null;
    historyRequest.current?.abort();
    const request = new AbortController();
    historyRequest.current = request;
    const historySignal = remoteRequestSignal(request.signal);
    if (forceFull && !opts?.background) {
      const runner = runnersRef.current.find(item => item.id === target.runnerId);
      autoPreviewedKeysRef.current.delete(`${target.runnerId}::${target.hubSessionId}::${runner?.hostGeneration}`);
      void refreshSnapshot({ silent: true, forceHello: true });
    }
    const targetKey = remoteSessionCacheKey(target.runnerId, target.hubSessionId);
    let cachedHit = getCachedRemoteSessionEvents(target.runnerId, target.hubSessionId);
    const isBackground = Boolean(opts?.background || activeEventsRef.current.length > 0);
    if (!opts?.background) {
      setHistoryState('loading');
      timersRef.current.cancel(`pending-hist:${targetKey}`);
      pendingHistoryRetryRef.current = { key: '', count: 0 };
    }
    const detailRequestedAt = Date.now();
    let outcome: typeof historyState = hasLoadedHistory(activeEventsRef.current) ? 'ready' : 'failed';
    let failureReason = '';
    let partialPageDisplayed = false;
    const showPage = (events: RemoteEventEnvelope[], cursor: number) => {
      if (historySignal.aborted || activeTargetRef.current !== target || !hasLoadedHistory(events)) return;
      partialPageDisplayed = true;
      if (hasLoadedHistory(activeEventsRef.current)) return;
      const partial = mergeTranscriptEvents(events, activeEventsRef.current, cursor);
      commitActiveEvents(partial, targetKey);
      setCachedRemoteSessionEvents(target.runnerId, target.hubSessionId, partial, cursor, {
        preserveHttpCursor: true,
        hasUnverifiedTail: true,
        previewEvents: events,
        ...(partial[0] && partial[0].cursor > 0 ? { direct: false } : {}),
      });
      setHistoryState('ready');
      outcome = 'ready';
    };
    try {
      if (!forceFull && !opts?.reconcileGap && (await preloader.waitInFlight(target, historySignal, showPage) || opts?.opening)) {
        if (historySignal.aborted || activeTargetRef.current !== target || historyRequest.current !== request) return;
        cachedHit = getCachedRemoteSessionEvents(target.runnerId, target.hubSessionId);
        const current = currentSession();
        const adopted = resolvePreloadedAdoption({ cachedHit, currentSession: current,
          localDirect: runnersRef.current.some(runner => runner.id === target.runnerId && runner.localDirect) });
        if (adopted) {
          settleHistoryFailure(historySource, target, adopted.events);
          if (adopted.bindingUpdate) applyBindings([adopted.bindingUpdate], adopted.requestedAt);
          const nextEvents = stabilizeEvents(activeEventsRef.current, adopted.events);
          if (nextEvents !== activeEventsRef.current) commitActiveEvents(nextEvents, targetKey);
          setActiveCommands(prev => stabilizeCommands(prev, adopted.commands));
          if (cachedHit?.direct && current?.gatewayHistory && streamStateRef.current === 'connected') pendingRefresh.current ??= { background: true };
          else setHistoryVerified(true);
          outcome = 'ready';
          return;
        }
      }
      if (historySignal.aborted || activeTargetRef.current !== target || historyRequest.current !== request) return;
      const { blocked, localOnly } = resolveHistoryGate();
      if (blocked) {
        if (hasLoadedHistory(activeEventsRef.current)) outcome = 'ready';
        return;
      }
      const reqEpoch = connectionEpochRef.current;
      const result = await readRemoteHistory(target, forceFull ? null : cachedHit, historySignal, historySource, showPage, opts?.preferLocal, false, opts?.reconcileGap, {
        localOnly,
        onAuthError: () => { if (connectionEpochRef.current === reqEpoch) pauseAuth(); },
        onRateLimited: (retryAfterMs) => { if (connectionEpochRef.current === reqEpoch) recordRateLimit(retryAfterMs); },
        onHeaderlessRateLimited: () => { if (connectionEpochRef.current === reqEpoch) recordRateLimit(undefined); },
      });
      if (historySignal.aborted || activeTargetRef.current !== target || historyRequest.current !== request) return;
      const applyRetry = (decision: HistoryRetryDecision) => {
        if (localOnly || authGuardRef.current.isPaused()) return;
        const onRetry = () => {
          if (activeTargetRef.current !== target || authGuardRef.current.isPaused()) return;
          const remainingMs = rateLimitRef.current.getRemainingMs(endpointKey);
          if (remainingMs > 0) {
            timersRef.current.schedule(`pending-hist:${targetKey}`, onRetry, remainingMs);
            return;
          }
          void refreshActiveHistory(false, { background: true });
        };
        const res = applyHistoryRetryDecision(
          decision, pendingHistoryRetryRef, timersRef.current, targetKey, onRetry, rateLimitRef.current.getRemainingMs(endpointKey),
        );
        if (res.outcome) outcome = res.outcome;
        if (res.failureReason) failureReason = res.failureReason;
      };
      if (!result) {
        applyRetry(resolveFailedHistoryRetry(pendingHistoryRetryRef.current, targetKey, partialPageDisplayed));
        return;
      }
      const { detail, commands: nextCommands, cursorMeta } = result;
      const current = currentSession();
      const { bindingUpdate, nextEvents: merged } = reconcileHistoryRefresh({
        result, cachedHit, liveEvents: activeEventsRef.current, previewEvents: peekRemoteSession(target)?.previewEvents, isBackground, currentSession: current, detailRequestedAt, runnerId: target.runnerId,
      });
      settleHistoryFailure(historySource, target, result.events);
      if (bindingUpdate) applyBindings([bindingUpdate], detailRequestedAt);
      outcome = 'ready';
      if (detail?.commands) setActiveCommands(prev => stabilizeCommands(prev, nextCommands));
      if (merged) {
        const nextEvents = stabilizeEvents(activeEventsRef.current, merged);
        if (nextEvents !== activeEventsRef.current) commitActiveEvents(nextEvents, targetKey);
        setCachedRemoteSessionEvents(target.runnerId, target.hubSessionId, nextEvents, cursorMeta.cursor, {
          commands: nextCommands, cursorMeta, direct: result.direct,
        });
      }
      if (!result.reconcile && hasLoadedHistory(activeEventsRef.current)) setHistoryVerified(true);
      if (result.reconcile && streamStateRef.current === 'connected') {
        pendingRefresh.current ??= { background: true };
      }
      applyRetry(resolveLoadedHistoryRetry(
        pendingHistoryRetryRef.current, targetKey, detail, nextCommands, current, merged ?? activeEventsRef.current, !merged,
      ));
    } finally {
      if (historyRequest.current === request) {
        historyRequest.current = null;
        if (activeTargetRef.current === target) {
          setHistoryState(outcome);
          if (pendingRefresh.current && !historySignal.aborted) void refreshActiveHistory(false, pendingRefresh.current);
          setHistoryError(outcome === 'failed' ? (failureReason || errorRef.current || '') : '');
        }
      }
    }
  }, [applyBindings, commitActiveEvents, endpointKey, historySource, pauseAuth, preloader, recordRateLimit, refreshSnapshot]);

  const prevEndpointKeyRef = useRef(initial.changed ? null : endpointKey);
  const previousOnline = useRef(network.online);
  useEffect(() => {
    const reconnected = !previousOnline.current && network.online;
    previousOnline.current = network.online;
    const endpointSwitched = prevEndpointKeyRef.current !== endpointKey;
    if (endpointSwitched) {
      prevEndpointKeyRef.current = endpointKey;
      resetConnection({ preserveInsightsScope: endpointKey });
    } else if (!network.online || authGuardRef.current.isPaused() || rateLimitRef.current.isCoolingDown(endpointKey)) {
      if (network.online && activeTargetRef.current) {
        void refreshActiveHistory(false, { background: true });
      }
      return;
    }
    void refreshSnapshot({ forceHello: true });
    if (reconnected && activeTargetRef.current && !historyRequest.current) {
      void refreshActiveHistory(false, { background: hasLoadedHistory(activeEventsRef.current) });
    }
  }, [endpointKey, network.online, refreshActiveHistory, refreshSnapshot, resetConnection]);

  // Silent flicker-free background recovery & live drift-sync with exponential backoff on error
  useEffect(() => {
    if (!configured || !network.online) return;
    return startAuthGuardedPoller(authGuardRef.current, {
      getDelayMs: () => resolveRateLimitedPollDelayMs(rateLimitRef.current, endpointKey, Boolean(errorRef.current) || streamStateRef.current !== 'connected' ? computeAgentHubBackoffMs(backoffAttemptRef.current) : VISIBLE_SYNC_INTERVAL_MS),
      isBackground: isAppInBackground,
      onPoll: () => (rateLimitRef.current.isCoolingDown(endpointKey) ? Promise.resolve() : refreshSnapshot({ silent: true })),
    });
  }, [configured, endpointKey, error, network.online, refreshSnapshot, streamState]);

  useEffect(() => {
    if (!configured || !network.online) return;
    return subscribeAuthUnpause(authGuardRef.current, () => {
      backoffAttemptRef.current = 0;
      rateLimitRef.current.clear();
      void refreshSnapshot({ silent: true, forceHello: true });
      if (activeTargetRef.current) {
        void refreshActiveHistory(false, { background: true });
      }
    });
  }, [configured, network.online, refreshActiveHistory, refreshSnapshot]);

  // Global single-flight SSE listener powered by `@xiaoran7/agenthub-remote-core/transport`
  useEffect(() => {
    if (!configured || !network.online) {
      setStreamState('disconnected');
      if (!configured) {
        setGlobalApprovals({});
        setGlobalQuestions({});
      }
      return;
    }

    return startAgentHubStreamSync({
      endpointKey, activeEndpointKeyRef,
      globalCursorRef, snapshotCursorRef, cursorRegressionRef,
      activeTargetRef, activeEventsRef, activeEventsOwnerKeyRef,
      streamStateRef, backoffAttemptRef, authGuardRef, rateLimitRef, timersRef, preloader,
      applyBindings, onTurnFailed, commitActiveEvents, hydrateRunnerHello,
      refreshSnapshot, refreshActiveHistory, setStreamState, setOptimisticPrompts,
      setGlobalApprovals, setGlobalQuestions,
    });
  }, [applyBindings, commitActiveEvents, configured, endpointKey, hydrateRunnerHello, network.online, onTurnFailed, preloader, refreshActiveHistory, refreshSnapshot]);

  useEffect(() => {
    setActiveRemoteCacheKey(remoteTargetCacheKey(activeTarget));
    setHistoryOwner(activeTarget);
    setHistoryVerified(false);
    if (pendingHistoryRetryRef.current.key) timersRef.current.cancel(`pending-hist:${pendingHistoryRetryRef.current.key}`);
    pendingHistoryRetryRef.current = { key: '', count: 0 };
    if (!activeTarget) {
      commitActiveEvents([], null);
      setActiveCommands([]);
      setHistoryState('ready');
      setControlPhase('readonly');
      return;
    }
    const targetKey = remoteSessionCacheKey(activeTarget.runnerId, activeTarget.hubSessionId);
    const cachedHit = getCachedRemoteSessionEvents(activeTarget.runnerId, activeTarget.hubSessionId);
    const initialEvents = cachedHit ? cachedHit.events : [];
    setHistoryState(hasLoadedHistory(initialEvents) ? 'ready' : 'loading');
    commitActiveEvents(initialEvents, targetKey);
    setActiveCommands(cachedHit ? cachedHit.commands : []);
    void refreshActiveHistory(false, { background: hasLoadedHistory(initialEvents), preferLocal: true, opening: true });
    return () => { timersRef.current.cancel(`pending-hist:${targetKey}`); historyRequest.current?.abort(); historyRequest.current = null; };
  }, [activeTarget, commitActiveEvents, endpointKey, refreshActiveHistory]);

  const promptTitleVersion = usePromptTitleVersion();
  const titles = useRemoteSessionTitles(
    endpointKey, sessions, runners, configured && !fromCache && network.online && !authPaused,
    peekRemoteSession, activeTarget, pollerGate,
  );
  const namedRunners = useMemo(() => applyTitlesToRunners(runners, titles, titleKey), [runners, titles]);
  const enrichedSessions = useMemo(() => includePendingLaunches(enrichSessionsWithRunners(sessions, runners,
    session => peekRemoteSession(session)?.promptTitle ?? titles.get(titleKey(session.runnerId, session.providerSessionId ?? ''))),
    optimisticPrompts, runners), [runners, sessions, optimisticPrompts, promptTitleVersion, titles]);
  const { runners: titledRunners, sessions: hydratedSessions } = useDesktopPreviews(namedRunners, enrichedSessions);
  useEffect(() => {
    if (!configured || !network.online || fromCache) return preloader.clear();
    preloader.update(hydratedSessions.filter(item => !nativeSessionId(nativeIds, localId, item)), activeTarget);
  }, [activeTarget, configured, fromCache, hydratedSessions, network.online, preloader, nativeIds, localId]);
  useEffect(() => {
    if (!configured || !network.online) return;
    return startAuthGuardedInterval(authGuardRef.current, streamState === 'connected' ? VISIBLE_SYNC_INTERVAL_MS : 3_500, () => {
      if (!isAppInBackground() && !rateLimitRef.current.isCoolingDown(endpointKey)) preloader.resync();
    });
  }, [configured, endpointKey, network.online, preloader, streamState]);
  const activeSession = useMemo<RemoteSessionInfo | null>(() => !activeTarget ? null
    : hydratedSessions.find((s) => s.runnerId === activeTarget.runnerId && s.hubSessionId === activeTarget.hubSessionId) ??
      buildConnectingSessionPlaceholder(activeTarget, titledRunners, params.isEn), [activeTarget, hydratedSessions, params.isEn, titledRunners]);
  const controlSessionKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const prevKey = controlSessionKeyRef.current;
    controlSessionKeyRef.current = activeSession ? `${activeSession.runnerId}::${activeSession.hubSessionId}` : null;
    setControlPhase((prev) => syncControlPhaseForSession(prev, prevKey, activeSession));
  }, [activeSession?.runnerId, activeSession?.hubSessionId, activeSession?.controlConnected, activeSession?.executionState]);

  const activeRunner = useMemo(() => (activeTarget ? titledRunners.find((r) => r.id === activeTarget.runnerId) ?? null : null), [activeTarget, titledRunners]);

  // Keep desktop-running preview sessions live-synced without clobbering incremental Cloud SSE state
  const activeSessionRunning = isRemoteSessionRunning(activeSession);
  useEffect(() => {
    if (activeTarget && activeSession?.gatewayHistory && streamState === 'connected' && peekRemoteSession(activeTarget)?.direct) {
      void refreshActiveHistory(false, { background: true });
    }
  }, [activeSession?.gatewayHistory, activeTarget, streamState, refreshActiveHistory]);
  useEffect(() => {
    if (!activeTarget || !activeSession?.online || !network.online) return;
    const needsCatchUp = activeSessionRunning && (!activeSession.controlConnected || streamState !== 'connected' || historyState === 'failed');
    return startAuthGuardedInterval(authGuardRef.current, needsCatchUp ? 3_500 : VISIBLE_SYNC_INTERVAL_MS, () => {
      if (isAppInBackground() && !androidWorkBridge()?.isRemoteWorkVisible?.(activeTarget.runnerId, activeTarget.hubSessionId)) return;
      if (rateLimitRef.current.isCoolingDown(endpointKey) && !canReadPureLocalHistory(activeTarget, runnersRef.current, sessionsRef.current)) return;
      const preferLocal = shouldPreferLocalBackgroundPoll({
        session: activeSession, runner: activeRunner, activeSessionRunning, events: activeEventsRef.current,
      });
      void refreshActiveHistory(false, { background: true, preferLocal });
    });
  }, [activeRunner?.localDirect, activeSession?.agent, activeSession?.controlConnected, activeSession?.online, activeSessionRunning, activeTarget, endpointKey, historyState, network.online, refreshActiveHistory, streamState]);

  const activeContext = useMemo(
    () => resolveActiveContextUsage(activeSession, activeRunner, activeTarget, historyVisible, activeEvents),
    [activeEvents, activeRunner, activeSession, activeTarget, historyVisible],
  );
  const [dismissedPromptSuggestions, setDismissedPromptSuggestions] = useState<ReadonlySet<string>>(() => new Set());
  const latestPromptSuggestion = useMemo(
    () => activeTarget && historyVisible ? latestRemotePromptSuggestion(activeEvents, activeTarget.hubSessionId) : undefined,
    [activeEvents, activeTarget, historyVisible],
  );
  const { key: activePromptSuggestionKey, text: activePromptSuggestion, hasModelSuggestion: hasActivePromptSuggestion } = useMemo(
    () => resolveRemotePromptSuggestionState(latestPromptSuggestion, activeTarget, dismissedPromptSuggestions),
    [activeTarget, dismissedPromptSuggestions, latestPromptSuggestion],
  );
  const dismissPromptSuggestion = useCallback(() => {
    if (!activePromptSuggestionKey) return;
    setDismissedPromptSuggestions((prev) => {
      if (prev.has(activePromptSuggestionKey)) return prev;
      const next = new Set(prev);
      next.add(activePromptSuggestionKey);
      return next;
    });
  }, [activePromptSuggestionKey]);
  const activeFolded = useMemo(
    () => resolveActiveFoldedTranscript(activeTarget, historyVisible, activeSession, activeEvents, activeCommands),
    [activeCommands, activeEvents, activeSession?.currentTurnId, activeTarget, historyVisible],
  );
  useEffect(() => {
    if (!activeTarget || activeTarget !== historyOwner) return;
    setOptimisticPrompts(prev => pruneReconciledOptimisticPrompts(prev, activeFolded.items, activeTarget.runnerId, activeTarget.hubSessionId, activeCommands, activeFolded.interruptedTurns, activeSession?.failedTurnId));
  }, [activeFolded, activeTarget, activeCommands, activeSession?.failedTurnId, historyOwner, optimisticPrompts]);

  const activeItems = useMemo<MergedRemoteTranscriptItem[]>(() => {
    const next = activeTarget ? mergeOptimisticTranscript(activeFolded.items, optimisticPrompts, activeTarget.runnerId, activeTarget.hubSessionId, activeCommands, activeFolded.interruptedTurns) : [];
    const stabilized = stabilizeTranscriptItems(activeItemsRef.current, next);
    activeItemsRef.current = stabilized;
    return stabilized;
  }, [activeCommands, activeFolded, activeTarget, optimisticPrompts]);

  const selectRemoteSession = useCallback((runnerId: string, hubSessionId: string) => {
    const result = applyExplicitRemoteSelection({ runnerId, hubSessionId }, {
      nativeIds: nativeRef.current.ids, runners: runnersRef.current, sessions: sessionsRef.current,
      fromCache: fromCacheRef.current, verifiedLocalRunnerId: nativeRef.current.verifiedLocalRunnerId,
      activeTargetRef, onSelectNative: nativeRef.current.select, setActiveTarget,
    });
    if (result.changed) {
      navigationEpochRef.current += 1;
      syncActiveEventsRefs(activeTargetRef.current, activeEventsRef, activeEventsOwnerKeyRef);
    }
  }, []);
  const warmRemoteSession = useCallback((runnerId: string, hubSessionId: string) => preloader.warm({ runnerId, hubSessionId }), [preloader]);
  const clearRemoteTarget = useCallback(() => {
    navigationEpochRef.current += 1;
    activeTargetRef.current = null;
    syncActiveEventsRefs(null, activeEventsRef, activeEventsOwnerKeyRef);
    setActiveTarget((prev) => (prev === null ? prev : null));
  }, []);
  const pushToast = useCallback((message: string) => { onToastRef.current(message); }, []);

  const queue = useRemotePromptQueue(endpointKey, configured && !fromCache && !error && network.online && !authPaused,
    activeSession, optimisticPrompts, pushToast, params.isEn, pollerGate);
  const actions = useAgentHubActions({
    runners, sessionsRef, navigationEpochRef, connectionEpochRef, activeTargetRef, activeSession, activeRunner, canonicalItems: activeFolded.items, optimisticPrompts, setOptimisticPrompts,
    setSessions, setActiveTarget, setControlPhase, setGlobalApprovals, setGlobalQuestions,
    refreshSnapshot, refreshActiveHistory, idempotencyRef, timersRef, onToastRef, migrateAttachments: queue.migrateAttachments, draftScope, fallbackOsmatModels: params.fallbackOsmatModels,
  });
  resetActionsRef.current = actions.resetActionState;

  const onlineRunners = useMemo(() => selectOnlineRunners(titledRunners, fromCache, network.online), [fromCache, network.online, titledRunners]);
  const sessionTitleMap = useMemo(() => buildSessionTitleMap(hydratedSessions), [hydratedSessions]);

  const allPendingApprovals = useVisibleApprovals(useMemo(
    () => mergeGlobalPendingApprovals(globalApprovals, activeTarget, activeFolded.pendingApprovals, sessionTitleMap,
      historyVisible ? activeCommands : [], hydratedSessions),
    [activeFolded.pendingApprovals, activeTarget, globalApprovals, sessionTitleMap, historyVisible, activeCommands, hydratedSessions],
  ));
  const allPendingQuestions = useMemo(
    () => mergeGlobalPendingQuestions(globalQuestions, activeTarget, activeFolded.pendingQuestions, sessionTitleMap,
      historyVisible ? activeCommands : [], hydratedSessions),
    [activeFolded.pendingQuestions, activeTarget, globalQuestions, sessionTitleMap, historyVisible, activeCommands, hydratedSessions],
  );
  const pendingCountForSession = useStablePendingCount(allPendingApprovals, allPendingQuestions);
  const gatewayPhase = useMemo(
    () => deriveGatewayPhase({
      configured, browserOnline: network.online, loading, error, streamState,
      hasCachedData: runners.length > 0 || sessions.length > 0 || fromCache,
      authPaused,
    }),
    [authPaused, configured, error, fromCache, loading, network.online, runners.length, sessions.length, streamState],
  );
  const hasPendingOptimisticPrompt = useMemo(
    () => activeItems.some((it) => it.optimisticStatus === 'sending' || it.optimisticStatus === 'sent'),
    [activeItems],
  );

  const activePendingApprovals = useMemo(
    () => allPendingApprovals.filter(app => app.runnerId === activeTarget?.runnerId && app.hubSessionId === activeTarget.hubSessionId),
    [activeTarget, allPendingApprovals],
  );
  return useMemo<AgentHubGlobalStore>(() => ({
    queue, endpointKey, draftScope, fallbackOsmatModels: params.fallbackOsmatModels,
    configured, loading, hydratingRunnerIds, error, streamState, browserOnline: network.online, gatewayPhase, controlPhase,
    lastSyncedAt, fromCache, verifiedLocalRunnerId, snapshotPartial, runners: titledRunners, onlineRunners, sessions: hydratedSessions, activeTarget, activeSession, activeRunner,
    activeItems, activeContext, activePromptSuggestion, hasActivePromptSuggestion, dismissPromptSuggestion, activePlanSteps: activeFolded.planSteps, activeRetry: activeFolded.retry,
    activePendingApprovals, activeNativeCommands: activeFolded.nativeCommands,
    activePendingQuestions: allPendingQuestions.filter(q => q.runnerId === activeTarget?.runnerId && q.hubSessionId === activeTarget.hubSessionId),
    loadingHistory, historyVerified: !switching && historyVerified, historyFailed: !switching && historyState === 'failed',
    historyError: !switching && historyState === 'failed' ? historyError : '', hasPendingOptimisticPrompt,
    launchingKey: actions.launchingKey, cmdBusy: actions.cmdBusy, startingTurn: actions.startingTurn, resolvingIds: actions.resolvingIds,
    allPendingApprovals, allPendingQuestions, pendingCountForSession, refreshSnapshot, refreshActiveHistory,
    selectRemoteSession, warmRemoteSession, clearRemoteTarget, launchWorkspaceSession: actions.launchWorkspaceSession,
    changeSessionControl: actions.changeSessionControl,
    resumeCandidate: actions.resumeCandidate, sendSessionCommand: actions.sendSessionCommand,
    sendOptimisticPrompt: actions.sendOptimisticPrompt, retryOptimisticPrompt: actions.retryOptimisticPrompt,
    dismissOptimisticPrompt: actions.dismissOptimisticPrompt, resolveApproval: actions.resolveApproval,
    answerQuestion: actions.answerQuestion, delegateOsmatToRunner: actions.delegateOsmatToRunner, pushToast,
  }), [
    queue, endpointKey, draftScope, params.fallbackOsmatModels, actions, activeContext, activePromptSuggestion, hasActivePromptSuggestion, dismissPromptSuggestion, activeFolded, activeItems, activePendingApprovals, activeRunner, activeSession, activeTarget,
    allPendingApprovals, titledRunners, allPendingQuestions, clearRemoteTarget, configured, controlPhase, error, fromCache, verifiedLocalRunnerId, snapshotPartial, gatewayPhase,
    hasPendingOptimisticPrompt, hydratedSessions, hydratingRunnerIds, lastSyncedAt, loading, loadingHistory, historyVerified, historyState, historyError, network.online, onlineRunners, switching,
    pendingCountForSession, pushToast, refreshActiveHistory, refreshSnapshot, selectRemoteSession, warmRemoteSession, streamState,
  ]);
}
