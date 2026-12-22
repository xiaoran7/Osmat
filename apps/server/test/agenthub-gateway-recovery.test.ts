import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const gateway = 'https://gateway.example.org';
const tailnet = 'https://station.example.ts.net:3443';
const settings = {
  agentHubBaseUrl: gateway, agentHubToken: 'fixture', agentHubCookie: '',
  agentHubCfClientId: 'public-only', agentHubCfClientSecret: 'test',
};
const unreachable = () => Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });

describe('AgentHub multi-route reads', () => {
  let server: OsmatServerHandle | undefined;
  let root: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.shutdown();
    server = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function start(fetchImpl: typeof fetch) {
    root = mkdtempSync(join(tmpdir(), 'osmat-gateway-'));
    const runner = join(root, 'data', 'runner');
    mkdirSync(runner, { recursive: true });
    mkdirSync(join(root, 'ws'));
    writeFileSync(join(runner, 'identity.json'), JSON.stringify({ device_id: 'desk' }));
    writeFileSync(join(runner, 'binding.json'), JSON.stringify({
      device_id: 'desk', registered: true, gateway, preferred_gateways: [
        'http://unsafe.ts.net', 'https://other.example.org', tailnet + '?bad', tailnet + '#bad', tailnet,
      ],
    }));
    server = createOsmatServer({
      dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true, autoStartRunner: false, fetchImpl,
    });
    server.productStore.updateSettings(settings);
    return (await server.start(0)).url + '/v3/remote';
  }

  it('keeps local lists, discovery, detail and history independent of an outstanding gateway request', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const binding = { hub_session_id: 'chat', provider_session_id: 'native', workspace_path: 'ws' };
    const reads: string[] = [];
    const base = await start(async input => {
      const url = new URL(String(input));
      switch (url.pathname) {
        case '/api/status': return Response.json({ host_generation: 'gen' });
        case '/api/snapshot': return Response.json({ sessions: [binding] });
        case '/api/discover': return Response.json({ candidates: [binding], has_more: true });
        case '/api/conversation': return Response.json({ result: [{ kind: 'message', text: 'body' }] });
        case '/v3/remote/sessions':
          reads.push(url.href);
          await pending;
          return Response.json({ cursor: 19, runners: [{ runner_id: 'desk' }], sessions: [] });
        default: return Response.json({});
      }
    });
    const full = fetch(base + '/sessions');
    try {
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      const read = async (path: string) => (await fetch(base + path)).json();
      expect(await read('/sessions?osmat_local=1')).toMatchObject({
        gateway_pending: true, sessions: [{ hub_session_id: 'chat' }],
      });
      expect(await read('/runners/desk/hello?osmat_local=1')).toMatchObject({
        gateway_pending: true, hello: { discovery: { has_more: true } },
      });
      expect(await read('/sessions/desk/chat')).toMatchObject({ local_direct: true, binding });
      expect(await read('/events?runner=desk&hub=chat')).toMatchObject({ local_direct: true, events: [
        { payload: { event: { kind: 'history/snapshot' } } },
      ] });
      expect(reads).toEqual([tailnet + '/v3/remote/sessions']);
    } finally {
      release();
    }
    expect(await (await full).json()).toMatchObject({ cursor: 19, sessions: [{ hub_session_id: 'chat' }] });
  });

  it('preserves every binding on takeover, even when a cached preview of the same thread is idle', async () => {
    let state = 'idle';
    const base = await start(async input => {
      const binding = { hub_session_id: 'chat', provider_session_id: 'native', execution_state: state };
      switch (new URL(String(input)).pathname) {
        case '/api/status': return Response.json({ host_generation: 'gen' });
        case '/api/snapshot': return Response.json({ sessions: [
          binding, { ...binding, hub_session_id: 'preview', execution_state: 'idle' },
        ] });
        case '/api/discover': return Response.json({ candidates: [binding] });
        default: return Response.json({});
      }
    });
    await fetch(base + '/runners/desk/hello?osmat_local=1');
    state = 'running';
    const fresh = await (await fetch(base + '/sessions?osmat_local=live')).json();
    expect(fresh).toMatchObject({
      sessions: [
        { binding: { hub_session_id: 'chat', execution_state: 'running' } },
        { binding: { hub_session_id: 'preview', execution_state: 'idle' } },
      ],
      runners: [{ local_direct: true, hello: { discovery: { candidates: [{ execution_state: 'running' }] } } }],
    });
  });

  it('fails over SSE on connect, preserves replay headers, then probes the preferred address again', async () => {
    const calls: Array<{ origin: string; headers: Headers }> = [];
    let failed = true;
    const base = await start(async (input, init) => {
      const { origin, pathname } = new URL(String(input));
      if (!pathname.startsWith('/v3/remote/')) return new Response(null, { status: 404 });
      calls.push({ origin, headers: new Headers(init?.headers) });
      if (origin === tailnet && failed) throw unreachable();
      if (pathname.endsWith('/stream')) return new Response('id: 19\ndata: {}\n\n', {
        headers: { 'x-agenthub-replay-epoch': 'resume', 'Content-Type': 'text/event-stream' },
      });
      return Response.json({ cursor: 19, runners: [], sessions: [] });
    });
    const stream = await fetch(base + '/stream?after=18', { headers: { 'Last-Event-ID': '18' } });
    expect(stream.headers.get('x-agenthub-replay-epoch')).toBe('resume');
    expect(await stream.text()).toContain('id: 19');
    expect(calls.map(call => call.origin)).toEqual([tailnet, gateway]);
    expect(calls.every(call => call.headers.get('Last-Event-ID') === '18')).toBe(true);
    expect(calls[0]?.headers.has('CF-Access-Client-Secret')).toBe(false);
    expect(calls[1]?.headers.get('CF-Access-Client-Id')).toBe('public-only');
    await (await fetch(base + '/sessions/desk/chat')).json();
    expect(calls.at(-1)?.origin).toBe(gateway);
    failed = false;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await (await fetch(base + '/sessions')).json();
    expect(calls.at(-1)?.origin).toBe(tailnet);
    expect(server!.runnerSidecar.hasConfirmedBindingFor('https://other.example.org').routes).toEqual([]);
  });

  it('does not replay writes or forward authentication failures and redirects to another gateway', async () => {
    await start(async () => new Response(null, { status: 404 }));
    const send = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
      .mockRejectedValueOnce(unreachable());
    const client = new AgentHubGatewayClient(server!.productStore, send, () => [tailnet]);
    expect((await client.proxyJson('GET', '/v3/remote/sessions')).status).toBe(401);
    expect((await client.proxyJson('GET', '/v3/remote/sessions')).status).toBe(403);
    expect((await client.proxyJson('GET', '/v3/remote/sessions')).code).toBe('AGENTHUB_REDIRECT_BLOCKED');
    expect((await client.proxyJson('POST', '/v3/remote/runners/desk/commands', {})).status).toBe(502);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls.every(([url]) => url.startsWith(tailnet))).toBe(true);
  });
});
