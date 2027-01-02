import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn, WireToolCall } from '@osmat/protocol';
import { OsmatAcpServer, createOsmatServer, type OsmatServerHandle } from '../src/index.js';

/**
 * End-to-end server regression tests verifying that read-only extra tools
 * (`bg_process(list/logs)`) preserve read tokens across HTTP `/v1/runs/stream`
 * and ACP `OsmatAcpServer` `session/prompt` in `omo-guarded` mode, while
 * mutating `bg_process(start)` continues to invalidate read tokens fail-closed.
 * Author: Tanner
 */

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

describe('@osmat/server read-only extra tool read-token preservation', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeTmp(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-readonly-extra-'));
    tempDirs.push(dir);
    return dir;
  }

  it('allows read_file -> bg_process(list) -> edit_file over HTTP /v1/runs/stream and ACP session/prompt under omo-guarded', async () => {
    const dir = await makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'math.js'), 'export function add(a, b) {\n  return a - b;\n}\n', 'utf8');

    let httpTurn = 0;
    const httpStreamTurn: WireStreamFn = async (req) => {
      httpTurn += 1;
      const calls: WireToolCall[] =
        httpTurn === 1
          ? [makeCall('h1', 'read_file', { path: 'math.js' })]
          : httpTurn === 2
            ? [makeCall('h2', 'bg_process', { action: 'list' })]
            : httpTurn === 3
              ? [makeCall('h3', 'edit_file', { path: 'math.js', oldText: 'return a - b;', newText: 'return a + b;' })]
              : [];
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: calls.length > 0 ? 'tool_use' : 'end_turn',
        thinking: '',
        text: calls.length > 0 ? '' : 'Fixed math.js.',
        toolCalls: calls,
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 1,
        usage: { inputTokens: 40, outputTokens: 16, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride: httpStreamTurn,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const httpRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'http-readonly-bg-list',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'omo-guarded',
        permissionPolicy: 'auto',
        prompt: 'Inspect bg_process list and fix math.js',
      }),
    });
    expect(httpRes.ok).toBe(true);
    const sseText = await httpRes.text();
    expect(sseText).toContain('event: run_done');
    expect(sseText).not.toContain('[GUARD:read-before-write-lock]');
    expect(readFileSync(join(wsDir, 'math.js'), 'utf8')).toContain('return a + b;');

    // Now verify ACP session/prompt under omo-guarded
    const acpWsDir = join(dir, 'acp-ws');
    mkdirSync(acpWsDir, { recursive: true });
    writeFileSync(join(acpWsDir, 'math.js'), 'export function sub(a, b) {\n  return a + b;\n}\n', 'utf8');

    let acpTurn = 0;
    const acp = new OsmatAcpServer(undefined, {
      dataDir: join(dir, 'acp-data'),
      streamTurn: async (req) => {
        acpTurn += 1;
        const calls: WireToolCall[] =
          acpTurn === 1
            ? [makeCall('a1', 'read_file', { path: 'math.js' })]
            : acpTurn === 2
              ? [makeCall('a2', 'bg_process', { action: 'list' })]
              : acpTurn === 3
                ? [makeCall('a3', 'edit_file', { path: 'math.js', oldText: 'return a + b;', newText: 'return a - b;' })]
                : [];
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: calls.length > 0 ? 'tool_use' : 'end_turn',
          thinking: '',
          text: calls.length > 0 ? '' : 'Fixed ACP math.js.',
          toolCalls: calls,
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          usage: { inputTokens: 32, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    try {
      await acp.handleRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
      const newLines = await acp.handleRpcLine(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { cwd: acpWsDir, harnessMode: 'omo-guarded' },
      }));
      const sessionId = (JSON.parse(newLines.at(-1)!) as { result: { sessionId: string } }).result.sessionId;
      const promptLines = await acp.handleRpcLine(JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: {
          sessionId,
          harnessMode: 'omo-guarded',
          permissionPolicy: 'auto',
          prompt: [{ type: 'text', text: 'Check background processes then fix math.js' }],
        },
      }));
      const joined = promptLines.join('\n');
      expect((JSON.parse(promptLines.at(-1)!) as { result?: { stopReason?: string } }).result?.stopReason).toBe('end_turn');
      expect(joined).not.toContain('[GUARD:read-before-write-lock]');
      expect(readFileSync(join(acpWsDir, 'math.js'), 'utf8')).toContain('return a - b;');
    } finally {
      await acp.dispose();
    }
  });

  it('still blocks edit_file with read-before-write-lock after mutating bg_process(start) over HTTP /v1/runs/stream', async () => {
    const dir = await makeTmp();
    const wsDir = join(dir, 'ws');
    const dataDir = join(dir, 'data');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'note.txt'), 'before\n', 'utf8');

    let turn = 0;
    const streamTurnOverride: WireStreamFn = async (req) => {
      turn += 1;
      const calls: WireToolCall[] =
        turn === 1
          ? [makeCall('m1', 'read_file', { path: 'note.txt' })]
          : turn === 2
            ? [makeCall('m2', 'bg_process', { action: 'start', command: 'node -e "console.log(1)"' })]
            : turn === 3
              ? [makeCall('m3', 'edit_file', { path: 'note.txt', oldText: 'before', newText: 'after' })]
              : [];
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: calls.length > 0 ? 'tool_use' : 'end_turn',
        thinking: '',
        text: calls.length > 0 ? '' : 'Done.',
        toolCalls: calls,
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 1,
        usage: { inputTokens: 40, outputTokens: 16, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: wsDir,
      dataDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'http-mutating-bg-start',
        modelId: 'anthropic/claude-opus-4-6',
        harnessMode: 'omo-guarded',
        permissionPolicy: 'auto',
        prompt: 'Start bg task then edit note.txt',
      }),
    });
    expect(res.ok).toBe(true);
    const sseText = await res.text();
    expect(sseText).toContain('event: run_done');
    expect(sseText).toContain('[GUARD:read-before-write-lock]');
    expect(readFileSync(join(wsDir, 'note.txt'), 'utf8')).toBe('before\n');
  });
});
