import { accumulateUsage } from './agent-context.js';
import type {
  DagNodeState,
  ExtendedHostToolHandlers,
  HarnessDecision,
  LiveAgentLoopOptions,
  LiveAgentLoopResult,
  ModelDescriptor,
  PermissionPolicy,
  SessionTreeEntry,
  TaskCategory,
  WireToolCall,
  WireToolSchema,
} from '@osmat/protocol';
import { analyzeTaskPrompt } from './adaptive-router.js';
import { evaluateConcurrentPrefetchSegment } from './agent-loop-turn-helpers.js';
import {
  advanceDagFrontier,
  cloneDagNodes,
  escalateDagNode,
  parseEscalationSignal,
  planFrontierDag,
  resolveModelForDagCategory,
} from './omo-dag.js';
import { SessionPromptCache } from './system-prompt-engine.js';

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
    onSkillMutated: parentHandlers.onSkillMutated,
    // Strictly isolated: child subagents must NEVER consume parent's live steer queue or overwrite parent's todo list.
    drainSteerMessages: undefined,
    onTodoUpdate: undefined,
  };
}

export interface DelegatedSubagentRunParams {
  call: WireToolCall;
  parentOptions: LiveAgentLoopOptions;
  parentHostHandlers: ExtendedHostToolHandlers;
  sessionAllowedTools: Set<string>;
  subagentDepth: number;
  maxTurns: number;
  modelOverride?: ModelDescriptor;
  runLoop: (opts: LiveAgentLoopOptions) => Promise<LiveAgentLoopResult>;
}

export async function runIsolatedDelegatedSubagent(
  params: DelegatedSubagentRunParams,
): Promise<{ ok: boolean; content: string; subResult?: LiveAgentLoopResult }> {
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

  const subRes = await runLoop({
    ...parentOptions,
    model: modelOverride ?? parentOptions.model,
    prompt: subPrompt,
    images: undefined,
    sessionId: childSessionId,
    runId: undefined,
    priorEntries: [],
    activeLeafId: null,
    initialTodos: [],
    initialMemory: undefined,
    memoryStore: undefined,
    onMemoryMutated: undefined,
    codemodeRunner: undefined,
    coordinationContext: undefined,
    extraTools: undefined,
    extraToolExecutor: undefined,
    maxTurns: Math.min(10, Math.max(4, Math.floor(maxTurns / 2))),
    subagentDepth: subagentDepth + 1,
    readonlySubagent: readonly,
    sessionAllowedTools: Array.from(sessionAllowedTools),
    promptCache: new SessionPromptCache(),
    hostHandlers: isolatedHandlers,
    drainSteerMessages: undefined,
    onTodoUpdate: undefined,
    startInstruction: `You are a delegated child specialist (${role}, access=${readonly ? 'readonly' : 'readwrite'}). Complete the subtask thoroughly and return a concise, verified report with concrete file paths and facts.`,
    onEntry: undefined,
    onStreamDelta: undefined,
    onLoopEvent: undefined,
  });

  const lastReply = [...subRes.entries].reverse().find((e) => e.kind === 'assistant' && e.content)?.content ?? '';
  return {
    ok: subRes.ok,
    subResult: subRes,
    content: JSON.stringify({
      ok: subRes.ok,
      role,
      readonly,
      modelUsed: subRes.resolvedModel,
      turnsExecuted: subRes.turnsExecuted,
      filesModified: subRes.workspaceFilesModified,
      report: lastReply.slice(0, 8_000),
      ...(subRes.errorMessage ? { error: subRes.errorMessage } : {}),
    }),
  };
}

export interface LiveOmoDagPreludeResult {
  nodes: DagNodeState[];
  contextBrief: string;
  activeModel: ModelDescriptor;
  escalated: boolean;
  totalUsage: LiveAgentLoopResult['totalUsage'];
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

  const profile = analyzeTaskPrompt(options.prompt, surface);
  let dag = planFrontierDag(profile, options.model, available);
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
  const wave1Results = await Promise.all(
    wave1Nodes.map(async (node) => {
      const started = Date.now();
      const workerModel = resolveModelForDagCategory(node.category, options.model, available);
      const taskPrompt =
        node.id === 'dag-explore'
          ? `Explore the workspace structure, key files, and architectural dependencies relevant to:\n${options.prompt}\nIf you detect high architectural complexity requiring frontier reasoning, include "ESCALATE: deep-high — <reason>" in your report.`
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
      return {
        nodeId: node.id,
        ok: out.ok,
        report: report.slice(0, 2400),
        durationMs: Math.max(1, Date.now() - started),
        modelUsed: workerModel.id,
      };
    }),
  );

  if (options.signal?.aborted) return null;

  let escalated = false;
  let escalationTarget: TaskCategory | null = null;
  let escalationReason = '';

  const byId = new Map(wave1Results.map((r) => [r.nodeId, r]));
  dag = advanceDagFrontier(
    dag.map((n) => {
      const r = byId.get(n.id);
      if (!r) return n;
      const sig = r.ok ? parseEscalationSignal(r.report) : null;
      if (sig && !escalationTarget) {
        escalationTarget = sig.targetCategory;
        escalationReason = sig.reason;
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

  let activeModel = resolveModelForDagCategory('deep-low', options.model, available);
  const deepNode = dag.find((n) => n.id === 'dag-deep-low');
  if (deepNode && (deepNode.status === 'ready' || deepNode.status === 'skipped')) {
    dag = dag.map((n) =>
      n.id === 'dag-deep-low'
        ? { ...n, status: 'running', residency: 'resident' }
        : n.id === 'dag-claim-receipt' && n.status === 'skipped'
          ? { ...n, status: 'pending' }
          : n,
    );
  }

  if (escalationTarget && deepNode) {
    const frontierModel = resolveModelForDagCategory(escalationTarget, options.model, available);
    activeModel = frontierModel;
    escalated = true;
    dag = escalateDagNode(dag, 'dag-deep-low', escalationTarget, escalationReason, frontierModel.id);
    appendEntry({
      kind: 'mode_handoff',
      title: `DAG Escalation (ESCALATE: ${escalationTarget})`,
      dagSnapshot: cloneDagNodes(dag),
      content: `Wave 1 detected complexity boundary -> escalated to ${escalationTarget} (${frontierModel.id}): ${escalationReason}`,
    });
  } else {
    appendEntry({
      kind: 'mode_handoff',
      title: 'DAG Wave 1 Completed (explore + quick)',
      dagSnapshot: cloneDagNodes(dag),
      content: wave1Results.map((r) => `[${r.nodeId} (${r.modelUsed}, ${r.ok ? 'ok' : 'failed'})]: ${r.report.slice(0, 500)}`).join('\n\n'),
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

export type PrefetchedSubagentOutcome = { ok: boolean; content: string; subResult?: LiveAgentLoopResult };
export type PrefetchedSubagentMap = Map<number, { startedMs: number; promise: Promise<PrefetchedSubagentOutcome> }>;

/**
 * Launches contiguous read-only `delegate_subagent` tool calls in parallel (capped at 4)
 * while respecting write barriers and repeat-call guards.
 */
export function planConcurrentReadonlySubagents(params: {
  callIdx: number;
  toolCalls: readonly WireToolCall[];
  prefetchedSubagents: PrefetchedSubagentMap;
  parentOptions: LiveAgentLoopOptions;
  parentHostHandlers: ExtendedHostToolHandlers;
  toolSchemaMap: ReadonlyMap<string, WireToolSchema>;
  decision: HarnessDecision;
  permissionPolicy: PermissionPolicy;
  sessionAllowedTools: Set<string>;
  lastCallName: string;
  lastCallSig: string | null;
  lastCallInput: unknown;
  consecutiveRepeats: number;
  subagentDepth: number;
  maxTurns: number;
  signal: AbortSignal;
  runLoop: (opts: LiveAgentLoopOptions) => Promise<LiveAgentLoopResult>;
}): void {
  const { callIdx, toolCalls, prefetchedSubagents, subagentDepth } = params;
  if (subagentDepth >= 1 || prefetchedSubagents.has(callIdx)) return;

  const segEnd = evaluateConcurrentPrefetchSegment({
    callIdx,
    toolCalls,
    toolSchemaMap: params.toolSchemaMap,
    decision: params.decision,
    permissionPolicy: params.permissionPolicy,
    sessionAllowedTools: params.sessionAllowedTools,
    lastCallName: params.lastCallName,
    lastCallSig: params.lastCallSig,
    lastCallInput: params.lastCallInput,
    consecutiveRepeats: params.consecutiveRepeats,
    maxBatchSize: 4,
    isCandidateEligible: (cand) => cand.name === 'delegate_subagent' && cand.input?.readonly !== false,
  });
  if (segEnd - callIdx < 2) return;

  const childParentOptions: LiveAgentLoopOptions = { ...params.parentOptions, signal: params.signal };
  for (let k = callIdx; k < segEnd; k += 1) {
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
      }).catch((err) => ({
        ok: false,
        content: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      })),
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
}): Promise<{ nodes: DagNodeState[]; activeModel: ModelDescriptor; modelChanged: boolean } | null> {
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
  if (dagPrelude.contextBrief) {
    const lastMsg = params.messages[params.messages.length - 1];
    if (lastMsg && lastMsg.role === 'user') {
      lastMsg.content = `${lastMsg.content}\n\n${dagPrelude.contextBrief}`;
    }
  }
  return {
    nodes: dagPrelude.nodes,
    activeModel: dagPrelude.activeModel,
    modelChanged: dagPrelude.activeModel.id !== params.activeModel.id,
  };
}
