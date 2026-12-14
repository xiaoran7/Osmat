import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHubGatewayClient, validateAgentHubBaseUrl } from '../src/agenthub-client.js';
import { createOsmatServer, ProductStore } from '../src/index.js';
import { resolveEffectiveUpstreamBase } from '../src/routes-v2.js';

describe('.Osmat agent home, un-hardcoded model probe, and AgentHub auth hardening', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('initializes standard .Osmat home directory with config.json, memory/, skills/ and never leaks secrets to config.json', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-home-test-'));
    const dotOsmat = join(tmpRoot, '.Osmat');
    const wsDir = join(tmpRoot, 'ws');
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const srv = createOsmatServer({ port: 0, dataDir: dotOsmat, workspaceDir: wsDir, skipAdbProbe: true });
    cleanups.push(() => srv.shutdown());
    const { url } = await srv.start(0, '127.0.0.1');

    expect(existsSync(join(dotOsmat, 'config.json'))).toBe(true);
    expect(existsSync(join(dotOsmat, 'memory', 'MEMORY.md'))).toBe(true);
    expect(existsSync(join(dotOsmat, 'memory', 'USER.md'))).toBe(true);
    expect(existsSync(join(dotOsmat, 'skills', 'README.md'))).toBe(true);

    // Updating settings syncs non-secret config to config.json without storing plaintext secrets
    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upstreamBaseUrl: 'https://api.example.com',
        upstreamApiKey: 'sk-super-secret-never-write-plain',
        defaultModelId: 'openai/gpt-5.4',
      }),
    });
    const cfgRaw = readFileSync(join(dotOsmat, 'config.json'), 'utf8');
    expect(cfgRaw).toContain('"upstreamBaseUrl": "https://api.example.com"');
    expect(cfgRaw).toContain('"defaultModelId": "openai/gpt-5.4"');
    expect(cfgRaw).toContain('"memoryPrivacy": "file-only"');
    expect(cfgRaw).not.toContain('sk-super-secret-never-write-plain');

    // Memory writes persist inside .Osmat/memory/ without polluting root .Osmat/MEMORY.md
    await fetch(`${url}/v1/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', target: 'MEMORY.md', content: 'Private local agent note.' }),
    });
    expect(readFileSync(join(dotOsmat, 'memory', 'MEMORY.md'), 'utf8')).toContain('Private local agent note.');
    expect(existsSync(join(dotOsmat, 'MEMORY.md'))).toBe(false);

    // GET /v1/osmat-home returns directory paths only (no raw memory text)
    const homeRes = await fetch(`${url}/v1/osmat-home`);
    expect(homeRes.status).toBe(200);
    const homeJson = (await homeRes.json()) as { ok: boolean; osmatHome: { rootDir: string; memoryPrivacy: string } };
    expect(homeJson.ok).toBe(true);
    expect(homeJson.osmatHome.rootDir).toBe(dotOsmat);
    expect(homeJson.osmatHome.memoryPrivacy).toBe('file-only');
    expect(JSON.stringify(homeJson)).not.toContain('Private local agent note.');
  });

  it('does not hardcode :3425 when upstream URL is unconfigured and probes custom endpoint via POST /v1/models/probe', async () => {
    const prevEnv = {
      OSMAT_MAGPIE_URL: process.env.OSMAT_MAGPIE_URL,
      MAGPIE_BASE_URL: process.env.MAGPIE_BASE_URL,
      MAGPIE_URL: process.env.MAGPIE_URL,
    };
    delete process.env.OSMAT_MAGPIE_URL;
    delete process.env.MAGPIE_BASE_URL;
    delete process.env.MAGPIE_URL;
    cleanups.push(() => {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    expect(resolveEffectiveUpstreamBase('')).toBe('');

    const seen: Array<{ url: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const reqUrl = typeof input === 'string' ? input : input.toString();
      const hdrs = new Headers(init?.headers);
      seen.push({ url: reqUrl, auth: hdrs.get('authorization') });
      return new Response(
        JSON.stringify({
          data: [
            { id: 'openai/gpt-5.4', owned_by: 'openai', reasoning: true },
            { id: 'deepseek/deepseek-r1', owned_by: 'deepseek', reasoning: true },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const wsDir = mkdtempSync(join(tmpdir(), 'osmat-probe-ws-'));
    cleanups.push(() => rmSync(wsDir, { recursive: true, force: true }));
    const srv = createOsmatServer({ port: 0, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    cleanups.push(() => srv.shutdown());
    const { url } = await srv.start(0, '127.0.0.1');

    // Without configured endpoint, probe returns 400 instead of silently dialing :3425
    const emptyProbe = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(emptyProbe.status).toBe(400);
    expect(seen.length).toBe(0);

    // Explicit draft endpoint fetches live models cleanly
    const liveProbe = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://gateway.example.com/v1', apiKey: 'sk-live-key' }),
    });
    expect(liveProbe.status).toBe(200);
    const body = (await liveProbe.json()) as { ok: boolean; count: number; models: Array<{ id: string }> };
    expect(body.ok).toBe(true);
    expect(body.count).toBe(2);
    expect(body.models.map((m) => m.id)).toEqual(['openai/gpt-5.4', 'deepseek/deepseek-r1']);
    expect(seen[0]?.url).toBe('https://gateway.example.com/v1/models');
    expect(seen[0]?.auth).toBe('Bearer sk-live-key');
  });

  it('supports unsaved URL+key, saved-key fallback (blank & masked), clearApiKey opt-out, /v1 normalization, {models:[]} parsing, and non-200 error reporting', async () => {
    expect(resolveEffectiveUpstreamBase('https://cpa.example.org/v1/')).toBe('https://cpa.example.org');
    expect(resolveEffectiveUpstreamBase('https://cpa.example.org/v1/models')).toBe('https://cpa.example.org');
    expect(resolveEffectiveUpstreamBase('https://cpa.example.org/v1/chat/completions/')).toBe('https://cpa.example.org');
    expect(resolveEffectiveUpstreamBase('https://gw.example.com/openai/v1///')).toBe('https://gw.example.com/openai');

    const seen: Array<{ url: string; auth: string | null; xApiKey: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const reqUrl = typeof input === 'string' ? input : input.toString();
      const hdrs = new Headers(init?.headers);
      seen.push({ url: reqUrl, auth: hdrs.get('authorization'), xApiKey: hdrs.get('x-api-key') });

      if (reqUrl.startsWith('https://models-array.example.com/')) {
        return new Response(
          JSON.stringify({
            models: [
              { id: 'anthropic/claude-sonnet-4-5', provider: 'anthropic' },
              { id: 'text-embedding-3-large', provider: 'openai' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (reqUrl.startsWith('https://auth-fail.example.com/')) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'invalid API key sk-super-secret-leak-test rejected',
              type: 'authentication_error',
            },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (reqUrl.startsWith('https://dns-fail.example.com/')) {
        const dnsErr = new TypeError('fetch failed', {
          cause: Object.assign(new Error('getaddrinfo ENOTFOUND dns-fail.example.com'), { code: 'ENOTFOUND' }),
        });
        throw dnsErr;
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'openai/gpt-5.4', owned_by: 'openai' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const wsDir = mkdtempSync(join(tmpdir(), 'osmat-probe-edge-ws-'));
    cleanups.push(() => rmSync(wsDir, { recursive: true, force: true }));
    const srv = createOsmatServer({ port: 0, workspaceDir: wsDir, skipAdbProbe: true, fetchImpl: mockFetch });
    cleanups.push(() => srv.shutdown());
    const { url } = await srv.start(0, '127.0.0.1');

    // Save primary endpoint + secret key
    await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upstreamBaseUrl: 'https://saved.example.com/v1',
        upstreamApiKey: 'sk-saved-secret-9988',
      }),
    });

    // 1. Blank apiKey on same origin (even with trailing /v1/models) falls back to saved key
    const savedFallback = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://saved.example.com/v1/models/' }),
    });
    expect(savedFallback.status).toBe(200);
    expect(seen.at(-1)?.url).toBe('https://saved.example.com/v1/models');
    expect(seen.at(-1)?.auth).toBe('Bearer sk-saved-secret-9988');
    expect(seen.at(-1)?.xApiKey).toBe('sk-saved-secret-9988');

    // 2. Masked placeholder key also falls back to saved key on same origin
    const maskedFallback = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://saved.example.com/v1/', apiKey: 'sk-s••••9988' }),
    });
    expect(maskedFallback.status).toBe(200);
    expect(seen.at(-1)?.auth).toBe('Bearer sk-saved-secret-9988');

    // 3. clearApiKey: true prevents saved-key fallback and omits Authorization
    const clearedProbe = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://saved.example.com/v1', clearApiKey: true }),
    });
    expect(clearedProbe.status).toBe(200);
    expect(seen.at(-1)?.auth).toBeNull();

    // 4. Cross-origin unsaved URL with blank key does NOT leak saved key & parses { models: [...] } filtering embeddings
    const crossOrigin = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://models-array.example.com/v1/' }),
    });
    expect(crossOrigin.status).toBe(200);
    const crossBody = (await crossOrigin.json()) as { ok: boolean; models: Array<{ id: string }> };
    expect(crossBody.ok).toBe(true);
    expect(crossBody.models.map((m) => m.id)).toEqual(['anthropic/claude-sonnet-4-5']);
    expect(seen.at(-1)?.auth).toBeNull();

    // 5. Non-200 HTTP 401 returns 502 with upstreamStatus=401, clear auth message, and redacts API key
    const authFail = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://auth-fail.example.com/v1', apiKey: 'sk-super-secret-leak-test' }),
    });
    expect(authFail.status).toBe(502);
    const authBody = (await authFail.json()) as { ok: boolean; upstreamStatus?: number; message: string; error?: string };
    expect(authBody.ok).toBe(false);
    expect(authBody.upstreamStatus).toBe(401);
    expect(authBody.error).toBe('UPSTREAM_HTTP_401');
    expect(authBody.message).toContain('HTTP 401');
    expect(authBody.message).not.toContain('sk-super-secret-leak-test');
    expect(authBody.message).not.toContain('请先保存');

    // 6. DNS NXDOMAIN surfaces clear host-resolution message instead of raw "fetch failed"
    const dnsFail = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://dns-fail.example.com/v1' }),
    });
    expect(dnsFail.status).toBe(502);
    const dnsBody = (await dnsFail.json()) as { ok: boolean; error?: string; message: string };
    expect(dnsBody.ok).toBe(false);
    expect(dnsBody.error).toBe('UPSTREAM_DNS_ERROR');
    expect(dnsBody.message).toContain('dns-fail.example.com');

    // 7. Unsafe public HTTP endpoint returns 400
    const badScheme = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'http://public-plain.example.com/v1' }),
    });
    expect(badScheme.status).toBe(400);
  });

  it('normalizes AgentHub login URLs (strips trailing /v1) and supports cookie or token login responses', async () => {
    const normalized = validateAgentHubBaseUrl('https://platform.example.com/v1/');
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.baseUrl).toBe('https://platform.example.com');
    }

    const store = new ProductStore();
    const calledUrls: string[] = [];
    const tokenClient = new AgentHubGatewayClient(store, async (input) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({ token: 'ah_tok_live_123', user: { email: 'u@example.com' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const outcome = await tokenClient.login({
      baseUrl: 'https://platform.example.com/v1',
      email: 'u@example.com',
      password: 'secret-password',
    });
    expect(outcome.ok).toBe(true);
    expect(calledUrls[0]).toBe('https://platform.example.com/v1/auth/login');
    expect(store.getPublicSettings().hasAgentHubAuth).toBe(true);
  });

  it('ignores masked secret placeholders on POST /v1/product/settings so saved credentials are never overwritten', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-masked-settings-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const seenHeaders: Array<Record<string, string>> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const hdrs = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      hdrs.forEach((v, k) => { flat[k] = v; });
      seenHeaders.push(flat);
      return new Response(
        JSON.stringify({ data: [{ id: 'openai/gpt-5.4' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const srv = createOsmatServer({
      port: 0,
      dataDir: join(tmpRoot, '.Osmat'),
      workspaceDir: join(tmpRoot, 'ws'),
      skipAdbProbe: true,
      fetchImpl: mockFetch,
    });
    cleanups.push(() => srv.shutdown());
    const { url } = await srv.start(0, '127.0.0.1');

    // Save real secrets first
    const save1 = await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upstreamBaseUrl: 'https://gateway.example.com',
        upstreamApiKey: 'sk-real-secret-9988',
        agentHubBaseUrl: 'https://hub.example.com',
        agentHubToken: 'ah-real-token-7766',
        agentHubCfClientSecret: 'cf-real-secret-5544',
      }),
    });
    expect(save1.status).toBe(200);
    const pub1 = (await save1.json()) as { settings: { upstreamApiKeyMasked?: string; agentHubTokenMasked?: string } };
    const maskedUpstream = pub1.settings.upstreamApiKeyMasked ?? 'sk-r••••9988';
    const maskedHubToken = pub1.settings.agentHubTokenMasked ?? 'ah-r••••7766';

    // Resubmitting masked placeholders must NOT clobber stored secrets
    const save2 = await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upstreamBaseUrl: 'https://gateway.example.com',
        upstreamApiKey: maskedUpstream,
        agentHubBaseUrl: 'https://hub.example.com',
        agentHubToken: maskedHubToken,
        agentHubCfClientSecret: 'cf-r••••5544',
      }),
    });
    expect(save2.status).toBe(200);

    // Probe using saved key confirms real secret survived intact
    const probeRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://gateway.example.com' }),
    });
    expect(probeRes.status).toBe(200);
    expect(seenHeaders[0]?.authorization).toBe('Bearer sk-real-secret-9988');
  });
});
