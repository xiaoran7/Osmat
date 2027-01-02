import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { OsmatAcpServer, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

/**
 * End-to-end behavioral regression tests for `exec_shell` truncation header propagation
 * across real `NodeWorkspaceOperations`, HTTP `/v1/runs/stream`, and ACP `session/prompt`.
 * Uses a local deterministic `WireStreamFn` mock (no external LLM API calls).
 * Author: Tanner
 */

const EMIT_SCRIPT = `
const mode = process.argv[2];
if (mode === 'small') {
  process.stdout.write('SMALL_OUTPUT_OK\\n');
  process.exitCode = 0;
} else if (mode === 'bytes') {
  process.stdout.write('FIRST_ERROR_MARKER\\n');
  process.stdout.write('B'.repeat(65 * 1024) + '\\nTAIL_BYTES_MARKER\\n');
  process.exitCode = 1;
} else if (mode === 'lines') {
  const lines = ['FIRST_LINE_MARKER'];
  for (let i = 1; i <= 2400; i += 1) lines.push('line-' + i);
  process.stdout.write(lines.join('\\n') + '\\n');
  process.exitCode = 0;
} else if (mode === 'dual') {
  process.stdout.write('STDOUT_FIRST\\n' + 'O'.repeat(30 * 1024) + '\\nSTDOUT_TAIL\\n');
  process.stderr.write('STDERR_FIRST\\n' + 'E'.repeat(30 * 1024) + '\\nSTDERR_TAIL\\n');
  process.exitCode = 1;
} else if (mode === 'ring') {
  process.stdout.write('RING_FIRST_MARKER\\n');
  const chunk = 'R'.repeat(32 * 1024) + '\\n';
  for (let i = 0; i < 10; i += 1) process.stdout.write(chunk);
  process.stdout.write('RING_TAIL_MARKER\\n');
  process.exitCode = 1;
} else if (mode === 'timeout-truncated') {
  process.stdout.write('TIMEOUT_FIRST_MARKER\\n' + 'T'.repeat(65 * 1024) + '\\nTIMEOUT_TAIL_MARKER\\n');
  setTimeout(() => { process.exitCode = 0; }, 10000);
}
`;

function makeTurnResult(
  req: WireTurnRequest,
  opts: {
    stopReason: 'end_turn' | 'tool_use';
    text?: string;
    toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  },
): WireTurnResult {
  const text = opts.text ?? '';
  if (text) req.onEvent?.({ type: 'text_delta', delta: text });
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: opts.stopReason,
    thinking: '',
    text,
    toolCalls: (opts.toolCalls ?? []).map((tc) => ({ ...tc, inputJson: JSON.stringify(tc.input) })),
    resolvedModel: req.model.id,
    resolvedProvider: req.model.provider || 'anthropic',
    ttftMs: 1,
    usage: { inputTokens: 24, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

function shellCmdFor(mode: string): string {
  return `${JSON.stringify(process.execPath)} emit.mjs ${mode}`;
}

async function sendRpc(
  acp: OsmatAcpServer,
  id: number,
  method: string,
  params?: Record<string, unknown>,
): Promise<Array<Record<string, unknown>>> {
  const lines = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('@osmat/server exec_shell truncation header across HTTP and ACP', () => {
  const activeServers: OsmatServerHandle[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function setupWorkspace(): Promise<{ dataDir: string; wsDir: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-exec-trunc-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dataDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });
    await writeFile(join(wsDir, 'emit.mjs'), EMIT_SCRIPT, 'utf8');
    return { dataDir, wsDir };
  }

  it('surfaces truncated=true on byte, line, dual-stream, ring-overflow, and timeout+truncation over HTTP /v1/runs/stream while keeping non-truncated output unchanged', async () => {
    const { dataDir, wsDir } = await setupWorkspace();
    const capturedToolResults = new Map<string, string>();
    let activeScenario = '';
    let turnInScenario = 0;

    const streamTurnOverride: WireStreamFn = async (req) => {
      turnInScenario += 1;
      const toolMsgs = req.messages.filter((m) => m.role === 'tool_result');
      if (turnInScenario === 1) {
        const input: Record<string, unknown> = { command: shellCmdFor(activeScenario) };
        if (activeScenario === 'timeout-truncated') input.timeoutMs = 300;
        return makeTurnResult(req, {
          stopReason: 'tool_use',
          toolCalls: [{ id: `tc_${activeScenario}`, name: 'exec_shell', input }],
        });
      }
      capturedToolResults.set(activeScenario, toolMsgs.at(-1)?.content ?? '');
      return makeTurnResult(req, { stopReason: 'end_turn', text: `done:${activeScenario}` });
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: wsDir,
      skipAdbProbe: true,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const runScenario = async (mode: string) => {
      activeScenario = mode;
      turnInScenario = 0;
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: `sess_http_${mode}`,
          modelId: 'anthropic/claude-opus-4-6',
          harnessMode: 'pi-sovereign',
          prompt: `Run scenario ${mode}`,
        }),
      });
      expect(res.status).toBe(200);
      const sseText = await res.text();
      expect(sseText).toContain('event: run_done');
      return { sseText, toolResult: capturedToolResults.get(mode) ?? '' };
    };

    const small = await runScenario('small');
    const smallHeader = small.toolResult.split('\n')[0] ?? '';
    expect(smallHeader).toMatch(/^exitCode=0 durationMs=\d+$/);
    expect(small.toolResult).not.toContain('truncated=');
    expect(small.toolResult).toContain('SMALL_OUTPUT_OK');

    const bytes = await runScenario('bytes');
    expect(bytes.toolResult.split('\n')[0]).toMatch(/^exitCode=1 durationMs=\d+ truncated=true$/);
    expect(bytes.toolResult).toContain('TAIL_BYTES_MARKER');
    expect(bytes.toolResult).not.toContain('FIRST_ERROR_MARKER');
    expect(bytes.sseText).toContain('truncated=true');

    const lines = await runScenario('lines');
    expect(lines.toolResult.split('\n')[0]).toMatch(/^exitCode=0 durationMs=\d+ truncated=true$/);
    expect(lines.toolResult).toContain('line-2400');
    expect(lines.toolResult).not.toContain('FIRST_LINE_MARKER');

    const dual = await runScenario('dual');
    expect(dual.toolResult.split('\n')[0]).toMatch(/^exitCode=1 durationMs=\d+ truncated=true$/);
    expect(dual.toolResult).toContain('stdout:\n');
    expect(dual.toolResult).toContain('stderr:\n');
    expect(dual.toolResult).toContain('STDOUT_TAIL');
    expect(dual.toolResult).toContain('STDERR_TAIL');

    const ring = await runScenario('ring');
    expect(ring.toolResult.split('\n')[0]).toMatch(/^exitCode=1 durationMs=\d+ truncated=true$/);
    expect(ring.toolResult).toContain('RING_TAIL_MARKER');
    expect(ring.toolResult).not.toContain('RING_FIRST_MARKER');

    const timeoutTrunc = await runScenario('timeout-truncated');
    expect(timeoutTrunc.toolResult.split('\n')[0]).toMatch(/^exitCode=124 durationMs=\d+ timedOut=true truncated=true$/);
    expect(timeoutTrunc.toolResult).toContain('error: Shell command timed out after 300ms');
  });

  it('surfaces truncated=true on truncated exec_shell and omits it on non-truncated exec_shell over ACP session/prompt', async () => {
    const { dataDir, wsDir } = await setupWorkspace();
    const capturedByMode = new Map<string, string>();
    let currentMode = '';
    let turn = 0;

    const streamTurn: WireStreamFn = async (req) => {
      turn += 1;
      const toolMsgs = req.messages.filter((m) => m.role === 'tool_result');
      if (turn === 1) {
        return makeTurnResult(req, {
          stopReason: 'tool_use',
          toolCalls: [{ id: `tc_acp_${currentMode}`, name: 'exec_shell', input: { command: shellCmdFor(currentMode) } }],
        });
      }
      capturedByMode.set(currentMode, toolMsgs.at(-1)?.content ?? '');
      return makeTurnResult(req, { stopReason: 'end_turn', text: `acp-done:${currentMode}` });
    };

    const acp = new OsmatAcpServer(undefined, {
      apiBaseUrl: 'http://127.0.0.1:3425',
      dataDir,
      streamTurn,
    });
    cleanups.push(() => acp.dispose());

    const [newRes] = await sendRpc(acp, 1, 'session/new', { cwd: wsDir, model: 'anthropic/claude-opus-4-6' });
    const sessionId = (newRes?.result as { sessionId: string }).sessionId;

    currentMode = 'bytes';
    turn = 0;
    const truncFrames = await sendRpc(acp, 2, 'session/prompt', { sessionId, prompt: 'Run truncated shell command' });
    expect(truncFrames.at(-1)?.result).toMatchObject({ stopReason: 'end_turn', sessionId });
    const truncResult = capturedByMode.get('bytes') ?? '';
    expect(truncResult.split('\n')[0]).toMatch(/^exitCode=1 durationMs=\d+ truncated=true$/);
    expect(JSON.stringify(truncFrames)).toContain('truncated=true');

    currentMode = 'small';
    turn = 0;
    const smallFrames = await sendRpc(acp, 3, 'session/prompt', { sessionId, prompt: 'Run small shell command' });
    expect(smallFrames.at(-1)?.result).toMatchObject({ stopReason: 'end_turn', sessionId });
    const smallResult = capturedByMode.get('small') ?? '';
    expect(smallResult.split('\n')[0]).toMatch(/^exitCode=0 durationMs=\d+$/);
    expect(smallResult).not.toContain('truncated=');
  });
});
