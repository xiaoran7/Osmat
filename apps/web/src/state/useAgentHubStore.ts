import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clearAgentHubInsightsCache, preloadRemoteUsageSummary } from '../lib/agenthubInsightsCache';
import { enrichSessionsWithRunners, isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { nativeSessionId } from '../lib/conversationList';
import type { OsmatProductStore } from '../types/product';
import {
  fetchRemoteRunnerHello, requestRemoteV3Json, foldRemoteEvents, parseDirectSseBatch,
  mergeTranscriptEvents, reviveRemoteStreams, subscribeRemoteStream,
  type RemoteCommandRecord, type RemoteEventEnvelope, type RemoteRunnerInfo, type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import {
  buildConnectingSessionPlaceholder, computeAgentHubBackoffMs, includePendingLaunches, mergeHelloRunners,
  mergeSlimRunnersWithoutFlash, reconcileRunnerInterventions,
  finalAnswerTurn, hasTranscriptContent, resolveInitialStreamAfterCursor, sanitizeColdCachedRunners, sanitizeColdCachedSessions,
  shouldRejectRegressiveBackgroundSnapshot, stabilizeCommands, stabilizeEvents, stabilizeRecordMap,
  stabilizeRunners, stabilizeSessions, stabilizeTranscriptItems,
  type AgentHubGlobalStore,
} from './agentHubDiff';
import { createIdempotencyGuard, useNetworkStatus } from '../utils/experienceContinuity';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { syncRemoteArchives, disconnectArchiveSync } from './archivedSessionsStore';
import { syncPendingChoices } from './remoteSessionPreferences';
import {
  applyBindingUpdatesToSessions, applyGlobalStreamFrameToInterventions, applyPromptReceipt, countPendingInterventionsForSession,
  isRemoteFrameForSession,
  deriveGatewayPhase, interventionKey, mergeGlobalPendingApprovals, mergeGlobalPendingQuestions,
  mergeOptimisticTranscript, pruneReconciledOptimisticPrompts, reconcileSnapshotInterventions,
  type AgentHubControlPhase, type AgentHubGatewayPhase, type GlobalRemoteApproval,
  type GlobalRemoteQuestion, type MergedRemoteTranscriptItem, type OptimisticRemotePrompt,
} from './agentHubFsm';
import {
  cachePreparedTranscript, clearCachedRemoteSessionEvents, createRemotePreloader,
  getCachedRemoteSessionEvents, peekRemoteSession, remoteSessionCacheKey, setCachedRemoteSessionEvents,
} from './agentHubPreload';
import { mergeHistoryWithLiveEvents, mergeStreamFrames, readRemoteHistory } from './agentHubHistory';
import { createRafBatcher, createTimerBag } from './ephemeralStores';
import { canReadLocalRunner, readSessionSnapshots } from './agentHubSnapshot';
import { useAgentHubEndpoint } from './useAgentHubEndpoint';
import { androidWorkBridge } from './notificationsBridge';
import { useVisibleApprovals } from './useVisibleApprovals';
import { titleKey, useRemoteSessionTitles } from './remoteSessionTitles';
import { useRemotePromptQueue } from './useRemotePromptQueue';
import { latestContextUsage } from '@xiaoran7/agenthub-remote-core/fold';
import { toCoreRemoteEvent } from '../lib/agenthubRemoteFold';
import {
  useAgentHubActions, type ActiveRemoteTarget, type LaunchWorkspaceOptions, type SendRemotePromptOptions,
} from './useAgentHubActions';

export type {
  ActiveRemoteTarget, AgentHubControlPhase, AgentHubGatewayPhase, AgentHubGlobalStore,
  GlobalRemoteApproval, GlobalRemoteQuestion, LaunchWorkspaceOptions,
  MergedRemoteTranscriptItem, SendRemotePromptOptions,
};

interface TaggedRemoteFrame {
  targetKey: string;
  frame: RemoteEventEnvelope;
}

const HELLO_READY_THROTTLE_MS = 1_500;
const HELLO_TTL_MS = 20_000;
const VISIBLE_SYNC_INTERVAL_MS = 20_000;

function inBackground(): boolean {
  return (typeof document !== 'undefined' && document.hidden) || androidWorkBridge()?.isAppInForeground?.() === false;
}

export function useAgentHubStore(params: {
  native?: Pick<OsmatProductStore, 'sessions' | 'selectSession'>;
  gatewayBaseUrl?: string;
  agentHubBaseUrl?: string;
  hasAgentHubAuth?: boolean;
  agentHubTokenMasked?: string;
  initialTarget?: ActiveRemoteTarget | null;
  onToast: (message: string) => void;
}): AgentHubGlobalStore {
  const { agentHubBaseUrl, initialTarget = null, onToast } = params;
  const network = useNetworkStatus();
  const { initial, endpointKey, writeCache } = useAgentHubEndpoint(params);
  const cached = initial.cache;

  const [configured, setConfigured] = useState<boolean>(
    () => Boolean(agentHubBaseUrl?.trim()) || Boolean(cached?.configured),
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [streamState, setStreamState] = useState<'connected' | 'disconnected'>('disconnected');
  const [runners, setRunners] = useState(() => sanitizeColdCachedRunners(cached?.cachedAt, cached?.runners));
  const [sessions, setSessions] = useState<RemoteSessionInfo[]>(() => sanitizeColdCachedSessions(cached?.cachedAt, cached?.sessions));
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(() => cached?.cachedAt ?? null);
  const [fromCache, setFromCache] = useState<boolean>(() => Boolean(cached));
  const [selected, setActiveTarget] = useState<ActiveRemoteTarget | null>(initial.changed ? null : initialTarget);
  const nativeIds = useMemo(() => new Set(params.native?.sessions.map(session => session.sessionId)), [params.native?.sessions]);
  const localId = fromCache ? undefined : runners.find(runner => runner.localDirect)?.id;
  const nativeId = selected && nativeSessionId(nativeIds, localId, sessions.find(session =>
    session.runnerId === selected.runnerId && session.hubSessionId === selected.hubSessionId));
  const activeTarget = nativeId ? null : selected;
  useEffect(() => {
    if (!nativeId) return;
    setActiveTarget(null);
    params.native?.selectSession(nativeId);
  }, [nativeId, params.native?.selectSession]);
  const [loadedEvents, setActiveEvents] = useState<RemoteEventEnvelope[]>([]);
  const [loadedCommands, setActiveCommands] = useState<RemoteCommandRecord[]>([]);
  const [optimisticPrompts, setOptimisticPrompts] = useState<OptimisticRemotePrompt[]>([]);
  const [controlPhase, setControlPhase] = useState<AgentHubControlPhase>('readonly');
  const [historyOwner, setHistoryOwner] = useState<ActiveRemoteTarget | null>(null);
  const [historyState, setHistoryState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const switching = activeTarget !== historyOwner;
  const selectedCache = switching && activeTarget ? peekRemoteSession(activeTarget) : undefined;
  const activeEvents = selectedCache?.events ?? loadedEvents;
  const activeCommands = selectedCache?.commands ?? loadedCommands;
  const historyVisible = !switching || Boolean(selectedCache);
  const loadingHistory = Boolean(activeTarget && (switching
    ? !selectedCache || !hasTranscriptContent(selectedCache.events)
    : historyState === 'loading'));
  const [globalApprovals, setGlobalApprovals] = useState<Record<string, GlobalRemoteApproval>>({});
  const [globalQuestions, setGlobalQuestions] = useState<Record<string, GlobalRemoteQuestion>>({});

  const globalCursorRef = useRef<number>(resolveInitialStreamAfterCursor(cached?.cachedAt, cached?.cursor));
  const snapshotCursorRef = useRef<number>(0);
  const snapshotRequest = useRef<AbortController | null>(null);
  useEffect(() => () => snapshotRequest.current?.abort(), []);
  const historyRequest = useRef<AbortController | null>(null);
  const pendingRefresh = useRef<{ background: true; preferLocal?: boolean } | null>(null);
  const navigationEpochRef = useRef<number>(0);
  const autoPreviewedKeysRef = useRef<Set<string>>(new Set());
  const backoffAttemptRef = useRef<number>(0);
  const pendingHistoryRetryRef = useRef<{ key: string; count: number }>({ key: '', count: 0 });
  const helloEpochRef = useRef<number>(0);
  const helloLastFetchAtRef = useRef<Map<string, number>>(new Map());
  const idempotencyRef = useRef(createIdempotencyGuard(1200));
  const lastWakeAtRef = useRef(0);
  const timersRef = useRef(createTimerBag());
  useEffect(() => () => timersRef.current.clearAll(), []);
  const activeTargetRef = useRef<ActiveRemoteTarget | null>(activeTarget);
  activeTargetRef.current = activeTarget;
  const activeEventsRef = useRef<RemoteEventEnvelope[]>(activeEvents);
  activeEventsRef.current = activeEvents;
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

  const historySource = useCallback(() => ({
    sessions: sessionsRef.current, runners: runnersRef.current, alreadyPreviewed: autoPreviewedKeysRef.current,
    streamConnected: streamStateRef.current === 'connected',
  }), []);
  const preloader = useMemo(() => createRemotePreloader(historySource), [historySource]);
  useEffect(() => preloader.clear, [preloader, endpointKey]);

  const resetConnection = useCallback(() => {
    disconnectArchiveSync();
    navigationEpochRef.current += 1;
    helloEpochRef.current += 1;
    helloLastFetchAtRef.current.clear();
    autoPreviewedKeysRef.current.clear();
    timersRef.current.clearAll();
    historyRequest.current?.abort();
    pendingRefresh.current = null;
    clearCachedRemoteSessionEvents();
    clearAgentHubInsightsCache();
    backoffAttemptRef.current = 0;
    globalCursorRef.current = 0;
    snapshotCursorRef.current = 0;
    activeTargetRef.current = null;
    lastSyncedAtRef.current = null;
    runnersRef.current = [];
    sessionsRef.current = [];
    activeEventsRef.current = [];
    setActiveTarget(null);
    setLastSyncedAt(null);
    setError('');
    setRunners([]);
    setSessions([]);
    setActiveEvents([]);
    setActiveCommands([]);
    setGlobalApprovals({});
    setGlobalQuestions({});
    setOptimisticPrompts([]);
    setFromCache(false);
    writeCache({ cachedAt: Date.now(), configured: false, cursor: 0, runners: [], sessions: [] });
  }, [writeCache]);

  const hydrateRunnerHello = useCallback((runnerIds: readonly string[], force = false, localOnly = false) => {
    const epoch = helloEpochRef.current;
    const now = Date.now();
    for (const id of runnerIds) {
      if (!id) continue;
      if (!force) {
        const lastAt = helloLastFetchAtRef.current.get(id) ?? 0;
        const elapsed = now - lastAt;
        if (elapsed < HELLO_READY_THROTTLE_MS) {
          const remainingMs = Math.max(200, HELLO_READY_THROTTLE_MS - elapsed + 50);
          timersRef.current.schedule(`hello-trailing:${id}`, () => {
            void hydrateRunnerHello([id], true);
          }, remainingMs);
          continue;
        }
      }
      helloLastFetchAtRef.current.set(id, now);
      void fetchRemoteRunnerHello(id, AbortSignal.timeout(15_000), localOnly).catch(() => null).then(res => {
        if (epoch !== helloEpochRef.current) return;
        const current = runnersRef.current.find(runner => runner.id === id);
        if (!current?.online) return;
        const runner = res?.ok && res.runner.id === id ? res.runner : null;
        if (helloLastFetchAtRef.current.get(id) !== now && !(runner && localOnly && current.discoveryPending)) return;
        if (!runner && !current.discoveryPending) return;
        const updatedById = new Map([[id, runner ?? current]]);
        const nextRunners = mergeHelloRunners(runnersRef.current, updatedById);
        if (nextRunners !== runnersRef.current) {
          runnersRef.current = nextRunners;
          setRunners(nextRunners);
          writeCache({
            cachedAt: Date.now(),
            configured: true,
            cursor: globalCursorRef.current,
            runners: nextRunners,
            sessions: sessionsRef.current,
          });
        }
        if (runner) {
          setGlobalApprovals((prev) => reconcileRunnerInterventions(prev, updatedById, (fresh) =>
            (fresh.pendingApprovals ?? []).map((app) => [interventionKey(fresh.id, app.hubSessionId, app.approvalId), { ...app, runnerId: fresh.id }])));
          setGlobalQuestions((prev) => reconcileRunnerInterventions(prev, updatedById, (fresh) =>
            (fresh.pendingQuestions ?? []).map((q) => [interventionKey(fresh.id, q.hubSessionId, q.questionId), { ...q, runnerId: fresh.id }])));
        }
      });
    }
  }, [writeCache]);

  const refreshSnapshot = useCallback(async (opts?: { silent?: boolean; forceHello?: boolean }) => {
    snapshotRequest.current?.abort();
    const request = new AbortController();
    snapshotRequest.current = request;
    const hasData = runnersRef.current.length > 0 || sessionsRef.current.length > 0;
    if (!(opts?.silent ?? hasData)) setLoading(true);
    const snapshotStartedAt = Date.now();
    const cursorAtStart = globalCursorRef.current;
    const localFirst = (!hasData || opts?.forceHello === true) && canReadLocalRunner();
    const current = () => ({
      cursor: globalCursorRef.current, runners: runnersRef.current, sessions: sessionsRef.current,
    });
    try {
      await readSessionSnapshots(request.signal, localFirst, current, snap => {
        if (!snap.configured) {
          setConfigured(false);
          resetConnection();
          return;
        }
        if (snap.gateway !== 'unavailable' && globalCursorRef.current > cursorAtStart && snap.cursor < globalCursorRef.current) return;
        setConfigured(true);
        setLoading(false);
        const pending = snap.gateway === 'pending';
        const offline = snap.gateway === 'unavailable';
        if (!pending) {
          backoffAttemptRef.current = offline ? backoffAttemptRef.current + 1 : 0;
          setError(offline ? snap.error || 'AgentHub 网关离线' : '');
        }
        if (snap.archives !== undefined) {
          void syncRemoteArchives(snap.archives, snap.runners,
            (scope, changes) => requestRemoteV3Json('/archives', { scope, changes }, undefined, undefined, AbortSignal.timeout(12_000)),
            () => onToastRef.current('归档已保存在本机，稍后重试同步'));
        }
        if (!snap.gateway) syncPendingChoices(snap.sessions);
        const prevRunners = runnersRef.current;
        const merged = mergeSlimRunnersWithoutFlash(prevRunners, snap.runners);
        const nextRunners = stabilizeRunners(prevRunners, merged);
        const nextSessions = stabilizeSessions(sessionsRef.current, snap.sessions, snapshotStartedAt);
        const runnersChanged = nextRunners !== prevRunners;
        const sessionsChanged = nextSessions !== sessionsRef.current;
        if (runnersChanged) {
          runnersRef.current = nextRunners;
          setRunners(nextRunners);
        }
        if (sessionsChanged) {
          sessionsRef.current = nextSessions;
          setSessions(nextSessions);
        }

        const snapOpts = { snapshotStale: snap.cursor < globalCursorRef.current, gatewayPartial: Boolean(snap.gateway) };
        setGlobalApprovals((prev) => stabilizeRecordMap(prev, reconcileSnapshotInterventions(prev, prevRunners, snap.runners, nextRunners, snapOpts,
          (r) => (r.pendingApprovals ?? []).map((app) => [interventionKey(r.id, app.hubSessionId, app.approvalId), { ...app, runnerId: r.id }]))));
        setGlobalQuestions((prev) => stabilizeRecordMap(prev, reconcileSnapshotInterventions(prev, prevRunners, snap.runners, nextRunners, snapOpts,
          (r) => (r.pendingQuestions ?? []).map((q) => [interventionKey(r.id, q.hubSessionId, q.questionId), { ...q, runnerId: r.id }]))));

        const now = Date.now();
        if (runnersChanged || sessionsChanged || errorRef.current !== '' || fromCacheRef.current || lastSyncedAtRef.current === null) {
          lastSyncedAtRef.current = now;
          setLastSyncedAt(now);
          if (fromCacheRef.current) setFromCache(false);
        }
        if (!snap.gateway) {
          globalCursorRef.current = snap.cursor;
          snapshotCursorRef.current = snap.cursor;
        }
        if (runnersChanged || sessionsChanged || fromCacheRef.current) {
          writeCache({
            cachedAt: now,
            configured: snap.configured,
            cursor: snap.cursor,
            runners: nextRunners,
            sessions: nextSessions,
          });
        }
        if (!snap.gateway && nextRunners.some((r) => r.online)) {
          preloadRemoteUsageSummary('7d');
        }
        const forceHello = opts?.forceHello === true;
        const needHelloIds = nextRunners
          .filter((r) => {
            if (!r.online || (pending && !r.localDirect)) return false;
            if (forceHello || !r.hasFullDiscovery || !r.models) return true;
            const lastAt = helloLastFetchAtRef.current.get(r.id) ?? 0;
            return now - lastAt >= HELLO_TTL_MS;
          })
          .map((r) => r.id);
        if (needHelloIds.length > 0) {
          void hydrateRunnerHello(needHelloIds, forceHello, pending || offline);
        }
      });
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [hydrateRunnerHello, resetConnection, writeCache]);

  const applyBindings = useCallback((updates: Parameters<typeof applyBindingUpdatesToSessions>[1], observedAtMs?: number) => {
    setSessions((prev) => {
      const next = applyBindingUpdatesToSessions(prev, updates, runnersRef.current, observedAtMs);
      sessionsRef.current = next;
      return next;
    });
  }, []);

  const refreshActiveHistory = useCallback(async (forceFull = false, opts?: { background?: boolean; preferLocal?: boolean }) => {
    const target = activeTargetRef.current;
    if (!target) return;
    if (opts?.background && historyRequest.current) {
      pendingRefresh.current = { background: true, preferLocal: opts.preferLocal || pendingRefresh.current?.preferLocal };
      return;
    }
    pendingRefresh.current = null;
    historyRequest.current?.abort();
    const request = new AbortController();
    historyRequest.current = request;
    if (forceFull && !opts?.background) {
      const runner = runnersRef.current.find(item => item.id === target.runnerId);
      autoPreviewedKeysRef.current.delete(`${target.runnerId}::${target.hubSessionId}::${runner?.hostGeneration}`);
      void refreshSnapshot({ silent: true, forceHello: true });
    }
    let cachedHit = getCachedRemoteSessionEvents(target.runnerId, target.hubSessionId);
    const isBackground = Boolean(opts?.background || activeEventsRef.current.length > 0);
    if (!opts?.background) {
      setHistoryState('loading');
      pendingHistoryRetryRef.current = { key: '', count: 0 };
    }
    const detailRequestedAt = Date.now();
    let outcome: typeof historyState = hasTranscriptContent(activeEventsRef.current) ? 'ready' : 'failed';
    try {
      if (!forceFull && await preloader.waitInFlight(target, request.signal)) {
        if (request.signal.aborted || activeTargetRef.current !== target) return;
        cachedHit = getCachedRemoteSessionEvents(target.runnerId, target.hubSessionId);
        const currentSession = sessionsRef.current.find((s) => s.runnerId === target.runnerId && s.hubSessionId === target.hubSessionId);
        if (cachedHit && hasTranscriptContent(cachedHit.events) && !cachedHit.direct && cachedHit.cursorMeta.lastPolledGlobalCursor >= 0 && !cachedHit.commands.some(c => !c.receipt) && currentSession?.providerSessionId && Date.now() - cachedHit.fetchedAt < 2_500) {
          const nextEvents = stabilizeEvents(activeEventsRef.current, cachedHit.events);
          if (nextEvents !== activeEventsRef.current) { activeEventsRef.current = nextEvents; setActiveEvents(nextEvents); }
          setActiveCommands(prev => stabilizeCommands(prev, cachedHit!.commands));
          outcome = 'ready';
          return;
        }
      }
      const result = await readRemoteHistory(target, forceFull ? null : cachedHit, request.signal, historySource, (events, cursor) => {
        if (activeTargetRef.current !== target || hasTranscriptContent(activeEventsRef.current) || !hasTranscriptContent(events)) return;
        const partial = mergeTranscriptEvents(events, activeEventsRef.current, cursor);
        activeEventsRef.current = partial;
        setActiveEvents(partial);
        setCachedRemoteSessionEvents(target.runnerId, target.hubSessionId, partial, cursor);
        setHistoryState('ready');
        outcome = 'ready';
      }, opts?.preferLocal);
      if (request.signal.aborted || activeTargetRef.current !== target || !result) return;
      const { detail, commands: nextCommands, cursorMeta } = result;
      const merged = mergeHistoryWithLiveEvents(result, cachedHit, activeEventsRef.current);
      outcome = 'ready';
      if (!merged) return;
      if (isBackground && shouldRejectRegressiveBackgroundSnapshot(activeEventsRef.current, merged, result.direct || cachedHit?.direct)) return;
      const current = sessionsRef.current.find((session) => session.runnerId === target.runnerId && session.hubSessionId === target.hubSessionId);
      if (detail?.binding && (current?.bindingStateAtMs ?? 0) <= detailRequestedAt) {
        applyBindings([{ runnerId: target.runnerId, binding: detail.binding, provider: detail.provider }], detailRequestedAt);
      }

      if (detail?.commands) setActiveCommands(prev => stabilizeCommands(prev, nextCommands));
      const nextEvents = stabilizeEvents(activeEventsRef.current, merged);
      if (nextEvents !== activeEventsRef.current) {
        activeEventsRef.current = nextEvents;
        setActiveEvents(nextEvents);
      }
      setCachedRemoteSessionEvents(target.runnerId, target.hubSessionId, nextEvents, cursorMeta.cursor, {
        commands: nextCommands, cursorMeta, direct: result.direct,
      });
      const targetKey = remoteSessionCacheKey(target.runnerId, target.hubSessionId);
      if (result.reconcile && streamStateRef.current === 'connected') {
        pendingRefresh.current ??= { background: true };
      }
      const hasPendingCmd = nextCommands.some(command => !command.receipt);
      const targetRunnerOnline = runnersRef.current.some(runner => runner.id === target.runnerId && runner.online);
      const bound = Boolean(detail?.binding?.provider_session_id || current?.providerSessionId);
      const awaitingInitialSnapshot = !hasTranscriptContent(merged) &&
        Boolean(bound || targetRunnerOnline || detail?.binding?.control_connected || nextCommands.length);
      if (hasPendingCmd || awaitingInitialSnapshot) {
        const prevRetry = pendingHistoryRetryRef.current;
        const nextCount = prevRetry.key === targetKey ? prevRetry.count + 1 : 1;
        if (nextCount <= 5) {
          if (awaitingInitialSnapshot) outcome = 'loading';
          pendingHistoryRetryRef.current = { key: targetKey, count: nextCount };
          timersRef.current.schedule(`pending-hist:${targetKey}`, () => {
            if (activeTargetRef.current === target) void refreshActiveHistory(false, { background: true });
          }, nextCount === 1 ? 900 : 1_500);
        } else if (awaitingInitialSnapshot && bound) {
          outcome = 'failed';
        }
      } else if (pendingHistoryRetryRef.current.key === targetKey) {
        pendingHistoryRetryRef.current = { key: '', count: 0 };
      }
    } finally {
      if (historyRequest.current === request) {
        historyRequest.current = null;
        if (activeTargetRef.current === target) {
          setHistoryState(outcome);
          if (pendingRefresh.current) void refreshActiveHistory(false, pendingRefresh.current);
        }
      }
    }
  }, [applyBindings, historySource, preloader, refreshSnapshot]);

  const prevEndpointKeyRef = useRef(initial.changed ? null : endpointKey);
  useEffect(() => {
    if (prevEndpointKeyRef.current !== endpointKey) {
      prevEndpointKeyRef.current = endpointKey;
      resetConnection();
    }
    void refreshSnapshot({ forceHello: true });
  }, [endpointKey, network.online, refreshSnapshot, resetConnection]);

  // Silent flicker-free background recovery & live drift-sync with exponential backoff on error
  useEffect(() => {
    if (!configured || !network.online) return;
    let disposed = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleNext = () => {
      if (disposed) return;
      const needsRecovery = Boolean(errorRef.current) || streamStateRef.current !== 'connected';
      const delayMs = needsRecovery ? computeAgentHubBackoffMs(backoffAttemptRef.current) : VISIBLE_SYNC_INTERVAL_MS;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        if (disposed) return;
        if (inBackground()) {
          scheduleNext();
          return;
        }
        void refreshSnapshot({ silent: true }).finally(scheduleNext);
      }, delayMs);
    };
    scheduleNext();
    return () => {
      disposed = true;
      if (pollTimer !== null) clearTimeout(pollTimer);
    };
  }, [configured, endpointKey, error, network.online, refreshSnapshot, streamState]);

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

    let disposed = false;
    const frameBatcher = createRafBatcher<TaggedRemoteFrame>((batch) => {
      if (disposed || batch.length === 0) return;
      const curTarget = activeTargetRef.current;
      if (!curTarget) return;
      const expectedKey = remoteSessionCacheKey(curTarget.runnerId, curTarget.hubSessionId);
      const matching = batch.filter((item) => item.targetKey === expectedKey).map((item) => item.frame);
      if (matching.length === 0) return;
      const cached = getCachedRemoteSessionEvents(curTarget.runnerId, curTarget.hubSessionId);
      const next = mergeStreamFrames(cached, activeEventsRef.current, matching);
      if (next === activeEventsRef.current) return;
      activeEventsRef.current = next;
      setActiveEvents(next);
      // Preserve HTTP-verified cursorMeta.cursor so live SSE bursts never advance httpCursor past an unfetched snapshot.
      setCachedRemoteSessionEvents(curTarget.runnerId, curTarget.hubSessionId, next, globalCursorRef.current, {
        preserveHttpCursor: true,
      });
    });

    const unsub = subscribeRemoteStream(
      globalCursorRef.current,
      (frame) => {
        if (disposed) return;
        if (frame.cursor > globalCursorRef.current) globalCursorRef.current = frame.cursor;
        if (frame.payload.receipt) {
          const receipt = toCoreRemoteEvent(frame).payload.receipt;
          setOptimisticPrompts(prev => applyPromptReceipt(prev, frame.runner_id, receipt));
        }
        if (frame.cursor > 0 && frame.cursor <= snapshotCursorRef.current) return;
        applyGlobalStreamFrameToInterventions(
          frame,
          setGlobalApprovals,
          setGlobalQuestions,
          () => triggerTactileFeedback('warning'),
        );
      },
      (nextState) => {
        if (disposed) return;
        streamStateRef.current = nextState;
        setStreamState((prev) => (prev === nextState ? prev : nextState));
        if (nextState === 'connected') {
          backoffAttemptRef.current = 0;
          if (fromCacheRef.current) setFromCache(false);
        }
      },
      () => {
        if (disposed) return;
        preloader.resync();
        void refreshSnapshot({ silent: true, forceHello: true });
        if (activeTargetRef.current) {
          void refreshActiveHistory(false, { background: true });
        }
      },
      (bindingUpdates) => {
        if (disposed) return;
        applyBindings(bindingUpdates, Date.now());
        const affectedRunners = Array.from(new Set(bindingUpdates.map((u) => u.runnerId).filter(Boolean)));
        if (affectedRunners.length > 0) {
          timersRef.current.schedule(`hello-bind:${affectedRunners.join(',')}`, () => { void hydrateRunnerHello(affectedRunners, false); }, 1_200);
        }
      },
      (readyRunnerIds) => {
        if (disposed) return;
        timersRef.current.schedule(
          `hello:${readyRunnerIds.join(',')}`,
          () => { void hydrateRunnerHello(readyRunnerIds, false); },
          150,
        );
      },
      (rawFrames) => {
        if (disposed) return;
        preloader.accept(rawFrames);
        const curTarget = activeTargetRef.current;
        if (!curTarget) return;
        const batch = parseDirectSseBatch(rawFrames, curTarget.runnerId, curTarget.hubSessionId);
        if (!batch.relevant) return;
        if (batch.events.length > 0) {
          const targetKey = remoteSessionCacheKey(curTarget.runnerId, curTarget.hubSessionId);
          for (const ev of batch.events) {
            if (isRemoteFrameForSession(ev, curTarget)) frameBatcher.push({ targetKey, frame: ev as unknown as RemoteEventEnvelope });
          }
        }
        if (batch.events.some(event => event.payload.event?.kind === 'turn/completed' && isRemoteFrameForSession(event, curTarget))) {
          void refreshActiveHistory(false, { background: true, preferLocal: true });
        } else if (batch.needsDetailReconcile) {
          timersRef.current.schedule(
            `reconcile:${curTarget.runnerId}::${curTarget.hubSessionId}`,
            () => {
              if (activeTargetRef.current === curTarget) void refreshActiveHistory(false, { background: true });
            },
            120,
          );
        }
      },
      () => snapshotCursorRef.current,
    );

    const onVisibilityOrOnline = () => {
      if (inBackground()) return;
      const now = Date.now(); if (now - lastWakeAtRef.current < 1_000) return; lastWakeAtRef.current = now;
      backoffAttemptRef.current = 0;
      reviveRemoteStreams(20_000);
      preloader.resync();
      void refreshSnapshot({ silent: true, forceHello: true });
      if (activeTargetRef.current) {
        void refreshActiveHistory(false, { background: true });
      }
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityOrOnline);
    if (typeof window !== 'undefined') window.addEventListener('online', onVisibilityOrOnline);

    return () => {
      disposed = true;
      frameBatcher.cancel();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityOrOnline);
      if (typeof window !== 'undefined') window.removeEventListener('online', onVisibilityOrOnline);
      unsub();
    };
  }, [applyBindings, configured, endpointKey, hydrateRunnerHello, network.online, preloader, refreshActiveHistory, refreshSnapshot]);

  useEffect(() => {
    setHistoryOwner(activeTarget);
    pendingHistoryRetryRef.current = { key: '', count: 0 };
    if (!activeTarget) {
      activeEventsRef.current = [];
      setActiveEvents([]);
      setActiveCommands([]);
      setHistoryState('ready');
      setControlPhase('readonly');
      return;
    }
    const cachedHit = getCachedRemoteSessionEvents(activeTarget.runnerId, activeTarget.hubSessionId);
    const initialEvents = cachedHit ? cachedHit.events : [];
    setHistoryState(hasTranscriptContent(initialEvents) ? 'ready' : 'loading');
    activeEventsRef.current = initialEvents;
    setActiveEvents(initialEvents);
    setActiveCommands(cachedHit ? cachedHit.commands : []);
    void refreshActiveHistory(false, { background: initialEvents.length > 0, preferLocal: true });
    return () => { historyRequest.current?.abort(); historyRequest.current = null; };
  }, [activeTarget, endpointKey, refreshActiveHistory]);

  const activePromptTitle = activeTarget && peekRemoteSession(activeTarget)?.promptTitle;
  const titles = useRemoteSessionTitles(endpointKey, sessions, runners, configured && !fromCache && network.online, peekRemoteSession);
  const titledRunners = useMemo(() => !titles.size ? runners : runners.map(runner => ({
    ...runner, candidates: runner.candidates.map(candidate => {
      const title = titles.get(titleKey(runner.id, candidate.providerSessionId));
      return title ? { ...candidate, title } : candidate;
    }),
  })), [runners, titles]);
  const hydratedSessions = useMemo(() => includePendingLaunches(enrichSessionsWithRunners(sessions, runners,
    session => peekRemoteSession(session)?.promptTitle ?? titles.get(titleKey(session.runnerId, session.providerSessionId ?? ''))),
    optimisticPrompts, runners), [runners, sessions, optimisticPrompts, activePromptTitle, titles]);
  useEffect(() => {
    if (!configured || !network.online || fromCache) return preloader.clear();
    preloader.update(hydratedSessions.filter(item => !nativeSessionId(nativeIds, localId, item)), activeTarget);
  }, [activeTarget, configured, fromCache, hydratedSessions, network.online, preloader, nativeIds, localId]);
  useEffect(() => {
    if (!configured || !network.online) return;
    const timer = window.setInterval(() => {
      if (!inBackground()) preloader.resync();
    }, streamState === 'connected' ? VISIBLE_SYNC_INTERVAL_MS : 3_500);
    return () => window.clearInterval(timer);
  }, [configured, network.online, preloader, streamState]);
  const activeSession = useMemo<RemoteSessionInfo | null>(
    () =>
      !activeTarget
        ? null
        : hydratedSessions.find((s) => s.runnerId === activeTarget.runnerId && s.hubSessionId === activeTarget.hubSessionId) ??
          buildConnectingSessionPlaceholder(activeTarget, titledRunners),
    [activeTarget, hydratedSessions, titledRunners],
  );
  useEffect(() => {
    setControlPhase(activeSession?.controlConnected ? 'controlled' : 'readonly');
  }, [activeSession?.runnerId, activeSession?.hubSessionId, activeSession?.controlConnected]);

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
    const id = window.setInterval(() => {
      if (inBackground() && !androidWorkBridge()?.isRemoteWorkVisible?.(activeTarget.runnerId, activeTarget.hubSessionId)) return;
      const preferLocal = !activeSessionRunning && activeSession.agent === 'codex' && !finalAnswerTurn(activeEventsRef.current);
      void refreshActiveHistory(false, { background: true, preferLocal });
    }, needsCatchUp ? 3_500 : VISIBLE_SYNC_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [activeSession?.agent, activeSession?.controlConnected, activeSession?.online, activeSessionRunning, activeTarget, historyState, network.online, refreshActiveHistory, streamState]);

  const activeContext = useMemo(() => {
    if (!activeSession) return null;
    const candidate = activeRunner?.candidates.find(item => item.providerSessionId === activeSession.providerSessionId);
    const events = activeTarget && historyVisible ? activeEvents.map(toCoreRemoteEvent) : [];
    return latestContextUsage(events, candidate ? {
      provider_session_id: candidate.providerSessionId, workspace_path: candidate.workspacePath,
      title: candidate.title, context_used_tokens: candidate.contextUsed, context_window_tokens: candidate.contextWindow,
    } : null);
  }, [activeEvents, activeRunner, activeSession, activeTarget, historyVisible]);
  const activeFolded = useMemo(() => {
    if (!activeTarget || !historyVisible) return { items: [], pendingApprovals: [], pendingQuestions: [], planSteps: [], nativeCommands: undefined, retry: undefined };
    const cached = peekRemoteSession(activeTarget);
    const turn = activeSession?.currentTurnId ?? null;
    if (cached?.prepared?.turn === turn && cached.events === activeEvents && cached.commands === activeCommands) {
      return cached.prepared.transcript;
    }
    const folded = foldRemoteEvents(activeEvents, activeTarget.hubSessionId, activeCommands, turn, cached?.retries);
    cachePreparedTranscript(activeTarget.runnerId, activeTarget.hubSessionId, activeEvents, activeCommands, turn, folded);
    return folded;
  }, [activeCommands, activeEvents, activeSession?.currentTurnId, activeTarget, historyVisible]);
  useEffect(() => {
    if (!activeTarget || activeTarget !== historyOwner) return;
    setOptimisticPrompts((prev) => pruneReconciledOptimisticPrompts(prev, activeFolded.items, activeTarget.runnerId, activeTarget.hubSessionId, activeCommands));
  }, [activeFolded.items, activeTarget, activeCommands, historyOwner]);

  const activeItems = useMemo<MergedRemoteTranscriptItem[]>(() => {
    const next = activeTarget ? mergeOptimisticTranscript(activeFolded.items, optimisticPrompts, activeTarget.runnerId, activeTarget.hubSessionId, activeCommands) : [];
    const stabilized = stabilizeTranscriptItems(activeItemsRef.current, next);
    activeItemsRef.current = stabilized;
    return stabilized;
  }, [activeCommands, activeFolded.items, activeTarget, optimisticPrompts]);

  const selectRemoteSession = useCallback((runnerId: string, hubSessionId: string) => {
    navigationEpochRef.current += 1;
    setActiveTarget((prev) => (prev && prev.runnerId === runnerId && prev.hubSessionId === hubSessionId ? prev : { runnerId, hubSessionId }));
  }, []);
  const warmRemoteSession = useCallback((runnerId: string, hubSessionId: string) => preloader.warm({ runnerId, hubSessionId }), [preloader]);
  const clearRemoteTarget = useCallback(() => {
    navigationEpochRef.current += 1;
    setActiveTarget((prev) => (prev === null ? prev : null));
  }, []);
  const pushToast = useCallback((message: string) => { onToastRef.current(message); }, []);

  const actions = useAgentHubActions({
    runners, sessionsRef, navigationEpochRef, activeSession, activeRunner, canonicalItems: activeFolded.items, optimisticPrompts, setOptimisticPrompts,
    setSessions, setActiveTarget, setControlPhase, setGlobalApprovals, setGlobalQuestions,
    refreshSnapshot, refreshActiveHistory, idempotencyRef, timersRef, onToastRef,
  });

  const onlineRunners = useMemo(() => titledRunners.filter((r) => r.online), [titledRunners]);
  const sessionTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of hydratedSessions) map.set(`${s.runnerId}::${s.hubSessionId}`, s.title);
    return map;
  }, [hydratedSessions]);

  const allPendingApprovals = useVisibleApprovals(useMemo(
    () => mergeGlobalPendingApprovals(globalApprovals, activeTarget, activeFolded.pendingApprovals, sessionTitleMap,
      historyOwner === activeTarget ? activeCommands : [], hydratedSessions),
    [activeFolded.pendingApprovals, activeTarget, globalApprovals, sessionTitleMap, historyOwner, activeCommands, hydratedSessions],
  ));
  const allPendingQuestions = useMemo(
    () => mergeGlobalPendingQuestions(globalQuestions, activeTarget, activeFolded.pendingQuestions, sessionTitleMap),
    [activeFolded.pendingQuestions, activeTarget, globalQuestions, sessionTitleMap],
  );
  const pendingCountForSession = useCallback(
    (runnerId: string, hubSessionId: string) =>
      countPendingInterventionsForSession(allPendingApprovals, allPendingQuestions, runnerId, hubSessionId),
    [allPendingApprovals, allPendingQuestions],
  );
  const gatewayPhase = useMemo(
    () => deriveGatewayPhase({
      configured, browserOnline: network.online, loading, error, streamState,
      hasCachedData: runners.length > 0 || sessions.length > 0 || fromCache,
    }),
    [configured, error, fromCache, loading, network.online, runners.length, sessions.length, streamState],
  );
  const hasPendingOptimisticPrompt = useMemo(
    () => activeItems.some((it) => it.optimisticStatus === 'sending' || it.optimisticStatus === 'sent'),
    [activeItems],
  );

  const activePendingApprovals = useMemo(
    () => allPendingApprovals.filter(app => app.runnerId === activeTarget?.runnerId && app.hubSessionId === activeTarget.hubSessionId),
    [activeTarget, allPendingApprovals],
  );
  const queue = useRemotePromptQueue(endpointKey, configured && !fromCache && !error && network.online,
    activeSession, optimisticPrompts, pushToast);
  return useMemo<AgentHubGlobalStore>(() => ({
    queue,
    configured, loading, error, streamState, browserOnline: network.online, gatewayPhase, controlPhase,
    lastSyncedAt, fromCache, runners: titledRunners, onlineRunners, sessions: hydratedSessions, activeTarget, activeSession, activeRunner,
    activeItems, activeContext, activePlanSteps: activeFolded.planSteps, activeRetry: activeFolded.retry,
    activePendingApprovals,
    activeNativeCommands: activeFolded.nativeCommands,
    activePendingQuestions: activeFolded.pendingQuestions, loadingHistory, historyFailed: !switching && historyState === 'failed', hasPendingOptimisticPrompt,
    launchingKey: actions.launchingKey, cmdBusy: actions.cmdBusy, resolvingIds: actions.resolvingIds,
    allPendingApprovals, allPendingQuestions, pendingCountForSession, refreshSnapshot, refreshActiveHistory,
    selectRemoteSession, warmRemoteSession, clearRemoteTarget, launchWorkspaceSession: actions.launchWorkspaceSession,
    changeSessionControl: actions.changeSessionControl,
    resumeCandidate: actions.resumeCandidate, sendSessionCommand: actions.sendSessionCommand,
    sendOptimisticPrompt: actions.sendOptimisticPrompt, retryOptimisticPrompt: actions.retryOptimisticPrompt,
    dismissOptimisticPrompt: actions.dismissOptimisticPrompt, resolveApproval: actions.resolveApproval,
    answerQuestion: actions.answerQuestion, delegateOsmatToRunner: actions.delegateOsmatToRunner, pushToast,
  }), [
    queue, actions, activeContext, activeFolded, activeItems, activePendingApprovals, activeRunner, activeSession, activeTarget,
    allPendingApprovals, titledRunners, allPendingQuestions, clearRemoteTarget, configured, controlPhase, error, fromCache, gatewayPhase,
    hasPendingOptimisticPrompt, hydratedSessions, lastSyncedAt, loading, loadingHistory, historyState, network.online, onlineRunners, switching,
    pendingCountForSession, pushToast, refreshActiveHistory, refreshSnapshot, selectRemoteSession, warmRemoteSession, streamState,
  ]);
}
