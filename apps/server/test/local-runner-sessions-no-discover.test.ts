/**
 * Regression tests for fast `/api/status` + `/api/snapshot` sessions polling
 * (`local-runner-sessions-no-discover.test.ts`).
 * Verifies `GET /v3/remote/sessions` (`mode = false`, `!hasLocalRunner`) skips
 * `/api/discover` and `/api/models`, preserves `ws-*` workspace mapping,
 * isolates concurrent caller `AbortSignal`, and keeps `401`/`403`/`429` + `Retry-After`.
 * Author: Tanner
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { runnerWorkspaceId } from '../src/local-runner-merge.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

const deskIdentity = makeSyntheticRunnerIdentity();
const gateway = 'https://gateway.example.org';
const settings = {
  agentHubBaseUrl: gateway,
  agentHubToken: 'fixture-token',
  agentHubCookie: '',
  agentHubCfClientId: '',
  agentHubCfClientSecret: '',
};

function makeDirectClient(fetchImpl: typeof fetch, deviceId = 'dev_local') {
  return new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({
        running: true,
        port: 4200,
        deviceId,
        deviceName: 'Local Workstation',
        hostGeneration: 'gen-1',
      }),
      getCandidateLocalWebTokens: () => [],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
    productStore: {
      getSettings: () => ({ defaultModelId: '' }),
      listSessionSummaries: () => [],
      getActiveRun: () => undefined,
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
    fetchImpl,
  });
}

describe('fast status+snapshot sessions polling (no /api/discover)', () => {
  let server: OsmatServerHandle | undefined;
  let root = '';

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.shutdown();
    server = undefined;
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = '';
    }
  });

  async function startHttpServer(fetchImpl: typeof fetch) {
    root = mkdtempSync(join(tmpdir(), 'osmat-fast-sessions-'));
    const runnerDir = join(root, 'data', 'runner');
    mkdirSync(runnerDir, { recursive: true });
    mkdirSync(join(root, 'ws'));
    writeFileSync(join(runnerDir, 'identity.json'), JSON.stringify(deskIdentity));
    writeFileSync(
      join(runnerDir, 'binding.json'),
      JSON.stringify({ device_id: deskIdentity.device_id, registered: true, gateway }),
    );
    server = createOsmatServer({
      dataDir: join(root, 'data'),
      workspaceDir: join(root, 'ws'),
      agentHubHomeDir: join(root, 'legacy'),
      skipAdbProbe: true,
      autoStartRunner: false,
      fetchImpl,
    });
    server.productStore.updateSettings(settings);
    server.runnerSidecar.syncGatewayHint(gateway, server.productStore.getPublicSettings().agentHubAuthFingerprint);
    return (await server.start(0)).url;
  }

  it('completes N=5 GET /v3/remote/sessions polls under 50ms with 0 /api/discover calls when /api/discover stalls', async () => {
    let statusCalls = 0;
    let snapshotCalls = 0;
    let discoverCalls = 0;
    let modelsCalls = 0;
    const workPath = '/work/fast-poll';
    const expectedWsId = runnerWorkspaceId(workPath);

    const baseUrl = await startHttpServer(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v3/remote/sessions') {
        // Cloud omits the local runner (!hasLocalRunner).
        return Response.json({ ok: true, cursor: 10, runners: [], sessions: [] });
      }
      if (url.pathname === '/api/status') {
        statusCalls += 1;
        return Response.json({ result: { host_generation: 'gen-1', workspaces: [workPath] } });
      }
      if (url.pathname === '/api/snapshot') {
        snapshotCalls += 1;
        return Response.json({
          result: {
            cursor: 7,
            sessions: [{
              hub_session_id: 'hub-fast-1',
              provider: 'codex',
              provider_session_id: 'codex-fast-1',
              workspace_path: workPath,
              host_generation: 'gen-1',
              execution_state: 'idle',
              control_connected: false,
            }],
          },
        });
      }
      if (url.pathname === '/api/discover') {
        discoverCalls += 1;
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      if (url.pathname === '/api/models') {
        modelsCalls += 1;
        return Response.json({ result: {} });
      }
      return Response.json({});
    });

    const latenciesMs: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/v3/remote/sessions`);
      const body = (await res.json()) as Record<string, unknown>;
      latenciesMs.push(performance.now() - t0);

      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.local_direct).toBe(true);
      const runners = body.runners as Array<Record<string, unknown>>;
      expect(runners).toHaveLength(1);
      expect(runners[0]?.runner_id).toBe(deskIdentity.device_id);
      const hello = runners[0]?.hello as Record<string, unknown>;
      expect(hello.workspaces).toEqual([expectedWsId]);
      expect(hello.workspace_labels).toEqual({ [expectedWsId]: workPath });
      const sessions = body.sessions as Array<Record<string, unknown>>;
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.workspace_path).toBe(expectedWsId);
    }

    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length / 2)]!;
    expect(p50).toBeLessThan(50);
    expect(discoverCalls).toBe(0);
    expect(modelsCalls).toBe(0);
    // TTL cache reuses the fast session snapshot across polls within 2,000ms.
    expect(statusCalls).toBeLessThanOrEqual(2);
    expect(snapshotCalls).toBeLessThanOrEqual(2);
  });

  it('returns snapshot with verifiedStatus.hostGeneration and empty workspaces when /api/status fails', async () => {
    let discoverCalls = 0;
    const client = makeDirectClient(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/status') return new Response('unavailable', { status: 503 });
      if (path === '/api/snapshot') {
        return Response.json({
          result: {
            cursor: 3,
            sessions: [{
              hub_session_id: 'hub-1',
              provider: 'codex',
              provider_session_id: 'codex-1',
              host_generation: 'gen-1',
              execution_state: 'idle',
              control_connected: false,
            }],
          },
        });
      }
      if (path === '/api/discover') {
        discoverCalls += 1;
        return Response.json({ result: { candidates: [] } });
      }
      return Response.json({});
    });

    const res = await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [], sessions: [] }, false);
    expect(res.status).toBe(200);
    expect(discoverCalls).toBe(0);
    const runners = res.body.runners as Array<Record<string, unknown>>;
    expect(runners[0]?.host_generation).toBe('gen-1');
    const hello = runners[0]?.hello as Record<string, unknown>;
    expect(hello.workspaces).toEqual([]);
    expect(hello.workspace_labels).toEqual({});
    expect((res.body.sessions as Array<Record<string, unknown>>)).toHaveLength(1);
  });

  it('keeps /api/discover active for mode=live, mode=catalog, and /runners/:id/hello', async () => {
    let discoverCalls = 0;
    const client = makeDirectClient(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/status') {
        return Response.json({ result: { host_generation: 'gen-1', workspaces: ['/work/a'] } });
      }
      if (path === '/api/snapshot') {
        return Response.json({ result: { cursor: 1, sessions: [] } });
      }
      if (path === '/api/discover') {
        discoverCalls += 1;
        return Response.json({
          result: {
            candidates: [{ provider: 'codex', provider_session_id: 'c-1', title: 'Discovered', last_activity_at_ms: 100 }],
            available_agents: [{ id: 'codex', label: 'Codex', available: true }],
          },
        });
      }
      return Response.json({});
    });

    const liveRes = await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [], sessions: [] }, 'live');
    expect(liveRes.status).toBe(200);
    expect(discoverCalls).toBe(1);

    const catalogRes = await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [], sessions: [] }, 'catalog');
    expect(catalogRes.status).toBe(200);
    expect(discoverCalls).toBe(2);

    client.invalidateAccountCaches();
    const helloRes = await client.enrichRemoteRunnerHelloResponse('dev_local', 200, { ok: true, hello: {} }, []);
    expect(helloRes.status).toBe(200);
    expect(discoverCalls).toBe(3);
  });

  it('unblocks an aborted caller with 499 without poisoning a concurrent caller on the shared inFlight snapshot', async () => {
    let snapshotCalls = 0;
    let releaseSnapshot!: () => void;
    let snapshotStarted!: () => void;
    const started = new Promise<void>((resolve) => { snapshotStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });

    const client = makeDirectClient(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/status') {
        return Response.json({ result: { host_generation: 'gen-1', workspaces: ['/work/shared'] } });
      }
      if (path === '/api/snapshot') {
        snapshotCalls += 1;
        snapshotStarted();
        await gate;
        return Response.json({
          result: {
            cursor: 9,
            sessions: [{
              hub_session_id: 'hub-shared',
              provider: 'codex',
              provider_session_id: 'codex-shared',
              workspace_path: '/work/shared',
              host_generation: 'gen-1',
              execution_state: 'idle',
              control_connected: false,
            }],
          },
        });
      }
      return Response.json({});
    });

    const abortA = new AbortController();
    const abortB = new AbortController();
    const callA = client.enrichRemoteSessionsResponse(200, { ok: true, runners: [], sessions: [] }, false, undefined, undefined, abortA.signal);
    await started;
    const callB = client.enrichRemoteSessionsResponse(200, { ok: true, runners: [], sessions: [] }, false, undefined, undefined, abortB.signal);

    abortA.abort();
    const resA = await callA;
    expect(resA.status).toBe(499);
    expect(resA.body.code).toBe('CLIENT_ABORTED');

    releaseSnapshot();
    const resB = await callB;
    expect(resB.status).toBe(200);
    expect(resB.body.ok).toBe(true);
    expect((resB.body.sessions as Array<Record<string, unknown>>)).toHaveLength(1);
    expect(snapshotCalls).toBe(1);
  });

  it('invalidates cachedSessionSnap on authorizeWorkspaceDirect so new workspaces appear immediately', async () => {
    let workspaces = ['/work/one'];
    const client = makeDirectClient(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/status') {
        return Response.json({ result: { host_generation: 'gen-1', workspaces } });
      }
      if (path === '/api/snapshot') {
        return Response.json({ result: { cursor: 1, sessions: [] } });
      }
      if (path === '/api/authorize-workspace' && init?.method === 'POST') {
        workspaces = ['/work/one', '/work/two'];
        return Response.json({ type: 'workspace', result: runnerWorkspaceId('/work/two') });
      }
      return Response.json({});
    });

    const first = await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [], sessions: [] }, false);
    const firstHello = ((first.body.runners as Array<Record<string, unknown>>)[0]?.hello) as Record<string, unknown>;
    expect(firstHello.workspaces).toEqual([runnerWorkspaceId('/work/one')]);

    const auth = await client.authorizeWorkspaceDirect('dev_local', '/work/two');
    expect(auth).toEqual({ workspace: runnerWorkspaceId('/work/two') });

    const second = await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [], sessions: [] }, false);
    const secondHello = ((second.body.runners as Array<Record<string, unknown>>)[0]?.hello) as Record<string, unknown>;
    expect(secondHello.workspaces).toEqual([runnerWorkspaceId('/work/one'), runnerWorkspaceId('/work/two')]);
  });

  it.each([
    { status: 401, error: 'unauthorized', authError: true },
    { status: 403, error: 'forbidden', authError: true },
    { status: 429, error: 'rate_limited', authError: false, retryAfter: '12' },
  ])('preserves gateway degradation metadata and Retry-After on Cloud $status over GET /v3/remote/sessions', async ({ status, error, authError, retryAfter }) => {
    let discoverCalls = 0;
    const baseUrl = await startHttpServer(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/v3/remote/sessions') {
        return new Response(JSON.stringify({ ok: false, error }), {
          status,
          headers: {
            'content-type': 'application/json',
            ...(retryAfter ? { 'retry-after': retryAfter } : {}),
          },
        });
      }
      if (url.pathname === '/api/status') {
        return Response.json({ result: { host_generation: 'gen-1', workspaces: ['/work/proj'] } });
      }
      if (url.pathname === '/api/snapshot') {
        return Response.json({ result: { cursor: 4, sessions: [] } });
      }
      if (url.pathname === '/api/discover') {
        discoverCalls += 1;
        return Response.json({ result: { candidates: [] } });
      }
      return Response.json({});
    });

    const res = await fetch(`${baseUrl}/v3/remote/sessions`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(discoverCalls).toBe(0);
    expect(body).toMatchObject({
      ok: true,
      local_direct: true,
      gateway_unavailable: true,
      gateway_status: status,
      gateway_error: error,
      gateway_auth_error: authError,
    });
    if (retryAfter) {
      expect(res.headers.get('retry-after')).toBe(retryAfter);
      expect(body.gateway_retry_after_ms).toBe(12_000);
    }
  });
});
