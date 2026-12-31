/**
 * AgentHub SSE stream subscription and foreground wake-resync coordinator (`agentHubStreamSync.ts`).
 * Gates duplicate replayable-reconnect resyncs (`meta?.replayableReconnect === true`) during a short
 * post-wake window while keeping non-replayable resyncs (e.g. `after === 0`, HTTP 400, cursor rollback)
 * unconditional.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import {
  parseDirectSseBatch,
  reviveRemoteStreams,
  subscribeRemoteStream,
  type RemoteEventEnvelope,
  type SnapshotBindingUpdate,
  type StreamChangeMeta,
} from '../lib/agenthubRemoteClient';
import { toCoreRemoteEvent } from '../lib/agenthubRemoteFold';
import { terminalFailure, type FailedRemoteTurn } from '../lib/remoteTurnRetry';
import { bindRateLimitCooldown, type RateLimitCooldownTracker } from '../lib/rateLimitCooldown';
import { clearDirectPromptCmdIdById } from '../lib/remoteInFlightJournal';
import type { AuthPauseGuard } from '../lib/remoteStreamGuard';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import {
  applyGlobalStreamFrameToInterventions,
  applyPromptReceipt,
  isRemoteFrameForSession,
  shouldSkipStaleInterventionFrame,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
  type OptimisticRemotePrompt,
} from './agentHubFsm';
import type { GatewayCursorRegressionState } from './agentHubGatewayFeedback';
import { isAcceptedReceiptForTarget } from './agentHubHistory';
import {
  enqueueTaggedRemoteFrames,
  flushTaggedRemoteFrames,
  remoteTargetCacheKey,
  type createRemotePreloader,
  type TaggedRemoteFrame,
} from './agentHubPreload';
import { createAgentHubWakeController } from './agentHubWake';
import { createRafBatcher, type createTimerBag } from './ephemeralStores';
import { isAppInBackground } from './notificationsBridge';
import type { ActiveRemoteTarget } from './useAgentHubActions';

export const WAKE_RESYNC_GATE_WINDOW_MS = 5_000;
const SETTLED_RECEIPT_STATUSES = new Set(['accepted', 'running', 'succeeded', 'queued', 'rejected', 'failed', 'cancelled', 'canceled']);

export interface AgentHubStreamSyncDeps {
  endpointKey: string;
  activeEndpointKeyRef?: MutableRefObject<string>;
  globalCursorRef: MutableRefObject<number>;
  snapshotCursorRef: MutableRefObject<number>;
  authoritativeInterventionCursorsRef?: MutableRefObject<Map<string, number>>;
  cursorRegressionRef: MutableRefObject<GatewayCursorRegressionState>;
  activeTargetRef: MutableRefObject<ActiveRemoteTarget | null>;
  activeEventsRef: MutableRefObject<RemoteEventEnvelope[]>;
  activeEventsOwnerKeyRef: MutableRefObject<string | null>;
  streamStateRef: MutableRefObject<'connected' | 'disconnected'>;
  backoffAttemptRef: MutableRefObject<number>;
  authGuardRef: MutableRefObject<AuthPauseGuard>;
  rateLimitRef: MutableRefObject<RateLimitCooldownTracker>;
  timersRef: MutableRefObject<ReturnType<typeof createTimerBag>>;
  preloader: ReturnType<typeof createRemotePreloader>;
  applyBindings: (updates: SnapshotBindingUpdate[], observedAtMs?: number) => void;
  onTurnFailed?: (failure: FailedRemoteTurn) => void;
  commitActiveEvents: (events: RemoteEventEnvelope[], ownerKey: string | null) => void;
  hydrateRunnerHello: (runnerIds: readonly string[], force?: boolean, localOnly?: boolean) => void;
  refreshSnapshot: (opts?: { silent?: boolean; forceHello?: boolean }) => Promise<void>;
  refreshActiveHistory: (
    forceFull?: boolean,
    opts?: { background?: boolean; preferLocal?: boolean; reconcileGap?: boolean },
  ) => Promise<void>;
  setStreamState: Dispatch<SetStateAction<'connected' | 'disconnected'>>;
  setOptimisticPrompts: Dispatch<SetStateAction<OptimisticRemotePrompt[]>>;
  setGlobalApprovals: Dispatch<SetStateAction<Record<string, GlobalRemoteApproval>>>;
  setGlobalQuestions: Dispatch<SetStateAction<Record<string, GlobalRemoteQuestion>>>;
  now?: () => number;
}

export function startAgentHubStreamSync(deps: AgentHubStreamSyncDeps): () => void {
  const {
    endpointKey,
    activeEndpointKeyRef,
    globalCursorRef,
    snapshotCursorRef,
    authoritativeInterventionCursorsRef,
    cursorRegressionRef,
    activeTargetRef,
    activeEventsRef,
    activeEventsOwnerKeyRef,
    streamStateRef,
    backoffAttemptRef,
    authGuardRef,
    rateLimitRef,
    timersRef,
    preloader,
    applyBindings,
    commitActiveEvents,
    hydrateRunnerHello,
    refreshSnapshot,
    refreshActiveHistory,
    setStreamState,
    setOptimisticPrompts,
    setGlobalApprovals,
    setGlobalQuestions,
  } = deps;
  const now = deps.now ?? Date.now;
  let disposed = false;
  let unsubStream: (() => void) | null = null;
  let wakeResyncWindowUntilMs = 0;
  const cooldownTimerKey = `sse-cooldown:${endpointKey}`;
  const ownedTimerKeys = new Set<string>();
  const scheduleOwnedTimer = (key: string, fn: () => void, delayMs: number) => {
    if (disposed) return;
    ownedTimerKeys.add(key);
    timersRef.current.schedule(key, () => {
      ownedTimerKeys.delete(key);
      if (disposed) return;
      fn();
    }, delayMs);
  };

  const setDisconnected = () => {
    streamStateRef.current = 'disconnected';
    setStreamState((prev) => (prev === 'disconnected' ? prev : 'disconnected'));
  };

  const frameBatcher = createRafBatcher<TaggedRemoteFrame>((batch) => {
    if (disposed || batch.length === 0) return;
    const target = activeTargetRef.current;
    const next = flushTaggedRemoteFrames(
      batch,
      target,
      activeEventsRef.current,
      globalCursorRef.current,
      activeEventsOwnerKeyRef.current,
    );
    if (next) commitActiveEvents(next, remoteTargetCacheKey(target));
  });

  const isInactive = () =>
    disposed || Boolean(activeEndpointKeyRef && activeEndpointKeyRef.current !== endpointKey);

  const ensureStreamStarted = () => {
    if (isInactive() || unsubStream !== null) return;
    if (authGuardRef.current.isPaused()) {
      setDisconnected();
      return;
    }
    const remainingMs = rateLimitRef.current.getRemainingMs(endpointKey, now());
    if (remainingMs > 0) {
      setDisconnected();
      scheduleOwnedTimer(cooldownTimerKey, () => {
        if (!isInactive()) ensureStreamStarted();
      }, remainingMs);
      return;
    }
    ownedTimerKeys.delete(cooldownTimerKey);
    timersRef.current.cancel(cooldownTimerKey);
    unsubStream = subscribeRemoteStream(
      globalCursorRef.current,
      (frame) => {
        if (disposed) return;
        if (frame.cursor > globalCursorRef.current) globalCursorRef.current = frame.cursor;
        const receipt = frame.payload.receipt ? toCoreRemoteEvent(frame).payload.receipt : undefined;
        if (receipt) {
          const receiptStatus = receipt.status?.trim().toLowerCase();
          if (receipt.client_cmd_id && receiptStatus && SETTLED_RECEIPT_STATUSES.has(receiptStatus)) {
            clearDirectPromptCmdIdById(frame.runner_id, receipt.client_cmd_id);
          }
          setOptimisticPrompts((prev) => applyPromptReceipt(prev, frame.runner_id, receipt));
        }
        if (
          !authoritativeInterventionCursorsRef ||
          !shouldSkipStaleInterventionFrame(frame, authoritativeInterventionCursorsRef.current)
        ) {
          applyGlobalStreamFrameToInterventions(
            frame,
            setGlobalApprovals,
            setGlobalQuestions,
            () => triggerTactileFeedback('warning'),
          );
        }
        if (frame.cursor > 0 && frame.cursor <= snapshotCursorRef.current) return;
        const failure = terminalFailure(frame);
        if (failure) deps.onTurnFailed?.(failure);
        if (receipt?.result?.binding) {
          applyBindings(
            [{ runnerId: frame.runner_id, binding: receipt.result.binding, cursor: frame.cursor > 0 ? frame.cursor : undefined }],
            now(),
          );
        }
        if (receipt && isAcceptedReceiptForTarget(activeTargetRef.current, frame.runner_id, receipt)) {
          void refreshActiveHistory(false, { background: true });
        }
      },
      (nextState) => {
        if (disposed) return;
        streamStateRef.current = nextState;
        setStreamState((prev) => (prev === nextState ? prev : nextState));
        if (nextState === 'connected') {
          backoffAttemptRef.current = 0;
        }
      },
      (meta?: StreamChangeMeta) => {
        if (disposed || authGuardRef.current.isPaused() || rateLimitRef.current.isCoolingDown(endpointKey, now())) return;
        if (now() <= wakeResyncWindowUntilMs && meta?.replayableReconnect === true) {
          return;
        }
        cursorRegressionRef.current.armed = true;
        preloader.resync();
        void refreshSnapshot({ silent: true, forceHello: true });
        if (activeTargetRef.current) {
          void refreshActiveHistory(false, { background: true, reconcileGap: true });
        }
      },
      (bindingUpdates) => {
        if (disposed) return;
        applyBindings(bindingUpdates, now());
        const affectedRunners = Array.from(new Set(bindingUpdates.map((u) => u.runnerId).filter(Boolean)));
        if (affectedRunners.length > 0) {
          scheduleOwnedTimer(
            `hello-bind:${affectedRunners.join(',')}`,
            () => { void hydrateRunnerHello(affectedRunners, false); },
            1_200,
          );
        }
      },
      (readyRunnerIds) => {
        if (disposed) return;
        scheduleOwnedTimer(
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
        enqueueTaggedRemoteFrames(batch.events, curTarget, frameBatcher.push);
        if (batch.events.some((event) => event.payload.event?.kind === 'turn/completed' && isRemoteFrameForSession(event, curTarget))) {
          frameBatcher.flush();
          if (disposed || activeTargetRef.current !== curTarget) return;
          void refreshActiveHistory(false, { background: true, preferLocal: true, reconcileGap: batch.needsDetailReconcile });
        } else if (batch.needsDetailReconcile) {
          scheduleOwnedTimer(
            `reconcile:${curTarget.runnerId}::${curTarget.hubSessionId}`,
            () => {
              if (activeTargetRef.current === curTarget) {
                void refreshActiveHistory(false, { background: true, reconcileGap: true });
              }
            },
            120,
          );
        }
      },
      () => snapshotCursorRef.current,
      (paused) => {
        if (!isInactive()) authGuardRef.current.setPaused(paused);
      },
      (retryAfterMs) => {
        if (!isInactive()) bindRateLimitCooldown(rateLimitRef.current, endpointKey).onRateLimited(retryAfterMs);
      },
      () => authGuardRef.current.isPaused(),
      () => rateLimitRef.current.getRemainingMs(endpointKey, now()),
    );
  };

  const unsubAuth = authGuardRef.current.subscribe(() => {
    if (!isInactive() && !authGuardRef.current.isPaused()) ensureStreamStarted();
  });
  ensureStreamStarted();

  const detachWake = createAgentHubWakeController({
    isHidden: isAppInBackground,
    now,
    onWake: ({ staleThresholdMs }) => {
      if (isInactive() || authGuardRef.current.isPaused() || rateLimitRef.current.isCoolingDown(endpointKey, now())) return;
      ensureStreamStarted();
      wakeResyncWindowUntilMs = now() + WAKE_RESYNC_GATE_WINDOW_MS;
      backoffAttemptRef.current = 0;
      reviveRemoteStreams(staleThresholdMs);
      cursorRegressionRef.current.armed = true;
      preloader.resync();
      void refreshSnapshot({ silent: true, forceHello: true });
      if (activeTargetRef.current) {
        void refreshActiveHistory(false, { background: true, reconcileGap: true });
      }
    },
  }).attach();

  return () => {
    disposed = true;
    for (const key of ownedTimerKeys) timersRef.current.cancel(key);
    ownedTimerKeys.clear();
    unsubAuth();
    frameBatcher.cancel();
    detachWake();
    unsubStream?.();
    unsubStream = null;
  };
}
