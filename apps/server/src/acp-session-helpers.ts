/**
 * ACP Session ID Normalization, History Redaction & Loop-Entry Mapping (`acp-session-helpers.ts`).
 * Extracted from `acp-server.ts` for strict single-file hygiene (<= 800 lines).
 * Author: Tanner
 */
import { createInterface, type Interface } from 'node:readline';
import type { ResolvedHarnessMode, SessionTreeEntry } from '@osmat/protocol';
import { formatToolContentForAcp, redactMemoryToolInput } from './acp-memory-redaction.js';
import type { AcpHistoryItem, AcpHistoryKind } from './acp-server.js';

export const OSMAT_SESSION_PREFIX = 'osmat_';

export function asObject(val: unknown): Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

export function readStringParam(params: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = params[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

export function readAcpMetaString(params: Record<string, unknown>, key: string): string {
  const meta = asObject(params._meta);
  const val = meta[key];
  return typeof val === 'string' && val.trim() ? val.trim() : '';
}

export function extractPromptText(params: Record<string, unknown>): string {
  if (typeof params.prompt === 'string') return params.prompt.trim();
  if (Array.isArray(params.prompt)) {
    return params.prompt
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
          return (item as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return typeof params.text === 'string' ? params.text.trim() : '';
}

export function isCancelRpcLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('session/cancel')) return false;
  try {
    const parsed = JSON.parse(trimmed) as { method?: unknown };
    return parsed !== null && typeof parsed === 'object' && parsed.method === 'session/cancel';
  } catch {
    return false;
  }
}

export function normalizeAcpSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.startsWith(OSMAT_SESSION_PREFIX) ? trimmed : `${OSMAT_SESSION_PREFIX}${trimmed}`;
}

export function resolveWireSessionId(rawWireSessionId: string, canonicalSessionId: string): string {
  const trimmed = rawWireSessionId.trim();
  return trimmed || canonicalSessionId;
}

export function resolveAcpSession<T>(
  sessions: Map<string, T>,
  rawSessionId: string,
): { sessionId: string; session: T } | undefined {
  const trimmed = rawSessionId.trim();
  if (!trimmed) return undefined;
  const direct = sessions.get(trimmed);
  if (direct !== undefined) return { sessionId: trimmed, session: direct };
  if (!trimmed.startsWith(OSMAT_SESSION_PREFIX)) {
    const canonical = `${OSMAT_SESSION_PREFIX}${trimmed}`;
    const prefixed = sessions.get(canonical);
    if (prefixed !== undefined) return { sessionId: canonical, session: prefixed };
  }
  return undefined;
}

export function normalizeAcpHistoryKind(kind: string | undefined, role?: string): AcpHistoryKind {
  if (kind === 'thinking' || kind === 'agent_thought_chunk') return 'thinking';
  if (kind === 'tool' || kind === 'tool_call' || kind === 'tool_call_update' || kind === 'tool_result') return 'tool';
  if (kind === 'message' || kind === 'user_message' || kind === 'agent_message_chunk') return 'message';
  return role === 'tool' ? 'tool' : 'message';
}

export function normalizeAcpHistoryStatus(
  status: string | undefined,
  isError?: boolean,
): 'completed' | 'failed' | 'running' {
  if (isError === true) return 'failed';
  const normalized = (status ?? '').trim().toLowerCase();
  if (normalized === 'failed' || normalized === 'blocked' || normalized === 'error') return 'failed';
  if (normalized === 'running' || normalized === 'in_progress' || normalized === 'pending') return 'running';
  return 'completed';
}

export function serializeToolEntryContentForAcp(entry: Pick<SessionTreeEntry, 'kind' | 'toolName' | 'content' | 'toolInput'>): string {
  const rawContent = typeof entry.content === 'string' ? entry.content : '';
  if (entry.kind === 'tool_call' && !rawContent.trim() && entry.toolInput !== undefined) {
    const redactedInput = redactMemoryToolInput(entry.toolName, entry.toolInput);
    const serialized = typeof redactedInput === 'string' ? redactedInput : JSON.stringify(redactedInput);
    return formatToolContentForAcp(entry.toolName, serialized);
  }
  return formatToolContentForAcp(entry.toolName, rawContent);
}

export function redactAcpHistoryItem(item: AcpHistoryItem): AcpHistoryItem {
  const kind = normalizeAcpHistoryKind(item.kind, item.role);
  const rawText = typeof item.text === 'string' ? item.text : (item.content ?? '');
  const status = normalizeAcpHistoryStatus(item.status);
  if (kind === 'tool') {
    const toolLabel = item.label || item.toolName || 'tool';
    const redacted = formatToolContentForAcp(item.toolName || item.label, rawText);
    return {
      ...item,
      role: 'tool',
      kind: 'tool',
      label: toolLabel,
      text: redacted,
      content: redacted,
      status,
    };
  }
  return {
    ...item,
    kind,
    text: rawText,
    content: rawText,
    status,
  };
}

export function redactAcpHistoryItems(items: AcpHistoryItem[]): AcpHistoryItem[] {
  return items.map(redactAcpHistoryItem);
}

export function appendLoopEntriesToAcpHistory(params: {
  history: AcpHistoryItem[];
  entries: SessionTreeEntry[];
  resolvedMode: ResolvedHarnessMode;
  fallbackModelId: string;
}): void {
  const { history, entries, resolvedMode, fallbackModelId } = params;
  for (const entry of entries) {
    if (entry.kind === 'assistant') {
      if (entry.thinking) {
        history.push({
          id: `${entry.id}_th`,
          role: 'assistant',
          kind: 'thinking',
          text: entry.thinking,
          content: entry.thinking,
          status: 'completed',
          timestamp: entry.timestamp,
          harnessMode: resolvedMode,
          modelId: entry.modelId || fallbackModelId,
        });
      }
      if (entry.content) {
        history.push({
          id: entry.id,
          role: 'assistant',
          kind: 'message',
          text: entry.content,
          content: entry.content,
          status: 'completed',
          timestamp: entry.timestamp,
          harnessMode: resolvedMode,
          modelId: entry.modelId || fallbackModelId,
        });
      }
    } else if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
      const formatted = serializeToolEntryContentForAcp(entry);
      history.push({
        id: entry.id,
        role: 'tool',
        kind: 'tool',
        label: entry.toolName || 'tool',
        text: formatted,
        content: formatted,
        timestamp: entry.timestamp,
        toolName: entry.toolName,
        toolCallId: entry.toolCallId,
        status: normalizeAcpHistoryStatus(entry.toolStatus, entry.isError),
        harnessMode: resolvedMode,
        modelId: entry.modelId || fallbackModelId,
      });
    }
  }
}

export interface AcpStdioHandler {
  handleRpcLine(line: string, onEmit?: (jsonLine: string) => void): Promise<string[]>;
  abortAllActiveRuns(): number;
  dispose?: () => void | Promise<void>;
}

export interface AttachAcpStdioOptions {
  registerSignals?: boolean;
  exit?: (code: number) => void;
  shutdownTimeoutMs?: number;
}

const DEFAULT_ACP_SHUTDOWN_TIMEOUT_MS = 3_000;

/**
 * Attaches a non-blocking newline-delimited JSON-RPC 2.0 stdio loop to `OsmatAcpServer`.
 * `OsmatAcpServer.handleRpcLine` synchronously captures cancel generations and sequences
 * `session/prompt` per session via `sessionLocks`, allowing non-prompt RPCs and other sessions
 * to run concurrently. Closing `input` or receiving `SIGINT`/`SIGTERM` runs idempotent async
 * disposal with a bounded exit deadline before terminating.
 */
export function attachAcpStdioServer(
  acp: AcpStdioHandler,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  options?: AttachAcpStdioOptions,
): Interface {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const exitFn = options?.exit ?? ((code: number) => process.exit(code));
  const timeoutMs =
    typeof options?.shutdownTimeoutMs === 'number' &&
    Number.isFinite(options.shutdownTimeoutMs) &&
    options.shutdownTimeoutMs >= 0
      ? options.shutdownTimeoutMs
      : DEFAULT_ACP_SHUTDOWN_TIMEOUT_MS;
  let rlClosed = false;
  let disposePromise: Promise<void> | null = null;
  let exitScheduled = false;
  let signalsRegistered = false;

  const writeLine = (outLine: string): void => {
    if (output.writable) output.write(`${outLine}\n`);
  };

  const unregisterSignals = (): void => {
    if (!signalsRegistered) return;
    signalsRegistered = false;
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  const shutdown = (exitCode?: number): void => {
    if (!rlClosed) {
      rlClosed = true;
      rl.close();
    }
    if (!disposePromise) {
      try {
        const res = acp.dispose ? acp.dispose() : acp.abortAllActiveRuns();
        disposePromise = Promise.resolve(res).then(
          () => undefined,
          () => undefined,
        );
      } catch {
        disposePromise = Promise.resolve();
      }
      void disposePromise.finally(() => {
        if (!exitScheduled) unregisterSignals();
      });
    }
    if (typeof exitCode === 'number' && !exitScheduled) {
      exitScheduled = true;
      let exited = false;
      const finishExit = (): void => {
        if (exited) return;
        exited = true;
        clearTimeout(timer);
        unregisterSignals();
        exitFn(exitCode);
      };
      const timer = setTimeout(finishExit, timeoutMs);
      timer.unref?.();
      void disposePromise.finally(finishExit);
    }
  };

  const onSigInt = (): void => shutdown(130);
  const onSigTerm = (): void => shutdown(143);

  if (options?.registerSignals) {
    signalsRegistered = true;
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void acp.handleRpcLine(trimmed, writeLine).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'ACP internal error';
      writeLine(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: msg } }));
    });
  });
  rl.on('close', () => shutdown());
  return rl;
}
