/**
 * ACP Stdio JSON-RPC 2.0 Loop & Bounded Signal Shutdown (`acp-stdio-server.ts`).
 * Self-contained (`node:readline` only) so real-signal child-process tests can transpile it
 * directly without workspace package resolution.
 * Author: Tanner
 */
import { createInterface, type Interface } from 'node:readline';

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
