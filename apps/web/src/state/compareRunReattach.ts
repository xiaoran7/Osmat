/**
 * Osmat — Compare-Group Reattachment & Replay Hydration (`compareRunReattach.ts`).
 * Restores an in-progress multi-model comparison from server active-run summaries and
 * attaches concurrent per-target `/v1/runs/:runId/events?after=0` replay/live streams.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { ModelDescriptor, PersistentChatSession, RunErrorCode } from '@osmat/protocol';
import type { ActiveCompareRun, CompareTargetLiveState } from '../types/product';
import { fetchProductSession, sortSessionsList } from './productApiClient';
import {
  attachActiveProductRunStream,
  type ActiveRunDescriptor,
  type NormalizedRunStreamEvent,
} from './productSseClient';
import {
  applyCompareBatchedDeltas,
  applyCompareSseEvent,
  createCompareDeltaBatcher,
  recordCompareTargetUsage,
  type CompareSsePayload,
} from './compareRunActions';

export interface ReattachCompareGroupParams {
  sessionId: string;
  baseUrl: string;
  runs: readonly ActiveRunDescriptor[];
  myEpoch: number;
}

export interface ReattachCompareGroupDeps {
  runEpochRef: MutableRefObject<number>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  modelsRef: MutableRefObject<ModelDescriptor[]>;
  fallbackModelId: string;
  compareStreamAbortsRef: MutableRefObject<Set<AbortController>>;
  updateActiveCompareRun: (next: SetStateAction<ActiveCompareRun | null>) => void;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  attachStream?: typeof attachActiveProductRunStream;
  fetchSession?: typeof fetchProductSession;
}

function compareTargetSortOrder(a: ActiveRunDescriptor, b: ActiveRunDescriptor): number {
  const aIdx = typeof a.targetIndex === 'number' && Number.isFinite(a.targetIndex)
    ? a.targetIndex
    : Number.MAX_SAFE_INTEGER;
  const bIdx = typeof b.targetIndex === 'number' && Number.isFinite(b.targetIndex)
    ? b.targetIndex
    : Number.MAX_SAFE_INTEGER;
  if (aIdx !== bIdx) return aIdx - bIdx;
  if (a.startedAt !== b.startedAt) return a.startedAt.localeCompare(b.startedAt);
  return a.runId.localeCompare(b.runId);
}

/**
 * Filter active runs for `sessionId` belonging to a compare group and sort by `targetIndex`.
 * Returns an empty array when the session has no active compare-group runs.
 */
export function selectActiveCompareGroupRuns(
  activeRuns: readonly ActiveRunDescriptor[],
  sessionId: string,
): ActiveRunDescriptor[] {
  const cleanSid = sessionId.trim();
  if (!cleanSid) return [];
  let groupId = '';
  for (const run of activeRuns) {
    if (run.sessionId === cleanSid && !run.finished && run.compareGroupId?.trim()) {
      groupId = run.compareGroupId.trim();
      break;
    }
  }
  if (!groupId) return [];
  return activeRuns
    .filter((run) => run.sessionId === cleanSid && !run.finished && run.compareGroupId?.trim() === groupId)
    .sort(compareTargetSortOrder);
}

/** Build an initial `ActiveCompareRun` snapshot from sorted active compare-group descriptors. */
export function hydrateReattachedCompareRun(params: {
  sessionId: string;
  runs: readonly ActiveRunDescriptor[];
  session?: PersistentChatSession;
  fallbackModelId: string;
  nowMs?: number;
}): ActiveCompareRun | null {
  const { sessionId, runs, session, fallbackModelId } = params;
  const nowMs = params.nowMs ?? Date.now();
  const compareGroupId = runs[0]?.compareGroupId?.trim() || '';
  if (!compareGroupId || runs.length === 0) return null;

  const userEntryId = runs.find((r) => r.userEntryId?.trim())?.userEntryId?.trim() || '';
  const sharedUserEntry = userEntryId
    ? session?.entries.find((e) => e.id === userEntryId)
    : session?.entries.find((e) => e.kind === 'user' && e.compareGroupId === compareGroupId);

  const targets: CompareTargetLiveState[] = runs.map((run, idx) => {
    const parsedStart = Date.parse(run.startedAt);
    return {
      runId: run.runId,
      modelId: run.modelId?.trim() || fallbackModelId,
      targetIndex: typeof run.targetIndex === 'number' && Number.isFinite(run.targetIndex)
        ? Math.floor(run.targetIndex)
        : idx,
      status: 'streaming',
      entryId: null,
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      startedAtMs: Number.isFinite(parsedStart) ? parsedStart : nowMs,
      durationMs: null,
      ttftMs: null,
      usage: null,
    };
  });

  const startedAtMs = targets.reduce((min, t) => Math.min(min, t.startedAtMs), nowMs);
  return {
    compareGroupId,
    sessionId,
    userEntryId: userEntryId || sharedUserEntry?.id || '',
    prompt: sharedUserEntry?.content ?? '',
    ...(sharedUserEntry?.images?.length ? { images: sharedUserEntry.images } : {}),
    startedAtMs,
    targets,
  };
}

/** Map a per-run `/v1/runs/:runId/events` SSE event to the compare reducer payload shape. */
export function mapRunStreamEventToComparePayload(
  ev: NormalizedRunStreamEvent,
  target: { runId: string; sessionId: string; compareGroupId: string; modelId: string; targetIndex: number },
  startedAtMs: number,
  nowMs = Date.now(),
): CompareSsePayload | null {
  const base = {
    runId: target.runId,
    sessionId: target.sessionId,
    compareGroupId: target.compareGroupId,
    modelId: target.modelId,
    targetIndex: target.targetIndex,
  };
  if (ev.type === 'text_delta') return { ...base, type: 'text_delta', delta: ev.delta };
  if (ev.type === 'thinking_delta') return { ...base, type: 'thinking_delta', delta: ev.delta };
  if (ev.type === 'tool_start') {
    return { ...base, type: 'tool_start', toolCallId: ev.toolCallId, toolName: ev.toolName };
  }
  if (ev.type === 'tool_end') {
    return {
      ...base,
      type: 'tool_end',
      toolCallId: ev.toolCallId,
      toolName: ev.toolName,
      status: ev.status,
      outputPreview: ev.outputPreview,
    };
  }
  if (ev.type === 'run_error') {
    return {
      ...base,
      type: 'run_error',
      message: ev.message,
      ...(ev.code ? { code: ev.code as RunErrorCode } : {}),
      ...(ev.aborted ? { aborted: true } : {}),
    };
  }
  if (ev.type === 'run_done') {
    return {
      ...base,
      type: 'compare_target_done',
      resolvedModel: ev.resolvedModel || target.modelId,
      ok: true,
      aborted: false,
      durationMs: Math.max(0, nowMs - startedAtMs),
      usage: ev.usage ?? null,
    };
  }
  return null;
}

/**
 * Hydrate `ActiveCompareRun` for all active targets in a compare group and stream each target's
 * `/v1/runs/:runId/events?after=0` buffer concurrently until every target settles.
 */
export async function reattachCompareGroupRuns(
  params: ReattachCompareGroupParams,
  deps: ReattachCompareGroupDeps,
): Promise<boolean> {
  const { sessionId, baseUrl, runs, myEpoch } = params;
  const {
    runEpochRef,
    deletedSessionIdsRef,
    sessionsRef,
    modelsRef,
    fallbackModelId,
    compareStreamAbortsRef,
    updateActiveCompareRun,
    setSessions,
  } = deps;
  const attachStream = deps.attachStream ?? attachActiveProductRunStream;
  const fetchSession = deps.fetchSession ?? fetchProductSession;

  const curSession = sessionsRef.current.find((s) => s.sessionId === sessionId);
  const initialCompareRun = hydrateReattachedCompareRun({
    sessionId,
    runs,
    session: curSession,
    fallbackModelId: curSession?.modelId || fallbackModelId,
  });
  if (!initialCompareRun) return false;

  updateActiveCompareRun(initialCompareRun);
  const groupAbortCtrl = new AbortController();
  compareStreamAbortsRef.current.add(groupAbortCtrl);

  const deltaBatcher = createCompareDeltaBatcher((batch) => {
    if (runEpochRef.current !== myEpoch || groupAbortCtrl.signal.aborted) return;
    updateActiveCompareRun((prev) => applyCompareBatchedDeltas(prev, batch));
  });
  const onGroupAbort = () => deltaBatcher.cancel();
  groupAbortCtrl.signal.addEventListener('abort', onGroupAbort, { once: true });

  try {
    await Promise.allSettled(
      initialCompareRun.targets.map(async (target) => {
        const eventsUrl = `${baseUrl}/v1/runs/${encodeURIComponent(target.runId)}/events?after=0`;
        await attachStream({
          eventsUrl,
          sessionId,
          modelId: target.modelId,
          signal: groupAbortCtrl.signal,
          onEvent: (ev) => {
            if (runEpochRef.current !== myEpoch || groupAbortCtrl.signal.aborted) return;
            if (ev.type === 'text_delta' && ev.delta) {
              deltaBatcher.enqueueDelta(target.runId, 'text', ev.delta);
              return;
            }
            if (ev.type === 'thinking_delta' && ev.delta) {
              deltaBatcher.enqueueDelta(target.runId, 'thinking', ev.delta);
              return;
            }
            const payload = mapRunStreamEventToComparePayload(
              ev,
              {
                runId: target.runId,
                sessionId,
                compareGroupId: initialCompareRun.compareGroupId,
                modelId: target.modelId,
                targetIndex: target.targetIndex,
              },
              target.startedAtMs,
            );
            if (!payload) return;
            if (payload.type === 'compare_target_done') {
              recordCompareTargetUsage(sessionId, payload, modelsRef.current);
            }
            deltaBatcher.flush();
            updateActiveCompareRun((prev) => applyCompareSseEvent(prev, payload));
          },
        });
      }),
    );
  } finally {
    groupAbortCtrl.signal.removeEventListener('abort', onGroupAbort);
    if (runEpochRef.current !== myEpoch || groupAbortCtrl.signal.aborted) {
      deltaBatcher.cancel();
    } else {
      deltaBatcher.flush();
    }
    compareStreamAbortsRef.current.delete(groupAbortCtrl);
    if (runEpochRef.current === myEpoch) {
      const refreshed = await fetchSession(sessionId).catch(() => null);
      if (runEpochRef.current === myEpoch && refreshed && !deletedSessionIdsRef.current.has(sessionId)) {
        setSessions((prev) => sortSessionsList(
          prev.some((s) => s.sessionId === sessionId)
            ? prev.map((s) => (s.sessionId === sessionId ? refreshed : s))
            : [refreshed, ...prev],
        ));
      }
      if (runEpochRef.current === myEpoch && compareStreamAbortsRef.current.size === 0) {
        updateActiveCompareRun((prev) => (prev && prev.sessionId === sessionId ? null : prev));
      }
    }
  }
  return true;
}
