/**
 * Behavioral regression tests for:
 * 1. Fail-closed `503 runner_offline` isolation of synthetic `local-osmat-runner` across
 *    `read_session`, `cancel_session`/`interrupt`, and `dispatch_session` (offline & mid-flight drop).
 * 2. Strict `public` vs `tailnet` URL scope separation and RFC 4193 IPv6 ULA / Tailscale IPv6 support
 *    in `sanitizeRemoteControlUrl` and `CrossDeviceBridge.resolveRunnerRemoteControlSession`.
 * Author: Tanner
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { CrossDeviceBridge, sanitizeRemoteControlUrl } from '../src/cross-device-bridge.js';
import { executePcControlAction } from '../src/cross-device-pc-actions.js';
import type { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { LOCAL_UNBOUND_RUNNER_ID } from '../src/local-runner-protocol.js';

function makeAgentHubClientSpy(
  handler?: (method: string, path: string, body?: unknown) => Promise<{ ok: boolean; status: number; code?: string; body: Record<string, unknown> }>,
) {
  const proxyJson = vi.fn(
    handler ??
      (async () => ({
        ok: false,
        status: 503,
        code: 'AGENTHUB_NOT_CONFIGURED',
        body: { ok: false, error: 'AGENTHUB_NOT_CONFIGURED', message: 'Should not reach Cloud Gateway' },
      })),
  );
  const client = {
    getStatusSummary: () => ({ configured: true, hasAuth: true }),
    proxyJson,
  } as unknown as AgentHubGatewayClient;
  return { client, proxyJson };
}

const SYNTHETIC_WORKSPACE_ID = 'ws-demo-0123456789abcdef';

function makeOnlineLocalCatalog(runnerId = LOCAL_UNBOUND_RUNNER_ID) {
  return {
    status: 200,
    body: {
      local_cursor: 7,
      runners: [
        {
          runner_id: runnerId,
          online: true,
          hello: {
            device_name: 'Local Workstation',
            host_generation: 'gen-local-1',
            workspaces: [SYNTHETIC_WORKSPACE_ID],
            workspace_labels: { [SYNTHETIC_WORKSPACE_ID]: '/tmp/demo' },
            available_agents: [{ id: 'osmat', available: true, launchable: true }],
          },
        },
      ],
    },
  };
}

describe('synthetic local-osmat-runner fail-closed guards in cross-device-pc-actions', () => {
  it('returns 503 runner_offline with zero Cloud proxyJson calls when local-osmat-runner is offline', async () => {
    const { client, proxyJson } = makeAgentHubClientSpy();
    const offlineDirect = {
      matchesLocalRunnerId: vi.fn(async () => false),
      readSessionDirect: vi.fn(async () => ({ handled: false, status: 503, body: {} })),
      executeCommandDirect: vi.fn(async () => ({ handled: false, status: 503, body: {} })),
      enrichRemoteSessionsResponse: vi.fn(async () => ({ status: 503, body: {} })),
    } as unknown as LocalOsmatRunnerDirectClient;

    for (const localRunnerDirect of [undefined, offlineDirect]) {
      const readRes = await executePcControlAction({
        agentHubClient: client,
        localRunnerDirect,
        resolveRemoteControl: vi.fn(),
        input: { action: 'read_session', runnerId: LOCAL_UNBOUND_RUNNER_ID, hubSessionId: 'hub-1', after: 0 },
      });
      expect(readRes).toEqual({
        ok: false,
        code: 'runner_offline',
        error: 'runner_offline',
        status: 503,
        message: 'Local osmat-runner is offline.',
        data: {
          status: 503,
          code: 'runner_offline',
          error: 'runner_offline',
          message: 'Local osmat-runner is offline.',
        },
      });

      const cancelRes = await executePcControlAction({
        agentHubClient: client,
        localRunnerDirect,
        resolveRemoteControl: vi.fn(),
        input: { action: 'cancel_session', runnerId: LOCAL_UNBOUND_RUNNER_ID, hubSessionId: 'hub-1' },
      });
      expect(cancelRes).toEqual({
        ok: false,
        code: 'runner_offline',
        error: 'runner_offline',
        status: 503,
        message: 'Local osmat-runner is offline.',
      });

      const dispatchRes = await executePcControlAction({
        agentHubClient: client,
        localRunnerDirect,
        resolveRemoteControl: vi.fn(),
        input: {
          action: 'dispatch_session',
          runnerId: LOCAL_UNBOUND_RUNNER_ID,
          prompt: 'hello',
          workspacePath: SYNTHETIC_WORKSPACE_ID,
        },
      });
      expect(dispatchRes).toEqual({
        ok: false,
        code: 'runner_offline',
        error: 'runner_offline',
        status: 503,
        message: 'Local osmat-runner is offline.',
      });
    }

    expect(proxyJson).not.toHaveBeenCalled();
  });

  it('returns 503 runner_offline with zero Cloud proxyJson calls when local-osmat-runner drops mid-flight', async () => {
    const { client, proxyJson } = makeAgentHubClientSpy();
    const droppingDirect = {
      matchesLocalRunnerId: vi.fn(async (id: string) => id === LOCAL_UNBOUND_RUNNER_ID),
      enrichRemoteSessionsResponse: vi.fn(async () => makeOnlineLocalCatalog()),
      readSessionDirect: vi.fn(async () => ({ handled: false, status: 503, body: {} })),
      executeCommandDirect: vi.fn(async () => ({ handled: false, status: 503, body: {} })),
    } as unknown as LocalOsmatRunnerDirectClient;

    const readRes = await executePcControlAction({
      agentHubClient: client,
      localRunnerDirect: droppingDirect,
      resolveRemoteControl: vi.fn(),
      input: { action: 'read_session', runnerId: LOCAL_UNBOUND_RUNNER_ID, hubSessionId: 'hub-2', after: 0 },
    });
    expect(readRes).toMatchObject({
      ok: false,
      code: 'runner_offline',
      error: 'runner_offline',
      status: 503,
      message: 'Local osmat-runner is offline.',
      data: { status: 503, code: 'runner_offline', error: 'runner_offline', message: 'Local osmat-runner is offline.' },
    });

    const cancelRes = await executePcControlAction({
      agentHubClient: client,
      localRunnerDirect: droppingDirect,
      resolveRemoteControl: vi.fn(),
      input: { action: 'cancel_session', runnerId: LOCAL_UNBOUND_RUNNER_ID, hubSessionId: 'hub-2' },
    });
    expect(cancelRes).toEqual({
      ok: false,
      code: 'runner_offline',
      error: 'runner_offline',
      status: 503,
      message: 'Local osmat-runner is offline.',
    });

    const dispatchExistingRes = await executePcControlAction({
      agentHubClient: client,
      localRunnerDirect: droppingDirect,
      resolveRemoteControl: vi.fn(),
      input: {
        action: 'dispatch_session',
        runnerId: LOCAL_UNBOUND_RUNNER_ID,
        hubSessionId: 'hub-2',
        prompt: 'follow up',
      },
    });
    expect(dispatchExistingRes).toEqual({
      ok: false,
      code: 'runner_offline',
      error: 'runner_offline',
      status: 503,
      message: 'Local osmat-runner is offline.',
    });

    const dispatchNewRes = await executePcControlAction({
      agentHubClient: client,
      localRunnerDirect: droppingDirect,
      resolveRemoteControl: vi.fn(),
      input: {
        action: 'dispatch_session',
        runnerId: LOCAL_UNBOUND_RUNNER_ID,
        workspacePath: SYNTHETIC_WORKSPACE_ID,
        prompt: 'create task',
      },
    });
    expect(dispatchNewRes).toEqual({
      ok: false,
      code: 'runner_offline',
      error: 'runner_offline',
      status: 503,
      message: 'Local osmat-runner is offline.',
    });

    expect(proxyJson).not.toHaveBeenCalled();
  });

  it('preserves 499 CLIENT_ABORTED before synthetic runner handling, online local direct routing, and real Cloud runner routing', async () => {
    const controller = new AbortController();
    controller.abort();
    const { client: abortClient, proxyJson: abortProxy } = makeAgentHubClientSpy();

    for (const input of [
      { action: 'read_session', runnerId: LOCAL_UNBOUND_RUNNER_ID, hubSessionId: 'hub-1', after: 0 },
      { action: 'cancel_session', runnerId: LOCAL_UNBOUND_RUNNER_ID, hubSessionId: 'hub-1' },
      { action: 'dispatch_session', runnerId: LOCAL_UNBOUND_RUNNER_ID, prompt: 'hi' },
    ]) {
      const res = await executePcControlAction({
        agentHubClient: abortClient,
        resolveRemoteControl: vi.fn(),
        input,
        signal: controller.signal,
      });
      expect(res).toMatchObject({ ok: false, code: 'CLIENT_ABORTED', status: 499 });
    }
    expect(abortProxy).not.toHaveBeenCalled();

    // Online local-osmat-runner still routes directly without Cloud calls
    const onlineDirect = {
      matchesLocalRunnerId: vi.fn(async (id: string) => id === LOCAL_UNBOUND_RUNNER_ID),
      enrichRemoteSessionsResponse: vi.fn(async () => makeOnlineLocalCatalog()),
      executeCommandDirect: vi.fn(async () => ({ handled: true, status: 200, body: { ok: true } })),
    } as unknown as LocalOsmatRunnerDirectClient;
    const onlineRes = await executePcControlAction({
      agentHubClient: abortClient,
      localRunnerDirect: onlineDirect,
      resolveRemoteControl: vi.fn(),
      input: { action: 'cancel_session', runnerId: LOCAL_UNBOUND_RUNNER_ID, hubSessionId: 'hub-1' },
    });
    expect(onlineRes).toMatchObject({ ok: true, data: { runnerId: LOCAL_UNBOUND_RUNNER_ID, status: 'accepted', local: true } });
    expect(abortProxy).not.toHaveBeenCalled();

    // Real bound Cloud runner still routes to Cloud Gateway
    const cloudCalls: string[] = [];
    const { client: cloudClient } = makeAgentHubClientSpy(async (method, path) => {
      cloudCalls.push(`${method} ${path}`);
      if (path === '/v3/remote/sessions') {
        return {
          ok: true,
          status: 200,
          body: {
            cursor: 12,
            runners: [{ runner_id: 'dev-cloud-9', online: true, hello: { host_generation: 'gen-cloud-9', workspaces: ['ws-1'] } }],
          },
        };
      }
      return { ok: true, status: 200, body: { ok: true, receipt: { status: 'accepted' } } };
    });
    const cloudRes = await executePcControlAction({
      agentHubClient: cloudClient,
      resolveRemoteControl: vi.fn(),
      input: { action: 'cancel_session', runnerId: 'dev-cloud-9', hubSessionId: 'hub-9' },
    });
    expect(cloudRes).toMatchObject({ ok: true, data: { runnerId: 'dev-cloud-9', status: 'accepted', cursor: 12 } });
    expect(cloudCalls).toEqual([
      'GET /v3/remote/sessions',
      'POST /v3/remote/runners/dev-cloud-9/commands',
    ]);
  });
});

describe('remote control URL scope separation and IPv6 ULA / Tailscale IPv6 support', () => {
  it('rejects loopback, RFC 1918 LAN, CGNAT, *.ts.net, and IPv6 ULA hosts in public scope', () => {
    const rejectedPublicUrls = [
      'https://127.0.0.1:8443',
      'https://localhost:8443',
      'https://[::1]:8443',
      'https://10.0.0.15:8443',
      'https://172.16.4.2:8443',
      'https://192.168.1.25:8443',
      'https://100.64.0.9:8443',
      'https://workstation.example.ts.net',
      'https://[fd7a:115c:a1e0::1]:8443',
      'https://[fc00::1]:8443',
      'https://[fd12:3456:789a::1]:8443',
    ];

    for (const url of rejectedPublicUrls) {
      expect(sanitizeRemoteControlUrl(url, 'coord', 'public'), `coord ${url}`).toEqual({ isTailnet: false, normalized: '' });
      expect(sanitizeRemoteControlUrl(url, 'relay', 'public'), `relay ${url}`).toEqual({ isTailnet: false, normalized: '' });
    }

    expect(sanitizeRemoteControlUrl('https://coord.example.com:8443/', 'coord', 'public')).toEqual({
      isTailnet: false,
      normalized: 'https://coord.example.com:8443',
    });
    expect(sanitizeRemoteControlUrl('wss://relay.example.com:8443/', 'relay', 'public')).toEqual({
      isTailnet: false,
      normalized: 'wss://relay.example.com:8443',
    });
  });

  it('accepts Tailscale IPv6 (fd7a:115c:a1e0::/48) and RFC 4193 IPv6 ULA (fc00::/7) in tailnet scope and rejects public/malformed IPv6', () => {
    expect(sanitizeRemoteControlUrl('http://[fd7a:115c:a1e0::1]:8787/', 'coord', 'tailnet')).toEqual({
      isTailnet: true,
      normalized: 'http://[fd7a:115c:a1e0::1]:8787',
    });
    expect(sanitizeRemoteControlUrl('ws://[fd7a:115c:a1e0::1]:8788/', 'relay', 'tailnet')).toEqual({
      isTailnet: true,
      normalized: 'ws://[fd7a:115c:a1e0::1]:8788',
    });
    expect(sanitizeRemoteControlUrl('http://[fc00::42]:8787/', 'coord', 'tailnet')).toEqual({
      isTailnet: true,
      normalized: 'http://[fc00::42]:8787',
    });
    expect(sanitizeRemoteControlUrl('wss://[fd12:3456:789a::1]:8788/', 'relay', 'tailnet')).toEqual({
      isTailnet: true,
      normalized: 'wss://[fd12:3456:789a::1]:8788',
    });

    const rejectedTailnetIpv6 = [
      'http://[2001:db8::1]:8787',
      'https://[2606:4700:4700::1111]:8787',
      'http://[fe80::1]:8787',
      'http://[fc0::1]:8787',
      'http://[fd7a:115c:a1e0::1:8787',
      'http://[fd7a:115c:a1e0::zzzz]:8787',
      'http://fd7a:115c:a1e0::1]:8787',
    ];
    for (const url of rejectedTailnetIpv6) {
      expect(sanitizeRemoteControlUrl(url, 'coord', 'tailnet'), `tailnet ${url}`).toEqual({
        isTailnet: false,
        normalized: '',
      });
    }
  });

  it('enforces public/tailnet scopes and routes unscoped IPv6 ULA URLs in resolveRunnerRemoteControlSession', async () => {
    const { client: scopedClient } = makeAgentHubClientSpy(async () => ({
      ok: true,
      status: 200,
      body: {
        device_code: '123456789',
        tailnet_coord_url: 'http://[fd7a:115c:a1e0::1]:8787',
        tailnet_relay_url: 'ws://[fd12:3456:789a::1]:8788',
        public_coord_url: 'https://192.168.1.25:8443',
        public_relay_url: 'wss://workstation.example.ts.net:8443',
        host_running: true,
      },
    }));
    const scopedBridge = new CrossDeviceBridge(scopedClient, undefined, undefined, null);
    const scopedPlan = await scopedBridge.resolveRunnerRemoteControlSession({ runnerId: 'dev-cloud-1' });
    expect(scopedPlan).toMatchObject({
      ok: true,
      tailnetCoordUrl: 'http://[fd7a:115c:a1e0::1]:8787',
      tailnetRelayUrl: 'ws://[fd12:3456:789a::1]:8788',
      publicCoordUrl: '',
      publicRelayUrl: '',
    });

    // Unscoped generic coord_url / relay_url with IPv6 ULA routes to tailnetCoordUrl / tailnetRelayUrl
    const { client: genericClient } = makeAgentHubClientSpy(async () => ({
      ok: true,
      status: 200,
      body: {
        device_code: '987654321',
        coord_url: 'http://[fc00::99]:8787',
        relay_url: 'ws://[fd7a:115c:a1e0::99]:8788',
      },
    }));
    const genericBridge = new CrossDeviceBridge(genericClient, undefined, undefined, null);
    const genericPlan = await genericBridge.resolveRunnerRemoteControlSession({ runnerId: 'dev-cloud-2' });
    expect(genericPlan).toMatchObject({
      ok: true,
      tailnetCoordUrl: 'http://[fc00::99]:8787',
      tailnetRelayUrl: 'ws://[fd7a:115c:a1e0::99]:8788',
      publicCoordUrl: '',
      publicRelayUrl: '',
    });
  });
});
