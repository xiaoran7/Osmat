import { accumulateUsage } from './agent-context.js';
import type {
  DagNodeState,
  ExtendedHostToolHandlers,
  FileCheckpointRecord,
  HarnessDecision,
  LiveAgentLoopOptions,
  LiveAgentLoopResult,
  ModelDescriptor,
  ReasoningEffort,
  SessionTreeEntry,
  TaskCategory,
  WireConversationMessage,
  WireProtocol,
  WireToolCall,
} from '@osmat/protocol';
import { resolveEffectiveSessionAllowedTools } from './agent-loop-approval.js';
import { formatWirePromptContent, seedPriorMessages } from './agent-loop-helpers.js';
import { readonlySegmentEnd, type PrefetchGuardParams } from './agent-loop-turn-helpers.js';
import { analyzeTaskPrompt, reconcileDecisionForModel, resolveEscalatedEffort } from './adaptive-router.js';
import {
  advanceDagFrontier,
  cloneDagNodes,
  escalateDagNode,
  finalizeDagNodes,
  parseEscalationSignal,
  planFrontierDag,
  resolveModelForDagCategory,
  unskipDownstreamDagNodes,
} from './omo-dag.js';
import { SessionPromptCache } from './system-prompt-engine.js';
import { resolveSubagentReport } from './turn-continuation.js';

/**
 * Isolated subagent delegation, `/compact [focus]` manual slash command parsing,
 * and live OMO Frontier DAG multi-model wave orchestration (`agent-loop-subagents.ts`).
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

let subagentRunSeq = 0;

export function parseManualCompactSlashCommand(prompt: string): { isCompact: true; focus: string } | null {
  const trimmed = prompt.trim();
  if (!/^\/compact(?:\s|$)/i.test(trimmed)) return null;
  const focus = trimmed.replace(/^\/compact\b/i, '').trim();
  return { isCompact: true, focus };
}

export function buildIsolatedSubagentHostHandlers(
  parentHandlers: ExtendedHostToolHandlers,
): ExtendedHostToolHandlers {
  return {
    globFiles: parentHandlers.globFiles,
    grepSearch: parentHandlers.grepSearch,
    codeOutline: parentHandlers.codeOutline,
    symbolSearch: parentHandlers.symbolSearch,
    execTermux: parentHandlers.execTermux,
    phoneScreenLaunch: parentHandlers.phoneScreenLaunch,
    phoneScreenObserve: parentHandlers.phoneScreenObserve,
    phoneScreenAct: parentHandlers.phoneScreenAct,
    androidMediaControl: parentHandlers.androidMediaControl,
    desktopInspect: parentHandlers.desktopInspect,
    desktopAct: parentHandlers.desktopAct,
    webFetch: parentHandlers.webFetch,
    webSearch: parentHandlers.webSearch,
    onCheckpointCreated: parentHandlers.onCheckpointCreated,
    // Strictly isolated: child subagents must NEVER consume parent's live steer queue, overwrite parent's todo list, or invoke parent's skill mutation handler.
    drainSteerMessages: undefined,
    onTodoUpdate: undefined,
    onSkillMutated: undefined,
  };
}

export interface DelegatedSubagentRunParams {
  call: WireToolCall;
  parentOptions: LiveAgentLoopOptions;
  parentHostHandlers: ExtendedHostToolHandlers;
  parentTurnId?: string;
  sessionAllowedTools: Set<string>;
  subagentDepth: number;
  maxTurns: number;
  modelOverride?: ModelDescriptor;
  images?: LiveAgentLoopOptions['images'];
  runLoop: (opts: LiveAgentLoopOptions) => Promise<LiveAgentLoopResult>;
}

export async function runIsolatedDelegatedSubagent(
  params: DelegatedSubagentRunParams,
): Promise<PrefetchedSubagentOutcome> {
  const {
    call,
    parentOptions,
    parentHostHandlers,
    sessionAllowedTools,
    subagentDepth,
    maxTurns,
    modelOverride,
    runLoop,
  } = params;

  if (subagentDepth >= 1) {
    return {
      ok: false,
      content: JSON.stringify({ ok: false, error: 'Nested delegate_subagent calls are capped at depth 1.' }),
    };
  }

  const role = String(call.input.role ?? 'Specialist').trim() || 'Specialist';
  const task = String(call.input.task ?? '').trim();
  const readonly = call.input.readonly !== false;
  const subPath = typeof call.input.subPath === 'string' && call.input.subPath.trim() ? call.input.subPath.trim() : '';
  const subPrompt = subPath ? `[Focus directory: ${subPath}]\n${task}` : task;

  subagentRunSeq += 1;
  const sanitizedCallSuffix = call.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6) || 'c0';
  const childSessionId = `${parentOptions.sessionId}-sub-${subagentRunSeq.toString(36)}-${sanitizedCallSuffix}`;
  const isolatedHandlers = buildIsolatedSubagentHostHandlers(parentHostHandlers);
  const parentCheckpoint = (checkpoint: FileCheckpointRecord) => ({
    ...checkpoint,
    sessionId: parentOptions.sessionId,
    ...(params.parentTurnId ? { turnId: params.parentTurnId } : {}),
  });
  isolatedHandlers.onCheckpointCreated = (checkpoint) => {
    const remapped = parentCheckpoint(checkpoint);
    parentHostHandlers.onCheckpointCreated?.(remapped);
    checkpoint.checkpointId = remapped.checkpointId;
  };

  const scopedCodemodeRunner: LiveAgentLoopOptions['codemodeRunner'] = parentOptions.codemodeRunner
    ? (code, cmOpts) =>
        parentOptions.codemodeRunner!(code, {
          ...cmOpts,
          hostHandlers: isolatedHandlers,
          memoryStore: null,
          sessionId: childSessionId,
        })
    : undefined;

  const effectiveModel = modelOverride ?? parentOptions.model;
  const decision = reconcileDecisionForModel(parentOptions.decision, effectiveModel, parentOptions.diy);
  const childDecision = effectiveModel.id === parentOptions.model.id ? decision : {
    ...decision,
    recommendedEffort: resolveEscalatedEffort(effectiveModel, decision.recommendedEffort, decision.resolvedMode),
  };

  let subRes: LiveAgentLoopResult;
  try {
    subRes = await runLoop({
      ...parentOptions,
      model: effectiveModel,
      decision: childDecision,
      prompt: subPrompt,
      images: params.images,
      documents: undefined,
      sessionId: childSessionId,
      runId: undefined,
      turnId: params.parentTurnId,
      priorEntries: [],
      activeLeafId: null,
      initialTodos: [],
      initialMemory: undefined,
      memoryStore: undefined,
      onMemoryMutated: undefined,
      codemodeRunner: scopedCodemodeRunner,
      coordinationContext: undefined,
      extraTools: undefined,
      extraToolExecutor: undefined,
      maxTurns: Math.min(10, Math.max(4, Math.floor(maxTurns / 2))),
      subagentDepth: subagentDepth + 1,
      readonlySubagent: readonly,
      sessionAllowedTools: Array.from(resolveEffectiveSessionAllowedTools(sessionAllowedTools, parentOptions.getSessionAllowedTools)),
      getSessionAllowedTools: parentOptions.getSessionAllowedTools,
      onAllowToolInSession: (toolName) => {
        if (!parentOptions.getSessionAllowedTools && sessionAllowedTools.has(toolName)) return;
        sessionAllowedTools.add(toolName);
        parentOptions.onAllowToolInSession?.(toolName);
      },
      promptCache: new SessionPromptCache(),
      hostHandlers: isolatedHandlers,
      drainSteerMessages: undefined,
      onTodoUpdate: undefined,
      onSkillMutated: undefined,
      startInstruction: `You are a delegated child specialist (${role}, access=${readonly ? 'readonly' : 'readwrite'}). Complete the subtask thoroughly and return a concise, verified report with concrete file paths and facts.`,
      onEntry: undefined,
      onStreamDelta: undefined,
      onCheckpointCreated: undefined,
      onLoopEvent: event => {
        if (event.type === 'checkpoint_created') {
          parentOptions.onLoopEvent?.({ ...event, sessionId: parentOptions.sessionId, checkpoint: parentCheckpoint(event.checkpoint) });
        }
      },
    });
  } catch (error) {
    return failedSubagent(error);
  }

  const ok = subRes.ok && !subRes.pausedForApproval;
  const lastReply = [...subRes.entries].reverse().find((e) => e.kind === 'assistant' && e.content)?.content ?? '';
  let diffStat: { additions: number; deletions: number } | undefined;
  if (subRes.workspaceFilesModified.length > 0) {
    diffStat = { additions: 0, deletions: 0 };
    for (const entry of subRes.entries) {
      if (entry.kind === 'tool_result' && entry.diffStat) {
        diffStat.additions += entry.diffStat.additions;
        diffStat.deletions += entry.diffStat.deletions;
      }
    }
  }
  return {
    ok,
    subResult: { ...subRes, checkpoints: subRes.checkpoints?.map(parentCheckpoint) },
    ...(diffStat ? { diffStat } : {}),
    content: JSON.stringify({
      ok,
      pausedForApproval: subRes.pausedForApproval,
      role,
      readonly,
      modelUsed: subRes.resolvedModel,
      turnsExecuted: subRes.turnsExecuted,
      filesModified: subRes.workspaceFilesModified,
      report: resolveSubagentReport(subRes, lastReply).slice(0, 8_000),
      ...(subRes.errorMessage ? { error: subRes.errorMessage } : {}),
    }),
  };
}

export function propagateSubagentDenialEntries(params: {
  call: WireToolCall;
  childEntries: readonly SessionTreeEntry[];
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
}): void {
  const role = String(params.call.input.role ?? 'Specialist').trim() || 'Specialist';
  for (const entry of params.childEntries) {
    if (entry.kind !== 'approval_gate' || !entry.content?.startsWith('[USER_DENIED_APPROVAL]')) continue;
    params.appendEntry({
      kind: 'approval_gate',
      title: `Subagent Approval Denied (${role}, ${params.call.id}: ${entry.toolName ?? 'tool'})`,
      toolCallId: entry.toolCallId ?? params.call.id,
      toolName: entry.toolName,
      toolStatus: 'blocked',
      content: entry.content,
    });
  }
}

export interface LiveOmoDagPreludeResult {
  nodes: DagNodeState[];
  contextBrief: string;
  activeModel: ModelDescriptor;
  escalated: boolean;
  totalUsage: LiveAgentLoopResult['totalUsage'];
  aborted?: boolean;
}

/**
 * Executes Wave 1 (`explore` + `quick`) of a live OMO Frontier DAG in parallel using
 * real models resolved from `availableModels` by `tierScore`, emitting `dag_update` SSE events
 * and handling `ESCALATE: <category>` architectural upgrades dynamically.
 */
export async function executeLiveOmoDagPrelude(params: {
  options: LiveAgentLoopOptions;
  parentHostHandlers: ExtendedHostToolHandlers;
  sessionAllowedTools: Set<string>;
  surface: 'desktop' | 'android';
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  runLoop: (opts: LiveAgentLoopOptions) => Promise<LiveAgentLoopResult>;
}): Promise<LiveOmoDagPreludeResult | null> {
  const { options, parentHostHandlers, sessionAllowedTools, surface, appendEntry, runLoop } = params;
  if (options.signal?.aborted) return null;
  const available = options.availableModels;
  if (!available || available.length === 0) return null;

  const effectiveEndpoint = options.endpointBase || options.diy.liveApiEndpoint;
  const profile = analyzeTaskPrompt(options.prompt, surface);
  if (options.images?.length) profile.hasVisualInput = true;
  let dag = planFrontierDag(profile, options.model, available, effectiveEndpoint);
  const emitDag = (snapshot: DagNodeState[]): void => {
    options.onLoopEvent?.({
      type: 'dag_update',
      sessionId: options.sessionId,
      nodes: cloneDagNodes(snapshot),
    });
  };
  emitDag(dag);

  const wave1Nodes = dag.filter((n) => n.dependsOn.length === 0 && n.status === 'ready');
  if (wave1Nodes.length === 0) {
    return {
      nodes: dag,
      contextBrief: '',
      activeModel: options.model,
      escalated: false,
      totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
  }

  dag = dag.map((n) =>
    wave1Nodes.some((w) => w.id === n.id) ? { ...n, status: 'running', residency: 'resident' } : n,
  );
  emitDag(dag);

  const totalUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const maxReportChars = 2_400;
  const wave1Results = await Promise.all(
    wave1Nodes.map(async (node) => {
      const started = Date.now();
      const workerModel = resolveModelForDagCategory(node.category, options.model, available, effectiveEndpoint);
      const taskPrompt =
        node.id === 'dag-explore'
          ? `Explore the workspace structure, key files, and architectural dependencies relevant to:\n${options.prompt}\nIf you detect high architectural complexity requiring frontier reasoning, emit "ESCALATE: deep-high — <reason>" on its own line in your report.`
          : `Extract baseline constraints, tests, and verification criteria relevant to:\n${options.prompt}`;
      const call: WireToolCall = {
        id: `dag_${node.id}`,
        name: 'delegate_subagent',
        input: { role: node.title, task: taskPrompt, readonly: true },
        inputJson: JSON.stringify({ role: node.title, task: taskPrompt, readonly: true }),
      };
      const out = await runIsolatedDelegatedSubagent({
        call,
        parentOptions: options,
        parentHostHandlers,
        sessionAllowedTools,
        subagentDepth: 0,
        maxTurns: 8,
        modelOverride: workerModel,
        images: node.category === 'multimodal-looker' && workerModel.modalities.input.includes('image')
          ? options.images
          : undefined,
        runLoop,
      });
      if (out.subResult) {
        accumulateUsage(totalUsage, out.subResult.totalUsage);
      }
      let report = '';
      try {
        const parsed = JSON.parse(out.content) as { report?: string; error?: string };
        report = parsed.report || parsed.error || out.content;
      } catch {
        report = out.content;
      }
      // Truncating a line can hide a directive or turn an example into one.
      const last = out.subResult?.entries.findLast((entry) => entry.kind === 'assistant');
      return {
        nodeId: node.id,
        ok: out.ok,
        signal: out.ok && last?.content && !last.toolCalls?.length ? parseEscalationSignal(last.content) : null,
        report: report.slice(0, maxReportChars),
        durationMs: Math.max(1, Date.now() - started),
        modelUsed: workerModel.id,
      };
    }),
  );

  if (options.signal?.aborted) {
    dag = finalizeDagNodes(dag, 'aborted');
    emitDag(dag);
    return {
      nodes: dag,
      contextBrief: '',
      activeModel: options.model,
      escalated: false,
      totalUsage,
      aborted: true,
    };
  }

  let escalated = false;
  let escalationTarget: TaskCategory | null = null;
  let escalationReason = '';

  const byId = new Map(wave1Results.map((r) => [r.nodeId, r]));
  dag = advanceDagFrontier(
    dag.map((n) => {
      const r = byId.get(n.id);
      if (!r) return n;
      if (r.signal && !escalationTarget) {
        escalationTarget = r.signal.targetCategory;
        escalationReason = r.signal.reason.slice(0, maxReportChars);
      }
      return {
        ...n,
        assignedModel: r.modelUsed,
        status: r.ok ? 'completed' : 'failed',
        residency: 'persisted_only',
        durationMs: r.durationMs,
        summary: r.report.slice(0, 220),
      };
    }),
  );

  const hasWave1Success = wave1Results.some((r) => r.ok);
  let activeModel = hasWave1Success
    ? resolveModelForDagCategory('deep-low', options.model, available, effectiveEndpoint)
    : options.model;
  const deepNode = dag.find((n) => n.id === 'dag-deep-low');
  if (deepNode && (deepNode.status === 'ready' || deepNode.status === 'skipped')) {
    dag = unskipDownstreamDagNodes(
      dag.map((n) =>
        n.id === 'dag-deep-low'
          ? { ...n, assignedModel: activeModel.id, status: 'running', residency: 'resident' }
          : n,
      ),
      'dag-deep-low',
    );
  }

  const wave1Summary = wave1Results
    .map((r) => `[${r.nodeId} (${r.modelUsed}, ${r.ok ? 'ok' : 'failed'})]: ${r.report.slice(0, 500)}`)
    .join('\n\n');

  if (escalationTarget && deepNode) {
    const frontierModel = resolveModelForDagCategory(escalationTarget, options.model, available, effectiveEndpoint);
    activeModel = frontierModel;
    escalated = true;
    dag = escalateDagNode(dag, 'dag-deep-low', escalationTarget, escalationReason, frontierModel.id);
    appendEntry({
      kind: 'mode_handoff',
      title: `DAG Escalation (ESCALATE: ${escalationTarget})`,
      dagSnapshot: cloneDagNodes(dag),
      content: [
        `Escalated to ${escalationTarget} (${frontierModel.id}): ${escalationReason}`,
        wave1Summary,
      ]
        .filter(Boolean)
        .join('\n\n'),
    });
  } else {
    appendEntry({
      kind: 'mode_handoff',
      title: 'DAG Wave 1 Completed (explore + quick)',
      dagSnapshot: cloneDagNodes(dag),
      content: wave1Summary,
    });
  }

  emitDag(dag);
  const contextBrief = [
    '[OMO DAG Wave 1 Parallel Discovery Summary]',
    ...wave1Results.map((r) => `## ${r.nodeId} (${r.modelUsed})\n${r.report}`),
    escalated ? `[Escalated active model to ${activeModel.id} due to: ${escalationReason}]` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return { nodes: dag, contextBrief, activeModel, escalated, totalUsage };
}

export type PrefetchedSubagentOutcome = {
  ok: boolean;
  content: string;
  subResult?: LiveAgentLoopResult;
  diffStat?: { additions: number; deletions: number };
};
export type PrefetchedSubagentMap = Map<number, { startedMs: number; promise: Promise<PrefetchedSubagentOutcome> }>;

function failedSubagent(error: unknown): PrefetchedSubagentOutcome {
  return { ok: false, content: JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) };
}

/**
 * Launches contiguous read-only `delegate_subagent` tool calls in parallel (capped at 4)
 * while respecting write barriers and repeat-call guards.
 */
export function planConcurrentReadonlySubagents(params: PrefetchGuardParams & {
  prefetchedSubagents: PrefetchedSubagentMap;
  parentOptions: LiveAgentLoopOptions;
  parentHostHandlers: ExtendedHostToolHandlers;
  subagentDepth: number;
  maxTurns: number;
  signal: AbortSignal;
  runLoop: (opts: LiveAgentLoopOptions) => Promise<LiveAgentLoopResult>;
}): void {
  const { callIdx, toolCalls, prefetchedSubagents, subagentDepth } = params;
  if (subagentDepth >= 1 || prefetchedSubagents.has(callIdx)) return;
  const segEnd = readonlySegmentEnd(params,
    call => call.name === 'delegate_subagent' && call.input?.readonly !== false, callIdx + 4);
  if (segEnd - callIdx < 2) return;

  const childParentOptions: LiveAgentLoopOptions = { ...params.parentOptions, signal: params.signal };
  for (let k = callIdx; k < segEnd && !params.signal.aborted; k += 1) {
    const batchCall = toolCalls[k]!;
    prefetchedSubagents.set(k, {
      startedMs: Date.now(),
      promise: runIsolatedDelegatedSubagent({
        call: batchCall,
        parentOptions: childParentOptions,
        parentHostHandlers: params.parentHostHandlers,
        sessionAllowedTools: params.sessionAllowedTools,
        subagentDepth,
        maxTurns: params.maxTurns,
        runLoop: params.runLoop,
      }),
    });
  }
}

export async function runOmoDagPreludeForLoop(params: {
  options: LiveAgentLoopOptions;
  parentHostHandlers: ExtendedHostToolHandlers;
  sessionAllowedTools: Set<string>;
  surface: 'desktop' | 'android';
  activeModel: ModelDescriptor;
  totalUsage: LiveAgentLoopResult['totalUsage'];
  messages: Array<{ role: string; content: string }>;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  runLoop: (opts: LiveAgentLoopOptions) => Promise<LiveAgentLoopResult>;
}): Promise<{ nodes: DagNodeState[]; activeModel: ModelDescriptor; modelChanged: boolean; wirePromptContent?: string; contextBrief: string } | null> {
  const dagPrelude = await executeLiveOmoDagPrelude({
    options: params.options,
    parentHostHandlers: params.parentHostHandlers,
    sessionAllowedTools: params.sessionAllowedTools,
    surface: params.surface,
    appendEntry: params.appendEntry,
    runLoop: params.runLoop,
  });
  if (!dagPrelude) return null;
  accumulateUsage(params.totalUsage, dagPrelude.totalUsage);
  if (dagPrelude.aborted) return null;
  let wirePromptContent: string | undefined;
  if (dagPrelude.contextBrief) {
    const lastMsg = params.messages[params.messages.length - 1];
    if (lastMsg && lastMsg.role === 'user') {
      lastMsg.content = `${lastMsg.content}\n\n${dagPrelude.contextBrief}`;
      wirePromptContent = lastMsg.content;
    }
  }
  return {
    nodes: dagPrelude.nodes,
    activeModel: dagPrelude.activeModel,
    modelChanged: dagPrelude.activeModel.id !== params.activeModel.id,
    wirePromptContent,
    contextBrief: dagPrelude.contextBrief,
  };
}

export function applyWave2ModelTransition(params: {
  options: LiveAgentLoopOptions;
  nextModel: ModelDescriptor;
  activeDecision: HarnessDecision;
  activeEffort: ReasoningEffort;
  allowImages: boolean;
  contextBrief: string;
  messages: WireConversationMessage[];
  branchSlot: {
    detachForCompaction: (entries: readonly SessionTreeEntry[], currentLeafId: string | null) => void;
    detachForPromptChange: (entries: readonly SessionTreeEntry[], currentLeafId: string | null) => void;
  };
  entries: readonly SessionTreeEntry[];
  lastEntryId: string | null;
}): {
  activeModel: ModelDescriptor;
  activeDecision: HarnessDecision;
  activeEffort: ReasoningEffort;
  allowImages: boolean;
  resolvedModel: string;
  resolvedProvider: string;
  protocolUsed: WireProtocol;
  wirePromptContent?: string;
} {
  const { options, nextModel, contextBrief, messages, branchSlot, entries, lastEntryId } = params;
  const activeDecision = reconcileDecisionForModel(params.activeDecision, nextModel, options.diy);
  const allowImages = !activeDecision.enabledGuards.includes('multimodal-context-firewall');
  const activeEffort = resolveEscalatedEffort(nextModel, params.activeEffort, activeDecision.resolvedMode);
  let wirePromptContent: string | undefined;

  if (allowImages !== params.allowImages) {
    const hasUserImages = Boolean(options.images?.length);
    const validUserImages = hasUserImages && allowImages ? options.images : undefined;
    const userDocs = options.documents?.length ? options.documents : undefined;
    const basePrompt = formatWirePromptContent(options.prompt, hasUserImages, allowImages, options.coordinationContext);
    wirePromptContent = contextBrief ? (basePrompt ? `${basePrompt}\n\n${contextBrief}` : contextBrief) : basePrompt;
    messages.splice(
      0,
      messages.length,
      ...seedPriorMessages(options.priorEntries, options.activeLeafId, allowImages),
      {
        role: 'user',
        content: wirePromptContent,
        ...(validUserImages ? { images: validUserImages } : {}),
        ...(userDocs ? { documents: userDocs } : {}),
      },
    );
    branchSlot.detachForCompaction(entries, lastEntryId);
  } else {
    branchSlot.detachForPromptChange(entries, lastEntryId);
  }

  return {
    activeModel: nextModel,
    activeDecision: { ...activeDecision, recommendedEffort: activeEffort },
    activeEffort,
    allowImages,
    resolvedModel: nextModel.id,
    resolvedProvider: nextModel.provider,
    protocolUsed: nextModel.preferredWireApi,
    wirePromptContent,
  };
}

export async function executeDelegatedSubagentForLoop(params: {
  call: WireToolCall;
  callIdx: number;
  prefetchedSub?: { startedMs: number; promise: Promise<PrefetchedSubagentOutcome> };
  consumedSubagentIndices: Set<number>;
  parentOptions: LiveAgentLoopOptions;
  parentHostHandlers: ExtendedHostToolHandlers;
  parentTurnId?: string;
  sessionAllowedTools: Set<string>;
  subagentDepth: number;
  maxTurns: number;
  runLoop: (opts: LiveAgentLoopOptions) => Promise<LiveAgentLoopResult>;
  lastKnownContentByPath: Map<string, string>;
  readTokensByPath: Map<string, string>;
  totalUsage: LiveAgentLoopResult['totalUsage'];
  recordModified: (normPath: string) => void;
  recordGuard: (guardId: string) => void;
  checkpoints: FileCheckpointRecord[];
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
}): Promise<{ outcome: PrefetchedSubagentOutcome; pauseForApproval?: { code: string; reason: string } }> {
  const { call, callIdx, prefetchedSub, consumedSubagentIndices } = params;
  if (prefetchedSub) consumedSubagentIndices.add(callIdx);
  let outcome: PrefetchedSubagentOutcome;
  try {
    outcome = prefetchedSub
      ? await prefetchedSub.promise
      : await runIsolatedDelegatedSubagent({
          call,
          parentOptions: params.parentOptions,
          parentHostHandlers: params.parentHostHandlers,
          parentTurnId: params.parentTurnId,
          sessionAllowedTools: params.sessionAllowedTools,
          subagentDepth: params.subagentDepth,
          maxTurns: params.maxTurns,
          runLoop: params.runLoop,
        });
  } finally {
    if (call.input.readonly === false) {
      params.lastKnownContentByPath.clear();
      params.readTokensByPath.clear();
    }
  }
  let pauseForApproval: { code: string; reason: string } | undefined;
  const child = outcome.subResult;
  if (child) {
    accumulateUsage(params.totalUsage, child.totalUsage);
    for (const p of child.workspaceFilesModified) params.recordModified(p);
    for (const guard of child.guardsTriggered) params.recordGuard(guard);
    if (child.checkpoints) params.checkpoints.push(...child.checkpoints);
    propagateSubagentDenialEntries({ call, childEntries: child.entries, appendEntry: params.appendEntry });
    pauseForApproval = child.pausedForApproval;
  }
  return { outcome, pauseForApproval };
}
