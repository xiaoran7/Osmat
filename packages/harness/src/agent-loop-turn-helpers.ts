import type {
  DeclarativeMemoryStorePort,
  ExtendedHostToolHandlers,
  HarnessDecision,
  LiveAgentLoopOptions,
  PermissionPolicy,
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
import {
  evaluateToolApprovalRequirement,
  resolveEffectiveLeafId,
  validateToolCallArguments,
} from './agent-loop-helpers.js';
import { buildHarnessToolSchemas, dispatchWorkspaceOrCodemodeTool, stableJson } from './agent-tools.js';
import { verifyClaimReceipt } from './omo-guards.js';
import { buildPiSystemDelta, sessionBranch } from './pi-sovereign.js';
import { buildToolSearchSchema } from './production-tool-schemas.js';
import { rankDeferredTools } from './tool-search.js';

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
  lastCallName: string;
  lastCallSig: string | null;
  lastCallInput: unknown;
  consecutiveRepeats: number;
  decision: HarnessDecision;
  permissionPolicy: PermissionPolicy;
  sessionAllowedTools: Set<string>;
}

// Simulate the serial guards without advancing the actual repeat counter.
export function readonlySegmentEnd(
  params: PrefetchGuardParams,
  eligible: (call: WireToolCall) => boolean,
  limit = params.toolCalls.length,
): number {
  const { callIdx, toolCalls, toolSchemaMap, permissionPolicy, sessionAllowedTools } = params;
  if (callIdx + 1 >= toolCalls.length || !eligible(toolCalls[callIdx]!)) return callIdx;
  let simLastName = params.lastCallName;
  let simLastSig = params.lastCallSig ?? (simLastName ? `${simLastName}:${stableJson(params.lastCallInput)}` : null);
  let simRepeats = params.consecutiveRepeats;
  let segEnd = callIdx;
  while (segEnd < Math.min(limit, toolCalls.length)) {
    const cand = toolCalls[segEnd]!;
    if (
      cand.parseError ||
      !toolSchemaMap.has(cand.name) ||
      !eligible(cand) ||
      validateToolCallArguments(cand, toolSchemaMap.get(cand.name)) ||
      evaluateToolApprovalRequirement({ call: cand, policy: permissionPolicy, sessionAllowedTools })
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

export function skipRemainingBatchToolCalls(params: {
  toolCalls: readonly WireToolCall[];
  fromIndex: number;
  reason: string;
  isError: boolean;
  prefetchedByIndex: PrefetchedToolMap;
  prefetchedSubagents: PrefetchedSubagentMap;
  emitToolExchange: (call: WireToolCall, status: 'blocked', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'blocked', isError: boolean, content: string, startedMs: number) => void;
}): void {
  const { toolCalls, fromIndex, reason, isError, prefetchedByIndex, prefetchedSubagents, emitToolExchange, emitToolEnd } = params;
  const baseReason = reason.replace(/\]$/, '');
  for (let remIdx = fromIndex + 1; remIdx < toolCalls.length; remIdx += 1) {
    const skipped = toolCalls[remIdx]!;
    const prefetchedStartMs = prefetchedByIndex.get(remIdx)?.startedMs ?? prefetchedSubagents.get(remIdx)?.startedMs;
    const suffix = prefetchedStartMs !== undefined ? 'prefetched branch cancelled in-flight' : 'never started';
    const detail = `${baseReason} (${suffix})]`;
    emitToolExchange(skipped, 'blocked', detail, isError);
    emitToolEnd(skipped, 'blocked', isError, detail, prefetchedStartMs ?? Date.now());
  }
}

export interface PostTurnGuardState {
  lastReceiptNudgeKey: string | null;
  activeRunTodosUpdated: boolean;
  todoContinuationNudgesUsed: number;
  lastIncompleteTodoCount: number;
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

  return false;
}

export function initializeLoopToolSurface(params: {
  options: Pick<LiveAgentLoopOptions, 'tieredTools' | 'extraTools' | 'extraToolExecutor' | 'priorEntries' | 'activeLeafId'>;
  decision: HarnessDecision;
  surface: 'desktop' | 'android';
  adbConnected: boolean;
  subagentDepth: number;
  readonlySubagent: boolean;
}): {
  activeTools: WireToolSchema[];
  deferredToolPool: WireToolSchema[];
  toolSchemaMap: Map<string, WireToolSchema>;
  extraToolNames: Set<string>;
  extraToolAliases: Map<string, string>;
  hasCatchAllExtraExecutor: boolean;
} {
  const { options, decision, surface, adbConnected, subagentDepth, readonlySubagent } = params;
  const tiered = options.tieredTools ?? decision.resolvedMode === 'pi-sovereign';
  const baseTools = buildHarnessToolSchemas(decision, {
    tiered, surface, adbConnected, subagentDepth, readonlyOnly: readonlySubagent,
  });
  const rawFullSurfaceTools = tiered && !readonlySubagent
    ? buildHarnessToolSchemas(decision, { surface, adbConnected, subagentDepth })
    : [];
  const fullSurfaceTools = surface === 'android'
    ? rawFullSurfaceTools.filter((s) => s.name !== 'desktop_inspect' && s.name !== 'desktop_act')
    : rawFullSurfaceTools;
  const deferredToolPool: WireToolSchema[] = fullSurfaceTools.filter(
    (s) => !baseTools.some((bt) => bt.name === s.name),
  );
  const builtInNames = new Set([...baseTools, ...deferredToolPool].map((tool) => tool.name));
  builtInNames.add('tool_search');
  const usedNames = new Set<string>(builtInNames);
  const extraResolved: WireToolSchema[] = [];
  const extraToolAliases = new Map<string, string>();
  if (options.extraTools?.length && !readonlySubagent) {
    for (const tool of options.extraTools) {
      if (!usedNames.has(tool.name)) {
        usedNames.add(tool.name);
        extraResolved.push(tool);
        continue;
      }
      let exposedName = `extra__${tool.name}`;
      let suffix = 2;
      while (usedNames.has(exposedName)) {
        exposedName = `extra__${tool.name}__${suffix}`;
        suffix += 1;
      }
      usedNames.add(exposedName);
      extraToolAliases.set(exposedName, tool.name);
      extraResolved.push({ ...tool, name: exposedName });
    }
  }
  const activeTools: WireToolSchema[] = [...baseTools];
  if (tiered && decision.resolvedMode === 'pi-sovereign') deferredToolPool.push(...extraResolved);
  else activeTools.push(...extraResolved);
  if (deferredToolPool.length > 0 && !activeTools.some((t) => t.name === 'tool_search')) {
    activeTools.push(buildToolSearchSchema());
  }
  const toolSchemaMap = new Map<string, WireToolSchema>(activeTools.map((t) => [t.name, t]));
  // The session cache can point at a sibling branch. Replay the actual discoveries, even before a checkpoint.
  if (options.priorEntries?.length && deferredToolPool.length && decision.resolvedMode === 'pi-sovereign') {
    const available = new Map(deferredToolPool.map(tool => [tool.name, tool]));
    const restore = (name: string) => {
      const schema = available.get(name);
      if (!schema || toolSchemaMap.has(name)) return;
      activeTools.push(schema);
      toolSchemaMap.set(name, schema);
    };
    const leaf = resolveEffectiveLeafId(options.priorEntries, options.activeLeafId);
    for (const entry of sessionBranch(options.priorEntries, leaf)) {
      if (entry.kind !== 'tool_result' || entry.harnessMode !== 'pi-sovereign' || !entry.toolName || entry.toolStatus === 'blocked') continue;
      if (entry.toolName !== 'tool_search') {
        restore(entry.toolName);
        continue;
      }
      if (entry.isError || !entry.content) continue;
      try {
        const result = JSON.parse(entry.content);
        if (Array.isArray(result?.activated)) for (const tool of result.activated) restore(tool?.name);
      } catch { /* A truncated result cannot establish which tools were found. */ }
    }
  }
  const extraToolNames = new Set(extraResolved.map(t => t.name));
  const hasCatchAllExtraExecutor = Boolean(options.extraToolExecutor && !options.extraTools?.length && !readonlySubagent);
  return { activeTools, deferredToolPool, toolSchemaMap, extraToolNames, extraToolAliases, hasCatchAllExtraExecutor };
}

export function executeProgressiveToolSearch(params: {
  call: WireToolCall;
  deferredToolPool: readonly WireToolSchema[];
  activeTools: WireToolSchema[];
  toolSchemaMap: Map<string, WireToolSchema>;
  nextSections: Record<string, string>;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  limit?: number;
}): string {
  const { call, deferredToolPool, activeTools, toolSchemaMap, nextSections, appendEntry } = params;
  const q = String(call.input.query ?? '').trim().toLowerCase();
  const prevNames = activeTools.map((t) => t.name);
  const matched = rankDeferredTools(deferredToolPool, toolSchemaMap, q, params.limit);
  for (const schema of matched) {
    activeTools.push(schema);
    toolSchemaMap.set(schema.name, schema);
  }
  const addedNames = matched.map((s) => s.name);
  if (addedNames.length > 0) {
    appendEntry({
      kind: 'system_delta',
      title: `Activated Deferred Tools (${addedNames.join(', ')})`,
      systemDelta: buildPiSystemDelta(nextSections, nextSections, prevNames, activeTools.map((t) => t.name)),
      content: `Progressively activated tools: ${addedNames.join(', ')}`,
    });
  }
  return JSON.stringify({
    ok: true,
    query: q,
    activated: matched.map((s) => ({ name: s.name, description: s.description.slice(0, 140) })),
    remainingDeferred: deferredToolPool.filter((s) => !toolSchemaMap.has(s.name)).map((s) => s.name),
  });
}

export function maybeAutoActivateDeferredTool(params: {
  callName: string;
  toolSchemaMap: Map<string, WireToolSchema>;
  deferredToolPool: readonly WireToolSchema[];
  activeTools: WireToolSchema[];
  nextSections: Record<string, string>;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
}): void {
  if (params.toolSchemaMap.has(params.callName) || params.deferredToolPool.length === 0) return;
  const deferredSchema = params.deferredToolPool.find((s) => s.name === params.callName);
  if (!deferredSchema) return;
  const prevNames = params.activeTools.map((t) => t.name);
  params.activeTools.push(deferredSchema);
  params.toolSchemaMap.set(deferredSchema.name, deferredSchema);
  params.appendEntry({
    kind: 'system_delta',
    title: `Auto-Activated Deferred Tool (${deferredSchema.name})`,
    systemDelta: buildPiSystemDelta(params.nextSections, params.nextSections, prevNames, params.activeTools.map((t) => t.name)),
    content: `Auto-activated deferred tool on direct call: ${deferredSchema.name}`,
  });
}

export async function enforcePreToolApprovalGate(params: {
  call: WireToolCall;
  options: LiveAgentLoopOptions;
  permissionPolicy: PermissionPolicy;
  sessionAllowedTools: Set<string>;
  signal?: AbortSignal;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  emitToolExchange: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', isError: boolean, content: string) => void;
}): Promise<'proceed' | 'blocked' | 'aborted'> {
  if (!params.options.awaitToolApproval) return 'proceed';
  const approvalReq = evaluateToolApprovalRequirement({
    call: params.call,
    policy: params.permissionPolicy,
    sessionAllowedTools: params.sessionAllowedTools,
  });
  if (!approvalReq) return 'proceed';
  const decisionRes = await params.options.awaitToolApproval({
    toolCallId: params.call.id,
    toolName: params.call.name,
    input: params.call.input,
    ...approvalReq,
  });
  if (params.signal?.aborted) return 'aborted';
  if (!decisionRes.approved) {
    const deniedMsg = `[USER_DENIED_APPROVAL] ${decisionRes.reason || `User declined "${params.call.name}". Adjust your approach or ask the user how to proceed.`}`;
    params.appendEntry({
      kind: 'approval_gate',
      title: `Approval Denied (${params.call.name})`,
      toolCallId: params.call.id,
      toolName: params.call.name,
      toolStatus: 'blocked',
      content: deniedMsg,
    });
    params.emitToolExchange(params.call, 'blocked', deniedMsg, true);
    params.emitToolEnd(params.call, 'blocked', true, deniedMsg);
    return 'blocked';
  }
  if (decisionRes.allowInSession) {
    params.sessionAllowedTools.add(params.call.name);
    params.options.onAllowToolInSession?.(params.call.name);
  }
  return 'proceed';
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
  signal?: AbortSignal;
  readTokensByPath?: Map<string, string>;
  lastKnownContentByPath?: Map<string, string>;
  emitToolExchange: (call: WireToolCall, status: 'completed' | 'failed', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'failed', isError: boolean, content: string) => void;
}): Promise<boolean> {
  try {
    const extraRes = await params.executor(params.call, params.signal ? { signal: params.signal } : undefined);
    if (extraRes !== null) {
      const st: 'completed' | 'failed' = extraRes.ok ? 'completed' : 'failed';
      params.emitToolExchange(params.call, st, extraRes.content, extraRes.isError ?? !extraRes.ok);
      params.emitToolEnd(params.call, st, extraRes.isError ?? !extraRes.ok, extraRes.content);
      return true;
    }
    const errText = `Extra tool "${params.call.name}" returned no handler result.`;
    params.emitToolExchange(params.call, 'failed', errText, true);
    params.emitToolEnd(params.call, 'failed', true, errText);
    return false;
  } catch (extraErr) {
    const errText = `Extra tool execution error (${params.call.name}): ${extraErr instanceof Error ? extraErr.message : String(extraErr)}`;
    params.emitToolExchange(params.call, 'failed', errText, true);
    params.emitToolEnd(params.call, 'failed', true, errText);
    return false;
  } finally {
    params.lastKnownContentByPath?.clear();
    params.readTokensByPath?.clear();
  }
}

export async function handlePostToolApprovalPause(params: {
  pauseForApproval: { code: string; reason: string };
  call: WireToolCall;
  turn: number;
  sessionId: string;
  options: LiveAgentLoopOptions;
  signal?: AbortSignal;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  deferredPostToolNotes: string[];
}): Promise<'aborted' | 'paused' | 'resumed'> {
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
    const decisionRes = await options.awaitToolApproval({
      toolCallId: call.id, toolName: call.name, input: call.input,
      code: pauseForApproval.code, reason: pauseForApproval.reason, risk: 'critical',
    });
    if (signal?.aborted) return 'aborted';
    if (!decisionRes.approved) return 'paused';
    params.deferredPostToolNotes.push(`[APPROVAL_GRANTED] Owner confirmed "${pauseForApproval.code}". Continue safely.`);
    return 'resumed';
  }
  options.onLoopEvent?.({
    type: 'approval_needed', sessionId, turn, toolCallId: call.id, toolName: call.name,
    code: pauseForApproval.code, reason: pauseForApproval.reason,
  });
  return 'paused';
}
