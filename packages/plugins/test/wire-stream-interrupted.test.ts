import { describe, expect, it } from 'vitest';
import { getBuiltinModelCatalog, streamWireModelTurn } from '../src/index.js';

const model = getBuiltinModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
const frame = (data: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
const textFrame = frame({ choices: [{ index: 0, delta: { content: 'partial' } }] });

function turn(start: (ctrl: ReadableStreamDefaultController<Uint8Array>) => void, pull?: (ctrl: ReadableStreamDefaultController<Uint8Array>) => void, signal?: AbortSignal) {
  return streamWireModelTurn({
    endpointBase: 'https://api.example.com/v1', apiKey: 'k', sessionId: 's', model, systemBlocks: [], tools: [], signal,
    protocolOverride: 'openai-completions', messages: [{ role: 'user', content: 'Hi' }],
    fetchImpl: async () => new Response(new ReadableStream({ start, pull }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } }),
  });
}

describe('streamInterrupted', () => {
  it('marks an EOF after output started', async () => {
    const res = await turn((c) => { c.enqueue(textFrame); c.close(); });
    expect(res).toMatchObject({ ok: false, streamInterrupted: true, text: 'partial' });
  });

  it('marks a socket reset after output started', async () => {
    const res = await turn((c) => c.enqueue(textFrame), (c) => c.error(Object.assign(new TypeError('terminated'), { cause: { code: 'UND_ERR_SOCKET' } })));
    expect(res).toMatchObject({ ok: false, streamInterrupted: true });
  });

  it('leaves provider errors, empty streams and user aborts unmarked', async () => {
    const provider = await turn((c) => { c.enqueue(textFrame); c.enqueue(frame({ error: { message: 'overloaded' } })); c.close(); });
    const empty = await turn((c) => c.close());
    const ctrl = new AbortController();
    const aborted = await turn((c) => c.enqueue(textFrame), () => ctrl.abort(), ctrl.signal);
    for (const res of [provider, empty, aborted]) {
      expect(res.ok).toBe(false);
      expect(res.streamInterrupted).toBeUndefined();
    }
  });
});
