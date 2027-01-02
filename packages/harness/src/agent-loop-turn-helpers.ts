import type {
  AutoApproveSettings,
  DeclarativeMemoryStorePort,
  ExtendedHostToolHandlers,
  FileCheckpointRecord,
  HarnessDecision,
  LiveAgentLoopOptions,
  PermissionPolicy,
  RunStreamSseEvent,
  SessionTreeEntry,
  SkillsRegistryPort,
  TodoChecklistItem,
  WireConversationMessage,
  WireTokenUsage,
  WireToolCall,
  WireToolSchema,
  WorkspaceOperations,
} from '@osmat/protocol';
import { accumulateUsage } from './agent-context.js';
import type { PrefetchedSubagentMap } from './agent-loop-subagents.js';
import { evaluateToolApprovalRequirement, isReadonlyToolCall, resolveEffectiveSessionAllowedTools } from './agent-loop-approval.js';
import {
  resolveEffectiveLeafId,
  validateToolCallArguments,
} from './agent-loop-helpers.js';
import { formatApprovalErrorMessage, resolveToolSchemaForCall } from './agent-loop-tool-surface.js';
import { dispatchWorkspaceOrCodemodeTool, stableJson } from './agent-tools.js';
import { verifyClaimReceipt } from './omo-guards.js';
import { sessionBranch } from './pi-sovereign.js';
import { ANNOUNCED_STEP_NUDGE, announcesNextStep, MAX_ANNOUNCED_STEP_NUDGES } from './turn-continuation.js';

/**
 * Osmat Agent Loop Turn Helpers (`agent-loop-turn-helpers.ts`).
 * Extracted from `agent-loop.ts` for strict single-file hygiene:
 * - Concurrent read-only tool prefetch segment planner
 * - Post-turn completion guards (`claim-receipt-verifier`, `boulder-todo-continuation`)
 * Author: Tanner
 */

export const CONCURRENT_READONLY_TOOLS = new Set([
  'read_file', 'glob_files', 'grep_search', 'code_outline', 'symbol_search',
  'list_files', 'web_fetch', 'web_search', 'skill_view', 'desktop_inspect',
]);

export type PrefetchedToolOutcome =
  | { ok: true; outcome: Awaited<ReturnType<typeof dispatchWorkspaceOrCodemodeTool>> }
  | { ok: false; error: unknown };

export interface PrefetchedToolEntry {
  startedMs: number;
  stagedReadTokens: Map<string, string>;
  stagedLastKnown: Map<string, string>;
  stagedLastKnownDeletes: Set<string>;
  promise: Promise<PrefetchedToolOutcome>;
}

export type PrefetchedToolMap = Map<number, PrefetchedToolEntry>;

export interface PrefetchGuardParams {
  callIdx: number;
  toolCalls: readonly WireToolCall[];
  toolSchemaMap: ReadonlyMap<string, WireToolSchema>;
  deferredToolPool?: readonly WireToolSchema[];
  lastCallName: string;
  lastCallSig: string | null;
  lastCallInput: unknown;
  consecutiveRepeats: number;
  decision: HarnessDecision;
  permissionPolicy: PermissionPolicy;
  autoApprove?: AutoApproveSettings;
  sessionAllowedTools: Set<string>;
  getSessionAllowedTools?: () => readonly string[] | ReadonlySet<string>;
}

// Simulate the serial guards without advancing the actual repeat counter.
export function readonlySegmentEnd(
  params: PrefetchGuardParams,
  eligible: (call: WireToolCall) => boolean,
  limit = params.toolCalls.length,
): number {
  const { callIdx, toolCalls, toolSchemaMap, permissionPolicy, autoApprove, sessionAllowedTools, getSessionAllowedTools } = params;
  const effectiveSessionAllowedTools = resolveEffectiveSessionAllowedTools(sessionAllowedTools, getSessionAllowedTools);
  const deferredToolPool = params.deferredToolPool ?? [];
  if (callIdx + 1 >= toolCalls.length || !eligible(toolCalls[callIdx]!)) return callIdx;
  let simLastName = params.lastCallName;
  let simLastSig = params.lastCallSig ?? (simLastName ? `${simLastName}:${stableJson(params.lastCallInput)}` : null);
  let simRepeats = params.consecutiveRepeats;
  let segEnd = callIdx;
  while (segEnd < Math.min(limit, toolCalls.length)) {
    const cand = toolCalls[segEnd]!;
    const candSchema = resolveToolSchemaForCall(cand.name, toolSchemaMap, deferredToolPool);
    if (
      cand.parseError ||
      !candSchema ||
      !eligible(cand) ||
      (permissionPolicy === 'plan' && !isReadonlyToolCall(cand)) ||
      validateToolCallArguments(cand, candSchema) ||
      evaluateToolApprovalRequirement({ call: cand, policy: permissionPolicy, autoApprove, sessionAllowedTools: effectiveSessionAllowedTools })
    ) {
      break;
    }
    const candSig = `${cand.name}:${stableJson(cand.input)}`;
    const nextRep = cand.name === simLastName && candSig === simLastSig ? simRepeats + 1 : 1;
    if (nextRep >= resolveRepeatCallBlockThreshold(cand) && params.decision.enabledGuards.includes('repeat-call-circuit-breaker')) break;
    simLastName = cand.name;
    simLastSig = candSig;
    simRepeats = nextRep;
    segEnd += 1;
  }

  return segEnd;
}

export function planConcurrentReadonlyPrefetch(params: PrefetchGuardParams & {
  prefetchedByIndex: PrefetchedToolMap;
  hasCatchAllExtraExecutor: boolean;
  extraToolNames: ReadonlySet<string>;
  workspace: WorkspaceOperations;
  codemodeRunner: LiveAgentLoopOptions['codemodeRunner'];
  readTokensByPath: Map<string, string>;
  lastKnownContentByPath: Map<string, string>;
  sessionId: string;
  nextCheckpointId: () => string;
  hostHandlers: ExtendedHostToolHandlers;
  memoryStore: DeclarativeMemoryStorePort;
  skillsRegistry: SkillsRegistryPort;
  signal?: AbortSignal;
}): void {
  const { callIdx, toolCalls, prefetchedByIndex, hasCatchAllExtraExecutor, extraToolNames } = params;
  if (prefetchedByIndex.has(callIdx) || hasCatchAllExtraExecutor) return;
  const segEnd = readonlySegmentEnd(params,
    call => !extraToolNames.has(call.name) && CONCURRENT_READONLY_TOOLS.has(call.name));

  if (segEnd - callIdx >= 2) {
    for (let k = callIdx; k < segEnd && !params.signal?.aborted; k += 1) {
      const batchCall = toolCalls[k]!;
      const stagedReadTokens = new Map<string, string>();
      const stagedLastKnown = new Map<string, string>();
      const stagedLastKnownDeletes = new Set<string>();
      const rawSet = stagedLastKnown.set.bind(stagedLastKnown);
      const rawDelete = stagedLastKnown.delete.bind(stagedLastKnown);
      stagedLastKnown.set = (key, value) => {
        stagedLastKnownDeletes.delete(key);
        return rawSet(key, value);
      };
      stagedLastKnown.delete = (key) => {
        stagedLastKnownDeletes.add(key);
        return rawDelete(key);
      };
      prefetchedByIndex.set(k, {
        startedMs: Date.now(),
        stagedReadTokens,
        stagedLastKnown,
        stagedLastKnownDeletes,
        promise: dispatchWorkspaceOrCodemodeTool({
          call: batchCall,
          decision: params.decision,
          workspace: params.workspace,
          codemodeRunner: params.codemodeRunner,
          readTokensByPath: stagedReadTokens,
          lastKnownContentByPath: stagedLastKnown,
          sessionId: params.sessionId,
          nextCheckpointId: params.nextCheckpointId,
          hostHandlers: params.hostHandlers,
          memoryStore: params.memoryStore,
          skillsRegistry: params.skillsRegistry,
          signal: params.signal,
        }).then(
          (outcome): PrefetchedToolOutcome => ({ ok: true, outcome }),
          (error): PrefetchedToolOutcome => ({ ok: false, error }),
        ),
      });
    }
  }
}

export const DEFAULT_PREFETCH_DRAIN_TIMEOUT_MS = 250;

/**
 * Bounded isomorphic drain for unconsumed prefetched read-only tools and subagents.
 * Awaits unsettled promises up to `timeoutMs`, reconciles token usage and modified paths
 * from settled unconsumed subagents without double-counting, and clears timers cleanly.
 */
export async function drainPrefetchedBatch(params: {
  prefetchedByIndex: PrefetchedToolMap;
  prefetchedSubagents: PrefetchedSubagentMap;
  consumedToolIndices: ReadonlySet<number>;
  consumedSubagentIndices: ReadonlySet<number>;
  totalUsage: WireTokenUsage;
  recordModified: (path: string) => void;
  timeoutMs?: number;
}): Promise<void> {
  const {
    prefetchedByIndex,
    prefetchedSubagents,
    consumedToolIndices,
    consumedSubagentIndices,
    totalUsage,
    recordModified,
    timeoutMs = DEFAULT_PREFETCH_DRAIN_TIMEOUT_MS,
  } = params;

  let drained = false;
  const pending: Array<Promise<void>> = [];

  for (const [idx, entry] of prefetchedByIndex) {
    if (consumedToolIndices.has(idx)) continue;
    pending.push(entry.promise.then(() => undefined, () => undefined));
  }

  for (const [idx, entry] of prefetchedSubagents) {
    if (consumedSubagentIndices.has(idx)) continue;
    pending.push(
      entry.promise.then(
        (outcome) => {
          if (drained || !outcome.subResult) return;
          accumulateUsage(totalUsage, outcome.subResult.totalUsage);
          for (const p of outcome.subResult.workspaceFilesModified) recordModified(p);
        },
        () => undefined,
      ),
    );
  }

  if (pending.length === 0) return;

  const boundedMs = Math.max(0, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundedMs);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
          timer.unref();
        }
      }),
    ]);
  } finally {
    drained = true;
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function consumePrefetchedToolEntry(params: {
  entry: PrefetchedToolEntry;
  callIdx: number;
  consumedToolIndices: Set<number>;
  readTokensByPath: Map<string, string>;
  lastKnownContentByPath: Map<string, string>;
}): Promise<Awaited<ReturnType<typeof dispatchWorkspaceOrCodemodeTool>>> {
  params.consumedToolIndices.add(params.callIdx);
  const prefetchedRes = await params.entry.promise;
  if (!prefetchedRes.ok) throw prefetchedRes.error;
  for (const [k, v] of params.entry.stagedReadTokens) params.readTokensByPath.set(k, v);
  for (const k of params.entry.stagedLastKnownDeletes) params.lastKnownContentByPath.delete(k);
  for (const [k, v] of params.entry.stagedLastKnown) params.lastKnownContentByPath.set(k, v);
  return prefetchedRes.outcome;
}

export function emitToolStartForLoop(params: {
  sessionId: string;
  turn: number;
  call: WireToolCall;
  allocateEntryId: () => string;
  pendingCallEntryIds: Map<string, string>;
  onLoopEvent?: LiveAgentLoopOptions['onLoopEvent'];
}): string {
  const entryId = params.allocateEntryId();
  params.pendingCallEntryIds.set(params.call.id, entryId);
  params.onLoopEvent?.({
    type: 'tool_start',
    sessionId: params.sessionId,
    turn: params.turn,
    entryId,
    toolCallId: params.call.id,
    toolName: params.call.name,
    input: params.call.input,
  });
  return entryId;
}

export function skipRemainingBatchToolCalls(params: {
  toolCalls: readonly WireToolCall[];
  fromIndex: number;
  reason: string;
  isError: boolean;
  prefetchedByIndex: PrefetchedToolMap;
  prefetchedSubagents: PrefetchedSubagentMap;
  emitToolStart: (call: WireToolCall) => void;
  emitToolExchange: (call: WireToolCall, status: 'blocked', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'blocked', isError: boolean, content: string, startedMs: number) => void;
}): void {
  const { toolCalls, fromIndex, reason, isError, prefetchedByIndex, prefetchedSubagents, emitToolStart, emitToolExchange, emitToolEnd } = params;
  const baseReason = reason.replace(/\]$/, '');
  for (let remIdx = fromIndex + 1; remIdx < toolCalls.length; remIdx += 1) {
    const skipped = toolCalls[remIdx]!;
    const prefetchedStartMs = prefetchedByIndex.get(remIdx)?.startedMs ?? prefetchedSubagents.get(remIdx)?.startedMs;
    const suffix = prefetchedStartMs !== undefined ? 'prefetched branch cancelled in-flight' : 'never started';
    const detail = `${baseReason} (${suffix})]`;
    emitToolStart(skipped);
    emitToolExchange(skipped, 'blocked', detail, isError);
    emitToolEnd(skipped, 'blocked', isError, detail, prefetchedStartMs ?? Date.now());
  }
}

export function rejectTruncatedToolCalls(params: {
  toolCalls: readonly WireToolCall[];
  rejectMsg: string;
  emitToolStart: (call: WireToolCall) => void;
  emitToolExchange: (call: WireToolCall, status: 'blocked', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'blocked', isError: boolean, content: string, startedMs: number) => void;
}): void {
  const { toolCalls, rejectMsg, emitToolStart, emitToolExchange, emitToolEnd } = params;
  for (const call of toolCalls) {
    const startedMs = Date.now();
    emitToolStart(call);
    emitToolExchange(call, 'blocked', rejectMsg, true);
    emitToolEnd(call, 'blocked', true, rejectMsg, startedMs);
  }
}

export interface PostTurnGuardState {
  lastReceiptNudgeKey: string | null;
  activeRunTodosUpdated: boolean;
  todoContinuationNudgesUsed: number;
  lastIncompleteTodoCount: number;
  announcedStepNudgesUsed: number;
}

export function evaluatePostTurnCompletionGuards(params: {
  decision: HarnessDecision;
  turn: number;
  maxTurns: number;
  turnText: string;
  entries: SessionTreeEntry[];
  activeLeafId?: string | null;
  assistantEntry: SessionTreeEntry;
  workspaceFilesModified: string[];
  todos: TodoChecklistItem[];
  state: PostTurnGuardState;
  recordGuard: (guardId: string) => void;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  messages: WireConversationMessage[];
}): boolean {
  const { decision, turn, maxTurns, turnText, entries, activeLeafId, assistantEntry, workspaceFilesModified, todos, state, recordGuard, appendEntry, messages } = params;

  if (decision.enabledGuards.includes('claim-receipt-verifier')) {
    const leafId = resolveEffectiveLeafId(entries, activeLeafId);
    const branchEntries = leafId === null ? [] : sessionBranch(entries, leafId);
    const receipt = verifyClaimReceipt(turnText, branchEntries);
    assistantEntry.receiptCheck = receipt;
    const receiptNudgeKey = receipt.lastEditEntryId ?? 'no-edit';
    if (state.lastReceiptNudgeKey !== receiptNudgeKey && receipt.claimDetected && !receipt.passed && turn < maxTurns) {
      state.lastReceiptNudgeKey = receiptNudgeKey;
      recordGuard('claim-receipt-verifier');
      const modifiedFilesNote = workspaceFilesModified.length > 0
        ? ` Modified files: ${workspaceFilesModified.join(', ')}.`
        : '';
      const nudge = `[GUARD:claim-receipt-verifier] ${receipt.message}${modifiedFilesNote} Run a passing verification command before concluding.`;
      appendEntry({ kind: 'user', title: 'Claim-Receipt Verification Gate', content: nudge, toolStatus: 'blocked', receiptCheck: receipt });
      messages.push({ role: 'user', content: nudge });
      return true;
    }
  }

  if (decision.enabledGuards.includes('boulder-todo-continuation') && turn < maxTurns) {
    const remaining = todos.filter((t) => t.status === 'pending' || t.status === 'in_progress');
    const hasActiveScope = state.activeRunTodosUpdated || remaining.some((t) => t.status === 'in_progress');
    const madeProgress = state.lastIncompleteTodoCount >= 0 && remaining.length < state.lastIncompleteTodoCount;
    if (madeProgress) state.todoContinuationNudgesUsed = 0;
    if (hasActiveScope && remaining.length > 0 && state.todoContinuationNudgesUsed < 2) {
      state.todoContinuationNudgesUsed += 1;
      state.lastIncompleteTodoCount = remaining.length;
      recordGuard('boulder-todo-continuation');
      const nudge = `[GUARD:boulder-todo-continuation] Unfinished checklist items remain (${remaining.map((t) => `${t.id}: ${t.title}`).join('; ')}). Complete them and update todo_write, or clearly explain any blocker.`;
      appendEntry({ kind: 'user', title: 'Todo Continuation Gate', content: nudge, toolStatus: 'blocked' });
      messages.push({ role: 'user', content: nudge });
      return true;
    }
  }

  if (
    decision.enabledGuards.includes('announced-step-continuation') && turn < maxTurns &&
    state.announcedStepNudgesUsed < MAX_ANNOUNCED_STEP_NUDGES && announcesNextStep(turnText)
  ) {
    state.announcedStepNudgesUsed += 1;
    recordGuard('announced-step-continuation');
    appendEntry({ kind: 'user', title: 'Announced Step Gate', content: ANNOUNCED_STEP_NUDGE, toolStatus: 'blocked' });
    messages.push({ role: 'user', content: ANNOUNCED_STEP_NUDGE });
    return true;
  }

  return false;
}

export const DEFAULT_REPEAT_CALL_BLOCK_THRESHOLD = 3;
export const READ_SESSION_POLL_REPEAT_BLOCK_THRESHOLD = 9;

export function resolveRepeatCallBlockThreshold(call: {
  name: string;
  input: Record<string, unknown>;
}): number {
  if (call.name === 'pc_control' && String(call.input.action ?? '').trim() === 'read_session') {
    return READ_SESSION_POLL_REPEAT_BLOCK_THRESHOLD;
  }
  return DEFAULT_REPEAT_CALL_BLOCK_THRESHOLD;
}

export function evaluateRepeatCallStep(params: {
  call: { name: string; input: Record<string, unknown>; inputJson?: string; parseError?: string };
  lastCallName: string;
  lastCallInput: unknown;
  lastCallSig: string | null;
  consecutiveRepeats: number;
  enabledGuards: readonly string[];
}): {
  lastCallSig: string | null;
  currentSig: string | null;
  candidateRepeats: number;
  blocked: boolean;
  blockedMessage?: string;
} {
  const { call, lastCallName, lastCallInput, consecutiveRepeats, enabledGuards } = params;
  let lastCallSig = params.lastCallSig;
  let currentSig: string | null = null;
  let isSameAsLast = false;
  if (call.parseError) {
    currentSig = `${call.name}:parseError:${JSON.stringify(call.inputJson ?? '')}:${JSON.stringify(call.parseError)}`;
    if (call.name === lastCallName) {
      if (lastCallSig === null) lastCallSig = `${lastCallName}:${stableJson(lastCallInput)}`;
      isSameAsLast = currentSig === lastCallSig;
    }
  } else if (call.name === lastCallName) {
    if (lastCallSig === null) lastCallSig = `${lastCallName}:${stableJson(lastCallInput)}`;
    currentSig = `${call.name}:${stableJson(call.input)}`;
    isSameAsLast = currentSig === lastCallSig;
  }
  const candidateRepeats = isSameAsLast ? consecutiveRepeats + 1 : 1;
  const blockThreshold = resolveRepeatCallBlockThreshold(call);
  const blocked = candidateRepeats >= blockThreshold && enabledGuards.includes('repeat-call-circuit-breaker');
  return {
    lastCallSig,
    currentSig,
    candidateRepeats,
    blocked,
    ...(blocked
      ? {
          blockedMessage: `[GUARD:repeat-call-circuit-breaker] Tool "${call.name}" repeated ${blockThreshold} consecutive times with identical arguments; execution blocked to break loop.`,
        }
      : {}),
  };
}

export async function executeExtraToolSafely(params: {
  call: WireToolCall;
  executor: NonNullable<LiveAgentLoopOptions['extraToolExecutor']>;
  allowFallthrough?: boolean;
  signal?: AbortSignal;
  readTokensByPath?: Map<string, string>;
  lastKnownContentByPath?: Map<string, string>;
  extraToolAliases?: ReadonlyMap<string, string>;
  emitToolExchange: (call: WireToolCall, status: 'completed' | 'failed', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'failed', isError: boolean, content: string) => void;
}): Promise<'handled' | 'failed' | 'fallthrough'> {
  let fellThrough = false;
  try {
    const extraRes = await params.executor(params.call, params.signal ? { signal: params.signal } : undefined);
    if (extraRes !== null) {
      const st: 'completed' | 'failed' = extraRes.ok ? 'completed' : 'failed';
      params.emitToolExchange(params.call, st, extraRes.content, extraRes.isError ?? !extraRes.ok);
      params.emitToolEnd(params.call, st, extraRes.isError ?? !extraRes.ok, extraRes.content);
      return 'handled';
    }
    if (params.allowFallthrough) {
      fellThrough = true;
      return 'fallthrough';
    }
    const errText = `Extra tool "${params.call.name}" returned no handler result.`;
    params.emitToolExchange(params.call, 'failed', errText, true);
    params.emitToolEnd(params.call, 'failed', true, errText);
    return 'failed';
  } catch (extraErr) {
    const errText = `Extra tool execution error (${params.call.name}): ${extraErr instanceof Error ? extraErr.message : String(extraErr)}`;
    params.emitToolExchange(params.call, 'failed', errText, true);
    params.emitToolEnd(params.call, 'failed', true, errText);
    return 'failed';
  } finally {
    if (!fellThrough && !isReadonlyToolCall(params.call, params.extraToolAliases)) {
      params.lastKnownContentByPath?.clear();
      params.readTokensByPath?.clear();
    }
  }
}

export type PostToolApprovalOutcome = 'aborted' | 'paused' | 'resumed' | { kind: 'error'; message: string };

export async function handlePostToolApprovalPause(params: {
  pauseForApproval: { code: string; reason: string };
  call: WireToolCall;
  turn: number;
  sessionId: string;
  options: LiveAgentLoopOptions;
  signal?: AbortSignal;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  deferredPostToolNotes: string[];
}): Promise<PostToolApprovalOutcome> {
  const { pauseForApproval, call, turn, sessionId, options, signal } = params;
  params.appendEntry({
    kind: 'approval_gate',
    title: `Approval Gate (${pauseForApproval.code})`,
    toolCallId: call.id,
    toolName: call.name,
    toolStatus: 'blocked',
    content: pauseForApproval.reason,
  });
  // CashierHardFence is a non-bypassable hard stop: always hand off to the physical display immediately.
  if (options.awaitToolApproval && !pauseForApproval.code.includes('CASHIER')) {
    try {
      const decisionRes = await options.awaitToolApproval({
        toolCallId: call.id, toolName: call.name, input: call.input,
        code: pauseForApproval.code, reason: pauseForApproval.reason, risk: 'critical',
      });
      if (signal?.aborted) return 'aborted';
      if (!decisionRes.approved) return 'paused';
      params.deferredPostToolNotes.push(`[APPROVAL_GRANTED] Owner confirmed "${pauseForApproval.code}". Continue safely.`);
      return 'resumed';
    } catch (err) {
      if (signal?.aborted) return 'aborted';
      return { kind: 'error', message: formatApprovalErrorMessage(call.name, err) };
    }
  }
  options.onLoopEvent?.({
    type: 'approval_needed', sessionId, turn, toolCallId: call.id, toolName: call.name,
    code: pauseForApproval.code, reason: pauseForApproval.reason,
  });
  return 'paused';
}

export function recordAssistantTurn(params: {
  turn: number;
  resolvedModel: string;
  turnRes: Pick<
    Awaited<ReturnType<LiveAgentLoopOptions['streamTurn']>>,
    'text' | 'thinking' | 'thinkingSignature' | 'redactedThinking' | 'thinkingBlocks' | 'toolCalls'
  >;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  messages: WireConversationMessage[];
}): SessionTreeEntry {
  const { turn, resolvedModel, turnRes, appendEntry, messages } = params;
  const optionalFields = {
    ...(turnRes.thinking ? { thinking: turnRes.thinking } : {}),
    ...(turnRes.thinkingSignature ? { thinkingSignature: turnRes.thinkingSignature } : {}),
    ...(turnRes.redactedThinking ? { redactedThinking: turnRes.redactedThinking } : {}),
    ...(turnRes.thinkingBlocks && turnRes.thinkingBlocks.length > 0 ? { thinkingBlocks: turnRes.thinkingBlocks } : {}),
    ...(turnRes.toolCalls.length > 0 ? { toolCalls: turnRes.toolCalls } : {}),
  };
  const assistantEntry = appendEntry({
    kind: 'assistant',
    title: `Turn #${turn} (${resolvedModel})`,
    content: turnRes.text,
    ...optionalFields,
    modelId: resolvedModel,
  });
  messages.push({
    role: 'assistant',
    content: turnRes.text,
    ...optionalFields,
  });
  return assistantEntry;
}

export function recordInterruptedAssistantTurn(params: {
  turn: number;
  resolvedModel: string;
  streamedText: string;
  turnRes: Pick<
    Awaited<ReturnType<LiveAgentLoopOptions['streamTurn']>>,
    'text' | 'thinking' | 'thinkingSignature' | 'redactedThinking' | 'thinkingBlocks'
  >;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  messages: WireConversationMessage[];
}): SessionTreeEntry | undefined {
  const { turn, resolvedModel, streamedText, turnRes, appendEntry, messages } = params;
  const content = streamedText || turnRes.text || '';
  const hasThinking = Boolean(
    turnRes.thinking?.trim() ||
    turnRes.thinkingSignature ||
    turnRes.redactedThinking ||
    (turnRes.thinkingBlocks && turnRes.thinkingBlocks.length > 0),
  );
  if (!content.trim() && !hasThinking) return undefined;
  const optionalFields = {
    ...(turnRes.thinking ? { thinking: turnRes.thinking } : {}),
    ...(turnRes.thinkingSignature ? { thinkingSignature: turnRes.thinkingSignature } : {}),
    ...(turnRes.redactedThinking ? { redactedThinking: turnRes.redactedThinking } : {}),
    ...(turnRes.thinkingBlocks && turnRes.thinkingBlocks.length > 0 ? { thinkingBlocks: turnRes.thinkingBlocks } : {}),
  };
  const entry = appendEntry({
    kind: 'assistant',
    title: `Turn #${turn} (interrupted)`,
    content,
    ...optionalFields,
    modelId: resolvedModel,
  });
  messages.push({
    role: 'assistant',
    content,
    ...optionalFields,
  });
  return entry;
}

export function createEntryIdAllocator(params: {
  sessionId: string;
  runTag: string;
  entries: readonly SessionTreeEntry[];
}): { allocateEntryId: () => string; nextCheckpointId: () => string } {
  const usedEntryIds = new Set(params.entries.map((entry) => entry.id));
  let seq = 0;
  let checkpointSeq = 0;
  return {
    allocateEntryId: () => {
      let candidateId: string;
      do {
        seq += 1;
        candidateId = `${params.sessionId}-${params.runTag}-e${String(seq).padStart(2, '0')}`;
      } while (usedEntryIds.has(candidateId));
      usedEntryIds.add(candidateId);
      return candidateId;
    },
    nextCheckpointId: () => `${params.sessionId}-${params.runTag}-cp-${String(++checkpointSeq).padStart(2, '0')}`,
  };
}

export function buildRunStartSseEvent(params: {
  runId?: string;
  sessionId: string;
  userEntryId: string;
  modelId: string;
  decision: HarnessDecision;
}): Extract<RunStreamSseEvent, { type: 'run_start' }> {
  return {
    type: 'run_start',
    ...(params.runId ? { runId: params.runId } : {}),
    sessionId: params.sessionId,
    userEntryId: params.userEntryId,
    modelId: params.modelId,
    resolvedMode: params.decision.resolvedMode,
    executionPlane: params.decision.executionPlane,
    timestamp: new Date().toISOString(),
  };
}

export function buildRunErrorSseEvent(params: {
  sessionId: string;
  turn: number;
  message: string;
  code?: string;
  aborted?: boolean;
  turnsExecuted: number;
  totalUsage: WireTokenUsage;
  lastTurnUsage?: WireTokenUsage;
  hasRecordedUsage: boolean;
}): Extract<RunStreamSseEvent, { type: 'run_error' }> {
  const { sessionId, turn, message, code, aborted, turnsExecuted, totalUsage, lastTurnUsage, hasRecordedUsage } = params;
  const includeUsage = turnsExecuted > 0 || hasRecordedUsage;
  return {
    type: 'run_error',
    sessionId,
    turn,
    message,
    ...(code ? { code } : {}),
    ...(aborted ? { aborted: true } : {}),
    ...(includeUsage ? { usage: totalUsage, ...(lastTurnUsage ? { lastTurnUsage } : {}) } : {}),
  };
}

export function buildToolEndSseEvent(params: {
  sessionId: string;
  turn: number;
  call: WireToolCall;
  status: 'completed' | 'blocked' | 'failed';
  isError: boolean;
  content: string;
  startedMs: number;
  recoverable?: boolean;
  meta?: { entryId: string; tokenEstimate?: number };
}): Extract<RunStreamSseEvent, { type: 'tool_end' }> {
  const { sessionId, turn, call, status, isError, content, startedMs, recoverable, meta } = params;
  return {
    type: 'tool_end',
    sessionId,
    turn,
    ...(meta
      ? {
          entryId: meta.entryId,
          ...(typeof meta.tokenEstimate === 'number' ? { tokenEstimate: meta.tokenEstimate } : {}),
        }
      : {}),
    toolCallId: call.id,
    toolName: call.name,
    status,
    isError,
    ...(recoverable !== undefined ? { recoverable } : {}),
    outputPreview: content.slice(0, 600),
    durationMs: Math.max(0, Date.now() - startedMs),
  };
}

export function recordOutcomeCheckpoints(params: {
  sessionId: string;
  outcome: Pick<Awaited<ReturnType<typeof dispatchWorkspaceOrCodemodeTool>>, 'checkpoint' | 'checkpoints'>;
  checkpoints: FileCheckpointRecord[];
  onLoopEvent?: LiveAgentLoopOptions['onLoopEvent'];
}): void {
  const { sessionId, outcome, checkpoints, onLoopEvent } = params;
  const list: FileCheckpointRecord[] = [];
  if (outcome.checkpoint) list.push(outcome.checkpoint);
  if (outcome.checkpoints?.length) list.push(...outcome.checkpoints);
  for (const cp of list) {
    checkpoints.push(cp);
    onLoopEvent?.({ type: 'checkpoint_created', sessionId, checkpoint: { ...cp, beforeContent: '', afterContent: '' } });
  }
}