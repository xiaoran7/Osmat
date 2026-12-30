/**
 * Behavioral regressions for server-side local runner cache invalidation:
 * 1. `GET /v3/remote/sessions?osmat_refresh=1` invokes `localDirect.invalidateRunnerStatusCache()`
 *    before reading local snapshots and strips `osmat_refresh` before forwarding upstream.
 * 2. `GET /v3/remote/sessions?osmat_local=1&osmat_refresh=1` invalidates before local-only read.
 * 3. `POST /v1/desktop/osmat-runner/migrate-legacy` invokes `ctx.localRunnerDirect.invalidateRunnerStatusCache()`.
 * Author: Tanner
 */
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { stripOsmatTokenFromSearch } from '../src/agenthub-client-helpers.js';
import { handleEmbeddedAgentHubRoute, type AgentHubRouteContext } from '../src/routes-agenthub-v3.js';

function createMockReqRes(method: string, url: string) {
  const req = Object.assign(new EventEmitter(), {
    method,
    url,
    headers: { host: '127.0.0.1:4390' },
  }) as unknown as IncomingMessage;
  let statusCode = 0;
  let bodyText = '';
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    setHeader: vi.fn(),
    writeHead: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    end: vi.fn((chunk?: string | Buffer) => {
      if (chunk) bodyText += chunk.toString();
      res.writableEnded = true;
      res.emit('finish');
      return res;
    }),
  }) as unknown as ServerResponse & { writableEnded: boolean; destroyed: boolean };
  return {
    req,
    res,
    getResult: () => ({ statusCode, body: bodyText ? JSON.parse(bodyText) : null }),
  };
}

describe('routes-agenthub-v3 osmat_refresh and migrate-legacy cache invalidation', () => {
  it('strips osmat_refresh alongside osmat_token in stripOsmatTokenFromSearch', () => {
    expect(stripOsmatTokenFromSearch('?osmat_refresh=1&cursor=9&osmat_token=secret')).toBe('?cursor=9');
    expect(stripOsmatTokenFromSearch('?osmat_refresh=1')).toBe('');
  });

  it('invalidates localDirect cache on GET /v3/remote/sessions?osmat_refresh=1 without leaking osmat_refresh upstream', async () => {
    const callOrder: string[] = [];
    const proxyJson = vi.fn(async (_method: string, pathWithQuery: string) => {
      callOrder.push(`proxy:${pathWithQuery}`);
      return { ok: true, status: 200, body: { cursor: 10, runners: [], sessions: [] }, headers: {} };
    });
    const localDirect = {
      invalidateRunnerStatusCache: vi.fn(() => { callOrder.push('invalidate'); }),
      prefetchLightSnapshot: vi.fn(() => { callOrder.push('prefetch'); }),
      resolveLocalRunnerId: vi.fn(async () => 'local-r1'),
      enrichRemoteSessionsResponse: vi.fn(async (status: number, body: unknown) => ({ status, body })),
    };
    const ctx = {
      agentHubClient: { proxyJson },
      localRunnerDirect: localDirect,
      runnerSidecar: {},
      workspaceBrowser: {},
    } as unknown as AgentHubRouteContext;

    const { req, res, getResult } = createMockReqRes('GET', '/v3/remote/sessions?osmat_refresh=1&cursor=7');
    const handled = await handleEmbeddedAgentHubRoute(req, res, new URL(req.url!, 'http://127.0.0.1:4390'), ctx);
    expect(handled).toBe(true);
    expect(getResult().statusCode).toBe(200);
    expect(localDirect.invalidateRunnerStatusCache).toHaveBeenCalledTimes(1);
    expect(callOrder[0]).toBe('invalidate');
    expect(callOrder[1]).toBe('prefetch');
    expect(proxyJson).toHaveBeenCalledWith('GET', '/v3/remote/sessions?cursor=7', undefined, expect.any(Object));
  });

  it('invalidates localDirect cache on GET /v3/remote/sessions?osmat_local=1&osmat_refresh=1', async () => {
    const callOrder: string[] = [];
    const localDirect = {
      invalidateRunnerStatusCache: vi.fn(() => { callOrder.push('invalidate'); }),
      enrichRemoteSessionsResponse: vi.fn(async () => {
        callOrder.push('enrich');
        return { status: 200, body: { cursor: 0, runners: [], sessions: [] } };
      }),
    };
    const ctx = {
      agentHubClient: { proxyJson: vi.fn() },
      localRunnerDirect: localDirect,
      runnerSidecar: {},
      workspaceBrowser: {},
    } as unknown as AgentHubRouteContext;

    const { req, res, getResult } = createMockReqRes('GET', '/v3/remote/sessions?osmat_local=1&osmat_refresh=1');
    const handled = await handleEmbeddedAgentHubRoute(req, res, new URL(req.url!, 'http://127.0.0.1:4390'), ctx);
    expect(handled).toBe(true);
    expect(getResult().statusCode).toBe(200);
    expect(callOrder).toEqual(['invalidate', 'enrich']);
  });

  it('does not invalidate localDirect cache on ordinary GET /v3/remote/sessions', async () => {
    const localDirect = {
      invalidateRunnerStatusCache: vi.fn(),
      prefetchLightSnapshot: vi.fn(),
      resolveLocalRunnerId: vi.fn(async () => null),
      enrichRemoteSessionsResponse: vi.fn(async (status: number, body: unknown) => ({ status, body })),
    };
    const ctx = {
      agentHubClient: {
        proxyJson: vi.fn(async () => ({ ok: true, status: 200, body: { cursor: 1, runners: [], sessions: [] }, headers: {} })),
      },
      localRunnerDirect: localDirect,
      runnerSidecar: {},
      workspaceBrowser: {},
    } as unknown as AgentHubRouteContext;

    const { req, res } = createMockReqRes('GET', '/v3/remote/sessions');
    await handleEmbeddedAgentHubRoute(req, res, new URL(req.url!, 'http://127.0.0.1:4390'), ctx);
    expect(localDirect.invalidateRunnerStatusCache).not.toHaveBeenCalled();
  });

  it('invalidates localRunnerDirect cache inside POST /v1/desktop/osmat-runner/migrate-legacy', async () => {
    const callOrder: string[] = [];
    const localDirect = {
      invalidateRunnerStatusCache: vi.fn(() => { callOrder.push('invalidate'); }),
    };
    const runnerSidecar = {
      migrateLegacyConfig: vi.fn(() => {
        callOrder.push('migrate');
        return { ok: true, migratedFiles: ['binding.json'], skippedFiles: [], targetDir: '/tmp/runner' };
      }),
      getStatus: vi.fn(async () => {
        callOrder.push('getStatus');
        return { state: 'stopped', running: false };
      }),
    };
    const ctx = {
      agentHubClient: {},
      localRunnerDirect: localDirect,
      runnerSidecar,
      workspaceBrowser: {},
    } as unknown as AgentHubRouteContext;

    const { req, res, getResult } = createMockReqRes('POST', '/v1/desktop/osmat-runner/migrate-legacy');
    const handled = await handleEmbeddedAgentHubRoute(req, res, new URL(req.url!, 'http://127.0.0.1:4390'), ctx);
    expect(handled).toBe(true);
    expect(getResult().statusCode).toBe(200);
    expect(callOrder).toEqual(['migrate', 'invalidate', 'getStatus']);
  });
});
