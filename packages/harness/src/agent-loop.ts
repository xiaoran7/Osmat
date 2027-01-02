import {
  accumulateUsage, commitStagedCompaction, contextMeter, estimateThresholdContextTokens,
  evaluateContextCheckpointCall, hasUsageMetrics, prepareCheckpoint, recoverContextOverflow,
  type CheckpointRequest, type StagedCheckpoint,
} from './agent-context.js';
import {
  classifyRunError, resolveBranchTodos, type DagNodeState, type FileCheckpointRecord,
  type LiveAgentLoopOptions, type LiveAgentLoopResult, type ModelDescriptor, type SessionTreeEntry,
  type WireConversationMessage, type WireImageAttachment,
  type WireProtocol, type WireTokenUsage, type WireToolCall, type WireUserMessage,
} from '@osmat/protocol';
import { resolvePermissionPolicy } from './agent-loop-approval.js';
import {
  ABORTED_LOOP_MESSAGE, buildEarlyAbortedLoopResult, buildToolExchangeRecords,
  formatWirePromptContent, mergeLoopHostHandlers, normalizeSteerMessagesForWire,
  messagesFromProjection, readStateFromProjection, resolveEffectiveLeafId,
} from './agent-loop-helpers.js';
import { createLoopHooks, flushDeferredPostToolNotes } from './agent-loop-hooks.js';
import {
  applyWave2ModelTransition, executeDelegatedSubagentForLoop, parseManualCompactSlashCommand,
  planConcurrentReadonlySubagents, runOmoDagPreludeForLoop, type PrefetchedSubagentMap,
} from './agent-loop-subagents.js';
import { executeProgressiveToolSearch, gateAndActivateToolCall, initializeLoopToolSurface, settleAbortedToolCall } from './agent-loop-tool-surface.js';
import {
  buildRunErrorSseEvent, buildRunStartSseEvent, buildToolEndSseEvent, consumePrefetchedToolEntry,
  createEntryIdAllocator, drainPrefetchedBatch, emitToolStartForLoop, evaluatePostTurnCompletionGuards,
  evaluateRepeatCallStep, executeExtraToolSafely, handlePostToolApprovalPause,
  planConcurrentReadonlyPrefetch, recordAssistantTurn, recordInterruptedAssistantTurn,
  recordOutcomeCheckpoints, rejectTruncatedToolCalls, skipRemainingBatchToolCalls,
  type PostTurnGuardState, type PrefetchedToolMap,
} from './agent-loop-turn-helpers.js';
import { dispatchWorkspaceOrCodemodeTool } from './agent-tools.js';
import { DeclarativeMemoryStore, SkillsRegistry } from './memory-and-skills.js';
import { cloneDagNodes, finalizeDagNodes } from './omo-dag.js';
import { buildPiSystemDelta, estimateEntryTokens, projectBranchEntries, sessionBranch } from './pi-sovereign.js';
import { createBranchPromptSlotTracker } from './prompt-branch-slot.js';
import { canResumeInterruptedTurn, describeTurnFailure, FINAL_REPORT_NUDGE, STREAM_RESUME_NUDGE } from './turn-continuation.js';
import { SessionPromptCache } from './system-prompt-engine.js';

export { estimateTranscriptTokens, runCompressionCommitFence, type CompressionCommitOutcome } from './agent-loop-helpers.js';

/**
 * Osmat Multi-Turn Adaptive Agent Loop (`pi-sovereign` / `omo-guarded` / `omo-dag`).
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

let loopEntryRunSeq = 0;

export async function runAdaptiveAgentLoop(options: LiveAgentLoopOptions): Promise<LiveAgentLoopResult> {
  const { prompt, images, documents, sessionId, decision, diy, streamTurn, workspace, codemodeRunner, signal, onEntry, onStreamDelta, onLoopEvent } = options;
  if (signal?.aborted) {
    onLoopEvent?.({ type: 'run_error', sessionId, turn: 0, message: ABORTED_LOOP_MESSAGE, aborted: true });
    return buildEarlyAbortedLoopResult(options);
  }

  let activeModel: ModelDescriptor = options.model;
  let activeDecision = decision;
  let activeEffort = decision.recommendedEffort;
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

  const checkpoints: FileCheckpointRecord[] = [];
  const entries: SessionTreeEntry[] = [...(options.priorEntries ?? [])];
  let lastEntryId: string | null = resolveEffectiveLeafId(entries, options.activeLeafId);
  const priorBranch = sessionBranch(entries, lastEntryId);
  let todos = resolveBranchTodos(entries, options.activeLeafId, options.initialTodos, priorBranch);
  loopEntryRunSeq += 1;
  const rawRunTag = options.runId ? options.runId.replace(/[^a-zA-Z0-9]/g, '').slice(-6) : '';
  const runTag = rawRunTag || `r${loopEntryRunSeq.toString(36)}`;
  const { allocateEntryId, nextCheckpointId } = createEntryIdAllocator({ sessionId, runTag, entries });
  const appendEntry = (
    partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>,
    reservedId?: string,
  ): SessionTreeEntry => {
    const candidateId = reservedId ?? allocateEntryId();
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

  const { activeTools, deferredToolPool, toolSchemaMap, extraToolNames, extraToolAliases, hasCatchAllExtraExecutor, toolSurfaceMode } =
    initializeLoopToolSurface({ options, priorBranch, decision, surface, adbConnected, subagentDepth, readonlySubagent, permissionPolicy });

  const currentToolNames = (): string[] => activeTools.map((t) => t.name);
  let frozenMemory = memoryStore.getState();
  let frozenSkills = skillsRegistry.list();
  let skillsDirty = false;
  const baseOnSkillMutated = hostHandlers.onSkillMutated;
  hostHandlers.onSkillMutated = (nextSkills) => {
    frozenSkills = nextSkills.map((s) => ({ ...s, requiresTools: [...s.requiresTools], scanFindings: [...s.scanFindings] }));
    skillsDirty = true;
    baseOnSkillMutated?.(nextSkills);
  };
  const branchSlot = createBranchPromptSlotTracker({ promptCache, sessionId, entries, startLeafId: lastEntryId });
  const resolveSystemPrompt = (detachOnMiss = false) => branchSlot.resolvePrompt({
    model: activeModel, decision: activeDecision, diy, strengthProfile: options.strengthProfile, permissionPolicy,
    capabilities: options.hostCapabilities ?? { platform: 'browser', workspaceRoot: workspace.rootDir },
    agentsMdContent: options.agentsMdContent, skills: frozenSkills, memory: frozenMemory,
    startInstruction: options.startInstruction, activeToolNames: currentToolNames(), toolSchemas: activeTools,
    registeredTools: [...activeTools, ...deferredToolPool.filter((t) => !toolSchemaMap.has(t.name))], conversationDate: options.conversationDate,
  }, detachOnMiss ? { entries, currentLeafId: lastEntryId } : undefined);

  let allowImages = !activeDecision.enabledGuards.includes('multimodal-context-firewall');
  const hasUserImages = Boolean(images?.length);
  const validUserImages = hasUserImages && allowImages ? images : undefined;
  const userDocs = documents?.length ? documents : undefined;
  const currentPrompt = appendEntry({ kind: 'user', title: 'User Prompt', content: prompt, ...(hasUserImages ? { images } : {}), ...(userDocs ? { documents: userDocs } : {}) });
  let activeTurnId = options.turnId ?? currentPrompt.id;

  onLoopEvent?.(buildRunStartSseEvent({ runId: options.runId, sessionId, userEntryId: currentPrompt.id, modelId: activeModel.id, decision }));

  const initialPromptState = resolveSystemPrompt(true);
  let activePrompt = initialPromptState.prompt;
  onLoopEvent?.({ type: 'prompt_compiled', sessionId, prompt: activePrompt, fromCache: initialPromptState.fromCache });

  const baseSections = { core_identity: `Osmat ${decision.resolvedMode}` };
  const nextSections: Record<string, string> = {
    ...baseSections,
    execution_plane: decision.executionPlane,
    guards: decision.enabledGuards.join(',') || 'minimal',
    ...(diy.customSystemPreamble.trim() ? { diy_preamble: diy.customSystemPreamble.trim() } : {}),
  };

  appendEntry({
    kind: 'system_delta',
    title: `System Delta (${decision.resolvedMode})`,
    systemDelta: { ...buildPiSystemDelta(baseSections, nextSections, [], currentToolNames()), toolsAdded: currentToolNames(), toolSurfaceMode },
    content: `Activated ${decision.resolvedMode} with ${activeTools.length} tools (prefix=${activePrompt.stablePrefixHash}).`,
  });

  let wirePromptContent = formatWirePromptContent(prompt, hasUserImages, allowImages, options.coordinationContext);
  const { activeEntries } = projectBranchEntries(priorBranch);
  const messages: WireConversationMessage[] = [
    ...messagesFromProjection(activeEntries, true, allowImages),
    { role: 'user', content: wirePromptContent, ...(validUserImages ? { images: validUserImages } : {}), ...(userDocs ? { documents: userDocs } : {}) },
  ];
  const totalUsage: WireTokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let lastTurnUsage: WireTokenUsage | undefined;
  let lastThresholdUsage: WireTokenUsage | undefined;
  let lastUsageBaselineEstimated: number | undefined;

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
  const priorRead = readStateFromProjection(activeEntries);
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
    announcedStepNudgesUsed: 0,
  };
  let lastCheckSize = 0;
  let overflowRecoveriesUsed = 0;
  let streamResumesUsed = 0;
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

  const pendingCallEntryIds = new Map<string, string>();
  const lastToolResultMeta = new Map<string, { entryId: string; tokenEstimate?: number }>();
  let lastExecutedTool: { status: 'completed' | 'blocked' | 'failed'; content: string; isError: boolean } | null = null;

  const hooks = createLoopHooks({
    hookRunner: options.hookRunner, sessionId, runId: options.runId, workspaceRoot: workspace.rootDir, signal, appendEntry,
  });

  const emitToolExchange = (
    call: WireToolCall,
    status: 'completed' | 'blocked' | 'failed',
    content: string,
    isError: boolean,
    diffStat?: { additions: number; deletions: number; patch?: string },
    toolImages?: WireImageAttachment[],
  ): void => {
    lastExecutedTool = { status, content, isError };
    const { callEntry, resultEntry, wireMessage } = buildToolExchangeRecords({
      call, status, content, isError, allowImages, diffStat, toolImages,
    });
    const reservedCallId = pendingCallEntryIds.get(call.id);
    if (reservedCallId) pendingCallEntryIds.delete(call.id);
    appendEntry(callEntry, reservedCallId);
    const persistedResult = appendEntry(resultEntry);
    lastToolResultMeta.set(call.id, { entryId: persistedResult.id, tokenEstimate: persistedResult.tokenEstimate });
    messages.push(wireMessage);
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
    const meta = lastToolResultMeta.get(call.id);
    if (meta) lastToolResultMeta.delete(call.id);
    onLoopEvent?.(buildToolEndSseEvent({ sessionId, turn, call, status, isError, content, startedMs, recoverable, meta }));
  };

  const injectSteerMessages = (turn: number, cleaned: WireUserMessage[]): void => {
    const normalized = normalizeSteerMessagesForWire(cleaned, allowImages);
    for (const item of normalized) {
      const attachment = { ...(item.images ? { images: item.images } : {}), ...(item.documents ? { documents: item.documents } : {}) };
      const steerEntry = appendEntry({ kind: 'user', title: 'Live Steer Instruction', content: item.content, ...attachment });
      if (!options.turnId) activeTurnId = steerEntry.id;
      messages.push({ role: 'user', content: item.content, ...attachment });
    }
    const steerIds = cleaned.flatMap((item) => item.steerId ? [item.steerId] : []);
    onLoopEvent?.({ type: 'steer_applied', sessionId, turn, messages: normalized.map((item) => item.content), steerIds });
  };

  const drainCleanSteers = () => (hostHandlers.drainSteerMessages?.() ?? []).filter(message => Boolean(message.content.trim()) || (allowImages && Boolean(message.images?.length)) || Boolean(message.documents?.length));
  const applyPendingSteerMessages = (turn: number): boolean => {
    const cleaned = drainCleanSteers();
    if (cleaned.length === 0) return false;
    injectSteerMessages(turn, cleaned);
    return true;
  };

  const injectGuardNudge = (title: string, content: string): void => {
    appendEntry({ kind: 'user', title, content, toolStatus: 'blocked' });
    messages.push({ role: 'user', content });
  };
  const meter = () => contextMeter(activePrompt.systemBlocks, activeTools, messages, activeModel.contextWindow, lastThresholdUsage, protocolUsed);
  const stageCompaction = (request: CheckpointRequest, baselineMessages: WireConversationMessage[] = messages): StagedCheckpoint =>
    prepareCheckpoint({
      request, entries, leaf: lastEntryId, messages: baselineMessages, system: activePrompt.systemBlocks, tools: activeTools, protocol: protocolUsed,
      currentPromptId: currentPrompt.id, currentPrompt: wirePromptContent,
      keepRecentTokens: options.keepRecentTokens, readFiles: readFilesSet, todos, constraints: activeDecision.enabledGuards,
      modifiedFiles: [...new Set([...priorModifiedPaths, ...workspaceFilesModified])],
    });
  const commitCompaction = (staged: StagedCheckpoint) =>
    commitStagedCompaction({
      staged, signal, sessionId, messages, appendEntry, onLoopEvent,
      onCommitted: (compaction) => {
        compactionsTriggered++;
        lastThresholdUsage = undefined;
        lastUsageBaselineEstimated = undefined;
        if (compaction.foldOnly) {
          lastCheckSize = meter().estimatedTokens;
          return;
        }
        frozenMemory = memoryStore.getState();
        frozenSkills = skillsRegistry.list();
        skillsDirty = false;
        branchSlot.detachForCompaction(entries, lastEntryId);
        const refreshed = resolveSystemPrompt();
        activePrompt = refreshed.prompt;
        onLoopEvent?.({ type: 'prompt_compiled', sessionId, prompt: activePrompt, fromCache: refreshed.fromCache });
        lastCheckSize = meter().estimatedTokens;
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
      ...(turnsExecuted > 0 && lastTurnUsage ? { lastTurnUsage } : {}),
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

  const emitRunError = (turn: number, message: string, extra?: { code?: string; aborted?: boolean }): void => {
    onLoopEvent?.(buildRunErrorSseEvent({
      sessionId, turn, message, ...extra, turnsExecuted, totalUsage, lastTurnUsage, hasRecordedUsage: hasUsageMetrics(totalUsage),
    }));
  };

  const finalizeLiveDag = (outcome: 'completed' | 'failed' | 'aborted', entry?: SessionTreeEntry): void => {
    if (!liveDagNodes) return;
    liveDagNodes = finalizeDagNodes(liveDagNodes, outcome);
    if (entry) entry.dagSnapshot = cloneDagNodes(liveDagNodes);
    onLoopEvent?.({ type: 'dag_update', sessionId, nodes: cloneDagNodes(liveDagNodes) });
  };

  const finishAborted = (turn: number) => {
    finalizeLiveDag('aborted');
    emitRunError(turn, ABORTED_LOOP_MESSAGE, { aborted: true });
    return buildResult(false, turnsExecuted > 0, ABORTED_LOOP_MESSAGE);
  };

  const finishFailed = (turn: number, message: string) => {
    finalizeLiveDag('failed');
    emitRunError(turn, message);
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
      if (dagOut.wirePromptContent) wirePromptContent = dagOut.wirePromptContent;
      if (dagOut.modelChanged) {
        const next = applyWave2ModelTransition({
          options, nextModel: dagOut.activeModel, activeDecision, activeEffort, allowImages,
          contextBrief: dagOut.contextBrief, messages, branchSlot, entries, lastEntryId,
        });
        ({ activeModel, activeDecision, activeEffort, allowImages, resolvedModel, resolvedProvider, protocolUsed } = next);
        if (next.wirePromptContent !== undefined) wirePromptContent = next.wirePromptContent;
        const refreshed = resolveSystemPrompt();
        activePrompt = refreshed.prompt;
        if (!refreshed.fromCache) onLoopEvent?.({ type: 'prompt_compiled', sessionId, prompt: activePrompt, fromCache: false });
      }
    }
  }

  if (subagentDepth === 0) {
    options.onSteerImagesReady?.(allowImages);
    await hooks.onTaskStart(prompt, messages);
    if (signal?.aborted) return finishAborted(0);
  }

  let wireTools = activeTools.slice();
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (signal?.aborted) return finishAborted(turn);

    const assistantEntryId = allocateEntryId();
    const appendAssistant: typeof appendEntry = partial => appendEntry(partial, assistantEntryId);
    onLoopEvent?.({ type: 'turn_start', sessionId, turn, assistantEntryId });
    const toolsChanged = wireTools.length !== activeTools.length;
    const cacheInvalidated = !branchSlot.hasCurrent();
    if (toolsChanged || skillsDirty || cacheInvalidated) {
      if (toolsChanged) wireTools = activeTools.slice();
      if (toolsChanged || skillsDirty) branchSlot.detachForPromptChange(entries, lastEntryId);
      if (skillsDirty || cacheInvalidated) {
        frozenSkills = skillsRegistry.list();
        skillsDirty = false;
      }
      const refreshed = resolveSystemPrompt();
      activePrompt = refreshed.prompt;
      if (!refreshed.fromCache) {
        onLoopEvent?.({ type: 'prompt_compiled', sessionId, prompt: activePrompt, fromCache: false });
      }
    }
    if (thresholdPct > 0 && activeModel.contextWindow > 0) {
      const size = estimateThresholdContextTokens({
        currentEstimatedTokens: meter().estimatedTokens,
        lastTurnUsage: lastThresholdUsage,
        lastUsageBaselineEstimated,
      });
      if (size > activeModel.contextWindow * thresholdPct / 100 && size > lastCheckSize) {
        const committed = compact({ trigger: 'threshold', summary: 'Earlier context', goal: prompt, keepRecentTurns });
        if (!committed) lastCheckSize = size;
      }
    }
    if (subagentDepth > 0 && turn > 1 && turn === maxTurns) injectGuardNudge('Final Report Turn', FINAL_REPORT_NUDGE);
    let streamedText = '';
    const invokeWireTurn = (overrideMessages?: WireConversationMessage[]) => {
      streamedText = '';
      const genParams = options.generationParams;
      return streamTurn({
        endpointBase, apiKey, sessionId, model: activeModel, effort: activeEffort,
        systemBlocks: activePrompt.systemBlocks, messages: (overrideMessages ?? messages).slice(), tools: wireTools,
        ...(genParams ? { generationParams: genParams } : {}),
        ...(genParams?.temperature !== undefined ? { temperature: genParams.temperature } : {}),
        ...(genParams?.topP !== undefined ? { topP: genParams.topP } : {}),
        maxOutputTokens: genParams?.maxOutputTokens ?? (activeModel.maxOutputTokens > 0 ? activeModel.maxOutputTokens : undefined), signal,
        onEvent: (event) => {
          if (event.type === 'thinking_delta') {
            onStreamDelta?.({ kind: 'thinking', text: event.delta, turn });
            onLoopEvent?.({ type: 'thinking_delta', sessionId, turn, delta: event.delta });
          } else if (event.type === 'text_delta') {
            streamedText += event.delta;
            onStreamDelta?.({ kind: 'text', text: event.delta, turn });
            onLoopEvent?.({ type: 'text_delta', sessionId, turn, delta: event.delta });
          }
        },
      });
    };

    let turnUsageBaselineEstimated = meter().estimatedTokens;
    let turnRes = await invokeWireTurn();
    if (!turnRes.ok) {
      const recovery = await recoverContextOverflow({
        initialResult: turnRes,
        goal: prompt,
        overflowRecoveriesUsed,
        signal,
        onProtocolUsed: (protocol) => { protocolUsed = protocol; },
        onAttemptUsage: (usage) => { accumulateUsage(totalUsage, usage); },
        stageCompaction,
        invokeWireTurn,
        commitCompaction,
      });
      turnRes = recovery.turnRes;
      overflowRecoveriesUsed = recovery.overflowRecoveriesUsed;
      if (recovery.committed) turnUsageBaselineEstimated = meter().estimatedTokens;
    }

    turnsExecuted += 1;
    accumulateUsage(totalUsage, turnRes.usage);
    if (hasUsageMetrics(turnRes.usage)) {
      lastTurnUsage = { ...turnRes.usage };
      lastThresholdUsage = lastTurnUsage;
      lastUsageBaselineEstimated = turnUsageBaselineEstimated;
    }
    if (firstTtftMs === undefined) firstTtftMs = turnRes.ttftMs;
    if (turnRes.resolvedModel) resolvedModel = turnRes.resolvedModel;
    if (turnRes.resolvedProvider) resolvedProvider = turnRes.resolvedProvider;
    protocolUsed = turnRes.protocolUsed;

    if (signal?.aborted) return finishAborted(turn);
    if (!turnRes.ok) {
      if (turnRes.streamInterrupted) {
        recordInterruptedAssistantTurn({ turn, resolvedModel, streamedText, turnRes, appendEntry: appendAssistant, messages });
      }
      if (canResumeInterruptedTurn(turnRes, streamResumesUsed, turn, maxTurns)) {
        streamResumesUsed += 1;
        recordGuard('stream-interruption-resume');
        injectGuardNudge('Stream Interruption Resume', STREAM_RESUME_NUDGE);
        applyPendingSteerMessages(turn);
        continue;
      }
      const errMsg = describeTurnFailure(turnRes, streamResumesUsed);
      const errCode = classifyRunError({ message: errMsg });
      const errEntry = appendEntry({ kind: 'assistant', title: `Turn #${turn} Error`, content: errMsg, modelId: resolvedModel, toolStatus: 'failed', isError: true, errorCode: errCode });
      finalizeLiveDag('failed', errEntry);
      emitRunError(turn, errMsg, { code: errCode });
      return buildResult(false, turnsExecuted > 1, errMsg);
    }

    streamResumesUsed = 0;
    const assistantEntry = recordAssistantTurn({
      turn, resolvedModel, turnRes, appendEntry: appendAssistant, messages,
    });

    if (turnRes.toolCalls.length === 0) {
      if (turn < maxTurns && applyPendingSteerMessages(turn)) continue;
      if (evaluatePostTurnCompletionGuards({
        decision: activeDecision, turn, maxTurns, turnText: turnRes.text, entries, activeLeafId: lastEntryId,
        assistantEntry, workspaceFilesModified, todos, state: postTurnGuardState,
        recordGuard, appendEntry, messages,
      })) {
        continue;
      }
      if (subagentDepth === 0) {
        await hooks.onTaskComplete(prompt, turnsExecuted, workspaceFilesModified, true);
      }
      finalizeLiveDag('completed', assistantEntry);
      emitRunDone(turnsExecuted);
      return buildResult(true, true);
    }

    const emitToolStart = (c: WireToolCall) => emitToolStartForLoop({ sessionId, turn, call: c, allocateEntryId, pendingCallEntryIds, onLoopEvent });
    const emitTurnToolEnd = (c: WireToolCall, st: 'completed' | 'blocked' | 'failed', err: boolean, msg: string, startedMs: number) => emitToolEnd(turn, c, st, err, msg, startedMs);
    if (turnRes.stopReason === 'length') {
      recordGuard('truncated-tool-reject');
      const rejectMsg = '[GUARD:truncated-tool-reject] Model hit max_tokens while emitting tool arguments; tool execution rejected to prevent corrupted edits. Split the change into smaller steps.';
      rejectTruncatedToolCalls({ toolCalls: turnRes.toolCalls, rejectMsg, emitToolStart, emitToolExchange, emitToolEnd: emitTurnToolEnd });
      if (turn < maxTurns) applyPendingSteerMessages(turn);
      continue;
    }

    let pendingCheckpoint: CheckpointRequest | undefined;
    let pausedResult: LiveAgentLoopResult['pausedForApproval'] | undefined;
    let fatalApprovalError: string | undefined;
    const deferredPostToolNotes: string[] = [];
    const prefetchedByIndex: PrefetchedToolMap = new Map();
    const prefetchedSubagents: PrefetchedSubagentMap = new Map();
    const consumedToolIndices = new Set<number>();
    const consumedSubagentIndices = new Set<number>();
    const skipRemaining = (fromIndex: number, reason: string, isError: boolean) =>
      skipRemainingBatchToolCalls({
        toolCalls: turnRes.toolCalls, fromIndex, reason, isError, prefetchedByIndex, prefetchedSubagents,
        emitToolStart, emitToolExchange, emitToolEnd: emitTurnToolEnd,
      });
    const batchAbort = new AbortController();
    if (signal?.aborted) batchAbort.abort();
    const onParentAbort = () => batchAbort.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
    for (let callIdx = 0; callIdx < turnRes.toolCalls.length; callIdx += 1) {
      if (signal?.aborted) break;
      const call = turnRes.toolCalls[callIdx]!;

      const subParentOptions = activeModel === options.model && activeDecision === decision ? options : { ...options, model: activeModel, decision: activeDecision };
      if (!options.hookRunner) {
        const prefetch = {
          callIdx, toolCalls: turnRes.toolCalls, toolSchemaMap, deferredToolPool, decision: activeDecision, permissionPolicy,
          autoApprove: options.autoApprove, sessionAllowedTools, getSessionAllowedTools: options.getSessionAllowedTools,
          lastCallName, lastCallSig, lastCallInput, consecutiveRepeats, signal: batchAbort.signal,
        };
        planConcurrentReadonlyPrefetch({
          ...prefetch, prefetchedByIndex, hasCatchAllExtraExecutor, extraToolNames,
          workspace, codemodeRunner, readTokensByPath, lastKnownContentByPath, sessionId,
          nextCheckpointId,
          hostHandlers, memoryStore, skillsRegistry,
        });

        planConcurrentReadonlySubagents({
          ...prefetch, prefetchedSubagents, parentOptions: subParentOptions, parentHostHandlers: hostHandlers,
          subagentDepth, maxTurns, runLoop: runAdaptiveAgentLoop,
        });
      }

      const prefetchedEntry = prefetchedByIndex.get(callIdx);
      const prefetchedSub = prefetchedSubagents.get(callIdx);
      const toolStartMs = prefetchedEntry?.startedMs ?? prefetchedSub?.startedMs ?? Date.now();
      const toolCallEntryId = emitToolStart(call);

      const repeatCheck = evaluateRepeatCallStep({
        call, lastCallName, lastCallInput, lastCallSig, consecutiveRepeats, enabledGuards: activeDecision.enabledGuards,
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

      const gateOutcome = await gateAndActivateToolCall({
        call, toolSchemaMap, deferredToolPool, activeTools, nextSections,
        hasCatchAllExtraExecutor, readonlySubagent, options, permissionPolicy,
        sessionAllowedTools, extraToolAliases, signal, appendEntry, emitToolExchange,
        emitToolEnd: (c, st, isErr, msg, recoverable) => emitToolEnd(turn, c, st, isErr, msg, toolStartMs, recoverable),
      });
      if (typeof gateOutcome === 'object') {
        fatalApprovalError = gateOutcome.message;
        skipRemaining(callIdx, `[Skipped due to approval error: ${call.name}]`, true);
        break;
      }
      if (signal?.aborted || gateOutcome === 'aborted') break;
      if (gateOutcome === 'skip') continue;

      const emitPreHookEnd = (c: WireToolCall, st: 'completed' | 'blocked' | 'failed', isErr: boolean, msg: string) =>
        emitToolEnd(turn, c, st, isErr, msg, toolStartMs);
      const preHookOutcome = await hooks.onPreToolUse(call, deferredPostToolNotes, emitToolExchange, emitPreHookEnd);
      if (preHookOutcome === 'aborted') break;
      if (preHookOutcome === 'blocked') {
        if (signal?.aborted) break;
        continue;
      }
      if (signal?.aborted) {
        settleAbortedToolCall({ call, emitToolExchange, emitToolEnd: emitPreHookEnd });
        break;
      }

      lastExecutedTool = null;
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
        const sub = await executeDelegatedSubagentForLoop({
          call, callIdx, prefetchedSub, consumedSubagentIndices,
          parentOptions: subParentOptions, parentHostHandlers: hostHandlers, parentTurnId: activeTurnId,
          sessionAllowedTools, subagentDepth, maxTurns, runLoop: runAdaptiveAgentLoop,
          lastKnownContentByPath, readTokensByPath, totalUsage,
          recordModified, recordGuard, checkpoints, appendEntry,
        });
        pauseForApproval = sub.pauseForApproval;
        if (signal?.aborted) {
          settleAbortedToolCall({
            call, content: sub.outcome.content, diffStat: sub.outcome.diffStat,
            emitToolExchange, emitToolEnd: (c, st, isErr, msg) => emitToolEnd(turn, c, st, isErr, msg, toolStartMs),
          });
          break;
        }
        const st = pauseForApproval ? 'blocked' : sub.outcome.ok ? 'completed' : 'failed';
        emitToolExchange(call, st, sub.outcome.content, !sub.outcome.ok, sub.outcome.diffStat);
        emitToolEnd(turn, call, st, !sub.outcome.ok, sub.outcome.content, toolStartMs);
      } else {
        let extraHandled = false;
        if (options.extraToolExecutor && (extraToolNames.has(call.name) || hasCatchAllExtraExecutor)) {
          const originalExtraName = extraToolAliases.get(call.name);
          const executor: NonNullable<LiveAgentLoopOptions['extraToolExecutor']> = originalExtraName
            ? (c, opts) => options.extraToolExecutor!({ ...c, name: originalExtraName }, opts)
            : options.extraToolExecutor;
          extraHandled = (await executeExtraToolSafely({
            call, executor, signal, readTokensByPath, lastKnownContentByPath, extraToolAliases,
            allowFallthrough: hasCatchAllExtraExecutor && !extraToolNames.has(call.name) && toolSchemaMap.has(call.name),
            emitToolExchange: (c, st, msg, isErr) => emitToolExchange(c, st, msg, isErr),
            emitToolEnd: (c, st, isErr, msg) => emitToolEnd(turn, c, st, isErr, msg, toolStartMs),
          })) !== 'fallthrough';
        }
        if (!extraHandled) {
          let outcome: Awaited<ReturnType<typeof dispatchWorkspaceOrCodemodeTool>>;
          if (prefetchedEntry) {
            outcome = await consumePrefetchedToolEntry({
              entry: prefetchedEntry, callIdx, consumedToolIndices, readTokensByPath, lastKnownContentByPath,
            });
          } else {
            outcome = await dispatchWorkspaceOrCodemodeTool({
              call, decision: activeDecision, workspace, codemodeRunner, readTokensByPath, lastKnownContentByPath,
              sessionId, turnId: activeTurnId, entryId: toolCallEntryId, nextCheckpointId,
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
          recordOutcomeCheckpoints({ sessionId, outcome, checkpoints, onLoopEvent });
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

      if (lastExecutedTool && !signal?.aborted) {
        await hooks.onPostToolUse(call, lastExecutedTool, Math.max(0, Date.now() - toolStartMs), deferredPostToolNotes);
      }

      if (pauseForApproval) {
        if (signal?.aborted) break;
        const pauseStatus = await handlePostToolApprovalPause({
          pauseForApproval, call, turn, sessionId, options, signal, appendEntry, deferredPostToolNotes,
        });
        if (typeof pauseStatus === 'object') {
          fatalApprovalError = pauseStatus.message;
          skipRemaining(callIdx, `[Skipped due to approval error: ${pauseForApproval.code}]`, true);
          break;
        }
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
      pendingCallEntryIds.clear();
      lastToolResultMeta.clear();
      batchAbort.abort();
      signal?.removeEventListener('abort', onParentAbort);
      await drainPrefetchedBatch({
        prefetchedByIndex, prefetchedSubagents, consumedToolIndices, consumedSubagentIndices,
        totalUsage, recordModified, timeoutMs: options.prefetchDrainTimeoutMs,
      });
    }

    if (fatalApprovalError) return finishFailed(turn, fatalApprovalError);
    if (pausedResult) {
      emitRunDone(turnsExecuted);
      return buildResult(true, true, undefined, pausedResult);
    }

    flushDeferredPostToolNotes(deferredPostToolNotes, appendEntry, messages);
    if (signal?.aborted) return finishAborted(turn);

    if (pendingCheckpoint) compact(pendingCheckpoint);
    if (turn < maxTurns) applyPendingSteerMessages(turn);
  }

  return finishFailed(maxTurns, `Reached maxTurns (${maxTurns}) before model produced a final response.`);
}
