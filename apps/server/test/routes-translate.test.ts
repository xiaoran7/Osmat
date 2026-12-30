/**
 * HTTP & SSE contract tests for stateless `POST /v1/messages/translate` (`routes-translate.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireStreamFn } from '@osmat/protocol';
import { describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  return raw
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      let event = 'message';
      let dataStr = '';
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
      }
      return { event, data: JSON.parse(dataStr) as Record<string, unknown> };
    });
}

describe('POST /v1/messages/translate', () => {
  it('returns 503 missing_model when no model or upstream is configured and 400 on invalid payloads', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-translate-503-'));
    const hub = createOsmatServer({ port: 0, dataDir, workspaceDir: dataDir, autoStartRunner: false, skipAdbProbe: true });
    try {
      const { url } = await hub.start(0, '127.0.0.1');
      const post = (body: unknown) => fetch(`${url}/v1/messages/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const badText = await post({ text: '   ', targetLanguage: 'Simplified Chinese' });
      expect(badText.status).toBe(400);
      expect(await badText.json()).toMatchObject({ ok: false, error: 'invalid_text' });

      const badLang = await post({ text: 'Hello world', targetLanguage: '' });
      expect(badLang.status).toBe(400);
      expect(await badLang.json()).toMatchObject({ ok: false, error: 'invalid_target_language' });

      hub.productStore.updateSettings({ defaultModelId: '', upstreamBaseUrl: '' });
      const missing = await post({ text: 'Hello world', targetLanguage: 'Simplified Chinese' });
      expect(missing.status).toBe(503);
      expect(await missing.json()).toMatchObject({ ok: false, error: 'missing_model' });
    } finally {
      await hub.shutdown();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 15_000);

  it('streams text_delta and done SSE frames with tools: [], respects modelId fallback, and isolates abort without mutating sessions', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-translate-sse-'));
    const abortStarted = Promise.withResolvers<void>();
    const abortObserved = Promise.withResolvers<void>();
    const calls: Parameters<WireStreamFn>[0][] = [];

    const streamTurnOverride: WireStreamFn = async (request) => {
      calls.push(request);
      if (request.messages[0]?.content === 'hang-for-abort') {
        abortStarted.resolve();
        request.signal?.addEventListener('abort', () => abortObserved.resolve(), { once: true });
        await abortObserved.promise;
        return {
          ok: false,
          protocolUsed: 'openai-responses',
          stopReason: 'error',
          toolCalls: [],
          text: '',
          thinking: '',
          resolvedModel: request.model.id,
          resolvedProvider: 'openai',
          errorMessage: 'aborted',
          ttftMs: 1,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      request.onEvent?.({ type: 'text_delta', delta: '你好，' });
      request.onEvent?.({ type: 'text_delta', delta: '保留 `foo_bar()`。' });
      const usage = { inputTokens: 10, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 };
      request.onEvent?.({
        type: 'done',
        stopReason: 'end_turn',
        resolvedModel: request.model.id,
        resolvedProvider: 'openai',
        ttftMs: 5,
        usage,
      });
      return {
        ok: true,
        protocolUsed: 'openai-responses',
        stopReason: 'end_turn',
        toolCalls: [],
        text: '你好，保留 `foo_bar()`。',
        thinking: '',
        resolvedModel: request.model.id,
        resolvedProvider: 'openai',
        ttftMs: 5,
        usage,
      };
    };

    const hub = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir: dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      streamTurnOverride,
    });

    try {
      const { url } = await hub.start(0, '127.0.0.1');
      hub.productStore.updateSettings({ defaultModelId: 'gpt-5.4', upstreamBaseUrl: 'http://127.0.0.1:1/v1' });
      hub.productStore.createSession({ sessionId: 'main', title: 'Main' });

      const res = await fetch(`${url}/v1/messages/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hello, keep `foo_bar()`.', targetLanguage: 'Simplified Chinese' }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');

      const frames = parseSseFrames(await res.text());
      expect(frames.map((f) => f.event)).toEqual(['text_delta', 'text_delta', 'done']);
      expect(frames[0]?.data).toEqual({ type: 'text_delta', delta: '你好，' });
      expect(frames[1]?.data).toEqual({ type: 'text_delta', delta: '保留 `foo_bar()`。' });
      expect(frames[2]?.data).toMatchObject({ type: 'done', stopReason: 'end_turn', resolvedModel: 'gpt-5.4' });

      expect(calls[0]).toMatchObject({
        tools: [],
        sessionId: expect.stringMatching(/^translate-/),
        messages: [{ role: 'user', content: 'Hello, keep `foo_bar()`.' }],
      });
      expect(calls[0]?.model.id).toBe('gpt-5.4');
      expect(calls[0]?.systemBlocks?.join(' ')).toContain('Simplified Chinese');
      expect(calls[0]?.systemBlocks?.join(' ')).toContain('code blocks');

      // Explicit modelId override takes precedence over defaultModelId
      const overrideRes = await fetch(`${url}/v1/messages/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hello again', targetLanguage: 'Japanese', modelId: 'claude-sonnet-4' }),
      });
      expect(overrideRes.status).toBe(200);
      await overrideRes.text();
      expect(calls[1]?.model.id).toBe('claude-sonnet-4');

      // Client abort cancels only that translation request
      const ctrl = new AbortController();
      const pending = fetch(`${url}/v1/messages/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hang-for-abort', targetLanguage: 'Korean' }),
        signal: ctrl.signal,
      }).catch(() => undefined);
      await abortStarted.promise;
      ctrl.abort();
      await Promise.all([pending, abortObserved.promise]);
      expect(calls[2]?.signal?.aborted).toBe(true);

      // Stateless: zero session entries mutated
      expect(hub.productStore.getSession('main')?.entries ?? []).toHaveLength(0);
      expect(hub.productStore.listSessions(true)).toHaveLength(1);
    } finally {
      abortObserved.resolve();
      await hub.shutdown();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 15_000);
});
