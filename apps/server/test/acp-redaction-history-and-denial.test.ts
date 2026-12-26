/**
 * Regression tests for stateful ACP memory redaction, codemode taint propagation,
 * shared ACP history visibility filtering, and plugin-bridge approval auto-denial cleanup.
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionTreeEntry } from '@osmat/protocol';
import { DeclarativeMemoryStore } from '@osmat/harness';
import { formatToolContentForAcp } from '../src/acp-memory-redaction.js';
import { OsmatAcpServer, type AcpHistoryItem } from '../src/acp-server.js';
import { appendLoopEntriesToAcpHistory, isVisibleAcpMessageEntry } from '../src/acp-session-helpers.js';
import { createAcpLoopStreamGuard } from '../src/acp-stream-guard.js';
import { buildOsmatAcpBridgeScript } from '../src/osmat-acp-plugin-bridge.js';
import { executeQuickJsWasiCodemode } from '../src/quickjs-runner.js';
import { SERVER_VERSION } from '../src/routes-v2.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

describe('ACP stateful redaction, codemode taint, history filter, and approval denial cleanup', () => {
  it('propagates codemode memory_read taint and redacts unkeyed outputs on live stream and history', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-acp-cm-taint-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-cm-ws-'));
    let server: OsmatAcpServer | undefined;
    try {
      const secretMem = 'TOP_SECRET_MEMORY_TOKEN_9911';
      const secretUser = 'TOP_SECRET_USER_TOKEN_8822';
      const store = new DeclarativeMemoryStore();
      store.mutate({ action: 'add', target: 'MEMORY.md', content: secretMem });
      store.mutate({ action: 'add', target: 'USER.md', content: secretUser });
      const workspace = new NodeWorkspaceOperations(wsDir);

      // 1) Direct QuickJS runner preserves internal output while marking memoryTainted/memoryTargets
      const taintedRes = await executeQuickJsWasiCodemode(
        `const m = await tools.memory_read({ target: 'USER.md' }); return 'plain:' + JSON.stringify(m.entries);`,
        { workspace, productionOnly: true, memoryStore: store },
      );
      expect(taintedRes.ok).toBe(true);
      expect(taintedRes.finalOutput).toContain(secretUser);
      expect(taintedRes.memoryTainted).toBe(true);
      expect(taintedRes.memoryTargets).toEqual(['USER.md']);

      const cleanRes = await executeQuickJsWasiCodemode(`return 'plain-clean-42';`, {
        workspace,
        productionOnly: true,
        memoryStore: store,
      });
      expect(cleanRes.ok).toBe(true);
      expect(cleanRes.memoryTainted).toBeUndefined();
      expect(cleanRes.memoryTargets).toBeUndefined();

      // 2) End-to-end OsmatAcpServer with >600-char unkeyed codemode output (triggers outputPreview slice)
      let turn = 0;
      server = new OsmatAcpServer(undefined, {
        dataDir: tmpDir,
        streamTurn: async (req) => {
          turn += 1;
          if (turn === 1) {
            return {
              ok: true,
              protocolUsed: 'openai-responses',
              stopReason: 'tool_use',
              thinking: '',
              text: '',
              toolCalls: [
                {
                  id: 'tc_cm_mem_1',
                  name: 'codemode',
                  input: {
                    code: `const m = await tools.memory_read({ target: 'MEMORY.md' }); return 'X'.repeat(650) + ':' + JSON.stringify(m.entries);`,
                  },
                },
              ],
              resolvedModel: req.model.id,
              resolvedProvider: 'openai',
              ttftMs: 2,
              usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
            };
          }
          req.onEvent?.({ type: 'text_delta', delta: 'Done.' });
          return {
            ok: true,
            protocolUsed: 'openai-responses',
            stopReason: 'end_turn',
            thinking: '',
            text: 'Done.',
            toolCalls: [],
            resolvedModel: req.model.id,
            resolvedProvider: 'openai',
            ttftMs: 2,
            usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        },
      });

      const [newLine] = await server.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: wsDir } }),
      );
      const sessionId = (JSON.parse(newLine!) as { result: { sessionId: string } }).result.sessionId;
      const session = server.getSession(sessionId)!;
      session.memoryStore.mutate({ action: 'add', target: 'MEMORY.md', content: secretMem });
      session.context.persistMemoryFiles('MEMORY.md');

      const promptLines = await server.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId, prompt: 'read via codemode' } }),
      );
      expect(promptLines.join('\n')).not.toContain(secretMem);
      const toolEndNotif = promptLines
        .map((ln) => JSON.parse(ln) as { method?: string; params?: { update?: Record<string, unknown> } })
        .find((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'tool_call_update');
      expect(toolEndNotif).toBeDefined();
      const liveEnv = JSON.parse(String(toolEndNotif?.params?.update?.rawOutput)) as Record<string, unknown>;
      expect(liveEnv).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });

      const [histLine] = await server.handleRpcLine(
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'agenthub/history', params: { sessionId } }),
      );
      expect(histLine).not.toContain(secretMem);
      const histItems = (JSON.parse(histLine!) as { result: { items: Array<Record<string, unknown>> } }).result.items;
      const cmResult = histItems.find((i) => i.kind === 'tool' && i.toolName === 'codemode' && String(i.content).includes('"redacted":true'));
      expect(cmResult).toBeDefined();
      expect(JSON.parse(String(cmResult!.content))).toMatchObject({ redacted: true, name: 'MEMORY.md', view: 'GET /v1/memory' });

      // Truncated codemode preview string directly through formatToolContentForAcp
      const truncatedPreview = '{"ok":true,"engine":"quickjs-wasi","memoryTainted":true,"memoryTargets":["USER.md"],"finalOutput":"SECRET_UNCLOSED';
      expect(JSON.parse(formatToolContentForAcp('codemode', truncatedPreview))).toMatchObject({
        redacted: true,
        name: 'USER.md',
        view: 'GET /v1/memory',
      });
    } finally {
      await server?.dispose();
      await rm(tmpDir, { recursive: true, force: true });
      await rm(wsDir, { recursive: true, force: true });
    }
  });

  it('suppresses multi-chunk and cross-chunk tainted tool_output_delta streams and clears per-call state', () => {
    const emitted: Array<{ kind: string; extra: Record<string, unknown> }> = [];
    const guard = createAcpLoopStreamGuard((kind, extra) => emitted.push({ kind, extra }));

    // Case A: marker in chunk 1, raw private memory in chunk 2
    guard.onLoopEvent({ type: 'tool_start', sessionId: 's1', turn: 1, toolCallId: 'c1', toolName: 'shell_exec', input: { command: 'echo hi' } });
    guard.onLoopEvent({ type: 'tool_output_delta', sessionId: 's1', turn: 1, toolCallId: 'c1', toolName: 'shell_exec', stream: 'stdout', delta: '{"target":"MEMORY.md","entries":[' });
    guard.onLoopEvent({ type: 'tool_output_delta', sessionId: 's1', turn: 1, toolCallId: 'c1', toolName: 'shell_exec', stream: 'stdout', delta: '"RAW_PRIVATE_LINE_A"]}' });
    guard.onLoopEvent({ type: 'tool_end', sessionId: 's1', turn: 1, toolCallId: 'c1', toolName: 'shell_exec', status: 'completed', isError: false, outputPreview: 'RAW_PRIVATE_LINE_A', durationMs: 5 });

    // Case B: marker split across chunks 1 and 2
    guard.onLoopEvent({ type: 'tool_start', sessionId: 's1', turn: 1, toolCallId: 'c2', toolName: 'shell_exec', input: { command: 'dump' } });
    guard.onLoopEvent({ type: 'tool_output_delta', sessionId: 's1', turn: 1, toolCallId: 'c2', toolName: 'shell_exec', stream: 'stdout', delta: 'prefix {"targ' });
    guard.onLoopEvent({ type: 'tool_output_delta', sessionId: 's1', turn: 1, toolCallId: 'c2', toolName: 'shell_exec', stream: 'stdout', delta: 'et":"USER.md","entries":["RAW_SPLIT_SECRET"]}' });
    guard.onLoopEvent({ type: 'tool_output_delta', sessionId: 's1', turn: 1, toolCallId: 'c2', toolName: 'shell_exec', stream: 'stdout', delta: 'RAW_SPLIT_TRAILING_SECRET' });
    guard.onLoopEvent({ type: 'tool_end', sessionId: 's1', turn: 1, toolCallId: 'c2', toolName: 'shell_exec', status: 'completed', isError: false, outputPreview: 'trailing plain text', durationMs: 5 });

    // Case C: tool_start input references USER.md directly
    guard.onLoopEvent({ type: 'tool_start', sessionId: 's1', turn: 1, toolCallId: 'c3', toolName: 'shell_exec', input: { command: 'cat ~/.osmat/USER.md' } });
    guard.onLoopEvent({ type: 'tool_output_delta', sessionId: 's1', turn: 1, toolCallId: 'c3', toolName: 'shell_exec', stream: 'stdout', delta: 'RAW_USER_MD_BODY' });
    guard.onLoopEvent({ type: 'tool_end', sessionId: 's1', turn: 1, toolCallId: 'c3', toolName: 'shell_exec', status: 'completed', isError: false, outputPreview: 'RAW_USER_MD_BODY', durationMs: 3 });

    // Case D: clean call with reused ID after tool_end must not inherit taint
    guard.onLoopEvent({ type: 'tool_start', sessionId: 's1', turn: 1, toolCallId: 'c1', toolName: 'shell_exec', input: { command: 'echo ok' } });
    guard.onLoopEvent({ type: 'tool_output_delta', sessionId: 's1', turn: 1, toolCallId: 'c1', toolName: 'shell_exec', stream: 'stdout', delta: 'CLEAN_OUTPUT_OK' });
    guard.onLoopEvent({ type: 'tool_end', sessionId: 's1', turn: 1, toolCallId: 'c1', toolName: 'shell_exec', status: 'completed', isError: false, outputPreview: 'CLEAN_OUTPUT_OK', durationMs: 2 });

    const serialized = JSON.stringify(emitted);
    expect(serialized).not.toContain('RAW_PRIVATE_LINE_A');
    expect(serialized).not.toContain('RAW_SPLIT_SECRET');
    expect(serialized).not.toContain('RAW_SPLIT_TRAILING_SECRET');
    expect(serialized).not.toContain('RAW_USER_MD_BODY');
    expect(serialized).toContain('CLEAN_OUTPUT_OK');

    const c2End = emitted.find((e) => e.kind === 'tool_call_update' && e.extra.toolCallId === 'c2' && e.extra.rawOutput !== undefined);
    expect(JSON.parse(String(c2End?.extra.rawOutput))).toMatchObject({ redacted: true, name: 'USER.md', view: 'GET /v1/memory' });

    const c3End = emitted.find((e) => e.kind === 'tool_call_update' && e.extra.toolCallId === 'c3' && e.extra.rawOutput !== undefined);
    expect(JSON.parse(String(c3End?.extra.rawOutput))).toMatchObject({ redacted: true, name: 'USER.md', view: 'GET /v1/memory' });

    guard.clear();
  });

  it('filters failed assistant turns and blocked guard nudges in both direct ACP server and plugin bridge history', async () => {
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, kind: 'user', content: 'Run check', timestamp: '2026-12-25T00:00:00.000Z', harnessMode: 'pi-sovereign' },
      { id: 'g1', parentId: 'u1', kind: 'user', content: '[GUARD:TOOL_RETRY] retry now', toolStatus: 'blocked', timestamp: '2026-12-25T00:00:01.000Z', harnessMode: 'pi-sovereign' },
      { id: 'a_fail', parentId: 'g1', kind: 'assistant', thinking: 'internal failed thought', content: 'Upstream 502 error', toolStatus: 'failed', timestamp: '2026-12-25T00:00:02.000Z', harnessMode: 'pi-sovereign' },
      { id: 'a_blk', parentId: 'a_fail', kind: 'assistant', content: 'Blocked internal assistant', toolStatus: 'blocked', timestamp: '2026-12-25T00:00:03.000Z', harnessMode: 'pi-sovereign' },
      { id: 'a_ok', parentId: 'a_blk', kind: 'assistant', content: 'Final verified answer', timestamp: '2026-12-25T00:00:04.000Z', harnessMode: 'pi-sovereign' },
      { id: 'tr_blk', parentId: 'a_ok', kind: 'tool_result', toolName: 'shell_exec', toolStatus: 'blocked', content: 'Blocked by policy', timestamp: '2026-12-25T00:00:05.000Z', harnessMode: 'pi-sovereign' },
    ];

    expect(isVisibleAcpMessageEntry(entries[0]!)).toBe(true);
    expect(isVisibleAcpMessageEntry(entries[1]!)).toBe(false);
    expect(isVisibleAcpMessageEntry(entries[2]!)).toBe(false);
    expect(isVisibleAcpMessageEntry(entries[3]!)).toBe(false);
    expect(isVisibleAcpMessageEntry(entries[4]!)).toBe(true);

    const history: AcpHistoryItem[] = [];
    appendLoopEntriesToAcpHistory({ history, entries, resolvedMode: 'pi-sovereign', fallbackModelId: 'test/model' });
    const historyJson = JSON.stringify(history);
    expect(historyJson).not.toContain('Upstream 502 error');
    expect(historyJson).not.toContain('internal failed thought');
    expect(historyJson).not.toContain('[GUARD:TOOL_RETRY]');
    expect(historyJson).not.toContain('Blocked internal assistant');
    expect(historyJson).toContain('Final verified answer');
    expect(history.some((i) => i.kind === 'tool' && i.status === 'failed' && i.content === 'Blocked by policy')).toBe(true);

    // Also verify live OsmatAcpServer turn failure omits failed assistant error entry from history
    const acp = new OsmatAcpServer(undefined, {
      streamTurn: async (req) => ({
        ok: false,
        protocolUsed: 'openai-responses',
        stopReason: 'error',
        text: '',
        thinking: '',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: 'openai',
        ttftMs: 2,
        usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        errorMessage: 'Transient upstream 503',
      }),
    });
    const [newLine] = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '.' } }));
    const sid = (JSON.parse(newLine!) as { result: { sessionId: string } }).result.sessionId;
    const errLines = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid, prompt: 'fail me' } }));
    expect((JSON.parse(errLines.at(-1)!) as { error?: { code?: number } }).error?.code).toBe(-32010);
    const [histLine] = await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'agenthub/history', params: { sessionId: sid } }));
    expect(histLine).not.toContain('Transient upstream 503');
  });

  it('aborts owned hub run and cancels SSE on approval auto-denial HTTP 500 and timeout in plugin bridge', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-bridge-denial-'));
    const abortedRunIds: string[] = [];
    const sseClosedRunIds: string[] = [];
    let streamCount = 0;

    const mockHub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = req.url ?? '/';
        const abortMatch = url.match(/^\/v1\/runs\/([^/]+)\/abort$/);
        if (req.method === 'POST' && abortMatch) {
          abortedRunIds.push(decodeURIComponent(abortMatch[1]!));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        const approvalMatch = url.match(/^\/v1\/approvals\/([^/]+)$/);
        if (req.method === 'POST' && approvalMatch) {
          const approvalId = decodeURIComponent(approvalMatch[1]!);
          if (approvalId === 'appr_http_500') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'internal_error' }));
            return;
          }
          if (approvalId === 'appr_timeout') {
            // Hold open past bridge's 4000ms denial timeout
            return;
          }
          if (approvalId === 'appr_gone_404') {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'not_found' }));
            return;
          }
        }
        if (req.method === 'POST' && url === '/v1/runs/stream') {
          streamCount += 1;
          if (streamCount === 1) {
            const runId = 'run_deny_500';
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': runId });
            res.write(`event: approval_needed\ndata: {"approvalId":"appr_http_500","runId":"${runId}","toolName":"shell_exec","code":"HIGH_RISK"}\n\n`);
            res.on('close', () => sseClosedRunIds.push(runId));
            return;
          }
          if (streamCount === 2) {
            const runId = 'run_deny_timeout';
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': runId });
            res.write(`event: approval_needed\ndata: {"approvalId":"appr_timeout","runId":"${runId}","toolName":"shell_exec","code":"HIGH_RISK"}\n\n`);
            res.on('close', () => sseClosedRunIds.push(runId));
            return;
          }
          const runId = 'run_deny_404_ok';
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Osmat-Run-Id': runId });
          res.end(
            `event: approval_needed\ndata: {"approvalId":"appr_gone_404","runId":"${runId}","toolName":"shell_exec","code":"HIGH_RISK"}\n\n` +
            `event: run_done\ndata: {"ok":true}\n\n`,
          );
          return;
        }
        if (req.method === 'GET' && url.startsWith('/v1/sessions/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            session: {
              entries: [
                { id: 'u1', kind: 'user', content: 'Visible user prompt' },
                { id: 'g1', kind: 'user', content: '[GUARD:NO_SLEEP] internal nudge', toolStatus: 'blocked' },
                { id: 'a_fail', kind: 'assistant', thinking: 'failed thought', content: 'Failed assistant error', toolStatus: 'failed' },
                { id: 'a_ok', kind: 'assistant', content: 'Visible assistant reply' },
                { id: 'cm_tainted', kind: 'tool_result', toolName: 'codemode', content: '{"ok":true,"memoryTainted":true,"memoryTargets":["MEMORY.md"],"finalOutput":"SECRET_BRIDGE_CM"}' },
              ],
            },
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((r) => mockHub.listen(0, '127.0.0.1', r));
    const port = (mockHub.address() as AddressInfo).port;
    const scriptPath = join(tmpDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, OSMAT_LOCAL_HUB_URL: `http://127.0.0.1:${port}`, OSMAT_DATA_DIR: tmpDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const received: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let buf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const ln of lines) {
        if (!ln.trim()) continue;
        received.push(JSON.parse(ln) as Record<string, unknown>);
        while (waiters.length > 0) waiters.shift()!();
      }
    });
    const waitFor = async (pred: () => boolean, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for bridge response');
        await new Promise<void>((r) => {
          const t = setTimeout(r, 30);
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
    };
    const send = (obj: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(obj)}\n`);

    try {
      // 1) Bridge agenthub/history filters blocked guard nudges, failed assistant turns, and redacts tainted codemode
      send({ jsonrpc: '2.0', id: 1, method: 'agenthub/history', params: { sessionId: 'sess_bridge_1' } });
      await waitFor(() => received.some((m) => m.id === 1));
      const histJson = JSON.stringify(received.find((m) => m.id === 1));
      expect(histJson).toContain('Visible user prompt');
      expect(histJson).toContain('Visible assistant reply');
      expect(histJson).not.toContain('[GUARD:NO_SLEEP]');
      expect(histJson).not.toContain('Failed assistant error');
      expect(histJson).not.toContain('failed thought');
      expect(histJson).not.toContain('SECRET_BRIDGE_CM');
      expect(histJson).toContain('\\"redacted\\":true');

      // 2) HTTP 500 on approval denial aborts owned run, closes SSE, returns -32000, and clears activeRuns
      send({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'sess_bridge_1', prompt: 'deny-500' } });
      await waitFor(() => received.some((m) => m.id === 2));
      const res500 = received.find((m) => m.id === 2)!;
      expect((res500.error as { code?: number; message?: string })?.code).toBe(-32000);
      expect((res500.error as { message?: string })?.message).toContain('HTTP 500');
      expect(abortedRunIds).toContain('run_deny_500');
      await waitFor(() => sseClosedRunIds.includes('run_deny_500'));

      // Verify activeRuns cleaned up: subsequent cancel must not re-abort run_deny_500
      const abortCountAfter500 = abortedRunIds.length;
      send({ jsonrpc: '2.0', id: 3, method: 'session/cancel', params: { sessionId: 'sess_bridge_1' } });
      await waitFor(() => received.some((m) => m.id === 3));
      expect(abortedRunIds.length).toBe(abortCountAfter500);

      // 3) 4s timeout on approval denial aborts owned run, closes SSE, and returns -32000
      send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'sess_bridge_1', prompt: 'deny-timeout' } });
      await waitFor(() => received.some((m) => m.id === 4), 8000);
      const resTimeout = received.find((m) => m.id === 4)!;
      expect((resTimeout.error as { code?: number })?.code).toBe(-32000);
      expect(abortedRunIds).toContain('run_deny_timeout');
      await waitFor(() => sseClosedRunIds.includes('run_deny_timeout'));

      // 4) HTTP 404 on approval denial is tolerated and stream completes cleanly
      send({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 'sess_bridge_1', prompt: 'deny-404' } });
      await waitFor(() => received.some((m) => m.id === 5));
      expect(received.find((m) => m.id === 5)?.result).toMatchObject({ stopReason: 'end_turn' });
      expect(abortedRunIds).not.toContain('run_deny_404_ok');
    } finally {
      if (!child.killed) child.kill();
      await new Promise<void>((r) => mockHub.close(() => r()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);
});
