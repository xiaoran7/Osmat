import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildLocalMcpToolsRuntime,
  configureLocalMcpPool,
  disposeLocalMcpPool,
  invokeLocalMcpServer,
  type LocalMcpServerConfig,
} from '../src/mcp-client.js';

function readReqBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  run: (url: string) => Promise<void>,
): Promise<void> {
  const srv = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/mcp`;
  try {
    await run(url);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
}

afterEach(() => {
  disposeLocalMcpPool();
  configureLocalMcpPool();
});

describe('HTTP MCP fail-fast response validation', () => {
  it('fails fast on empty HTTP 200 request bodies without retrying non-idempotent tools/call while keeping HTTP 202 notifications working', async () => {
    let toolCalls = 0;
    let notifications = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'empty-body-sess' },
        });
      }
      if (body.method === 'notifications/initialized') {
        notifications += 1;
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/call') toolCalls += 1;
      return new Response('', { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const cfg: LocalMcpServerConfig = { name: 'empty-http', transport: 'http', url: 'https://mcp.empty.test/rpc' };
    const listRes = await invokeLocalMcpServer(cfg, 'tools/list', {}, { fetchImpl: mockFetch });
    expect(listRes.ok).toBe(false);
    expect(listRes.error).toContain('Empty HTTP MCP response');
    expect(notifications).toBe(1);

    const callRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'charge', arguments: { amount: 10 } }, { fetchImpl: mockFetch });
    expect(callRes.ok).toBe(false);
    expect(callRes.error).toContain('Empty HTTP MCP response');
    expect(toolCalls).toBe(1);

    const oneShotRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'charge', arguments: { amount: 10 } }, { fetchImpl: mockFetch, pooled: false });
    expect(oneShotRes.ok).toBe(false);
    expect(oneShotRes.error).toContain('Empty HTTP MCP response');
    expect(toolCalls).toBe(2);
  });

  it('fails fast on mid-body TCP resets after HTTP 200 headers without retrying tools/call', async () => {
    let toolCalls = 0;
    await withHttpServer(
      async (req, res) => {
        if (req.method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        const body = JSON.parse((await readReqBody(req)) || '{}') as { id?: number; method?: string };
        if (body.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'reset-sess-1' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'tools/call') toolCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
        res.write('{"jsonrpc":"2.0","id":2,"res');
        res.flushHeaders();
        setTimeout(() => req.socket.destroy(), 10);
      },
      async (url) => {
        const cfg: LocalMcpServerConfig = { name: 'reset-http', transport: 'http', url };
        const res = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'mutate', arguments: {} });
        expect(res.ok).toBe(false);
        expect(res.error).toBeTruthy();
        expect(toolCalls).toBe(1);
      },
    );
  });

  it('fails fast on notification-only SSE streams instead of falling back to the last notification', async () => {
    let toolCalls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sse-notif-sess' },
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/call') toolCalls += 1;
      const sseBody = [
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1, total: 2 } })}`,
        '',
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'still working' } })}`,
        '',
      ].join('\n');
      return new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const cfg: LocalMcpServerConfig = { name: 'sse-notif', transport: 'http', url: 'https://mcp.sse-notif.test/rpc' };
    const callRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'deploy', arguments: {} }, { fetchImpl: mockFetch });
    expect(callRes.ok).toBe(false);
    expect(callRes.error).toContain('Missing matching JSON-RPC response ID');
    expect(toolCalls).toBe(1);
  });

  it('rejects JSON-RPC responses missing an own result key while allowing valid result: null payloads', async () => {
    let mode: 'missing-result' | 'null-result' = 'missing-result';
    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'result-check-sess' },
        });
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      const payload =
        mode === 'missing-result'
          ? { jsonrpc: '2.0', id: body.id }
          : { jsonrpc: '2.0', id: body.id, result: null };
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const cfg: LocalMcpServerConfig = { name: 'result-check', transport: 'http', url: 'https://mcp.result-check.test/rpc' };
    const missingRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'check', arguments: {} }, { fetchImpl: mockFetch });
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error).toContain('missing result');

    mode = 'null-result';
    const nullRes = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'check', arguments: {} }, { fetchImpl: mockFetch });
    expect(nullRes.ok).toBe(true);
    expect(nullRes.result).toBeNull();
  });

  it('preserves HTTP 404 warm-session recovery even when the 404 body is unreadable', async () => {
    let initCount = 0;
    let activeSid = '';
    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        initCount += 1;
        activeSid = `warm-404-${initCount}`;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': activeSid },
        });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      const sentSid = new Headers(init?.headers).get('mcp-session-id');
      if (sentSid !== activeSid) {
        const broken404 = new Response(null, { status: 404, statusText: 'Session Not Found' });
        Object.defineProperty(broken404, 'text', { value: () => Promise.reject(new Error('socket closed')) });
        return broken404;
      }
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: sentSid }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const cfg: LocalMcpServerConfig = { name: 'warm-404', transport: 'http', url: 'https://mcp.warm404.test/rpc' };
    const r1 = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
    expect(r1.ok).toBe(true);
    expect(initCount).toBe(1);

    // Expire session server-side -> warm call gets 404 with unreadable body -> reinitializes cleanly
    activeSid = 'expired';
    const r2 = await invokeLocalMcpServer(cfg, 'tools/call', { name: 'ping', arguments: {} }, { fetchImpl: mockFetch });
    expect(r2.ok).toBe(true);
    expect(initCount).toBe(2);
  });

  it('propagates errors through buildLocalMcpToolsRuntime for list_tools and call_tool on broken HTTP responses', async () => {
    let scenario: 'empty' | 'sse-notif' = 'empty';
    const mockFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'rt-err-sess' },
        });
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (scenario === 'empty') {
        return new Response('', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };

    const runtime = buildLocalMcpToolsRuntime({
      servers: [{ name: 'brokenHttp', transport: 'http', url: 'https://mcp.rt-broken.test/rpc' }],
      fetchImpl: mockFetch,
    });
    expect(runtime).not.toBeNull();

    const listEmpty = await runtime!.execute({ name: 'local_mcp', input: { server: 'brokenHttp', action: 'list_tools' } });
    expect(listEmpty?.ok).toBe(false);
    expect(listEmpty?.isError).toBe(true);
    expect(JSON.parse(listEmpty!.content)).toMatchObject({ ok: false, server: 'brokenHttp' });

    const callEmpty = await runtime!.execute({ name: 'local_mcp', input: { server: 'brokenHttp', action: 'call_tool', tool: 'run' } });
    expect(callEmpty?.ok).toBe(false);
    expect(callEmpty?.isError).toBe(true);
    expect(JSON.parse(callEmpty!.content)).toMatchObject({ ok: false, server: 'brokenHttp', tool: 'run' });

    scenario = 'sse-notif';
    const callSseNotif = await runtime!.execute({ name: 'local_mcp', input: { server: 'brokenHttp', action: 'call_tool', tool: 'run' } });
    expect(callSseNotif?.ok).toBe(false);
    expect(callSseNotif?.isError).toBe(true);
    expect(JSON.parse(callSseNotif!.content)).toMatchObject({ ok: false, server: 'brokenHttp', tool: 'run' });
  });
});
