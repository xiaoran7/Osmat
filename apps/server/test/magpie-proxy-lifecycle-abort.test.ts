/**
 * Magpie proxy route lifecycle abort & post-await fencing regression suite (`magpie-proxy-lifecycle-abort.test.ts`).
 * - Verifies mid-flight `disable`, `uninstall`, and `uninstall + reinstall` abort upstream `:3425` fetches
 *   and fence post-await responses across both `builtin` and `official-acp` adapters.
 * - Verifies coalesced `/dashboard` requests use `lifecycleSignal` so a single disconnecting client
 *   does not cancel a shared in-flight snapshot for other active clients.
 * - Uses strictly isolated loopback fixtures + mock `fetchImpl` (zero `:3430` or live traffic).
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function waitForAbortOrRelease(signal: AbortSignal | null | undefined, release: Promise<void>, onAbort: () => void): Promise<void> {
  if (signal?.aborted) {
    onAbort();
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, 10_000);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', handleAbort);
    };
    const handleAbort = () => {
      cleanup();
      onAbort();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', handleAbort, { once: true });
    release.then(() => {
      cleanup();
      resolve();
    });
  });
}

describe('Magpie proxy route lifecycle abort & post-await fencing', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  async function startServer(options: {
    dataDir: string;
    workspaceDir: string;
    magpieAdapterMode: 'builtin' | 'official-acp';
    fetchImpl: typeof fetch;
  }): Promise<{ srv: OsmatServerHandle; url: string }> {
    const srv = createOsmatServer({
      port: 0,
      dataDir: options.dataDir,
      workspaceDir: options.workspaceDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      magpieAdapterMode: options.magpieAdapterMode,
      fetchImpl: options.fetchImpl,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    return { srv, url };
  }

  async function installAndConfigure(
    url: string,
    baseUrl: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    const installRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    expect(installRes.status).toBe(200);
    const patchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, reusePrimaryEndpoint: false, baseUrl, ...extra }),
    });
    expect(patchRes.status).toBe(200);
  }

  it('aborts builtin GET /dashboard on mid-flight disable, returns 403, and leaves dashboard cache empty', async () => {
    const dir = makeDir('osmat-proxy-dash-disable-');
    const entered = createDeferred();
    const neverRelease = createDeferred();
    let abortedCount = 0;
    let phase: 'slow' | 'fresh' = 'slow';
    let freshFetchCount = 0;

    const mockFetch: typeof fetch = (async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (phase === 'slow') {
        entered.resolve();
        await waitForAbortOrRelease(init?.signal, neverRelease.promise, () => {
          abortedCount += 1;
        });
        return new Response(JSON.stringify({ ok: true, text: 'stale-dashboard' }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      freshFetchCount += 1;
      if (urlStr.includes('/v1/magpie/statusline')) {
        return new Response(JSON.stringify({ text: 'fresh-after-disable', compact: 'fresh' }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      if (urlStr.includes('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '2.0.0' }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      return new Response(JSON.stringify({ ok: true, data: [] }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    }) as typeof fetch;

    const { url } = await startServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      magpieAdapterMode: 'builtin',
      fetchImpl: mockFetch,
    });
    await installAndConfigure(url, 'https://magpie-dashboard-disable.example.com');

    const dashPromise = fetch(`${url}/v1/plugins/magpie/dashboard`);
    await entered.promise;

    const disableRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/disable`, { method: 'POST' });
    expect(disableRes.status).toBe(200);

    const dashRes = await dashPromise;
    expect(dashRes.status).toBe(403);
    const dashBody = (await dashRes.json()) as { ok: boolean; code: string };
    expect(dashBody.ok).toBe(false);
    expect(dashBody.code).toBe('MAGPIE_PLUGIN_DISABLED');
    expect(abortedCount).toBeGreaterThan(0);

    // Re-enable and verify cache was NOT populated by the aborted request
    phase = 'fresh';
    const enableRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/enable`, { method: 'POST' });
    expect(enableRes.status).toBe(200);

    const freshRes = await fetch(`${url}/v1/plugins/magpie/dashboard`);
    expect(freshRes.status).toBe(200);
    const freshBody = (await freshRes.json()) as { ok: boolean; statusline?: { text?: string } | null };
    expect(freshBody.ok).toBe(true);
    expect(freshBody.statusline?.text).toBe('fresh-after-disable');
    expect(freshFetchCount).toBeGreaterThan(0);
  });

  it('aborts builtin GET /statusline and POST /mcp/call on mid-flight uninstall and never leaks stale MCP output', async () => {
    const dir = makeDir('osmat-proxy-uninstall-');
    const statusEntered = createDeferred();
    const mcpEntered = createDeferred();
    const neverRelease = createDeferred();
    const abortedUrls: string[] = [];

    const mockFetch: typeof fetch = (async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes('/v1/magpie/statusline')) {
        statusEntered.resolve();
        await waitForAbortOrRelease(init?.signal, neverRelease.promise, () => {
          abortedUrls.push(urlStr);
        });
        return new Response(JSON.stringify({ text: 'stale-statusline' }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      if (urlStr.includes('/v1/magpie/mcp/docs')) {
        mcpEntered.resolve();
        await waitForAbortOrRelease(init?.signal, neverRelease.promise, () => {
          abortedUrls.push(urlStr);
        });
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 'stale',
            result: { content: [{ type: 'text', text: 'stale-mcp-secret-result' }] },
          }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const { url } = await startServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      magpieAdapterMode: 'builtin',
      fetchImpl: mockFetch,
    });
    await installAndConfigure(url, 'https://magpie-uninstall.example.com', { enabledMcpServers: ['docs'] });

    const statusPromise = fetch(`${url}/v1/plugins/magpie/statusline`);
    const mcpPromise = fetch(`${url}/v1/plugins/magpie/mcp/call`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ server: 'docs', tool: 'search', arguments: { q: 'osmat' } }),
    });
    await Promise.all([statusEntered.promise, mcpEntered.promise]);

    const uninstallRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/uninstall`, { method: 'POST' });
    expect(uninstallRes.status).toBe(200);

    const [statusRes, mcpRes] = await Promise.all([statusPromise, mcpPromise]);
    expect(statusRes.status).toBe(404);
    expect(mcpRes.status).toBe(404);

    const statusText = await statusRes.text();
    const mcpText = await mcpRes.text();
    expect(JSON.parse(statusText)).toMatchObject({ ok: false, code: 'MAGPIE_PLUGIN_NOT_INSTALLED' });
    expect(JSON.parse(mcpText)).toMatchObject({ ok: false, code: 'MAGPIE_PLUGIN_NOT_INSTALLED' });
    expect(statusText).not.toContain('stale-statusline');
    expect(mcpText).not.toContain('stale-mcp-secret-result');
    expect(abortedUrls.some((u) => u.includes('/v1/magpie/statusline'))).toBe(true);
    expect(abortedUrls.some((u) => u.includes('/v1/magpie/mcp/docs'))).toBe(true);
  });

  it('promptly aborts builtin GET /models on mid-flight disable and returns 403 MAGPIE_PLUGIN_DISABLED', async () => {
    const dir = makeDir('osmat-proxy-models-disable-');
    const entered = createDeferred();
    const neverRelease = createDeferred();
    let aborted = false;

    const mockFetch: typeof fetch = (async (_input, init) => {
      entered.resolve();
      await waitForAbortOrRelease(init?.signal, neverRelease.promise, () => {
        aborted = true;
      });
      return new Response(JSON.stringify({ data: [{ id: 'stale-model' }] }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    }) as typeof fetch;

    const { url } = await startServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      magpieAdapterMode: 'builtin',
      fetchImpl: mockFetch,
    });
    await installAndConfigure(url, 'https://magpie-models-disable.example.com');

    const modelsPromise = fetch(`${url}/v1/plugins/magpie/models`);
    await entered.promise;

    const disableStartedAt = Date.now();
    const disableRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/disable`, { method: 'POST' });
    expect(disableRes.status).toBe(200);

    const modelsRes = await modelsPromise;
    const elapsedMs = Date.now() - disableStartedAt;
    expect(modelsRes.status).toBe(403);
    const body = (await modelsRes.json()) as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe('MAGPIE_PLUGIN_DISABLED');
    expect(aborted).toBe(true);
    expect(elapsedMs).toBeLessThan(3_000);
  });

  it('aborts official-acp GET /quotas on uninstall + reinstall with 409 stale and serves 200 on the reinstalled instance', async () => {
    const dir = makeDir('osmat-proxy-acp-reinstall-');
    const entered = createDeferred();
    const neverRelease = createDeferred();
    let abortedCount = 0;
    let phase: 'old' | 'reinstalled' = 'old';

    const mockFetch: typeof fetch = (async (_input, init) => {
      if (phase === 'old') {
        entered.resolve();
        await waitForAbortOrRelease(init?.signal, neverRelease.promise, () => {
          abortedCount += 1;
        });
        return new Response(JSON.stringify({ cards: [{ id: 'stale-card', label: 'Stale' }] }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      return new Response(JSON.stringify({ cards: [{ id: 'fresh-card', label: 'Fresh Quota', remaining_pct: 88 }] }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    }) as typeof fetch;

    const { srv, url } = await startServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      magpieAdapterMode: 'official-acp',
      fetchImpl: mockFetch,
    });
    const baseUrl = 'https://magpie-acp-reinstall.example.com';
    await installAndConfigure(url, baseUrl);

    const oldQuotasPromise = fetch(`${url}/v1/plugins/magpie/quotas`);
    await entered.promise;

    // Uninstall and immediately reinstall in the same tick so the aborted stale request
    // observes the replacement store instance (409 MAGPIE_PLUGIN_INSTANCE_STALE).
    srv.magpieLifecycle.uninstall();
    srv.magpieLifecycle.install({ enabled: true });
    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/config`, {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({ enabled: true, reusePrimaryEndpoint: false, baseUrl }),
        })
      ).status,
    ).toBe(200);

    const oldQuotasRes = await oldQuotasPromise;
    expect(oldQuotasRes.status).toBe(409);
    const oldBody = (await oldQuotasRes.json()) as { ok: boolean; code: string };
    expect(oldBody.ok).toBe(false);
    expect(oldBody.code).toBe('MAGPIE_PLUGIN_INSTANCE_STALE');
    expect(abortedCount).toBeGreaterThan(0);

    // Counterexample: a fresh request against the reinstalled instance succeeds with 200 OK
    phase = 'reinstalled';
    const newQuotasRes = await fetch(`${url}/v1/plugins/magpie/quotas`);
    expect(newQuotasRes.status).toBe(200);
    const newBody = (await newQuotasRes.json()) as { ok: boolean; cards: Array<{ id: string }> };
    expect(newBody.ok).toBe(true);
    expect(newBody.cards.map((c) => c.id)).toContain('fresh-card');
  });

  it('does not cancel coalesced GET /dashboard upstream fetch when one client disconnects mid-flight', async () => {
    const dir = makeDir('osmat-proxy-dash-coalesce-');
    const entered = createDeferred();
    const releaseUpstream = createDeferred();
    let abortedCount = 0;
    let statuslineFetches = 0;

    const mockFetch: typeof fetch = (async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes('/v1/magpie/statusline')) {
        statuslineFetches += 1;
        entered.resolve();
      }
      await waitForAbortOrRelease(init?.signal, releaseUpstream.promise, () => {
        abortedCount += 1;
      });
      if (urlStr.includes('/v1/magpie/statusline')) {
        return new Response(JSON.stringify({ text: 'shared-live-status', compact: 'live' }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      if (urlStr.includes('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '2.0.0' }), {
          status: 200,
          headers: JSON_HEADERS,
        });
      }
      return new Response(JSON.stringify({ ok: true, data: [] }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    }) as typeof fetch;

    const { url } = await startServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      magpieAdapterMode: 'builtin',
      fetchImpl: mockFetch,
    });
    await installAndConfigure(url, 'https://magpie-coalesce.example.com');

    const clientAController = new AbortController();
    const clientAPromise = fetch(`${url}/v1/plugins/magpie/dashboard`, { signal: clientAController.signal });
    await entered.promise;

    // Client A disconnects while the shared dashboard fetch is in flight
    clientAController.abort();
    await expect(clientAPromise).rejects.toThrow();

    // Client B joins the same in-flight coalesced snapshot
    const clientBPromise = fetch(`${url}/v1/plugins/magpie/dashboard`);
    releaseUpstream.resolve();

    const clientBRes = await clientBPromise;
    expect(clientBRes.status).toBe(200);
    const clientBBody = (await clientBRes.json()) as { ok: boolean; statusline?: { text?: string } | null };
    expect(clientBBody.ok).toBe(true);
    expect(clientBBody.statusline?.text).toBe('shared-live-status');
    expect(abortedCount).toBe(0);
    expect(statuslineFetches).toBe(1);
  });
});
