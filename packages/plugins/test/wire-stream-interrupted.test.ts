import { describe, expect, it } from 'vitest';
import {
  buildAnthropicMessagesBody,
  getBuiltinModelCatalog,
  OSMAT_FRESH_SOCKET_SYMBOL,
  streamWireModelTurn,
} from '../src/index.js';
import { attachAnthropicUserCacheBreakpoint } from '../src/wire-protocol-helpers.js';

const model = getBuiltinModelCatalog().find((m) => m.id === 'anthropic/claude-sonnet-4-6')!;
const frame = (data: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
const textFrame = frame({ choices: [{ index: 0, delta: { content: 'partial' } }] });
const doneFrame = new TextEncoder().encode('data: [DONE]\n\n');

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

  it('marks mid-stream UND_ERR_BODY_TIMEOUT, ERR_STREAM_PREMATURE_CLOSE, and Z_BUF_ERROR without retrying POST', async () => {
    const errors = [
      Object.assign(new Error('Body Timeout Error'), { code: 'UND_ERR_BODY_TIMEOUT' }),
      Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }),
      Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR' }),
      new Error('upstream premature close during chunk'),
    ];
    for (const err of errors) {
      let fetchCalls = 0;
      const res = await streamWireModelTurn({
        endpointBase: 'https://api.example.com/v1',
        apiKey: 'k',
        sessionId: 's',
        model,
        systemBlocks: [],
        tools: [],
        protocolOverride: 'openai-completions',
        messages: [{ role: 'user', content: 'Hi' }],
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response(
            new ReadableStream(
              {
                start(c) { c.enqueue(textFrame); },
                pull(c) { c.error(err); },
              },
              { highWaterMark: 0 },
            ),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        },
      });
      expect(fetchCalls).toBe(1);
      expect(res).toMatchObject({ ok: false, streamInterrupted: true });
    }
  });

  it('retries pre-delta UND_ERR_HEADERS_TIMEOUT and TimeoutError with OSMAT_FRESH_SOCKET_SYMBOL', async () => {
    const freshFlags: unknown[] = [];
    const res = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'k',
      sessionId: 's',
      model,
      systemBlocks: [],
      tools: [],
      protocolOverride: 'openai-completions',
      messages: [{ role: 'user', content: 'Hi' }],
      fetchImpl: async (_url, init) => {
        freshFlags.push((init as Record<symbol, unknown> | undefined)?.[OSMAT_FRESH_SOCKET_SYMBOL]);
        if (freshFlags.length === 1) {
          const e = new TypeError('fetch failed') as TypeError & { cause?: unknown };
          e.cause = Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
          throw e;
        }
        if (freshFlags.length === 2) {
          throw new DOMException('Wire request header timed out', 'TimeoutError');
        }
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(textFrame);
              c.enqueue(doneFrame);
              c.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    expect(res).toMatchObject({ ok: true, text: 'partial' });
    expect(freshFlags).toEqual([undefined, true, true]);
  });

  it('never retries or marks streamInterrupted on TLS errors or caller aborts', async () => {
    let tlsCalls = 0;
    const tlsRes = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'k',
      sessionId: 's',
      model,
      systemBlocks: [],
      tools: [],
      protocolOverride: 'openai-completions',
      messages: [{ role: 'user', content: 'Hi' }],
      fetchImpl: async () => {
        tlsCalls += 1;
        const e = new TypeError('fetch failed') as TypeError & { cause?: unknown };
        e.cause = Object.assign(new Error('certificate has expired on socket'), { code: 'CERT_HAS_EXPIRED' });
        throw e;
      },
    });
    expect(tlsCalls).toBe(1);
    expect(tlsRes.ok).toBe(false);
    expect(tlsRes.streamInterrupted).toBeUndefined();

    const ctrl = new AbortController();
    let abortCalls = 0;
    const abortRes = await streamWireModelTurn({
      endpointBase: 'https://api.example.com/v1',
      apiKey: 'k',
      sessionId: 's',
      model,
      systemBlocks: [],
      tools: [],
      signal: ctrl.signal,
      protocolOverride: 'openai-completions',
      messages: [{ role: 'user', content: 'Hi' }],
      fetchImpl: async () => {
        abortCalls += 1;
        ctrl.abort();
        throw Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' });
      },
    });
    expect(abortCalls).toBe(1);
    expect(abortRes.ok).toBe(false);
    expect(abortRes.streamInterrupted).toBeUndefined();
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

describe('Anthropic cache breakpoints and assistant block merging', () => {
  const baseReq = {
    endpointBase: 'https://api.anthropic.com',
    apiKey: 'k',
    sessionId: 's',
    model,
    tools: [],
  };

  it('filters whitespace-only systemBlocks before assigning cache_control breakpoints', () => {
    const body = buildAnthropicMessagesBody({
      ...baseReq,
      systemBlocks: ['   ', '\n\t', 'Sys A', 'Sys B', 'Sys C'],
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(body.system).toEqual([
      { type: 'text', text: 'Sys A', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Sys B', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Sys C' },
    ]);

    const allBlank = buildAnthropicMessagesBody({
      ...baseReq,
      systemBlocks: ['   ', '\n'],
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(allBlank.system).toBeUndefined();
  });

  it('skips whitespace-only user text blocks for cache_control and omits them when merging', () => {
    const onlyWhitespace = buildAnthropicMessagesBody({
      ...baseReq,
      systemBlocks: [],
      messages: [{ role: 'user', content: '   \n\t' }],
    });
    expect(onlyWhitespace.messages).toEqual([{ role: 'user', content: '   \n\t' }]);

    const mergedLeadingBlank = buildAnthropicMessagesBody({
      ...baseReq,
      systemBlocks: [],
      messages: [
        { role: 'user', content: '   ' },
        { role: 'user', content: 'actual question' },
        { role: 'user', content: ' \n ' },
      ],
    });
    expect(mergedLeadingBlank.messages).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: 'actual question', cache_control: { type: 'ephemeral' } }],
      },
    ]);

    const toolThenBlank = buildAnthropicMessagesBody({
      ...baseReq,
      systemBlocks: [],
      messages: [
        { role: 'user', content: 'run' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'toolu_1', name: 'read', inputJson: '{}', input: {} }] },
        { role: 'tool_result', toolCallId: 'toolu_1', toolName: 'read', content: 'ok' },
        { role: 'user', content: '   ' },
      ],
    });
    const lastMsg = (toolThenBlank.messages as Array<{ content: Array<Record<string, unknown>> }>).at(-1)!;
    expect(lastMsg.content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok', is_error: false, cache_control: { type: 'ephemeral' } },
    ]);

    const blocks: Array<Record<string, unknown>> = [
      { type: 'text', text: 'eligible' },
      { type: 'text', text: '   ' },
    ];
    expect(attachAnthropicUserCacheBreakpoint(blocks)).toBe(true);
    expect(blocks[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(blocks[1]!.cache_control).toBeUndefined();
  });

  it('hoists thinking and redacted_thinking ahead of text and tool_use when merging assistant turns', () => {
    const body = buildAnthropicMessagesBody({
      ...baseReq,
      systemBlocks: [],
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'a1' },
        {
          role: 'assistant',
          content: 'a2',
          thinking: 'plan 1',
          thinkingSignature: 'sig1',
          redactedThinking: 'red1',
          toolCalls: [{ id: 'toolu_1', name: 't1', inputJson: '{}', input: {} }],
        },
        {
          role: 'assistant',
          content: 'a3',
          thinking: 'plan 2',
          thinkingSignature: 'sig2',
        },
      ],
    });
    const msgs = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs[1]!.role).toBe('assistant');
    expect(msgs[1]!.content.map((b) => b.type)).toEqual([
      'thinking',
      'redacted_thinking',
      'thinking',
      'text',
      'text',
      'tool_use',
      'text',
    ]);
    expect(msgs[1]!.content.filter((b) => b.type === 'thinking').map((b) => b.thinking)).toEqual(['plan 1', 'plan 2']);
    expect(msgs[1]!.content.filter((b) => b.type === 'text').map((b) => b.text)).toEqual(['a1', 'a2', 'a3']);
  });
});

