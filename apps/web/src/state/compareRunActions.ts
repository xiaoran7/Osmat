/**
 * Osmat — In-Session Parallel Model Comparison State & Multiplexed SSE Client (`compareRunActions.ts`).
 * Manages 2–4 model target selection, `POST /v1/runs/compare` multiplexed SSE streaming,
 * independent per-card abort/retry, and top-level stop-all without mutating session default model.
 * Author: Tanner
 */
import { useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { expandSlashCommandPrompt } from '@osmat/harness/slash-commands';
import type {
  ExecutionPlane,
  HarnessMode,
  ModelDescriptor,
  ModelGenerationParams,
  ModelStrengthProfile,
  PermissionPolicy,
  PersistentChatSession,
  RunErrorCode,
  WireImageAttachment,
  WireTokenUsage,
} from '@osmat/protocol';
import { firstPromptTitle } from '../lib/codexTranscript';
import { formatQuotedPrompt, shouldClearSubmittedDraft } from '../lib/composerSubmitPreflight';
import { resolveModelPriceFromCatalog } from '../lib/usageCost';
import type {
  ActiveCompareRun,
  ActiveStreamingRun,
  CompareTargetLiveState,
  ComposerImageAttachment,
  ConnectionRuntimeMode,
  MainPageId,
  ProductEffortLevel,
  QuotedSnippet,
  RetryCompareTargetParams,
  SendComparePromptOptions,
} from '../types/product';
import { getComposerText, recordSessionRunUsage, setComposerTextValue } from './ephemeralStores';
import {
  createProductSession,
  fetchProductJson,
  fetchProductSession,
  getActiveConnectionInfo,
  resolveHubApiUrl,
  sortSessionsList,
} from './productApiClient';
import { resolveAttachmentScopeKey } from './productSessionTree';
import { abortActiveProductRun, withAndroidLoopbackAuth } from './productSseClient';
import { normalizeSseChunk, parseSseBlock } from './productSseFraming';
import { reattachCompareGroupRuns, type ReattachCompareGroupParams } from './compareRunReattach';

export interface CompareRunActionsDeps {
  connectionMode: ConnectionRuntimeMode;
  models: ModelDescriptor[];
  selectedWorkspacePath: string;
  selectedAgentId: string;
  selectedAssistantId?: string;
  assistantPersonas?: ReadonlyArray<import('@osmat/protocol').AssistantPersona>;
  strengthProfile: ModelStrengthProfile;
  selectedModelId: string;
  harnessMode: HarnessMode;
  permissionPolicy?: PermissionPolicy | null;
  executionPlane: ExecutionPlane;
  effortLevel: ProductEffortLevel;
  generationParams?: ModelGenerationParams;
  setDraftGenerationParams?: Dispatch<SetStateAction<ModelGenerationParams | undefined>>;
  quotesByScopeRef: MutableRefObject<Record<string, QuotedSnippet[]>>;
  imagesByScopeRef: MutableRefObject<Record<string, ComposerImageAttachment[]>>;
  clearQuotes: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  clearImageAttachments: (scopeSessionId?: string, onlyIds?: ReadonlyArray<string>) => void;
  setActivePageState: Dispatch<SetStateAction<MainPageId>>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  setActiveSessionId: (id: string) => void;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
  activeSessionIdRef: MutableRefObject<string>;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  activeCompareRunRef?: MutableRefObject<ActiveCompareRun | null>;
  startingRunRef: MutableRefObject<boolean>;
  runEpochRef: MutableRefObject<number>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  commandsRef?: MutableRefObject<ReadonlyArray<{ id: string; body: string }>>;
}

export interface CompareSsePayload {
  type?: string;
  sessionId?: string;
  compareGroupId?: string;
  userEntryId?: string;
  runId?: string;
  modelId?: string;
  resolvedModel?: string;
  targetIndex?: number;
  targets?: Array<{ runId: string; modelId: string; targetIndex: number }>;
  delta?: string;
  toolCallId?: string;
  toolName?: string;
  status?: 'running' | 'completed' | 'failed' | 'blocked';
  outputPreview?: string;
  message?: string;
  code?: RunErrorCode;
  aborted?: boolean;
  ok?: boolean;
  entryId?: string | null;
  errorCode?: RunErrorCode;
  errorMessage?: string;
  durationMs?: number | null;
  ttftMs?: number | null;
  usage?: WireTokenUsage | null;
}

function updateTarget(
  run: ActiveCompareRun | null,
  runId: string,
  updater: (t: CompareTargetLiveState) => CompareTargetLiveState,
): ActiveCompareRun | null {
  if (!run) return run;
  let changed = false;
  const targets = run.targets.map((t) => {
    if (t.runId !== runId) return t;
    changed = true;
    return updater(t);
  });
  return changed ? { ...run, targets } : run;
}

export function recordCompareTargetUsage(
  sessionId: string,
  ev: Pick<CompareSsePayload, 'type' | 'sessionId' | 'modelId' | 'resolvedModel' | 'usage' | 'ok'>,
  models: ReadonlyArray<ModelDescriptor>,
): boolean {
  if (ev.type !== 'compare_target_done' || (!ev.usage && !ev.ok)) return false;
  const targetSessionId = (ev.sessionId || sessionId).trim();
  if (!targetSessionId) return false;
  const price =
    resolveModelPriceFromCatalog(models, ev.resolvedModel) ??
    resolveModelPriceFromCatalog(models, ev.modelId);
  recordSessionRunUsage(targetSessionId, {
    turnsExecuted: 1,
    usage: ev.usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reported: false },
    ...(price ? { price } : {}),
  });
  return true;
}

export function applyCompareSseEvent(
  prev: ActiveCompareRun | null,
  ev: CompareSsePayload,
  nowMs = Date.now(),
): ActiveCompareRun | null {
  if (!ev || typeof ev.type !== 'string') return prev;

  if (ev.type === 'compare_start' && ev.compareGroupId && ev.sessionId && Array.isArray(ev.targets)) {
    const incomingTargets: CompareTargetLiveState[] = ev.targets.map((t) => ({
      runId: t.runId,
      modelId: t.modelId,
      targetIndex: t.targetIndex,
      status: 'streaming',
      entryId: null,
      thinkingText: '',
      assistantText: '',
      activeTools: [],
      startedAtMs: nowMs,
      durationMs: null,
      ttftMs: null,
      usage: null,
    }));
    // If retrying a single card into an existing live compare group, merge/replace that model slot.
    if (prev && prev.compareGroupId === ev.compareGroupId && prev.sessionId === ev.sessionId && incomingTargets.length === 1) {
      const retryTarget = incomingTargets[0]!;
      const existingIdx = prev.targets.findIndex((t) => t.modelId === retryTarget.modelId);
      const nextTargets = existingIdx >= 0
        ? prev.targets.map((t, idx) => (idx === existingIdx ? { ...retryTarget, targetIndex: idx } : t))
        : [...prev.targets, { ...retryTarget, targetIndex: prev.targets.length }];
      return {
        ...prev,
        userEntryId: ev.userEntryId || prev.userEntryId,
        targets: nextTargets,
      };
    }
    return {
      compareGroupId: ev.compareGroupId,
      sessionId: ev.sessionId,
      userEntryId: ev.userEntryId || '',
      prompt: prev?.prompt ?? '',
      images: prev?.images,
      startedAtMs: nowMs,
      targets: incomingTargets,
    };
  }

  const runId = ev.runId;
  if (!runId) return prev;

  if (ev.type === 'thinking_delta' && typeof ev.delta === 'string') {
    return updateTarget(prev, runId, (t) => ({
      ...t,
      thinkingText: t.thinkingText + ev.delta,
    }));
  }

  if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
    return updateTarget(prev, runId, (t) => ({
      ...t,
      assistantText: t.assistantText + ev.delta,
    }));
  }

  if (ev.type === 'tool_start' && ev.toolCallId && ev.toolName) {
    return updateTarget(prev, runId, (t) => ({
      ...t,
      activeTools: [
        ...t.activeTools.filter((tool) => tool.id !== ev.toolCallId),
        { id: ev.toolCallId!, name: ev.toolName!, status: 'running' },
      ],
    }));
  }

  if (ev.type === 'tool_end' && ev.toolCallId) {
    return updateTarget(prev, runId, (t) => ({
      ...t,
      activeTools: t.activeTools.map((tool) =>
        tool.id === ev.toolCallId
          ? { ...tool, status: ev.status ?? 'completed', summary: ev.outputPreview }
          : tool,
      ),
    }));
  }

  if (ev.type === 'run_error') {
    return updateTarget(prev, runId, (t) => ({
      ...t,
      status: ev.aborted ? 'aborted' : 'failed',
      errorMessage: ev.message || t.errorMessage,
      errorCode: ev.code ?? t.errorCode,
      durationMs: t.durationMs ?? (nowMs - t.startedAtMs),
    }));
  }

  if (ev.type === 'compare_target_done') {
    return updateTarget(prev, runId, (t) => ({
      ...t,
      resolvedModel: ev.resolvedModel || t.resolvedModel,
      entryId: ev.entryId ?? t.entryId,
      status: ev.aborted ? 'aborted' : ev.ok ? 'completed' : 'failed',
      errorCode: ev.errorCode ?? t.errorCode,
      errorMessage: ev.errorMessage ?? t.errorMessage,
      durationMs: typeof ev.durationMs === 'number' ? ev.durationMs : (nowMs - t.startedAtMs),
      ttftMs: typeof ev.ttftMs === 'number' ? ev.ttftMs : null,
      usage: ev.usage ?? null,
    }));
  }

  return prev;
}

export function pruneCompareModelIds(
  selectedIds: string[],
  models: ReadonlyArray<Pick<ModelDescriptor, 'id'>>,
): string[] {
  if (models.length === 0 || selectedIds.length === 0) return selectedIds;
  const validIds = new Set(models.map((m) => m.id));
  const next = selectedIds.filter((id) => validIds.has(id.trim()));
  return next.length === selectedIds.length ? selectedIds : next;
}

export interface ComparePendingDelta {
  text: string;
  thinking: string;
}

export function applyCompareBatchedDeltas(
  prev: ActiveCompareRun | null,
  batch: ReadonlyMap<string, ComparePendingDelta>,
): ActiveCompareRun | null {
  if (!prev || batch.size === 0) return prev;
  let changed = false;
  const targets = prev.targets.map((t) => {
    const delta = batch.get(t.runId);
    if (!delta || (!delta.text && !delta.thinking)) return t;
    changed = true;
    return {
      ...t,
      ...(delta.text ? { assistantText: t.assistantText + delta.text } : {}),
      ...(delta.thinking ? { thinkingText: t.thinkingText + delta.thinking } : {}),
    };
  });
  return changed ? { ...prev, targets } : prev;
}

export interface CompareDeltaBatcherOptions {
  scheduleFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
}

export function createCompareDeltaBatcher(
  onFlush: (batch: ReadonlyMap<string, ComparePendingDelta>) => void,
  options?: CompareDeltaBatcherOptions,
) {
  const pending = new Map<string, ComparePendingDelta>();
  let rafId: number | null = null;
  const schedule = options?.scheduleFrame
    ?? (typeof globalThis.requestAnimationFrame === 'function'
      ? (cb: () => void) => globalThis.requestAnimationFrame(cb)
      : null);
  const cancelScheduled = options?.cancelFrame
    ?? (typeof globalThis.cancelAnimationFrame === 'function'
      ? (id: number) => globalThis.cancelAnimationFrame(id)
      : null);

  const flush = () => {
    if (rafId !== null) {
      cancelScheduled?.(rafId);
      rafId = null;
    }
    if (pending.size === 0) return;
    const snapshot = new Map(pending);
    pending.clear();
    onFlush(snapshot);
  };

  return {
    enqueueDelta(runId: string, kind: 'text' | 'thinking', delta: string) {
      if (!runId || !delta) return;
      const existing = pending.get(runId);
      if (existing) {
        if (kind === 'text') existing.text += delta;
        else existing.thinking += delta;
      } else {
        pending.set(runId, kind === 'text' ? { text: delta, thinking: '' } : { text: '', thinking: delta });
      }
      if (!schedule) {
        flush();
        return;
      }
      if (rafId !== null) return;
      rafId = schedule(() => {
        rafId = null;
        flush();
      });
    },
    flush,
    cancel() {
      if (rafId !== null) {
        cancelScheduled?.(rafId);
        rafId = null;
      }
      pending.clear();
    },
  };
}

export function useCompareRunActions(deps: CompareRunActionsDeps) {
  const {
    connectionMode,
    models,
    selectedWorkspacePath,
    selectedAgentId,
    strengthProfile,
    selectedModelId,
    harnessMode,
    permissionPolicy,
    executionPlane,
    effortLevel,
    generationParams,
    setDraftGenerationParams,
    quotesByScopeRef,
    imagesByScopeRef,
    clearQuotes,
    clearImageAttachments,
    setActivePageState,
    setSessions,
    setActiveSessionId,
    pushToast,
    activeSessionIdRef,
    sessionsRef,
    streamingRunRef,
    startingRunRef,
    runEpochRef,
    deletedSessionIdsRef,
    commandsRef,
    selectedAssistantId,
    assistantPersonas,
  } = deps;

  const [compareModelIds, setCompareModelIdsState] = useState<string[]>([]);
  const activeCompareModelIds = pruneCompareModelIds(compareModelIds, models);
  const reconcileCompareModels = useCallback((catalog: ReadonlyArray<Pick<ModelDescriptor, 'id'>>) => {
    setCompareModelIdsState((prev) => pruneCompareModelIds(prev, catalog));
  }, []);
  const [activeCompareRun, setActiveCompareRun] = useState<ActiveCompareRun | null>(null);
  const fallbackCompareRunRef = useRef<ActiveCompareRun | null>(null);
  const activeCompareRunRef = deps.activeCompareRunRef ?? fallbackCompareRunRef;
  activeCompareRunRef.current = activeCompareRun;
  const modelsRef = useRef<ModelDescriptor[]>(models);
  modelsRef.current = models;
  const compareStreamAbortsRef = useRef<Set<AbortController>>(new Set());
  const startingCompareCtrlRef = useRef<AbortController | null>(null);

  const updateActiveCompareRun = useCallback((next: SetStateAction<ActiveCompareRun | null>) => {
    const resolved = typeof next === 'function' ? next(activeCompareRunRef.current) : next;
    activeCompareRunRef.current = resolved;
    setActiveCompareRun(resolved);
  }, [activeCompareRunRef]);

  const resetCompareRun = useCallback(() => {
    for (const ctrl of compareStreamAbortsRef.current) {
      ctrl.abort();
    }
    compareStreamAbortsRef.current.clear();
    if (startingCompareCtrlRef.current) {
      startingCompareCtrlRef.current = null;
      startingRunRef.current = false;
    }
    updateActiveCompareRun(null);
    setCompareModelIdsState([]);
  }, [startingRunRef, updateActiveCompareRun]);

  const setCompareModelIds = useCallback((next: string[]) => {
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const id of next) {
      const clean = id.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      deduped.push(clean);
      if (deduped.length >= 4) break;
    }
    setCompareModelIdsState(deduped);
  }, []);

  const sendComparePrompt = useCallback(async (
    rawModelIds: string[],
    opts?: SendComparePromptOptions,
  ): Promise<boolean> => {
    const modelIds = Array.from(new Set(rawModelIds.map((m) => m.trim()).filter(Boolean))).slice(0, 4);
    const isSingleRetry = Boolean(opts?.sharedUserEntryId);
    if (modelIds.length < (isSingleRetry ? 1 : 2)) {
      pushToast('请至少选择 2 个模型进行并行对比');
      return false;
    }
    if (connectionMode !== 'server-hub' && connectionMode !== 'android-standalone') {
      pushToast('并行模型对比需要连接到 Osmat 本地/服务端运行时');
      return false;
    }
    const initialSid = opts?.targetSessionId ?? activeSessionIdRef.current;
    const activeCompare = activeCompareRunRef.current;
    const isSameActiveCompareGroup = Boolean(
      activeCompare
      && isSingleRetry
      && opts?.compareGroupId
      && activeCompare.sessionId === initialSid
      && activeCompare.compareGroupId === opts.compareGroupId,
    );
    if (streamingRunRef.current || startingRunRef.current || (activeCompare && !isSameActiveCompareGroup)) {
      pushToast('当前会话正在执行中，请等待完成或先停止');
      return false;
    }

    if (initialSid && deletedSessionIdsRef.current.has(initialSid)) return false;

    const attachScope = resolveAttachmentScopeKey(initialSid);
    const scopedQuotes = !opts?.targetSessionId ? (quotesByScopeRef.current[attachScope] ?? []) : [];
    const scopedImages = !opts?.targetSessionId ? (imagesByScopeRef.current[attachScope] ?? []) : [];
    const useImages: WireImageAttachment[] = opts?.images
      ? opts.images
      : scopedImages.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64, name: img.name }));
    const submittedDraft = opts?.overrideText === undefined ? getComposerText() : '';
    const trimmedInput = (opts?.overrideText ?? submittedDraft).trim();
    const rawBody = opts?.alreadyExpanded || isSingleRetry
      ? trimmedInput : expandSlashCommandPrompt(trimmedInput, commandsRef?.current ?? []).text;
    const fullPrompt = formatQuotedPrompt(rawBody, scopedQuotes) || (useImages.length > 0 ? '请分析附带的图片。' : '');
    if (!fullPrompt && !isSingleRetry) return false;

    const autoTitle = firstPromptTitle(rawBody || fullPrompt) || '模型对比';
    const streamAbortCtrl = new AbortController();
    startingCompareCtrlRef.current = streamAbortCtrl;
    startingRunRef.current = true;
    const entryEpoch = runEpochRef.current;
    let sid = initialSid;
    let response: Response;

    try {
      if (!sid) {
        const pickedPersona = selectedAssistantId ? assistantPersonas?.find((p) => p.id === selectedAssistantId) : undefined;
        const created = await createProductSession({
          title: autoTitle,
          workspacePath: selectedWorkspacePath || undefined,
          agentId: selectedAgentId || 'osmat',
          ...(pickedPersona ? { assistantId: pickedPersona.id, assistantInstruction: pickedPersona.systemInstruction } : {}),
          strengthProfile,
          modelId: selectedModelId || modelIds[0],
          effort: effortLevel,
          ...(generationParams ? { generationParams } : {}),
          harnessMode,
          ...(permissionPolicy ? { permissionPolicy } : {}),
          executionPlane,
        });
        if (runEpochRef.current !== entryEpoch) return false;
        if (!created) {
          pushToast('新建对话失败，请检查服务连接');
          return false;
        }
        sid = created.sessionId;
        deletedSessionIdsRef.current.delete(sid);
        setDraftGenerationParams?.(undefined);
        setSessions((prev) => sortSessionsList([created, ...prev.filter((s) => s.sessionId !== sid)]));
        if (activeSessionIdRef.current === initialSid) setActiveSessionId(sid);
      }
      if (deletedSessionIdsRef.current.has(sid)) return false;

      const targetSession = sessionsRef.current.find((s) => s.sessionId === sid);
      const effectiveGenerationParams = targetSession?.generationParams ?? generationParams;
      const url = resolveHubApiUrl('/v1/runs/compare');
      const reqInit = withAndroidLoopbackAuth(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({
          sessionId: sid,
          prompt: fullPrompt,
          ...(useImages.length > 0 ? { images: useImages } : {}),
          modelIds,
          ...(opts?.sharedUserEntryId ? { sharedUserEntryId: opts.sharedUserEntryId } : {}),
          ...(opts?.compareGroupId ? { compareGroupId: opts.compareGroupId } : {}),
          agentId: targetSession?.agentId || selectedAgentId || 'osmat',
          workspacePath: targetSession?.workspacePath || selectedWorkspacePath || undefined,
          strengthProfile: targetSession?.strengthProfile ?? strengthProfile,
          harnessMode: targetSession?.harnessMode ?? harnessMode,
          executionPlane: targetSession?.executionPlane ?? executionPlane,
          effort: effortLevel,
          ...(effectiveGenerationParams ? { generationParams: effectiveGenerationParams } : {}),
        }),
        signal: streamAbortCtrl.signal,
      });

      compareStreamAbortsRef.current.add(streamAbortCtrl);
      response = await fetch(url, reqInit);
      if (runEpochRef.current !== entryEpoch) {
        compareStreamAbortsRef.current.delete(streamAbortCtrl);
        return false;
      }
      if (!response.ok || !response.body) {
        compareStreamAbortsRef.current.delete(streamAbortCtrl);
        let errMsg = `并行对比请求失败 (${response.status})`;
        try {
          const payload = (await response.json()) as { message?: string };
          if (payload?.message) errMsg = payload.message;
        } catch { /* ignore */ }
        if (runEpochRef.current === entryEpoch) pushToast(errMsg);
        return false;
      }

      // Server accepted the compare request: NOW clear draft, attachments, and trigger haptics!
      if (opts?.overrideText === undefined && shouldClearSubmittedDraft(getComposerText(), submittedDraft)) {
        setComposerTextValue('');
      }
      if (!opts?.targetSessionId && scopedQuotes.length > 0) clearQuotes(initialSid, scopedQuotes.map((q) => q.id));
      if (!opts?.targetSessionId && scopedImages.length > 0) clearImageAttachments(initialSid, scopedImages.map((i) => i.id));
      opts?.onAccepted?.();
      if (!opts?.targetSessionId && activeSessionIdRef.current === sid) setActivePageState('chat');

      if (!isSingleRetry) {
        updateActiveCompareRun({
          compareGroupId: opts?.compareGroupId || '',
          sessionId: sid,
          userEntryId: opts?.sharedUserEntryId || '',
          prompt: fullPrompt,
          images: useImages.length > 0 ? useImages : undefined,
          startedAtMs: Date.now(),
          targets: modelIds.map((modelId, idx) => ({
            runId: `pending_${idx}`,
            modelId,
            targetIndex: idx,
            status: 'streaming',
            entryId: null,
            thinkingText: '',
            assistantText: '',
            activeTools: [],
            startedAtMs: Date.now(),
            durationMs: null,
            ttftMs: null,
            usage: null,
          })),
        });
      }
    } catch (err) {
      compareStreamAbortsRef.current.delete(streamAbortCtrl);
      if (!streamAbortCtrl.signal.aborted && runEpochRef.current === entryEpoch) {
        pushToast(err instanceof Error && err.message ? err.message : '并行对比启动失败');
      }
      return false;
    } finally {
      if (startingCompareCtrlRef.current === streamAbortCtrl) {
        startingCompareCtrlRef.current = null;
        startingRunRef.current = false;
      }
    }

    // Consume multiplexed SSE stream with per-frame delta batching
    const deltaBatcher = createCompareDeltaBatcher((batch) => {
      if (runEpochRef.current !== entryEpoch || streamAbortCtrl.signal.aborted) return;
      updateActiveCompareRun((prev) => applyCompareBatchedDeltas(prev, batch));
    });
    const onStreamAbort = () => deltaBatcher.cancel();
    streamAbortCtrl.signal.addEventListener('abort', onStreamAbort, { once: true });
    try {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let pendingCr = false;
      while (true) {
        const { value, done } = await reader.read();
        if (done || runEpochRef.current !== entryEpoch) break;
        const norm = normalizeSseChunk(decoder.decode(value, { stream: true }), pendingCr);
        pendingCr = norm.pendingCr;
        buf += norm.text;
        let idx = buf.indexOf('\n\n');
        while (idx !== -1) {
          if (runEpochRef.current !== entryEpoch) break;
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const parsed = parseSseBlock(block);
          if (parsed?.data) {
            try {
              const ev = JSON.parse(parsed.data) as CompareSsePayload;
              if (ev.type === 'text_delta' && ev.runId && typeof ev.delta === 'string') {
                if (runEpochRef.current === entryEpoch) deltaBatcher.enqueueDelta(ev.runId, 'text', ev.delta);
              } else if (ev.type === 'thinking_delta' && ev.runId && typeof ev.delta === 'string') {
                if (runEpochRef.current === entryEpoch) deltaBatcher.enqueueDelta(ev.runId, 'thinking', ev.delta);
              } else if (ev.type === 'compare_done') {
                if (runEpochRef.current !== entryEpoch) break;
                deltaBatcher.flush();
                // Reconcile persisted session entries from server
                const refreshed = await fetchProductSession(sid);
                if (runEpochRef.current !== entryEpoch) break;
                if (refreshed && !deletedSessionIdsRef.current.has(sid)) {
                  setSessions((prev) =>
                    sortSessionsList(prev.map((s) => (s.sessionId === sid ? refreshed : s))),
                  );
                }
              } else if (runEpochRef.current === entryEpoch) {
                if (ev.type === 'compare_target_done') {
                  recordCompareTargetUsage(sid, ev, modelsRef.current);
                }
                deltaBatcher.flush();
                updateActiveCompareRun((prev) => applyCompareSseEvent(prev, ev));
              }
            } catch { /* ignore malformed frame */ }
          }
          idx = buf.indexOf('\n\n');
        }
      }
    } catch {
      // Stream aborted or network ended; reconcile below
    } finally {
      streamAbortCtrl.signal.removeEventListener('abort', onStreamAbort);
      if (runEpochRef.current !== entryEpoch || streamAbortCtrl.signal.aborted) {
        deltaBatcher.cancel();
      } else {
        deltaBatcher.flush();
      }
      compareStreamAbortsRef.current.delete(streamAbortCtrl);
      if (runEpochRef.current === entryEpoch) {
        const refreshed = await fetchProductSession(sid).catch(() => null);
        if (runEpochRef.current === entryEpoch && refreshed && !deletedSessionIdsRef.current.has(sid)) {
          setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sid ? refreshed : s))));
        }
        if (runEpochRef.current === entryEpoch && compareStreamAbortsRef.current.size === 0) {
          updateActiveCompareRun((prev) => (prev && prev.sessionId === sid ? null : prev));
        }
      }
    }
    return true;
  }, [
    activeSessionIdRef,
    clearImageAttachments,
    clearQuotes,
    commandsRef,
    connectionMode,
    deletedSessionIdsRef,
    effortLevel,
    executionPlane,
    generationParams,
    harnessMode,
    permissionPolicy,
    setDraftGenerationParams,
    imagesByScopeRef,
    pushToast,
    quotesByScopeRef,
    runEpochRef,
    selectedAgentId,
    selectedAssistantId,
    assistantPersonas,
    selectedModelId,
    selectedWorkspacePath,
    sessionsRef,
    setActivePageState,
    setActiveSessionId,
    setSessions,
    startingRunRef,
    streamingRunRef,
    strengthProfile,
    updateActiveCompareRun,
  ]);

  const abortCompareTarget = useCallback(async (runId: string) => {
    const cleanId = runId.trim();
    if (!cleanId) return;
    const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
    await abortActiveProductRun(base, connectionMode, cleanId);
    updateActiveCompareRun((prev) =>
      updateTarget(prev, cleanId, (t) =>
        t.status === 'streaming'
          ? { ...t, status: 'aborted', errorMessage: 'Run aborted by user.', durationMs: Date.now() - t.startedAtMs }
          : t,
      ),
    );
  }, [connectionMode, updateActiveCompareRun]);

  const abortCompareGroup = useCallback(async (compareGroupId?: string) => {
    const targetGroupId = (compareGroupId || activeCompareRunRef.current?.compareGroupId || '').trim();
    if (targetGroupId) {
      const url = resolveHubApiUrl(`/v1/runs/compare/${encodeURIComponent(targetGroupId)}/abort`);
      await fetchProductJson(url, { method: 'POST' }, 5_000).catch(() => {});
    }
    for (const ctrl of compareStreamAbortsRef.current) {
      ctrl.abort();
    }
  }, []);

  const reattachCompareGroup = useCallback(
    (params: ReattachCompareGroupParams) => reattachCompareGroupRuns(params, {
      runEpochRef,
      deletedSessionIdsRef,
      sessionsRef,
      modelsRef,
      fallbackModelId: selectedModelId,
      compareStreamAbortsRef,
      updateActiveCompareRun,
      setSessions,
    }),
    [deletedSessionIdsRef, runEpochRef, selectedModelId, sessionsRef, setSessions, updateActiveCompareRun],
  );

  const retryCompareTarget = useCallback(async (params: RetryCompareTargetParams): Promise<boolean> => {
    return sendComparePrompt([params.modelId], {
      overrideText: params.prompt ?? '',
      targetSessionId: params.sessionId,
      sharedUserEntryId: params.userEntryId,
      compareGroupId: params.compareGroupId,
      images: params.images,
    });
  }, [sendComparePrompt]);

  return {
    compareModelIds: activeCompareModelIds,
    setCompareModelIds,
    reconcileCompareModels,
    activeCompareRun,
    activeCompareRunRef,
    reattachCompareGroup,
    sendComparePrompt,
    abortCompareTarget,
    abortCompareGroup,
    retryCompareTarget,
    resetCompareRun,
  };
}
