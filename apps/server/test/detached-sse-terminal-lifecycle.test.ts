import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WireStreamFn } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { ProductStore } from '../src/product-store.js';
import { handleDetachedRunControlRoute } from '../src/product-run-stream.js';
import type { OsmatHubStore } from '../src/store.js';

const jsonHeaders = { 'Content-Type': 'application/json' };

class MockSseResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string | number | readonly string[]> = {};
  writableEnded = false;
  destroyed = false;
  rawChunks: string[] = [];
  socket = { setNoDelay: () => {} };

  writeHead(statusCode: number, headers: Record<string, string | number | readonly string[]>): this {
    this.statusCode = statusCode;
    this.headers = headers;
    return this;
  }

  flushHeaders(): void {}

  write(chunk: string): boolean {
    this.rawChunks.push(chunk);
    return true;
  }

  end(chunk?: string): this {
    if (chunk) this.rawChunks.push(chunk);
    this.writableEnded = true;
    return this;
  }
}

function createMockGetRequest(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return { url, headers, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage;
}

describe('detached SSE terminal lifecycle contract (F4 / F5 / F6)', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeTmp(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'osmat-sse-lifecycle-'));
    tempDirs.push(dir);
    return dir;
  }

  it('F4: closes reconnect SSE cleanly when afterSeq >= lastSeq after run_done and before finishRun', async () => {
    const productStore = new ProductStore();
    const mockHubStore = {} as unknown as OsmatHubStore;
    const options = { productStore } as unknown as Parameters<typeof handleDetachedRunControlRoute>[5];
    const ctrl = productStore.registerRun('run_f4_reconnect', 'sess_f4');

    try {
      productStore.pushRunEvent(
        ctrl.runId,
        { type: 'run_start', sessionId: 'sess_f4', runId: ctrl.runId, mode: 'pi-sovereign', modelId: 'm1' },
        ctrl,
      );
      const doneSeq = productStore.pushRunEvent(
        ctrl.runId,
        { type: 'run_done', sessionId: 'sess_f4', turn: 1, summary: 'ok', ok: true, turns: 1 },
        ctrl,
      );

      // Reconnect after run_done has already been pushed, but BEFORE finishRun removes the run from activeRuns.
      const res = new MockSseResponse();
      const handled = await handleDetachedRunControlRoute(
        createMockGetRequest(`/v1/runs/${ctrl.runId}/events?after=${doneSeq}`),
        res as unknown as ServerResponse,
        `/v1/runs/${ctrl.runId}/events`,
        'GET',
        mockHubStore,
        options,
      );

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(res.writableEnded).toBe(true);
      expect(ctrl.subscribers.size).toBe(0);

      // Also verify that a subscriber attached BEFORE finishRun (without receiving a terminal event) is closed on finishRun.
      const ctrl2 = productStore.registerRun('run_f4_finish_notify', 'sess_f4_2');
      productStore.pushRunEvent(
        ctrl2.runId,
        { type: 'run_start', sessionId: 'sess_f4_2', runId: ctrl2.runId, mode: 'pi-sovereign', modelId: 'm1' },
        ctrl2,
      );
      const res2 = new MockSseResponse();
      await handleDetachedRunControlRoute(
        createMockGetRequest(`/v1/runs/${ctrl2.runId}/events?after=1`),
        res2 as unknown as ServerResponse,
        `/v1/runs/${ctrl2.runId}/events`,
        'GET',
        mockHubStore,
        options,
      );
      expect(res2.writableEnded).toBe(false);
      expect(ctrl2.subscribers.size).toBe(1);

      productStore.finishRun(ctrl2.runId, ctrl2);
      expect(res2.writableEnded).toBe(true);
      expect(ctrl2.subscribers.size).toBe(0);
    } finally {
      productStore.finishRun(ctrl.runId, ctrl);
      productStore.close();
    }
  });

  it('F5: closes initial POST /v1/runs/stream SSE response and clears heartbeat immediately on supersede run_error', async () => {
    const dir = await makeTmp();
    let releaseFirstTurn!: () => void;
    let firstTurnStarted!: () => void;
    const firstTurnStartedPromise = new Promise<void>((resolve) => { firstTurnStarted = resolve; });
    let callCount = 0;

    const streamTurnOverride: WireStreamFn = async (req) => {
      callCount += 1;
      if (callCount === 1) {
        firstTurnStarted();
        // Deliberately ignore req.signal so the underlying async turn stays pending after supersede.
        await new Promise<void>((resolve) => { releaseFirstTurn = resolve; });
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        thinking: '',
        text: `turn-${callCount}`,
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const srv = createOsmatServer({
      port: 0,
      dataDir: join(dir, 'data'),
      workspaceDir: dir,
      skipAdbProbe: true,
      streamTurnOverride,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const sessionId = 'sess_f5_supersede';
    srv.productStore.createSession({ sessionId, title: 'F5 Supersede', modelId: 'anthropic/claude-opus-4-6', harnessMode: 'pi-sovereign' });

    const firstStreamPromise = fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ sessionId, runId: 'run_f5_first', modelId: 'anthropic/claude-opus-4-6', prompt: 'first' }),
    });

    await firstTurnStartedPromise;
    const clearCallsBeforeSupersede = clearIntervalSpy.mock.calls.length;

    // Supersede the first run while its streamTurnOverride promise is still unresolved.
    const secondRes = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ sessionId, runId: 'run_f5_second', modelId: 'anthropic/claude-opus-4-6', prompt: 'second' }),
    });
    const secondBody = await secondRes.text();
    expect(secondRes.status).toBe(200);
    expect(secondBody).toContain('event: run_done');

    // First stream MUST close promptly with run_error even though releaseFirstTurn() has NOT been called yet.
    const firstRes = await firstStreamPromise;
    const firstBody = await Promise.race([
      firstRes.text(),
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('F5: initial SSE stream hung after supersede')), 1500)),
    ]);

    expect(firstBody).toContain('event: run_error');
    expect(firstBody).toContain('Superseded by a new run in this session.');
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearCallsBeforeSupersede);

    releaseFirstTurn();
  });

  it('F6: rejects invalid header-unsafe runId with HTTP 400 and leaves zero leaked activeRuns', async () => {
    const dir = await makeTmp();
    const srv = createOsmatServer({
      port: 0,
      dataDir: join(dir, 'data'),
      workspaceDir: dir,
      skipAdbProbe: true,
      streamTurnOverride: async (req) => ({
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        thinking: '',
        text: 'ok',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 1,
        usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }),
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    for (const badRunId of ['run-中文-leak', 'run with space', 'run\r\nX-Injected: 1', 'run\tbad']) {
      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          sessionId: 'sess_f6_invalid',
          runId: badRunId,
          modelId: 'anthropic/claude-opus-4-6',
          prompt: 'hello',
        }),
      });
      expect(res.status).toBe(400);
      const payload = (await res.json()) as { ok?: boolean; error?: string; message?: string };
      expect(payload.ok).toBe(false);
      expect(payload.error).toBe('invalid_run_id');
      expect(typeof payload.message).toBe('string');
    }

    const activeRes = await fetch(`${url}/v1/runs/active`);
    const activeJson = (await activeRes.json()) as { ok: boolean; runs: unknown[] };
    expect(activeJson.ok).toBe(true);
    expect(activeJson.runs).toHaveLength(0);
    expect(srv.productStore.listActiveRuns()).toHaveLength(0);
  });
});
