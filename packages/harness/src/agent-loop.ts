import type {
  CompactionPayload,
  DagNodeState,
  FileCheckpointRecord,
  LiveAgentLoopOptions,
  LiveAgentLoopResult,
  ModelDescriptor,
  SessionTreeEntry,
  TodoChecklistItem,
  WireConversationMessage,
  WireImageAttachment,
  WireProtocol,
  WireTokenUsage,
  WireToolCall,
  WireUserMessage,
} from '@osmat/protocol';
import {
  findFirstKeptEntryId,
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
  appendCompactionRecordEntries,
  enforcePreToolApprovalGate,
  evaluatePostTurnCompletionGuards,
  executeContextCheckpointToolCall,
  executeExtraToolSafely,
  executeProgressiveToolSearch,
  handlePostToolApprovalPause,
  initializeLoopToolSurface,
  maybeApplyContextWatermarkCompaction,
  maybeAutoActivateDeferredTool,
  planConcurrentReadonlyPrefetch,
  resolveLoopSystemPromptWithCache,
  runFenceAndTrackFoldedMessages,
  runManualCompactShortcut,
  type PostTurnGuardState,
  type PrefetchedToolMap,
} from './agent-loop-turn-helpers.js';
import { dispatchWorkspaceOrCodemodeTool, stableJson } from './agent-tools.js';
import { DeclarativeMemoryStore, SkillsRegistry } from './memory-and-skills.js';
import { cloneDagNodes } from './omo-dag.js';
import { buildPiSystemDelta, estimateEntryTokens } from './pi-sovereign.js';
import { SessionPromptCache } from './system-prompt-engine.js';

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
  const keepRecentTokens = options.keepRecentTokens ?? 16_000;

  const hostHandlers = mergeLoopHostHandlers(options);
  const promptCache = options.promptCache ?? new SessionPromptCache();
  const memoryStore = options.memoryStore ?? new DeclarativeMemoryStore(options.initialMemory);
  const skillsRegistry = options.skillsRegistry ?? new SkillsRegistry(options.initialSkills);

  let todos: TodoChecklistItem[] = [...(options.initialTodos ?? [])];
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

  const { activeTools, deferredToolPool, toolSchemaMap, extraToolNames, hasCatchAllExtraExecutor } =
    initializeLoopToolSurface({ options, decision, surface, adbConnected, subagentDepth, readonlySubagent });

  const currentToolNames = (): string[] => activeTools.map((t) => t.name);
  const expectedWsRoot = options.hostCapabilities?.workspaceRoot ?? workspace.rootDir;
  let frozenMemory = memoryStore.getState();
  let frozenSkills = skillsRegistry.list();
  const resolveSystemPrompt = () =>
    resolveLoopSystemPromptWithCache({
      promptCache, sessionId, model: activeModel, decision, options,
      workspaceRoot: expectedWsRoot, activeToolNames: currentToolNames(), memoryStore, skillsRegistry,
      frozenMemory, frozenSkills,
    });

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
  let activePrompt = initialPromptState.compiled;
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
  appendEntry({ kind: 'user', title: 'User Prompt', content: prompt, ...(validUserImages ? { images: validUserImages } : {}) });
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
    receiptNudgeSent: false,
    activeRunTodosUpdated: false,
    todoContinuationNudgesUsed: 0,
    lastIncompleteTodoCount: -1,
  };
  let overflowRetriedTurn = 0;
  let preemptiveFoldDone = false;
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

  const recordCompactionEntries = (params: {
    trigger: CompactionPayload['trigger'];
    summary: string;
    goal: string;
    action: 'fold_outputs' | 'handoff_phase';
    nextSteps: string[];
    firstKeptEntryId: string | null;
    tokensBefore: number;
    tokensAfter: number;
    foldedToolCallIds?: string[];
  }): void => {
    const allModifiedForCompaction = Array.from(new Set([...priorModifiedPaths, ...workspaceFilesModified]));
    const richSummary = appendCompactionRecordEntries({
      ...params,
      entries,
      readFilesSet,
      workspaceFilesModified: allModifiedForCompaction,
      todos,
      enabledGuards: decision.enabledGuards,
      appendEntry,
    });
    compactionsTriggered += 1;
    onLoopEvent?.({
      type: 'compaction_done',
      sessionId,
      trigger: params.trigger,
      tokensBefore: params.tokensBefore,
      tokensAfter: params.tokensAfter,
      summary: richSummary,
    });

    frozenMemory = memoryStore.getState();
    frozenSkills = skillsRegistry.list();
    promptCache.invalidate(sessionId);
    const refreshed = resolveSystemPrompt();
    activePrompt = refreshed.compiled;
    onLoopEvent?.({ type: 'prompt_compiled', sessionId, prompt: activePrompt, fromCache: refreshed.fromCache });
  };

  const runFenceAndTrackFolded = (params: {
    summary: string;
    preserveRecentMessages?: number;
    aggressive?: boolean;
  }) =>
    runFenceAndTrackFoldedMessages({
      systemBlocks: activePrompt.systemBlocks,
      messages,
      summary: params.summary,
      signal,
      preserveRecentMessages: params.preserveRecentMessages,
      aggressive: params.aggressive,
    });

  const performCompaction = (params: {
    trigger: CompactionPayload['trigger'];
    summary: string;
    goal: string;
    action: 'fold_outputs' | 'handoff_phase';
    nextSteps: string[];
    firstKeptEntryId: string | null;
    preserveRecentMessages?: number;
    aggressive?: boolean;
  }): { committed: boolean; tokensBefore: number; tokensAfter: number } => {
    const fenced = runFenceAndTrackFolded(params);
    if (!fenced.committed) return { committed: false, tokensBefore: fenced.tokensBefore, tokensAfter: fenced.tokensAfter };
    recordCompactionEntries({ ...params, tokensBefore: fenced.tokensBefore, tokensAfter: fenced.tokensAfter, foldedToolCallIds: fenced.foldedToolCallIds });
    return { committed: true, tokensBefore: fenced.tokensBefore, tokensAfter: fenced.tokensAfter };
  };

  const buildResult = (
    ok: boolean,
    usedLiveWire: boolean,
    errorMessage?: string,
    pausedForApproval?: LiveAgentLoopResult['pausedForApproval'],
  ): LiveAgentLoopResult => ({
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
  });

  const finishAborted = (turn: number) => {
    const message = '已停止当前生成';
    onLoopEvent?.({ type: 'run_error', sessionId, turn, message, aborted: true });
    return buildResult(false, turnsExecuted > 0, message);
  };

  const manualCompact = parseManualCompactSlashCommand(prompt);
  if (manualCompact && subagentDepth === 0) {
    runManualCompactShortcut({
      prompt, subagentDepth, entries, activeLeafId: lastEntryId, keepRecentTokens, sessionId, resolvedModel, totalUsage,
      performCompaction, appendEntry, onLoopEvent, focus: manualCompact.focus,
    });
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
        activePrompt = resolveSystemPrompt().compiled;
      }
    }
  }

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (signal?.aborted) return finishAborted(turn);

    onLoopEvent?.({ type: 'turn_start', sessionId, turn });
    activePrompt = resolveSystemPrompt().compiled;

    const invokeWireTurn = () =>
      streamTurn({
        endpointBase, apiKey, sessionId, model: activeModel, effort: decision.recommendedEffort,
        systemBlocks: activePrompt.systemBlocks, messages: messages.slice(), tools: [...activeTools],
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
    if (!turnRes.ok && isContextOverflowError(turnRes.errorMessage) && overflowRetriedTurn !== turn && !signal?.aborted) {
      overflowRetriedTurn = turn;
      performCompaction({
        trigger: 'overflow-recovery',
        summary: 'Recovered from provider context overflow by compacting older outputs',
        goal: prompt,
        action: 'fold_outputs',
        nextSteps: [],
        firstKeptEntryId: findFirstKeptEntryId(entries, 2, keepRecentTokens, lastEntryId),
        preserveRecentMessages: 4,
        aggressive: true,
      });
      turnRes = await invokeWireTurn();
    }

    turnsExecuted += 1;
    totalUsage.inputTokens += turnRes.usage.inputTokens;
    totalUsage.outputTokens += turnRes.usage.outputTokens;
    totalUsage.cacheReadTokens += turnRes.usage.cacheReadTokens;
    totalUsage.cacheWriteTokens += turnRes.usage.cacheWriteTokens;
    if (firstTtftMs === undefined) firstTtftMs = turnRes.ttftMs;
    if (turnRes.resolvedModel) resolvedModel = turnRes.resolvedModel;
    if (turnRes.resolvedProvider) resolvedProvider = turnRes.resolvedProvider;
    protocolUsed = turnRes.protocolUsed;

    if (signal?.aborted) return finishAborted(turn);
    if (!turnRes.ok) {
      const errMsg = turnRes.errorMessage ?? 'Wire stream turn failed.';
      appendEntry({ kind: 'assistant', title: `Turn #${turn} Error`, content: errMsg, modelId: resolvedModel, toolStatus: 'failed' });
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
      if (liveDagNodes) {
        liveDagNodes = liveDagNodes.map((n) =>
          n.status === 'escalated' || n.status === 'failed' || n.status === 'skipped'
            ? n
            : { ...n, status: 'completed', residency: 'persisted_only' },
        );
        assistantEntry.dagSnapshot = cloneDagNodes(liveDagNodes);
        onLoopEvent?.({ type: 'dag_update', sessionId, nodes: cloneDagNodes(liveDagNodes) });
      }
      onLoopEvent?.({ type: 'run_done', sessionId, turnsExecuted, resolvedModel, usage: totalUsage });
      return buildResult(true, true);
    }

    if (turnRes.stopReason === 'length') {
      recordGuard('truncated-tool-reject');
      const rejectMsg = '[GUARD:truncated-tool-reject] Model hit max_tokens while emitting tool arguments; tool execution rejected to prevent corrupted edits. Split the change into smaller steps.';
      for (const call of turnRes.toolCalls) emitToolExchange(call, 'blocked', rejectMsg, true);
      if (turn < maxTurns) applyPendingSteerMessages(turn);
      continue;
    }

    let compactedThisTurn = false;
    const deferredPostToolNotes: string[] = [];
    const prefetchedByIndex: PrefetchedToolMap = new Map();
    const prefetchedSubagents: PrefetchedSubagentMap = new Map();
    const batchAbort = new AbortController();
    if (signal?.aborted) batchAbort.abort();
    const onParentAbort = () => batchAbort.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
    for (let callIdx = 0; callIdx < turnRes.toolCalls.length; callIdx += 1) {
      if (signal?.aborted) break;
      const call = turnRes.toolCalls[callIdx]!;

      planConcurrentReadonlyPrefetch({
        callIdx, toolCalls: turnRes.toolCalls, prefetchedByIndex, hasCatchAllExtraExecutor,
        extraToolNames, toolSchemaMap, lastCallName, lastCallSig, lastCallInput, consecutiveRepeats,
        decision, workspace, codemodeRunner, readTokensByPath, lastKnownContentByPath, sessionId,
        nextCheckpointId: () => `${sessionId}-cp-${String(++checkpointSeq).padStart(2, '0')}`,
        hostHandlers, memoryStore, skillsRegistry, signal: batchAbort.signal,
      });

      planConcurrentReadonlySubagents({
        callIdx, toolCalls: turnRes.toolCalls, prefetchedSubagents, parentOptions: options,
        parentHostHandlers: hostHandlers, sessionAllowedTools, subagentDepth, maxTurns,
        signal: batchAbort.signal, runLoop: runAdaptiveAgentLoop,
      });

      const prefetchedEntry = prefetchedByIndex.get(callIdx);
      const prefetchedSub = prefetchedSubagents.get(callIdx);
      const toolStartMs = prefetchedEntry?.startedMs ?? prefetchedSub?.startedMs ?? Date.now();
      onLoopEvent?.({ type: 'tool_start', sessionId, turn, toolCallId: call.id, toolName: call.name, input: call.input });

      let currentSig: string | null = null;
      let isSameAsLast = false;
      if (call.name === lastCallName) {
        if (lastCallSig === null) lastCallSig = `${lastCallName}:${stableJson(lastCallInput)}`;
        currentSig = `${call.name}:${stableJson(call.input)}`;
        isSameAsLast = currentSig === lastCallSig;
      }
      const candidateRepeats = isSameAsLast ? consecutiveRepeats + 1 : 1;

      if (candidateRepeats >= 3) {
        consecutiveRepeats = candidateRepeats;
        lastCallName = call.name;
        lastCallInput = call.input;
        lastCallSig = currentSig;
        recordGuard('repeat-call-circuit-breaker');
        const blockedMsg = `[GUARD:repeat-call-circuit-breaker] Tool "${call.name}" repeated 3 consecutive times with identical arguments; execution blocked to break loop.`;
        emitToolExchange(call, 'blocked', blockedMsg, true);
        emitToolEnd(turn, call, 'blocked', true, blockedMsg, toolStartMs);
        continue;
      }

      maybeAutoActivateDeferredTool({
        callName: call.name, toolSchemaMap, deferredToolPool, activeTools, nextSections, appendEntry,
      });

      if (!toolSchemaMap.has(call.name) && !hasCatchAllExtraExecutor) {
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

      const validationErr = validateToolCallArguments(call, toolSchemaMap.get(call.name));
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
      if (approvalOutcome === 'aborted') break;
      if (approvalOutcome === 'blocked') continue;

      if (call.name === 'tool_search') {
        consecutiveRepeats = candidateRepeats;
        lastCallName = call.name;
        lastCallInput = call.input;
        lastCallSig = currentSig;
        const payload = executeProgressiveToolSearch({
          call, deferredToolPool, activeTools, toolSchemaMap, nextSections, appendEntry,
        });
        emitToolExchange(call, 'completed', payload, false);
        emitToolEnd(turn, call, 'completed', false, payload, toolStartMs);
      } else if (call.name === 'context_checkpoint') {
        consecutiveRepeats = candidateRepeats;
        lastCallName = call.name;
        lastCallInput = call.input;
        lastCallSig = currentSig;
        compactedThisTurn = executeContextCheckpointToolCall({
          call, callIdx, prompt, entries, activeLeafId: lastEntryId, messages, keepRecentTokens,
          runFenceAndTrackFolded, appendEntry, recordCompactionEntries,
          emitToolEnd: (c, st, isErr, msg) => emitToolEnd(turn, c, st, isErr, msg, toolStartMs),
        });
      } else if (call.name === 'delegate_subagent') {
        consecutiveRepeats = candidateRepeats;
        lastCallName = call.name;
        lastCallInput = call.input;
        lastCallSig = currentSig;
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
        if (subOutcome.subResult) {
          totalUsage.inputTokens += subOutcome.subResult.totalUsage.inputTokens;
          totalUsage.outputTokens += subOutcome.subResult.totalUsage.outputTokens;
          totalUsage.cacheReadTokens += subOutcome.subResult.totalUsage.cacheReadTokens;
          totalUsage.cacheWriteTokens += subOutcome.subResult.totalUsage.cacheWriteTokens;
          for (const p of subOutcome.subResult.workspaceFilesModified) recordModified(p);
        }
        const st: 'completed' | 'failed' = subOutcome.ok ? 'completed' : 'failed';
        emitToolExchange(call, st, subOutcome.content, !subOutcome.ok);
        emitToolEnd(turn, call, st, !subOutcome.ok, subOutcome.content, toolStartMs);
      } else if (options.extraToolExecutor && (extraToolNames.has(call.name) || hasCatchAllExtraExecutor)) {
        const ranExtra = await executeExtraToolSafely({
          call, executor: options.extraToolExecutor,
          emitToolExchange: (c, st, msg, isErr) => emitToolExchange(c, st, msg, isErr),
          emitToolEnd: (c, st, isErr, msg) => emitToolEnd(turn, c, st, isErr, msg, toolStartMs),
        });
        if (ranExtra) {
          consecutiveRepeats = candidateRepeats;
          lastCallName = call.name;
          lastCallInput = call.input;
          lastCallSig = currentSig;
        }
      } else {
        let outcome: Awaited<ReturnType<typeof dispatchWorkspaceOrCodemodeTool>>;
        if (prefetchedEntry) {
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
        } else {
          consecutiveRepeats = candidateRepeats;
          lastCallName = call.name;
          lastCallInput = call.input;
          lastCallSig = currentSig;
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

        if (outcome.pauseForApproval) {
          const pauseStatus = await handlePostToolApprovalPause({
            pauseForApproval: outcome.pauseForApproval, call, turn, sessionId, turnsExecuted,
            resolvedModel, totalUsage, options, signal, appendEntry, deferredPostToolNotes,
          });
          if (pauseStatus === 'aborted') break;
          if (pauseStatus === 'paused') {
            return buildResult(true, true, undefined, {
              toolCallId: call.id, code: outcome.pauseForApproval.code, reason: outcome.pauseForApproval.reason,
            });
          }
        }
      }

      // Pi single-tool-boundary immediate Steer: skip remaining queued tool calls in this turn cleanly.
      if (turn < maxTurns && callIdx + 1 < turnRes.toolCalls.length) {
        const midTurnSteers = drainCleanSteers();
        if (midTurnSteers.length > 0) {
          for (let remIdx = callIdx + 1; remIdx < turnRes.toolCalls.length; remIdx += 1) {
            const skippedCall = turnRes.toolCalls[remIdx]!;
            const skipMsg = '[Skipped due to live user steer instruction]';
            emitToolExchange(skippedCall, 'blocked', skipMsg, false);
            emitToolEnd(turn, skippedCall, 'blocked', false, skipMsg, Date.now());
          }
          injectSteerMessages(turn, midTurnSteers);
          break;
        }
      }
    }
    } finally {
      batchAbort.abort();
      signal?.removeEventListener('abort', onParentAbort);
    }

    for (const note of deferredPostToolNotes) {
      appendEntry({ kind: 'user', title: 'Owner Approval Note', content: note });
      messages.push({ role: 'user', content: note });
    }

    if (signal?.aborted) return finishAborted(turn);

    // Preserve the entire latest turn's assistant + tool_result messages so unread current-turn outputs are NEVER folded!
    preemptiveFoldDone = maybeApplyContextWatermarkCompaction({
      compactedThisTurn, preemptiveFoldDone, decision, activeModel,
      compactionThresholdPct: diy.compactionThresholdPct,
      systemBlocks: activePrompt.systemBlocks, messages, entries, activeLeafId: lastEntryId,
      prompt, keepRecentTokens, currentTurnProtectedCount: turnRes.toolCalls.length + 2,
      signal, appendEntry, performCompaction,
    });

    if (turn < maxTurns) applyPendingSteerMessages(turn);
  }

  const maxTurnMsg = `Reached maxTurns (${maxTurns}) before model produced a final response.`;
  onLoopEvent?.({ type: 'run_error', sessionId, turn: maxTurns, message: maxTurnMsg });
  return buildResult(false, turnsExecuted > 0, maxTurnMsg);
}
