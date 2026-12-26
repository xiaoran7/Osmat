import type {
  CompactionPayload, ContextEditPayload, RunStreamSseEvent, SessionTreeEntry, TodoChecklistItem,
  WireConversationMessage, WireProtocol, WireTokenUsage, WireToolSchema, WireTurnResult,
} from '@osmat/protocol';
import {
  buildStructuredCompactionSummary,
  estimateTranscriptTokens,
  findAssistantCutEntryId,
  findFirstKeptEntryId,
  isContextOverflowError,
  isCountedUserTurnEntry,
  MAX_SUMMARY_READ_FILES,
  isManualCompactMetaEntry,
  messagesFromProjection,
} from './agent-loop-helpers.js';
import { estimateEntryTokens, projectBranchEntries, sessionBranch } from './pi-sovereign.js';
import {
  compactSingleLine,
  extractAgedCheckpointSignals,
  normalizeCompactionDoneItems,
  selectBoundedDoneItems,
  selectBoundedKeyDecisions,
} from './checkpoint-extractor.js';
import { collectCompactionCarryover } from './compaction-carryover.js';

export interface CheckpointRequest {
  trigger: CompactionPayload['trigger'];
  summary: string;
  goal: string;
  keepRecentTurns: number;
  foldOnly?: boolean;
  forceFoldAllToolResults?: boolean;
  nextSteps?: string[];
  keyDecisions?: string[];
}

const MEMORY_MANAGE_TOOL_RE = /^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$/i;

function isMemoryManageToolName(toolName?: string): boolean {
  const clean = toolName?.trim();
  return Boolean(clean && MEMORY_MANAGE_TOOL_RE.test(clean));
}

export function recallSession(entries: SessionTreeEntry[], leaf: string | null, query: string) {
  const term = query.trim().toLowerCase();
  const matches = [];
  for (const entry of sessionBranch(entries, leaf).reverse()) {
    if (entry.kind !== 'user' && entry.kind !== 'assistant' && entry.kind !== 'tool_result') continue;
    if (entry.toolName === 'context_checkpoint' || isMemoryManageToolName(entry.toolName) || !entry.content) continue;
    const index = entry.content.toLowerCase().indexOf(term);
    if (index < 0) continue;
    matches.push({ id: entry.id, role: entry.kind, tool: entry.toolName,
      text: entry.content.slice(Math.max(0, index - 120), index + 360) });
    if (matches.length === 6) break;
  }
  return matches;
}

export function hasUsageMetrics(usage: WireTokenUsage): boolean {
  return usage.reported !== false && (
    usage.inputTokens > 0 || usage.outputTokens > 0 || (usage.totalInputTokens ?? 0) > 0 ||
    (usage.cacheInputTokens ?? 0) > 0 || usage.cacheReadTokens > 0 || usage.cacheWriteTokens > 0
  );
}

export function resolveReportedPromptTokens(usage?: WireTokenUsage): number | undefined {
  if (!usage || !hasUsageMetrics(usage)) return undefined;
  const nonNeg = (value: number | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  const totalInput = nonNeg(usage.totalInputTokens);
  if (totalInput > 0) return totalInput;
  const cacheInput = nonNeg(usage.cacheInputTokens);
  const input = nonNeg(usage.inputTokens);
  const cacheTotal = nonNeg(usage.cacheReadTokens) + nonNeg(usage.cacheWriteTokens);
  const resolved = Math.max(input, cacheInput, cacheTotal);
  return resolved > 0 ? resolved : undefined;
}

export function estimateThresholdContextTokens(params: {
  currentEstimatedTokens: number;
  lastTurnUsage?: WireTokenUsage;
  lastUsageBaselineEstimated?: number;
}): number {
  const currentEstimated = Math.max(0, params.currentEstimatedTokens);
  const reportedPromptTokens = resolveReportedPromptTokens(params.lastTurnUsage);
  if (reportedPromptTokens === undefined) return currentEstimated;
  const baseline = Math.max(0, params.lastUsageBaselineEstimated ?? currentEstimated);
  const postTurnDelta = Math.max(0, currentEstimated - baseline);
  return Math.max(currentEstimated, reportedPromptTokens + postTurnDelta);
}

export function accumulateUsage(total: WireTokenUsage, turn: WireTokenUsage) {
  const prevInputTokens = total.inputTokens;
  total.inputTokens += turn.inputTokens;
  total.outputTokens += turn.outputTokens;
  total.cacheReadTokens += turn.cacheReadTokens;
  total.cacheWriteTokens += turn.cacheWriteTokens;
  const turnTotalInput =
    turn.totalInputTokens ??
    (turn.cacheInputTokens !== undefined ? Math.max(turn.inputTokens, turn.cacheInputTokens) : turn.inputTokens);
  if (total.totalInputTokens !== undefined) {
    total.totalInputTokens += turnTotalInput;
  } else if (turn.totalInputTokens !== undefined || turnTotalInput > turn.inputTokens) {
    total.totalInputTokens = Math.max(0, prevInputTokens) + turnTotalInput;
  }
  if (turn.cacheInputTokens !== undefined) {
    total.cacheInputTokens = (total.cacheInputTokens ?? 0) + turn.cacheInputTokens;
  }
  if (turn.reported === true) {
    total.reported = true;
  } else if (turn.reported === false && total.reported === undefined) {
    total.reported = false;
  }
}

export function estimateToolSchemasTokens(tools?: readonly WireToolSchema[]): number {
  return tools?.length ? Math.ceil(JSON.stringify(tools).length / 4) : 0;
}

export function contextMeter(system: string[], tools: WireToolSchema[], messages: WireConversationMessage[],
  window: number, usage: WireTokenUsage, protocol: WireProtocol) {
  const estimatedTokens = estimateTranscriptTokens(system, messages, protocol) + estimateToolSchemasTokens(tools);
  return {
    estimatedTokens,
    window,
    ...(usage.cacheInputTokens
      ? {
          cacheReadTokens: usage.cacheReadTokens,
          cacheInputTokens: usage.cacheInputTokens,
          ...(usage.cacheWriteTokens > 0 ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        }
      : {}),
    ...(usage.reported !== undefined ? { usageReported: usage.reported } : {}),
  };
}

const UNRESOLVED_COMMAND_STATUSES = new Set(['queued', 'indeterminate', 'pending']);
const MAX_RETAINED_PC_SESSIONS = 8;

function isUnresolvedCommandStatus(status?: string): boolean {
  return !status || UNRESOLVED_COMMAND_STATUSES.has(status.toLowerCase());
}

interface PcSessionState {
  runnerId: string;
  hubSessionId: string;
  cursor: number;
  commandId?: string;
  status?: string;
  state?: string;
  code?: string;
  hasMore?: boolean;
}

function isPriorityPcSession(session: PcSessionState): boolean {
  return (Boolean(session.commandId) && isUnresolvedCommandStatus(session.status)) ||
    session.state?.toLowerCase() === 'running' ||
    session.hasMore === true;
}

function selectRetainedPcSessions(all: PcSessionState[], cap = MAX_RETAINED_PC_SESSIONS): PcSessionState[] {
  if (all.length <= cap) return all;
  const kept = new Set<number>();
  const priority: number[] = [];
  const other: number[] = [];
  all.forEach((session, idx) => {
    if (isPriorityPcSession(session)) priority.push(idx);
    else other.push(idx);
  });
  if (priority.length >= cap) {
    for (const idx of priority.slice(-cap)) kept.add(idx);
  } else {
    for (const idx of priority) kept.add(idx);
    for (const idx of other.slice(-(cap - priority.length))) kept.add(idx);
  }
  return all.filter((_, idx) => kept.has(idx));
}

// Rebuild chronologically per (runnerId, hubSessionId) with reset-aware cursor tracking and unresolved commandId retention.
function pcSessionNotes(branch: SessionTreeEntry[]) {
  const sessions = new Map<string, PcSessionState>();
  for (const entry of branch) {
    if (entry.kind !== 'tool_result' || entry.toolName !== 'pc_control' || !entry.content) continue;
    let data: Record<string, unknown> | undefined;
    try { data = JSON.parse(entry.content)?.data; } catch { continue; }
    const runnerId = typeof data?.runnerId === 'string' ? data.runnerId.trim() : '';
    const hubSessionId = typeof data?.hubSessionId === 'string' ? data.hubSessionId.trim() : '';
    if (
      !runnerId ||
      !hubSessionId ||
      typeof data?.cursor !== 'number' || !Number.isSafeInteger(data.cursor) || data.cursor < 0
    ) continue;
    const key = JSON.stringify([runnerId, hubSessionId]);
    const prev = sessions.get(key);
    const isReset = data.reset === true;
    const cursor = prev && !isReset ? Math.max(prev.cursor, data.cursor) : data.cursor;
    const isLocal = data.local === true;
    const hasMore = data.has_more === true ? true : undefined;
    const incomingCommandId = typeof data.commandId === 'string' && data.commandId.trim() ? data.commandId.trim() : undefined;
    const incomingStatus = typeof data.status === 'string' && data.status.trim() ? data.status.trim() : undefined;
    const incomingState = typeof data.state === 'string' && data.state.trim() ? data.state.trim() : undefined;
    const incomingCode = typeof data.code === 'string' && data.code.trim() ? data.code.trim() : undefined;

    let commandId: string | undefined;
    let status: string | undefined;
    let code: string | undefined;
    if (incomingCommandId) {
      const sameCmd = prev?.commandId === incomingCommandId;
      status = incomingStatus ?? (sameCmd ? prev?.status : undefined);
      code = incomingCode ?? (sameCmd && !incomingStatus ? prev?.code : undefined);
      commandId = isLocal && !isUnresolvedCommandStatus(status) ? undefined : incomingCommandId;
    } else if (incomingStatus && !isUnresolvedCommandStatus(incomingStatus)) {
      commandId = undefined;
      status = incomingStatus;
      code = incomingCode;
    } else if (prev?.commandId && isUnresolvedCommandStatus(prev.status)) {
      commandId = prev.commandId;
      status = incomingStatus ?? prev.status;
      code = incomingCode ?? prev.code;
    } else {
      commandId = undefined;
      status = incomingStatus;
      code = incomingCode;
    }

    sessions.delete(key);
    sessions.set(key, {
      runnerId,
      hubSessionId,
      cursor,
      commandId,
      status,
      state: incomingState ?? prev?.state,
      code,
      hasMore,
    });
  }
  return selectRetainedPcSessions(Array.from(sessions.values())).reverse().map(({ runnerId, hubSessionId, cursor, commandId, status, state, code, hasMore }) =>
    `pc_control read_session: ${JSON.stringify({ runnerId, hubSessionId, commandId, after: cursor, status, state, code, ...(hasMore ? { has_more: true } : {}) })}`,
  );
}

const FAILED_TOOL_FOLD_HEAD_CHARS = 120;
const FAILED_TOOL_FOLD_TAIL_CHARS = 120;

function formatFoldedToolResultSummary(
  entry: SessionTreeEntry,
  requestSummary: string,
  allowFailed: boolean,
): string | null {
  if (entry.kind !== 'tool_result') return null;
  const hasImages = Boolean(entry.images?.length);
  const raw = entry.content ?? '';
  if (!hasImages && raw.startsWith('[Folded ')) return null;
  const isFailed = Boolean(entry.isError || entry.toolStatus === 'failed');
  if (!isFailed) {
    if (!hasImages && raw.length <= 240) return null;
    return `[Folded by context_checkpoint: ${requestSummary.slice(0, 140)}]`;
  }
  if (!allowFailed) return null;
  if (raw.length > FAILED_TOOL_FOLD_HEAD_CHARS + FAILED_TOOL_FOLD_TAIL_CHARS) {
    const omitted = raw.length - FAILED_TOOL_FOLD_HEAD_CHARS - FAILED_TOOL_FOLD_TAIL_CHARS;
    const head = raw.slice(0, FAILED_TOOL_FOLD_HEAD_CHARS).trimEnd();
    const tail = raw.slice(raw.length - FAILED_TOOL_FOLD_TAIL_CHARS).trimStart();
    const folded = `[Folded failed tool_result]\n${head}\n...[${omitted} chars omitted; use context_checkpoint recall for full output]...\n${tail}`;
    if (folded.length < raw.length) return folded;
  }
  if (!hasImages) return null;
  return raw
    ? `${raw}\n[Images omitted by context_checkpoint; use context_checkpoint recall for full output]`
    : '[Folded failed tool_result: images omitted; use context_checkpoint recall for full output]';
}

// A checkpoint is a view of the active branch. Original tool outputs remain searchable.
export function prepareCheckpoint(params: {
  request: CheckpointRequest;
  entries: SessionTreeEntry[];
  leaf: string | null;
  messages: WireConversationMessage[];
  system: string[];
  tools?: readonly WireToolSchema[];
  protocol: WireProtocol;
  currentPromptId: string;
  currentPrompt: string;
  keepRecentTokens?: number;
  readFiles: Set<string>;
  modifiedFiles: string[];
  todos: TodoChecklistItem[];
  constraints: string[];
}) {
  const { request, entries, leaf, messages, system, protocol } = params;
  const branch = sessionBranch(entries, leaf);
  const rawBranchById = new Map(branch.map((entry) => [entry.id, entry]));
  const { activeEntries } = projectBranchEntries(branch);
  const previous = activeEntries.findLast(entry => entry.kind === 'compaction');
  const previousFull = activeEntries.findLast(entry => entry.kind === 'compaction' && !entry.compaction?.foldOnly);
  const history = activeEntries.filter(entry => entry.kind !== 'compaction' && !isManualCompactMetaEntry(entry));
  const firstKeptEntryId = request.foldOnly ? history[0]?.id ?? null
    : findFirstKeptEntryId(history, request.keepRecentTurns, params.keepRecentTokens);
  const first = branch.find(isCountedUserTurnEntry) ?? branch.find(entry => entry.kind === 'user' && !isManualCompactMetaEntry(entry));
  const primaryGoal = first?.content?.trim() || previous?.compaction?.goal?.trim() || request.goal.trim() || 'Continue the current task';
  const effectiveGoal = request.trigger === 'model-self-checkpoint' && request.goal.trim() ? request.goal.trim() : primaryGoal;
  const trimmedSummary = request.summary.trim();
  const focusNote = request.trigger === 'manual' && trimmedSummary ? `Focus: ${compactSingleLine(trimmedSummary, 220)}` : '';
  const selfCheckpointNote = request.trigger === 'model-self-checkpoint' && trimmedSummary
    ? `checkpoint: ${compactSingleLine(trimmedSummary, 240)}`
    : '';
  const priorDone = normalizeCompactionDoneItems(previous?.compaction?.done, previous?.compaction ? undefined : previous?.content);
  const inProgress = [
    ...new Set(params.todos.filter((t) => t.status === 'in_progress').map((t) => t.title.trim()).filter(Boolean)),
  ];
  const nextSteps = [...new Set((request.nextSteps ?? []).map((s) => s.trim()).filter(Boolean))];
  const baseResume = pcSessionNotes(branch);
  const toolSchemaTokens = estimateToolSchemasTokens(params.tools);
  const tokensBefore = estimateTranscriptTokens(system, messages, protocol) + toolSchemaTokens;

  const stageForCut = (cutEntryId: string | null, foldAllKeptToolResults = false) => {
    const cut = Math.max(0, history.findIndex(entry => entry.id === cutEntryId));
    const kept = history.slice(cut);
    const old = history.slice(0, cut).map((entry) => rawBranchById.get(entry.id) ?? entry);
    const aged = extractAgedCheckpointSignals({ oldEntries: old, branch, firstUserId: first?.id });
    const done = selectBoundedDoneItems({
      priorDone,
      pinnedNew: [...aged.pinnedDone, ...(selfCheckpointNote ? [selfCheckpointNote] : [])],
      genericNew: aged.genericNotes,
    });
    const keyDecisions = selectBoundedKeyDecisions({
      priorDecisions: previous?.compaction?.keyDecisions,
      newDecisions: [
        ...aged.keyDecisions,
        ...(focusNote ? [focusNote] : []),
        ...(request.keyDecisions ?? []).map((item) => compactSingleLine(item, 220)).filter(Boolean),
      ],
    });
    const mergedModifiedFiles = [
      ...new Set([...(previous?.compaction?.modifiedFiles ?? []), ...params.modifiedFiles, ...aged.modifiedFiles]),
    ];
    const { userRules, identifiers } = collectCompactionCarryover({
      oldEntries: old,
      prior: previous?.compaction,
      knownFiles: [...[...params.readFiles].slice(0, MAX_SUMMARY_READ_FILES), ...mergedModifiedFiles],
    });
    const resume = baseResume.slice();
    if (first?.content && first.id !== cutEntryId) resume.unshift(`Initial request: ${compactSingleLine(first.content, 220)}`);
    const summary = buildStructuredCompactionSummary({
      goal: effectiveGoal,
      keyDecisions,
      done,
      inProgress,
      nextSteps,
      resumeState: resume,
      readFiles: params.readFiles,
      modifiedFiles: mergedModifiedFiles,
      todos: params.todos,
      userRules,
      identifiers,
    });

    // Never split an assistant batch, including Gemini thought signatures and Anthropic signed blocks.
    let protectedStart = kept.length;
    let batches = 0;
    for (let i = kept.length - 1; i >= 0; i--) {
      if (kept[i]!.kind === 'assistant' && ++batches === request.keepRecentTurns) {
        protectedStart = i;
        break;
      }
    }
    if (batches < request.keepRecentTurns) protectedStart = 0;
    const foldLimit = foldAllKeptToolResults ? kept.length : protectedStart;
    const edits: ContextEditPayload[] = [];
    for (let index = 0; index < foldLimit; index++) {
      const entry = kept[index]!;
      const foldedSummary = formatFoldedToolResultSummary(entry, request.summary, foldAllKeptToolResults);
      if (!foldedSummary) continue;
      edits.push({ targetEntryId: entry.id, action: 'fold', foldedSummary,
        savedTokens: Math.max(0, estimateEntryTokens(entry) - Math.ceil(foldedSummary.length / 4)) });
      kept[index] = { ...entry, content: foldedSummary, images: undefined };
    }
    const current = kept.findIndex(entry => entry.id === params.currentPromptId);
    if (current >= 0) kept[current] = { ...kept[current]!, content: params.currentPrompt };
    const allowImages = !params.constraints.includes('multimodal-context-firewall');
    const projected = messagesFromProjection(kept, false, allowImages);
    if (request.foldOnly) {
      if (previousFull?.content) {
        projected.unshift({ role: 'user', content: `[Context Checkpoint Summary]\n${previousFull.content}` });
      }
    } else {
      projected.unshift({ role: 'user', content: `[Context Checkpoint Summary]\n${summary}` });
    }
    const tokensAfter = estimateTranscriptTokens(system, projected, protocol);
    const compaction: CompactionPayload = {
      trigger: request.trigger,
      ...(request.foldOnly ? { foldOnly: true } : {}),
      goal: effectiveGoal, constraints: params.constraints,
      ...(userRules.length > 0 ? { userRules } : {}),
      ...(identifiers.length > 0 ? { identifiers } : {}),
      done, inProgress, keyDecisions, nextSteps,
      readFiles: [...params.readFiles], modifiedFiles: mergedModifiedFiles,
      tokensBefore, tokensAfter: tokensAfter + toolSchemaTokens, toolSchemaTokens, firstKeptEntryId: cutEntryId,
    };
    return { projected, edits, summary, compaction };
  };

  const tightestAssistantCutId = () => {
    const assistantCutId = findAssistantCutEntryId(history, request.keepRecentTurns, params.keepRecentTokens);
    const initialCutIdx = Math.max(0, history.findIndex(entry => entry.id === firstKeptEntryId));
    const assistantCutIdx = assistantCutId ? history.findIndex(entry => entry.id === assistantCutId) : -1;
    return assistantCutId && assistantCutIdx > initialCutIdx ? assistantCutId : firstKeptEntryId;
  };
  if (request.trigger === 'overflow-recovery' && !request.foldOnly && request.forceFoldAllToolResults) {
    return stageForCut(tightestAssistantCutId(), true);
  }

  let candidateCutId = firstKeptEntryId;
  let staged = stageForCut(firstKeptEntryId);
  if (
    (request.trigger === 'overflow-recovery' || request.trigger === 'threshold') &&
    !request.foldOnly &&
    staged.compaction.tokensAfter >= staged.compaction.tokensBefore
  ) {
    const assistantCutId = tightestAssistantCutId();
    if (assistantCutId !== firstKeptEntryId) {
      candidateCutId = assistantCutId;
      staged = stageForCut(assistantCutId);
    }
  }
  if (
    request.trigger === 'overflow-recovery' &&
    !request.foldOnly &&
    staged.compaction.tokensAfter >= staged.compaction.tokensBefore
  ) {
    return stageForCut(candidateCutId, true);
  }
  return staged;
}

export type StagedCheckpoint = ReturnType<typeof prepareCheckpoint>;

export function evaluateContextCheckpointCall(params: {
  input: Record<string, unknown>;
  entries: SessionTreeEntry[];
  leaf: string | null;
  prompt: string;
  keepRecentTurns: number;
  hasPending: boolean;
  meter: () => unknown;
}): { content: string; queuedCheckpoint?: CheckpointRequest } {
  const { input, entries, leaf, keepRecentTurns, hasPending, meter } = params;
  const { action, query, summary, goal, nextSteps, keyDecisions } = input;
  if (action === 'inspect') return { content: JSON.stringify(meter()) };
  if (action === 'recall') return { content: JSON.stringify(recallSession(entries, leaf, String(query))) };
  if (hasPending) return { content: JSON.stringify({ queued: false, reason: 'checkpoint_already_queued' }) };
  const parsedKeyDecisions = Array.isArray(keyDecisions)
    ? keyDecisions.map((item) => String(item).trim()).filter(Boolean)
    : undefined;
  return {
    content: JSON.stringify({ queued: true }),
    queuedCheckpoint: {
      trigger: 'model-self-checkpoint',
      summary: String(summary).trim(),
      goal: typeof goal === 'string' ? goal.trim() : '',
      foldOnly: action === 'fold_outputs',
      keepRecentTurns: Number(input.keepRecentTurns ?? (action === 'fold_outputs' ? 1 : keepRecentTurns)),
      nextSteps: Array.isArray(nextSteps) ? nextSteps.map(String) : [],
      ...(parsedKeyDecisions && parsedKeyDecisions.length > 0 ? { keyDecisions: parsedKeyDecisions } : {}),
    },
  };
}

export function canCommitStagedCompaction(staged: StagedCheckpoint, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (staged.compaction.foldOnly && staged.edits.length === 0) return false;
  return staged.compaction.tokensAfter < staged.compaction.tokensBefore;
}

export function commitStagedCompaction(params: {
  staged: StagedCheckpoint;
  signal?: AbortSignal;
  sessionId: string;
  messages: WireConversationMessage[];
  appendEntry: (partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>) => SessionTreeEntry;
  onLoopEvent?: (event: RunStreamSseEvent) => void;
  onCommitted: (compaction: CompactionPayload) => void;
}): CompactionPayload | undefined {
  if (!canCommitStagedCompaction(params.staged, params.signal)) return undefined;
  const { projected, edits, summary, compaction } = params.staged;
  const { trigger, tokensBefore, tokensAfter } = compaction;
  for (const edit of edits) params.appendEntry({ kind: 'context_edit', contextEdit: edit, tokenEstimate: 0 });
  params.appendEntry({
    kind: 'compaction',
    title: `Context Checkpoint (${tokensBefore} -> ${tokensAfter} tokens)`,
    content: summary,
    compaction,
  });
  params.messages.splice(0, params.messages.length, ...projected);
  params.onLoopEvent?.({
    type: 'compaction_done',
    sessionId: params.sessionId,
    trigger,
    tokensBefore,
    tokensAfter,
    summary,
    compaction,
    edits,
  });
  params.onCommitted(compaction);
  return compaction;
}

export async function recoverContextOverflow(params: {
  initialResult: WireTurnResult;
  goal: string;
  overflowRecoveriesUsed: number;
  signal?: AbortSignal;
  onProtocolUsed?: (protocol: WireProtocol) => void;
  stageCompaction: (request: CheckpointRequest) => StagedCheckpoint;
  invokeWireTurn: (overrideMessages: WireConversationMessage[]) => Promise<WireTurnResult>;
  commitCompaction: (staged: StagedCheckpoint) => CompactionPayload | undefined;
}): Promise<{ turnRes: WireTurnResult; overflowRecoveriesUsed: number; committed: boolean }> {
  const maxRecoveries = 2;
  let turnRes = params.initialResult;
  let used = params.overflowRecoveriesUsed;

  if (turnRes.ok || !isContextOverflowError(turnRes.errorMessage) || params.signal?.aborted || used >= maxRecoveries) {
    return { turnRes, overflowRecoveriesUsed: used, committed: false };
  }

  params.onProtocolUsed?.(turnRes.protocolUsed);
  const baseRequest: CheckpointRequest = {
    trigger: 'overflow-recovery',
    summary: 'Context limit',
    goal: params.goal,
    keepRecentTurns: 1,
  };

  const stage1 = params.stageCompaction(baseRequest);
  if (!canCommitStagedCompaction(stage1, params.signal)) {
    return { turnRes, overflowRecoveriesUsed: used, committed: false };
  }

  used += 1;
  turnRes = await params.invokeWireTurn(stage1.projected);
  if (turnRes.ok && !params.signal?.aborted) {
    return { turnRes, overflowRecoveriesUsed: used, committed: Boolean(params.commitCompaction(stage1)) };
  }

  if (!turnRes.ok && isContextOverflowError(turnRes.errorMessage) && !params.signal?.aborted && used < maxRecoveries) {
    params.onProtocolUsed?.(turnRes.protocolUsed);
    const stage2 = params.stageCompaction({ ...baseRequest, forceFoldAllToolResults: true });
    if (
      canCommitStagedCompaction(stage2, params.signal) &&
      stage2.compaction.tokensAfter < stage1.compaction.tokensAfter
    ) {
      used += 1;
      turnRes = await params.invokeWireTurn(stage2.projected);
      if (turnRes.ok && !params.signal?.aborted) {
        return { turnRes, overflowRecoveriesUsed: used, committed: Boolean(params.commitCompaction(stage2)) };
      }
    }
  }

  return { turnRes, overflowRecoveriesUsed: used, committed: false };
}
