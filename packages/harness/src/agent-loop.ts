import {
  accumulateUsage,
  canCommitStagedCompaction,
  commitStagedCompaction,
  contextMeter,
  evaluateContextCheckpointCall,
  hasUsageMetrics,
  prepareCheckpoint,
  type CheckpointRequest,
  type StagedCheckpoint,
} from './agent-context.js';
import {
  resolveBranchTodos,
  type DagNodeState,
  type FileCheckpointRecord,
  type LiveAgentLoopOptions,
  type LiveAgentLoopResult,
  type ModelDescriptor,
  type SessionTreeEntry,
  type TodoChecklistItem,
  type WireConversationMessage,
  type WireImageAttachment,
  type WireProtocol,
  type WireTokenUsage,
  type WireToolCall,
  type WireUserMessage,
} from '@osmat/protocol';
import {
  isContextOverflowError,
  mergeLoopHostHandlers,
  rehydratePriorReadState,
  resolveEffectiveLeafId,
  resolvePermissionPolicy,
  seedPriorMessages,
  validateToolCallArguments,
} from './agent-loop-helpers.js';
import {
  parseManualCompactSlashCommand,
  planConcurrentReadonlySubagents,
  runIsolatedDelegatedSubagent,
  runOmoDagPreludeForLoop,
  type PrefetchedSubagentMap,
} from './agent-loop-subagents.js';
import {
  drainPrefetchedBatch,
  enforcePreToolApprovalGate,
  evaluatePostTurnCompletionGuards,
  evaluateRepeatCallStep,
  executeExtraToolSafely,
  executeProgressiveToolSearch,
  handlePostToolApprovalPause,
  initializeLoopToolSurface,
  maybeAutoActivateDeferredTool,
  planConcurrentReadonlyPrefetch,
  resolveToolSchemaForCall,
  skipRemainingBatchToolCalls,
  type PostTurnGuardState,
  type PrefetchedToolMap,
} from './agent-loop-turn-helpers.js';
import { dispatchWorkspaceOrCodemodeTool } from './agent-tools.js';
import { DeclarativeMemoryStore, SkillsRegistry } from './memory-and-skills.js';
import { cloneDagNodes, finalizeDagNodes } from './omo-dag.js';
import { buildPiSystemDelta, estimateEntryTokens } from './pi-sovereign.js';
import { createBranchPromptSlotTracker } from './prompt-branch-slot.js';
import { getOrCompileSessionPrompt, SessionPromptCache } from './system-prompt-engine.js';

export { estimateTranscriptTokens, runCompressionCommitFence, type CompressionCommitOutcome } from './agent-loop-helpers.js';

/**
 * Osmat Multi-Turn Adaptive Agent Loop (`pi-sovereign` / `omo-guarded` / `omo-dag`).
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

let loopEntryRunSeq = 0;

export async function runAdaptiveAgentLoop(options: LiveAgentLoopOptions): Promise<LiveAgentLoopResult> {
  const { prompt, images, sessionId, decision, diy, streamTurn, workspace, codemodeRunner, signal, onEntry, onStreamDelta, onLoopEvent } = options;

  let activeModel: ModelDescriptor = options.model;
  const subagentDepth = options.subagentDepth ?? 0;
  const maxTurns = Math.max(1, options.maxTurns ?? (subagentDepth > 0 ? 10 : 8));
  const endpointBase = options.endpointBase ?? diy.liveApiEndpoint;
  const apiKey = options.apiKey ?? diy.liveApiKey;
  const permissionPolicy = resolvePermissionPolicy(options.permissionPolicy, decision);
  const keepRecentTurns = options.contextPolicy?.keepRecentTurns ?? 2;
  const thresholdPct = options.contextPolicy?.thresholdPct ?? diy.compactionThresholdPct;

  const hostHandlers = mergeLoopHostHandlers(options);
  const promptCache = options.promptCache ?? new SessionPromptCache();
  const memoryStore = options.memoryStore ?? new DeclarativeMemoryStore(options.initialMemory);
  const skillsRegistry = options.skillsRegistry ?? new SkillsRegistry(options.initialSkills);

  let todos: TodoChecklistItem[] = resolveBranchTodos(options.priorEntries ?? [], options.activeLeafId, options.initialTodos);
  const checkpoints: FileCheckpointRecord[] = [];
  let checkpointSeq = 0;

  const entries: SessionTreeEntry[] = [...(options.priorEntries ?? [])];
  const usedEntryIds = new Set(entries.map((e) => e.id));
  let lastEntryId: string | null = resolveEffectiveLeafId(entries, options.activeLeafId);
  let seq = 0;
  loopEntryRunSeq += 1;
  const rawRunTag = options.runId ? options.runId.replace(/[^a-zA-Z0-9]/g, '').slice(-6) : '';
  const runTag = rawRunTag || `r${loopEntryRunSeq.toString(36)}`;

  const appendEntry = (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>): SessionTreeEntry => {
    let candidateId: string;
    do {
      seq += 1;
      candidateId = `${sessionId}-${runTag}-e${String(seq).padStart(2, '0')}`;
    } while (usedEntryIds.has(candidateId));
    usedEntryIds.add(candidateId);
    const entry: SessionTreeEntry = {
      id: candidateId,
      parentId: lastEntryId,
      timestamp: new Date().toISOString(),
      harnessMode: decision.resolvedMode,
      modelId: partial.modelId ?? activeModel.id,
      ...partial,
    };
    entry.tokenEstimate = partial.tokenEstimate ?? estimateEntryTokens(entry);
    entries.push(entry);
    lastEntryId = entry.id;
    onEntry?.(entry);
    return entry;
  };

  const surface = decision.executionPlane === 'phone-direct-api' ? 'android' : 'desktop';
  const adbConnected = (options.hostCapabilities?.adbDevicesCount ?? 0) > 0;
  const readonlySubagent = subagentDepth > 0 && options.readonlySubagent === true;

  const { activeTools, deferredToolPool, toolSchemaMap, extraToolNames, extraToolAliases, hasCatchAllExtraExecutor } =
    initializeLoopToolSurface({ options, decision, surface, adbConnected, subagentDepth, readonlySubagent });

  const currentToolNames = (): string[] => activeTools.map((t) => t.name);
  let frozenMemory = memoryStore.getState();
  let frozenSkills = skillsRegistry.list();
  let skillsDirty = false;
  const baseOnSkillMutated = hostHandlers.onSkillMutated;
  hostHandlers.onSkillMutated = (nextSkills) => {
    frozenSkills = nextSkills.map((s) => ({ ...s, requiresTools: [...s.requiresTools], scanFindings: [...s.scanFindings] }));
    skillsDirty = true;
    promptCache.invalidate(sessionId);
    baseOnSkillMutated?.(nextSkills);
  };
  const branchSlot = createBranchPromptSlotTracker({ promptCache, sessionId, entries, startLeafId: lastEntryId });
  const resolveSystemPrompt = () => getOrCompileSessionPrompt(promptCache, sessionId, {
    model: activeModel, decision, diy, strengthProfile: options.strengthProfile,
    capabilities: options.hostCapabilities ?? { platform: 'browser', workspaceRoot: workspace.rootDir },
    agentsMdContent: options.agentsMdContent, skills: frozenSkills, memory: frozenMemory,
    startInstruction: options.startInstruction, activeToolNames: currentToolNames(),
    conversationDate: options.conversationDate,
  }, branchSlot.currentKey());

  onLoopEvent?.({
    type: 'run_start',
    ...(options.runId ? { runId: options.runId } : {}),
    sessionId,
    modelId: activeModel.id,
    resolvedMode: decision.resolvedMode,
    executionPlane: decision.executionPlane,
    timestamp: new Date().toISOString(),
  });

  const initialPromptState = resolveSystemPrompt();
  let activePrompt = initialPromptState.prompt;
  onLoopEvent?.({ type: 'prompt_compiled', sessionId, prompt: activePrompt, fromCache: initialPromptState.fromCache });

  const baseSections = { core_identity: `Osmat ${decision.resolvedMode}` };
  const nextSections: Record<string, string> = {
    ...baseSections,
    execution_plane: decision.executionPlane,
    guards: decision.enabledGuards.join(',') || 'minimal',
    ...(diy.customSystemPreamble.trim() ? { diy_preamble: diy.customSystemPreamble.trim() } : {}),
  };

  const allowImages = !decision.enabledGuards.includes('multimodal-context-firewall');
  const validUserImages = images?.length && allowImages ? images : undefined;
  const currentPrompt = appendEntry({ kind: 'user', title: 'User Prompt', content: prompt, ...(validUserImages ? { images: validUserImages } : {}) });
  appendEntry({
    kind: 'system_delta',
    title: `System Delta (${decision.resolvedMode})`,
    systemDelta: buildPiSystemDelta(baseSections, nextSections, [], currentToolNames()),
    content: `Activated ${decision.resolvedMode} with ${activeTools.length} tools (prefix=${activePrompt.stablePrefixHash}).`,
  });

  const wirePromptContent = options.coordinationContext?.trim()
    ? `${prompt}\n\n${options.coordinationContext.trim()}`
    : prompt;
  const messages: WireConversationMessage[] = [
    ...seedPriorMessages(options.priorEntries, options.activeLeafId),
    { role: 'user', content: wirePromptContent, ...(validUserImages ? { images: validUserImages } : {}) },
  ];
  const totalUsage: WireTokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let lastTurnUsage: WireTokenUsage | undefined;

  let turnsExecuted = 0;
  let firstTtftMs: number | undefined;
  let resolvedModel = activeModel.id;
  let resolvedProvider = activeModel.provider;
  let protocolUsed: WireProtocol = activeModel.preferredWireApi;
  let compactionsTriggered = 0;
  const guardsTriggered: string[] = [];
  const guardsTriggeredSet = new Set<string>();
  const workspaceFilesModified: string[] = [];
  const workspaceFilesModifiedSet = new Set<string>();
  const priorRead = rehydratePriorReadState(options.priorEntries, options.activeLeafId);
  const readFilesSet = priorRead.readPaths;
  const readTokensByPath = priorRead.readTokens;
  const priorModifiedPaths = priorRead.modifiedPaths;
  const lastKnownContentByPath = new Map<string, string>();
  const sessionAllowedTools = new Set<string>(options.sessionAllowedTools ?? []);
  let lastCallName = '';
  let lastCallInput: unknown = null;
  let lastCallSig: string | null = null;
  let consecutiveRepeats = 0;
  const postTurnGuardState: PostTurnGuardState = {
    lastReceiptNudgeKey: null,
    activeRunTodosUpdated: false,
    todoContinuationNudgesUsed: 0,
    lastIncompleteTodoCount: -1,
  };
  let lastCheckSize = 0;
  let overflowRecoveriesUsed = 0;
  let liveDagNodes: DagNodeState[] | null = null;

  const recordGuard = (guardId: string): void => {
    if (!guardsTriggeredSet.has(guardId)) {
      guardsTriggeredSet.add(guardId);
      guardsTriggered.push(guardId);
    }
  };
  const recordModified = (normPath: string): void => {
    if (!workspaceFilesModifiedSet.has(normPath)) {
      workspaceFilesModifiedSet.add(normPath);
      workspaceFilesModified.push(normPath);
    }
  };

  const emitToolExchange = (
    call: WireToolCall,
    status: 'completed' | 'blocked' | 'failed',
    content: string,
    isError: boolean,
    diffStat?: { additions: number; deletions: number; patch?: string },
    toolImages?: WireImageAttachment[],
  ): void => {
    appendEntry({ kind: 'tool_call', title: `Tool Call (${call.name})`, toolCallId: call.id, toolName: call.name, toolInput: call.input, toolStatus: status });
    appendEntry({
      kind: 'tool_result',
      title: `Tool Result (${call.name})`,
      toolCallId: call.id,
      toolName: call.name,
      toolStatus: status,
      isError,
      content,
      ...(diffStat ? { diffStat } : {}),
      ...(toolImages && toolImages.length > 0 ? { images: toolImages } : {}),
    });
    messages.push({
      role: 'tool_result',
      toolCallId: call.id,
      toolName: call.name,
      content,
      isError,
      ...(toolImages && toolImages.length > 0 ? { images: toolImages } : {}),
    });
  };

  const emitToolEnd = (
    turn: number,
    call: WireToolCall,
    status: 'completed' | 'blocked' | 'failed',
    isError: boolean,
    content: string,
    startedMs: number,
    recoverable?: boolean,
  ): void => {
    onLoopEvent?.({
      type: 'tool_end',
      sessionId,
      turn,
      toolCallId: call.id,
      toolName: call.name,
      status,
      isError,
      ...(recoverable !== undefined ? { recoverable } : {}),
      outputPreview: content.slice(0, 600),
      durationMs: Math.max(0, Date.now() - startedMs),
    });
  };

  const injectSteerMessages = (turn: number, cleaned: WireUserMessage[]): void => {
    for (const message of cleaned) {
      const { content } = message;
      const attachment = allowImages && message.images?.length ? { images: message.images } : {};
      appendEntry({ kind: 'user', title: 'Live Steer Instruction', content, ...attachment });
      messages.push({ role: 'user', content, ...attachment });
    }
    onLoopEvent?.({ type: 'steer_applied', sessionId, turn, messages: cleaned.map(message => message.content) });
  };

  const drainCleanSteers = () => (hostHandlers.drainSteerMessages?.() ?? []).filter(message => message.content.trim());

  const applyPendingSteerMessages = (turn: number): boolean => {
    const cleaned = drainCleanSteers();
    if (cleaned.length === 0) return false;
    injectSteerMessages(turn, cleaned);
    return true;
  };

  const meter = () => contextMeter(activePrompt.systemBlocks, activeTools, messages, activeModel.contextWindow, totalUsage, protocolUsed);
  const stageCompaction = (request: CheckpointRequest, baselineMessages: WireConversationMessage[] = messages): StagedCheckpoint =>
    prepareCheckpoint({
      request, entries, leaf: lastEntryId, messages: baselineMessages, system: activePrompt.systemBlocks, protocol: protocolUsed,
      currentPromptId: currentPrompt.id, currentPrompt: wirePromptContent,
      keepRecentTokens: options.keepRecentTokens, readFiles: readFilesSet, todos, constraints: decision.enabledGuards,
      modifiedFiles: [...new Set([...priorModifiedPaths, ...workspaceFilesModified])],
    });
  const commitCompaction = (staged: StagedCheckpoint) =>
    commitStagedCompaction({
      staged, signal, sessionId, messages, appendEntry, onLoopEvent,
      onCommitted: () => {
        compactionsTriggered++;
        frozenMemory = memoryStore.getState();
        frozenSkills = skillsRegistry.list();
        skillsDirty = false;
        branchSlot.detachForCompaction(entries, lastEntryId);
        const refreshed = resolveSystemPrompt();
        activePrompt = refreshed.prompt;
        onLoopEvent?.({ type: 'prompt_compiled', sessionId, prompt: activePrompt, fromCache: refreshed.fromCache });
      },
    });
  const compact = (request: CheckpointRequest) => commitCompaction(stageCompaction(request));

  const buildResult = (ok: boolean, usedLiveWire: boolean, errorMessage?: string, pausedForApproval?: LiveAgentLoopResult['pausedForApproval']): LiveAgentLoopResult => {
    branchSlot.finalize(entries, lastEntryId);
    return {
    ok,
    usedLiveWire,
    protocolUsed,
    turnsExecuted,
    resolvedModel,
    resolvedProvider,
    ttftMs: firstTtftMs ?? 0,
    totalUsage,
    entries,
    compactionsTriggered,
    guardsTriggered,
    workspaceFilesModified,
    compiledPrompt: activePrompt,
    todos,
    checkpoints,
    memoryState: memoryStore.getState(),
    ...(pausedForApproval ? { pausedForApproval } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  };
  };

  const emitRunDone = (turns: number): void => {
    onLoopEvent?.({
      type: 'run_done', sessionId, turnsExecuted: turns, resolvedModel, usage: totalUsage,
      ...(turns > 0 && lastTurnUsage ? { lastTurnUsage } : {}),
    });
  };

  const finalizeLiveDag = (outcome: 'completed' | 'failed' | 'aborted', entry?: SessionTreeEntry): void => {
    if (!liveDagNodes) return;
    liveDagNodes = finalizeDagNodes(liveDagNodes, outcome);
    if (entry) entry.dagSnapshot = cloneDagNodes(liveDagNodes);
    onLoopEvent?.({ type: 'dag_update', sessionId, nodes: cloneDagNodes(liveDagNodes) });
  };

  const finishAborted = (turn: number) => {
    finalizeLiveDag('aborted');
    const message = '已停止当前生成';
    onLoopEvent?.({ type: 'run_error', sessionId, turn, message, aborted: true });
    return buildResult(false, turnsExecuted > 0, message);
  };

  const manualCompact = parseManualCompactSlashCommand(prompt);
  if (manualCompact && subagentDepth === 0) {
    if (signal?.aborted) return finishAborted(0);
    const staged = stageCompaction({
      trigger: 'manual', summary: manualCompact.focus, goal: manualCompact.focus || 'Continue the current task', keepRecentTurns,
    }, messages.slice(0, -1));
    const checkpoint = commitCompaction(staged);
    if (signal?.aborted) return finishAborted(0);
    const content = checkpoint
      ? `已保存上下文检查点，估算用量 ${checkpoint.tokensBefore} → ${checkpoint.tokensAfter} Token。`
      : `已跳过上下文压缩，估算用量未降低（${staged.compaction.tokensBefore} → ${staged.compaction.tokensAfter} Token），保留现有历史不变。`;
    appendEntry({ kind: 'assistant', title: 'Manual Compaction', content });
    onLoopEvent?.({ type: 'text_delta', sessionId, turn: 0, delta: content });
    emitRunDone(0);
    return buildResult(true, false);
  }

  // OMO Frontier DAG live multi-model Wave 1 orchestration (when availableModels catalog is supplied).
  if (decision.resolvedMode === 'omo-dag' && subagentDepth === 0 && options.availableModels && options.availableModels.length > 0) {
    const dagOut = await runOmoDagPreludeForLoop({
      options, parentHostHandlers: hostHandlers, sessionAllowedTools, surface,
      activeModel, totalUsage, messages, appendEntry, runLoop: runAdaptiveAgentLoop,
    });
    if (dagOut) {
      liveDagNodes = dagOut.nodes;
      if (dagOut.modelChanged) {
        activeModel = dagOut.activeModel;
        resolvedModel = activeModel.id;
        resolvedProvider = activeModel.provider;
        protocolUsed = activeModel.preferredWireApi;
        promptCache.invalidate(sessionId);
        activePrompt = resolveSystemPrompt().prompt;
      }
    }
  }

  let wireTools = activeTools.slice();
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (signal?.aborted) return finishAborted(turn);

    onLoopEvent?.({ type: 'turn_start', sessionId, turn });
    const toolsChanged = wireTools.length !== activeTools.length;
    const cacheInvalidated = !branchSlot.hasCurrent();
    if (toolsChanged || skillsDirty || cacheInvalidated) {
      if (toolsChanged) { wireTools = activeTools.slice(); branchSlot.detachForToolChange(entries, lastEntryId); }
      frozenSkills = skillsRegistry.list();
      skillsDirty = false;
      const refreshed = resolveSystemPrompt();
      activePrompt = refreshed.prompt;
      if (!refreshed.fromCache) {
        onLoopEvent?.({ type: 'prompt_compiled', sessionId, prompt: activePrompt, fromCache: false });
      }
    }
    if (thresholdPct > 0 && activeModel.contextWindow > 0) {
      const size = meter().estimatedTokens;
      if (size > activeModel.contextWindow * thresholdPct / 100 && size > lastCheckSize) {
        compact({ trigger: 'threshold', summary: 'Earlier context', goal: prompt, keepRecentTurns });
        lastCheckSize = meter().estimatedTokens;
      }
    }
    const invokeWireTurn = (overrideMessages?: WireConversationMessage[]) =>
      streamTurn({
        endpointBase, apiKey, sessionId, model: activeModel, effort: decision.recommendedEffort,
        systemBlocks: activePrompt.systemBlocks, messages: (overrideMessages ?? messages).slice(), tools: wireTools,
        maxOutputTokens: activeModel.maxOutputTokens > 0 ? activeModel.maxOutputTokens : undefined, signal,
        onEvent: (event) => {
          if (event.type === 'thinking_delta') {
            onStreamDelta?.({ kind: 'thinking', text: event.delta, turn });
            onLoopEvent?.({ type: 'thinking_delta', sessionId, turn, delta: event.delta });
          } else if (event.type === 'text_delta') {
            onStreamDelta?.({ kind: 'text', text: event.delta, turn });
            onLoopEvent?.({ type: 'text_delta', sessionId, turn, delta: event.delta });
          }
        },
      });

    let turnRes = await invokeWireTurn();
    if (!turnRes.ok && isContextOverflowError(turnRes.errorMessage) && !signal?.aborted && overflowRecoveriesUsed < 2) {
      protocolUsed = turnRes.protocolUsed;
      const staged = stageCompaction({ trigger: 'overflow-recovery', summary: 'Context limit', goal: prompt, keepRecentTurns: 1 });
      if (canCommitStagedCompaction(staged, signal)) {
        overflowRecoveriesUsed += 1;
        const retryRes = await invokeWireTurn(staged.projected);
        if (retryRes.ok && !signal?.aborted) {
          commitCompaction(staged);
          lastCheckSize = meter().estimatedTokens;
        }
        turnRes = retryRes;
      }
    }

    turnsExecuted += 1;
    accumulateUsage(totalUsage, turnRes.usage);
    if (hasUsageMetrics(turnRes.usage)) lastTurnUsage = { ...turnRes.usage };
    if (firstTtftMs === undefined) firstTtftMs = turnRes.ttftMs;
    if (turnRes.resolvedModel) resolvedModel = turnRes.resolvedModel;
    if (turnRes.resolvedProvider) resolvedProvider = turnRes.resolvedProvider;
    protocolUsed = turnRes.protocolUsed;

    if (signal?.aborted) return finishAborted(turn);
    if (!turnRes.ok) {
      const errMsg = turnRes.errorMessage ?? 'Wire stream turn failed.';
      const errEntry = appendEntry({ kind: 'assistant', title: `Turn #${turn} Error`, content: errMsg, modelId: resolvedModel, toolStatus: 'failed' });
      finalizeLiveDag('failed', errEntry);
      onLoopEvent?.({ type: 'run_error', sessionId, turn, message: errMsg });
      return buildResult(false, turnsExecuted > 1, errMsg);
    }

    const assistantEntry = appendEntry({
      kind: 'assistant',
      title: `Turn #${turn} (${resolvedModel})`,
      content: turnRes.text,
      ...(turnRes.thinking ? { thinking: turnRes.thinking } : {}),
      ...(turnRes.thinkingSignature ? { thinkingSignature: turnRes.thinkingSignature } : {}),
      ...(turnRes.redactedThinking ? { redactedThinking: turnRes.redactedThinking } : {}),
      ...(turnRes.thinkingBlocks && turnRes.thinkingBlocks.length > 0 ? { thinkingBlocks: turnRes.thinkingBlocks } : {}),
      ...(turnRes.toolCalls.length > 0 ? { toolCalls: turnRes.toolCalls } : {}),
      modelId: resolvedModel,
    });

    messages.push({
      role: 'assistant',
      content: turnRes.text,
      ...(turnRes.thinking ? { thinking: turnRes.thinking } : {}),
      ...(turnRes.thinkingSignature ? { thinkingSignature: turnRes.thinkingSignature } : {}),
      ...(turnRes.redactedThinking ? { redactedThinking: turnRes.redactedThinking } : {}),
      ...(turnRes.thinkingBlocks && turnRes.thinkingBlocks.length > 0 ? { thinkingBlocks: turnRes.thinkingBlocks } : {}),
      ...(turnRes.toolCalls.length > 0 ? { toolCalls: turnRes.toolCalls } : {}),
    });

    if (turnRes.toolCalls.length === 0) {
      if (turn < maxTurns && applyPendingSteerMessages(turn)) continue;
      if (
        evaluatePostTurnCompletionGuards({
          decision,
          turn,
          maxTurns,
          turnText: turnRes.text,
          entries,
          activeLeafId: lastEntryId,
          assistantEntry,
          workspaceFilesModified,
          todos,
          state: postTurnGuardState,
          recordGuard,
          appendEntry,
          messages,
        })
      ) {
        continue;
      }
      finalizeLiveDag('completed', assistantEntry);
      emitRunDone(turnsExecuted);
      return buildResult(true, true);
    }

    if (turnRes.stopReason === 'length') {
      recordGuard('truncated-tool-reject');
      const rejectMsg = '[GUARD:truncated-tool-reject] Model hit max_tokens while emitting tool arguments; tool execution rejected to prevent corrupted edits. Split the change into smaller steps.';
      for (const call of turnRes.toolCalls) emitToolExchange(call, 'blocked', rejectMsg, true);
      if (turn < maxTurns) applyPendingSteerMessages(turn);
      continue;
    }

    let pendingCheckpoint: CheckpointRequest | undefined;
    let pausedResult: LiveAgentLoopResult['pausedForApproval'] | undefined;
    const deferredPostToolNotes: string[] = [];
    const prefetchedByIndex: PrefetchedToolMap = new Map();
    const prefetchedSubagents: PrefetchedSubagentMap = new Map();
    const consumedToolIndices = new Set<number>();
    const consumedSubagentIndices = new Set<number>();
    const skipRemaining = (fromIndex: number, reason: string, isError: boolean) =>
      skipRemainingBatchToolCalls({
        toolCalls: turnRes.toolCalls, fromIndex, reason, isError, prefetchedByIndex, prefetchedSubagents,
        emitToolExchange, emitToolEnd: (c, st, err, msg, startedMs) => emitToolEnd(turn, c, st, err, msg, startedMs),
      });
    const batchAbort = new AbortController();
    if (signal?.aborted) batchAbort.abort();
    const onParentAbort = () => batchAbort.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
    for (let callIdx = 0; callIdx < turnRes.toolCalls.length; callIdx += 1) {
      if (signal?.aborted) break;
      const call = turnRes.toolCalls[callIdx]!;

      const prefetch = {
        callIdx, toolCalls: turnRes.toolCalls, toolSchemaMap, deferredToolPool, decision, permissionPolicy, sessionAllowedTools,
        lastCallName, lastCallSig, lastCallInput, consecutiveRepeats, signal: batchAbort.signal,
      };
      planConcurrentReadonlyPrefetch({
        ...prefetch, prefetchedByIndex, hasCatchAllExtraExecutor, extraToolNames,
        workspace, codemodeRunner, readTokensByPath, lastKnownContentByPath, sessionId,
        nextCheckpointId: () => `${sessionId}-cp-${String(++checkpointSeq).padStart(2, '0')}`,
        hostHandlers, memoryStore, skillsRegistry,
      });

      planConcurrentReadonlySubagents({
        ...prefetch, prefetchedSubagents, parentOptions: options, parentHostHandlers: hostHandlers,
        subagentDepth, maxTurns, runLoop: runAdaptiveAgentLoop,
      });

      const prefetchedEntry = prefetchedByIndex.get(callIdx);
      const prefetchedSub = prefetchedSubagents.get(callIdx);
      const toolStartMs = prefetchedEntry?.startedMs ?? prefetchedSub?.startedMs ?? Date.now();
      onLoopEvent?.({ type: 'tool_start', sessionId, turn, toolCallId: call.id, toolName: call.name, input: call.input });

      const repeatCheck = evaluateRepeatCallStep({
        call, lastCallName, lastCallInput, lastCallSig, consecutiveRepeats, enabledGuards: decision.enabledGuards,
      });
      consecutiveRepeats = repeatCheck.candidateRepeats;
      lastCallName = call.name;
      lastCallInput = call.input;
      lastCallSig = repeatCheck.currentSig;

      if (repeatCheck.blocked && repeatCheck.blockedMessage) {
        recordGuard('repeat-call-circuit-breaker');
        emitToolExchange(call, 'blocked', repeatCheck.blockedMessage, true);
        emitToolEnd(turn, call, 'blocked', true, repeatCheck.blockedMessage, toolStartMs);
        continue;
      }

      const resolvedToolSchema = resolveToolSchemaForCall(call.name, toolSchemaMap, deferredToolPool);
      if (!resolvedToolSchema && !hasCatchAllExtraExecutor) {
        const unauthMsg = `[UNAUTHORIZED_TOOL] Tool "${call.name}" is not enabled in this runtime profile${readonlySubagent ? ' (readonly subagent)' : ''}.`;
        emitToolExchange(call, 'blocked', unauthMsg, true);
        emitToolEnd(turn, call, 'blocked', true, unauthMsg, toolStartMs);
        continue;
      }

      if (call.parseError) {
        const parseMsg = `Malformed tool JSON arguments: ${call.parseError}`;
        emitToolExchange(call, 'failed', parseMsg, true);
        emitToolEnd(turn, call, 'failed', true, parseMsg, toolStartMs);
        continue;
      }

      const validationErr = validateToolCallArguments(call, resolvedToolSchema);
      if (validationErr) {
        emitToolExchange(call, 'failed', `[VALIDATION_ERROR] ${validationErr}`, true);
        emitToolEnd(turn, call, 'failed', true, `[VALIDATION_ERROR] ${validationErr}`, toolStartMs, true);
        continue;
      }

      const approvalOutcome = await enforcePreToolApprovalGate({
        call, options, permissionPolicy, sessionAllowedTools, signal, appendEntry,
        emitToolExchange: (c, st, msg, isErr) => emitToolExchange(c, st, msg, isErr),
        emitToolEnd: (c, st, isErr, msg) => emitToolEnd(turn, c, st, isErr, msg, toolStartMs),
      });
      if (signal?.aborted || approvalOutcome === 'aborted') break;
      if (approvalOutcome === 'blocked') continue;

      maybeAutoActivateDeferredTool({
        callName: call.name, toolSchemaMap, deferredToolPool, activeTools, nextSections, appendEntry,
      });

      let pauseForApproval: { code: string; reason: string } | undefined;
      if (call.name === 'tool_search') {
        const payload = executeProgressiveToolSearch({
          call, deferredToolPool, activeTools, toolSchemaMap, nextSections, appendEntry,
        });
        emitToolExchange(call, 'completed', payload, false);
        emitToolEnd(turn, call, 'completed', false, payload, toolStartMs);
      } else if (call.name === 'context_checkpoint') {
        const cp = evaluateContextCheckpointCall({
          input: call.input, entries, leaf: lastEntryId, prompt, keepRecentTurns,
          hasPending: Boolean(pendingCheckpoint), meter,
        });
        if (cp.queuedCheckpoint) pendingCheckpoint = cp.queuedCheckpoint;
        emitToolExchange(call, 'completed', cp.content, false);
        emitToolEnd(turn, call, 'completed', false, cp.content, toolStartMs);
      } else if (call.name === 'delegate_subagent') {
        if (prefetchedSub) consumedSubagentIndices.add(callIdx);
        const subOutcome = prefetchedSub
          ? await prefetchedSub.promise
          : await runIsolatedDelegatedSubagent({
              call,
              parentOptions: options,
              parentHostHandlers: hostHandlers,
              sessionAllowedTools,
              subagentDepth,
              maxTurns,
              runLoop: runAdaptiveAgentLoop,
            });
        const child = subOutcome.subResult;
        if (child) {
          accumulateUsage(totalUsage, child.totalUsage);
          for (const p of child.workspaceFilesModified) recordModified(p);
          for (const guard of child.guardsTriggered) recordGuard(guard);
          if (child.checkpoints) checkpoints.push(...child.checkpoints);
          pauseForApproval = child.pausedForApproval;
        }
        if (signal?.aborted) break;
        const st = pauseForApproval ? 'blocked' : subOutcome.ok ? 'completed' : 'failed';
        emitToolExchange(call, st, subOutcome.content, !subOutcome.ok, subOutcome.diffStat);
        emitToolEnd(turn, call, st, !subOutcome.ok, subOutcome.content, toolStartMs);
      } else {
        let extraHandled = false;
        if (options.extraToolExecutor && (extraToolNames.has(call.name) || hasCatchAllExtraExecutor)) {
          const originalExtraName = extraToolAliases.get(call.name);
          const executor: NonNullable<LiveAgentLoopOptions['extraToolExecutor']> = originalExtraName
            ? (c, opts) => options.extraToolExecutor!({ ...c, name: originalExtraName }, opts)
            : options.extraToolExecutor;
          extraHandled = (await executeExtraToolSafely({
            call, executor, signal,
            allowFallthrough: hasCatchAllExtraExecutor && !extraToolNames.has(call.name) && toolSchemaMap.has(call.name),
            emitToolExchange: (c, st, msg, isErr) => emitToolExchange(c, st, msg, isErr),
            emitToolEnd: (c, st, isErr, msg) => emitToolEnd(turn, c, st, isErr, msg, toolStartMs),
          })) !== 'fallthrough';
        }
        if (!extraHandled) {
          let outcome: Awaited<ReturnType<typeof dispatchWorkspaceOrCodemodeTool>>;
          if (prefetchedEntry) {
            consumedToolIndices.add(callIdx);
            const prefetchedRes = await prefetchedEntry.promise;
            if (!prefetchedRes.ok) throw prefetchedRes.error;
            outcome = prefetchedRes.outcome;
            for (const [k, v] of prefetchedEntry.stagedReadTokens) readTokensByPath.set(k, v);
            for (const [k, v] of prefetchedEntry.stagedLastKnown) lastKnownContentByPath.set(k, v);
          } else {
            outcome = await dispatchWorkspaceOrCodemodeTool({
              call, decision, workspace, codemodeRunner, readTokensByPath, lastKnownContentByPath,
              sessionId, nextCheckpointId: () => `${sessionId}-cp-${String(++checkpointSeq).padStart(2, '0')}`,
              hostHandlers, memoryStore, skillsRegistry, signal,
              onShellOutputDelta: (stream, delta) => {
                onLoopEvent?.({ type: 'tool_output_delta', sessionId, turn, toolCallId: call.id, toolName: call.name, stream, delta });
              },
            });
          }

          if (outcome.recoverable) {
            lastCallName = '';
            lastCallInput = null;
            lastCallSig = null;
            consecutiveRepeats = 0;
          }

          if (outcome.guardTriggered) recordGuard(outcome.guardTriggered);
          if (outcome.readPath) readFilesSet.add(outcome.readPath);
          if (outcome.modifiedPath) recordModified(outcome.modifiedPath);
          if (outcome.modifiedPaths) {
            for (const mp of outcome.modifiedPaths) recordModified(mp);
          }
          if (outcome.checkpoint) {
            checkpoints.push(outcome.checkpoint);
            const sseCheckpoint = { ...outcome.checkpoint, beforeContent: '', afterContent: '' };
            onLoopEvent?.({ type: 'checkpoint_created', sessionId, checkpoint: sseCheckpoint });
          }
          if (outcome.todosUpdated) {
            postTurnGuardState.activeRunTodosUpdated = true;
            todos = outcome.todosUpdated;
            onLoopEvent?.({ type: 'todo_update', sessionId, todos });
          }

          emitToolExchange(call, outcome.toolStatus, outcome.content, outcome.isError, outcome.diffStat, outcome.images);
          emitToolEnd(turn, call, outcome.toolStatus, outcome.isError, outcome.content, toolStartMs, outcome.recoverable);

          pauseForApproval = outcome.pauseForApproval;
        }
      }

      if (pauseForApproval) {
        if (signal?.aborted) break;
        const pauseStatus = await handlePostToolApprovalPause({
          pauseForApproval, call, turn, sessionId, options, signal, appendEntry, deferredPostToolNotes,
        });
        if (signal?.aborted || pauseStatus === 'aborted') break;
        if (pauseStatus === 'paused') {
          skipRemaining(callIdx, `[Skipped due to approval pause: ${pauseForApproval.code}]`, true);
          pausedResult = { toolCallId: call.id, code: pauseForApproval.code, reason: pauseForApproval.reason };
          break;
        }
      }

      // Pi single-tool-boundary immediate Steer: skip remaining queued tool calls in this turn cleanly.
      if (turn < maxTurns && callIdx + 1 < turnRes.toolCalls.length) {
        const midTurnSteers = drainCleanSteers();
        if (midTurnSteers.length > 0) {
          skipRemaining(callIdx, '[Skipped due to live user steer instruction]', false);
          injectSteerMessages(turn, midTurnSteers);
          break;
        }
      }
    }
    } finally {
      batchAbort.abort();
      signal?.removeEventListener('abort', onParentAbort);
      await drainPrefetchedBatch({
        prefetchedByIndex, prefetchedSubagents, consumedToolIndices, consumedSubagentIndices,
        totalUsage, recordModified, timeoutMs: options.prefetchDrainTimeoutMs,
      });
    }

    if (pausedResult) {
      emitRunDone(turnsExecuted);
      return buildResult(true, true, undefined, pausedResult);
    }

    for (const note of deferredPostToolNotes) {
      appendEntry({ kind: 'user', title: 'Owner Approval Note', content: note });
      messages.push({ role: 'user', content: note });
    }

    if (signal?.aborted) return finishAborted(turn);

    if (pendingCheckpoint) {
      compact(pendingCheckpoint);
      lastCheckSize = meter().estimatedTokens;
    }
    if (turn < maxTurns) applyPendingSteerMessages(turn);
  }

  finalizeLiveDag('failed');
  const maxTurnMsg = `Reached maxTurns (${maxTurns}) before model produced a final response.`;
  onLoopEvent?.({ type: 'run_error', sessionId, turn: maxTurns, message: maxTurnMsg });
  return buildResult(false, turnsExecuted > 0, maxTurnMsg);
}
