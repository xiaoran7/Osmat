import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireStreamFn } from '@osmat/protocol';
import { buildOsmatAcpBridgeScript } from '../src/osmat-acp-plugin-bridge.js';
import { SERVER_VERSION } from '../src/routes-v2.js';

export async function startAcpBridgeMockHub(
  prefix: string,
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ br: AcpBridgeTestClient; cleanup: () => Promise<void> }> {
  const tmpDir = await mkdtemp(join(tmpdir(), prefix));
  const mockHub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>((r) => mockHub.listen(0, '127.0.0.1', r));
  const port = (mockHub.address() as AddressInfo).port;
  const scriptPath = join(tmpDir, 'bridge.mjs');
  await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');
  const br = spawnAcpBridgeClient(scriptPath, `http://127.0.0.1:${port}`, tmpDir);
  return {
    br,
    cleanup: async () => {
      br.close();
      await new Promise<void>((r) => mockHub.close(() => r()));
      await rm(tmpDir, { recursive: true, force: true });
    },
  };
}

export function createPreDeltaCancelStreamTurn(onEnter: () => void): WireStreamFn {
  return async (req) => {
    onEnter();
    await new Promise<void>((resolveWait) => {
      if (req.signal?.aborted) return resolveWait();
      req.signal?.addEventListener('abort', () => resolveWait(), { once: true });
    });
    return {
      ok: false,
      protocolUsed: 'anthropic-messages',
      stopReason: 'error',
      text: '',
      thinking: '',
      toolCalls: [],
      resolvedModel: req.model.id,
      resolvedProvider: 'anthropic',
      ttftMs: 1,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      errorMessage: 'aborted',
    };
  };
}

export interface AcpBridgeTestClient {
  child: ChildProcessWithoutNullStreams;
  received: Array<Record<string, unknown>>;
  send: (obj: Record<string, unknown>) => void;
  waitFor: (pred: () => boolean, timeoutMs?: number) => Promise<void>;
  close: () => void;
}

export function spawnAcpBridgeClient(scriptPath: string, hubUrl: string, dataDir: string): AcpBridgeTestClient {
  const child = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, OSMAT_LOCAL_HUB_URL: hubUrl, OSMAT_DATA_DIR: dataDir },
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
  const waitFor = async (pred: () => boolean, timeoutMs = 4500): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for bridge RPC');
      await new Promise<void>((r) => {
        const t = setTimeout(r, 40);
        waiters.push(() => { clearTimeout(t); r(); });
      });
    }
  };
  return {
    child,
    received,
    send: (obj) => { child.stdin.write(`${JSON.stringify(obj)}\n`); },
    waitFor,
    close: () => { if (!child.killed) child.kill(); },
  };
}

export async function runAcpBridgeSequence(
  entryPath: string,
  hubUrl: string,
  requests: Array<{ method: string; params: unknown }>,
  timeout = 7000,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [entryPath],
      {
        env: { ...process.env, OSMAT_LOCAL_HUB_URL: hubUrl, OSMAT_LOCAL_HUB_TOKEN: 'test' },
        timeout,
        windowsHide: true,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    let idx = 0;
    let buf = '';
    const sendNext = (): void => {
      if (idx < requests.length) {
        child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: idx, ...requests[idx] })}\n`);
      } else {
        child.stdin!.end();
      }
    };
    child.stdout!.on('data', (chunk: Buffer | string) => {
      buf += String(chunk);
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const ln of lines) {
        if (!ln.trim()) continue;
        const parsed = JSON.parse(ln) as { id?: number };
        if (parsed.id === idx) {
          idx += 1;
          sendNext();
        }
      }
    });
    sendNext();
  });
}
