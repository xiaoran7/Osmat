/**
 * Regression suite for Osmat v2.7.5 — Local-First 100x Sync Speedup:
 * 1) `fetchLocalSessionDetailFallback` and `fetchLocalConversationSnapshotFallback` read ONLY
 *    lightweight `/api/snapshot` (never slow `/api/discover`) and preserve instant <20ms local sync.
 * 2) `fetchLiveSnapshot()` deduplicates & caches within 2s TTL so concurrent polls never fan out.
 * 3) `routes-agenthub-v3.ts` resolves local-runner detail & `after=0` events LOCAL-FIRST before
 *    touching the Cloud relay.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('Osmat v2.7.5 — Local-First Sync & Snapshot Cache', () => {
  const rawServers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (rawServers.length > 0) {
      const srv = rawServers.pop()!;
      await new Promise<void>((done) => srv.close(() => done()));
    }
  });

  it('does not forward an already dispatched create to the cloud when its local reply is lost', async () => {
    let creates = 0;
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port: 4200, deviceId: 'runner', hostGeneration: 'gen' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (url) => {
        if (String(url).endsWith('/api/execute')) {
          creates++;
          throw new Error('response lost');
        }
        return Response.json({});
      },
    });
    const result = await client.executeCommandDirect('runner', { command: { action: 'connect', mode: 'create' } });
    expect(creates).toBe(1);
    expect(result).toMatchObject({ handled: true, status: 502, body: { error: 'command_outcome_unknown' } });
  });

  it('serves local session detail via lightweight /api/snapshot without calling slow /api/discover', async () => {
    const runnerId = 'runner_local_fast';
    const providerSessionId = 'claude_abcd0103-1234-4000-8000-000000000012';
    let discoverCalls = 0;
    let snapshotCalls = 0;

    const mockRunner = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/config') {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ remote_runner_id: runnerId, remote_device_name: 'demo-pc' }));
        return;
      }
      if (url.pathname === '/api/discover') {
        discoverCalls += 1;
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify({ result: [] }));
        return;
      }
      if (url.pathname === '/api/snapshot') {
        snapshotCalls += 1;
        res.writeHead(200, JSON_HEADERS);
        res.end(
          JSON.stringify({
            cursor: 42,
            sessions: [
              {
                hub_session_id: 'hub_claude_1',
                provider_session_id: providerSessionId,
                title: 'Historical Claude Session',
                agent: 'claude_code',
                workspace_path: 'D:/Demospace',
                execution_state: 'idle',
                resumable: true,
                control_connected: false,
                last_activity_at_ms: 1733422705000,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'not_found' }));
    });
    rawServers.push(mockRunner);
    await new Promise<void>((done) => mockRunner.listen(0, '127.0.0.1', () => done()));
    const port = (mockRunner.address() as AddressInfo).port;

    const mockSidecar = {
      getStatus: async () => ({
        running: true,
        port,
        deviceId: runnerId,
        hostGeneration: 'gen-v275',
        available: true,
        installed: true,
        online: true,
      }),
      getCandidateLocalWebTokens: () => ['tok-v275'],
    } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'];
    const mockProductStore = {} as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'];

    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: mockSidecar,
      productStore: mockProductStore,
    });

    const detail = await client.fetchLocalSessionDetailFallback(runnerId, 'hub_claude_1');
    expect(detail.handled).toBe(true);
    expect(detail.status).toBe(200);
    expect((detail.body.binding as Record<string, unknown>)?.execution_state).toBe('idle');
    expect(snapshotCalls).toBeGreaterThanOrEqual(1);
    expect(discoverCalls).toBe(0);
    const slim = await client.enrichRemoteSessionsResponse(200, {
      ok: true, runners: [{ runner_id: runnerId, online: true }], sessions: [],
    });
    expect(slim.body).toMatchObject({
      local_direct: true, sessions: [{ hub_session_id: 'hub_claude_1', execution_state: 'idle' }],
    });
    expect(discoverCalls).toBe(0);

    // Concurrent fetchLiveSnapshot calls share one in-flight request + 2s TTL cache
    const [a, b] = await Promise.all([client.fetchLiveSnapshot(), client.fetchLiveSnapshot()]);
    expect(a?.runnerId).toBe(runnerId);
    expect(b?.runnerId).toBe(runnerId);
    expect(discoverCalls).toBe(1);
    const c = await client.fetchLiveSnapshot();
    expect(c?.runnerId).toBe(runnerId);
    expect(discoverCalls).toBe(1);
  });

  it('wires local-first lookup ahead of cloud relay in routes-agenthub-v3.ts for detail & events', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/routes-agenthub-v3.ts'), 'utf8');
    // Session detail route checks localDirect.matchesLocalRunnerId before calling cloud proxyJson
    const detailBlockStart = src.indexOf("const detailMatch = method === 'GET' ? /^\\/v3\\/remote\\/sessions\\/([^/]+)\\/([^/]+)$/");
    const detailBlockEnd = src.indexOf("if (method === 'GET' && safePath === '/v3/remote/events'", detailBlockStart);
    expect(detailBlockStart).toBeGreaterThan(0);
    expect(detailBlockEnd).toBeGreaterThan(detailBlockStart);
    const detailBlock = src.slice(detailBlockStart, detailBlockEnd);
    const localIdx = detailBlock.indexOf('matchesLocalRunnerId');
    const relayIdx = detailBlock.indexOf('proxyJson(');
    expect(localIdx).toBeGreaterThan(0);
    expect(relayIdx).toBeGreaterThan(localIdx);

    // Events route checks localDirect.matchesLocalRunnerId ahead of cloud proxyJson
    const eventsEnd = src.indexOf("if (method === 'GET' || method === 'DELETE')", detailBlockEnd);
    expect(eventsEnd).toBeGreaterThan(detailBlockEnd);
    const eventsBlock = src.slice(detailBlockEnd, eventsEnd);
    const evLocalIdx = eventsBlock.indexOf('matchesLocalRunnerId');
    const evRelayIdx = eventsBlock.indexOf('proxyJson(');
    expect(evLocalIdx).toBeGreaterThan(0);
    expect(evRelayIdx).toBeGreaterThan(evLocalIdx);
  });

  it('maps host_generation_mismatch to 409 and preserves indeterminate receipts with cache invalidation', async () => {
    let snapshotCalls = 0;
    let mode: 'error_mismatch' | 'receipt_mismatch' | 'indeterminate' = 'error_mismatch';
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port: 4200, deviceId: 'runner', hostGeneration: 'gen-1' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/') return new Response('', { status: 200, headers: { 'x-agenthub-csrf': '0123456789abcdef0123456789abcdef' } });
        if (path === '/api/snapshot') {
          snapshotCalls += 1;
          return Response.json({ cursor: snapshotCalls, sessions: [{ hub_session_id: 'hub-1', execution_state: 'idle' }] });
        }
        if (path === '/api/execute') {
          if (mode === 'error_mismatch') {
            return Response.json({ type: 'error', result: { code: 'host_generation_mismatch' } });
          }
          if (mode === 'receipt_mismatch') {
            return Response.json({ result: { status: 'rejected', code: 'host_generation_mismatch', hub_session_id: 'hub-1' } });
          }
          return Response.json({
            result: { client_cmd_id: 'cmd-1', hub_session_id: 'hub-1', status: 'indeterminate', code: 'transport_lost' },
          });
        }
        return Response.json({}, { status: 404 });
      },
    });

    const errMismatch = await client.executeCommandDirect('runner', { hub_session_id: 'hub-1', command: { action: 'send' } });
    expect(errMismatch).toMatchObject({ handled: true, status: 409, body: { ok: false, error: 'host_generation_mismatch' } });

    mode = 'receipt_mismatch';
    const receiptMismatch = await client.executeCommandDirect('runner', { hub_session_id: 'hub-1', command: { action: 'send' } });
    expect(receiptMismatch).toMatchObject({ handled: true, status: 409, body: { ok: false, error: 'host_generation_mismatch' } });

    // Prime snapshot cache via enrichRemoteSessionsResponse, then execute indeterminate command.
    await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [{ runner_id: 'runner', online: true }], sessions: [] });
    expect(snapshotCalls).toBe(1);

    mode = 'indeterminate';
    const indeterminate = await client.executeCommandDirect('runner', { hub_session_id: 'hub-1', command: { action: 'release_control' } });
    expect(indeterminate).toMatchObject({
      handled: true,
      status: 200,
      body: {
        local_direct: true,
        runner_id: 'runner',
        hub_session_id: 'hub-1',
        receipt: { client_cmd_id: 'cmd-1', status: 'indeterminate', code: 'transport_lost' },
      },
    });

    // Snapshot cache must be invalidated by indeterminate receipt.
    await client.enrichRemoteSessionsResponse(200, { ok: true, runners: [{ runner_id: 'runner', online: true }], sessions: [] });
    expect(snapshotCalls).toBe(2);
  });

  it('bypasses the 2s snapshot cache in fetchLocalSessionDetailFallback during releasing_control polls without calling /api/discover', async () => {
    let snapshotCalls = 0;
    let discoverCalls = 0;
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port: 4200, deviceId: 'runner', hostGeneration: 'gen-1' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {} as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/api/discover') {
          discoverCalls += 1;
          return Response.json({ result: { candidates: [] } });
        }
        if (path === '/api/snapshot') {
          snapshotCalls += 1;
          const state = snapshotCalls === 1 ? 'releasing_control' : 'unknown';
          return Response.json({
            cursor: snapshotCalls,
            sessions: [{ hub_session_id: 'hub-1', provider: 'codex', execution_state: state, control_connected: false }],
          });
        }
        return Response.json({}, { status: 404 });
      },
    });

    const first = await client.fetchLocalSessionDetailFallback('runner', 'hub-1');
    const second = await client.fetchLocalSessionDetailFallback('runner', 'hub-1');
    expect((first.body.binding as Record<string, unknown>)?.execution_state).toBe('releasing_control');
    expect((second.body.binding as Record<string, unknown>)?.execution_state).toBe('unknown');
    expect(snapshotCalls).toBe(2);
    expect(discoverCalls).toBe(0);
  });
});
