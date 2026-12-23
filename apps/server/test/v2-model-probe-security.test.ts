/**
 * Server `/v1/models/probe` Credential Redaction & Discovery Cache Epoch Guard Tests.
 * Author: Tanner
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { discoverMagpieModelsReadOnly, invalidateMagpieDiscoveryCache } from '../src/routes-v2.js';
import { OsmatHubStore } from '../src/store.js';

describe('@osmat/server /v1/models/probe security & discovery cache epoch guard', () => {
  const tempDirs: string[] = [];
  const activeServers: OsmatServerHandle[] = [];
  const jsonHeaders = { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4390' };

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      await activeServers.pop()!.shutdown();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
    }
  });

  it('redacts URL credentials, query keys, and Bearer tokens in /v1/models/probe and blocks stale cache writes after invalidation', async () => {
    const dataDir = await makeDir('osmat-v2-probe-redact-');
    const workspaceDir = await makeDir('osmat-v2-probe-ws-');

    let probeMode: 'http401' | 'network' = 'http401';
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      skipAdbProbe: true,
      fetchImpl: (async () => {
        if (probeMode === 'http401') {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  'Rejected Bearer sk-upstream-bearer-secret-999 at https://api.example.com/v1/models?api_key=query-secret-777&token=tok-secret-888',
              },
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(
          'socket failed for Bearer sk-net-bearer-444 on https://bob:pw-secret-555@api.example.com/v1/models?key=net-query-666',
        );
      }) as typeof fetch,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    // 1) MAGPIE_CREDENTIALS_IN_URL redacts embedded userinfo from endpoint and message
    const credRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ baseUrl: 'https://alice:top-secret-pass@api.example.com/v1' }),
    });
    expect(credRes.status).toBe(400);
    const credJson = (await credRes.json()) as { error: string; endpoint: string; message: string };
    expect(credJson.error).toBe('MAGPIE_CREDENTIALS_IN_URL');
    expect(credJson.endpoint).not.toContain('alice');
    expect(credJson.endpoint).not.toContain('top-secret-pass');
    expect(credJson.message).not.toContain('top-secret-pass');

    // 2) HTTP 401 redacts query secrets and Bearer tokens
    const httpRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk-other-key-1234' }),
    });
    expect(httpRes.status).toBe(502);
    const httpJson = (await httpRes.json()) as { message: string };
    expect(httpJson.message).not.toContain('sk-upstream-bearer-secret-999');
    expect(httpJson.message).not.toContain('query-secret-777');
    expect(httpJson.message).not.toContain('tok-secret-888');
    expect(httpJson.message).toContain('Bearer ***');

    // 3) Network error redacts Bearer tokens, embedded credentials, and query keys
    probeMode = 'network';
    const netRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ baseUrl: 'https://api.example.com/v1' }),
    });
    expect(netRes.status).toBe(502);
    const netJson = (await netRes.json()) as { message: string };
    expect(netJson.message).not.toContain('sk-net-bearer-444');
    expect(netJson.message).not.toContain('pw-secret-555');
    expect(netJson.message).not.toContain('net-query-666');

    // 4) invalidateMagpieDiscoveryCache() epoch prevents stale in-flight probe from repopulating cache
    const origFetch = globalThis.fetch;
    const hubStore = new OsmatHubStore();
    let calls = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return new Response(JSON.stringify({ data: [{ id: 'openai/stale-model' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: [{ id: 'openai/fresh-model' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      invalidateMagpieDiscoveryCache();
      const firstPromise = discoverMagpieModelsReadOnly(hubStore, 'https://epoch-guard.example.com', 'sk-epoch-1');
      await new Promise((r) => setTimeout(r, 10));
      invalidateMagpieDiscoveryCache();
      releaseFirst();
      const firstResult = await firstPromise;
      expect(firstResult.models.map((m) => m.id)).toEqual(['openai/stale-model']);

      const secondResult = await discoverMagpieModelsReadOnly(hubStore, 'https://epoch-guard.example.com', 'sk-epoch-1');
      expect(secondResult.models.map((m) => m.id)).toEqual(['openai/fresh-model']);
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
      invalidateMagpieDiscoveryCache();
    }
  });
});
