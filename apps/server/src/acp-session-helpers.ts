/**
 * ACP Session ID Normalization, History Redaction & Loop-Entry Mapping (`acp-session-helpers.ts`).
 * Extracted from `acp-server.ts` for strict single-file hygiene (<= 800 lines).
 * Author: Tanner
 */
import { createInterface, type Interface } from 'node:readline';
import type { ResolvedHarnessMode, SessionTreeEntry } from '@osmat/protocol';
import { formatToolContentForAcp } from './acp-memory-redaction.js';
import type { AcpHistoryItem } from './acp-server.js';

export const OSMAT_SESSION_PREFIX = 'osmat_';

export function normalizeAcpSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.startsWith(OSMAT_SESSION_PREFIX) ? trimmed : `${OSMAT_SESSION_PREFIX}${trimmed}`;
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

export function redactAcpHistoryItem(item: AcpHistoryItem): AcpHistoryItem {
  if (item.kind !== 'tool_call' && item.kind !== 'tool_call_update') {
    return item;
  }
  const redacted = formatToolContentForAcp(item.toolName, item.content);
  return redacted === item.content ? item : { ...item, content: redacted };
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
          kind: 'agent_thought_chunk',
          content: entry.thinking,
          timestamp: entry.timestamp,
          harnessMode: resolvedMode,
          modelId: entry.modelId || fallbackModelId,
        });
      }
      if (entry.content) {
        history.push({
          id: entry.id,
          role: 'assistant',
          kind: 'agent_message_chunk',
          content: entry.content,
          timestamp: entry.timestamp,
          harnessMode: resolvedMode,
          modelId: entry.modelId || fallbackModelId,
        });
      }
    } else if (entry.kind === 'tool_call' || entry.kind === 'tool_result') {
      history.push({
        id: entry.id,
        role: 'tool',
        kind: entry.kind === 'tool_call' ? 'tool_call' : 'tool_call_update',
        content: formatToolContentForAcp(entry.toolName, entry.content ?? ''),
        timestamp: entry.timestamp,
        toolName: entry.toolName,
        toolCallId: entry.toolCallId,
        status: entry.toolStatus,
        harnessMode: resolvedMode,
        modelId: entry.modelId || fallbackModelId,
      });
    }
  }
}

export interface AcpStdioHandler {
  handleRpcLine(line: string, onEmit?: (jsonLine: string) => void): Promise<string[]>;
  abortAllActiveRuns(): number;
  dispose?: () => void;
}

/**
 * Attaches a non-blocking newline-delimited JSON-RPC 2.0 stdio loop to `OsmatAcpServer`.
 * `OsmatAcpServer.handleRpcLine` synchronously captures cancel generations and sequences
 * `session/prompt` per session via `sessionLocks`, allowing non-prompt RPCs and other sessions
 * to run concurrently. Closing `input` aborts all active runs and disposes MCP resources.
 */
export function attachAcpStdioServer(
  acp: AcpStdioHandler,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  options?: { registerSignals?: boolean },
): Interface {
  const rl = createInterface({ input, crlfDelay: Infinity });
  let closed = false;
  const writeLine = (outLine: string): void => {
    if (output.writable) output.write(`${outLine}\n`);
  };
  const onSigInt = (): void => {
    rl.close();
    process.exit(130);
  };
  const onSigTerm = (): void => {
    rl.close();
    process.exit(143);
  };
  if (options?.registerSignals) {
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
  }
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void acp.handleRpcLine(trimmed, writeLine).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'ACP internal error';
      writeLine(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: msg } }));
    });
  });
  rl.on('close', () => {
    if (closed) return;
    closed = true;
    if (options?.registerSignals) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
    if (acp.dispose) acp.dispose();
    else acp.abortAllActiveRuns();
  });
  return rl;
}
