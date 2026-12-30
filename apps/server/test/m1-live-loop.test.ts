/**
 * Osmat v0.4.0 (Milestone M1) Server Integration Suite:
 * - `NodeWorkspaceOperations` path jail, CRLF preservation, `LINE#HASH|` window, and shell tree-kill
 * - `executeQuickJsWasiCodemode` real WASM async I/O, CPU/microtask loop interruption, and 64 MiB OOM guard
 * - Full HTTP `POST /v1/runs/live` + `/v1/workspace/*` multi-turn SSE roundtrip
 * Author: Tanner
 */
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeLineHash2 } from '@osmat/harness';
import {
  NodeWorkspaceOperations,
  createOsmatServer,
  createServerHostToolHandlers,
  executeQuickJsWasiCodemode,
  type OsmatServerHandle,
} from '../src/index.js';

function writeAnthropicSse(res: ServerResponse, events: Array<{ event: string; data: unknown }>): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Magpie-Model': 'claude-opus-4-6-202605',
    'X-Magpie-Provider': 'anthropic-direct',
  });
  for (const item of events) {
    res.write(`event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`);
  }
  res.end();
}

describe('@osmat/server v0.4.0 M1 workspace jail, QuickJS-WASI sandbox & live loop', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  it('enforces strict path jail, preserves CRLF on hashline edit, returns freshHashWindow on mismatch, and tree-kills timed-out shell', async () => {
    const wsDir = await makeTempDir('osmat-m1-ws-');
    const ws = new NodeWorkspaceOperations(wsDir);
    ws.ensureSeedReadme();

    const initialFiles = await ws.listFiles();
    expect(initialFiles.map((f) => f.path)).toContain('README.sandbox.md');

    // 1) Strict path boundary rejection
    const relEscape = await ws.readFile({ path: '../package.json' });
    expect(relEscape.ok).toBe(false);
    expect(relEscape.error).toContain('WorkspaceBoundaryError');

    const absEscape = await ws.readFile({ path: 'C:\\Windows\\win.ini' });
    expect(absEscape.ok).toBe(false);
    expect(absEscape.error).toContain('WorkspaceBoundaryError');

    const uncEscape = await ws.writeFile({ path: '\\\\127.0.0.1\\share\\pwn.txt', content: 'x' });
    expect(uncEscape.ok).toBe(false);
    expect(uncEscape.error).toContain('WorkspaceBoundaryError');

    // Trailing-dot ".git." segments & NTFS Alternate Data Streams (":ads") must be blocked
    expect((await ws.readFile({ path: '.git./config' })).ok).toBe(false);
    expect((await ws.writeFile({ path: 'file.txt:ads', content: 'x' })).ok).toBe(false);

    // grepSearch literal (case-insensitive) & regex pre-filtering inside workspace
    await ws.writeFile({ path: 'src/a.ts', content: 'export const alpha = "NeedleToken";\n' });
    await ws.writeFile({ path: 'src/b.ts', content: 'export const beta = "other";\n' });
    const hostHandlers = createServerHostToolHandlers({ workspace: ws });
    const literalRaw = await hostHandlers.grepSearch!({ query: 'needletoken', isRegex: false, maxResults: 10 });
    const literalMatches = Array.isArray(literalRaw) ? literalRaw : literalRaw.matches;
    expect(literalMatches).toHaveLength(1);
    expect(literalMatches[0]!.path).toBe('src/a.ts');
    const regexRaw = await hostHandlers.grepSearch!({ query: 'alpha\\s*=\\s*"Needle', isRegex: true, maxResults: 10 });
    const regexMatches = Array.isArray(regexRaw) ? regexRaw : regexRaw.matches;
    expect(regexMatches).toHaveLength(1);

    // 2) CRLF preservation & LINE#HASH| mismatch freshHashWindow
    const crlfRaw = ['const alpha = 1;', 'const threshold = 100;', 'const omega = 3;', ''].join('\r\n');
    await writeFile(join(ws.rootDir, 'discount.ts'), crlfRaw, 'utf8');

    const readRes = await ws.readFile({ path: 'discount.ts', withHashlines: true });
    expect(readRes.ok).toBe(true);
    expect(readRes.lineEnding).toBe('CRLF');
    const line2Hash = computeLineHash2('const threshold = 100;');
    expect(readRes.hashlineFormatted).toContain(`2#${line2Hash}|const threshold = 100;`);

    // Intentional wrong hash -> returns freshHashWindow (±2 surrounding lines)
    const badHash = line2Hash === 'BB' ? 'CC' : 'BB';
    const mismatchEdit = await ws.editFile({
      path: 'discount.ts',
      startAnchor: `2#${badHash}`,
      newText: 'const threshold = 200;',
      readToken: readRes.readToken,
    });
    expect(mismatchEdit.ok).toBe(false);
    expect(mismatchEdit.freshHashWindow).toBeDefined();
    expect(mismatchEdit.freshHashWindow).toContain(`1#${computeLineHash2('const alpha = 1;')}|const alpha = 1;`);
    expect(mismatchEdit.freshHashWindow).toContain(`2#${line2Hash}|const threshold = 100;`);
    expect(mismatchEdit.freshHashWindow).toContain(`3#${computeLineHash2('const omega = 3;')}|const omega = 3;`);

    // Valid hashline edit preserves CRLF bytes on disk
    const goodEdit = await ws.editFile({
      path: 'discount.ts',
      startAnchor: `2#${line2Hash}`,
      newText: 'const threshold = 250;',
      readToken: readRes.readToken,
    });
    expect(goodEdit.ok).toBe(true);
    expect(goodEdit.lineEndingPreserved).toBe('CRLF');
    expect(goodEdit.diffStat.additions).toBe(1);
    expect(goodEdit.diffStat.deletions).toBe(1);

    const diskAfter = await readFile(join(ws.rootDir, 'discount.ts'), 'utf8');
    expect(diskAfter).toBe(['const alpha = 1;', 'const threshold = 250;', 'const omega = 3;', ''].join('\r\n'));

    // 3) execShell with windowsHideApplied + timeout tree-kill
    const quickShell = await ws.execShell({ command: 'node -e "process.stdout.write(String(6 * 7))"', timeoutMs: 5_000 });
    expect(quickShell.ok).toBe(true);
    expect(quickShell.windowsHideApplied).toBe(true);
    expect(quickShell.stdout.trim()).toBe('42');

    const slowCmd =
      process.platform === 'win32'
        ? 'Start-Sleep -Seconds 10'
        : 'sleep 10';
    const timedOutShell = await ws.execShell({ command: slowCmd, timeoutMs: 350 });
    expect(timedOutShell.ok).toBe(false);
    expect(timedOutShell.windowsHideApplied).toBe(true);
    expect(timedOutShell.timedOut).toBe(true);
    expect(timedOutShell.treeKilled).toBe(true);
  }, 20_000);

  it('runs real quickjs-wasi WASM with async workspace I/O, interrupts sync & microtask infinite loops, and caps heap at 64 MiB', async () => {
    const wsDir = await makeTempDir('osmat-m1-qjs-');
    const ws = new NodeWorkspaceOperations(wsDir);

    // 1) Multi-tool async workspace write + read inside WASM
    const ioScript = [
      "const wr = await tools.workspace_write_file({ path: 'metrics/calc.json', content: JSON.stringify({ items: [10, 20, 30] }) });",
      "const rd = await tools.workspace_read_file({ path: 'metrics/calc.json', withHashlines: true });",
      'const parsed = JSON.parse(rd.content);',
      'const sum = parsed.items.reduce((a, b) => a + b, 0);',
      "store('lastSum', sum);",
      'console.log(`sum=${load("lastSum")} created=${wr.created}`);',
      'return { sum, lineEnding: rd.lineEnding, hasHash: Boolean(rd.hashlineFormatted) };',
    ].join('\n');

    const ioRes = await executeQuickJsWasiCodemode(ioScript, { workspace: ws, timeoutMs: 3_000 });
    expect(ioRes.ok).toBe(true);
    expect(ioRes.engine).toBe('quickjs-wasi');
    expect(ioRes.wasmHeapLimitBytes).toBe(67_108_864);
    expect(ioRes.wasmFingerprint).toContain('quickjs-wasi@');
    expect(ioRes.interrupted).toBe(false);
    expect(ioRes.consoleLogs).toEqual(['sum=60 created=true']);
    expect(ioRes.journal).toHaveLength(2);
    expect(JSON.parse(ioRes.finalOutput)).toEqual({ sum: 60, lineEnding: 'LF', hasHash: true });

    // Levenshtein Proxy typo hint inside WASM
    const typoRes = await executeQuickJsWasiCodemode(
      "return await tools.workspaceReadFile({ path: 'metrics/calc.json' });",
      { workspace: ws, timeoutMs: 1_500 },
    );
    expect(typoRes.ok).toBe(false);
    expect(typoRes.errorHint).toContain('Did you mean tools.workspace_read_file?');

    // 2a) Synchronous infinite loop interrupted cleanly
    const cpuLoopRes = await executeQuickJsWasiCodemode('while (true) {}', { timeoutMs: 120 });
    expect(cpuLoopRes.ok).toBe(false);
    expect(cpuLoopRes.engine).toBe('quickjs-wasi');
    expect(cpuLoopRes.interrupted).toBe(true);

    // 2b) Microtask infinite loop interrupted via JOBS_PER_POLL = 50 drain check
    const microtaskLoopRes = await executeQuickJsWasiCodemode(
      'while (true) { await Promise.resolve(); }',
      { timeoutMs: 120 },
    );
    expect(microtaskLoopRes.ok).toBe(false);
    expect(microtaskLoopRes.engine).toBe('quickjs-wasi');
    expect(microtaskLoopRes.interrupted).toBe(true);

    // 3) 64 MiB WASM memory cap catches massive allocation without crashing Node
    const oomRes = await executeQuickJsWasiCodemode(
      'const chunks = []; for (let i = 0; i < 128; i++) { chunks.push(new Uint8Array(1024 * 1024)); } return chunks.length;',
      { timeoutMs: 3_000 },
    );
    expect(oomRes.ok).toBe(false);
    expect(oomRes.engine).toBe('quickjs-wasi');
    expect(oomRes.errorHint).toMatch(/out of memory|RangeError|InternalError/i);

    // 4) Hard cap at 64 tool calls even when caller passes higher maxToolCalls
    const qjsCap = await executeQuickJsWasiCodemode(
      'for (let i = 0; i < 100; i++) { await tools.read_file({ path: "a.ts" }); } return "unreachable";',
      { maxToolCalls: 500, timeoutMs: 5_000 },
    );
    expect(qjsCap.ok).toBe(false);
    expect(qjsCap.journal).toHaveLength(64);
    expect(qjsCap.errorHint).toContain('max 64');

    // 5) Snapshot-restored VMs isolate globals cleanly across runs
    const leakSet = await executeQuickJsWasiCodemode('globalThis.__osmatLeakProbe = 999; return globalThis.__osmatLeakProbe;');
    expect(leakSet.ok).toBe(true);
    expect(leakSet.finalOutput).toBe('999');
    const leakCheck = await executeQuickJsWasiCodemode('return typeof globalThis.__osmatLeakProbe;');
    expect(leakCheck.ok).toBe(true);
    expect(leakCheck.finalOutput).toBe('undefined');
  }, 20_000);

  it('completes full HTTP POST /v1/runs/live + /v1/workspace/* multi-turn roundtrip against local mock SSE server', async () => {
    const wsDir = await makeTempDir('osmat-m1-http-');
    const observedBodies: Array<Record<string, unknown>> = [];
    let turnCounter = 0;

    const mockUpstream = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && req.url === '/v1/messages') {
        observedBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
        turnCounter += 1;

        if (turnCounter === 1) {
          const call1Json = JSON.stringify({
            path: 'notes/plan.md',
            content: '# M1 Plan\nLine two verified\n',
          });
          writeAnthropicSse(res, [
            { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-opus-4-6-202605', usage: { input_tokens: 180, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 } } } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Creating plan.md first.' } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_01', name: 'write_file', input: {} } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: call1Json } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 55 } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ]);
          return;
        }

        if (turnCounter === 2) {
          const call2Json = JSON.stringify({
            code: [
              "const files = await tools.workspace_list_files({});",
              "const plan = await tools.workspace_read_file({ path: 'notes/plan.md' });",
              "await tools.workspace_write_file({ path: 'notes/summary.json', content: JSON.stringify({ fileCount: files.length, lines: plan.totalLines }) });",
              'return { fileCount: files.length, lines: plan.totalLines };',
            ].join('\n'),
          });
          writeAnthropicSse(res, [
            { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-opus-4-6-202605', usage: { input_tokens: 240, cache_read_input_tokens: 180, cache_creation_input_tokens: 0 } } } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_02', name: 'codemode', input: {} } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: call2Json } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 68 } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ]);
          return;
        }

        writeAnthropicSse(res, [
          { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-opus-4-6-202605', usage: { input_tokens: 310, cache_read_input_tokens: 220, cache_creation_input_tokens: 0 } } } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Plan and WASM summary persisted cleanly.' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 24 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    await new Promise<void>((resolveListen) => mockUpstream.listen(0, '127.0.0.1', resolveListen));
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          if (!mockUpstream.listening) return resolveClose();
          mockUpstream.closeAllConnections?.();
          mockUpstream.close(() => resolveClose());
        }),
    );
    const mockPort = (mockUpstream.address() as AddressInfo).port;
    const mockUrl = `http://127.0.0.1:${mockPort}`;

    const hub: OsmatServerHandle = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      magpieUrl: mockUrl,
      skipAdbProbe: true,
    });
    hub.magpieLifecycle.install({ enabled: true });
    cleanups.push(() => hub.shutdown());
    const started = await hub.start(0, '127.0.0.1');

    const observedEvents: string[] = [];
    const unsub = hub.store.subscribe((ev) => observedEvents.push(ev.type));
    cleanups.push(async () => unsub());

    const liveRes = await fetch(`${started.url}/v1/runs/live`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'osmat_sess_m1_live',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
        prompt: '创建 notes/plan.md 并通过 QuickJS Codemode 统计写入 notes/summary.json',
      }),
    });
    expect(liveRes.status).toBe(200);
    const liveBody = (await liveRes.json()) as {
      ok: boolean;
      usedLiveApi: boolean;
      runId: string;
      loop: {
        turnsExecuted: number;
        protocolUsed: string;
        resolvedModel: string;
        resolvedProvider: string;
        workspaceFilesModified: string[];
      };
      workspaceFiles: Array<{ path: string; lineCount?: number }>;
    };

    expect(liveBody.ok).toBe(true);
    expect(liveBody.usedLiveApi).toBe(true);
    expect(liveBody.loop.turnsExecuted).toBe(3);
    expect(liveBody.loop.protocolUsed).toBe('anthropic-messages');
    expect(liveBody.loop.resolvedModel).toBe('claude-opus-4-6-202605');
    expect(liveBody.loop.resolvedProvider).toBe('anthropic');
    expect(liveBody.loop.workspaceFilesModified).toContain('notes/plan.md');
    expect(observedBodies).toHaveLength(3);
    expect(observedEvents).toContain('run.delta');
    expect(observedEvents).toContain('run.entry');
    expect(observedEvents).toContain('run.completed');

    const filesRes = await fetch(`${started.url}/v1/workspace/files`);
    expect(filesRes.status).toBe(200);
    const filesBody = (await filesRes.json()) as {
      ok: boolean;
      rootDir: string;
      files: Array<{ path: string }>;
    };
    expect(filesBody.ok).toBe(true);
    expect(filesBody.files.map((f) => f.path)).toEqual(['notes/plan.md', 'notes/summary.json']);

    const readSummaryRes = await fetch(`${started.url}/v1/workspace/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'notes/summary.json', withHashlines: true }),
    });
    expect(readSummaryRes.status).toBe(200);
    const readSummary = (await readSummaryRes.json()) as {
      ok: boolean;
      content: string;
      hashlineFormatted?: string;
    };
    expect(readSummary.ok).toBe(true);
    expect(JSON.parse(readSummary.content)).toEqual({ fileCount: 1, lines: 3 });
    expect(readSummary.hashlineFormatted).toMatch(/^1#[A-Z]{2}\|/);

    // Boundary block over HTTP POST /v1/workspace/write -> 403
    const escapeHttp = await fetch(`${started.url}/v1/workspace/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '../outside.txt', content: 'nope' }),
    });
    expect(escapeHttp.status).toBe(403);
  }, 20_000);

  it('cancels active live loop on client disconnect without orphaned writes, Magpie probe, or completed run record', async () => {
    const wsDir = await makeTempDir('osmat-m1-abort-');
    let upstreamTurns = 0;
    let magpieProbeCalls = 0;
    let signalTurn1Started!: () => void;
    const turn1Started = new Promise<void>((resolve) => {
      signalTurn1Started = resolve;
    });
    let signalUpstreamClosed!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      signalUpstreamClosed = resolve;
    });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });

    const mockUpstream = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      for await (const _chunk of req) { /* drain */ }
      if (req.method === 'POST' && req.url === '/v1/messages') {
        upstreamTurns += 1;
        if (upstreamTurns === 1) {
          res.once('close', () => signalUpstreamClosed());
          signalTurn1Started();
          await turn1Gate;
          if (res.destroyed || res.writableEnded) return;
          const callJson = JSON.stringify({
            path: 'orphaned-after-disconnect.txt',
            content: 'must not be written after client disconnect\n',
          });
          writeAnthropicSse(res, [
            { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-opus-4-6-202605', usage: { input_tokens: 120 } } } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_abort_1', name: 'write_file', input: {} } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: callJson } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 24 } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ]);
          return;
        }
        writeAnthropicSse(res, [
          { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-opus-4-6-202605', usage: { input_tokens: 140 } } } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'unexpected turn 2' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }
      if (req.url?.includes('/route') || req.url?.includes('/sessions')) {
        magpieProbeCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ provider: 'anthropic-direct', model: 'claude-opus-4-6-202605' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    await new Promise<void>((resolveListen) => mockUpstream.listen(0, '127.0.0.1', resolveListen));
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          if (!mockUpstream.listening) return resolveClose();
          mockUpstream.closeAllConnections?.();
          mockUpstream.close(() => resolveClose());
        }),
    );
    const mockPort = (mockUpstream.address() as AddressInfo).port;
    const hub = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      magpieUrl: `http://127.0.0.1:${mockPort}`,
      skipAdbProbe: true,
    });
    hub.magpieLifecycle.install({ enabled: true });
    cleanups.push(() => hub.shutdown());
    const started = await hub.start(0, '127.0.0.1');

    const clientAbort = new AbortController();
    const requestPromise = fetch(`${started.url}/v1/runs/live`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: clientAbort.signal,
      body: JSON.stringify({
        sessionId: 'osmat_sess_m1_abort',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
        prompt: 'Write orphaned-after-disconnect.txt',
      }),
    }).catch(() => null);

    await turn1Started;
    clientAbort.abort();
    await upstreamClosed;
    releaseTurn1();
    await requestPromise;
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(upstreamTurns).toBe(1);
    expect(magpieProbeCalls).toBe(0);
    await expect(access(join(wsDir, 'orphaned-after-disconnect.txt'))).rejects.toThrow();
    expect(hub.store.listRuns()).toHaveLength(0);
  }, 20_000);

  it('forwards hostHandlers and productionOnly into run_codemode on POST /v1/runs/live', async () => {
    const wsDir = await makeTempDir('osmat-m1-codemode-host-');
    await mkdir(join(wsDir, 'src'), { recursive: true });
    await writeFile(join(wsDir, 'src', 'target.ts'), 'export const LIVE_TOKEN = "OSMAT_CODEMODE_HOST_OK";\n', 'utf8');
    await writeFile(join(wsDir, 'README.md'), '# Unrelated readme\n', 'utf8');

    let turnCounter = 0;
    const mockUpstream = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      for await (const _chunk of req) { /* drain */ }
      if (req.method === 'POST' && req.url === '/v1/messages') {
        turnCounter += 1;
        if (turnCounter === 1) {
          const callJson = JSON.stringify({
            code: [
              'const grepRes = await tools.grep_search({ query: "OSMAT_CODEMODE_HOST_OK" });',
              'const globRes = await tools.glob_files({ pattern: "src/**/*.ts" });',
              'let staticMockBlocked = false;',
              'try { await tools.commerce_fetch_sku({ platform: "taobao" }); } catch { staticMockBlocked = true; }',
              'return { grepRes, globRes, staticMockBlocked };',
            ].join('\n'),
          });
          writeAnthropicSse(res, [
            { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-opus-4-6-202605', usage: { input_tokens: 150 } } } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_cm_host', name: 'codemode', input: {} } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: callJson } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 45 } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ]);
          return;
        }
        writeAnthropicSse(res, [
          { event: 'message_start', data: { type: 'message_start', message: { model: 'claude-opus-4-6-202605', usage: { input_tokens: 210 } } } },
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Codemode host tools verified.' } } },
          { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ]);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    await new Promise<void>((resolveListen) => mockUpstream.listen(0, '127.0.0.1', resolveListen));
    cleanups.push(
      () =>
        new Promise<void>((resolveClose) => {
          if (!mockUpstream.listening) return resolveClose();
          mockUpstream.closeAllConnections?.();
          mockUpstream.close(() => resolveClose());
        }),
    );
    const mockPort = (mockUpstream.address() as AddressInfo).port;
    const hub = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      magpieUrl: `http://127.0.0.1:${mockPort}`,
      skipAdbProbe: true,
    });
    hub.magpieLifecycle.install({ enabled: true });
    cleanups.push(() => hub.shutdown());
    const started = await hub.start(0, '127.0.0.1');

    const liveRes = await fetch(`${started.url}/v1/runs/live`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'osmat_sess_m1_codemode_host',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'pi-sovereign',
        prompt: 'Use codemode grep_search and glob_files on src/**/*.ts',
      }),
    });
    expect(liveRes.status).toBe(200);
    const liveBody = (await liveRes.json()) as {
      ok: boolean;
      loop: { entries: Array<{ kind: string; toolName?: string; content?: string }> };
    };
    expect(liveBody.ok).toBe(true);

    const toolResult = liveBody.loop.entries.find(
      (entry) => entry.kind === 'tool_result' && entry.toolName === 'codemode' && typeof entry.content === 'string',
    );
    expect(toolResult?.content).toBeDefined();
    const summary = JSON.parse(toolResult!.content!) as { ok: boolean; finalOutput: string };
    expect(summary.ok).toBe(true);
    const payload = JSON.parse(summary.finalOutput) as {
      grepRes: { matches?: Array<{ path: string; line?: number; text?: string }> } | Array<{ path: string }>;
      globRes: { files?: string[] } | string[];
      staticMockBlocked: boolean;
    };

    const grepMatches = Array.isArray(payload.grepRes) ? payload.grepRes : (payload.grepRes.matches ?? []);
    expect(grepMatches).toHaveLength(1);
    expect(grepMatches[0]!.path).toBe('src/target.ts');

    const globFiles = Array.isArray(payload.globRes) ? payload.globRes : (payload.globRes.files ?? []);
    expect(globFiles).toEqual(['src/target.ts']);
    expect(payload.staticMockBlocked).toBe(true);
  }, 20_000);
});
