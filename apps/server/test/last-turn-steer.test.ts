/**
 * Local run steering must leave late follow-ups in the composer's queue.
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';

it.each([
  { maxTurns: 1, interrupted: false },
  { maxTurns: 2, interrupted: false },
  { maxTurns: 2, interrupted: true },
])('rejects late steers but delivers earlier ones once (maxTurns=$maxTurns, interrupted=$interrupted)', async ({ maxTurns, interrupted }) => {
  const dir = await mkdtemp(join(tmpdir(), 'osmat-steer-'));
  const statuses: number[] = [];
  const received: string[] = [];
  const errors: unknown[] = [];
  const headers = { 'Content-Type': 'application/json' };
  let url: string;
  const server = createOsmatServer({
    port: 0, dataDir: join(dir, 'data'), workspaceDir: dir, skipAdbProbe: true,
    streamTurnOverride: async req => {
      const last = statuses.length + 1 === maxTurns;
      for (const msg of req.messages) {
        if (msg.role === 'user' && (msg.content === 'early' || msg.content === 'late')) received.push(msg.content);
      }
      const result = await fetch(`${url}/v1/runs/steer-test/steer`, {
        method: 'POST', headers, body: JSON.stringify({ message: last ? 'late' : 'early' }),
      });
      statuses.push(result.status);
      const body = await result.json() as { error?: string };
      if (!result.ok) errors.push(body.error);
      const cut = !last && interrupted;
      return {
        ok: !cut, protocolUsed: 'anthropic-messages', stopReason: cut ? 'error' : 'end_turn',
        ...(cut ? { streamInterrupted: true, errorMessage: 'Unexpected EOF' } : {}),
        text: 'reply', thinking: '', toolCalls: [], resolvedModel: req.model.id, resolvedProvider: req.model.provider,
        ttftMs: 1, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
  });
  try {
    url = (await server.start(0, '127.0.0.1')).url;
    const response = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST', headers,
      body: JSON.stringify({ runId: 'steer-test', modelId: 'anthropic/claude-opus-4-6', prompt: 'Start task', maxTurns }),
    });
    const stream = await response.text();
    expect(stream).toContain('event: run_done');
    expect(received).toEqual(maxTurns === 1 ? [] : ['early']);
    expect(statuses).toEqual(maxTurns === 1 ? [409] : [200, 409]);
    expect(errors).toEqual(['steer_closed']);
    expect(stream.match(/event: steer_applied/g) ?? []).toHaveLength(maxTurns - 1);
  } finally {
    await server.shutdown();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
