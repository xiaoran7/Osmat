/**
 * Per-runner `/hello` hydration orchestration and eligibility helper (`agentHubRunnerHello.ts`).
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import {
  fetchRemoteRunnerHello,
  type RemoteRunnerInfo,
  type RemoteSessionInfo,
} from '../lib/agenthubRemoteClient';
import { applyRemoteReadGuard } from '../lib/remoteReadGuard';
import {
  isStaleHelloResponse,
  mergeHelloRunners,
  reconcileRunnerInterventions,
} from './agentHubDiff';
import {
  interventionKey,
  questionKey,
  type CachedAgentHubSnapshot,
  type GlobalRemoteApproval,
  type GlobalRemoteQuestion,
} from './agentHubFsm';
import type { RunnerHelloTracker } from './agentHubHelloTracker';
import { pruneQuestionDraftsForRunners } from './questionDraftStore';

export interface RunnerHelloHydrationDeps {
  helloEpochRef: MutableRefObject<number>;
  helloTrackerRef: MutableRefObject<RunnerHelloTracker>;
  timersRef: MutableRefObject<{ schedule(key: string, fn: () => void, delayMs: number): void; cancel?(key: string): void }>;
  runnersRef: MutableRefObject<RemoteRunnerInfo[]>;
  sessionsRef: MutableRefObject<RemoteSessionInfo[]>;
  globalCursorRef: MutableRefObject<number>;
  authoritativeCursorsRef?: MutableRefObject<Map<string, number>>;
  fromCacheRef: MutableRefObject<boolean>;
  shouldSkipRemote: () => boolean;
  onAuthError?: (status: 401 | 403) => void;
  onRateLimited?: (retryAfterMs: number) => void;
  onHeaderlessRateLimited?: () => void;
  setRunners: Dispatch<SetStateAction<RemoteRunnerInfo[]>>;
  setGlobalApprovals: Dispatch<SetStateAction<Record<string, GlobalRemoteApproval>>>;
  setGlobalQuestions: Dispatch<SetStateAction<Record<string, GlobalRemoteQuestion>>>;
  writeCache: (snapshot: CachedAgentHubSnapshot) => void;
}

export function selectRunnersNeedingHello(
  runners: readonly RemoteRunnerInfo[],
  tracker: Pick<RunnerHelloTracker, 'isStale'>,
  now: number,
  forceHello: boolean,
  pending: boolean,
): string[] {
  return runners
    .filter((r) => {
      if (!r.online || (pending && !r.localDirect)) return false;
      if (forceHello || !r.hasFullDiscovery || !r.models) return true;
      return tracker.isStale(r.id, now);
    })
    .map((r) => r.id);
}

export function hydrateRunnersHello(
  runnerIds: readonly string[],
  force: boolean,
  localOnly: boolean,
  deps: RunnerHelloHydrationDeps,
): void {
  const {
    helloEpochRef, helloTrackerRef, timersRef, runnersRef, sessionsRef,
    globalCursorRef, authoritativeCursorsRef, fromCacheRef, shouldSkipRemote, onAuthError, onRateLimited, onHeaderlessRateLimited,
    setRunners, setGlobalApprovals, setGlobalQuestions, writeCache,
  } = deps;
  if (!localOnly && shouldSkipRemote()) return;
  const epoch = helloEpochRef.current;
  const now = Date.now();
  for (const id of runnerIds) {
    if (!id) continue;
    const attempt = helloTrackerRef.current.beginAttempt(id, now, force);
    if (!attempt.allowed) {
      timersRef.current.schedule(`hello-trailing:${id}`, () => {
        if (epoch !== helloEpochRef.current || (!localOnly && shouldSkipRemote())) return;
        hydrateRunnersHello([id], true, localOnly, deps);
      }, attempt.retryAfterMs);
      continue;
    }
    const expectedGen = runnersRef.current.find(runner => runner.id === id)?.hostGeneration ?? '';
    const helloStartCursor = globalCursorRef.current;
    void fetchRemoteRunnerHello(id, AbortSignal.timeout(15_000), localOnly).catch(() => null).then(res => {
      if (epoch !== helloEpochRef.current) return;
      if (!localOnly && applyRemoteReadGuard(res, { onAuthError, onRateLimited, onHeaderlessRateLimited })) {
        helloTrackerRef.current.finishAttempt(id, attempt.token, false, Date.now());
        timersRef.current.cancel?.(`hello-trailing:${id}`);
        for (const r of runnersRef.current) timersRef.current.cancel?.(`hello-trailing:${r.id}`);
        return;
      }
      const current = runnersRef.current.find(runner => runner.id === id);
      const rawRunner = current?.online && res?.ok && res.runner.id === id ? res.runner : null;
      const staleGen = Boolean(rawRunner && current && isStaleHelloResponse(current, rawRunner, expectedGen));
      const runner = staleGen ? null : rawRunner;
      const isLatest = helloTrackerRef.current.finishAttempt(id, attempt.token, Boolean(runner), Date.now());
      if (!current?.online || staleGen) return;
      if (!isLatest && !(runner && localOnly && current.discoveryPending)) return;
      if (!runner && !current.discoveryPending) return;
      const updatedById = new Map([[id, runner ?? current]]);
      const nextRunners = mergeHelloRunners(runnersRef.current, updatedById, new Map([[id, expectedGen]]));
      if (nextRunners !== runnersRef.current) {
        runnersRef.current = nextRunners;
        setRunners(nextRunners);
        pruneQuestionDraftsForRunners(nextRunners);
        if (!localOnly && !fromCacheRef.current) writeCache({
          cachedAt: Date.now(),
          configured: true,
          cursor: globalCursorRef.current,
          runners: nextRunners,
          sessions: sessionsRef.current,
        });
      }
      if (runner) {
        const prevGen = current.hostGeneration ?? expectedGen;
        const helloOpts = {
          stale: helloStartCursor < globalCursorRef.current,
          helloStartCursor,
          prevGenById: new Map([[id, prevGen]]),
        };
        const genChanged = Boolean(prevGen && runner.hostGeneration && prevGen !== runner.hostGeneration);
        if (genChanged) {
          authoritativeCursorsRef?.current.delete(id);
        } else if (
          authoritativeCursorsRef &&
          !helloOpts.stale &&
          Number.isFinite(helloStartCursor) &&
          helloStartCursor > 0 &&
          runner.hasFullDiscovery !== false
        ) {
          const prevCursor = authoritativeCursorsRef.current.get(id) ?? 0;
          authoritativeCursorsRef.current.set(id, Math.max(prevCursor, helloStartCursor));
        }
        setGlobalApprovals((prev) => reconcileRunnerInterventions(prev, updatedById, (fresh) =>
          (fresh.pendingApprovals ?? []).map((app) => [interventionKey(fresh.id, app.hubSessionId, app.approvalId), { ...app, runnerId: fresh.id }]), helloOpts));
        setGlobalQuestions((prev) => reconcileRunnerInterventions(prev, updatedById, (fresh) =>
          (fresh.pendingQuestions ?? []).map((q) => [questionKey(fresh.id, q), { ...q, runnerId: fresh.id }]), helloOpts));
      }
    });
  }
}
