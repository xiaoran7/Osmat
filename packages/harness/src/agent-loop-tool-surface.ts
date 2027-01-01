import type {
  HarnessDecision,
  LiveAgentLoopOptions,
  PermissionPolicy,
  SessionTreeEntry,
  WireToolCall,
  WireToolSchema,
} from '@osmat/protocol';
import {
  NON_SESSION_BYPASSABLE_APPROVAL_CODES,
  evaluateToolApprovalRequirement,
  isReadonlyToolCall,
  isStrictReadonlyToolName,
  resolveEffectiveSessionAllowedTools,
} from './agent-loop-approval.js';
import {
  ABORTED_LOOP_MESSAGE,
  resolveEffectiveLeafId,
  validateToolCallArguments,
} from './agent-loop-helpers.js';
import { buildHarnessToolSchemas } from './agent-tools.js';
import { buildPiSystemDelta, sessionBranch } from './pi-sovereign.js';
import { buildToolSearchSchema } from './production-tool-schemas.js';
import { rankDeferredTools } from './tool-search.js';

/**
 * Osmat Agent Loop Tool Surface & Deferred Activation Helpers (`agent-loop-tool-surface.ts`).
 * Extracted from `agent-loop.ts` and `agent-loop-turn-helpers.ts` for strict single-file hygiene:
 * - Tiered tool surface initialization and prior discovery replay
 * - Progressive `tool_search` and post-gate deferred tool auto-activation
 * - Pre-execution validation and approval gate sequencing
 * Author: Tanner
 */

const PLAN_MODE_RETAINED_BUILTINS = new Set([
  'todo_write',
  'context_checkpoint',
  'delegate_subagent',
]);

function shouldSkipSystemDeltaHydration(entry: SessionTreeEntry): boolean {
  const delta = entry.systemDelta;
  if (!delta) return true;
  if (delta.toolSurfaceMode === 'full') return true;
  if (delta.toolSurfaceMode === 'tiered') return false;
  return entry.harnessMode !== 'pi-sovereign'
    && Boolean(delta.sectionsChanged && Object.keys(delta.sectionsChanged).length > 0);
}

export function initializeLoopToolSurface(params: {
  options: Pick<LiveAgentLoopOptions, 'tieredTools' | 'allowedToolNames' | 'extraTools' | 'extraToolExecutor' | 'priorEntries' | 'activeLeafId' | 'webSearchMode'>;
  priorBranch?: readonly SessionTreeEntry[];
  decision: HarnessDecision;
  surface: 'desktop' | 'android';
  adbConnected: boolean;
  subagentDepth: number;
  readonlySubagent: boolean;
  permissionPolicy?: PermissionPolicy;
}): {
  activeTools: WireToolSchema[];
  deferredToolPool: WireToolSchema[];
  toolSchemaMap: Map<string, WireToolSchema>;
  extraToolNames: Set<string>;
  extraToolAliases: Map<string, string>;
  hasCatchAllExtraExecutor: boolean;
  toolSurfaceMode: 'tiered' | 'full';
} {
  const { options, decision, surface, adbConnected, subagentDepth, readonlySubagent, permissionPolicy } = params;
  const planMode = !readonlySubagent && permissionPolicy === 'plan';
  const readonlyOnly = readonlySubagent || planMode;
  const tiered = options.tieredTools ?? decision.resolvedMode === 'pi-sovereign';
  const webSearchMode = options.webSearchMode ?? 'auto';
  const allowedName = (name: string) =>
    (webSearchMode !== 'off' || name !== 'web_search')
    && (!options.allowedToolNames || options.allowedToolNames.has(name));
  const allowed = (tool: WireToolSchema) => allowedName(tool.name);
  const rawBaseTools = buildHarnessToolSchemas(decision, {
    tiered, surface, adbConnected, subagentDepth, readonlyOnly,
  });
  const retainedPlanBuiltins = planMode
    ? buildHarnessToolSchemas(decision, { surface, adbConnected, subagentDepth }).filter(
        (tool) => PLAN_MODE_RETAINED_BUILTINS.has(tool.name) && !rawBaseTools.some((bt) => bt.name === tool.name),
      )
    : [];
  const baseTools = [...rawBaseTools, ...retainedPlanBuiltins].filter(allowed);
  const fullSurfaceTools = tiered && !readonlyOnly
    ? buildHarnessToolSchemas(decision, { surface, adbConnected, subagentDepth })
    : [];
  const deferredToolPool: WireToolSchema[] = fullSurfaceTools.filter(
    (s) => allowed(s) && !baseTools.some((bt) => bt.name === s.name),
  );
  const builtInNames = new Set([...rawBaseTools, ...retainedPlanBuiltins, ...fullSurfaceTools].map((tool) => tool.name));
  builtInNames.add('tool_search');
  const usedNames = new Set<string>(builtInNames);
  const extraResolved: WireToolSchema[] = [];
  const extraToolAliases = new Map<string, string>();
  if (options.extraTools?.length && !readonlySubagent) {
    for (const tool of options.extraTools) {
      let exposedName = tool.name;
      if (usedNames.has(exposedName)) {
        exposedName = `extra__${tool.name}`;
        let suffix = 2;
        while (usedNames.has(exposedName)) {
          exposedName = `extra__${tool.name}__${suffix}`;
          suffix += 1;
        }
      }
      if (planMode && (exposedName !== tool.name || !isStrictReadonlyToolName(exposedName))) continue;
      usedNames.add(exposedName);
      if (!allowedName(exposedName)) continue;
      if (exposedName !== tool.name) {
        extraToolAliases.set(exposedName, tool.name);
        extraResolved.push({ ...tool, name: exposedName });
      } else {
        extraResolved.push(tool);
      }
    }
  }
  const activeTools: WireToolSchema[] = [...baseTools];
  if (tiered) deferredToolPool.push(...extraResolved);
  else activeTools.push(...extraResolved);
  if (webSearchMode === 'on' && allowedName('web_search') && !activeTools.some((t) => t.name === 'web_search')) {
    const deferredIdx = deferredToolPool.findIndex((t) => t.name === 'web_search');
    if (deferredIdx >= 0) {
      activeTools.push(deferredToolPool.splice(deferredIdx, 1)[0]!);
    } else {
      const schema = buildHarnessToolSchemas(decision, { surface, adbConnected, subagentDepth, readonlyOnly })
        .find((t) => t.name === 'web_search');
      if (schema) activeTools.push(schema);
    }
  }
  if (deferredToolPool.length > 0 && !activeTools.some((t) => t.name === 'tool_search')) {
    activeTools.push(buildToolSearchSchema());
  }
  const toolSchemaMap = new Map<string, WireToolSchema>(activeTools.map((t) => [t.name, t]));
  // The session cache can point at a sibling branch. Replay the actual discoveries, even before a checkpoint.
  if (tiered && options.priorEntries?.length && deferredToolPool.length) {
    const available = new Map(deferredToolPool.map(tool => [tool.name, tool]));
    const restore = (name: string) => {
      const schema = available.get(name);
      if (!schema || toolSchemaMap.has(name)) return;
      activeTools.push(schema);
      toolSchemaMap.set(name, schema);
    };
    const branch = params.priorBranch ?? sessionBranch(options.priorEntries, resolveEffectiveLeafId(options.priorEntries, options.activeLeafId));
    for (let i = 0; i < branch.length; i += 1) {
      const entry = branch[i]!;
      if (entry.kind === 'system_delta') {
        if (shouldSkipSystemDeltaHydration(entry)) continue;
        const next = branch[i + 1];
        const pairedResult = next?.kind === 'tool_call' && next.toolName === 'tool_search'
          ? (branch[i + 2]?.toolCallId && next.toolCallId && branch[i + 2]!.toolCallId !== next.toolCallId ? undefined : branch[i + 2])
          : next;
        if (
          pairedResult?.kind === 'tool_result'
          && pairedResult.toolName === 'tool_search'
          && pairedResult.toolStatus !== 'blocked'
          && pairedResult.toolStatus !== 'failed'
          && !pairedResult.isError
          && pairedResult.content
        ) {
          try {
            const activated = JSON.parse(pairedResult.content)?.activated;
            if (Array.isArray(activated)) {
              const activatedNames = new Set(activated.map((tool: { name?: unknown }) => tool?.name));
              const deltaTools = Array.isArray(entry.systemDelta?.toolsAdded) ? entry.systemDelta.toolsAdded : [];
              if (deltaTools.every((name) => typeof name !== 'string' || !available.has(name) || activatedNames.has(name))) {
                continue;
              }
            }
          } catch { /* Fall back to system_delta.toolsAdded when tool_search result is truncated. */ }
        }
        if (Array.isArray(entry.systemDelta?.toolsAdded)) {
          for (const toolName of entry.systemDelta.toolsAdded) {
            if (typeof toolName === 'string') restore(toolName);
          }
        }
        continue;
      }
      if (entry.kind !== 'tool_result' || !entry.toolName || entry.toolStatus === 'blocked' || entry.toolStatus === 'failed') continue;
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
  const hasCatchAllExtraExecutor = Boolean(options.extraToolExecutor && !options.extraTools?.length && !options.allowedToolNames && !readonlyOnly);
  const toolSurfaceMode: 'tiered' | 'full' = tiered ? 'tiered' : 'full';
  return { activeTools, deferredToolPool, toolSchemaMap, extraToolNames, extraToolAliases, hasCatchAllExtraExecutor, toolSurfaceMode };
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
  const q = String(call.input.query ?? '').trim();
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
      systemDelta: {
        ...buildPiSystemDelta(nextSections, nextSections, prevNames, activeTools.map((t) => t.name)),
        toolsAdded: addedNames,
        toolSurfaceMode: 'tiered',
      },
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

export function resolveToolSchemaForCall(
  callName: string,
  toolSchemaMap: ReadonlyMap<string, WireToolSchema>,
  deferredToolPool: readonly WireToolSchema[],
): WireToolSchema | undefined {
  return toolSchemaMap.get(callName) ?? deferredToolPool.find((s) => s.name === callName);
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
    systemDelta: {
      ...buildPiSystemDelta(params.nextSections, params.nextSections, prevNames, params.activeTools.map((t) => t.name)),
      toolSurfaceMode: 'tiered',
    },
    content: `Auto-activated deferred tool on direct call: ${deferredSchema.name}`,
  });
}

export function settleAbortedToolCall(params: {
  call: WireToolCall;
  content?: string;
  diffStat?: { additions: number; deletions: number; patch?: string };
  emitToolExchange: (
    call: WireToolCall,
    status: 'completed' | 'blocked' | 'failed',
    content: string,
    isError: boolean,
    diffStat?: { additions: number; deletions: number; patch?: string },
  ) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', isError: boolean, content: string) => void;
}): void {
  const message = params.content?.trim() ? params.content : ABORTED_LOOP_MESSAGE;
  params.emitToolExchange(params.call, 'failed', message, true, params.diffStat);
  params.emitToolEnd(params.call, 'failed', true, message);
}

export type PreToolApprovalOutcome = 'proceed' | 'blocked' | 'aborted' | { kind: 'error'; message: string };
export type GateToolCallOutcome = 'proceed' | 'skip' | 'aborted' | { kind: 'error'; message: string };

export function extractApprovalErrorText(err: unknown): string {
  if (err instanceof Error) return err.message.trim();
  if (typeof err === 'string') return err.trim();
  if (err && typeof err === 'object') {
    const maybeMessage = (err as { message?: unknown }).message;
    if (typeof maybeMessage === 'string' && maybeMessage.trim()) return maybeMessage.trim();
    try {
      const json = JSON.stringify(err);
      if (json && json !== '{}') return json;
    } catch { /* fall through */ }
  }
  if (err === null || err === undefined) return '';
  try {
    return String(err).trim();
  } catch {
    return '';
  }
}

export function formatApprovalErrorMessage(toolName: string, err: unknown): string {
  const detail = extractApprovalErrorText(err) || 'Unknown approval error';
  return `[APPROVAL_ERROR] Tool "${toolName}" approval failed: ${detail}`;
}

export async function enforcePreToolApprovalGate(params: {
  call: WireToolCall;
  options: LiveAgentLoopOptions;
  permissionPolicy: PermissionPolicy;
  sessionAllowedTools: Set<string>;
  extraToolAliases?: ReadonlyMap<string, string>;
  signal?: AbortSignal;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  emitToolExchange: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', isError: boolean, content: string) => void;
}): Promise<PreToolApprovalOutcome> {
  if (params.permissionPolicy === 'plan') return 'proceed';
  const effectiveSessionAllowedTools = resolveEffectiveSessionAllowedTools(
    params.sessionAllowedTools,
    params.options.getSessionAllowedTools,
  );
  const approvalReq = evaluateToolApprovalRequirement({
    call: params.call,
    policy: params.permissionPolicy,
    autoApprove: params.options.autoApprove,
    sessionAllowedTools: effectiveSessionAllowedTools,
    extraToolAliases: params.extraToolAliases,
  });
  if (!approvalReq) return 'proceed';
  if (!params.options.awaitToolApproval) {
    if (approvalReq.code === 'CATASTROPHIC_SHELL_COMMAND') {
      const blockedMsg = `[APPROVAL_REQUIRED] ${approvalReq.reason} (no interactive approval handler available; blocked fail-closed).`;
      params.appendEntry({
        kind: 'approval_gate',
        title: `Approval Required (${params.call.name})`,
        toolCallId: params.call.id,
        toolName: params.call.name,
        toolStatus: 'blocked',
        content: blockedMsg,
      });
      params.emitToolExchange(params.call, 'blocked', blockedMsg, true);
      params.emitToolEnd(params.call, 'blocked', true, blockedMsg);
      return 'blocked';
    }
    return 'proceed';
  }
  let decisionRes: Awaited<ReturnType<NonNullable<LiveAgentLoopOptions['awaitToolApproval']>>>;
  try {
    decisionRes = await params.options.awaitToolApproval({
      toolCallId: params.call.id,
      toolName: params.call.name,
      input: params.call.input,
      ...approvalReq,
    });
  } catch (err) {
    if (params.signal?.aborted) {
      const abortReason = extractApprovalErrorText(err) || ABORTED_LOOP_MESSAGE;
      settleAbortedToolCall({
        call: params.call,
        content: abortReason,
        emitToolExchange: params.emitToolExchange,
        emitToolEnd: params.emitToolEnd,
      });
      return 'aborted';
    }
    const errMsg = formatApprovalErrorMessage(params.call.name, err);
    params.emitToolExchange(params.call, 'failed', errMsg, true);
    params.emitToolEnd(params.call, 'failed', true, errMsg);
    return { kind: 'error', message: errMsg };
  }
  if (params.signal?.aborted) {
    const abortReason = (!decisionRes.approved && decisionRes.reason?.trim()) || ABORTED_LOOP_MESSAGE;
    settleAbortedToolCall({
      call: params.call,
      content: abortReason,
      emitToolExchange: params.emitToolExchange,
      emitToolEnd: params.emitToolEnd,
    });
    return 'aborted';
  }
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
  if (decisionRes.allowInSession && !NON_SESSION_BYPASSABLE_APPROVAL_CODES.has(approvalReq.code)) {
    params.sessionAllowedTools.add(params.call.name);
    params.options.onAllowToolInSession?.(params.call.name);
  }
  return 'proceed';
}

export async function gateAndActivateToolCall(params: {
  call: WireToolCall;
  toolSchemaMap: Map<string, WireToolSchema>;
  deferredToolPool: readonly WireToolSchema[];
  activeTools: WireToolSchema[];
  nextSections: Record<string, string>;
  hasCatchAllExtraExecutor: boolean;
  readonlySubagent: boolean;
  options: LiveAgentLoopOptions;
  permissionPolicy: PermissionPolicy;
  sessionAllowedTools: Set<string>;
  extraToolAliases?: ReadonlyMap<string, string>;
  signal?: AbortSignal;
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  emitToolExchange: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', content: string, isError: boolean) => void;
  emitToolEnd: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', isError: boolean, content: string, recoverable?: boolean) => void;
}): Promise<GateToolCallOutcome> {
  const {
    call, toolSchemaMap, deferredToolPool, activeTools, nextSections,
    hasCatchAllExtraExecutor, readonlySubagent, options, permissionPolicy,
    sessionAllowedTools, extraToolAliases, signal, appendEntry, emitToolExchange, emitToolEnd,
  } = params;

  if (permissionPolicy === 'plan' && !isReadonlyToolCall(call, extraToolAliases)) {
    const planMsg = `[PLAN_MODE_READONLY] Tool "${call.name}" is blocked in read-only Plan Mode. Switch out of Plan Mode to modify files or execute mutating commands.`;
    emitToolExchange(call, 'blocked', planMsg, true);
    emitToolEnd(call, 'blocked', true, planMsg);
    return 'skip';
  }

  const resolvedToolSchema = resolveToolSchemaForCall(call.name, toolSchemaMap, deferredToolPool);
  if (!resolvedToolSchema && !hasCatchAllExtraExecutor) {
    const unauthMsg = `[UNAUTHORIZED_TOOL] Tool "${call.name}" is not enabled in this runtime profile${readonlySubagent ? ' (readonly subagent)' : ''}.`;
    emitToolExchange(call, 'blocked', unauthMsg, true);
    emitToolEnd(call, 'blocked', true, unauthMsg);
    return 'skip';
  }

  if (call.parseError) {
    const parseMsg = `Malformed tool JSON arguments: ${call.parseError}`;
    emitToolExchange(call, 'failed', parseMsg, true);
    emitToolEnd(call, 'failed', true, parseMsg);
    return 'skip';
  }

  const validationErr = validateToolCallArguments(call, resolvedToolSchema);
  if (validationErr) {
    emitToolExchange(call, 'failed', `[VALIDATION_ERROR] ${validationErr}`, true);
    emitToolEnd(call, 'failed', true, `[VALIDATION_ERROR] ${validationErr}`, true);
    return 'skip';
  }

  const approvalOutcome = await enforcePreToolApprovalGate({
    call, options, permissionPolicy, sessionAllowedTools, extraToolAliases, signal, appendEntry,
    emitToolExchange,
    emitToolEnd: (c, st, isErr, msg) => emitToolEnd(c, st, isErr, msg),
  });
  if (typeof approvalOutcome === 'object') return approvalOutcome;
  if (approvalOutcome === 'aborted') return 'aborted';
  if (approvalOutcome === 'blocked') return signal?.aborted ? 'aborted' : 'skip';
  if (signal?.aborted) {
    settleAbortedToolCall({
      call,
      emitToolExchange,
      emitToolEnd: (c, st, isErr, msg) => emitToolEnd(c, st, isErr, msg),
    });
    return 'aborted';
  }

  maybeAutoActivateDeferredTool({
    callName: call.name, toolSchemaMap, deferredToolPool, activeTools, nextSections, appendEntry,
  });
  return 'proceed';
}
