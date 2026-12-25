/**
 * Regression tests for stdio MCP UTF-8 multi-byte chunk decoding (`StringDecoder`)
 * and one-shot stdio pipe error guards (`EPIPE` / non-writable stdin).
 *
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  disposeLocalMcpPool,
  invokeLocalMcpServer,
  type LocalMcpServerConfig,
} from '../src/mcp-client.js';
import { extractMcpTextContent } from '../src/mcp-pool.js';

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
        "    process.stdout.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: '尾行工具', description: '无换行结束' }] } }));",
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
});
