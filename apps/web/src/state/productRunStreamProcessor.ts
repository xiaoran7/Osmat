/**
 * Osmat — Local Product Run Stream Event Processor (`productRunStreamProcessor.ts`).
 * Extracted from `productRunActions.ts` to keep run lifecycle orchestration concise and well under 800 lines.
 * Author: Tanner
 */
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { classifyRunError, isModelSettingsRecoverableError } from '@osmat/protocol';
import type {
  CompiledSystemPrompt, ExecutionPlane, FileCheckpointRecord, HarnessMode, ModelPricePerMillion, ModelStrengthProfile,
  PermissionPolicy, PersistentChatSession, ResolvedHarnessMode, RunErrorCode, SessionTreeEntry,
  TodoChecklistItem,
} from '@osmat/protocol';
import type { ActiveStreamingRun, PendingRuntimeApproval } from '../types/product';
import { MESSAGES, type OsmatLocale } from '../i18n/messages';
import { rekeyMessageAnchor } from '../utils/experienceContinuity';
import { getActiveStoreMessages, resolveActiveLocale } from '../i18n/storeToastMessages';
import {
  buildLiveCompactionEntries, clearSessionRunUsage, recordSessionRunUsage, setStreamingDeltaSnapshot,
} from './ephemeralStores';
import { appendLiveEntry } from './productSessionTree';
import { rekeySessionEntryId } from './productRunReconciliation';
import {
  matchesApprovalResolvedEvent, nativeApprovalKey, removeNativeApprovalByResolvedEvent,
  stampApprovalSnapshotFence, upsertNativeApproval,
  type ApprovalSnapshotTracker, type NativeApprovalMap,
} from './nativeApprovalStore';
import type { NormalizedRunStreamEvent } from './productSseClient';
import { summarizeToolArgs } from './useProductStoreAux';

export const mapHarnessToPermissionPolicy = (mode: HarnessMode): PermissionPolicy =>
  mode === 'omo-guarded' ? 'strict' : mode === 'pi-sovereign' ? 'full' : 'auto';

export const toResolvedMode = (mode: HarnessMode, profile?: ModelStrengthProfile): ResolvedHarnessMode =>
  mode === 'omo-guarded' || mode === 'omo-dag' || mode === 'pi-sovereign'
    ? mode
    : profile === 'weak-omo' ? 'omo-guarded' : 'pi-sovereign';

function extractLastOutputLine(raw: string): string {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines.at(-1) ?? '').slice(0, 120);
}

const MISSING_MODEL_ERROR_RE = /no model selected or discovered|configure an api endpoint or select a model/i;

export { resolveActiveLocale };

export function isMissingModelErrorText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    trimmed === MESSAGES.zh.noModelErrorMessage ||
    trimmed === MESSAGES.en.noModelErrorMessage ||
    MISSING_MODEL_ERROR_RE.test(trimmed)
  );
}

export interface CompiledPromptScope {
  sessionId?: string;
  modelId?: string;
  strengthProfile?: ModelStrengthProfile;
  harnessMode?: HarnessMode;
  permissionPolicy?: PermissionPolicy | null;
  executionPlane?: ExecutionPlane;
  workspacePath?: string;
}

interface CompiledPromptOrigin {
  source: 'preview' | 'run';
  sessionId: string;
  runId?: string;
  scopeKey?: string;
}

const compiledPromptOrigins = new WeakMap<CompiledSystemPrompt, CompiledPromptOrigin>();

export function buildCompiledPromptScopeKey(scope: CompiledPromptScope): string {
  const harnessMode = scope.harnessMode ?? 'auto';
  const effectivePermissionPolicy = scope.permissionPolicy ?? mapHarnessToPermissionPolicy(harnessMode);
  return JSON.stringify([
    scope.sessionId ?? '',
    scope.modelId ?? '',
    scope.strengthProfile ?? 'auto',
    harnessMode,
    effectivePermissionPolicy,
    scope.executionPlane ?? '',
    scope.workspacePath ?? '',
  ]);
}

export function tagCompiledPromptPreview(
  prompt: CompiledSystemPrompt | null,
  scope: CompiledPromptScope,
): CompiledSystemPrompt | null {
  if (!prompt) return prompt;
  compiledPromptOrigins.set(prompt, {
    source: 'preview',
    sessionId: scope.sessionId ?? '',
    scopeKey: buildCompiledPromptScopeKey(scope),
  });
  return prompt;
}

function isToolCatalogCompatible(prev: CompiledSystemPrompt, next: CompiledSystemPrompt): boolean {
  if (!prev.registeredTools) return true;
  const known = new Set(prev.registeredTools.map((tool) => tool.name));
  return next.activeToolNames.every((name) => known.has(name));
}

function canMergeCompiledPromptMetadata(
  prev: CompiledSystemPrompt,
  next: CompiledSystemPrompt,
  current: { sessionId: string; runId: string; scopeKey?: string },
): boolean {
  const origin = compiledPromptOrigins.get(prev);
  if (!origin || origin.sessionId !== current.sessionId) return false;
  if (!isToolCatalogCompatible(prev, next)) return false;
  if (origin.source === 'run' && origin.runId === current.runId) return true;
  return Boolean(
    current.scopeKey &&
    origin.scopeKey === current.scopeKey &&
    prev.stablePrefixHash === next.stablePrefixHash,
  );
}

export function mergeCompiledPromptEvent(
  prev: CompiledSystemPrompt | null,
  next: CompiledSystemPrompt,
  current: { sessionId: string; runId: string; scopeKey?: string },
): CompiledSystemPrompt {
  const origin: CompiledPromptOrigin = {
    source: 'run',
    sessionId: current.sessionId,
    runId: current.runId,
    ...(current.scopeKey ? { scopeKey: current.scopeKey } : {}),
  };
  if (!prev || !canMergeCompiledPromptMetadata(prev, next, current)) {
    compiledPromptOrigins.set(next, origin);
    return next;
  }
  const registeredTools = next.registeredTools ?? prev.registeredTools;
  let deferredToolNames = next.deferredToolNames;
  if (deferredToolNames === undefined && prev.deferredToolNames !== undefined) {
    const activeSet = new Set(next.activeToolNames);
    deferredToolNames = prev.deferredToolNames.filter((name) => !activeSet.has(name));
  }
  const merged =
    registeredTools === next.registeredTools && deferredToolNames === next.deferredToolNames
      ? next
      : {
          ...next,
          ...(registeredTools !== undefined ? { registeredTools } : {}),
          ...(deferredToolNames !== undefined ? { deferredToolNames } : {}),
        };
  compiledPromptOrigins.set(merged, origin);
  return merged;
}

export interface StreamEventProcessorDeps {
  activeSessionIdRef?: MutableRefObject<string>;
  promptCompileSeqRef?: MutableRefObject<number>;
  liveEntriesRef: MutableRefObject<SessionTreeEntry[]>;
  sessionsRef: MutableRefObject<PersistentChatSession[]>;
  streamingRunRef: MutableRefObject<ActiveStreamingRun | null>;
  runEpochRef: MutableRefObject<number>;
  manualAbortedRef: MutableRefObject<boolean>;
  deletedSessionIdsRef: MutableRefObject<Set<string>>;
  setSessions: Dispatch<SetStateAction<PersistentChatSession[]>>;
  setStreamingRun: Dispatch<SetStateAction<ActiveStreamingRun | null>>;
  setLastRunAborted: Dispatch<SetStateAction<boolean>>;
  setCheckpoints: Dispatch<SetStateAction<FileCheckpointRecord[]>>;
  setCompiledPrompt: Dispatch<SetStateAction<CompiledSystemPrompt | null>>;
  setPendingApprovals: Dispatch<SetStateAction<NativeApprovalMap>>;
  approvalSnapshotRef?: MutableRefObject<ApprovalSnapshotTracker>;
  pushToast: (message: string, actionLabel?: string, onAction?: () => void) => void;
  onSteerApplied?: (sessionId: string, runId: string, ids: string[]) => void;
  onOpenModelSettings?: () => void;
  getLocale?: () => OsmatLocale;
  resolveModelPrice?: (modelId: string) => ModelPricePerMillion | undefined;
}

export interface StreamEventProcessorContext {
  sid: string;
  initialRunId: string;
  myEpoch: number;
  initialModel: string;
  initialMode: ResolvedHarnessMode;
  initialEntries: SessionTreeEntry[];
  promptScopeKey?: string;
}

export function createRunStreamEventProcessor(
  deps: StreamEventProcessorDeps,
  ctx: StreamEventProcessorContext,
) {
  const {
    activeSessionIdRef, promptCompileSeqRef, liveEntriesRef, sessionsRef, streamingRunRef, runEpochRef, manualAbortedRef,
    deletedSessionIdsRef, setSessions, setStreamingRun, setLastRunAborted,
    setCheckpoints, setCompiledPrompt, setPendingApprovals, approvalSnapshotRef, pushToast, onOpenModelSettings, getLocale,
  } = deps;

  let effectiveRunId = ctx.initialRunId;
  let accThinking = '';
  let accText = '';
  let accToolSummaries: Record<string, string> = {};
  let accTodos: TodoChecklistItem[] | undefined;
  let resolvedModel = ctx.initialModel;
  let resolvedMode: ResolvedHarnessMode = ctx.initialMode;
  const resolveRunPrice = (modelId: string): ModelPricePerMillion | undefined => {
    if (!deps.resolveModelPrice) return undefined;
    const primary = modelId ? deps.resolveModelPrice(modelId) : undefined;
    if (primary) return primary;
    if (ctx.initialModel && ctx.initialModel !== modelId) {
      return deps.resolveModelPrice(ctx.initialModel);
    }
    return undefined;
  };
  let mutatedStateTools = false;
  let sawRunError = false;
  let runErrorCode: RunErrorCode | undefined;
  let assistantSegmentSeq = 0;
  let compactionSeq = 0;
  let deltaRafId: number | null = null;
  let dirtyDelta = false;
  let anchorParentId: string | null = null;

  const liveEntries: SessionTreeEntry[] = [...ctx.initialEntries];
  liveEntriesRef.current = liveEntries;
  let trackedUserEntryId = liveEntries.find((e) => e.kind === 'user')?.id;
  let adoptedUserEntryId: string | undefined;
  const knownEntryIds = new Set(
    (sessionsRef.current.find((s) => s.sessionId === ctx.sid)?.entries ?? []).map((e) => e.id),
  );
  for (const e of liveEntries) knownEntryIds.add(e.id);
  const syncAssistantSegmentSeq = (ids: Iterable<string>) => {
    const segmentPrefix = `${effectiveRunId}_assistant_t`;
    for (const id of ids) {
      if (!id.startsWith(segmentPrefix)) continue;
      const suffix = id.slice(segmentPrefix.length);
      if (!/^\d+$/.test(suffix)) continue;
      const seq = Number(suffix);
      if (Number.isSafeInteger(seq) && seq > assistantSegmentSeq) assistantSegmentSeq = seq;
    }
  };
  syncAssistantSegmentSeq(knownEntryIds);
  const syncCompactionSeq = (ids: Iterable<string>) => {
    const compactPrefix = `${effectiveRunId}_compact_`;
    for (const id of ids) {
      if (!id.startsWith(compactPrefix)) continue;
      const match = /^\d+_(\d+)$/.exec(id.slice(compactPrefix.length));
      if (!match) continue;
      const seq = Number(match[1]);
      if (Number.isSafeInteger(seq) && seq > compactionSeq) compactionSeq = seq;
    }
  };
  syncCompactionSeq(knownEntryIds);
  const nextParentId = () => liveEntries.at(-1)?.id ?? anchorParentId;

  const updateRun = (fn: (prev: ActiveStreamingRun) => ActiveStreamingRun) => {
    if (ctx.myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(ctx.sid)) return;
    const prev = streamingRunRef.current;
    if (!prev || prev.sessionId !== ctx.sid) return;
    const next = fn(prev);
    streamingRunRef.current = next;
    setStreamingRun(next);
  };

  const buildDeltaSnapshot = () => ({
    runId: effectiveRunId,
    sessionId: ctx.sid,
    thinkingText: accThinking,
    assistantText: accText,
    ...(Object.keys(accToolSummaries).length > 0 ? { toolSummaries: { ...accToolSummaries } } : {}),
  });

  const resetToolSummaries = () => {
    if (Object.keys(accToolSummaries).length > 0) {
      accToolSummaries = {};
      dirtyDelta = true;
    }
  };

  const pausePendingDelta = () => {
    if (deltaRafId !== null) { window.cancelAnimationFrame(deltaRafId); deltaRafId = null; }
    dirtyDelta = false;
  };

  const flushStreamDelta = () => {
    if (deltaRafId !== null) { window.cancelAnimationFrame(deltaRafId); deltaRafId = null; }
    if (!dirtyDelta) return;
    dirtyDelta = false;
    if (ctx.myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(ctx.sid)) return;
    const cur = streamingRunRef.current;
    if (!cur || cur.sessionId !== ctx.sid) return;
    streamingRunRef.current = { ...cur, thinkingText: accThinking, assistantText: accText };
    setStreamingDeltaSnapshot(buildDeltaSnapshot());
  };

  const resyncFromSnapshot = (canonical: PersistentChatSession, failed = false) => {
    if (ctx.myEpoch !== runEpochRef.current || deletedSessionIdsRef.current.has(ctx.sid)) return;
    sawRunError ||= failed;
    pausePendingDelta();
    accText = '';
    accThinking = '';
    accToolSummaries = {};

    accTodos = canonical.todos;
    const cur = streamingRunRef.current;
    if (cur && cur.sessionId === ctx.sid) {
      const settledTools = new Map<string, { status: ActiveStreamingRun['activeTools'][number]['status']; summary?: string }>();
      for (const entry of canonical.entries) {
        if (entry.kind === 'tool_result' && entry.toolCallId) {
          const status: ActiveStreamingRun['activeTools'][number]['status'] =
            entry.toolStatus && entry.toolStatus !== 'running'
              ? entry.toolStatus
              : entry.isError ? 'failed' : 'completed';
          settledTools.set(entry.toolCallId, {
            status,
            ...(typeof entry.content === 'string' ? { summary: entry.content.slice(0, 120) } : {}),
          });
        } else if (entry.kind === 'tool_call' && entry.toolStatus && entry.toolStatus !== 'running') {
          const callId = entry.toolCallId || entry.id;
          if (callId && !settledTools.has(callId)) {
            settledTools.set(callId, { status: entry.toolStatus });
          }
        }
      }
      let toolsChanged = false;
      const nextActiveTools = cur.activeTools.map((tool) => {
        const settled = settledTools.get(tool.id);
        if (!settled) return tool;
        const nextSummary = settled.summary !== undefined ? settled.summary : tool.summary;
        if (tool.status === settled.status && tool.summary === nextSummary) return tool;
        toolsChanged = true;
        return { ...tool, status: settled.status, ...(nextSummary !== undefined ? { summary: nextSummary } : {}) };
      });
      const todosChanged = canonical.todos !== cur.todos && (canonical.todos.length > 0 || cur.todos.length > 0);
      const nextRun: ActiveStreamingRun = {
        ...cur,
        thinkingText: '',
        assistantText: '',
        ...(toolsChanged ? { activeTools: nextActiveTools } : {}),
        ...(todosChanged ? { todos: canonical.todos } : {}),
      };
      streamingRunRef.current = nextRun;
      if (toolsChanged || todosChanged) setStreamingRun(nextRun);
      setStreamingDeltaSnapshot(buildDeltaSnapshot());
    }

    liveEntries.length = 0;
    liveEntriesRef.current = liveEntries;
    knownEntryIds.clear();
    for (const entry of canonical.entries) knownEntryIds.add(entry.id);
    syncAssistantSegmentSeq(knownEntryIds);
    syncCompactionSeq(knownEntryIds);
    anchorParentId =
      (canonical.activeLeafId && knownEntryIds.has(canonical.activeLeafId) ? canonical.activeLeafId : null) ??
      canonical.entries.at(-1)?.id ??
      null;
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
    setSessions((prev) => prev.map((s) => (s.sessionId === ctx.sid ? appendLiveEntry(s, entry) : s)));
  };

  const flushCompletedAssistantSegment = () => {
    flushStreamDelta();
    if (!accText.trim() && !accThinking.trim()) return;
    assistantSegmentSeq += 1;
    pushEntry({
      id: `${effectiveRunId}_assistant_t${assistantSegmentSeq}`,
      parentId: nextParentId(),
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
      syncAssistantSegmentSeq(knownEntryIds);
      syncCompactionSeq(knownEntryIds);
      dirtyDelta = true;
      updateRun((p) => ({ ...p, runId: effectiveRunId }));
    }
    if (ev.type === 'run_start') {
      resolvedMode = ev.resolvedMode;
      resolvedModel = ev.modelId || resolvedModel;
      if (ev.userEntryId) {
        adoptedUserEntryId = ev.userEntryId;
        const oldId = trackedUserEntryId;
        if (oldId && oldId !== ev.userEntryId) {
          const newId = ev.userEntryId;
          trackedUserEntryId = newId;
          knownEntryIds.delete(oldId);
          knownEntryIds.add(newId);
          for (let i = 0; i < liveEntries.length; i += 1) {
            const item = liveEntries[i]!;
            if (item.id === oldId) liveEntries[i] = { ...item, id: newId };
            else if (item.parentId === oldId) liveEntries[i] = { ...item, parentId: newId };
          }
          updateRun((p) => (p.submittedEntryId === oldId ? { ...p, submittedEntryId: newId } : p));
          setSessions((prev) => prev.map((s) => (s.sessionId === ctx.sid ? rekeySessionEntryId(s, oldId, newId) : s)));
        }
      }
      resetToolSummaries();
      flushStreamDelta();
    } else if (ev.type === 'turn_start') {
      if (ev.turn > 1) flushCompletedAssistantSegment();
    } else if (ev.type === 'prompt_compiled') {
      if (!activeSessionIdRef || ctx.sid === activeSessionIdRef.current) {
        if (promptCompileSeqRef) promptCompileSeqRef.current += 1;
        setCompiledPrompt((prev) =>
          mergeCompiledPromptEvent(prev, ev.prompt, {
            sessionId: ctx.sid,
            runId: effectiveRunId,
            scopeKey: ctx.promptScopeKey,
          }),
        );
      }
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
        id: ev.entryId || ev.toolCallId,
        parentId: nextParentId(),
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
      if (ev.toolCallId in accToolSummaries) {
        delete accToolSummaries[ev.toolCallId];
        dirtyDelta = true;
      }
      flushStreamDelta();
      updateRun((p) => ({
        ...p,
        activeTools: p.activeTools.map((t) =>
          t.id === ev.toolCallId ? { ...t, status: ev.status, summary: ev.outputPreview.slice(0, 120) } : t,
        ),
      }));
      pushEntry({
        id: ev.entryId || `${ev.toolCallId}_res`,
        parentId: nextParentId(),
        timestamp: new Date().toISOString(),
        kind: 'tool_result',
        harnessMode: resolvedMode,
        toolCallId: ev.toolCallId,
        toolName: ev.toolName,
        toolStatus: ev.status,
        isError: ev.isError,
        content: ev.outputPreview,
        ...(typeof ev.tokenEstimate === 'number' && Number.isFinite(ev.tokenEstimate) ? { tokenEstimate: ev.tokenEstimate } : {}),
      });
    } else if (ev.type === 'todo_update') {
      accTodos = ev.todos;
      updateRun((p) => ({ ...p, todos: ev.todos }));
      setSessions((prev) => prev.map((s) => (s.sessionId === ctx.sid ? { ...s, todos: ev.todos } : s)));
    } else if (ev.type === 'checkpoint_created') {
      setCheckpoints((prev) => [ev.checkpoint, ...prev.filter((c) => c.checkpointId !== ev.checkpoint.checkpointId)]);
    } else if (ev.type === 'compaction_done') {
      flushStreamDelta();
      clearSessionRunUsage(ctx.sid);
      for (const entry of buildLiveCompactionEntries({
        runId: effectiveRunId, parentId: nextParentId(), harnessMode: resolvedMode,
        trigger: ev.trigger, tokensBefore: ev.tokensBefore, tokensAfter: ev.tokensAfter,
        summary: ev.summary, compaction: ev.compaction, edits: ev.edits, seq: ++compactionSeq,
      })) pushEntry(entry);
      pushToast(getActiveStoreMessages(getLocale).toastContextCheckpointSaved);
    } else if (ev.type === 'approval_needed') {
      flushStreamDelta();
      const nextApproval: PendingRuntimeApproval = {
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
      };
      const tracker = approvalSnapshotRef?.current;
      const key = nativeApprovalKey(nextApproval);
      if (tracker && key) {
        stampApprovalSnapshotFence(tracker, { keys: [key] });
      }
      setPendingApprovals((prev) => upsertNativeApproval(prev, nextApproval));
    } else if (ev.type === 'approval_resolved') {
      const resolvedEvent = { ...ev, sessionId: ctx.sid, runId: effectiveRunId };
      const tracker = approvalSnapshotRef?.current;
      const eventKeys = [
        ev.approvalId ? nativeApprovalKey({ sessionId: ctx.sid, runId: effectiveRunId, id: ev.approvalId }) : '',
        ev.toolCallId ? nativeApprovalKey({ sessionId: ctx.sid, runId: effectiveRunId, id: ev.toolCallId }) : '',
      ].filter(Boolean);
      const fenceId = tracker ? stampApprovalSnapshotFence(tracker, { keys: eventKeys }) : undefined;
      setPendingApprovals((prev) => {
        if (tracker) {
          const matchedKeys: string[] = [];
          for (const [key, item] of Object.entries(prev)) {
            if (matchesApprovalResolvedEvent(item, resolvedEvent)) matchedKeys.push(key);
          }
          if (matchedKeys.length > 0) {
            stampApprovalSnapshotFence(tracker, { keys: matchedKeys }, fenceId);
          }
        }
        return removeNativeApprovalByResolvedEvent(prev, resolvedEvent);
      });
    } else if (ev.type === 'steer_applied') {
      if (ev.steerIds?.length) deps.onSteerApplied?.(ctx.sid, effectiveRunId, ev.steerIds);
      pushToast(getActiveStoreMessages(getLocale).toastSteerApplied);
    } else if (ev.type === 'mention_warning') {
      if (Array.isArray(ev.notices) && ev.notices.length > 0) {
        pushToast(ev.notices.slice(0, 2).join(' · '));
      }
    } else if (ev.type === 'dag_update') {
      updateRun((p) => ({ ...p, liveDagNodes: ev.nodes }));
    } else if (ev.type === 'run_done') {
      resetToolSummaries();
      flushStreamDelta();
      resolvedModel = ev.resolvedModel || resolvedModel;
      if (!accText && ev.finalText) accText = ev.finalText;
      const price = resolveRunPrice(resolvedModel);
      recordSessionRunUsage(ctx.sid, { ...ev, ...(price ? { price } : {}) });
    } else if (ev.type === 'run_error') {
      resetToolSummaries();
      flushStreamDelta();
      if (ev.usage) {
        const price = resolveRunPrice(resolvedModel);
        recordSessionRunUsage(ctx.sid, {
          turnsExecuted: Math.max(1, ev.turn),
          usage: ev.usage,
          ...(ev.lastTurnUsage ? { lastTurnUsage: ev.lastTurnUsage } : {}),
          ...(price ? { price } : {}),
        });
      }
      if (streamingRunRef.current?.sessionId === ctx.sid && streamingRunRef.current.activeTools.some((t) => t.status === 'running')) {
        updateRun((p) => ({
          ...p,
          activeTools: p.activeTools.map((t) => (t.status === 'running' ? { ...t, status: 'failed' } : t)),
        }));
      }
      if (ev.aborted) {
        manualAbortedRef.current = true;
        return setLastRunAborted(true);
      }
      sawRunError = true;
      const code = classifyRunError({ code: ev.code, message: ev.message, statusCode: ev.statusCode });
      runErrorCode = code;
      const catalog = MESSAGES[getLocale ? getLocale() : resolveActiveLocale()];
      if (code === 'no_model') {
        pushToast(
          catalog.noModelErrorToast,
          onOpenModelSettings ? catalog.openModelSettingsAction : undefined,
          onOpenModelSettings,
        );
        if (!accText) accText = catalog.noModelErrorMessage;
      } else {
        const toastMsg = `${catalog.runErrorToastPrefix}${ev.message}`;
        if (onOpenModelSettings && isModelSettingsRecoverableError(code)) {
          pushToast(toastMsg, catalog.openModelSettingsAction, onOpenModelSettings);
        } else {
          pushToast(toastMsg);
        }
        if (!accText) accText = `${catalog.runErrorMessagePrefix}${ev.message}`;
      }
    }
  };

  return {
    handleEvent,
    pausePendingDelta,
    resyncFromSnapshot,
    cancelPendingDelta: () => {
      pausePendingDelta();
      if (liveEntriesRef.current === liveEntries) liveEntriesRef.current = [];
    },
    finalizeTail: () => {
      if (liveEntriesRef.current === liveEntries) liveEntriesRef.current = [];
      if (deltaRafId !== null) { window.cancelAnimationFrame(deltaRafId); deltaRafId = null; }
      resetToolSummaries();
      flushStreamDelta();
      if (!deletedSessionIdsRef.current.has(ctx.sid) && ctx.myEpoch === runEpochRef.current && (accText.trim() || accThinking.trim())) {
        const liveDag = streamingRunRef.current?.sessionId === ctx.sid ? streamingRunRef.current.liveDagNodes : undefined;
        const id = `${effectiveRunId}_assistant`;
        rekeyMessageAnchor(`local:${ctx.sid}`, effectiveRunId, id);
        pushEntry({
          id,
          parentId: nextParentId(),
          timestamp: new Date().toISOString(),
          kind: 'assistant',
          harnessMode: resolvedMode,
          modelId: resolvedModel,
          ...(accThinking ? { thinking: accThinking } : {}),
          ...(liveDag && liveDag.length > 0 ? { dagSnapshot: liveDag } : {}),
          ...(sawRunError ? { isError: true, ...(runErrorCode ? { errorCode: runErrorCode } : {}) } : {}),
          content: accText,
        });
      }
    },
    appendErrorTextIfEmpty: (msg: string, code?: RunErrorCode) => {
      sawRunError = true;
      runErrorCode = code ?? classifyRunError({ message: msg });
      if (!accText) accText = msg;
    },
    getState: () => ({ effectiveRunId, liveEntries, accTodos, mutatedStateTools, sawRunError, adoptedUserEntryId }),
  };
}
