/**
 * Isomorphic Lifecycle Hook Orchestration for `@osmat/harness` (`agent-loop-hooks.ts`).
 * Zero `node:*` or DOM imports; delegates actual script execution to host-injected `hookRunner`.
 * - `TaskStart`: runs once at top-level loop start; injects `contextModification` into `messages`.
 * - `PreToolUse`: runs after built-in approval gates (`gateAndActivateToolCall`) and before tool
 *   dispatch; fail-closed on `cancel: true`, timeout, or thrown error.
 * - `PostToolUse`: runs after tool dispatch; appends `contextModification` to deferred notes and
 *   surfaces errors/warnings without aborting the completed tool result.
 * - `TaskComplete`: runs once before top-level loop completion; surfaces errors/warnings non-fatally.
 * Author: Tanner
 */
import type {
  AgentHookEventName,
  AgentHookOutput,
  AgentHookRunner,
  SessionTreeEntry,
  WireConversationMessage,
  WireToolCall,
} from '@osmat/protocol';
import { settleAbortedToolCall } from './agent-loop-tool-surface.js';

type AppendEntryFn = (
  partial: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>,
) => SessionTreeEntry;

export interface LoopHookContext {
  hookRunner?: AgentHookRunner;
  sessionId: string;
  runId?: string;
  workspaceRoot?: string;
  signal?: AbortSignal;
  appendEntry: AppendEntryFn;
}

function recordHookWarnings(
  appendEntry: AppendEntryFn,
  eventName: AgentHookEventName,
  output?: AgentHookOutput | null,
  thrownError?: unknown,
): void {
  const notes: string[] = [];
  if (output?.warnings) {
    for (const w of output.warnings) {
      const trimmed = w.trim();
      if (trimmed) notes.push(trimmed);
    }
  }
  if (eventName !== 'PreToolUse' && output?.errorMessage?.trim()) {
    notes.push(output.errorMessage.trim());
  }
  if (thrownError !== undefined) {
    notes.push(thrownError instanceof Error ? thrownError.message : String(thrownError));
  }
  if (notes.length === 0) return;
  appendEntry({
    kind: 'system_delta',
    title: `Hook Warning (${eventName})`,
    content: notes.join('\n'),
  });
}

export async function runTaskStartHook(
  ctx: LoopHookContext & {
    prompt: string;
    messages: WireConversationMessage[];
  },
): Promise<void> {
  if (!ctx.hookRunner || ctx.signal?.aborted) return;
  try {
    const out = await ctx.hookRunner(
      {
        hookName: 'TaskStart',
        timestamp: new Date().toISOString(),
        sessionId: ctx.sessionId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.workspaceRoot ? { workspaceRoot: ctx.workspaceRoot } : {}),
        prompt: ctx.prompt,
      },
      ctx.signal ? { signal: ctx.signal } : undefined,
    );
    recordHookWarnings(ctx.appendEntry, 'TaskStart', out);
    const mod = out?.contextModification?.trim();
    if (mod) {
      const note = `[HOOK:TaskStart]\n${mod}`;
      ctx.appendEntry({ kind: 'user', title: 'Hook Context (TaskStart)', content: note });
      ctx.messages.push({ role: 'user', content: note });
    }
  } catch (err) {
    if (!ctx.signal?.aborted) {
      recordHookWarnings(ctx.appendEntry, 'TaskStart', undefined, err);
    }
  }
}

export async function runPreToolUseHook(
  ctx: LoopHookContext & {
    call: WireToolCall;
    deferredPostToolNotes: string[];
    emitToolExchange: (
      call: WireToolCall,
      status: 'completed' | 'blocked' | 'failed',
      content: string,
      isError: boolean,
    ) => void;
    emitToolEnd: (
      call: WireToolCall,
      status: 'completed' | 'blocked' | 'failed',
      isError: boolean,
      content: string,
    ) => void;
  },
): Promise<'proceed' | 'blocked' | 'aborted'> {
  if (!ctx.hookRunner) return 'proceed';
  const settleAborted = (content?: string): 'aborted' => {
    settleAbortedToolCall({
      call: ctx.call,
      content,
      emitToolExchange: ctx.emitToolExchange,
      emitToolEnd: ctx.emitToolEnd,
    });
    return 'aborted';
  };
  if (ctx.signal?.aborted) return settleAborted();
  try {
    const out = await ctx.hookRunner(
      {
        hookName: 'PreToolUse',
        timestamp: new Date().toISOString(),
        sessionId: ctx.sessionId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.workspaceRoot ? { workspaceRoot: ctx.workspaceRoot } : {}),
        toolName: ctx.call.name,
        toolCallId: ctx.call.id,
        toolInput: ctx.call.input,
      },
      ctx.signal ? { signal: ctx.signal } : undefined,
    );
    if (ctx.signal?.aborted) return settleAborted(out?.errorMessage);
    recordHookWarnings(ctx.appendEntry, 'PreToolUse', out);
    if (ctx.signal?.aborted) return settleAborted(out?.errorMessage);
    if (out?.cancel) {
      const reason = out.errorMessage?.trim() || `PreToolUse hook blocked "${ctx.call.name}".`;
      const blockedMsg = `[HOOK_BLOCKED:PreToolUse] ${reason}`;
      ctx.emitToolExchange(ctx.call, 'blocked', blockedMsg, true);
      ctx.emitToolEnd(ctx.call, 'blocked', true, blockedMsg);
      return 'blocked';
    }
    const mod = out?.contextModification?.trim();
    if (mod) {
      ctx.deferredPostToolNotes.push(`[HOOK:PreToolUse:${ctx.call.name}]\n${mod}`);
    }
    return 'proceed';
  } catch (err) {
    if (ctx.signal?.aborted) {
      return settleAborted(err instanceof Error ? err.message : err == null ? undefined : String(err));
    }
    const reason = err instanceof Error ? err.message : String(err);
    const blockedMsg = `[HOOK_BLOCKED:PreToolUse] Hook runner failed (fail-closed): ${reason}`;
    ctx.emitToolExchange(ctx.call, 'blocked', blockedMsg, true);
    ctx.emitToolEnd(ctx.call, 'blocked', true, blockedMsg);
    return 'blocked';
  }
}

export async function runPostToolUseHook(
  ctx: LoopHookContext & {
    call: WireToolCall;
    toolStatus: 'completed' | 'blocked' | 'failed';
    toolResult: string;
    toolIsError: boolean;
    durationMs: number;
    deferredPostToolNotes: string[];
  },
): Promise<void> {
  if (!ctx.hookRunner || ctx.signal?.aborted) return;
  try {
    const out = await ctx.hookRunner(
      {
        hookName: 'PostToolUse',
        timestamp: new Date().toISOString(),
        sessionId: ctx.sessionId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.workspaceRoot ? { workspaceRoot: ctx.workspaceRoot } : {}),
        toolName: ctx.call.name,
        toolCallId: ctx.call.id,
        toolInput: ctx.call.input,
        toolResult: ctx.toolResult,
        toolStatus: ctx.toolStatus,
        toolIsError: ctx.toolIsError,
        durationMs: ctx.durationMs,
      },
      ctx.signal ? { signal: ctx.signal } : undefined,
    );
    recordHookWarnings(ctx.appendEntry, 'PostToolUse', out);
    const mod = out?.contextModification?.trim();
    if (mod) {
      ctx.deferredPostToolNotes.push(`[HOOK:PostToolUse:${ctx.call.name}]\n${mod}`);
    }
  } catch (err) {
    if (!ctx.signal?.aborted) {
      recordHookWarnings(ctx.appendEntry, 'PostToolUse', undefined, err);
    }
  }
}

export async function runTaskCompleteHook(
  ctx: LoopHookContext & {
    prompt: string;
    turnsExecuted: number;
    workspaceFilesModified: string[];
    ok: boolean;
    errorMessage?: string;
  },
): Promise<void> {
  if (!ctx.hookRunner || ctx.signal?.aborted) return;
  try {
    const out = await ctx.hookRunner(
      {
        hookName: 'TaskComplete',
        timestamp: new Date().toISOString(),
        sessionId: ctx.sessionId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.workspaceRoot ? { workspaceRoot: ctx.workspaceRoot } : {}),
        prompt: ctx.prompt,
        turnsExecuted: ctx.turnsExecuted,
        workspaceFilesModified: ctx.workspaceFilesModified,
        ok: ctx.ok,
        ...(ctx.errorMessage ? { errorMessage: ctx.errorMessage } : {}),
      },
      ctx.signal ? { signal: ctx.signal } : undefined,
    );
    recordHookWarnings(ctx.appendEntry, 'TaskComplete', out);
  } catch (err) {
    if (!ctx.signal?.aborted) {
      recordHookWarnings(ctx.appendEntry, 'TaskComplete', undefined, err);
    }
  }
}

export function flushDeferredPostToolNotes(
  notes: readonly string[],
  appendEntry: AppendEntryFn,
  messages: WireConversationMessage[],
): void {
  for (const note of notes) {
    const title = note.startsWith('[HOOK:') ? 'Hook Context' : 'Owner Approval Note';
    appendEntry({ kind: 'user', title, content: note });
    messages.push({ role: 'user', content: note });
  }
}

export function createLoopHooks(ctx: LoopHookContext) {
  return {
    onTaskStart: (prompt: string, messages: WireConversationMessage[]) =>
      runTaskStartHook({ ...ctx, prompt, messages }),
    onPreToolUse: (
      call: WireToolCall,
      deferredPostToolNotes: string[],
      emitToolExchange: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', content: string, isError: boolean) => void,
      emitToolEnd: (call: WireToolCall, status: 'completed' | 'blocked' | 'failed', isError: boolean, content: string) => void,
    ) => runPreToolUseHook({ ...ctx, call, deferredPostToolNotes, emitToolExchange, emitToolEnd }),
    onPostToolUse: (
      call: WireToolCall,
      executed: { status: 'completed' | 'blocked' | 'failed'; content: string; isError: boolean },
      durationMs: number,
      deferredPostToolNotes: string[],
    ) => runPostToolUseHook({
      ...ctx,
      call,
      toolStatus: executed.status,
      toolResult: executed.content,
      toolIsError: executed.isError,
      durationMs,
      deferredPostToolNotes,
    }),
    onTaskComplete: (prompt: string, turnsExecuted: number, workspaceFilesModified: string[], ok: boolean, errorMessage?: string) =>
      runTaskCompleteHook({ ...ctx, prompt, turnsExecuted, workspaceFilesModified, ok, errorMessage }),
  };
}
