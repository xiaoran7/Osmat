import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireStreamFn } from '@osmat/protocol';
import { expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';

it('answers and aborts isolated text requests while a live run keeps its own signal and history', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'osmat-sidechat-'));
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const cancelling = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const calls: Parameters<WireStreamFn>[0][] = [];
  const streamTurnOverride: WireStreamFn = async request => {
    calls.push(request);
    const main = request.sessionId === 'main';
    if (main) {
      entered.resolve();
      await finish.promise;
    } else if (request.messages.at(-1)?.content === 'stop') {
      cancelling.resolve();
      request.signal!.addEventListener('abort', () => cancelled.resolve(), { once: true });
      await cancelled.promise;
    }
    return {
      ok: true, protocolUsed: 'openai-responses', stopReason: 'end_turn', toolCalls: [], text: main ? 'main answer' : 'side answer',
      thinking: '', resolvedModel: 'gpt-5.4', resolvedProvider: 'openai', ttftMs: 1,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
  };
  const hub = createOsmatServer({ port: 0, dataDir, workspaceDir: dataDir, autoStartRunner: false, skipAdbProbe: true, streamTurnOverride });
  try {
    const { url } = await hub.start(0, '127.0.0.1');
    const post = (route: string, body: unknown, signal?: AbortSignal) => fetch(url + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
    });
    hub.productStore.updateSettings({ defaultModelId: 'gpt-5.4', upstreamBaseUrl: 'http://127.0.0.1:1/v1' });
    hub.productStore.createSession({ sessionId: 'main', title: 'Main' });
    const main = post('/v1/runs/stream', { sessionId: 'main', prompt: 'main only' }).then(response => response.text());
    await entered.promise;
    const messages = [{ role: 'user', content: 'side only' }];
    expect((await post('/v1/sidechat', { messages: [{ role: 'system', content: 'invalid' }] })).status).toBe(400);
    const result = await post('/v1/sidechat', { messages, sessionId: 'main', tools: ['write_file'] });
    expect(await result.json()).toEqual({ ok: true, text: 'side answer' });
    expect(calls[1]).toMatchObject({ messages, tools: [], sessionId: expect.stringMatching(/^sidechat-/) });
    const controller = new AbortController();
    const stop = post('/v1/sidechat', { messages: [{ role: 'user', content: 'stop' }] }, controller.signal).catch(() => undefined);
    await cancelling.promise;
    controller.abort();
    await Promise.all([stop, cancelled.promise]);
    expect(calls[2]!.sessionId).not.toBe(calls[1]!.sessionId);
    expect(calls[0]!.signal?.aborted).toBe(false);
    finish.resolve();
    await main;
    const history = JSON.stringify(hub.productStore.getSession('main')?.entries);
    expect(history).toContain('main answer');
    expect(history).not.toContain('side only');
    expect(history).not.toContain('side answer');
    expect(hub.productStore.listSessions(true)).toHaveLength(1);
  } finally {
    finish.resolve();
    cancelled.resolve();
    await hub.shutdown();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 15_000);
