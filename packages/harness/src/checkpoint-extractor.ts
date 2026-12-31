import type { SessionTreeEntry } from '@osmat/protocol';
import { isGuardNudgeEntry, isManualCompactMetaEntry } from './agent-loop-helpers.js';
import { collectMemoryTaintedToolCallIds, isPrivateMemoryToolEntry } from './memory-privacy-guard.js';

/**
 * Deterministic, synchronous checkpoint signal extractor and line-bounded carryover
 * for `prepareCheckpoint` (`checkpoint-extractor.ts`).
 * Browser & Node isomorphic TypeScript ESM (zero `node:*` or DOM imports).
 * Author: Tanner
 */

const SHELL_VERIFICATION_TOOLS = new Set(['exec_shell', 'bash', 'termux_exec']);
const PINNED_DONE_PREFIXES = [
  'subagent(',
  'verify(',
  'tool_error(',
  'handoff:',
  'decision:',
  'checkpoint:',
  'Focus:',
];

export const DEFAULT_MAX_DONE_ITEMS = 16;
export const DEFAULT_MAX_DONE_CHARS = 1800;
export const DEFAULT_MAX_DECISION_ITEMS = 8;
export const DEFAULT_MAX_DECISION_CHARS = 900;

export function compactSingleLine(raw: string, maxLen: number): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  if (maxLen <= 3) return normalized.slice(0, Math.max(0, maxLen));
  const slice = normalized.slice(0, maxLen - 3);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor((maxLen - 3) * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}...`;
}

export function normalizeCompactionDoneItems(done?: string[], fallbackContent?: string): string[] {
  const source = done !== undefined ? done : fallbackContent ? [fallbackContent] : [];
  const items: string[] = [];
  for (const raw of source) {
    if (typeof raw !== 'string') continue;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) items.push(trimmed);
    }
  }
  return items;
}

export function isPinnedDoneItem(item: string): boolean {
  return PINNED_DONE_PREFIXES.some((prefix) => item.startsWith(prefix));
}

function indexToolCommands(entries: SessionTreeEntry[]): Map<string, string> {
  const commands = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind === 'tool_call' && entry.toolCallId) {
      const cmd = typeof entry.toolInput?.command === 'string' ? entry.toolInput.command.trim() : '';
      if (cmd) commands.set(entry.toolCallId, cmd);
    }
    if (entry.kind === 'assistant' && entry.toolCalls?.length) {
      for (const call of entry.toolCalls) {
        const cmd = typeof call.input?.command === 'string' ? call.input.command.trim() : '';
        if (cmd) commands.set(call.id, cmd);
      }
    }
  }
  return commands;
}

function extractSubagentDigest(entry: SessionTreeEntry): { digest: string; filesModified: string[] } {
  const raw = entry.content?.trim() ?? '';
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = raw && JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  const ok = typeof parsed?.ok === 'boolean' ? parsed.ok : !entry.isError && entry.toolStatus !== 'failed';
  const status = entry.toolStatus === 'blocked' ? 'blocked' : ok ? 'ok' : 'failed';
  if (!parsed) {
    return {
      digest: `subagent(Specialist, ${status}): ${compactSingleLine(raw, 220) || 'empty result'}`,
      filesModified: [],
    };
  }

  const role = typeof parsed.role === 'string' && parsed.role.trim() ? compactSingleLine(parsed.role, 40) : 'Specialist';
  const filesModified = Array.isArray(parsed.filesModified)
    ? [...new Set(parsed.filesModified.filter((f): f is string => typeof f === 'string' && f.trim().length > 0).map((f) => f.trim()))]
    : [];

  const bodyRaw =
    typeof parsed.report === 'string' && parsed.report.trim()
      ? parsed.report
      : typeof parsed.summary === 'string' && parsed.summary.trim()
        ? parsed.summary
        : '';
  const verifyRaw =
    typeof parsed.verification === 'string' && parsed.verification.trim()
      ? parsed.verification
      : parsed.verification && typeof parsed.verification === 'object'
        ? JSON.stringify(parsed.verification)
        : '';
  const errorRaw = typeof parsed.error === 'string' && parsed.error.trim() ? parsed.error : '';

  const segments: string[] = [];
  if (bodyRaw) segments.push(compactSingleLine(bodyRaw, 220));
  if (filesModified.length > 0) segments.push(`files: ${filesModified.slice(0, 6).join(', ')}`);
  if (verifyRaw) segments.push(`verify: ${compactSingleLine(verifyRaw, 120)}`);
  if (errorRaw) segments.push(`error: ${compactSingleLine(errorRaw, 120)}`);
  if (segments.length === 0) segments.push(status === 'ok' ? 'completed' : status);

  return {
    digest: `subagent(${role}, ${status}): ${segments.join(' | ')}`,
    filesModified,
  };
}

function extractVerificationOrErrorDigest(
  entry: SessionTreeEntry,
  commands: Map<string, string>,
  taintedToolCallIds?: ReadonlySet<string>,
): string | null {
  if (isPrivateMemoryToolEntry(entry, taintedToolCallIds)) return null;
  const toolName = entry.toolName ?? 'tool';
  const isShell = SHELL_VERIFICATION_TOOLS.has(toolName);
  const isFailed = entry.isError === true || entry.toolStatus === 'failed';
  if (!isShell && !isFailed) return null;

  const raw = entry.content?.trim() ?? '';
  if (!isShell) {
    const detail = raw ? compactSingleLine(raw, 200) : 'tool failed';
    return `tool_error(${toolName}): ${detail}`;
  }

  const command = entry.toolCallId ? commands.get(entry.toolCallId) : undefined;
  const exitMatch = raw.match(/\bexitCode=(-?\d+)/);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const status = entry.toolStatus === 'blocked' ? 'blocked'
    : isFailed || (exitCode !== null && exitCode !== 0) ? 'fail' : 'pass';

  const informativeLines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== 'stdout:' && line !== 'stderr:');
  const body = informativeLines.length > 0 ? compactSingleLine(informativeLines.join(' ; '), 200) : status;
  const cmdPrefix = command ? `${compactSingleLine(command, 80)} -> ` : '';
  return `verify(${toolName}, ${status}): ${cmdPrefix}${body}`;
}

export interface AgedCheckpointSignals {
  pinnedDone: string[];
  genericNotes: string[];
  keyDecisions: string[];
  modifiedFiles: string[];
}

export function extractAgedCheckpointSignals(params: {
  oldEntries: SessionTreeEntry[];
  branch: SessionTreeEntry[];
  firstUserId?: string;
  taintedToolCallIds?: ReadonlySet<string>;
}): AgedCheckpointSignals {
  const { oldEntries, branch, firstUserId } = params;
  const commands = indexToolCommands(branch);
  const taintedToolCallIds = params.taintedToolCallIds ?? collectMemoryTaintedToolCallIds(branch);
  const pinnedDone: string[] = [];
  const genericNotes: string[] = [];
  const keyDecisions: string[] = [];
  const modifiedFiles = new Set<string>();

  for (const entry of oldEntries) {
    if (isManualCompactMetaEntry(entry) || isGuardNudgeEntry(entry)) continue;

    if (entry.kind === 'mode_handoff') {
      const title = entry.title?.trim() ?? '';
      const content = entry.content?.trim() ?? '';
      if (title || content) {
        const text = title && content
          ? `${compactSingleLine(title, 80)}: ${compactSingleLine(content, 180)}`
          : compactSingleLine(title || content, 220);
        keyDecisions.push(`handoff: ${text}`);
      }
      continue;
    }

    if (entry.kind === 'tool_result') {
      if (isPrivateMemoryToolEntry(entry, taintedToolCallIds)) continue;
      if (entry.toolName === 'delegate_subagent') {
        const sub = extractSubagentDigest(entry);
        pinnedDone.push(sub.digest);
        for (const file of sub.filesModified) modifiedFiles.add(file);
        continue;
      }
      const verifyOrErr = extractVerificationOrErrorDigest(entry, commands, taintedToolCallIds);
      if (verifyOrErr) pinnedDone.push(verifyOrErr);
      continue;
    }

    if (entry.id !== firstUserId && (entry.kind === 'user' || entry.kind === 'assistant') && entry.content?.trim()) {
      genericNotes.push(`${entry.kind}: ${compactSingleLine(entry.content, 180)}`);
    }
  }

  return {
    pinnedDone,
    genericNotes: genericNotes.slice(-6),
    keyDecisions,
    modifiedFiles: [...modifiedFiles],
  };
}

function dedupeTrimmed(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function selectRecentWholeItems(items: string[], maxItems: number, maxChars: number): string[] {
  if (items.length === 0 || maxItems <= 0 || maxChars <= 0) return [];
  const chosenReversed: string[] = [];
  let usedChars = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (chosenReversed.length >= maxItems) break;
    const item = items[i]!;
    const addedChars = item.length + (chosenReversed.length > 0 ? 1 : 0);
    if (usedChars + addedChars > maxChars) continue;
    chosenReversed.push(item);
    usedChars += addedChars;
  }
  return chosenReversed.reverse();
}

export function selectBoundedDoneItems(params: {
  priorDone: string[];
  pinnedNew: string[];
  genericNew: string[];
  maxItems?: number;
  maxChars?: number;
}): string[] {
  const maxItems = params.maxItems ?? DEFAULT_MAX_DONE_ITEMS;
  const maxChars = params.maxChars ?? DEFAULT_MAX_DONE_CHARS;
  const combined = dedupeTrimmed([...params.priorDone, ...params.pinnedNew, ...params.genericNew]);
  if (combined.length === 0) return [];

  const pinned = combined.filter(isPinnedDoneItem);
  const generic = combined.filter((item) => !isPinnedDoneItem(item));

  const selectedPinned = selectRecentWholeItems(pinned, maxItems, maxChars);
  const pinnedChars = selectedPinned.reduce((acc, item, idx) => acc + item.length + (idx > 0 ? 1 : 0), 0);
  const remainingItems = Math.max(0, maxItems - selectedPinned.length);
  const remainingChars = Math.max(0, maxChars - pinnedChars - (selectedPinned.length > 0 ? 1 : 0));
  const selectedGeneric = selectRecentWholeItems(generic, remainingItems, remainingChars);

  const selectedSet = new Set([...selectedPinned, ...selectedGeneric]);
  return combined.filter((item) => selectedSet.has(item));
}

export function selectBoundedKeyDecisions(params: {
  priorDecisions?: string[];
  newDecisions: string[];
  maxItems?: number;
  maxChars?: number;
}): string[] {
  const maxItems = params.maxItems ?? DEFAULT_MAX_DECISION_ITEMS;
  const maxChars = params.maxChars ?? DEFAULT_MAX_DECISION_CHARS;
  const combined = dedupeTrimmed([...(params.priorDecisions ?? []), ...params.newDecisions]);
  return selectRecentWholeItems(combined, maxItems, maxChars);
}
