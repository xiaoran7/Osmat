import type {
  DeclarativeMemoryStorePort,
  ExtendedHostToolHandlers,
  MemoryTargetFile,
} from '@osmat/protocol';

/**
 * Shared strict validation for declarative memory `action` and `target` inputs,
 * plus the `memory_manage` tool dispatcher.
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

export const MEMORY_ACTIONS = ['read', 'add', 'patch', 'remove'] as const;
export type MemoryAction = (typeof MEMORY_ACTIONS)[number];

export const MEMORY_TARGETS = ['MEMORY.md', 'USER.md'] as const;

export type MemoryParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export type MemoryMutationInputParseResult =
  | { ok: true; action: MemoryAction; target: MemoryTargetFile }
  | { ok: false; error: string };

export interface MemoryToolDispatchOutcome {
  toolStatus: 'completed' | 'failed';
  isError: boolean;
  content: string;
}

export function parseMemoryAction(raw: unknown): MemoryParseResult<MemoryAction> {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: `Invalid memory action. Expected one of: ${MEMORY_ACTIONS.join(', ')}.`,
    };
  }
  const trimmed = raw.trim();
  if (trimmed === 'read' || trimmed === 'add' || trimmed === 'patch' || trimmed === 'remove') {
    return { ok: true, value: trimmed };
  }
  return {
    ok: false,
    error: trimmed
      ? `Unsupported memory action "${trimmed}". Expected one of: ${MEMORY_ACTIONS.join(', ')}.`
      : `Invalid memory action. Expected one of: ${MEMORY_ACTIONS.join(', ')}.`,
  };
}

export function parseMemoryTarget(raw: unknown): MemoryParseResult<MemoryTargetFile> {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: `Invalid memory target. Expected one of: ${MEMORY_TARGETS.join(', ')}.`,
    };
  }
  const trimmed = raw.trim();
  if (trimmed === 'MEMORY.md' || trimmed === 'USER.md') {
    return { ok: true, value: trimmed };
  }
  return {
    ok: false,
    error: trimmed
      ? `Unsupported memory target "${trimmed}". Expected one of: ${MEMORY_TARGETS.join(', ')}.`
      : `Invalid memory target. Expected one of: ${MEMORY_TARGETS.join(', ')}.`,
  };
}

export function parseMemoryMutationInput(
  rawAction: unknown,
  rawTarget: unknown,
): MemoryMutationInputParseResult {
  const action = parseMemoryAction(rawAction);
  if (!action.ok) return action;
  const target = parseMemoryTarget(rawTarget);
  if (!target.ok) return target;
  return { ok: true, action: action.value, target: target.value };
}

export function dispatchMemoryManageTool(params: {
  input: Record<string, unknown>;
  memoryStore: DeclarativeMemoryStorePort;
  hostHandlers?: ExtendedHostToolHandlers;
}): MemoryToolDispatchOutcome {
  const { input, memoryStore, hostHandlers } = params;
  const parsed = parseMemoryMutationInput(input.action, input.target);
  if (!parsed.ok) {
    return {
      toolStatus: 'failed',
      isError: true,
      content: JSON.stringify({ ok: false, error: parsed.error }),
    };
  }
  const { action, target } = parsed;
  const res = memoryStore.mutate({
    action,
    target,
    content: typeof input.content === 'string' ? input.content : undefined,
    oldText: typeof input.oldText === 'string' ? input.oldText : undefined,
  });
  if (res.ok && action !== 'read') hostHandlers?.onMemoryMutated?.(res.state, res.target);
  const { state: _state, entries, ...receipt } = res;
  const query = String(input.query ?? '').toLowerCase().trim();
  const result = action === 'read'
    ? { ...receipt, entries: query ? entries.filter((text) => text.toLowerCase().includes(query)) : entries }
    : receipt;
  return { toolStatus: res.ok ? 'completed' : 'failed', isError: !res.ok, content: JSON.stringify(result) };
}
