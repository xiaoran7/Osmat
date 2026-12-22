import type {
  CompactionPayload, ContextEditPayload, SessionTreeEntry, TodoChecklistItem, WireConversationMessage,
  WireProtocol, WireTokenUsage, WireToolSchema,
} from '@osmat/protocol';
import { buildStructuredCompactionSummary, estimateTranscriptTokens, findFirstKeptEntryId, messagesFromProjection } from './agent-loop-helpers.js';
import { estimateEntryTokens, projectBranchEntries, sessionBranch } from './pi-sovereign.js';

export interface CheckpointRequest {
  trigger: CompactionPayload['trigger'];
  summary: string;
  goal: string;
  keepRecentTurns: number;
  foldOnly?: boolean;
  nextSteps?: string[];
}

export function recallSession(entries: SessionTreeEntry[], leaf: string | null, query: string) {
  const term = query.trim().toLowerCase();
  const matches = [];
  for (const entry of sessionBranch(entries, leaf).reverse()) {
    if (entry.kind !== 'user' && entry.kind !== 'assistant' && entry.kind !== 'tool_result') continue;
    if (entry.toolName === 'context_checkpoint' || !entry.content) continue;
    const index = entry.content.toLowerCase().indexOf(term);
    if (index < 0) continue;
    matches.push({ id: entry.id, role: entry.kind, tool: entry.toolName,
      text: entry.content.slice(Math.max(0, index - 120), index + 360) });
    if (matches.length === 6) break;
  }
  return matches;
}

export function accumulateUsage(total: WireTokenUsage, turn: WireTokenUsage) {
  total.inputTokens += turn.inputTokens;
  total.outputTokens += turn.outputTokens;
  total.cacheReadTokens += turn.cacheReadTokens;
  total.cacheWriteTokens += turn.cacheWriteTokens;
  if (turn.cacheInputTokens !== undefined) total.cacheInputTokens = (total.cacheInputTokens ?? 0) + turn.cacheInputTokens;
}

export function contextMeter(system: string[], tools: WireToolSchema[], messages: WireConversationMessage[],
  window: number, usage: WireTokenUsage, protocol: WireProtocol) {
  const estimatedTokens = estimateTranscriptTokens(system, messages, protocol) + Math.ceil(JSON.stringify(tools).length / 4);
  return { estimatedTokens, window, ...(usage.cacheInputTokens
    ? { cacheReadTokens: usage.cacheReadTokens, cacheInputTokens: usage.cacheInputTokens } : {}) };
}

const UNRESOLVED_COMMAND_STATUSES = new Set(['queued', 'indeterminate', 'pending']);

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
}

// Rebuild chronologically per (runnerId, hubSessionId) with monotonic max(cursor) and unresolved commandId retention.
function pcSessionNotes(branch: SessionTreeEntry[]) {
  const sessions = new Map<string, PcSessionState>();
  for (const entry of branch) {
    if (entry.kind !== 'tool_result' || entry.toolName !== 'pc_control' || !entry.content) continue;
    let data: Record<string, unknown> | undefined;
    try { data = JSON.parse(entry.content)?.data; } catch { continue; }
    if (
      typeof data?.runnerId !== 'string' || !data.runnerId ||
      typeof data.hubSessionId !== 'string' || !data.hubSessionId ||
      typeof data.cursor !== 'number' || !Number.isSafeInteger(data.cursor) || data.cursor < 0
    ) continue;
    const key = JSON.stringify([data.runnerId, data.hubSessionId]);
    const prev = sessions.get(key);
    const cursor = prev ? Math.max(prev.cursor, data.cursor) : data.cursor;
    const isLocal = data.local === true;
    const incomingCommandId = typeof data.commandId === 'string' && data.commandId.trim() ? data.commandId.trim() : undefined;
    const incomingStatus = typeof data.status === 'string' && data.status.trim() ? data.status.trim() : undefined;
    const incomingState = typeof data.state === 'string' && data.state.trim() ? data.state.trim() : undefined;
    const incomingCode = typeof data.code === 'string' && data.code.trim() ? data.code.trim() : undefined;

    let commandId: string | undefined;
    let status: string | undefined;
    let code: string | undefined;
    if (isLocal) {
      commandId = undefined;
      status = incomingStatus;
      code = incomingCode;
    } else if (incomingCommandId) {
      commandId = incomingCommandId;
      const sameCmd = prev?.commandId === incomingCommandId;
      status = incomingStatus ?? (sameCmd ? prev?.status : undefined);
      code = incomingCode ?? (sameCmd && !incomingStatus ? prev?.code : undefined);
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
      runnerId: data.runnerId,
      hubSessionId: data.hubSessionId,
      cursor,
      commandId,
      status,
      state: incomingState ?? prev?.state,
      code,
    });
  }
  return Array.from(sessions.values()).slice(-3).reverse().map(({ runnerId, hubSessionId, cursor, commandId, status, state, code }) =>
    `pc_control read_session: ${JSON.stringify({ runnerId, hubSessionId, commandId, after: cursor, status, state, code })}`,
  );
}

// A checkpoint is a view of the active branch. Original tool outputs remain searchable.
export function prepareCheckpoint(params: {
  request: CheckpointRequest;
  entries: SessionTreeEntry[];
  leaf: string | null;
  messages: WireConversationMessage[];
  system: string[];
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
  const { activeEntries } = projectBranchEntries(branch);
  const previous = activeEntries.findLast(entry => entry.kind === 'compaction');
  const history = activeEntries.filter(entry => entry.kind !== 'compaction');
  const keep = request.trigger === 'manual' ? request.keepRecentTurns + 1 : request.keepRecentTurns;
  const firstKeptEntryId = request.foldOnly ? history[0]?.id ?? null
    : findFirstKeptEntryId(history, keep, params.keepRecentTokens);
  const cut = Math.max(0, history.findIndex(entry => entry.id === firstKeptEntryId));
  const kept = history.slice(cut);
  const old = history.slice(0, cut);
  const first = branch.find(entry => entry.kind === 'user');
  const notes = old.filter(entry => entry.id !== first?.id && (entry.kind === 'user' || entry.kind === 'assistant') && entry.content)
    .slice(-6).map(entry => `${entry.kind}: ${entry.content!.slice(0, 180)}`);
  const prior = previous?.compaction?.done.join('\n') ?? previous?.content;
  const details = [...new Set([prior?.slice(-1200), ...notes, request.summary, ...request.nextSteps ?? []].filter(Boolean))];
  const resume = pcSessionNotes(branch);
  if (first?.content && first.id !== firstKeptEntryId) resume.unshift(`Initial request: ${first.content.slice(0, 220)}`);
  const summary = buildStructuredCompactionSummary({
    goal: request.goal, customSummary: [...resume, ...details].join('\n'),
    readFiles: params.readFiles, modifiedFiles: params.modifiedFiles, todos: params.todos,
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
  const edits: ContextEditPayload[] = [];
  for (let index = 0; index < protectedStart; index++) {
    const entry = kept[index]!;
    if (entry.kind !== 'tool_result' || entry.isError || entry.toolStatus === 'failed') continue;
    if (!entry.images?.length && (entry.content?.length ?? 0) <= 240) continue;
    const foldedSummary = `[Folded by context_checkpoint: ${request.summary.slice(0, 140)}]`;
    edits.push({ targetEntryId: entry.id, action: 'fold', foldedSummary,
      savedTokens: Math.max(0, estimateEntryTokens(entry) - Math.ceil(foldedSummary.length / 4)) });
    kept[index] = { ...entry, content: foldedSummary, images: undefined };
  }
  const current = kept.findIndex(entry => entry.id === params.currentPromptId);
  if (current >= 0) kept[current] = { ...kept[current]!, content: params.currentPrompt };
  const projected = messagesFromProjection(kept);
  projected.unshift({ role: 'user', content: `[Context Checkpoint Summary]\n${summary}` });
  const tokensBefore = estimateTranscriptTokens(system, messages, protocol);
  const tokensAfter = estimateTranscriptTokens(system, projected, protocol);
  const compaction: CompactionPayload = {
    trigger: request.trigger, goal: request.goal, constraints: params.constraints,
    done: [details.join('\n')], inProgress: [], keyDecisions: [], nextSteps: request.nextSteps ?? [],
    readFiles: [...params.readFiles], modifiedFiles: params.modifiedFiles,
    tokensBefore, tokensAfter, firstKeptEntryId,
  };
  return { projected, edits, summary, compaction };
}
