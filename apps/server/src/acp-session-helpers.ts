/**
 * ACP Session ID Normalization, History Redaction & Loop-Entry Mapping (`acp-session-helpers.ts`).
 * Extracted from `acp-server.ts` for strict single-file hygiene (<= 800 lines).
 * Author: Tanner
 */
import { createInterface } from 'node:readline';
import type { ResolvedHarnessMode, SessionTreeEntry } from '@osmat/protocol';
import { formatToolContentForAcp } from './acp-memory-redaction.js';
import { isCancelRpcLine, type AcpHistoryItem } from './acp-server.js';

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

export interface AcpStdioCliServer {
  handleRpcLine(line: string, onEmit?: (jsonLine: string) => void): Promise<string[]>;
  dispose(): void;
}

export interface AcpStdioCliOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  registerSignals?: boolean;
  onExit?: (code: number) => void;
}

export function runAcpStdioCli(acp: AcpStdioCliServer, options: AcpStdioCliOptions = {}): { close: () => void } {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const rl = createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  let disposed = false;

  const formatInternalError = (err: unknown): string =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32603, message: err instanceof Error ? err.message : 'ACP internal error' },
    });

  const cleanupSignals = (): void => {
    if (options.registerSignals === false) return;
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  const shutdown = (exitCode?: number): void => {
    if (disposed) return;
    disposed = true;
    cleanupSignals();
    rl.close();
    acp.dispose();
    if (typeof exitCode === 'number') {
      if (options.onExit) options.onExit(exitCode);
      else process.exit(exitCode);
    }
  };

  const onSigInt = (): void => {
    shutdown(130);
  };
  const onSigTerm = (): void => {
    shutdown(143);
  };

  rl.on('line', (line) => {
    // Fast-path bypass: `session/cancel` must abort an active streaming prompt immediately instead of waiting behind it in `chain`!
    if (isCancelRpcLine(line)) {
      void acp
        .handleRpcLine(line, (outLine) => {
          output.write(`${outLine}\n`);
        })
        .catch((err: unknown) => {
          output.write(`${formatInternalError(err)}\n`);
        });
      return;
    }
    chain = chain
      .then(async () => {
        await acp.handleRpcLine(line, (outLine) => {
          output.write(`${outLine}\n`);
        });
      })
      .catch((err: unknown) => {
        output.write(`${formatInternalError(err)}\n`);
      });
  });

  rl.on('close', () => {
    shutdown();
  });

  if (options.registerSignals !== false) {
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  return {
    close: () => {
      rl.close();
      shutdown();
    },
  };
}
