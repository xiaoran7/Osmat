import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configureLocalMcpPool,
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  invokeLocalMcpServer,
  type LocalMcpServerConfig,
} from '../src/mcp-client.js';
import {
  attachStdioJsonRpcReader,
  isMcpJsonRpcResponse,
  normalizeMcpCallResponse,
} from '../src/mcp-pool.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeStdioScript(dir: string, filename: string, lines: string[]): string {
  const scriptPath = join(dir, filename);
  writeFileSync(scriptPath, lines.join('\n'), 'utf8');
  return scriptPath;
}

afterEach(async () => {
  await disposeLocalMcpPool();
  configureLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('MCP JSON-RPC response framing and stdio UTF-8 decoding', () => {
  it('validates response frames strictly and rejects missing own result while accepting result: null', () => {
    expect(isMcpJsonRpcResponse({ jsonrpc: '2.0', id: 2, result: {} }, 2)).toBe(true);
    expect(isMcpJsonRpcResponse({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, 2)).toBe(false);
    expect(isMcpJsonRpcResponse({ jsonrpc: '2.0', id: 3, result: {} }, 2)).toBe(false);
    expect(isMcpJsonRpcResponse({ jsonrpc: '2.0', id: '2', result: {} })).toBe(false);
    expect(isMcpJsonRpcResponse(null)).toBe(false);

    const missing = normalizeMcpCallResponse({ jsonrpc: '2.0', id: 2 });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('missing result');

    const inherited = Object.create({ result: { content: [{ type: 'text', text: 'proto' }] } }) as Record<string, unknown>;
    inherited.jsonrpc = '2.0';
    inherited.id = 2;
    const inheritedRes = normalizeMcpCallResponse(inherited);
    expect(inheritedRes.ok).toBe(false);
    expect(inheritedRes.error).toContain('missing result');

    const nullResult = normalizeMcpCallResponse({ jsonrpc: '2.0', id: 2, result: null });
    expect(nullResult).toEqual({ ok: true, result: null });
  });

  it('ignores server-to-client requests sharing the in-flight numeric ID on pooled and one-shot stdio', async () => {
    const dir = makeTempDir('osmat-mcp-id-collision-');
    const script = writeStdioScript(dir, 'collision-mcp.mjs', [
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'ping', params: {} }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (msg.method === 'tools/list') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'roots/list', params: {} }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echo input' }] } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'ping', params: {} }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'real-tool-output' }] } }) + '\\n');",
      '  }',
      '});',
    ]);
    const cfg: LocalMcpServerConfig = {
      name: 'collision-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
    };

    const pooledCall = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'echo', arguments: {} }, { pooled: true });
    expect(pooledCall.ok).toBe(true);
    expect(pooledCall.result).toEqual({ content: [{ type: 'text', text: 'real-tool-output' }] });

    const oneShotList = await invokeLocalMcpServer(cfg, 'tools/list', {}, { pooled: false });
    expect(oneShotList.ok).toBe(true);
    expect(oneShotList.result).toEqual({ tools: [{ name: 'echo', description: 'Echo input' }] });

    const oneShotCall = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'echo', arguments: {} }, { pooled: false });
    expect(oneShotCall.ok).toBe(true);
    expect(oneShotCall.result).toEqual({ content: [{ type: 'text', text: 'real-tool-output' }] });
  });

  it('fails fast on malformed initialize and tool frames missing result across stdio and HTTP without caching broken sessions', async () => {
    const dir = makeTempDir('osmat-mcp-malformed-');
    const badInitScript = writeStdioScript(dir, 'bad-init-mcp.mjs', [
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id }) + '\\n');",
      '  }',
      '});',
    ]);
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

    const badCallScript = writeStdioScript(dir, 'bad-call-mcp.mjs', [
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin });',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26' } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id }) + '\\n');",
      '  }',
      '});',
    ]);
    const badCallCfg: LocalMcpServerConfig = {
      name: 'bad-call-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [badCallScript],
    };
    const badCallRes = await invokeLocalMcpServer(badCallCfg, 'tools/call', { name: 'noop', arguments: {} });
    expect(badCallRes.ok).toBe(false);
    expect(badCallRes.error).toContain('missing result');

    const deletedSessions: string[] = [];
    const badInitFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') {
        deletedSessions.push(new Headers(init.headers).get('mcp-session-id') ?? '');
        return new Response(null, { status: 204 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'bad-init-sid' },
      });
    };
    const httpCfg: LocalMcpServerConfig = { name: 'bad-init-http', transport: 'http', url: 'https://mcp.bad-init.test/rpc' };
    const pooledHttpBadInit = await invokeLocalMcpServer(httpCfg, 'tools/list', {}, { fetchImpl: badInitFetch, pooled: true });
    expect(pooledHttpBadInit.ok).toBe(false);
    expect(pooledHttpBadInit.error).toContain('missing result');
    expect(getLocalMcpPoolStats(badInitFetch).httpCount).toBe(0);
    await expect.poll(() => deletedSessions, { timeout: 1000 }).toEqual(['bad-init-sid']);

    const oneShotHttpBadInit = await invokeLocalMcpServer(httpCfg, 'tools/list', {}, { fetchImpl: badInitFetch, pooled: false });
    expect(oneShotHttpBadInit.ok).toBe(false);
    expect(oneShotHttpBadInit.error).toContain('missing result');
    await expect.poll(() => deletedSessions, { timeout: 1000 }).toEqual(['bad-init-sid', 'bad-init-sid']);
  });

  it('ignores HTTP SSE server-to-client requests sharing payload.id and fails fast when no response frame follows', async () => {
    let mode: 'with-response' | 'request-only' = 'with-response';
    let toolCalls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sse-collision-sess' },
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/call') toolCalls += 1;
      const frames = [
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, method: 'roots/list', params: {} })}`,
        '',
      ];
      if (mode === 'with-response') {
        frames.push(
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'sse-real-result' }] } })}`,
          '',
        );
      }
      return new Response(frames.join('\n'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const cfg: LocalMcpServerConfig = { name: 'sse-collision', transport: 'http', url: 'https://mcp.sse-collision.test/rpc' };
    const okRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'echo', arguments: {} }, { fetchImpl: mockFetch });
    expect(okRes.ok).toBe(true);
    expect(okRes.result).toEqual({ content: [{ type: 'text', text: 'sse-real-result' }] });
    expect(toolCalls).toBe(1);

    mode = 'request-only';
    const failRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'echo', arguments: {} }, { fetchImpl: mockFetch });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('Missing matching JSON-RPC response ID');
    expect(toolCalls).toBe(2);
  });

  it('decodes split multi-byte UTF-8 sequences cleanly across chunk boundaries on pooled and one-shot stdio and flushes trailing bytes on EOF', async () => {
    const expectedText = '中文测试：多字节分片解码校验🚀✨';
    const dir = makeTempDir('osmat-mcp-utf8-');
    const script = writeStdioScript(dir, 'split-utf8-mcp.mjs', [
      "import { createInterface } from 'node:readline';",
      'const rl = createInterface({ input: process.stdin });',
      `const expectedText = ${JSON.stringify(expectedText)};`,
      'function writeSplitUtf8(obj) {',
      "  const bytes = Buffer.from(JSON.stringify(obj) + '\\n', 'utf8');",
      "  const marker = Buffer.from('中', 'utf8');",
      '  const pos = bytes.indexOf(marker);',
      '  const split1 = pos + 1;',
      '  const split2 = pos + 5;',
      '  process.stdout.write(bytes.subarray(0, split1));',
      '  setTimeout(() => {',
      '    process.stdout.write(bytes.subarray(split1, split2));',
      '    setTimeout(() => {',
      '      process.stdout.write(bytes.subarray(split2));',
      '    }, 10);',
      '  }, 10);',
      '}',
      "rl.on('line', (line) => {",
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (msg.method === 'tools/call') {",
      "    writeSplitUtf8({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: expectedText }] } });",
      '  }',
      '});',
    ]);
    const cfg: LocalMcpServerConfig = {
      name: 'split-utf8-stdio',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
    };

    const pooledRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'utf8', arguments: {} }, { pooled: true });
    expect(pooledRes.ok).toBe(true);
    const pooledText = (pooledRes.result as { content: { text: string }[] }).content[0].text;
    expect(pooledText).toBe(expectedText);
    expect(pooledText).not.toContain('\uFFFD');

    const oneShotRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'utf8', arguments: {} }, { pooled: false });
    expect(oneShotRes.ok).toBe(true);
    const oneShotText = (oneShotRes.result as { content: { text: string }[] }).content[0].text;
    expect(oneShotText).toBe(expectedText);
    expect(oneShotText).not.toContain('\uFFFD');

    // Verify StringDecoder flush on EOF without trailing newline
    const stream = new PassThrough();
    const received: Array<Record<string, unknown> & { id: number }> = [];
    attachStdioJsonRpcReader(stream, (msg) => received.push(msg));
    const eofPayload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { text: expectedText } }), 'utf8');
    const splitAt = eofPayload.indexOf(Buffer.from('中', 'utf8')) + 2;
    stream.write(eofPayload.subarray(0, splitAt));
    stream.end(eofPayload.subarray(splitAt));
    await new Promise<void>((resolve) => stream.once('end', resolve));
    expect(received).toEqual([{ jsonrpc: '2.0', id: 7, result: { text: expectedText } }]);
  });
});
