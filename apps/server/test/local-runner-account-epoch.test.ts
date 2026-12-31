/**
 * Epoch-Scoped Local Runner Cache Isolation & Route Invalidation Tests (`local-runner-account-epoch.test.ts`).
 * Verifies:
 * 1. In-flight Account A `enrichRemoteSessionsResponse` / `enrichRemoteRunnerHelloResponse` completing
 *    after `invalidateAccountCaches()` never poisons Account B's `cachedPathToWsId` (20 iterations).
 * 2. In-flight Account A `readSessionDirect` streaming delta and `reset: true` completing after
 *    `invalidateAccountCaches()` never leaks deltas into Account B's `replyDeltaCache` or invalidates
 *    Account B's cached snapshots (20 iterations).
 * 3. `POST /v1/agenthub/logout` and `POST /v1/desktop/osmat-runner/migrate-legacy` invalidate both
 *    `runnerSidecar` and `localRunnerDirect` status caches.
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import type { ProductStore } from '../src/product-store.js';
import { handleEmbeddedAgentHubRoute, type AgentHubRouteContext } from '../src/routes-agenthub-v3.js';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeStubSidecar() {
  return {
    getStatus: async () => ({
      running: true,
      port: 4200,
      deviceId: 'runner-1',
      deviceName: 'PC',
      hostGeneration: 'gen-1',
    }),
    getCandidateLocalWebTokens: () => ['tok-1'],
    invalidateStatusCache: vi.fn(),
  } as unknown as AgentHubRunnerSidecarManager;
}

function makeStubStore() {
  return {
    getSettings: () => ({ defaultModelId: '' }),
    listSessionSummaries: () => [],
    getActiveRun: () => undefined,
  } as unknown as ProductStore;
}

describe('LocalRunnerAccountEpoch cross-account concurrency isolation', () => {
  it('prevents workspace ID poisoning across 20 concurrent account switches (sessions + hello)', async () => {
    const wsA = 'ws-aaaa-0123456789abcdef';
    const wsB = 'ws-bbbb-fedcba9876543210';

    for (let i = 0; i < 20; i += 1) {
      let gate = createDeferred<void>();
      let blockSnap = true;
      const client = new LocalOsmatRunnerDirectClient({
        runnerSidecar: makeStubSidecar(),
        productStore: makeStubStore(),
        fetchImpl: async (input) => {
          const path = new URL(String(input)).pathname;
          if (path === '/api/snapshot') {
            if (blockSnap) await gate.promise;
            return Response.json({
              ok: true,
              result: {
                cursor: 10,
                sessions: [{ hub_session_id: 'hub-1', workspace_path: '/repo/shared', agent: 'codex' }],
                pending_approvals: [],
                pending_questions: [],
              },
            });
          }
          if (path === '/api/status') {
            return Response.json({
              ok: true,
              result: { host_generation: 'gen-1', workspaces: ['/repo/shared'] },
            });
          }
          if (path === '/api/discover') {
            return Response.json({
              ok: true,
              result: {
                workspaces: ['/repo/shared'],
                candidates: [{ provider: 'codex', provider_session_id: 'cand-1', workspace_path: '/repo/shared' }],
                has_more: false,
                truncated: false,
              },
            });
          }
          return Response.json({ ok: true, result: {} });
        },
      });

      // Account A in-flight sessions enrichment + hello enrichment
      const pendingSessionsA = client.enrichRemoteSessionsResponse(200, {
        ok: true,
        cursor: 1,
        runners: [
          {
            runner_id: 'runner-1',
            online: true,
            hello: { workspaces: [wsA], workspace_labels: { [wsA]: '/repo/shared' } },
          },
        ],
        sessions: [],
      });
      const pendingHelloA = client.enrichRemoteRunnerHelloResponse(
        'runner-1',
        200,
        {
          ok: true,
          hello: {
            workspaces: [wsA],
            workspace_labels: { [wsA]: '/repo/shared' },
            discovery: { candidates: [] },
          },
        },
        [],
      );

      await Promise.resolve();
      // Account switch A -> B while both Account A calls are awaiting local runner
      client.invalidateAccountCaches();

      // Account B caches its own workspace ID mapping
      blockSnap = false;
      const resBSeed = await client.enrichRemoteSessionsResponse(200, {
        ok: true,
        cursor: 2,
        runners: [
          {
            runner_id: 'runner-1',
            online: true,
            hello: { workspaces: [wsB], workspace_labels: { [wsB]: '/repo/shared' } },
          },
        ],
        sessions: [],
      });
      expect(JSON.stringify(resBSeed.body)).toContain(wsB);

      // Now release stale Account A promises
      gate.resolve();
      await Promise.all([pendingSessionsA, pendingHelloA]);

      // Account B's subsequent local-only enrichment must retain wsB and never see wsA
      const resBAfter = await client.enrichRemoteSessionsResponse(503, {}, true);
      const serialized = JSON.stringify(resBAfter.body);
      expect(serialized).not.toContain(wsA);
      expect(serialized).toContain(wsB);
    }
  });

  it('prevents reply delta leakage and stale reset invalidation across 20 concurrent account switches', async () => {
    for (let i = 0; i < 20; i += 1) {
      const gate = createDeferred<void>();
      let callCount = 0;
      let snapCalls = 0;

      const client = new LocalOsmatRunnerDirectClient({
        runnerSidecar: makeStubSidecar(),
        productStore: makeStubStore(),
        fetchImpl: async (input) => {
          const path = new URL(String(input)).pathname;
          if (path === '/api/snapshot') {
            snapCalls += 1;
            return Response.json({
              ok: true,
              result: {
                cursor: 10,
                sessions: [{ hub_session_id: 'hub-1', workspace_path: '/repo/shared', agent: 'codex' }],
                pending_approvals: [],
                pending_questions: [],
              },
            });
          }
          if (path === '/api/status') {
            return Response.json({ ok: true, result: { host_generation: 'gen-1', workspaces: ['/repo/shared'] } });
          }
          if (path === '/api/discover') {
            return Response.json({ ok: true, result: { workspaces: ['/repo/shared'], candidates: [] } });
          }
          if (path === '/api/events') {
            callCount += 1;
            if (callCount === 1) {
              // Account A in-flight read returning a streaming delta + snapshot_required reset
              await gate.promise;
              return Response.json({
                ok: true,
                result: {
                  cursor: 5,
                  snapshot_required: true,
                  events: [
                    {
                      cursor: 5,
                      payload: {
                        type: 'event',
                        event: {
                          kind: 'item/agentMessage/delta',
                          hub_session_id: 'hub-1',
                          raw: { params: { itemId: 'item-1', delta: 'SECRET_A:' } },
                        },
                      },
                    },
                  ],
                },
              });
            }
            // Account B read receiving item/completed with same itemId and prefix
            return Response.json({
              ok: true,
              result: {
                cursor: 6,
                events: [
                  {
                    cursor: 6,
                    payload: {
                      type: 'event',
                      event: {
                        kind: 'item/completed',
                        hub_session_id: 'hub-1',
                        raw: {
                          params: {
                            item: { id: 'item-1', type: 'agentMessage', text: 'SECRET_A:account-b-full' },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            });
          }
          return Response.json({ ok: true, result: {} });
        },
      });

      // Start Account A read
      const readA = client.readSessionDirect('runner-1', 'hub-1', 0);
      await Promise.resolve();

      // Switch account A -> B and warm Account B's live snapshot cache
      client.invalidateAccountCaches();
      await client.fetchLiveSnapshot();
      const snapCallsAfterWarmB = snapCalls;

      // Release Account A's stale read (which carries delta + reset: true)
      gate.resolve();
      await readA;

      // Account B's live snapshot cache must NOT be invalidated by Account A's stale reset
      await client.fetchLiveSnapshot();
      expect(snapCalls).toBe(snapCallsAfterWarmB);

      // Account B's readSessionDirect must NOT strip prefix from Account A's leaked delta cache
      const readB = await client.readSessionDirect('runner-1', 'hub-1', 5);
      expect(readB.status).toBe(200);
      const replies = (readB.body.replies as Array<{ text: string }>) ?? [];
      expect(replies).toHaveLength(1);
      expect(replies[0]?.text).toBe('SECRET_A:account-b-full');
    }
  });
});

describe('AgentHub v3 route runner status cache invalidation', () => {
  function createMockRes() {
    let statusCode = 0;
    let bodyText = '';
    const res = {
      writableEnded: false,
      destroyed: false,
      writeHead: (code: number) => {
        statusCode = code;
      },
      end: (chunk?: string) => {
        if (chunk) bodyText += chunk;
        res.writableEnded = true;
      },
    } as unknown as ServerResponse;
    return { res, getStatus: () => statusCode, getJson: () => JSON.parse(bodyText) as Record<string, unknown> };
  }

  it('invalidates both sidecar and localRunnerDirect caches on logout and migrate-legacy', async () => {
    const invalidateStatusCache = vi.fn();
    const invalidateAccountCaches = vi.fn();
    const invalidateRunnerStatusCache = vi.fn();
    const logout = vi.fn();
    const getStatus = vi.fn(async () => ({ running: true, port: 4200, hostGeneration: 'gen-2' }));
    const migrateLegacyConfig = vi.fn(() => ({ ok: true, migratedFiles: ['binding.json'] }));

    const ctx = {
      agentHubClient: { logout },
      runnerSidecar: { invalidateStatusCache, getStatus, migrateLegacyConfig },
      localRunnerDirect: { invalidateAccountCaches, invalidateRunnerStatusCache },
    } as unknown as AgentHubRouteContext;

    const logoutRes = createMockRes();
    const handledLogout = await handleEmbeddedAgentHubRoute(
      { method: 'POST' } as IncomingMessage,
      logoutRes.res,
      new URL('http://127.0.0.1/v1/agenthub/logout'),
      ctx,
    );
    expect(handledLogout).toBe(true);
    expect(logoutRes.getStatus()).toBe(200);
    expect(logout).toHaveBeenCalledTimes(1);
    expect(invalidateAccountCaches).toHaveBeenCalledTimes(1);
    expect(invalidateStatusCache).toHaveBeenCalledTimes(1);

    const migrateRes = createMockRes();
    const handledMigrate = await handleEmbeddedAgentHubRoute(
      { method: 'POST' } as IncomingMessage,
      migrateRes.res,
      new URL('http://127.0.0.1/v1/desktop/osmat-runner/migrate-legacy'),
      ctx,
    );
    expect(handledMigrate).toBe(true);
    expect(migrateRes.getStatus()).toBe(200);
    expect(migrateLegacyConfig).toHaveBeenCalledTimes(1);
    expect(invalidateRunnerStatusCache).toHaveBeenCalledTimes(1);
    expect(getStatus).toHaveBeenCalledWith(true);
  });
});
