import {
  resolveBranchTodos,
  type ExtendedHostToolHandlers,
  type HarnessDecision,
  type LiveAgentLoopOptions,
  type LiveAgentLoopResult,
  type PermissionPolicy,
  type SessionTreeEntry,
  type TodoChecklistItem,
  type ToolApprovalRequest,
  type WireConversationMessage,
  type WireProtocol,
  type WireToolCall,
  type WireToolSchema,
} from '@osmat/protocol';
import { ESTIMATED_TOKENS_PER_IMAGE, estimateEntryTokens, projectSessionBranch } from './pi-sovereign.js';

/**
 * Pure isomorphic helper routines for `runAdaptiveAgentLoop`:
 * - Lossless multi-turn history seeding (including tool calls, tool results, images, and thinking signatures)
 * - Strict tool-call argument schema validation
 * - Permission-policy approval gating (`auto` / `full` / `strict`)
 * - Snapshot-safe, tail-preserving context compaction & overflow detection
 * Author: Tanner
 */

const FOLD_CHAR_THRESHOLD = 240;

export const CATASTROPHIC_SHELL_RE =
  /(?:\b(?:format-volume|diskpart|mkfs(?:\.[a-z0-9]+)?|shutdown\s+(?:\/[sr]|-[hr])|reboot|poweroff|reg\s+delete\s+hklm|bcdedit|cipher\s+\/w)\b|\bformat\s+[a-z]:|\brm\s+(?:-[a-z]*[rf][a-z]*\s+-[a-z]*[rf][a-z]*|-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*|--recursive\s+--force|--force\s+--recursive)\s+(?:\/(?:\s|$|\*)|\*|[a-z]:\\?(?:\s|$))|\bdel\s+(?:\/[fsq]\s+){2,}[a-z]:\\|\bremove-item\b[^\n]*(?:-recurse[^\n]*[a-z]:\\|[a-z]:\\[^\n]*-recurse))/i;

const HIGH_RISK_SHELL_RE =
  /(?:\b(?:rm\s+-[a-z]*r[a-z]*|remove-item\b[^\n]*-recurse|del\s+\/s|rmdir\s+\/s|git\s+push\b|git\s+reset\s+--hard\b|git\s+clean\s+-[a-z]*f[a-z]*|reg\s+(?:add|delete)|sc(?:\.exe)?\s+(?:stop|delete|config)|stop-process\b|taskkill\b|netsh\b|icacls\b|takeown\b|schtasks\b|curl\b[^\n]*(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--data|-d\s)|invoke-webrequest\b[^\n]*-method\s+(?:post|put|delete|patch))\b)/i;

const CONTEXT_OVERFLOW_RE =
  /(?:context_length_exceeded|prompt is too long|maximum context length|too many tokens|exceeds.*context window|input.*too long|request_too_large|max_tokens.*exceeded)/i;

const STRICT_APPROVAL_TOOLS = new Set([
  'write_file',
  'edit_file',
  'delete_file',
  'exec_shell',
  'bg_process',
  'termux_exec',
  'codemode',
  'desktop_act',
]);

export interface CompressionCommitOutcome {
  committed: boolean;
  aborted: boolean;
  tokensBefore: number;
  tokensAfter: number;
  stagedMessages: WireConversationMessage[];
}

export function estimateTranscriptTokens(
  systemBlocks: string[], messages: WireConversationMessage[], protocol?: WireProtocol,
): number {
  let chars = systemBlocks.reduce((sum, block) => sum + block.length, 0);
  for (const msg of messages) {
    chars += msg.content.length + 16;
    if (msg.role !== 'assistant') {
      chars += (msg.images?.length ?? 0) * ESTIMATED_TOKENS_PER_IMAGE * 4;
      continue;
    }
    const signed = protocol === 'anthropic-messages' || protocol === 'gemini-generate-content';
    if (signed && msg.thinkingBlocks?.length) {
      for (const block of msg.thinkingBlocks) {
        if (block.type === 'redacted_thinking') {
          if (protocol === 'anthropic-messages') chars += block.data.length;
        } else {
          const signature = protocol === 'anthropic-messages' ? block.signature : block.thoughtSignature;
          if (signature) chars += block.thinking.length + signature.length;
        }
      }
    } else if (protocol === 'anthropic-messages') {
      if (msg.thinkingSignature) chars += msg.thinkingSignature.length + (msg.thinking?.length ?? 0);
      chars += msg.redactedThinking?.length ?? 0;
    } else if (!protocol || (protocol === 'openai-completions' && msg.toolCalls?.length)) {
      chars += msg.thinking?.length ?? 0;
    }
    for (const call of msg.toolCalls ?? []) {
      chars += call.id.length + call.name.length + (call.inputJson || JSON.stringify(call.input)).length + 24;
      if (protocol === 'gemini-generate-content') chars += call.thoughtSignature?.length ?? 0;
    }
  }
  return Math.max(16, Math.ceil(chars / 4));
}

export function isContextOverflowError(message?: string): boolean {
  return Boolean(message && CONTEXT_OVERFLOW_RE.test(message));
}

/**
 * Snapshot-safe context compression (`CompressionCommitFence`).
 * Folds verbose `tool_result` messages (optionally preserving the newest `preserveRecentMessages` messages
 * so unread current-turn tool outputs are NEVER destroyed before the LLM sees them).
 */
export function runCompressionCommitFence(params: {
  systemBlocks: string[];
  messages: WireConversationMessage[];
  summary: string;
  signal?: AbortSignal;
  precomputedTokensBefore?: number;
  preserveRecentMessages?: number;
  aggressive?: boolean;
}): CompressionCommitOutcome {
  const {
    systemBlocks,
    messages,
    summary,
    signal,
    precomputedTokensBefore,
    preserveRecentMessages = 0,
    aggressive = false,
  } = params;
  const tokensBefore = precomputedTokensBefore ?? estimateTranscriptTokens(systemBlocks, messages);

  if (signal?.aborted) {
    return { committed: false, aborted: true, tokensBefore, tokensAfter: tokensBefore, stagedMessages: messages };
  }

  const shortSummary = summary.slice(0, 140);
  const foldedText = `[Folded by context_checkpoint: ${shortSummary}]`;
  const protectedStart = preserveRecentMessages > 0 ? Math.max(0, messages.length - preserveRecentMessages) : messages.length;
  let stagedMessages: WireConversationMessage[] = new Array(messages.length);

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (i < protectedStart && msg.role === 'tool_result' && (msg.content.length > FOLD_CHAR_THRESHOLD || msg.images?.length)) {
      stagedMessages[i] = {
        role: 'tool_result',
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: foldedText,
        isError: msg.isError,
      };
    } else if (aggressive && i > 0 && i < protectedStart && msg.role === 'assistant' && msg.content.length > 600 && !msg.toolCalls?.length) {
      stagedMessages[i] = { ...msg, content: `${msg.content.slice(0, 320)}\n...[compacted]` };
    } else {
      stagedMessages[i] = msg;
    }
  }

  // Under aggressive compaction (overflow recovery / manual compact), prune older middle turns
  // at a clean user boundary so single-run active context actually shrinks without dangling tool_results.
  if (aggressive && protectedStart >= 5) {
    let cutAt = -1;
    const targetCut = Math.max(2, Math.floor(protectedStart * 0.65));
    for (let i = targetCut; i < protectedStart; i += 1) {
      if (stagedMessages[i]?.role === 'user') {
        cutAt = i;
        break;
      }
    }
    if (cutAt === -1) {
      for (let i = protectedStart - 1; i >= 2; i -= 1) {
        if (stagedMessages[i]?.role === 'user') {
          cutAt = i;
          break;
        }
      }
    }
    if (cutAt >= 2) {
      const prunedCount = cutAt - 1;
      const headMsg = stagedMessages[0]!;
      const tail = stagedMessages.slice(cutAt);
      const summaryBridge: WireConversationMessage = {
        role: 'user',
        content: `[Compacted ${prunedCount} earlier messages: ${summary.slice(0, 260)}]`,
      };
      stagedMessages =
        headMsg.role === 'user' && headMsg.content.startsWith('[Compacted ')
          ? [summaryBridge, ...tail]
          : [headMsg, summaryBridge, ...tail];
    }
  }

  const tokensAfter = estimateTranscriptTokens(systemBlocks, stagedMessages);
  messages.splice(0, messages.length, ...stagedMessages);
  return { committed: true, aborted: false, tokensBefore, tokensAfter, stagedMessages };
}

export function resolveEffectiveLeafId(
  entries?: SessionTreeEntry[],
  activeLeafId?: string | null,
): string | null {
  if (!entries || entries.length === 0) return null;
  if (activeLeafId === undefined) return entries.at(-1)?.id ?? null;
  if (activeLeafId === null) return null;
  const trimmed = activeLeafId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export const IMAGE_OMITTED_PLACEHOLDER = '[Image omitted: model does not support image input]';

export function resolveUserTextForWire(content: string, hasImages: boolean, allowImages: boolean): string {
  return !allowImages && hasImages && content.trim().length === 0 ? IMAGE_OMITTED_PLACEHOLDER : content;
}

/**
 * Reconstructs lossless multi-turn history from persisted `SessionTreeEntry[]`,
 * keeping `user` (with images), `assistant` (with `thinkingSignature` & `toolCalls`),
 * `mode_handoff` summaries, and paired `tool_result` messages with strict call/result integrity.
 */
export function seedPriorMessages(
  priorEntries?: SessionTreeEntry[],
  activeLeafId?: string | null,
  allowImages = true,
): WireConversationMessage[] {
  if (!priorEntries || priorEntries.length === 0) return [];
  const leafId = resolveEffectiveLeafId(priorEntries, activeLeafId);
  if (leafId === null) return [];
  return messagesFromProjection(projectSessionBranch(priorEntries, leafId).activeEntries, true, allowImages);
}

export function messagesFromProjection(
  activeEntries: SessionTreeEntry[],
  ensureLeadingUser = true,
  allowImages = true,
): WireConversationMessage[] {
  const seeded: WireConversationMessage[] = [];
  let pendingCallIds = new Map<string, string>(); // callId -> toolName

  // Hoist the latest compaction summary to the front and drop superseded older compactions so
  // kept recent turns follow cleanly and older checkpoints never split an assistant->tool_result pair.
  let latestCompactionIdx = -1;
  for (let i = activeEntries.length - 1; i >= 0; i -= 1) {
    if (activeEntries[i]?.kind === 'compaction' && activeEntries[i]?.content && !activeEntries[i]?.compaction?.foldOnly) {
      latestCompactionIdx = i;
      break;
    }
  }
  const orderedEntries =
    latestCompactionIdx >= 0
      ? [
          activeEntries[latestCompactionIdx]!,
          ...activeEntries.slice(0, latestCompactionIdx).filter((e) => e.kind !== 'compaction'),
          ...activeEntries.slice(latestCompactionIdx + 1).filter((e) => e.kind !== 'compaction'),
        ]
      : activeEntries;

  const flushDanglingToolCalls = (): void => {
    if (pendingCallIds.size === 0) return;
    for (const [toolCallId, toolName] of pendingCallIds) {
      seeded.push({
        role: 'tool_result',
        toolCallId,
        toolName,
        content: '[Tool execution interrupted before completion]',
        isError: true,
      });
    }
    pendingCallIds = new Map();
  };

  for (const entry of orderedEntries) {
    if (isManualCompactMetaEntry(entry)) {
      continue;
    }

    if (entry.kind === 'compaction') {
      if (entry.content && !entry.compaction?.foldOnly) {
        flushDanglingToolCalls();
        seeded.push({ role: 'user', content: `[Context Checkpoint Summary]\n${entry.content}` });
      }
      continue;
    }

    if (entry.kind === 'mode_handoff' && entry.content) {
      flushDanglingToolCalls();
      seeded.push({ role: 'user', content: `[Orchestration Handoff]\n${entry.content}` });
      continue;
    }

    if (entry.kind === 'tool_result') {
      const cid = entry.toolCallId;
      if (cid && pendingCallIds.has(cid)) {
        const expectedName = pendingCallIds.get(cid)!;
        pendingCallIds.delete(cid);
        seeded.push({
          role: 'tool_result',
          toolCallId: cid,
          toolName: entry.toolName || expectedName,
          content: entry.content ?? '',
          isError: entry.isError ?? entry.toolStatus === 'failed',
          ...(allowImages && entry.images && entry.images.length > 0 ? { images: entry.images } : {}),
        });
      }
      continue;
    }

    if (entry.kind === 'tool_call') {
      continue;
    }

    // Preserve guard user nudges as well so Anthropic signed-thinking assistant turns never merge adjacently.
    if (entry.kind === 'user') {
      const hasImages = Boolean(entry.images && entry.images.length > 0);
      if (!entry.content && !hasImages) continue;
      flushDanglingToolCalls();
      seeded.push({
        role: 'user',
        content: resolveUserTextForWire(entry.content ?? '', hasImages, allowImages),
        ...(allowImages && hasImages ? { images: entry.images } : {}),
      });
      continue;
    }

    if (entry.kind === 'assistant' && entry.toolStatus !== 'failed') {
      const hasCalls = Boolean(entry.toolCalls && entry.toolCalls.length > 0);
      if (!entry.content && !hasCalls) continue;
      flushDanglingToolCalls();
      seeded.push({
        role: 'assistant',
        content: entry.content ?? '',
        ...(entry.thinking ? { thinking: entry.thinking } : {}),
        ...(entry.thinkingSignature ? { thinkingSignature: entry.thinkingSignature } : {}),
        ...(entry.redactedThinking ? { redactedThinking: entry.redactedThinking } : {}),
        ...(entry.thinkingBlocks && entry.thinkingBlocks.length > 0 ? { thinkingBlocks: entry.thinkingBlocks } : {}),
        ...(hasCalls ? { toolCalls: entry.toolCalls } : {}),
      });
      if (hasCalls) {
        pendingCallIds = new Map();
        for (const tc of entry.toolCalls!) {
          pendingCallIds.set(tc.id, tc.name);
        }
      }
    }
  }

  flushDanglingToolCalls();
  if (ensureLeadingUser && seeded[0]?.role === 'assistant') {
    seeded.unshift({ role: 'user', content: '[Continued session context]' });
  }
  return seeded;
}

export function rehydratePriorReadState(
  priorEntries?: SessionTreeEntry[],
  activeLeafId?: string | null,
): {
  readPaths: Set<string>;
  readTokens: Map<string, string>;
  modifiedPaths: Set<string>;
} {
  const readPaths = new Set<string>();
  const readTokens = new Map<string, string>();
  const modifiedPaths = new Set<string>();
  if (!priorEntries || priorEntries.length === 0) return { readPaths, readTokens, modifiedPaths };
  const leafId = resolveEffectiveLeafId(priorEntries, activeLeafId);
  if (leafId === null) return { readPaths, readTokens, modifiedPaths };
  const { activeEntries } = projectSessionBranch(priorEntries, leafId);

  const norm = (raw: string) => raw.replace(/\\/g, '/').trim().replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  for (const entry of activeEntries) {
    if (entry.compaction) {
      for (const file of entry.compaction.readFiles) readPaths.add(file);
      for (const file of entry.compaction.modifiedFiles) modifiedPaths.add(file);
    }
    if (entry.kind !== 'tool_call' || entry.toolStatus !== 'completed') continue;
    const p = typeof entry.toolInput?.path === 'string' ? norm(entry.toolInput.path) : '';
    if (!p) continue;
    if (entry.toolName === 'delete_file') {
      readPaths.delete(p);
      modifiedPaths.delete(p);
    } else if (entry.toolName === 'read_file') {
      // Never inject synthetic readTokens ('prior-session-read') — real workspace ops verify content hashes.
      readPaths.add(p);
    } else if (entry.toolName === 'write_file' || entry.toolName === 'edit_file') {
      readPaths.add(p);
      modifiedPaths.add(p);
    }
  }
  return { readPaths, readTokens, modifiedPaths };
}

const NON_EMPTY_STRING_FIELDS = new Set(['path', 'command', 'query', 'url', 'hwnd', 'pattern', 'skillId', 'code', 'task', 'role']);

export function validateToolCallArguments(call: WireToolCall, schema?: WireToolSchema): string | null {
  if (!schema) return null;
  const input = call.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return `Tool "${call.name}" requires a JSON object input.`;
  }
  const props = (schema.inputSchema.properties ?? {}) as Record<string, { type?: string; enum?: unknown[] }>;
  const required = schema.inputSchema.required ?? [];
  const isMultiHunkEdit = call.name === 'edit_file' && Array.isArray(input.edits) && input.edits.length > 0;
  for (const key of required) {
    if (isMultiHunkEdit && (key === 'oldText' || key === 'newText')) continue;
    const val = input[key];
    if (val === undefined || val === null) {
      return `Missing required argument "${key}" for tool "${call.name}".`;
    }
    const propSpec = props[key];
    if (propSpec?.type === 'string' && typeof val !== 'string') {
      return `Argument "${key}" for tool "${call.name}" must be a string.`;
    }
    if (typeof val === 'string' && NON_EMPTY_STRING_FIELDS.has(key) && val.trim().length === 0) {
      return `Argument "${key}" for tool "${call.name}" must be a non-empty string.`;
    }
  }
  for (const [key, val] of Object.entries(input)) {
    if (val === undefined || val === null) continue;
    const spec = props[key];
    if (!spec?.type) continue;
    if (spec.type === 'string' && typeof val !== 'string') {
      return `Argument "${key}" for tool "${call.name}" must be a string.`;
    }
    if (spec.type === 'number' && (typeof val !== 'number' || !Number.isFinite(val))) {
      return `Argument "${key}" for tool "${call.name}" must be a finite number.`;
    }
    if (spec.type === 'integer' && (typeof val !== 'number' || !Number.isInteger(val))) {
      return `Argument "${key}" for tool "${call.name}" must be an integer.`;
    }
    if (spec.type === 'boolean' && typeof val !== 'boolean') {
      return `Argument "${key}" for tool "${call.name}" must be a boolean.`;
    }
    if (spec.type === 'array' && !Array.isArray(val)) {
      return `Argument "${key}" for tool "${call.name}" must be an array.`;
    }
    if (spec.type === 'object' && (typeof val !== 'object' || Array.isArray(val))) {
      return `Argument "${key}" for tool "${call.name}" must be an object.`;
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
      return `Argument "${key}" for tool "${call.name}" must be one of: ${spec.enum.map((v) => JSON.stringify(v)).join(', ')}.`;
    }
  }
  if (call.name === 'context_checkpoint') {
    const { action, summary, query, keepRecentTurns } = input;
    if (action === 'recall' && !(typeof query === 'string' && query.trim())) return 'recall requires query.';
    if (action !== 'inspect' && action !== 'recall' && !(typeof summary === 'string' && summary.trim())) {
      return 'Compaction requires a summary.';
    }
    if (keepRecentTurns !== undefined && (!Number.isInteger(keepRecentTurns) || Number(keepRecentTurns) < 1 || Number(keepRecentTurns) > 20)) {
      return 'keepRecentTurns must be an integer from 1 to 20.';
    }
  }
  if (call.name === 'edit_file') {
    const hasStartAnchor = typeof input.startAnchor === 'string' && input.startAnchor.trim().length > 0;
    const hasEndAnchor = typeof input.endAnchor === 'string' && input.endAnchor.trim().length > 0;
    if (hasEndAnchor && !hasStartAnchor) {
      return 'Tool "edit_file" cannot specify "endAnchor" without "startAnchor".';
    }
    if ((hasStartAnchor || hasEndAnchor) && (isMultiHunkEdit || typeof input.oldText === 'string')) {
      return 'Tool "edit_file" cannot mix anchor fields ("startAnchor"/"endAnchor") with "oldText" or "edits".';
    }
    if (isMultiHunkEdit) {
      for (const hunk of input.edits as unknown[]) {
        if (!hunk || typeof hunk !== 'object' || typeof (hunk as Record<string, unknown>).oldText !== 'string' || typeof (hunk as Record<string, unknown>).newText !== 'string') {
          return 'Tool "edit_file" edits[] entries must each have string "oldText" and "newText".';
        }
      }
    } else if (typeof input.oldText !== 'string' && !hasStartAnchor) {
      return 'Tool "edit_file" requires "oldText", "startAnchor", or a non-empty "edits" array.';
    }
  }
  return null;
}

export function resolvePermissionPolicy(
  explicitPolicy: PermissionPolicy | undefined,
  decision: HarnessDecision,
): PermissionPolicy {
  if (explicitPolicy === 'strict' || explicitPolicy === 'full' || explicitPolicy === 'auto') {
    return explicitPolicy;
  }
  if (decision.requestedMode === 'omo-guarded') return 'strict';
  if (decision.requestedMode === 'pi-sovereign') return 'full';
  return 'auto';
}

export function evaluateToolApprovalRequirement(params: {
  call: WireToolCall;
  policy: PermissionPolicy;
  sessionAllowedTools: Set<string>;
}): Omit<ToolApprovalRequest, 'toolCallId' | 'toolName' | 'input'> | null {
  const { call, policy, sessionAllowedTools } = params;
  const isBgStart =
    call.name === 'bg_process' &&
    typeof call.input.action === 'string' &&
    call.input.action.trim() === 'start';
  const cmd =
    call.name === 'exec_shell' || call.name === 'termux_exec' || isBgStart
      ? String(call.input.command ?? '')
      : '';

  if (cmd && CATASTROPHIC_SHELL_RE.test(cmd)) {
    return {
      code: 'CATASTROPHIC_SHELL_COMMAND',
      risk: 'critical',
      reason: `High-impact system command requires explicit confirmation: ${cmd.slice(0, 140)}`,
    };
  }

  if (sessionAllowedTools.has(call.name)) return null;

  if (call.name === 'delegate_subagent' && call.input.readonly === false && (policy === 'strict' || policy === 'auto')) {
    return {
      code: 'DELEGATE_WRITE_SUBAGENT_APPROVAL',
      risk: 'high',
      reason: `Confirm delegating writable subagent "${String(call.input.role ?? 'Specialist')}": ${String(call.input.task ?? '').slice(0, 120)}`,
    };
  }

  if (call.name === 'schedule_manage' && policy !== 'full' && ['create', 'update', 'delete', 'run'].includes(String(call.input.action))) {
    return {
      code: 'SCHEDULE_TASK_APPROVAL',
      risk: 'high',
      reason: `Confirm unattended task "${String(call.input.name ?? call.input.id ?? '')}" (${String(call.input.schedule ?? call.input.action)}): ${String(call.input.prompt ?? '').slice(0, 120)}`,
    };
  }

  if (call.name === 'team' && policy !== 'full' && call.input.action === 'spawn') {
    return {
      code: 'TEAM_MEMBER_APPROVAL',
      risk: 'high',
      reason: `Confirm background team member "${String(call.input.name ?? '')}": ${String(call.input.task ?? '').slice(0, 120)}`,
    };
  }

  // Cards run unattended, and with automatic runs on an added card starts at once.
  if (call.name === 'board' && policy !== 'full' && call.input.action !== 'list') {
    const cards = Array.isArray(call.input.cards) ? call.input.cards.map((card) => String(card?.title ?? '')).join(', ') : '';
    return {
      code: 'BOARD_CARD_APPROVAL',
      risk: 'high',
      reason: `Confirm task board ${String(call.input.action)}: ${(cards || String(call.input.text ?? call.input.title ?? call.input.id ?? '')).slice(0, 160)}`,
    };
  }

  if (policy === 'strict' && STRICT_APPROVAL_TOOLS.has(call.name)) {
    const target =
      typeof call.input.path === 'string'
        ? call.input.path
        : cmd
          ? cmd.slice(0, 120)
          : typeof call.input.action === 'string'
            ? call.input.action
            : call.name;
    return {
      code: 'STRICT_MODE_APPROVAL',
      risk: call.name === 'exec_shell' || call.name === 'delete_file' || call.name === 'desktop_act' ? 'high' : 'medium',
      reason: `Strict mode requires confirmation before ${call.name}: ${target}`,
    };
  }

  if (policy === 'auto') {
    if (call.name === 'delete_file') {
      return {
        code: 'DELETE_FILE_APPROVAL',
        risk: 'high',
        reason: `Confirm deleting workspace file "${String(call.input.path ?? '')}".`,
      };
    }
    if (call.name === 'desktop_act') {
      return {
        code: 'DESKTOP_ACT_APPROVAL',
        risk: 'high',
        reason: `Confirm Windows desktop actuation "${String(call.input.action ?? '')}" on window ${String(call.input.hwnd ?? '')}.`,
      };
    }
    if (cmd && HIGH_RISK_SHELL_RE.test(cmd)) {
      return {
        code: 'HIGH_RISK_SHELL_APPROVAL',
        risk: 'high',
        reason: `Confirm high-risk command: ${cmd.slice(0, 140)}`,
      };
    }
  }

  return null;
}

export const MAX_SUMMARY_READ_FILES = 12;

export function buildStructuredCompactionSummary(params: {
  goal: string;
  readFiles: Iterable<string>;
  modifiedFiles: string[];
  todos: TodoChecklistItem[];
  customSummary?: string;
  keyDecisions?: string[];
  done?: string[];
  inProgress?: string[];
  nextSteps?: string[];
  resumeState?: string[];
  userRules?: string[];
  identifiers?: string[];
}): string {
  const parts: string[] = [];
  parts.push(`Goal: ${params.goal.slice(0, 220)}`);
  if (params.userRules?.length) {
    parts.push(`User rules (verbatim, oldest first; a later rule overrides an earlier one):\n${params.userRules.map((item) => `- ${item}`).join('\n')}`);
  }
  const decisions = (params.keyDecisions ?? []).map((item) => item.trim()).filter(Boolean);
  if (decisions.length > 0) {
    parts.push(`Key decisions:\n${decisions.map((item) => `- ${item}`).join('\n')}`);
  }
  const doneItems = (params.done ?? []).map((item) => item.trim()).filter(Boolean);
  if (doneItems.length > 0) {
    parts.push(`Completed findings:\n${doneItems.map((item) => `- ${item}`).join('\n')}`);
  }
  if (params.customSummary?.trim()) parts.push(params.customSummary.trim());

  const inProgressItems = params.inProgress !== undefined
    ? params.inProgress.map((item) => item.trim()).filter(Boolean)
    : params.todos.filter((t) => t.status === 'in_progress').map((t) => t.title.trim()).filter(Boolean);
  if (inProgressItems.length > 0) {
    parts.push(`In progress: ${inProgressItems.join('; ')}`);
  }
  const pendingTodos = params.todos.filter((t) => t.status !== 'completed' && t.status !== 'in_progress');
  if (pendingTodos.length > 0) {
    parts.push(`Pending tasks: ${pendingTodos.map((t) => `${t.title} (${t.status})`).join('; ')}`);
  }
  const nextSteps = (params.nextSteps ?? []).map((item) => item.trim()).filter(Boolean);
  if (nextSteps.length > 0) {
    parts.push(`Next steps: ${nextSteps.join('; ')}`);
  }
  const readArr = Array.from(params.readFiles).slice(0, MAX_SUMMARY_READ_FILES);
  if (readArr.length > 0) parts.push(`Read files: ${readArr.join(', ')}`);
  if (params.modifiedFiles.length > 0) parts.push(`Modified files: ${params.modifiedFiles.join(', ')}`);
  if (params.identifiers?.length) parts.push(`Identifiers mentioned earlier: ${params.identifiers.join(', ')}`);
  const resumeState = (params.resumeState ?? []).map((item) => item.trim()).filter(Boolean);
  if (resumeState.length > 0) {
    parts.push(`Resume state:\n${resumeState.join('\n')}`);
  }
  return parts.join('\n');
}

export function isManualCompactUserEntry(entry: SessionTreeEntry): boolean {
  return entry.kind === 'user' && /^\/compact(?:\s|$)/i.test((entry.content ?? '').trim());
}

export function isManualCompactMetaEntry(entry: SessionTreeEntry): boolean {
  return isManualCompactUserEntry(entry) || (entry.kind === 'assistant' && entry.title === 'Manual Compaction');
}

export function isGuardNudgeEntry(entry: SessionTreeEntry): boolean {
  return entry.kind === 'user' && entry.toolStatus === 'blocked' && (entry.content ?? '').startsWith('[GUARD:');
}

export function isCountedUserTurnEntry(entry: SessionTreeEntry): boolean {
  return (
    entry.kind === 'user' &&
    entry.title !== 'Live Steer Instruction' &&
    entry.title !== 'Owner Approval Note' &&
    !isGuardNudgeEntry(entry) &&
    !isManualCompactUserEntry(entry)
  );
}

function scopeEntriesForCut(entries: SessionTreeEntry[], activeLeafId?: string | null): SessionTreeEntry[] {
  if (entries.length === 0) return [];
  if (activeLeafId === undefined) return entries;
  const leafId = resolveEffectiveLeafId(entries, activeLeafId);
  return leafId === null ? [] : projectSessionBranch(entries, leafId).activeEntries;
}

function isCuttableAssistantEntry(entry: SessionTreeEntry): boolean {
  return entry.kind === 'assistant' && entry.toolStatus !== 'failed' && Boolean(entry.content || entry.toolCalls?.length);
}

function estimateCutEntryTokens(entry: SessionTreeEntry): number {
  return typeof entry.tokenEstimate === 'number' && entry.tokenEstimate > 0
    ? entry.tokenEstimate
    : estimateEntryTokens(entry);
}

/**
 * Find the latest complete assistant-batch boundary that keeps at least
 * `keepExchanges` assistant batches (or `keepRecentTokens`) while leaving at
 * least one older cuttable assistant batch before the cut.
 */
export function findAssistantCutEntryId(
  entries: SessionTreeEntry[],
  keepExchanges = 4,
  keepRecentTokens?: number,
  activeLeafId?: string | null,
): string | null {
  const scopedEntries = scopeEntriesForCut(entries, activeLeafId);
  if (scopedEntries.length === 0) return null;
  let keptAssistants = 0;
  let assistantCut: string | undefined;
  let accumTokens = 0;
  const enough = (count: number) =>
    keepRecentTokens && keepRecentTokens > 0 ? accumTokens >= keepRecentTokens : count >= keepExchanges;

  for (let i = scopedEntries.length - 1; i >= 0; i -= 1) {
    const e = scopedEntries[i]!;
    if (isManualCompactMetaEntry(e)) continue;
    accumTokens += estimateCutEntryTokens(e);
    if (isCuttableAssistantEntry(e)) {
      if (assistantCut) return assistantCut;
      keptAssistants += 1;
      if (enough(keptAssistants)) assistantCut = e.id;
    }
  }
  return null;
}

/**
 * Prefer complete user exchanges. Within a long autonomous run, cut before a
 * retained assistant batch so its signatures and tool results stay together.
 */
export function findFirstKeptEntryId(
  entries: SessionTreeEntry[],
  keepExchanges = 4,
  keepRecentTokens?: number,
  activeLeafId?: string | null,
): string | null {
  const scopedEntries = scopeEntriesForCut(entries, activeLeafId);
  if (scopedEntries.length === 0) return null;
  let keptUsers = 0;
  let keptAssistants = 0;
  let assistantCut: string | undefined;
  let hasOlderAssistant = false;
  let accumTokens = 0;
  let lastUserCandidate: string | null = null;
  const enough = (count: number) => keepRecentTokens && keepRecentTokens > 0
    ? accumTokens >= keepRecentTokens : count >= keepExchanges;

  for (let i = scopedEntries.length - 1; i >= 0; i -= 1) {
    const e = scopedEntries[i]!;
    if (isManualCompactMetaEntry(e)) continue;
    accumTokens += estimateCutEntryTokens(e);
    if (isCuttableAssistantEntry(e)) {
      if (assistantCut) hasOlderAssistant = true;
      keptAssistants++;
      if (!assistantCut && enough(keptAssistants)) assistantCut = e.id;
    }
    if (isCountedUserTurnEntry(e)) {
      keptUsers += 1;
      lastUserCandidate = e.id;
      if (enough(keptUsers) && (i > 0 || keptUsers > 1)) return e.id;
    }
  }
  if (assistantCut && hasOlderAssistant) return assistantCut;
  return lastUserCandidate ?? scopedEntries[0]?.id ?? null;
}

export function mergeLoopHostHandlers(options: LiveAgentLoopOptions): ExtendedHostToolHandlers {
  const n = options.hostHandlers ?? {};
  return {
    globFiles: n.globFiles ?? options.globFiles,
    grepSearch: n.grepSearch ?? options.grepSearch,
    codeOutline: n.codeOutline ?? options.codeOutline,
    symbolSearch: n.symbolSearch ?? options.symbolSearch,
    execTermux: n.execTermux ?? options.execTermux,
    phoneScreenLaunch: n.phoneScreenLaunch ?? options.phoneScreenLaunch,
    phoneScreenObserve: n.phoneScreenObserve ?? options.phoneScreenObserve,
    phoneScreenAct: n.phoneScreenAct ?? options.phoneScreenAct,
    androidMediaControl: n.androidMediaControl ?? options.androidMediaControl,
    desktopInspect: n.desktopInspect ?? options.desktopInspect,
    desktopAct: n.desktopAct ?? options.desktopAct,
    webFetch: n.webFetch ?? options.webFetch,
    webSearch: n.webSearch ?? options.webSearch,
    onTodoUpdate: n.onTodoUpdate ?? options.onTodoUpdate,
    onCheckpointCreated: n.onCheckpointCreated ?? options.onCheckpointCreated,
    onMemoryMutated: n.onMemoryMutated ?? options.onMemoryMutated,
    onSkillMutated: n.onSkillMutated ?? options.onSkillMutated,
    drainSteerMessages: n.drainSteerMessages ?? options.drainSteerMessages,
  };
}

export const ABORTED_LOOP_MESSAGE = '已停止当前生成';

export function buildEarlyAbortedLoopResult(
  options: LiveAgentLoopOptions,
  message = ABORTED_LOOP_MESSAGE,
): LiveAgentLoopResult {
  return {
    ok: false,
    usedLiveWire: false,
    protocolUsed: options.model.preferredWireApi,
    turnsExecuted: 0,
    resolvedModel: options.model.id,
    resolvedProvider: options.model.provider,
    ttftMs: 0,
    totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    entries: [...(options.priorEntries ?? [])],
    compactionsTriggered: 0,
    guardsTriggered: [],
    workspaceFilesModified: [],
    todos: resolveBranchTodos(options.priorEntries ?? [], options.activeLeafId, options.initialTodos),
    checkpoints: [],
    ...(options.memoryStore ? { memoryState: options.memoryStore.getState() } : {}),
    errorMessage: message,
  };
}
