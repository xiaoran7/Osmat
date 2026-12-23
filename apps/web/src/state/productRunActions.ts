/**
 * Osmat v2.6.8 — Product Run Lifecycle, Multi-Turn Streaming, Detached Re-Attach & Retry/Edit Actions (`productRunActions.ts`).
 * Author: Tanner
 */
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { supportedReasoningEffort } from '@osmat/protocol';
import { firstPromptTitle } from '../lib/codexTranscript';
import type {
  CompiledSystemPrompt, ExecutionPlane, FileCheckpointRecord, HarnessMode, ModelDescriptor,
  ModelStrengthProfile, PermissionPolicy, PersistentChatSession, ProductHostCapabilities,
  ResolvedHarnessMode, SessionTreeEntry, TodoChecklistItem, WireImageAttachment,
} from '@osmat/protocol';
import type {
  ActiveStreamingRun, ComposerImageAttachment, ConnectionRuntimeMode, MainPageId,
  PendingRuntimeApproval, ProductEffortLevel, ProductSettingsState, QueuedFollowUpItem,
  QuotedSnippet,
} from '../types/product';
import { lastUsageBySession, getComposerText, setComposerTextValue, setStreamingDeltaSnapshot } from './ephemeralStores';
import {
  getSessionActiveBranchEntries, mergeSessionEntriesPreservingLive,
  resolveAttachmentScopeKey, settleSessionQueue,
} from './productSessionTree';
import {
  createProductSession, fetchProductSession, getActiveConnectionInfo, persistLocalSessionTurn,
  resolveHubApiUrl, resolveProductApproval, sortSessionsList,
} from './productApiClient';
import {
  abortActiveProductRun, attachActiveProductRunStream, fetchActiveProductRuns,
  steerActiveProductRun, streamProductRun, syncAndroidSessionOverlay, truncateProductSessionEntries,
  type NormalizedRunStreamEvent,
} from './productSseClient';
import { summarizeToolArgs } from './useProductStoreAux';

const mapHarnessToPermissionPolicy = (mode: HarnessMode): PermissionPolicy =>
  mode === 'omo-guarded' ? 'strict' : mode === 'pi-sovereign' ? 'full' : 'auto';

const toResolvedMode = (mode: HarnessMode, profile?: ModelStrengthProfile): ResolvedHarnessMode =>
  mode === 'omo-guarded' || mode === 'omo-dag' || mode === 'pi-sovereign'
    ? mode
    : profile === 'weak-omo' ? 'omo-guarded' : 'pi-sovereign';

function extractLastOutputLine(raw: string): string {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 120);
}

export interface ProductRunActionsDeps {
  connectionMode: ConnectionRuntimeMode;
  settings: ProductSettingsState;
  hostCapabilities: ProductHostCapabilities;
  models: ModelDescriptor[];
  selectedWorkspacePath: string;
  selectedAgentId: string;
  strengthProfile: ModelStrengthProfile;
  selectedModelId: string;
  harnessMode: HarnessMode;
  executionPlane: ExecutionPlane;
  effortLevel: ProductEffortLevel;
  quotesByScopeRef: MutableRefObject<Record<string, QuotedSnippet[]>>;
  imagesByScopeRef: MutableRefObject<Record<string, ComposerImageAttachment[]>>;
  clearQuotes: (scopeSessionId?: string) => void;
  clearImageAttachments: (scopeSessionId?: string) => void;
  pendingApproval: PendingRuntimeApproval | null;
  setPendingApproval: Dispatch<SetStateAction<PendingRuntimeApproval | null>>;
  setActivePageState: Dispatch<SetStateAction<MainPageId>>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  setStreamingRun: Dispatch<SetStateAction<ActiveStreamingRun | null>>;
  setLastRunAborted: Dispatch<SetStateAction<boolean>>;
  setQueuedBySession: Dispatch<SetStateAction<Record<string, QueuedFollowUpItem[]>>>;
  setCheckpoints: Dispatch<SetStateAction<FileCheckpointRecord[]>>;
  setCompiledPrompt: Dispatch<SetStateAction<CompiledSystemPrompt | null>>;
  setActiveSessionId: (id: string) => void;
  enqueuePrompt: (text: string, targetSessionId?: string, images?: WireImageAttachment[]) => void;
  removeQueuedPrompt: (id: string) => void;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
  refreshAgentHub: (force?: boolean) => Promise<void>;
  refreshBootstrap: () => Promise<void>;
  activeSessionIdRef: MutableRefObject<string>;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  queuedBySessionRef: MutableRefObject<Record<string, QueuedFollowUpItem[]>>;
  runAbortRef: MutableRefObject<AbortController | null>;
  manualAbortedRef: MutableRefObject<boolean>;
  startingRunRef: MutableRefObject<boolean>;
  runEpochRef: MutableRefObject<number>;
  activeRunSettledRef: MutableRefObject<Promise<void> | null>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  sendPromptRef: MutableRefObject<
    (overrideText?: string, targetSessionId?: string, opts?: { queuedId?: string; images?: WireImageAttachment[]; truncateBeforeEntryId?: string; branchParentId?: string | null }) => Promise<void>
  >;
}

export function useProductRunActions(deps: ProductRunActionsDeps) {
  const {
    connectionMode, settings, hostCapabilities, models, selectedWorkspacePath, selectedAgentId,
    strengthProfile, selectedModelId, harnessMode, executionPlane, effortLevel,
    quotesByScopeRef, imagesByScopeRef, clearQuotes, clearImageAttachments,
    pendingApproval, setPendingApproval, setActivePageState,
    setSessions, setStreamingRun, setLastRunAborted, setQueuedBySession, setCheckpoints,
    setCompiledPrompt, setActiveSessionId, enqueuePrompt, removeQueuedPrompt, pushToast, refreshAgentHub,
    refreshBootstrap, activeSessionIdRef, sessionsRef, streamingRunRef, queuedBySessionRef,
    runAbortRef, manualAbortedRef, startingRunRef, runEpochRef, activeRunSettledRef,
    deletedSessionIdsRef, sendPromptRef,
  } = deps;

  const createStreamEventProcessor = useCallback((ctx: {
    sid: string;
    initialRunId: string;
    myEpoch: number;
    initialModel: string;
    initialMode: ResolvedHarnessMode;
    initialEntries: SessionTreeEntry[];
  }) => {
    let effectiveRunId = ctx.initialRunId;
    let accThinking = '';
    let accText = '';
    let accToolSummaries: Record<string, string> = {};
    let accTodos: TodoChecklistItem[] | undefined;
    let resolvedModel = ctx.initialModel;
    let resolvedMode: ResolvedHarnessMode = ctx.initialMode;
    let mutatedStateTools = false;
    let sawRunError = false;
    let assistantSegmentSeq = 0;
    let deltaRafId: number | null = null;
    let dirtyDelta = false;

    const liveEntries: SessionTreeEntry[] = [...ctx.initialEntries];
    const knownEntryIds = new Set(
      (sessionsRef.current.find((s) => s.sessionId === ctx.sid)?.entries ?? []).map((e) => e.id),
    );
    for (const e of liveEntries) knownEntryIds.add(e.id);

    const updateRun = (fn: (prev: ActiveStreamingRun) => ActiveStreamingRun) => {
      if (ctx.myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(ctx.sid)) return;
      const prev = streamingRunRef.current;
      if (!prev || prev.sessionId !== ctx.sid) return;
      const next = fn(prev);
      streamingRunRef.current = next;
      setStreamingRun(next);
    };

    const buildDeltaSnapshot = () => ({
      runId: effectiveRunId, sessionId: ctx.sid, thinkingText: accThinking, assistantText: accText,
      ...(Object.keys(accToolSummaries).length > 0 ? { toolSummaries: { ...accToolSummaries } } : {}),
    });
    const resetToolSummaries = () => { if (Object.keys(accToolSummaries).length > 0) { accToolSummaries = {}; dirtyDelta = true; } };

    const flushStreamDelta = () => {
      if (deltaRafId !== null) { window.cancelAnimationFrame(deltaRafId); deltaRafId = null; }
      if (!dirtyDelta) return;
      dirtyDelta = false;
      if (ctx.myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(ctx.sid)) return;
      if (streamingRunRef.current && streamingRunRef.current.sessionId === ctx.sid) {
        streamingRunRef.current = { ...streamingRunRef.current, thinkingText: accThinking, assistantText: accText };
      }
      setStreamingDeltaSnapshot(buildDeltaSnapshot());
    };

    const scheduleStreamDelta = () => {
      dirtyDelta = true;
      if (deltaRafId !== null) return;
      deltaRafId = window.requestAnimationFrame(() => { deltaRafId = null; flushStreamDelta(); });
    };

    const pushEntry = (entry: SessionTreeEntry) => {
      if (deletedSessionIdsRef.current.has(ctx.sid) || knownEntryIds.has(entry.id)) return;
      knownEntryIds.add(entry.id);
      liveEntries.push(entry);
      setSessions((prev) =>
        prev.map((s) =>
          s.sessionId === ctx.sid && !s.entries.some((x) => x.id === entry.id)
            ? { ...s, activeLeafId: entry.id, entries: [...s.entries, entry], updatedAt: entry.timestamp }
            : s,
        ),
      );
    };

    const flushCompletedAssistantSegment = () => {
      flushStreamDelta();
      if (!accText.trim() && !accThinking.trim()) return;
      assistantSegmentSeq += 1;
      pushEntry({
        id: `${effectiveRunId}_assistant_t${assistantSegmentSeq}`,
        parentId: liveEntries.at(-1)?.id ?? null,
        timestamp: new Date().toISOString(),
        kind: 'assistant',
        harnessMode: resolvedMode,
        modelId: resolvedModel,
        ...(accThinking ? { thinking: accThinking } : {}),
        content: accText,
      });
      accText = '';
      accThinking = '';
      if (streamingRunRef.current && streamingRunRef.current.sessionId === ctx.sid) {
        streamingRunRef.current = { ...streamingRunRef.current, thinkingText: '', assistantText: '' };
      }
      setStreamingDeltaSnapshot(buildDeltaSnapshot());
    };

    const handleEvent = (ev: NormalizedRunStreamEvent) => {
      if (ctx.myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(ctx.sid)) return;
      if (ev.runId && ev.runId !== effectiveRunId) {
        effectiveRunId = ev.runId;
        updateRun((p) => ({ ...p, runId: effectiveRunId }));
      }
      if (ev.type === 'run_start') {
        resolvedMode = ev.resolvedMode;
        resolvedModel = ev.modelId || resolvedModel;
        resetToolSummaries();
        flushStreamDelta();
      } else if (ev.type === 'turn_start') {
        if (ev.turn > 1) flushCompletedAssistantSegment();
      } else if (ev.type === 'prompt_compiled') {
        setCompiledPrompt(ev.prompt);
      } else if (ev.type === 'thinking_delta') {
        accThinking += ev.delta;
        scheduleStreamDelta();
      } else if (ev.type === 'text_delta') {
        accText += ev.delta;
        scheduleStreamDelta();
      } else if (ev.type === 'tool_start') {
        flushCompletedAssistantSegment();
        if (ev.toolName === 'memory_manage' || ev.toolName === 'skill_manage') mutatedStateTools = true;
        const summary = summarizeToolArgs(ev.input);
        updateRun((p) => ({
          ...p,
          activeTools: p.activeTools.some((t) => t.id === ev.toolCallId)
            ? p.activeTools
            : [...p.activeTools, { id: ev.toolCallId, name: ev.toolName, status: 'running', ...(summary ? { summary } : {}) }],
        }));
        pushEntry({
          id: ev.toolCallId,
          parentId: liveEntries.at(-1)?.id ?? null,
          timestamp: new Date().toISOString(),
          kind: 'tool_call',
          harnessMode: resolvedMode,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          toolInput: ev.input,
          toolStatus: 'running',
        });
      } else if (ev.type === 'tool_output_delta') {
        const tail = extractLastOutputLine(ev.delta);
        if (tail && accToolSummaries[ev.toolCallId] !== tail) {
          accToolSummaries[ev.toolCallId] = tail;
          scheduleStreamDelta();
        }
      } else if (ev.type === 'tool_end') {
        if (ev.toolCallId in accToolSummaries) { delete accToolSummaries[ev.toolCallId]; dirtyDelta = true; }
        flushStreamDelta();
        updateRun((p) => ({
          ...p,
          activeTools: p.activeTools.map((t) =>
            t.id === ev.toolCallId ? { ...t, status: ev.status, summary: ev.outputPreview.slice(0, 120) } : t,
          ),
        }));
        pushEntry({
          id: `${ev.toolCallId}_res`,
          parentId: liveEntries.at(-1)?.id ?? ev.toolCallId,
          timestamp: new Date().toISOString(),
          kind: 'tool_result',
          harnessMode: resolvedMode,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          toolStatus: ev.status,
          isError: ev.isError,
          content: ev.outputPreview,
        });
      } else if (ev.type === 'todo_update') {
        accTodos = ev.todos;
        updateRun((p) => ({ ...p, todos: ev.todos }));
        setSessions((prev) => prev.map((s) => (s.sessionId === ctx.sid ? { ...s, todos: ev.todos } : s)));
      } else if (ev.type === 'checkpoint_created') {
        setCheckpoints((prev) => [ev.checkpoint, ...prev.filter((c) => c.checkpointId !== ev.checkpoint.checkpointId)]);
      } else if (ev.type === 'compaction_done') {
        flushStreamDelta();
        pushEntry({
          id: `${effectiveRunId}_compact_${Date.now()}`,
          parentId: liveEntries.at(-1)?.id ?? null,
          timestamp: new Date().toISOString(),
          kind: 'compaction',
          harnessMode: resolvedMode,
          content: ev.summary,
        });
        pushToast('已保存上下文检查点');
      } else if (ev.type === 'approval_needed') {
        flushStreamDelta();
        setPendingApproval({
          id: ev.approvalId || ev.toolCallId,
          approvalId: ev.approvalId,
          runId: effectiveRunId,
          sessionId: ctx.sid,
          toolName: ev.toolName,
          title: `${ev.toolName} 需要你的确认`,
          detail: ev.reason,
          risk: ev.risk || ev.code,
          code: ev.code,
          ...(ev.input ? { input: ev.input } : {}),
        });
      } else if (ev.type === 'approval_resolved') {
        setPendingApproval((prev) =>
          prev && (prev.id === ev.approvalId || prev.approvalId === ev.approvalId || prev.id === ev.toolCallId)
            ? null
            : prev,
        );
      } else if (ev.type === 'steer_applied') {
        pushToast('已按你的补充要求调整方向');
      } else if (ev.type === 'dag_update') {
        updateRun((p) => ({ ...p, liveDagNodes: ev.nodes }));
      } else if (ev.type === 'run_done') {
        resetToolSummaries();
        flushStreamDelta();
        resolvedModel = ev.resolvedModel || resolvedModel;
        if (!accText && ev.finalText) accText = ev.finalText;
        if (ev.turnsExecuted > 0) lastUsageBySession.set(ctx.sid, ev.usage);
      } else if (ev.type === 'run_error') {
        resetToolSummaries();
        flushStreamDelta();
        if (ev.aborted) {
          manualAbortedRef.current = true;
          return setLastRunAborted(true);
        }
        sawRunError = true;
        pushToast(`执行未完成：${ev.message}`);
        if (!accText) accText = `执行遇到问题：${ev.message}`;
      }
    };

    return {
      handleEvent,
      finalizeTail: () => {
        if (deltaRafId !== null) { window.cancelAnimationFrame(deltaRafId); deltaRafId = null; }
        resetToolSummaries();
        flushStreamDelta();
        if (!deletedSessionIdsRef.current.has(ctx.sid) && ctx.myEpoch === runEpochRef.current && (accText.trim() || accThinking.trim())) {
          const liveDag = streamingRunRef.current?.sessionId === ctx.sid ? streamingRunRef.current.liveDagNodes : undefined;
          pushEntry({
            id: `${effectiveRunId}_assistant`,
            parentId: liveEntries.at(-1)?.id ?? null,
            timestamp: new Date().toISOString(),
            kind: 'assistant',
            harnessMode: resolvedMode,
            modelId: resolvedModel,
            ...(accThinking ? { thinking: accThinking } : {}),
            ...(liveDag && liveDag.length > 0 ? { dagSnapshot: liveDag } : {}),
            content: accText,
          });
        }
      },
      appendErrorTextIfEmpty: (msg: string) => { sawRunError = true; if (!accText) accText = msg; },
      getState: () => ({ effectiveRunId, liveEntries, accTodos, mutatedStateTools, sawRunError }),
    };
  }, [deletedSessionIdsRef, pushToast, runEpochRef, sessionsRef, setCheckpoints, setCompiledPrompt, setPendingApproval, setSessions, setStreamingRun, streamingRunRef]);

  const promoting = useRef<Promise<boolean> | null>(null);
  const dequeueAndSendNext = useCallback(async (sid: string, paused: boolean, myEpoch: number) => {
    if (promoting.current) await promoting.current;
    if (myEpoch !== runEpochRef.current || streamingRunRef.current) return;
    const { queues, next } = settleSessionQueue(queuedBySessionRef.current, sid, paused);
    queuedBySessionRef.current = queues;
    setQueuedBySession(queues);
    if (next) void sendPromptRef.current(next.text, next.sessionId, { images: next.images, queuedId: next.id });
  }, [queuedBySessionRef, runEpochRef, sendPromptRef, streamingRunRef]);

  const sendPrompt = useCallback(async (
    overrideText?: string,
    targetSessionId?: string,
    opts?: { queuedId?: string; images?: WireImageAttachment[]; truncateBeforeEntryId?: string; branchParentId?: string | null },
  ) => {
    const initialSid = targetSessionId ?? activeSessionIdRef.current;
    const attachScope = resolveAttachmentScopeKey(initialSid);
    const scopedQuotes = !targetSessionId ? (quotesByScopeRef.current[attachScope] ?? []) : [];
    const scopedImages = !targetSessionId ? (imagesByScopeRef.current[attachScope] ?? []) : [];
    const useImages: WireImageAttachment[] = opts?.images
      ? opts.images
      : scopedImages.map((img) => ({ mediaType: img.mediaType, dataBase64: img.dataBase64, name: img.name }));
    const rawBody = (overrideText ?? getComposerText()).trim();
    if (!rawBody && scopedQuotes.length === 0 && useImages.length === 0) return;
    const quotePrefix = scopedQuotes.length > 0
      ? `${scopedQuotes.map((q) => `> **[${q.label}]**\n> ${q.text.replace(/\n/g, '\n> ')}`).join('\n\n')}\n\n`
      : '';
    const fullPrompt = `${quotePrefix}${rawBody}`.trim() || (useImages.length > 0 ? '请分析附带的图片。' : '');
    if (!fullPrompt || startingRunRef.current) return;

    if (initialSid && deletedSessionIdsRef.current.has(initialSid)) return;
    if (streamingRunRef.current && !initialSid) {
      pushToast('另一条对话正在回复中，请先停止或等待完成后再发起新对话');
      return;
    }
    if (overrideText === undefined) setComposerTextValue('');
    if (!targetSessionId && scopedQuotes.length > 0) clearQuotes(initialSid);
    if (!targetSessionId && scopedImages.length > 0) clearImageAttachments(initialSid);
    if (streamingRunRef.current) {
      enqueuePrompt(fullPrompt, initialSid, useImages);
      pushToast('当前正在回复，已排入下一条自动发送');
      return;
    }

    const autoTitle = firstPromptTitle(rawBody || fullPrompt) || '新建对话';
    startingRunRef.current = true;
    let sid = initialSid;
    let myEpoch = 0;
    let runId = '';
    let backendAlreadyTruncated = false;
    let fallbackMode: ResolvedHarnessMode = 'pi-sovereign';
    let userEntry!: SessionTreeEntry;
    let abortCtrl!: AbortController;
    let resolveRunSettled!: () => void;
    let runSettledPromise!: Promise<void>;

    try {
      if (!sid) {
        const created = await createProductSession({
          title: autoTitle, workspacePath: selectedWorkspacePath || undefined,
          agentId: selectedAgentId || 'osmat', strengthProfile,
          modelId: selectedModelId, effort: effortLevel, harnessMode, executionPlane,
        });
        sid = created.sessionId;
        deletedSessionIdsRef.current.delete(sid);
        setSessions((prev) => sortSessionsList([created, ...prev.filter((s) => s.sessionId !== sid)]));
        setActiveSessionId(sid);
      }
      if (deletedSessionIdsRef.current.has(sid)) return;
      if (!targetSessionId) setActivePageState('chat');
      if (streamingRunRef.current) {
        enqueuePrompt(fullPrompt, sid, useImages.length > 0 ? useImages : undefined);
        pushToast('当前正在回复，已排入下一条自动发送');
        return;
      }

      if (opts?.truncateBeforeEntryId) {
        const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
        if (connectionMode !== 'server-hub') {
          const truncated = await truncateProductSessionEntries(base, connectionMode, sid, { beforeEntryId: opts.truncateBeforeEntryId });
          backendAlreadyTruncated = connectionMode === 'android-standalone' && truncated !== null;
        }
        setSessions((prev) =>
          prev.map((s) => {
            if (s.sessionId !== sid) return s;
            const cutIdx = s.entries.findIndex((e) => e.id === opts.truncateBeforeEntryId);
            return cutIdx >= 0 ? { ...s, entries: s.entries.slice(0, cutIdx) } : s;
          }),
        );
      }

      myEpoch = ++runEpochRef.current;
      runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const nowIso = new Date().toISOString();
      const curSession = sessionsRef.current.find((s) => s.sessionId === sid);
      const baseEntries = curSession?.entries ?? [];
      const rawBranch = curSession ? getSessionActiveBranchEntries(baseEntries, curSession.activeLeafId) : [];
      const activeBranchEntries = (() => {
        if (!opts?.truncateBeforeEntryId) return rawBranch;
        const bCut = rawBranch.findIndex((e) => e.id === opts.truncateBeforeEntryId);
        if (bCut >= 0) return rawBranch.slice(0, bCut);
        const eCut = baseEntries.findIndex((e) => e.id === opts.truncateBeforeEntryId);
        return eCut >= 0 ? baseEntries.slice(0, eCut) : rawBranch;
      })();
      fallbackMode = toResolvedMode(harnessMode, strengthProfile);
      userEntry = {
        id: `${runId}_user`,
        parentId: opts?.branchParentId !== undefined ? opts.branchParentId : (activeBranchEntries.at(-1)?.id ?? null),
        timestamp: nowIso,
        kind: 'user',
        harnessMode: fallbackMode,
        content: fullPrompt,
        ...(useImages.length > 0 ? { images: useImages } : {}),
      };
      setSessions((prev) =>
        sortSessionsList(
          prev.map((s) =>
            s.sessionId === sid
              ? {
                  ...s,
                  title: !s.title || s.title === 'New Session' || s.title === '新建对话' ? autoTitle : s.title,
                  activeLeafId: userEntry.id,
                  updatedAt: nowIso,
                  entries: [...s.entries, userEntry],
                }
              : s,
          ),
        ),
      );

      abortCtrl = new AbortController();
      runAbortRef.current = abortCtrl;
      manualAbortedRef.current = false;
      setLastRunAborted(false);
      runSettledPromise = new Promise<void>((r) => { resolveRunSettled = r; });
      activeRunSettledRef.current = runSettledPromise;
      const initRun: ActiveStreamingRun = {
        runId, sessionId: sid, startedAtMs: Date.now(), thinkingText: '', assistantText: '',
        submittedEntryId: opts?.queuedId ? undefined : userEntry.id,
        activeTools: [], todos: curSession?.todos ?? [],
      };
      streamingRunRef.current = initRun;
      setStreamingDeltaSnapshot({ runId, sessionId: sid, thinkingText: '', assistantText: '' });
      setStreamingRun(initRun);
    } finally {
      startingRunRef.current = false;
    }

    const targetSession = sessionsRef.current.find((s) => s.sessionId === sid);
    const runModelId = targetSession?.modelId || selectedModelId;
    const runEffort = supportedReasoningEffort(targetSession?.effort ?? effortLevel, models.find(model => model.id === runModelId)?.supportedEfforts);
    const runAgentId = targetSession?.agentId || selectedAgentId || 'osmat';
    const runWsPath = targetSession?.workspacePath || selectedWorkspacePath || undefined;
    const runProfile = targetSession?.strengthProfile ?? strengthProfile;
    const runHarness = targetSession?.harnessMode ?? harnessMode;
    const runPlane = targetSession?.executionPlane ?? executionPlane;
    const permissionPolicy = mapHarnessToPermissionPolicy(runHarness);

    const processor = createStreamEventProcessor({
      sid, initialRunId: runId, myEpoch, initialModel: runModelId, initialMode: fallbackMode, initialEntries: [userEntry],
    });

    try {
      await streamProductRun({
        connectionMode, streamUrl: resolveHubApiUrl('/v1/runs/stream'), runId, sessionId: sid,
        prompt: fullPrompt, ...(useImages.length > 0 ? { images: useImages } : {}),
        modelId: runModelId, agentId: runAgentId, workspacePath: runWsPath, strengthProfile: runProfile,
        harnessMode: runHarness, permissionPolicy, executionPlane: runPlane, effort: runEffort,
        ...(!backendAlreadyTruncated && opts?.truncateBeforeEntryId ? { truncateBeforeEntryId: opts.truncateBeforeEntryId } : {}),
        ...(opts?.branchParentId !== undefined ? { branchParentId: opts.branchParentId } : {}),
        settings, hostCapabilities, models, signal: abortCtrl.signal, onEvent: event => {
          if (opts?.queuedId && (event.type === 'run_start' || event.type === 'run_done')) {
            removeQueuedPrompt(opts.queuedId);
          }
          processor.handleEvent(event);
        },
      });
    } catch (err) {
      if (!abortCtrl.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        pushToast(`连接中断：${msg}`);
        processor.appendErrorTextIfEmpty(`连接中断：${msg}`);
      }
    } finally {
      processor.finalizeTail();
      const { effectiveRunId, liveEntries, accTodos, mutatedStateTools, sawRunError } = processor.getState();
      const wasDeleted = deletedSessionIdsRef.current.has(sid);
      const wasAborted = manualAbortedRef.current || abortCtrl.signal.aborted || wasDeleted;
      if (myEpoch === runEpochRef.current) {
        setLastRunAborted(wasAborted);
        streamingRunRef.current = null;
        runAbortRef.current = null;
        setStreamingDeltaSnapshot(null);
        setStreamingRun(null);
      }
      setPendingApproval((prev) => (prev && (prev.runId === effectiveRunId || prev.runId === runId) ? null : prev));
      try {
        if (!wasDeleted) {
          if (connectionMode === 'server-hub') {
            const canonical = await fetchProductSession(sid);
            if (myEpoch === runEpochRef.current && !deletedSessionIdsRef.current.has(sid) && canonical) {
              const keepLive = sawRunError && !canonical.entries.some((e) => e.id === userEntry.id);
              const nextSess = keepLive
                ? { ...canonical, entries: mergeSessionEntriesPreservingLive(canonical.entries, liveEntries), activeLeafId: liveEntries.at(-1)?.id ?? userEntry.id }
                : canonical;
              if (nextSess.entries.length > 0) {
                setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sid ? nextSess : s))));
              }
            }
            if (runAgentId !== 'osmat') void refreshAgentHub(false);
            if (mutatedStateTools) void refreshBootstrap();
          } else if (connectionMode === 'android-standalone') {
            persistLocalSessionTurn(sid, liveEntries, accTodos, autoTitle);
            const canonical = await fetchProductSession(sid);
            if (myEpoch === runEpochRef.current && !deletedSessionIdsRef.current.has(sid) && canonical && canonical.entries.length > 0) {
              syncAndroidSessionOverlay(canonical);
              setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sid ? canonical : s))));
            }
            if (mutatedStateTools) void refreshBootstrap();
          } else {
            const saved = persistLocalSessionTurn(sid, liveEntries, accTodos, autoTitle);
            if (myEpoch === runEpochRef.current && !deletedSessionIdsRef.current.has(sid) && saved) {
              setSessions((prev) => sortSessionsList(prev.map((s) => (s.sessionId === sid ? saved : s))));
            }
          }
        }
      } finally {
        resolveRunSettled();
        if (activeRunSettledRef.current === runSettledPromise) activeRunSettledRef.current = null;
      }
      const paused = wasAborted || sawRunError || !!opts?.queuedId && queuedBySessionRef.current[sid]?.[0]?.id === opts.queuedId;
      await dequeueAndSendNext(sid, paused, myEpoch);
    }
  }, [
    quotesByScopeRef, imagesByScopeRef, clearQuotes, clearImageAttachments, dequeueAndSendNext, enqueuePrompt, pushToast, selectedWorkspacePath,
    selectedAgentId, strengthProfile, selectedModelId, harnessMode, executionPlane, effortLevel,
    connectionMode, settings, hostCapabilities, models, setActiveSessionId, setActivePageState,
    setSessions, setStreamingRun, setLastRunAborted, setPendingApproval,
    refreshAgentHub, refreshBootstrap, createStreamEventProcessor, activeSessionIdRef, sessionsRef,
    streamingRunRef, runAbortRef, manualAbortedRef, startingRunRef, runEpochRef,
    activeRunSettledRef, deletedSessionIdsRef,
  ]);

  const reattachActiveSessionRun = useCallback(async (sessionId: string) => {
    const cleanId = sessionId.trim();
    if (!cleanId || (connectionMode !== 'server-hub' && connectionMode !== 'android-standalone') || streamingRunRef.current || startingRunRef.current) return;
    if (deletedSessionIdsRef.current.has(cleanId)) return;
    const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
    const activeRuns = await fetchActiveProductRuns(base, cleanId);
    const live = activeRuns.find((r) => r.sessionId === cleanId && !r.finished);
    if (!live || activeSessionIdRef.current !== cleanId || streamingRunRef.current || startingRunRef.current || deletedSessionIdsRef.current.has(cleanId)) return;

    const myEpoch = ++runEpochRef.current;
    const abortCtrl = new AbortController();
    runAbortRef.current = abortCtrl;
    manualAbortedRef.current = false;
    setLastRunAborted(false);
    let resolveRunSettled!: () => void;
    const runSettledPromise = new Promise<void>((r) => { resolveRunSettled = r; });
    activeRunSettledRef.current = runSettledPromise;

    const curSession = sessionsRef.current.find((s) => s.sessionId === cleanId);
    const initRun: ActiveStreamingRun = {
      runId: live.runId, sessionId: cleanId, startedAtMs: Date.parse(live.startedAt) || Date.now(),
      thinkingText: '', assistantText: '', activeTools: [], todos: curSession?.todos ?? [],
    };
    streamingRunRef.current = initRun;
    setStreamingDeltaSnapshot({ runId: live.runId, sessionId: cleanId, thinkingText: '', assistantText: '' });
    setStreamingRun(initRun);

    if (live.pendingApproval) {
      const pa = live.pendingApproval;
      setPendingApproval({
        id: pa.approvalId || pa.toolCallId,
        approvalId: pa.approvalId,
        runId: live.runId,
        sessionId: cleanId,
        toolName: pa.toolName,
        title: `${pa.toolName} 需要你的确认`,
        detail: pa.reason,
        risk: pa.risk || pa.code,
        code: pa.code,
        ...(pa.input ? { input: pa.input } : {}),
      });
    }

    const processor = createStreamEventProcessor({
      sid: cleanId,
      initialRunId: live.runId,
      myEpoch,
      initialModel: curSession?.modelId || selectedModelId,
      initialMode: toResolvedMode(curSession?.harnessMode ?? harnessMode, curSession?.strengthProfile ?? strengthProfile),
      initialEntries: [],
    });
    try {
      const eventsUrl = `${base}/v1/runs/${encodeURIComponent(live.runId)}/events?after=0`;
      await attachActiveProductRunStream({
        eventsUrl,
        sessionId: cleanId,
        modelId: curSession?.modelId || selectedModelId,
        signal: abortCtrl.signal,
        onEvent: processor.handleEvent,
      });
    } catch { processor.appendErrorTextIfEmpty('连接中断'); }
    finally {
      processor.finalizeTail();
      if (myEpoch === runEpochRef.current) {
        streamingRunRef.current = null;
        runAbortRef.current = null;
        setStreamingDeltaSnapshot(null);
        setStreamingRun(null);
      }
      setPendingApproval((prev) => (prev?.runId === live.runId ? null : prev));
      try {
        if (!deletedSessionIdsRef.current.has(cleanId)) {
          const canonical = await fetchProductSession(cleanId);
          if (myEpoch === runEpochRef.current && canonical && canonical.entries.length > 0) {
            if (connectionMode === 'android-standalone') syncAndroidSessionOverlay(canonical);
            setSessions((prev) => sortSessionsList(
              prev.some((s) => s.sessionId === cleanId) ? prev.map((s) => (s.sessionId === cleanId ? canonical : s)) : [canonical, ...prev],
            ));
          }
          if (processor.getState().mutatedStateTools) void refreshBootstrap();
        }
      } finally {
        resolveRunSettled();
        if (activeRunSettledRef.current === runSettledPromise) activeRunSettledRef.current = null;
      }
      const wasAborted = manualAbortedRef.current || abortCtrl.signal.aborted || deletedSessionIdsRef.current.has(cleanId);
      await dequeueAndSendNext(cleanId, wasAborted || processor.getState().sawRunError, myEpoch);
    }
  }, [
    connectionMode, createStreamEventProcessor, deletedSessionIdsRef, dequeueAndSendNext, harnessMode, refreshBootstrap, runAbortRef,
    runEpochRef, selectedModelId, sessionsRef, setLastRunAborted, setPendingApproval, setSessions,
    setStreamingRun, startingRunRef, streamingRunRef, strengthProfile, activeRunSettledRef, manualAbortedRef,
  ]);

  const steerActiveRun = useCallback(async (text: string, images?: WireImageAttachment[], queuedId?: string) => {
    const clean = text.trim() || (images?.length ? '请分析附带的图片。' : '');
    const cur = streamingRunRef.current;
    if (!clean || !cur || (queuedId && promoting.current)) return;
    const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
    const sending = steerActiveProductRun(base, connectionMode, cur.runId, clean, images);
    if (queuedId) promoting.current = sending;
    if (await sending) {
      if (queuedId) removeQueuedPrompt(queuedId);
    } else {
      if (!queuedId) enqueuePrompt(clean, cur.sessionId, images);
      pushToast('未能立即发送，消息已保留在队列中');
    }
    if (queuedId) promoting.current = null;
  }, [connectionMode, enqueuePrompt, pushToast, removeQueuedPrompt, streamingRunRef]);

  const abortRun = useCallback(async () => {
    const cur = streamingRunRef.current;
    const settling = activeRunSettledRef.current;
    manualAbortedRef.current = true;
    setLastRunAborted(true);
    setPendingApproval((prev) => (!cur || prev?.runId === cur.runId || prev?.sessionId === cur.sessionId ? null : prev));
    runAbortRef.current?.abort();
    if (cur) {
      const base = getActiveConnectionInfo().hubOrigin || resolveHubApiUrl('').replace(/\/$/, '');
      const confirmed = await abortActiveProductRun(base, connectionMode, cur.runId);
      pushToast(confirmed ? '已停止当前生成' : '未能确认任务已停止，请刷新会话核对');
    }
    await settling;
  }, [activeRunSettledRef, connectionMode, manualAbortedRef, pushToast, queuedBySessionRef, runAbortRef, setLastRunAborted, setPendingApproval, setQueuedBySession, streamingRunRef]);

  const resolvePendingApproval = useCallback(async (approved: boolean, allowInSession = false) => {
    const cur = pendingApproval;
    if (!cur || cur.submitting) return;
    const submitting = !approved ? 'decline' : allowInSession ? 'session' : 'allow';
    setPendingApproval(prev => prev?.id === cur.id ? { ...cur, submitting, failed: false } : prev);
    const ok = await resolveProductApproval(cur.approvalId ?? cur.id, approved, allowInSession).catch(() => false);
    setPendingApproval(prev => prev?.id !== cur.id ? prev : ok ? null : { ...cur, failed: true });
  }, [pendingApproval, setPendingApproval]);

  const regenerateFromEntry = useCallback(async (assistantEntryId: string) => {
    const sid = activeSessionIdRef.current;
    if (!sid || streamingRunRef.current) return;
    const sess = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!sess) return;
    const branch = getSessionActiveBranchEntries(sess.entries, sess.activeLeafId);
    const idx = branch.findIndex((e) => e.id === assistantEntryId);
    if (idx === -1) return;
    let userEntry: SessionTreeEntry | null = null;
    for (let i = idx; i >= 0; i -= 1) {
      if (branch[i]?.kind === 'user') { userEntry = branch[i]!; break; }
    }
    if (!userEntry) return;
    const branchOpts = connectionMode === 'server-hub'
      ? { branchParentId: userEntry.parentId ?? null }
      : { truncateBeforeEntryId: userEntry.id };
    await sendPromptRef.current(userEntry.content ?? '', sid, {
      ...(userEntry.images && userEntry.images.length > 0 ? { images: userEntry.images } : {}),
      ...branchOpts,
    });
  }, [activeSessionIdRef, connectionMode, sendPromptRef, sessionsRef, streamingRunRef]);

  const editUserEntryAndRerun = useCallback(async (userEntryId: string, nextText: string) => {
    const clean = nextText.trim();
    const sid = activeSessionIdRef.current;
    if (!clean || !sid || streamingRunRef.current) return;
    const sess = sessionsRef.current.find((s) => s.sessionId === sid);
    const target = sess?.entries.find((e) => e.id === userEntryId && e.kind === 'user');
    if (!target) return;
    const branchOpts = connectionMode === 'server-hub'
      ? { branchParentId: target.parentId ?? null }
      : { truncateBeforeEntryId: target.id };
    await sendPromptRef.current(clean, sid, {
      ...(target.images && target.images.length > 0 ? { images: target.images } : {}),
      ...branchOpts,
    });
  }, [activeSessionIdRef, connectionMode, sendPromptRef, sessionsRef, streamingRunRef]);

  const retryLastTurn = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid || streamingRunRef.current) return;
    const sess = sessionsRef.current.find((s) => s.sessionId === sid);
    if (!sess) return;
    const branch = getSessionActiveBranchEntries(sess.entries, sess.activeLeafId);
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const e = branch[i];
      if (e?.kind === 'user') {
        const branchOpts = connectionMode === 'server-hub'
          ? { branchParentId: e.parentId ?? null }
          : { truncateBeforeEntryId: e.id };
        await sendPromptRef.current(e.content ?? '', sid, {
          ...(e.images && e.images.length > 0 ? { images: e.images } : {}),
          ...branchOpts,
        });
        return;
      }
    }
  }, [activeSessionIdRef, connectionMode, sendPromptRef, sessionsRef, streamingRunRef]);

  return {
    sendPrompt, reattachActiveSessionRun, steerActiveRun, abortRun,
    resolvePendingApproval, regenerateFromEntry, editUserEntryAndRerun, retryLastTurn,
  };
}
