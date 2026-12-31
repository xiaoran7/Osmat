/**
 * Regression tests for `MagpieCloudClient.listMcpTools` and `callMcpTool` AbortSignal forwarding.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { MagpieCloudClient, MagpieCloudError } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const BASE_URL = 'https://magpie.example.com:3425';

function makeAbortAwareFetch(onStarted?: (signal: AbortSignal | null | undefined) => void): {
  fetchImpl: typeof fetch;
  getCalls: () => number;
} {
  let calls = 0;
  const fetchImpl: typeof fetch = (async (_input, init) => {
    calls += 1;
    const signal = init?.signal;
    onStarted?.(signal);
    return await new Promise<Response>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Request aborted', 'AbortError'));
        return;
      }
      signal?.addEventListener(
        'abort',
        () => reject(new DOMException('Request aborted', 'AbortError')),
        { once: true },
      );
    });
  }) as typeof fetch;
  return { fetchImpl, getCalls: () => calls };
}

describe('@osmat/plugins MagpieCloudClient MCP AbortSignal forwarding', () => {
  it('rejects pre-aborted listMcpTools and callMcpTool with MAGPIE_REQUEST_ABORTED and zero fetches', async () => {
    const { fetchImpl, getCalls } = makeAbortAwareFetch();
    const client = new MagpieCloudClient({ baseUrl: BASE_URL, fetchImpl });

    const preAborted = new AbortController();
    preAborted.abort();

    await expect(client.listMcpTools('docs', preAborted.signal)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MagpieCloudError);
      expect((err as MagpieCloudError).errorCode).toBe('MAGPIE_REQUEST_ABORTED');
      return true;
    });
    await expect(client.callMcpTool('docs', 'search', { q: 'osmat' }, preAborted.signal)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(MagpieCloudError);
      expect((err as MagpieCloudError).errorCode).toBe('MAGPIE_REQUEST_ABORTED');
      return true;
    });
    expect(getCalls()).toBe(0);
  });

  it('aborts in-flight listMcpTools and callMcpTool fetch immediately when signal aborts', async () => {
    for (const kind of ['list', 'call'] as const) {
      let seenSignal: AbortSignal | null | undefined;
      const controller = new AbortController();
      const { fetchImpl, getCalls } = makeAbortAwareFetch((sig) => {
        seenSignal = sig;
        queueMicrotask(() => controller.abort());
      });
      const client = new MagpieCloudClient({ baseUrl: BASE_URL, fetchImpl });

      const pending =
        kind === 'list'
          ? client.listMcpTools('docs', controller.signal)
          : client.callMcpTool('docs', 'search', { q: 'osmat' }, controller.signal);

      await expect(pending).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(MagpieCloudError);
        expect((err as MagpieCloudError).errorCode).toBe('MAGPIE_REQUEST_ABORTED');
        return true;
      });
      expect(getCalls()).toBe(1);
      expect(seenSignal?.aborted).toBe(true);
    }
  });

  it('remains compatible when callers omit signal', async () => {
    const fetchImpl: typeof fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string; method?: string };
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'search' }] } }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } }),
        { status: 200, headers: JSON_HEADERS },
      );
    }) as typeof fetch;

    const client = new MagpieCloudClient({ baseUrl: BASE_URL, fetchImpl });
    const listed = await client.listMcpTools('docs');
    expect(listed.ok).toBe(true);
    expect(listed.tools.map((t) => t.name)).toEqual(['search']);

    const called = await client.callMcpTool('docs', 'search', { q: 'osmat' });
    expect(called.ok).toBe(true);
    expect(called.contentText).toBe('ok');
  });
});
