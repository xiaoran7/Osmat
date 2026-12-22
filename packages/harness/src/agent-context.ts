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

// Rebuild from original results so a later page replaces the previous cursor, even across repeated folds.
function pcSessionNotes(branch: SessionTreeEntry[]) {
  const notes: string[] = [];
  const sessions = new Set<string>();
  for (let i = branch.length - 1; i >= 0 && sessions.size < 3; i--) {
    const entry = branch[i]!;
    if (entry.kind !== 'tool_result' || entry.toolName !== 'pc_control' || !entry.content) continue;
    let data;
    try { data = JSON.parse(entry.content)?.data; } catch { continue; }
    if (!data?.runnerId || !data.hubSessionId || !Number.isSafeInteger(data.cursor)) continue;
    const { runnerId, hubSessionId, cursor, status, state, code } = data;
    const key = JSON.stringify([runnerId, hubSessionId]);
    if (sessions.has(key)) continue;
    sessions.add(key);
    const commandId = data.local ? undefined : data.commandId;
    notes.push(`pc_control read_session: ${JSON.stringify({ runnerId, hubSessionId, commandId, after: cursor, status, state, code })}`);
  }
  return notes;
}

const FOLD_CHAR_THRESHOLD = 240;
const OVERFLOW_TAIL_CHAR_THRESHOLD = 420;

function formatBoundedExcerpt(content: string, headChars: number, tailChars: number, label: string): string {
  const marker = `\n...[truncated by ${label}: ${content.length} chars]...\n`;
  if (content.length <= headChars + tailChars + marker.length) return content;
  return `${content.slice(0, headChars)}${marker}${content.slice(-tailChars)}`;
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
  const isOverflowRecovery = request.trigger === 'overflow-recovery';
  const editsById = new Map<string, ContextEditPayload>();
  const applyFold = (index: number, foldedSummary: string) => {
    const entry = kept[index]!;
    editsById.set(entry.id, {
      targetEntryId: entry.id, action: 'fold', foldedSummary,
      savedTokens: Math.max(0, estimateEntryTokens(entry) - Math.ceil(foldedSummary.length / 4)),
    });
    kept[index] = { ...entry, content: foldedSummary, images: undefined };
  };

  // Tier 1: fold older non-error tool outputs, and under overflow-recovery also fold oversized older error outputs.
  for (let index = 0; index < protectedStart; index++) {
    const entry = kept[index]!;
    if (entry.kind !== 'tool_result') continue;
    const isErr = Boolean(entry.isError || entry.toolStatus === 'failed');
    const content = entry.content ?? '';
    const hasImages = Boolean(entry.images?.length);
    if (!hasImages && content.length <= FOLD_CHAR_THRESHOLD) continue;
    if (isErr) {
      if (!isOverflowRecovery) continue;
      const excerpt = content.length > FOLD_CHAR_THRESHOLD
        ? formatBoundedExcerpt(content, 80, 80, 'overflow-recovery')
        : `${content}\n[image omitted by overflow-recovery]`;
      applyFold(index, excerpt);
    } else {
      applyFold(index, `[Folded by context_checkpoint: ${request.summary.slice(0, 140)}]`);
    }
  }

  const current = kept.findIndex(entry => entry.id === params.currentPromptId);
  if (current >= 0) kept[current] = { ...kept[current]!, content: params.currentPrompt };
  const buildProjected = () => {
    const list = messagesFromProjection(kept, false);
    list.unshift({ role: 'user', content: `[Context Checkpoint Summary]\n${summary}` });
    return list;
  };
  let projected = buildProjected();
  const tokensBefore = estimateTranscriptTokens(system, messages, protocol);
  let tokensAfter = estimateTranscriptTokens(system, projected, protocol);

  // Tier 2: under overflow-recovery only, if tokens still did not shrink, bound oversized tool results in the protected tail.
  if (isOverflowRecovery && tokensAfter >= tokensBefore) {
    const truncateTail = (threshold: number, head: number, tail: number) => {
      let changed = false;
      for (let index = protectedStart; index < kept.length; index++) {
        const entry = kept[index]!;
        if (entry.kind !== 'tool_result') continue;
        const content = entry.content ?? '';
        const hasImages = Boolean(entry.images?.length);
        if (!hasImages && content.length <= threshold) continue;
        const excerpt = content.length > threshold
          ? formatBoundedExcerpt(content, head, tail, 'overflow-recovery')
          : `${content}\n[image omitted by overflow-recovery]`;
        applyFold(index, excerpt);
        changed = true;
      }
      if (changed) {
        projected = buildProjected();
        tokensAfter = estimateTranscriptTokens(system, projected, protocol);
      }
    };
    truncateTail(OVERFLOW_TAIL_CHAR_THRESHOLD, 160, 160);
    if (tokensAfter >= tokensBefore) {
      truncateTail(140, 48, 48);
    }
  }

  const edits = Array.from(editsById.values());
  const compaction: CompactionPayload = {
    trigger: request.trigger, goal: request.goal, constraints: params.constraints,
    done: [details.join('\n')], inProgress: [], keyDecisions: [], nextSteps: request.nextSteps ?? [],
    readFiles: [...params.readFiles], modifiedFiles: params.modifiedFiles,
    tokensBefore, tokensAfter, firstKeptEntryId,
  };
  return { projected, edits, summary, compaction };
}
