/**
 * Regression tests for stdio MCP UTF-8 multi-byte chunk decoding (`StringDecoder`)
 * and one-shot stdio pipe error guards (`EPIPE` / non-writable stdin).
 *
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  invokeLocalMcpServer,
  type LocalMcpServerConfig,
} from '../src/mcp-client.js';
import {
  attachStdioJsonRpcReader,
  extractMcpTextContent,
  isMcpJsonRpcResponse,
  normalizeMcpCallResponse,
  validateMcpInitializeResponse,
} from '../src/mcp-pool.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await disposeLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Stdio MCP UTF-8 chunk decoding and one-shot pipe error guards', () => {
  it('preserves split 3-byte CJK and 4-byte emoji UTF-8 frames across chunk boundaries in pooled and one-shot modes', async () => {
    const dir = makeTempDir('osmat-mcp-utf8-');
    const scriptPath = join(dir, 'split-utf8-mcp.mjs');
    const expectedText = '中文多字节分片校验：测试🚀🎉🧪完成';

    writeFileSync(
      scriptPath,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        `const payloadText = ${JSON.stringify(expectedText)};`,
        'function writeSplitUtf8(jsonLine) {',
        "  const buf = Buffer.from(jsonLine, 'utf8');",
        "  const cjkIdx = buf.indexOf(Buffer.from('中', 'utf8'));",
        "  const emojiIdx = buf.indexOf(Buffer.from('🚀', 'utf8'));",
        '  // Split inside the 3-byte CJK char (+1 byte) and inside the 4-byte emoji (+2 bytes).',
        '  const parts = [',
        '    buf.subarray(0, cjkIdx + 1),',
        '    buf.subarray(cjkIdx + 1, emojiIdx + 2),',
        '    buf.subarray(emojiIdx + 2),',
        '  ];',
        '  let i = 0;',
        '  const writeNext = () => {',
        '    if (i >= parts.length) return;',
        '    process.stdout.write(parts[i++]);',
        '    if (i < parts.length) setTimeout(writeNext, 15);',
        '  };',
        '  writeNext();',
        '}',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
        "  } else if (msg.method === 'tools/call') {",
        "    const frame = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: payloadText }] } }) + '\\n';",
        '    writeSplitUtf8(frame);',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const cfg: LocalMcpServerConfig = {
      name: 'utf8-split-server',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      timeoutMs: 10_000,
    };

    const pooledRes = await invokeLocalMcpServer(
      cfg,
      'tools/call',
      { name: 'echo_utf8', arguments: {} },
      { pooled: true },
    );
    expect(pooledRes.ok).toBe(true);
    const pooledText = extractMcpTextContent(pooledRes.result);
    expect(pooledText).not.toContain('\uFFFD');
    expect(pooledText).toBe(expectedText);

    const oneShotRes = await invokeLocalMcpServer(
      cfg,
      'tools/call',
      { name: 'echo_utf8', arguments: {} },
      { pooled: false },
    );
    expect(oneShotRes.ok).toBe(true);
    const oneShotText = extractMcpTextContent(oneShotRes.result);
    expect(oneShotText).not.toContain('\uFFFD');
    expect(oneShotText).toBe(expectedText);
  });

  it('flushes split UTF-8 stderr and trailing stdout JSON without newline on stream end', async () => {
    const dir = makeTempDir('osmat-mcp-end-flush-');
    const stderrScript = join(dir, 'split-stderr-exit.mjs');
    const stderrMsg = '启动失败：配置异常🔥';

    writeFileSync(
      stderrScript,
      [
        `const buf = Buffer.from(${JSON.stringify(stderrMsg)}, 'utf8');`,
        "const cjkIdx = buf.indexOf(Buffer.from('失', 'utf8'));",
        "const emojiIdx = buf.indexOf(Buffer.from('🔥', 'utf8'));",
        'process.stderr.write(buf.subarray(0, cjkIdx + 1));',
        'setTimeout(() => {',
        '  process.stderr.write(buf.subarray(cjkIdx + 1, emojiIdx + 2));',
        '  setTimeout(() => {',
        '    process.stderr.write(buf.subarray(emojiIdx + 2), () => process.exit(1));',
        '  }, 15);',
        '}, 15);',
      ].join('\n'),
      'utf8',
    );

    const stderrCfg: LocalMcpServerConfig = {
      name: 'stderr-utf8-server',
      transport: 'stdio',
      command: process.execPath,
      args: [stderrScript],
      timeoutMs: 10_000,
    };

    const oneShotErr = await invokeLocalMcpServer(stderrCfg, 'tools/list', {}, { pooled: false });
    expect(oneShotErr.ok).toBe(false);
    expect(oneShotErr.error).not.toContain('\uFFFD');
    expect(oneShotErr.error).toContain(stderrMsg);

    const pooledErr = await invokeLocalMcpServer(stderrCfg, 'tools/list', {}, { pooled: true });
    expect(pooledErr.ok).toBe(false);
    expect(pooledErr.error).not.toContain('\uFFFD');
    expect(pooledErr.error).toContain(stderrMsg);

    const noNewlineScript = join(dir, 'no-newline-response.mjs');
    writeFileSync(
      noNewlineScript,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
        "  } else if (msg.method === 'tools/list') {",
        '    rl.close();',
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: '尾行工具', description: '无换行结束' }] } }), () => process.exit(0));",
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const noNewlineRes = await invokeLocalMcpServer(
      {
        name: 'no-newline-server',
        transport: 'stdio',
        command: process.execPath,
        args: [noNewlineScript],
        timeoutMs: 10_000,
      },
      'tools/list',
      {},
      { pooled: false },
    );
    expect(noNewlineRes.ok).toBe(true);
    const tools = (noNewlineRes.result as { tools?: Array<{ name?: string }> } | undefined)?.tools;
    expect(tools?.[0]?.name).toBe('尾行工具');
  });

  it('settles cleanly with { ok: false, error } without unhandled stream error when an early-exiting server triggers EPIPE on one-shot probe', async () => {
    const dir = makeTempDir('osmat-mcp-epipe-');
    const exitAfterInitScript = join(dir, 'exit-after-init.mjs');

    // Close stdin read end before replying to initialize so the next stdin.write() deterministically hits EPIPE.
    writeFileSync(
      exitAfterInitScript,
      [
        "import { closeSync } from 'node:fs';",
        "process.stdin.once('data', () => {",
        '  try { closeSync(0); } catch { /* ignore */ }',
        "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: {} } }) + '\\n', () => {",
        '    setTimeout(() => process.exit(0), 20);',
        '  });',
        '});',
      ].join('\n'),
      'utf8',
    );

    const immediateExitScript = join(dir, 'exit-immediately.mjs');
    writeFileSync(immediateExitScript, 'process.exit(0);\n', 'utf8');

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      // Run multiple times to exercise EPIPE timing windows deterministically.
      for (let i = 0; i < 5; i += 1) {
        const resAfterInit = await invokeLocalMcpServer(
          {
            name: `epipe-after-init-${i}`,
            transport: 'stdio',
            command: process.execPath,
            args: [exitAfterInitScript],
            timeoutMs: 5_000,
          },
          'tools/list',
          {},
          { pooled: false },
        );
        expect(resAfterInit.ok).toBe(false);
        expect(typeof resAfterInit.error).toBe('string');
        expect((resAfterInit.error ?? '').length).toBeGreaterThan(0);

        const resImmediate = await invokeLocalMcpServer(
          {
            name: `epipe-immediate-${i}`,
            transport: 'stdio',
            command: process.execPath,
            args: [immediateExitScript],
            timeoutMs: 5_000,
          },
          'tools/list',
          {},
          { pooled: false },
        );
        expect(resImmediate.ok).toBe(false);
        expect(typeof resImmediate.error).toBe('string');
        expect((resImmediate.error ?? '').length).toBeGreaterThan(0);
      }

      // Allow any deferred stream error events to surface before asserting.
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('preserves strict JSON-RPC response validation via shared attachStdioJsonRpcReader, initialize/call validators, and SSE filtering', async () => {
    expect(isMcpJsonRpcResponse({ jsonrpc: '2.0', id: 2, result: {} }, 2)).toBe(true);
    expect(isMcpJsonRpcResponse({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, 2)).toBe(false);
    expect(isMcpJsonRpcResponse({ jsonrpc: '2.0', id: '2', result: {} })).toBe(false);

    expect(validateMcpInitializeResponse({ jsonrpc: '2.0', id: 1 })).toContain('missing result');
    expect(validateMcpInitializeResponse({ jsonrpc: '2.0', id: 1, result: null })).toBeNull();
    expect(normalizeMcpCallResponse({ jsonrpc: '2.0', id: 2 }).ok).toBe(false);
    expect(normalizeMcpCallResponse({ jsonrpc: '2.0', id: 2, result: null })).toEqual({ ok: true, result: null });

    const stream = new PassThrough();
    const received: Array<Record<string, unknown> & { id: number }> = [];
    attachStdioJsonRpcReader(stream, (msg) => received.push(msg));
    const reqFrame = `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} })}\n`;
    const resBytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { text: '校验🚀' } }), 'utf8');
    const splitAt = resBytes.indexOf(Buffer.from('校', 'utf8')) + 1;
    stream.write(reqFrame);
    stream.write(resBytes.subarray(0, splitAt));
    stream.end(resBytes.subarray(splitAt));
    await new Promise<void>((resolve) => stream.once('end', resolve));
    expect(received).toEqual([{ jsonrpc: '2.0', id: 2, result: { text: '校验🚀' } }]);

    const dir = makeTempDir('osmat-mcp-jsonrpc-');
    const badInitScript = join(dir, 'bad-init.mjs');
    writeFileSync(
      badInitScript,
      [
        "import { createInterface } from 'node:readline';",
        'const rl = createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id }) + '\\n');",
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );
    const badInitCfg: LocalMcpServerConfig = {
      name: 'bad-init-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [badInitScript],
    };
    const pooledBadInit = await invokeLocalMcpServer(badInitCfg, 'tools/list', {}, { pooled: true });
    expect(pooledBadInit.ok).toBe(false);
    expect(pooledBadInit.error).toContain('missing result');
    expect(getLocalMcpPoolStats().stdioCount).toBe(0);

    const oneShotBadInit = await invokeLocalMcpServer(badInitCfg, 'tools/list', {}, { pooled: false });
    expect(oneShotBadInit.ok).toBe(false);
    expect(oneShotBadInit.error).toContain('missing result');

    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sse-guard-sid' },
        });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const sse = [
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, method: 'roots/list', params: {} })}`,
        '',
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } })}`,
        '',
      ].join('\n');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const sseRes = await invokeLocalMcpServer(
      { name: 'sse-guard', transport: 'http', url: 'https://mcp.sse-guard.test/rpc' },
      'tools/call',
      { name: 'echo', arguments: {} },
      { fetchImpl: mockFetch },
    );
    expect(sseRes.ok).toBe(true);
    expect(extractMcpTextContent(sseRes.result)).toBe('ok');
  });
});
