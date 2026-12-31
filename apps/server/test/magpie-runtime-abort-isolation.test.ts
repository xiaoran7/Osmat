/**
 * Regression tests for `magpie_mcp` runtime AbortSignal propagation and post-await late-receipt fencing.
 * Covers both `list_tools` and `call_tool`:
 * - Pre-aborted signal fails closed with MAGPIE_REQUEST_ABORTED and zero outbound fetch calls
 * - In-flight abort cancels the outbound fetch signal immediately and returns MAGPIE_REQUEST_ABORTED
 * - Post-await late receipts are rejected when aborted, plugin disabled, server removed from allowlist,
 *   or gateway origin switched mid-flight
 * - Benign same-origin updates (trailing slash / default port) are not false-rejected
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MagpiePluginStore, ProductStore } from '../src/index.js';
import { createMagpieMcpToolRuntime } from '../src/magpie-runtime-tools.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const ORIGIN_A = 'https://magpie-a.example.com:3425';
const ORIGIN_B = 'https://magpie-b.example.com:3425';

type McpAction = 'list_tools' | 'call_tool';

function makeCall(action: McpAction) {
  return action === 'list_tools'
    ? { name: 'magpie_mcp', input: { server: 'docs', action: 'list_tools' } }
    : { name: 'magpie_mcp', input: { server: 'docs', action: 'call_tool', tool: 'search', arguments: { q: 'osmat' } } };
}

function makeRpcResponse(bodyRaw: BodyInit | null | undefined): Response {
  const body = JSON.parse(String(bodyRaw ?? '{}')) as { id?: string; method?: string };
  if (body.method === 'tools/list') {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: body.id ?? '1', result: { tools: [{ name: 'search' }] } }),
      { status: 200, headers: JSON_HEADERS },
    );
  }
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: body.id ?? '1', result: { content: [{ type: 'text', text: 'late-secret-result' }] } }),
    { status: 200, headers: JSON_HEADERS },
  );
}

function parseErrorCode(content: string): string | undefined {
  return (JSON.parse(content) as { code?: string }).code;
}

describe('@osmat/server magpie_mcp runtime AbortSignal and late-receipt isolation', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function createConfiguredStore(baseUrl = ORIGIN_A): MagpiePluginStore {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-mp-abort-'));
    tempDirs.push(dataDir);
    const productStore = new ProductStore({ dataDir });
    const mpStore = new MagpiePluginStore({ dataDir, productStore });
    mpStore.updateConfig({
      enabled: true,
      reusePrimaryEndpoint: false,
      baseUrl,
      apiKey: 'sk_synthetic_test_only',
      enabledMcpServers: ['docs'],
    });
    return mpStore;
  }

  for (const action of ['list_tools', 'call_tool'] as const) {
    it(`[${action}] fails closed on pre-aborted signal with zero outbound fetches`, async () => {
      let fetchCalls = 0;
      const stubFetch: typeof fetch = (async (_input, init) => {
        fetchCalls += 1;
        return makeRpcResponse(init?.body);
      }) as typeof fetch;

      const mpStore = createConfiguredStore();
      const runtime = createMagpieMcpToolRuntime(mpStore, stubFetch);
      expect(runtime).not.toBeNull();

      const ac = new AbortController();
      ac.abort();
      const out = await runtime!.execute(makeCall(action), { signal: ac.signal });
      expect(out).not.toBeNull();
      expect(out!.ok).toBe(false);
      expect(out!.isError).toBe(true);
      expect(parseErrorCode(out!.content)).toBe('MAGPIE_REQUEST_ABORTED');
      expect(fetchCalls).toBe(0);
    });

    it(`[${action}] aborts in-flight fetch immediately when AbortSignal fires`, async () => {
      let seenSignal: AbortSignal | null | undefined;
      let fetchCalls = 0;
      const ac = new AbortController();

      const stubFetch: typeof fetch = (async (_input, init) => {
        fetchCalls += 1;
        seenSignal = init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          if (seenSignal?.aborted) {
            reject(new DOMException('Request aborted', 'AbortError'));
            return;
          }
          seenSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('Request aborted', 'AbortError')),
            { once: true },
          );
          queueMicrotask(() => ac.abort());
        });
      }) as typeof fetch;

      const mpStore = createConfiguredStore();
      const runtime = createMagpieMcpToolRuntime(mpStore, stubFetch);
      expect(runtime).not.toBeNull();

      const out = await runtime!.execute(makeCall(action), { signal: ac.signal });
      expect(out).not.toBeNull();
      expect(out!.ok).toBe(false);
      expect(out!.isError).toBe(true);
      expect(parseErrorCode(out!.content)).toBe('MAGPIE_REQUEST_ABORTED');
      expect(fetchCalls).toBe(1);
      expect(seenSignal?.aborted).toBe(true);
    });

    it(`[${action}] rejects late receipt if signal aborts before fetch resolves even when transport ignores signal`, async () => {
      const ac = new AbortController();
      let resolveFetch!: (res: Response) => void;
      const stubFetch: typeof fetch = (async (_input, init) => {
        const res = makeRpcResponse(init?.body);
        return await new Promise<Response>((resolve) => {
          resolveFetch = () => resolve(res);
        });
      }) as typeof fetch;

      const mpStore = createConfiguredStore();
      const runtime = createMagpieMcpToolRuntime(mpStore, stubFetch);
      const pending = runtime!.execute(makeCall(action), { signal: ac.signal });

      await Promise.resolve();
      ac.abort();
      resolveFetch(new Response());

      const out = await pending;
      expect(out).not.toBeNull();
      expect(out!.ok).toBe(false);
      expect(out!.isError).toBe(true);
      expect(parseErrorCode(out!.content)).toBe('MAGPIE_REQUEST_ABORTED');
      expect(out!.content).not.toContain('late-secret-result');
    });

    it(`[${action}] rejects late receipt when plugin is disabled mid-flight`, async () => {
      let release!: () => void;
      const stubFetch: typeof fetch = (async (_input, init) => {
        const res = makeRpcResponse(init?.body);
        await new Promise<void>((resolve) => { release = resolve; });
        return res;
      }) as typeof fetch;

      const mpStore = createConfiguredStore();
      const runtime = createMagpieMcpToolRuntime(mpStore, stubFetch);
      const pending = runtime!.execute(makeCall(action));

      await Promise.resolve();
      mpStore.updateConfig({ enabled: false });
      release();

      const out = await pending;
      expect(out).not.toBeNull();
      expect(out!.ok).toBe(false);
      expect(out!.isError).toBe(true);
      expect(parseErrorCode(out!.content)).toBe('MAGPIE_PLUGIN_DISABLED');
      expect(out!.content).not.toContain('late-secret-result');
    });

    it(`[${action}] rejects late receipt when MCP server is removed from allowlist mid-flight`, async () => {
      let release!: () => void;
      const stubFetch: typeof fetch = (async (_input, init) => {
        const res = makeRpcResponse(init?.body);
        await new Promise<void>((resolve) => { release = resolve; });
        return res;
      }) as typeof fetch;

      const mpStore = createConfiguredStore();
      const runtime = createMagpieMcpToolRuntime(mpStore, stubFetch);
      const pending = runtime!.execute(makeCall(action));

      await Promise.resolve();
      mpStore.updateConfig({ enabledMcpServers: [] });
      release();

      const out = await pending;
      expect(out).not.toBeNull();
      expect(out!.ok).toBe(false);
      expect(out!.isError).toBe(true);
      expect(parseErrorCode(out!.content)).toBe('MAGPIE_MCP_SERVER_NOT_ENABLED');
      expect(out!.content).not.toContain('late-secret-result');
    });

    it(`[${action}] rejects late receipt when gateway origin switches mid-flight`, async () => {
      let release!: () => void;
      const stubFetch: typeof fetch = (async (_input, init) => {
        const res = makeRpcResponse(init?.body);
        await new Promise<void>((resolve) => { release = resolve; });
        return res;
      }) as typeof fetch;

      const mpStore = createConfiguredStore(ORIGIN_A);
      const runtime = createMagpieMcpToolRuntime(mpStore, stubFetch);
      const pending = runtime!.execute(makeCall(action));

      await Promise.resolve();
      mpStore.updateConfig({ baseUrl: ORIGIN_B });
      release();

      const out = await pending;
      expect(out).not.toBeNull();
      expect(out!.ok).toBe(false);
      expect(out!.isError).toBe(true);
      expect(parseErrorCode(out!.content)).toBe('MAGPIE_ORIGIN_CHANGED');
      expect(out!.content).not.toContain('late-secret-result');
    });

    it(`[${action}] allows receipt when baseUrl changes only trailing slash or default port on same origin`, async () => {
      let release!: () => void;
      const stubFetch: typeof fetch = (async (_input, init) => {
        const res = makeRpcResponse(init?.body);
        await new Promise<void>((resolve) => { release = resolve; });
        return res;
      }) as typeof fetch;

      const mpStore = createConfiguredStore('https://magpie.example.com');
      const runtime = createMagpieMcpToolRuntime(mpStore, stubFetch);
      const pending = runtime!.execute(makeCall(action));

      await Promise.resolve();
      mpStore.updateConfig({ baseUrl: 'https://magpie.example.com:443/' });
      release();

      const out = await pending;
      expect(out).not.toBeNull();
      expect(out!.ok).toBe(true);
      expect(out!.isError).toBe(false);
    });
  }
});
