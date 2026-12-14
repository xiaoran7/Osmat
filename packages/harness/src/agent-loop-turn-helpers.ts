import type {
  CompiledSystemPrompt,
  CompactionPayload,
  DeclarativeMemoryState,
  DeclarativeMemoryStorePort,
  ExtendedHostToolHandlers,
  HarnessDecision,
  LiveAgentLoopOptions,
  ModelDescriptor,
  PermissionPolicy,
  PromptCachePort,
  SessionTreeEntry,
  SkillDocument,
  SkillsRegistryPort,
  TodoChecklistItem,
  WireConversationMessage,
  WireToolCall,
  WireToolSchema,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  buildStructuredCompactionSummary,
  estimateTranscriptTokens,
  evaluateToolApprovalRequirement,
  findFirstKeptEntryId,
  isCachedPromptStillValid,
  resolveEffectiveLeafId,
  runCompressionCommitFence,
  validateToolCallArguments,
} from './agent-loop-helpers.js';
import { buildHarnessToolSchemas, dispatchWorkspaceOrCodemodeTool, stableJson } from './agent-tools.js';
import { verifyClaimReceipt } from './omo-guards.js';
import { buildPiSystemDelta, estimateEntryTokens, projectSessionBranch } from './pi-sovereign.js';
import { buildToolSearchSchema } from './production-tool-schemas.js';
import { compileThreeTierSystemPrompt } from './system-prompt-engine.js';

/**
 * Osmat Agent Loop Turn Helpers (`agent-loop-turn-helpers.ts`).
 * Extracted from `agent-loop.ts` for strict single-file hygiene:
 * - Concurrent read-only tool prefetch segment planner
 * - Post-turn completion guards (`claim-receipt-verifier`, `boulder-todo-continuation`)
 * - Compression commit fence tracker & folded context_edit / compaction entry builders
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
  promise: Promise<PrefetchedToolOutcome>;
}

export type PrefetchedToolMap = Map<number, PrefetchedToolEntry>;

export function planConcurrentReadonlyPrefetch(params: {
  callIdx: number;
  toolCalls: readonly WireToolCall[];
  prefetchedByIndex: PrefetchedToolMap;
  hasCatchAllExtraExecutor: boolean;
  extraToolNames: ReadonlySet<string>;
  toolSchemaMap: ReadonlyMap<string, WireToolSchema>;
  lastCallName: string;
  lastCallSig: string | null;
  lastCallInput: unknown;
  consecutiveRepeats: number;
  decision: HarnessDecision;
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
  const { callIdx, toolCalls, prefetchedByIndex, hasCatchAllExtraExecutor, extraToolNames, toolSchemaMap } = params;
  const call = toolCalls[callIdx];
  if (
    !call ||
    prefetchedByIndex.has(callIdx) ||
    hasCatchAllExtraExecutor ||
    extraToolNames.has(call.name) ||
    !toolSchemaMap.has(call.name) ||
    call.parseError ||
    !CONCURRENT_READONLY_TOOLS.has(call.name) ||
    validateToolCallArguments(call, toolSchemaMap.get(call.name))
  ) {
    return;
  }

  let simLastName = params.lastCallName;
  let simLastSig = params.lastCallSig ?? (simLastName ? `${simLastName}:${stableJson(params.lastCallInput)}` : null);
  let simRepeats = params.consecutiveRepeats;
  let segEnd = callIdx;
  while (segEnd < toolCalls.length) {
    const cand = toolCalls[segEnd]!;
    if (
      cand.parseError ||
      extraToolNames.has(cand.name) ||
      !toolSchemaMap.has(cand.name) ||
      !CONCURRENT_READONLY_TOOLS.has(cand.name) ||
      validateToolCallArguments(cand, toolSchemaMap.get(cand.name))
    ) {
      break;
    }
    const candSig = `${cand.name}:${stableJson(cand.input)}`;
    const nextRep = cand.name === simLastName && candSig === simLastSig ? simRepeats + 1 : 1;
    if (nextRep >= 3) break;
    simLastName = cand.name;
    simLastSig = candSig;
    simRepeats = nextRep;
    segEnd += 1;
  }

  if (segEnd - callIdx >= 2) {
    for (let k = callIdx; k < segEnd; k += 1) {
      const batchCall = toolCalls[k]!;
      const stagedReadTokens = new Map<string, string>();
      const stagedLastKnown = new Map<string, string>();
      prefetchedByIndex.set(k, {
        startedMs: Date.now(),
        stagedReadTokens,
        stagedLastKnown,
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

export interface PostTurnGuardState {
  receiptNudgeSent: boolean;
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
    const branchEntries = leafId === null ? [] : projectSessionBranch(entries, leafId).activeEntries;
    const receipt = verifyClaimReceipt(turnText, branchEntries);
    assistantEntry.receiptCheck = receipt;
    if (!state.receiptNudgeSent && receipt.claimDetected && !receipt.passed && turn < maxTurns) {
      state.receiptNudgeSent = true;
      recordGuard('claim-receipt-verifier');
      const nudge = workspaceFilesModified.length > 0
        ? `[GUARD:claim-receipt-verifier] Files were modified (${workspaceFilesModified.join(', ')}), but no verification command or readback ran after the last edit. Run a quick verification check before concluding.`
        : `[GUARD:claim-receipt-verifier] ${receipt.message} Run an actual verification command before claiming tests or checks passed.`;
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

export function runFenceAndTrackFoldedMessages(params: {
  systemBlocks: string[];
  messages: WireConversationMessage[];
  summary: string;
  signal?: AbortSignal;
  preserveRecentMessages?: number;
  aggressive?: boolean;
}): { committed: boolean; tokensBefore: number; tokensAfter: number; foldedToolCallIds: string[] } {
  const beforeContents = new Map<string, string>();
  for (const m of params.messages) {
    if (m.role === 'tool_result') beforeContents.set(m.toolCallId, m.content);
  }
  const fence = runCompressionCommitFence({
    systemBlocks: params.systemBlocks,
    messages: params.messages,
    summary: params.summary,
    signal: params.signal,
    preserveRecentMessages: params.preserveRecentMessages ?? 0,
    aggressive: params.aggressive,
  });
  const foldedToolCallIds: string[] = [];
  if (fence.committed) {
    for (const m of params.messages) {
      if (m.role === 'tool_result' && beforeContents.get(m.toolCallId) !== m.content) {
        foldedToolCallIds.push(m.toolCallId);
      }
    }
  }
  return {
    committed: fence.committed,
    tokensBefore: fence.tokensBefore,
    tokensAfter: fence.tokensAfter,
    foldedToolCallIds,
  };
}

function appendFoldedContextEditEntries(params: {
  foldedToolCallIds?: string[];
  entries: SessionTreeEntry[];
  summary: string;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
}): void {
  if (!params.foldedToolCallIds || params.foldedToolCallIds.length === 0) return;
  const shortFoldSummary = `[Folded by context_checkpoint: ${params.summary.slice(0, 140)}]`;
  const foldedSet = new Set(params.foldedToolCallIds);
  for (const existing of params.entries) {
    if (existing.kind === 'tool_result' && existing.toolCallId && foldedSet.has(existing.toolCallId)) {
      const prevTok = existing.tokenEstimate ?? estimateEntryTokens(existing);
      params.appendEntry({
        kind: 'context_edit',
        title: `Folded ${existing.toolName ?? 'tool_result'}`,
        contextEdit: {
          targetEntryId: existing.id,
          action: 'fold',
          foldedSummary: shortFoldSummary,
          savedTokens: Math.max(0, prevTok - 32),
        },
        tokenEstimate: 0,
      });
    }
  }
}

export function appendCompactionRecordEntries(params: {
  trigger: CompactionPayload['trigger'];
  summary: string;
  goal: string;
  action: 'fold_outputs' | 'handoff_phase';
  nextSteps: string[];
  firstKeptEntryId: string | null;
  tokensBefore: number;
  tokensAfter: number;
  foldedToolCallIds?: string[];
  entries: SessionTreeEntry[];
  readFilesSet: Set<string>;
  workspaceFilesModified: string[];
  todos: TodoChecklistItem[];
  enabledGuards: readonly string[];
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
}): string {
  const richSummary = buildStructuredCompactionSummary({
    goal: params.goal,
    readFiles: params.readFilesSet,
    modifiedFiles: params.workspaceFilesModified,
    todos: params.todos,
    customSummary: params.summary,
  });
  appendFoldedContextEditEntries({
    foldedToolCallIds: params.foldedToolCallIds,
    entries: params.entries,
    summary: params.summary,
    appendEntry: params.appendEntry,
  });
  params.appendEntry({
    kind: 'compaction',
    title: `Context Checkpoint (${params.tokensBefore} -> ${params.tokensAfter} tokens)`,
    content: richSummary,
    compaction: {
      trigger: params.trigger,
      goal: params.goal,
      constraints: [...params.enabledGuards],
      done: [params.summary],
      inProgress: params.action === 'handoff_phase' ? ['Phase handoff'] : [],
      keyDecisions: [`action=${params.action}`],
      nextSteps: params.nextSteps,
      readFiles: Array.from(params.readFilesSet),
      modifiedFiles: [...params.workspaceFilesModified],
      tokensBefore: params.tokensBefore,
      tokensAfter: params.tokensAfter,
      firstKeptEntryId: params.firstKeptEntryId,
    },
  });
  return richSummary;
}

export function initializeLoopToolSurface(params: {
  options: LiveAgentLoopOptions;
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
  hasCatchAllExtraExecutor: boolean;
} {
  const { options, decision, surface, adbConnected, subagentDepth, readonlySubagent } = params;
  const baseTools = options.tieredTools || subagentDepth > 0
    ? buildHarnessToolSchemas(decision, {
        tiered: Boolean(options.tieredTools),
        surface,
        adbConnected,
        subagentDepth,
        readonlyOnly: readonlySubagent,
      })
    : buildHarnessToolSchemas(decision);

  const rawFullSurfaceTools = options.tieredTools && !readonlySubagent
    ? buildHarnessToolSchemas(decision, { tiered: false, surface, adbConnected, subagentDepth, readonlyOnly: false })
    : [];
  const fullSurfaceTools = surface === 'android'
    ? rawFullSurfaceTools.filter((s) => s.name !== 'desktop_inspect' && s.name !== 'desktop_act')
    : rawFullSurfaceTools;
  const deferredToolPool: WireToolSchema[] = fullSurfaceTools.filter(
    (s) => !baseTools.some((bt) => bt.name === s.name),
  );
  const extraFiltered = options.extraTools?.length && !readonlySubagent
    ? options.extraTools.filter((et) => !baseTools.some((bt) => bt.name === et.name))
    : [];
  const activeTools: WireToolSchema[] = [...baseTools, ...extraFiltered];
  if (deferredToolPool.length > 0 && !activeTools.some((t) => t.name === 'tool_search')) {
    activeTools.push(buildToolSearchSchema());
  }
  const toolSchemaMap = new Map<string, WireToolSchema>(activeTools.map((t) => [t.name, t]));
  const extraToolNames = new Set((options.extraTools ?? []).map((t) => t.name));
  const hasCatchAllExtraExecutor = Boolean(options.extraToolExecutor && extraToolNames.size === 0 && !readonlySubagent);
  return { activeTools, deferredToolPool, toolSchemaMap, extraToolNames, hasCatchAllExtraExecutor };
}

export function resolveLoopSystemPromptWithCache(params: {
  promptCache: PromptCachePort;
  sessionId: string;
  model: ModelDescriptor;
  decision: HarnessDecision;
  options: LiveAgentLoopOptions;
  workspaceRoot: string;
  activeToolNames: string[];
  memoryStore: DeclarativeMemoryStorePort;
  skillsRegistry: SkillsRegistryPort;
  frozenMemory?: DeclarativeMemoryState;
  frozenSkills?: SkillDocument[];
}): { compiled: CompiledSystemPrompt; fromCache: boolean } {
  const { promptCache, sessionId, model, decision, options, workspaceRoot, activeToolNames, memoryStore, skillsRegistry, frozenMemory, frozenSkills } = params;
  const cached = promptCache.get(sessionId);
  if (
    isCachedPromptStillValid({
      cached,
      model,
      decision,
      strengthProfile: options.strengthProfile,
      workspaceRoot,
      toolSig: activeToolNames.join(','),
      startInstruction: options.startInstruction,
    })
  ) {
    return { compiled: cached!, fromCache: true };
  }
  const compiled = compileThreeTierSystemPrompt({
    model,
    decision,
    diy: options.diy,
    strengthProfile: options.strengthProfile,
    capabilities: options.hostCapabilities ?? { platform: 'browser', workspaceRoot },
    agentsMdContent: options.agentsMdContent,
    skills: frozenSkills ?? skillsRegistry.list(),
    memory: frozenMemory ?? memoryStore.getState(),
    startInstruction: options.startInstruction,
    activeToolNames,
    conversationDate: options.conversationDate,
    previousStablePrefixHash: promptCache.getLastPrefixHash?.(sessionId),
  });
  promptCache.set(sessionId, compiled);
  return { compiled, fromCache: false };
}

export function executeProgressiveToolSearch(params: {
  call: WireToolCall;
  deferredToolPool: readonly WireToolSchema[];
  activeTools: WireToolSchema[];
  toolSchemaMap: Map<string, WireToolSchema>;
  nextSections: Record<string, string>;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
}): string {
  const { call, deferredToolPool, activeTools, toolSchemaMap, nextSections, appendEntry } = params;
  const q = String(call.input.query ?? '').trim().toLowerCase();
  const prevNames = activeTools.map((t) => t.name);
  const matched = deferredToolPool.filter(
    (s) =>
      !toolSchemaMap.has(s.name) &&
      (!q || q === '*' || q === 'all' || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)),
  );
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

export function maybeApplyContextWatermarkCompaction(params: {
  compactedThisTurn: boolean;
  preemptiveFoldDone: boolean;
  decision: HarnessDecision;
  activeModel: ModelDescriptor;
  compactionThresholdPct: number;
  systemBlocks: string[];
  messages: WireConversationMessage[];
  entries: SessionTreeEntry[];
  activeLeafId: string | null;
  prompt: string;
  keepRecentTokens: number;
  currentTurnProtectedCount: number;
  signal?: AbortSignal;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  performCompaction: (p: {
    trigger: CompactionPayload['trigger'];
    summary: string;
    goal: string;
    action: 'fold_outputs' | 'handoff_phase';
    nextSteps: string[];
    firstKeptEntryId: string | null;
    preserveRecentMessages?: number;
    aggressive?: boolean;
  }) => void;
}): boolean {
  if (params.compactedThisTurn) return params.preemptiveFoldDone;
  const estTokens = estimateTranscriptTokens(params.systemBlocks, params.messages);
  const hardPct = Math.max(10, Math.min(100, params.compactionThresholdPct || 78));
  const thresholdTokens = Math.floor(params.activeModel.contextWindow * (hardPct / 100));
  const softWatermarkTokens = Math.floor(params.activeModel.contextWindow * Math.min(0.65, (hardPct - 10) / 100));

  if (thresholdTokens > 0 && estTokens > thresholdTokens) {
    params.performCompaction({
      trigger: 'threshold-78pct',
      summary: 'Auto-compacted verbose older tool outputs exceeding context threshold',
      goal: params.prompt,
      action: 'fold_outputs',
      nextSteps: [],
      firstKeptEntryId: findFirstKeptEntryId(params.entries, 2, params.keepRecentTokens, params.activeLeafId),
      preserveRecentMessages: Math.max(6, params.currentTurnProtectedCount),
    });
    return params.preemptiveFoldDone;
  }
  if (!params.preemptiveFoldDone && params.decision.selfCompactionEnabled && softWatermarkTokens > 0 && estTokens > softWatermarkTokens) {
    const softSummary = 'Preemptive 65% soft fold of older verbose tool outputs';
    const softFence = runFenceAndTrackFoldedMessages({
      systemBlocks: params.systemBlocks,
      messages: params.messages,
      summary: softSummary,
      signal: params.signal,
      preserveRecentMessages: Math.max(8, params.currentTurnProtectedCount),
    });
    if (softFence.committed && softFence.foldedToolCallIds.length > 0) {
      appendFoldedContextEditEntries({
        foldedToolCallIds: softFence.foldedToolCallIds,
        entries: params.entries,
        summary: softSummary,
        appendEntry: params.appendEntry,
      });
    }
    return true;
  }
  return params.preemptiveFoldDone;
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

export function executeContextCheckpointToolCall(params: {
  call: WireToolCall;
  callIdx: number;
  prompt: string;
  entries: SessionTreeEntry[];
  activeLeafId: string | null;
  messages: WireConversationMessage[];
  keepRecentTokens: number;
  runFenceAndTrackFolded: (p: { summary: string; preserveRecentMessages?: number }) => {
    committed: boolean; tokensBefore: number; tokensAfter: number; foldedToolCallIds: string[];
  };
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  recordCompactionEntries: (p: {
    trigger: CompactionPayload['trigger']; summary: string; goal: string; action: 'fold_outputs' | 'handoff_phase';
    nextSteps: string[]; firstKeptEntryId: string | null; tokensBefore: number; tokensAfter: number; foldedToolCallIds?: string[];
  }) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'blocked', isError: boolean, content: string) => void;
}): boolean {
  const { call, callIdx, prompt, entries, activeLeafId, messages, keepRecentTokens } = params;
  const action = call.input.action === 'handoff_phase' ? 'handoff_phase' : 'fold_outputs';
  const summary = typeof call.input.summary === 'string' && call.input.summary.trim() ? call.input.summary.trim() : 'Milestone context compacted';
  const goal = typeof call.input.goal === 'string' && call.input.goal.trim() ? call.input.goal.trim() : prompt;
  const nextSteps = Array.isArray(call.input.nextSteps) ? call.input.nextSteps.map((s) => String(s)) : [];
  const fenced = params.runFenceAndTrackFolded({ summary, preserveRecentMessages: callIdx > 0 ? callIdx + 1 : 0 });
  const cpPayload = JSON.stringify({
    ok: fenced.committed, compacted: fenced.committed, tokensBefore: fenced.tokensBefore, tokensAfter: fenced.tokensAfter,
  });
  const callEntry = params.appendEntry({
    kind: 'tool_call', title: `Context Checkpoint (${action})`, toolCallId: call.id,
    toolName: 'context_checkpoint', toolInput: call.input, toolStatus: fenced.committed ? 'completed' : 'blocked',
  });
  params.appendEntry({
    kind: 'tool_result',
    title: fenced.committed ? 'Context compacted' : 'Context compaction aborted by signal fence',
    toolCallId: call.id, toolName: 'context_checkpoint',
    toolStatus: fenced.committed ? 'completed' : 'blocked', content: cpPayload,
  });
  messages.push({ role: 'tool_result', toolCallId: call.id, toolName: 'context_checkpoint', content: cpPayload, isError: false });
  if (fenced.committed) {
    params.recordCompactionEntries({
      trigger: 'model-self-checkpoint', summary, goal, action, nextSteps,
      firstKeptEntryId: findFirstKeptEntryId(entries, 2, keepRecentTokens, activeLeafId) ?? callEntry.id,
      tokensBefore: fenced.tokensBefore, tokensAfter: fenced.tokensAfter, foldedToolCallIds: fenced.foldedToolCallIds,
    });
  }
  params.emitToolEnd(call, fenced.committed ? 'completed' : 'blocked', false, cpPayload);
  return fenced.committed;
}

export async function executeExtraToolSafely(params: {
  call: WireToolCall;
  executor: NonNullable<LiveAgentLoopOptions['extraToolExecutor']>;
  emitToolExchange: (call: WireToolCall, status: 'completed' | 'failed', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'failed', isError: boolean, content: string) => void;
}): Promise<boolean> {
  try {
    const extraRes = await params.executor(params.call);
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
  }
}

export function runManualCompactShortcut(params: {
  prompt: string;
  subagentDepth: number;
  entries: SessionTreeEntry[];
  activeLeafId: string | null;
  keepRecentTokens: number;
  sessionId: string;
  resolvedModel: string;
  totalUsage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  performCompaction: (p: {
    trigger: CompactionPayload['trigger']; summary: string; goal: string; action: 'fold_outputs' | 'handoff_phase';
    nextSteps: string[]; firstKeptEntryId: string | null; preserveRecentMessages?: number; aggressive?: boolean;
  }) => { committed: boolean; tokensBefore: number; tokensAfter: number };
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  onLoopEvent?: LiveAgentLoopOptions['onLoopEvent'];
  focus: string;
}): void {
  const touchedFiles = Array.from(
    new Set(
      params.entries
        .filter((e) => e.kind === 'tool_call' && (e.toolName === 'write_file' || e.toolName === 'edit_file' || e.toolName === 'delete_file'))
        .map((e) => (typeof e.toolInput?.path === 'string' ? e.toolInput.path.trim() : ''))
        .filter(Boolean),
    ),
  ).slice(-12);
  const fileNote = touchedFiles.length > 0 ? ` | Modified files: ${touchedFiles.join(', ')}` : '';
  const focusText = `${params.focus || 'Manual /compact context compaction'}${fileNote}`;
  const cp = params.performCompaction({
    trigger: 'manual',
    summary: focusText,
    goal: params.focus || 'Preserve essential decisions, file state, and next steps',
    action: 'handoff_phase',
    nextSteps: params.focus ? [params.focus] : [],
    firstKeptEntryId: findFirstKeptEntryId(params.entries, 2, params.keepRecentTokens, params.activeLeafId),
    preserveRecentMessages: 2,
    aggressive: true,
  });
  const reply = cp.committed
    ? `已完成手动上下文压缩（${cp.tokensBefore} -> ${cp.tokensAfter} tokens）${params.focus ? `，保留聚焦指令：${params.focus}` : ''}。`
    : '上下文压缩未提交（请求已中止）。';
  params.appendEntry({ kind: 'assistant', title: 'Manual Compaction', content: reply });
  params.onLoopEvent?.({
    type: 'run_done',
    sessionId: params.sessionId,
    turnsExecuted: 0,
    resolvedModel: params.resolvedModel,
    usage: params.totalUsage,
  });
}

export async function handlePostToolApprovalPause(params: {
  pauseForApproval: { code: string; reason: string };
  call: WireToolCall;
  turn: number;
  sessionId: string;
  turnsExecuted: number;
  resolvedModel: string;
  totalUsage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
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
    if (!decisionRes.approved) {
      options.onLoopEvent?.({ type: 'run_done', sessionId, turnsExecuted: params.turnsExecuted, resolvedModel: params.resolvedModel, usage: params.totalUsage });
      return 'paused';
    }
    params.deferredPostToolNotes.push(`[APPROVAL_GRANTED] Owner confirmed "${pauseForApproval.code}". Continue safely.`);
    return 'resumed';
  }
  options.onLoopEvent?.({
    type: 'approval_needed', sessionId, turn, toolCallId: call.id, toolName: call.name,
    code: pauseForApproval.code, reason: pauseForApproval.reason,
  });
  options.onLoopEvent?.({ type: 'run_done', sessionId, turnsExecuted: params.turnsExecuted, resolvedModel: params.resolvedModel, usage: params.totalUsage });
  return 'paused';
}
