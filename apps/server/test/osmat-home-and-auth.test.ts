import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHubGatewayClient, validateAgentHubBaseUrl } from '../src/agenthub-client.js';
import { bootstrapScopedAgentContext } from '../src/context-bootstrap.js';
import { createOsmatServer, ProductStore } from '../src/index.js';
import * as osmatHome from '../src/osmat-home.js';
import { buildOsmatHomeLayout, readOsmatConfigOverrides } from '../src/osmat-home.js';
import { CorruptJsonFileError, loadPersistedSessions, safeFileSlug } from '../src/product-store-io.js';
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
    expect(resolveEffectiveUpstreamBase('https://cpa.example.com/v1/')).toBe('https://cpa.example.com');
    expect(resolveEffectiveUpstreamBase('https://cpa.example.com/v1/models')).toBe('https://cpa.example.com');
    expect(resolveEffectiveUpstreamBase('https://cpa.example.com/v1/chat/completions/')).toBe('https://cpa.example.com');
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

  it('validates config.json fields individually, preserves valid siblings, allows empty URLs, and never leaks embedded credentials', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-config-val-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Missing config.json -> null with no warning
    expect(readOsmatConfigOverrides(buildOsmatHomeLayout(join(tmpRoot, 'missing')))).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();

    // 2. Malformed JSON & non-object root -> warns without crashing or overwriting user file
    const malformedDir = join(tmpRoot, 'malformed');
    mkdirSync(malformedDir, { recursive: true });
    const malformedRaw = '{ "defaultModelId": "broken"';
    writeFileSync(join(malformedDir, 'config.json'), malformedRaw, 'utf8');
    const store = new ProductStore({ dataDir: malformedDir });
    cleanups.push(() => store.close());
    expect(readFileSync(join(malformedDir, 'config.json'), 'utf8')).toBe(malformedRaw);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('CONFIG_INVALID_JSON');

    const arrayDir = join(tmpRoot, 'array-root');
    mkdirSync(arrayDir, { recursive: true });
    writeFileSync(join(arrayDir, 'config.json'), '["not-an-object"]', 'utf8');
    warnSpy.mockClear();
    expect(readOsmatConfigOverrides(buildOsmatHomeLayout(arrayDir))).toBeNull();
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('CONFIG_INVALID_ROOT');

    // 3. Invalid scheme ignored while valid sibling fields are preserved
    const singleErrDir = join(tmpRoot, 'single-err');
    mkdirSync(singleErrDir, { recursive: true });
    writeFileSync(join(singleErrDir, 'config.json'), JSON.stringify({
      defaultModelId: 'openai/gpt-5.4',
      defaultHarnessMode: 'omo-guarded',
      defaultExecutionPlane: 'cloud-hub',
      upstreamBaseUrl: 'javascript:alert(1)',
      agentHubBaseUrl: 'https://hub.example.com',
    }), 'utf8');
    warnSpy.mockClear();
    expect(readOsmatConfigOverrides(buildOsmatHomeLayout(singleErrDir))).toEqual({
      defaultModelId: 'openai/gpt-5.4',
      defaultHarnessMode: 'omo-guarded',
      defaultExecutionPlane: 'cloud-hub',
      agentHubBaseUrl: 'https://hub.example.com',
    });
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('INVALID_URL_SCHEME');

    // 4. Embedded credentials, control chars & bad enums omitted without leaking secrets
    const multiErrDir = join(tmpRoot, 'multi-err');
    mkdirSync(multiErrDir, { recursive: true });
    writeFileSync(join(multiErrDir, 'config.json'), JSON.stringify({
      defaultModelId: 'bad\nmodel',
      defaultHarnessMode: 'unknown-mode',
      defaultExecutionPlane: 'unknown-plane',
      upstreamBaseUrl: 'https://api.example.com\r\nX-Inject: 1',
      agentHubBaseUrl: 'https://alice:top-secret-password@hub.example.com',
    }), 'utf8');
    warnSpy.mockClear();
    expect(readOsmatConfigOverrides(buildOsmatHomeLayout(multiErrDir))).toEqual({});
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warningMsg = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(warningMsg).not.toContain('top-secret-password');
    expect(warningMsg).toContain('INVALID_URL_CREDENTIALS');
    expect(warningMsg).toContain('INVALID_URL_CONTROL_CHARS');

    // 5. Empty URL strings remain valid with zero warnings
    const emptyUrlDir = join(tmpRoot, 'empty-urls');
    mkdirSync(emptyUrlDir, { recursive: true });
    writeFileSync(join(emptyUrlDir, 'config.json'), JSON.stringify({
      defaultModelId: 'anthropic/claude-sonnet-4-5',
      upstreamBaseUrl: '',
      agentHubBaseUrl: '   ',
    }), 'utf8');
    warnSpy.mockClear();
    expect(readOsmatConfigOverrides(buildOsmatHomeLayout(emptyUrlDir))).toEqual({
      defaultModelId: 'anthropic/claude-sonnet-4-5',
      upstreamBaseUrl: '',
      agentHubBaseUrl: '',
    });
    expect(warnSpy).not.toHaveBeenCalled();

    // 6. Legacy product-settings.json precedence over config.json overrides
    const legacyDir = join(tmpRoot, 'legacy-settings');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'product-settings.json'), JSON.stringify({
      defaultModelId: 'legacy/model-v1',
      defaultHarnessMode: 'omo-dag',
      upstreamBaseUrl: 'https://legacy.example.com',
    }), 'utf8');
    writeFileSync(join(legacyDir, 'config.json'), JSON.stringify({
      defaultModelId: 'config/model-v2',
      defaultHarnessMode: 'pi-sovereign',
      upstreamBaseUrl: 'https://config.example.com',
    }), 'utf8');
    const legacyStore = new ProductStore({ dataDir: legacyDir });
    cleanups.push(() => legacyStore.close());
    expect(legacyStore.getPublicSettings()).toMatchObject({
      defaultModelId: 'legacy/model-v1',
      defaultHarnessMode: 'omo-dag',
      upstreamBaseUrl: 'https://legacy.example.com',
    });
  });

  it('backs up corrupt or non-array legacy product-sessions.json to 0o600 .bak while migrating valid legacy arrays', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-legacy-sessions-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Malformed JSON in product-sessions.json during strict SQLite boot -> preserves 0o600 .corrupt.<ts>.bak and fails fast
    const corruptDir = join(tmpRoot, 'corrupt-sqlite');
    mkdirSync(corruptDir, { recursive: true });
    const corruptPayload = '[{"sessionId":"sess_lost"';
    writeFileSync(join(corruptDir, 'product-sessions.json'), corruptPayload, 'utf8');
    expect(() => new ProductStore({ dataDir: corruptDir })).toThrow(CorruptJsonFileError);

    expect(existsSync(join(corruptDir, 'product-sessions.json'))).toBe(true);
    const corruptBackups = readdirSync(corruptDir).filter((f) => f.startsWith('product-sessions.json.corrupt.') && f.endsWith('.bak'));
    expect(corruptBackups).toHaveLength(1);
    const backupFile = join(corruptDir, corruptBackups[0]!);
    expect(readFileSync(backupFile, 'utf8')).toBe(corruptPayload);
    if (process.platform !== 'win32') expect(statSync(backupFile).mode & 0o777).toBe(0o600);
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes(backupFile))).toBe(true);

    // 2. Non-array JSON -> backed up instead of deleted
    const nonArrayDir = join(tmpRoot, 'non-array');
    mkdirSync(nonArrayDir, { recursive: true });
    const nonArrayPayload = '{"sessions":[]}';
    writeFileSync(join(nonArrayDir, 'product-sessions.json'), nonArrayPayload, 'utf8');
    warnSpy.mockClear();
    expect(loadPersistedSessions(nonArrayDir)).toEqual([]);
    expect(existsSync(join(nonArrayDir, 'product-sessions.json'))).toBe(false);
    const nonArrayBackups = readdirSync(nonArrayDir).filter((f) => f.startsWith('product-sessions.json.corrupt.') && f.endsWith('.bak'));
    expect(nonArrayBackups).toHaveLength(1);
    expect(readFileSync(join(nonArrayDir, nonArrayBackups[0]!), 'utf8')).toBe(nonArrayPayload);

    // 3. Valid legacy array migrates to sessions/<slug>.json and removes product-sessions.json with no .bak
    const validDir = join(tmpRoot, 'valid-legacy');
    mkdirSync(validDir, { recursive: true });
    writeFileSync(join(validDir, 'product-sessions.json'), JSON.stringify([{
      sessionId: 'sess_legacy_001', title: 'Legacy Session', pinned: false, archived: false,
      workspaceLabel: 'ws', modelId: 'openai/gpt-5.4', harnessMode: 'pi-sovereign',
      executionPlane: 'hybrid-auto', createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z', entries: [], todos: [],
    }]), 'utf8');
    warnSpy.mockClear();
    const migrated = loadPersistedSessions(validDir);
    expect(migrated).toHaveLength(1);
    expect(existsSync(join(validDir, 'product-sessions.json'))).toBe(false);
    expect(existsSync(join(validDir, 'sessions', `${safeFileSlug('sess_legacy_001')}.json`))).toBe(true);
    expect(readdirSync(validDir).filter((f) => f.endsWith('.bak'))).toHaveLength(0);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('mirrors legacy custom skills to skills/ on first boot and preserves them across reconcile and reboot', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-legacy-skills-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const dataDir = join(tmpRoot, 'legacy-data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'product-skills.json'), JSON.stringify([{
      id: 'deploy-playbook',
      name: 'Deploy Playbook',
      category: 'operations',
      summary: 'Deployment checklist',
      content: 'Run verification gates before deploy.',
      builtin: false,
      enabled: true,
      autoLoad: false,
      requiresTools: [],
      scanStatus: 'clean',
      scanFindings: [],
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    }]), 'utf8');

    const boot1 = new ProductStore({ dataDir });
    cleanups.push(() => boot1.close());
    const mirroredFile = join(dataDir, 'skills', 'deploy-playbook.md');
    expect(existsSync(mirroredFile)).toBe(true);
    expect(boot1.skillsRegistry.list().filter((s) => !s.builtin).map((s) => s.id)).toEqual(['deploy-playbook']);

    // Forced reconcileIfStale must retain the mirrored skill
    (boot1 as unknown as { syncDiskSkillsIfStale: (force?: boolean) => void }).syncDiskSkillsIfStale(true);
    expect(boot1.listSkills().filter((s) => !s.builtin).map((s) => s.id)).toEqual(['deploy-playbook']);
    boot1.close();

    // Boot 2 retains the migrated custom skill
    const boot2 = new ProductStore({ dataDir });
    cleanups.push(() => boot2.close());
    expect(boot2.listSkills().filter((s) => !s.builtin).map((s) => s.id)).toEqual(['deploy-playbook']);
    boot2.close();

    // Subsequent disk deletion is respected on Boot 3
    rmSync(mirroredFile, { force: true });
    const boot3 = new ProductStore({ dataDir });
    cleanups.push(() => boot3.close());
    expect(boot3.listSkills().filter((s) => !s.builtin).map((s) => s.id)).toEqual([]);
  });

  it('respects cleared 0-byte canonical memory files without resurrecting legacy root MEMORY.md or USER.md', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-legacy-memory-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const dotOsmat = join(tmpRoot, '.Osmat');
    mkdirSync(dotOsmat, { recursive: true });
    const legacyMemPath = join(dotOsmat, 'MEMORY.md');
    const legacyUserPath = join(dotOsmat, 'USER.md');
    writeFileSync(legacyMemPath, '- Legacy note to delete\n', 'utf8');
    writeFileSync(legacyUserPath, '- Legacy user pref to delete\n', 'utf8');

    const boot1 = new ProductStore({ dataDir: dotOsmat });
    cleanups.push(() => boot1.close());
    expect(boot1.getMemoryState().memoryEntries).toEqual(['- Legacy note to delete']);
    expect(boot1.getMemoryState().userEntries).toEqual(['- Legacy user pref to delete']);

    expect(boot1.memoryStore.mutate({ action: 'remove', target: 'MEMORY.md', oldText: 'Legacy note to delete' }).ok).toBe(true);
    expect(boot1.memoryStore.mutate({ action: 'remove', target: 'USER.md', oldText: 'Legacy user pref to delete' }).ok).toBe(true);
    boot1.persistMemoryFiles();
    expect(readFileSync(join(dotOsmat, 'memory', 'MEMORY.md'), 'utf8')).toBe('');
    expect(readFileSync(join(dotOsmat, 'memory', 'USER.md'), 'utf8')).toBe('');
    boot1.close();

    // Boot 2 ProductStore and bootstrapScopedAgentContext both load zero entries
    const boot2 = new ProductStore({ dataDir: dotOsmat });
    cleanups.push(() => boot2.close());
    expect(boot2.getMemoryState().memoryEntries).toEqual([]);
    expect(boot2.getMemoryState().userEntries).toEqual([]);

    const scoped = bootstrapScopedAgentContext({ osmatHomeDir: dotOsmat, workspaceDir: tmpRoot });
    expect(scoped.memoryStore.getState().memoryEntries).toEqual([]);
    expect(scoped.memoryStore.getState().userEntries).toEqual([]);

    // Legacy root files remain untouched as user backups
    expect(readFileSync(legacyMemPath, 'utf8')).toBe('- Legacy note to delete\n');
    expect(readFileSync(legacyUserPath, 'utf8')).toBe('- Legacy user pref to delete\n');
  });

  it('does not add extra config.json reads during ProductStore startup', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-config-reads-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const dataDir = join(tmpRoot, '.Osmat');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ defaultModelId: 'openai/gpt-5.4' }), 'utf8');

    const readSpy = vi.spyOn(osmatHome, 'readOsmatConfigOverrides');
    cleanups.push(() => readSpy.mockRestore());

    const boot1 = new ProductStore({ dataDir });
    cleanups.push(() => boot1.close());
    expect(readSpy).toHaveBeenCalledTimes(1);
    boot1.updateSettings({ defaultModelId: 'openai/gpt-5.4' });
    boot1.close();

    readSpy.mockClear();
    const boot2 = new ProductStore({ dataDir });
    cleanups.push(() => boot2.close());
    expect(readSpy).toHaveBeenCalledTimes(0);
  });

  it('rejects port 3430, flags unknown top-level keys without leaking values, and exposes configDiagnostics on API routes', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'osmat-config-diag-'));
    cleanups.push(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warnSpy.mockRestore());

    // 1. Direct unit check: :3430 rejected on both URL fields, unknown keys warned without value leakage, valid siblings kept
    const unitDir = join(tmpRoot, 'unit');
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(join(unitDir, 'config.json'), JSON.stringify({
      defaultModelId: 'openai/gpt-5.4',
      upstreamBaseUrl: 'http://127.0.0.1:3430',
      agentHubBaseUrl: 'http://localhost:3430/v1',
      upstremBaseUrl: 'https://secret-typo-value-never-leak.example.com',
      smartPcActiveMute: true,
    }), 'utf8');
    const unitLayout = buildOsmatHomeLayout(unitDir);
    const overrides = readOsmatConfigOverrides(unitLayout);
    expect(overrides).toEqual({ defaultModelId: 'openai/gpt-5.4', smartPcActiveMute: true });
    expect(unitLayout.configDiagnostics).toEqual([
      expect.objectContaining({ code: 'UNKNOWN_CONFIG_KEY', field: 'upstremBaseUrl' }),
      expect.objectContaining({ code: 'FORBIDDEN_CONTROL_PLANE_PORT', field: 'upstreamBaseUrl' }),
      expect.objectContaining({ code: 'FORBIDDEN_CONTROL_PLANE_PORT', field: 'agentHubBaseUrl' }),
    ]);
    const serializedDiag = JSON.stringify(unitLayout.configDiagnostics);
    expect(serializedDiag).not.toContain('secret-typo-value-never-leak');
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).not.toContain('secret-typo-value-never-leak');

    // 2. Malformed JSON preserves user file and populates CONFIG_INVALID_JSON on layout
    const badJsonDir = join(tmpRoot, 'bad-json');
    mkdirSync(badJsonDir, { recursive: true });
    const rawBad = '{ "defaultModelId": "broken"';
    writeFileSync(join(badJsonDir, 'config.json'), rawBad, 'utf8');
    const badLayout = buildOsmatHomeLayout(badJsonDir);
    expect(readOsmatConfigOverrides(badLayout)).toBeNull();
    expect(readFileSync(join(badJsonDir, 'config.json'), 'utf8')).toBe(rawBad);
    expect(badLayout.configDiagnostics).toEqual([
      expect.objectContaining({ code: 'CONFIG_INVALID_JSON' }),
    ]);

    // 3. HTTP /v1/osmat-home and /v1/product/bootstrap expose startup configDiagnostics and clear them after valid settings save
    const dotOsmat = join(tmpRoot, 'srv-home');
    const wsDir = join(tmpRoot, 'srv-ws');
    mkdirSync(dotOsmat, { recursive: true });
    writeFileSync(join(dotOsmat, 'config.json'), JSON.stringify({
      defaultModelId: 'openai/gpt-5.4',
      upstreamBaseUrl: 'http://127.0.0.1:3430',
      upstremBaseUrl: 'sk-do-not-expose-secret-value',
    }), 'utf8');
    const srv = createOsmatServer({ port: 0, dataDir: dotOsmat, workspaceDir: wsDir, skipAdbProbe: true });
    cleanups.push(() => srv.shutdown());
    const { url } = await srv.start(0, '127.0.0.1');

    type HomePayload = { osmatHome: { configDiagnostics: Array<{ code: string; field?: string; message: string }> } };
    const homeBefore = (await (await fetch(`${url}/v1/osmat-home`)).json()) as HomePayload;
    const bootBefore = (await (await fetch(`${url}/v1/product/bootstrap`)).json()) as HomePayload;
    for (const payload of [homeBefore, bootBefore]) {
      expect(payload.osmatHome.configDiagnostics).toEqual([
        expect.objectContaining({ code: 'UNKNOWN_CONFIG_KEY', field: 'upstremBaseUrl' }),
        expect.objectContaining({ code: 'FORBIDDEN_CONTROL_PLANE_PORT', field: 'upstreamBaseUrl' }),
      ]);
      expect(JSON.stringify(payload.osmatHome.configDiagnostics)).not.toContain('sk-do-not-expose-secret-value');
    }

    const saveRes = await fetch(`${url}/v1/product/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamBaseUrl: 'https://api.example.com' }),
    });
    expect(saveRes.status).toBe(200);

    const homeAfter = (await (await fetch(`${url}/v1/osmat-home`)).json()) as HomePayload;
    const bootAfter = (await (await fetch(`${url}/v1/product/bootstrap`)).json()) as HomePayload;
    expect(homeAfter.osmatHome.configDiagnostics).toEqual([]);
    expect(bootAfter.osmatHome.configDiagnostics).toEqual([]);

    // 4. In-memory server (osmatHome === null) defaults configDiagnostics to []
    const memSrv = createOsmatServer({ port: 0, workspaceDir: wsDir, skipAdbProbe: true });
    cleanups.push(() => memSrv.shutdown());
    const { url: memUrl } = await memSrv.start(0, '127.0.0.1');
    const memHome = (await (await fetch(`${memUrl}/v1/osmat-home`)).json()) as HomePayload;
    const memBoot = (await (await fetch(`${memUrl}/v1/product/bootstrap`)).json()) as HomePayload;
    expect(memHome.osmatHome.configDiagnostics).toEqual([]);
    expect(memBoot.osmatHome.configDiagnostics).toEqual([]);
  });
});
