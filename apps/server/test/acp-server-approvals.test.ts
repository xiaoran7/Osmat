import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireStreamFn, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { OsmatAcpServer } from '../src/index.js';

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
    ttftMs: 2,
    usage: { inputTokens: 40, outputTokens: 16, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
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

describe('OsmatAcpServer fail-closed tool approval policy', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('blocks delete_file and high-risk rm -rf shell commands under default auto mode while leaving workspace targets intact', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-fc-data-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-fc-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    const victimFile = join(wsDir, 'victim.txt');
    const victimDir = join(wsDir, 'victim_dir');
    const victimNested = join(victimDir, 'keep.txt');
    await writeFile(victimFile, 'must survive\n', 'utf8');
    await mkdir(victimDir, { recursive: true });
    await writeFile(victimNested, 'dir must survive\n', 'utf8');

    const streamTurn: WireStreamFn = async (req) => {
      const serialized = JSON.stringify(req.messages);
      if (serialized.includes('TEST_HIGH_RISK_RM')) {
        if (!serialized.includes('HIGH_RISK_SHELL_APPROVAL')) {
          return makeTurnResult(req, {
            stopReason: 'tool_use',
            toolCalls: [{ id: 'tc_rm_1', name: 'exec_shell', input: { command: 'rm -rf victim_dir' } }],
          });
        }
        return makeTurnResult(req, { stopReason: 'end_turn', text: 'rm -rf was denied.' });
      }
      if (serialized.includes('TEST_DELETE_FILE')) {
        if (!serialized.includes('DELETE_FILE_APPROVAL')) {
          return makeTurnResult(req, {
            stopReason: 'tool_use',
            toolCalls: [{ id: 'tc_del_1', name: 'delete_file', input: { path: 'victim.txt' } }],
          });
        }
        return makeTurnResult(req, { stopReason: 'end_turn', text: 'delete_file was denied.' });
      }
      return makeTurnResult(req, { stopReason: 'end_turn', text: 'unexpected' });
    };

    const acp = new OsmatAcpServer(undefined, {
      apiBaseUrl: 'http://127.0.0.1:3425',
      dataDir,
      streamTurn,
    });
    cleanups.push(() => acp.dispose());

    const [newRes] = await sendRpc(acp, 1, 'session/new', { cwd: wsDir, model: 'anthropic/claude-opus-4-6' });
    const sessionId = (newRes?.result as { sessionId: string }).sessionId;

    const delFrames = await sendRpc(acp, 2, 'session/prompt', { sessionId, prompt: 'TEST_DELETE_FILE' });
    expect(delFrames.at(-1)?.result).toMatchObject({ stopReason: 'end_turn', sessionId });
    const delSerialized = JSON.stringify(delFrames);
    expect(delSerialized).toContain('USER_DENIED_APPROVAL');
    expect(delSerialized).toContain('DELETE_FILE_APPROVAL');
    expect(existsSync(victimFile)).toBe(true);
    expect(await readFile(victimFile, 'utf8')).toBe('must survive\n');

    const rmFrames = await sendRpc(acp, 3, 'session/prompt', { sessionId, prompt: 'TEST_HIGH_RISK_RM' });
    expect(rmFrames.at(-1)).toMatchObject({ result: { stopReason: 'end_turn', sessionId } });
    const rmSerialized = JSON.stringify(rmFrames);
    expect(rmSerialized).toContain('USER_DENIED_APPROVAL');
    expect(rmSerialized).toContain('HIGH_RISK_SHELL_APPROVAL');
    expect(existsSync(victimDir)).toBe(true);
    expect(existsSync(victimNested)).toBe(true);
  });

  it('blocks both STRICT_MODE_APPROVAL and pre-strict high-risk gates like delegate_subagent under omo-guarded mode', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-guarded-data-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-guarded-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    let turnCount = 0;
    const streamTurn: WireStreamFn = async (req) => {
      turnCount += 1;
      const serialized = JSON.stringify(req.messages);
      if (serialized.includes('TEST_DELEGATE_WRITE')) {
        if (!serialized.includes('DELEGATE_WRITE_SUBAGENT_APPROVAL')) {
          return makeTurnResult(req, {
            stopReason: 'tool_use',
            toolCalls: [{
              id: 'tc_delegate_wr',
              name: 'delegate_subagent',
              input: { role: 'Coder', task: 'Modify workspace files', readonly: false },
            }],
          });
        }
        return makeTurnResult(req, { stopReason: 'end_turn', text: 'delegate_subagent denied in omo-guarded.' });
      }
      if (serialized.includes('TEST_STRICT_WRITE')) {
        if (!serialized.includes('STRICT_MODE_APPROVAL')) {
          return makeTurnResult(req, {
            stopReason: 'tool_use',
            toolCalls: [{ id: 'tc_strict_wr', name: 'write_file', input: { path: 'blocked.txt', content: 'nope' } }],
          });
        }
        return makeTurnResult(req, { stopReason: 'end_turn', text: 'write_file denied in omo-guarded.' });
      }
      return makeTurnResult(req, { stopReason: 'end_turn', text: 'unexpected' });
    };

    const acp = new OsmatAcpServer(undefined, {
      apiBaseUrl: 'http://127.0.0.1:3425',
      dataDir,
      streamTurn,
    });
    cleanups.push(() => acp.dispose());

    const [newRes] = await sendRpc(acp, 1, 'session/new', {
      cwd: wsDir,
      model: 'anthropic/claude-opus-4-6',
      harnessMode: 'omo-guarded',
    });
    const sessionId = (newRes?.result as { sessionId: string }).sessionId;

    const writeFrames = await sendRpc(acp, 2, 'session/prompt', { sessionId, prompt: 'TEST_STRICT_WRITE' });
    expect(writeFrames.at(-1)?.result).toMatchObject({ stopReason: 'end_turn', sessionId });
    const writeSerialized = JSON.stringify(writeFrames);
    expect(writeSerialized).toContain('USER_DENIED_APPROVAL');
    expect(writeSerialized).toContain('STRICT_MODE_APPROVAL');
    expect(existsSync(join(wsDir, 'blocked.txt'))).toBe(false);

    const turnsBeforeDelegate = turnCount;
    const delegateFrames = await sendRpc(acp, 3, 'session/prompt', { sessionId, prompt: 'TEST_DELEGATE_WRITE' });
    expect(delegateFrames.at(-1)?.result).toMatchObject({ stopReason: 'end_turn', sessionId });
    const delegateSerialized = JSON.stringify(delegateFrames);
    expect(delegateSerialized).toContain('USER_DENIED_APPROVAL');
    expect(delegateSerialized).toContain('DELEGATE_WRITE_SUBAGENT_APPROVAL');
    // Only the parent tool_use turn + post-denial final turn should run (no child subagent turn).
    expect(turnCount - turnsBeforeDelegate).toBe(2);
  });

  it('continues to execute routine low-risk tools under default auto mode without triggering approval denials', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-acp-routine-data-'));
    const wsDir = await mkdtemp(join(tmpdir(), 'osmat-acp-routine-ws-'));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    cleanups.push(() => rm(wsDir, { recursive: true, force: true }));

    await writeFile(join(wsDir, 'hello.txt'), 'hello osmat\n', 'utf8');

    let step = 0;
    const streamTurn: WireStreamFn = async (req) => {
      step += 1;
      if (step === 1) {
        return makeTurnResult(req, {
          stopReason: 'tool_use',
          toolCalls: [
            { id: 'tc_read', name: 'read_file', input: { path: 'hello.txt' } },
            { id: 'tc_write', name: 'write_file', input: { path: 'created.txt', content: 'routine write\n' } },
          ],
        });
      }
      return makeTurnResult(req, { stopReason: 'end_turn', text: 'Routine tools completed.' });
    };

    const acp = new OsmatAcpServer(undefined, {
      apiBaseUrl: 'http://127.0.0.1:3425',
      dataDir,
      streamTurn,
    });
    cleanups.push(() => acp.dispose());

    const [newRes] = await sendRpc(acp, 1, 'session/new', { cwd: wsDir, model: 'anthropic/claude-opus-4-6' });
    const sessionId = (newRes?.result as { sessionId: string }).sessionId;

    const frames = await sendRpc(acp, 2, 'session/prompt', { sessionId, prompt: 'Run routine tools' });
    expect(frames.at(-1)?.result).toMatchObject({ stopReason: 'end_turn', sessionId });
    const serialized = JSON.stringify(frames);
    expect(serialized).not.toContain('USER_DENIED_APPROVAL');
    expect(serialized).toContain('hello osmat');
    expect(await readFile(join(wsDir, 'created.txt'), 'utf8')).toBe('routine write\n');
  });
});
