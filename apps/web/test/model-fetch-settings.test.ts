/**
 * Web Model-Fetch Pipeline, Normalization, Saved-Key Fallback & Error Toast Deduplication Tests.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor, PersistentChatSession } from '@osmat/protocol';
import {
  applyBootstrapModelReconciliation,
  applySelectedAgentChange,
  composerKey,
  localComposerDefaults,
  reconcileModelAndEffort,
  rememberLocalModel,
  resolveSelectedModelEffort,
} from '../src/state/composerPreferences';
import { lastUsageBySession } from '../src/state/ephemeralStores';
import { resolveDraftProfileModels } from '../src/state/modelProviderProfiles';
import { fetchProductBootstrap } from '../src/state/productApiClient';
import { streamProductRun } from '../src/state/productSseClient';
import {
  createDeduplicatedToastPusher,
  createModelProbeGuard,
  extractModelsFromProbePayload,
  isMaskedApiKeyPlaceholder,
  normalizeModelEndpointBase,
  probeEndpointModels,
  signInAgentHubGateway,
} from '../src/state/productConfigActions';
import { createBranchSwitcher } from '../src/state/useProductStoreAux';

describe('Web model-fetch pipeline & toast deduplication (Issue #2)', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    vi.restoreAllMocks();
  });

  function mockWindow(opts: { androidBridge?: boolean } = {}) {
    const storage = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', port: opts.androidBridge ? '4391' : '4390', protocol: 'http:', origin: opts.androidBridge ? 'http://127.0.0.1:4391' : 'http://127.0.0.1:4390', pathname: '/', search: '' },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
      ...(opts.androidBridge ? { OsmatAndroidBridge: { getLoopbackToken: () => 'android-tok-1' } } : {}),
    };
  }

  it('normalizes trailing slashes, /v1, /v1/models, and /v1/chat/completions consistently', () => {
    expect(normalizeModelEndpointBase('https://cpa.example.com/v1')).toBe('https://cpa.example.com');
    expect(normalizeModelEndpointBase('https://cpa.example.com/v1/')).toBe('https://cpa.example.com');
    expect(normalizeModelEndpointBase('https://cpa.example.com/v1///')).toBe('https://cpa.example.com');
    expect(normalizeModelEndpointBase('https://cpa.example.com/v1/models')).toBe('https://cpa.example.com');
    expect(normalizeModelEndpointBase('https://cpa.example.com/v1/chat/completions/')).toBe('https://cpa.example.com');
    expect(normalizeModelEndpointBase('https://api.example.com/proxy/v1/')).toBe('https://api.example.com/proxy');
    expect(normalizeModelEndpointBase('https://api.example.com/openai/v1/models')).toBe('https://api.example.com/openai/v1');
    expect(normalizeModelEndpointBase('https://user:pass@api.example.com/v1')).toBe('https://api.example.com');
  });

  it('detects masked API key placeholders without rejecting real keys', () => {
    expect(isMaskedApiKeyPlaceholder('••••')).toBe(true);
    expect(isMaskedApiKeyPlaceholder('sk-a••••9988')).toBe(true);
    expect(isMaskedApiKeyPlaceholder('sk-a****9988')).toBe(true);
    expect(isMaskedApiKeyPlaceholder('custom-mask', 'custom-mask')).toBe(true);
    expect(isMaskedApiKeyPlaceholder('sk-live-real-secret-key-1234567890')).toBe(false);
    expect(isMaskedApiKeyPlaceholder('')).toBe(false);
  });

  it('parses {data:[]}, {models:[]}, and top-level arrays while filtering non-chat models', () => {
    const fromData = extractModelsFromProbePayload({
      data: [
        { id: 'anthropic/claude-opus-4-6', owned_by: 'anthropic', reasoning: true },
        { id: 'text-embedding-3-small', owned_by: 'openai' },
      ],
    });
    expect(fromData.map((m) => m.id)).toEqual(['anthropic/claude-opus-4-6']);

    const fromModels = extractModelsFromProbePayload({
      models: [
        { id: 'openai/gpt-5.4', provider: 'openai', displayName: 'GPT-5.4' },
        { id: 'whisper-1', provider: 'openai' },
      ],
    });
    expect(fromModels.map((m) => m.id)).toEqual(['openai/gpt-5.4']);

    const fromArray = extractModelsFromProbePayload(['deepseek/deepseek-r1', 'tts-1']);
    expect(fromArray.map((m) => m.id)).toEqual(['deepseek/deepseek-r1']);
  });

  it('sends unsaved baseUrl + apiKey via POST /v1/models/probe in android-standalone mode and surfaces real errors', async () => {
    mockWindow({ androidBridge: true });
    const calls: Array<{ url: string; method: string; body: string | null; token: string | null }> = [];
    let nextProbeResponse: () => Response = () =>
      new Response(
        JSON.stringify({ ok: true, count: 1, data: [{ id: 'anthropic/claude-sonnet-4-5', owned_by: 'anthropic' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const hdrs = new Headers(init?.headers);
      if (url.endsWith('/v1/android/status')) {
        return new Response(
          JSON.stringify({ ok: true, version: '2.6.4', config: { apiBaseUrl: '', hasApiKey: false }, terminal: { workspaceRoot: '/ws' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/sessions')) {
        return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/v1/memory')) {
        return new Response(JSON.stringify({ ok: true, memoryMd: '', userMd: '' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/v1/models/probe')) {
        calls.push({
          url,
          method,
          body: typeof init?.body === 'string' ? init.body : null,
          token: hdrs.get('x-osmat-token'),
        });
        return nextProbeResponse();
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('android-standalone');
    calls.length = 0;

    // 1. Unsaved URL + API key works immediately via POST /v1/models/probe
    const okRes = await probeEndpointModels({
      baseUrl: 'https://cpa.example.com/v1/',
      apiKey: 'sk-unsaved-android-key',
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.models.map((m) => m.id)).toEqual(['anthropic/claude-sonnet-4-5']);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.token).toBe('android-tok-1');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      baseUrl: 'https://cpa.example.com',
      apiKey: 'sk-unsaved-android-key',
    });

    // 2. Masked placeholder omits apiKey so Android loopback falls back to saved key
    await probeEndpointModels({
      baseUrl: 'https://cpa.example.com/v1',
      apiKey: 'sk-u••••-key',
      savedMaskedKey: 'sk-u••••-key',
    });
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({
      baseUrl: 'https://cpa.example.com',
    });

    // 3. Non-200 gateway error surfaces real message instead of misleading "请先保存有效地址与密钥"
    nextProbeResponse = () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: 'UPSTREAM_HTTP_401',
          message: '模型网关鉴权失败 (HTTP 401)：no API key was sent，请检查访问密钥 (API Key)。',
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      );
    const failRes = await probeEndpointModels({ baseUrl: 'https://cpa.example.com/v1' });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('HTTP 401');
    expect(failRes.error).not.toContain('请先保存有效地址与密钥');
  });

  it('uses CORS-safe headers and reports HTTP 401 clearly in browser-local mode', async () => {
    mockWindow({ androidBridge: false });
    const seenHeaders: Array<Record<string, string>> = [];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        throw new Error('local hub offline');
      }
      const hdrs = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      hdrs.forEach((v, k) => { flat[k] = v; });
      seenHeaders.push(flat);
      if (url === 'https://direct-ok.example.com/v1/models') {
        return new Response(
          JSON.stringify({ models: [{ id: 'openai/gpt-5.4' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ error: { message: 'bad key sk-secret-direct-999' } }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('browser-local');

    const okRes = await probeEndpointModels({ baseUrl: 'https://direct-ok.example.com/v1/', apiKey: 'sk-direct-1' });
    expect(okRes.ok).toBe(true);
    expect(okRes.models.map((m) => m.id)).toEqual(['openai/gpt-5.4']);
    expect(seenHeaders[0]?.['x-magpie-prices']).toBeUndefined();
    expect(seenHeaders[0]?.authorization).toBe('Bearer sk-direct-1');

    const failRes = await probeEndpointModels({ baseUrl: 'https://direct-401.example.com/v1', apiKey: 'sk-secret-direct-999' });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('HTTP 401');
    expect(failRes.error).not.toContain('sk-secret-direct-999');
  });

  it('probes native Gemini /v1beta/models with x-goog-api-key and preserves token limits and thinking in browser-local mode', async () => {
    mockWindow({ androidBridge: false });
    const seenCalls: Array<{ url: string; headers: Record<string, string> }> = [];

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        throw new Error('local hub offline');
      }
      const hdrs = new Headers(init?.headers);
      const flat: Record<string, string> = {};
      hdrs.forEach((v, k) => { flat[k] = v; });
      seenCalls.push({ url, headers: flat });
      return new Response(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-pro',
              displayName: 'Gemini 2.5 Pro',
              inputTokenLimit: 1_048_576,
              outputTokenLimit: 65_536,
              thinking: true,
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('browser-local');

    const res = await probeEndpointModels({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIza-browser-test',
    });
    expect(res.ok).toBe(true);
    expect(seenCalls[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(seenCalls[0]?.headers['x-goog-api-key']).toBe('AIza-browser-test');
    expect(seenCalls[0]?.headers.authorization).toBeUndefined();
    expect(res.models[0]).toMatchObject({
      id: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      reasoning: true,
      preferredWireApi: 'gemini-generate-content',
    });
  });

  it('deduplicates rapid and repeated identical error toasts so duplicate toasts never stack', () => {
    const visible: Array<{ id: string; message: string }> = [];
    let seq = 0;
    const dismissed: string[] = [];
    const push = createDeduplicatedToastPusher(
      () => visible,
      (id) => {
        dismissed.push(id);
        const idx = visible.findIndex((t) => t.id === id);
        if (idx >= 0) visible.splice(idx, 1);
      },
      (message) => {
        seq += 1;
        visible.push({ id: `t${seq}`, message });
      },
      600,
    );

    // Rapid double-tap within 600ms -> only 1 toast
    expect(push('无法解析模型网关域名（cpa.example.com）', 1_000)).toBe(true);
    expect(push('无法解析模型网关域名（cpa.example.com）', 1_200)).toBe(false);
    expect(visible).toHaveLength(1);

    // Retry after cooldown while first toast is still visible -> replaces existing instead of stacking 2
    expect(push('无法解析模型网关域名（cpa.example.com）', 2_000)).toBe(true);
    expect(dismissed).toEqual(['t1']);
    expect(visible).toHaveLength(1);
    expect(visible[0]?.id).toBe('t2');

    // Distinct message still appears cleanly alongside
    expect(push('已从当前接口读取 3 个可用模型', 2_100)).toBe(true);
    expect(visible).toHaveLength(2);
  });

  it('normalizes trailing /v1 on signInAgentHubGateway and surfaces timeout distinctly from offline proxy', async () => {
    mockWindow({ androidBridge: true, port: 18999 });
    const loginPayloads: Array<Record<string, unknown>> = [];
    let simulateTimeout = false;

    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/config')) {
        return new Response(
          JSON.stringify({ ok: true, apiBaseUrl: 'https://cpa.example.com', hasApiKey: true, defaultModel: '' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/v1/models/probe')) {
        return new Response(JSON.stringify({ ok: true, data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/v1/agenthub/login')) {
        loginPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (simulateTimeout) {
          const abortErr = new Error('The operation was aborted.');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        return new Response(JSON.stringify({ ok: true, authenticated: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    await fetchProductBootstrap();

    const okRes = await signInAgentHubGateway({
      baseUrl: 'https://platform.example.com/v1/auth/login/',
      email: 'u@example.com',
      password: 'pw',
    });
    expect(okRes.ok).toBe(true);
    expect(loginPayloads[0]?.baseUrl).toBe('https://platform.example.com');

    simulateTimeout = true;
    const timeoutRes = await signInAgentHubGateway({
      baseUrl: 'https://platform.example.com/v1/',
      email: 'u@example.com',
      password: 'pw',
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.message).toContain('超时');
    expect(timeoutRes.message).not.toContain('无法连接本机 Osmat 登录代理');
  });

  it('aborts in-flight probeEndpointModels via caller AbortSignal and rejects stale out-of-order probes', async () => {
    mockWindow({ androidBridge: true });
    let capturedSignal: AbortSignal | null | undefined;
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/android/status')) {
        return new Response(
          JSON.stringify({ ok: true, version: '2.10.7', config: { apiBaseUrl: '', hasApiKey: false }, terminal: { workspaceRoot: '/ws' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/v1/sessions') || url.endsWith('/v1/sessions?includeArchived=1&summary=1')) {
        return new Response(JSON.stringify({ ok: true, sessions: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/v1/memory')) {
        return new Response(JSON.stringify({ ok: true, memoryMd: '', userMd: '' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/v1/skills')) {
        return new Response(JSON.stringify({ ok: true, skills: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/v1/models/probe')) {
        capturedSignal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    await fetchProductBootstrap();

    const guard = createModelProbeGuard();
    const first = guard.start();
    const firstProbe = probeEndpointModels({ baseUrl: 'https://provider-a.example.com', signal: first.signal });
    await Promise.resolve();
    expect(capturedSignal?.aborted).toBe(false);

    // Editing URL/key or starting a newer probe invalidates and aborts the previous probe
    const second = guard.start();
    expect(first.signal.aborted).toBe(true);
    expect(guard.isCurrent(first.seq, first.signal)).toBe(false);
    expect(guard.finish(first.seq)).toBe(false);
    expect(guard.isCurrent(second.seq, second.signal)).toBe(true);

    const firstOutcome = await firstProbe;
    expect(firstOutcome.ok).toBe(false);
    expect(firstOutcome.aborted).toBe(true);

    // Closing settings / editing inputs calls invalidate() and aborts active probe
    guard.invalidate();
    expect(second.signal.aborted).toBe(true);
    expect(guard.isCurrent(second.seq, second.signal)).toBe(false);
    expect(guard.finish(second.seq)).toBe(false);
  });

  it('reconciles model/effort, clears lastUsageBySession on model/agent change and confirmed branch switch', async () => {
    mockWindow({ androidBridge: false });
    const makeModel = (id: string, supportedEfforts: ModelDescriptor['supportedEfforts']): ModelDescriptor => ({
      id,
      displayName: id,
      provider: 'openai',
      tier: 'frontier',
      tierScore: 90,
      tierReasons: [],
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      reasoning: supportedEfforts.length > 0,
      supportedEfforts,
      modalities: { input: ['text'], output: ['text'] },
      preferredWireApi: 'openai-responses',
    });

    const fallbackWithHigh = makeModel('openai/gpt-5.4', ['low', 'high']);
    const noReasoningModel = makeModel('openai/gpt-4.1-mini', []);

    // 1. localComposerDefaults validates saved effort against resolved fallback model when no model was saved,
    //    and clears stale effort when a previously saved model is removed from the catalog
    rememberLocalModel('osmat', '', 'high');
    const defaultsWithHigh = localComposerDefaults({
      models: [fallbackWithHigh],
      agents: [{ id: 'osmat', name: 'Osmat', available: true, kind: 'builtin', description: '' }],
      settings: { defaultModelId: 'openai/gpt-5.4', defaultHarnessMode: 'auto' } as never,
      workspaces: [],
      hostCapabilities: { workspaceRoot: '/ws' } as never,
    });
    expect(defaultsWithHigh.modelId).toBe('openai/gpt-5.4');
    expect(defaultsWithHigh.effort).toBe('high');

    rememberLocalModel('osmat', 'openai/removed-model', 'high');
    const defaultsFromRemoved = localComposerDefaults({
      models: [fallbackWithHigh],
      agents: [{ id: 'osmat', name: 'Osmat', available: true, kind: 'builtin', description: '' }],
      settings: { defaultModelId: 'openai/gpt-5.4', defaultHarnessMode: 'auto' } as never,
      workspaces: [],
      hostCapabilities: { workspaceRoot: '/ws' } as never,
    });
    expect(defaultsFromRemoved.modelId).toBe('openai/gpt-5.4');
    expect(defaultsFromRemoved.effort).toBe('');

    rememberLocalModel('osmat', '', 'high');
    const defaultsWithoutHigh = localComposerDefaults({
      models: [noReasoningModel],
      agents: [{ id: 'osmat', name: 'Osmat', available: true, kind: 'builtin', description: '' }],
      settings: { defaultModelId: 'openai/gpt-4.1-mini', defaultHarnessMode: 'auto' } as never,
      workspaces: [],
      hostCapabilities: { workspaceRoot: '/ws' } as never,
    });
    expect(defaultsWithoutHigh.modelId).toBe('openai/gpt-4.1-mini');
    expect(defaultsWithoutHigh.effort).toBe('');

    // 2. reconcileModelAndEffort & resolveSelectedModelEffort drop unsupported effort after catalog refresh
    expect(
      reconcileModelAndEffort({
        models: [noReasoningModel],
        selectedModelId: 'openai/gpt-5.4',
        effortLevel: 'high',
        fallbackModelId: 'openai/gpt-4.1-mini',
      }),
    ).toEqual({
      modelId: 'openai/gpt-4.1-mini',
      effort: '',
      modelChanged: true,
      effortChanged: true,
    });
    expect(resolveSelectedModelEffort([fallbackWithHigh, noReasoningModel], 'openai/gpt-5.4', 'high')).toBe('high');
    expect(resolveSelectedModelEffort([fallbackWithHigh, noReasoningModel], 'openai/gpt-4.1-mini', 'high')).toBe('');

    // 3. applyBootstrapModelReconciliation persists updated model/effort and clears stale session usage
    lastUsageBySession.set('sess_1', { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0, cacheInputTokens: 1000 });
    const composerRef = { current: { agentId: 'osmat', modelId: 'openai/gpt-5.4', effort: 'high' as const } };
    let nextModel = 'openai/gpt-5.4';
    let nextEffort = 'high';
    applyBootstrapModelReconciliation({
      models: [noReasoningModel],
      fallbackModelId: 'openai/gpt-4.1-mini',
      composerRef,
      activeSessionId: 'sess_1',
      lastUsageBySession,
      setSelectedModelIdState: (m) => { nextModel = m; },
      setEffortLevelState: (e) => { nextEffort = e; },
    });
    expect(nextModel).toBe('openai/gpt-4.1-mini');
    expect(nextEffort).toBe('');
    expect(lastUsageBySession.has('sess_1')).toBe(false);
    expect(window.localStorage.getItem(composerKey('model', 'osmat'))).toBe('openai/gpt-4.1-mini');
    expect(window.localStorage.getItem(composerKey('effort', 'osmat'))).toBe('');

    // 4. applySelectedAgentChange clears lastUsageBySession when switching agent changes active model, and keeps it when unchanged
    rememberLocalModel('codex', 'openai/gpt-5.4', 'high');
    rememberLocalModel('osmat', 'openai/gpt-4.1-mini', '');
    lastUsageBySession.set('sess_agent', { inputTokens: 500, outputTokens: 80, cacheReadTokens: 400, cacheWriteTokens: 0, cacheInputTokens: 500 });
    const agentComposerRef = { current: { agentId: 'osmat', modelId: 'openai/gpt-4.1-mini', effort: '' as const } };
    const agentCatalog = {
      models: [fallbackWithHigh, noReasoningModel],
      agents: [
        { id: 'osmat', name: 'Osmat', available: true, kind: 'builtin' as const, description: '' },
        { id: 'codex', name: 'Codex', available: true, kind: 'cli' as const, description: '' },
      ],
      settings: { defaultModelId: 'openai/gpt-4.1-mini', defaultHarnessMode: 'auto' as const } as never,
      workspaces: [],
      hostCapabilities: { workspaceRoot: '/ws' } as never,
    };
    const restored: Array<{ agentId: string; modelId: string }> = [];
    applySelectedAgentChange({
      catalog: agentCatalog,
      agentId: 'osmat',
      workspacePath: '/ws',
      composerRef: agentComposerRef,
      activeSessionId: 'sess_agent',
      lastUsageBySession,
      restoreComposer: (n) => restored.push({ agentId: n.agentId, modelId: n.modelId }),
    });
    expect(lastUsageBySession.has('sess_agent')).toBe(true);
    applySelectedAgentChange({
      catalog: agentCatalog,
      agentId: 'codex',
      workspacePath: '/ws',
      composerRef: agentComposerRef,
      activeSessionId: 'sess_agent',
      lastUsageBySession,
      restoreComposer: (n) => restored.push({ agentId: n.agentId, modelId: n.modelId }),
    });
    expect(lastUsageBySession.has('sess_agent')).toBe(false);
    expect(agentComposerRef.current.modelId).toBe('openai/gpt-5.4');

    // 5. createBranchSwitcher clears lastUsageBySession only after server-confirmed PATCH succeeds
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/sessions/sess_branch') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as { activeLeafId?: string };
        if (body.activeLeafId === 'leaf_fail') {
          return new Response(JSON.stringify({ ok: false }), { status: 500, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(
          JSON.stringify({ session: { sessionId: 'sess_branch', activeLeafId: body.activeLeafId, entries: [] } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, sessions: [], memory: {}, skills: [], settings: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    await fetchProductBootstrap();

    let sessions = [{ sessionId: 'sess_branch', activeLeafId: 'leaf_a', entries: [] } as unknown as PersistentChatSession];
    const toast = vi.fn();
    const switchLeaf = createBranchSwitcher((upd) => {
      sessions = typeof upd === 'function' ? upd(sessions) : upd;
    }, toast);

    lastUsageBySession.set('sess_branch', { inputTokens: 800, outputTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 0, cacheInputTokens: 800 });
    await switchLeaf('sess_branch', 'leaf_fail');
    expect(sessions[0]?.activeLeafId).toBe('leaf_a');
    expect(lastUsageBySession.has('sess_branch')).toBe(true);
    expect(toast).toHaveBeenCalledTimes(1);

    await switchLeaf('sess_branch', 'leaf_b');
    expect(sessions[0]?.activeLeafId).toBe('leaf_b');
    expect(lastUsageBySession.has('sess_branch')).toBe(false);
  });

  it('serializes explicit empty-string effort resets as "effort":"" in POST /v1/runs/stream', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (_input, init) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        'event: run_done\ndata: {"type":"run_done","runId":"r1","sessionId":"s1","turnsExecuted":1,"resolvedModel":"gpt-5.4","usage":{"inputTokens":1,"outputTokens":1,"cacheReadTokens":0,"cacheWriteTokens":0},"finalText":"ok"}\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    const baseParams = {
      connectionMode: 'connected' as const,
      streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
      runId: 'run_effort_1',
      sessionId: 'sess_effort_1',
      prompt: 'hi',
      modelId: 'gpt-5.4',
      harnessMode: 'pi-sovereign' as const,
      executionPlane: 'cloud-hub' as const,
      settings: { upstreamBaseUrl: 'https://api.example.com/v1', upstreamApiKey: '' } as never,
      hostCapabilities: {} as never,
      models: [],
      signal: new AbortController().signal,
      onEvent: () => {},
    };

    await streamProductRun({ ...baseParams, effort: '' });
    await streamProductRun({ ...baseParams, runId: 'run_effort_2', effort: 'high' });

    expect(sentBodies).toHaveLength(2);
    expect(Object.prototype.hasOwnProperty.call(sentBodies[0], 'effort')).toBe(true);
    expect(sentBodies[0]?.effort).toBe('');
    expect(sentBodies[1]?.effort).toBe('high');
  });

  it('preserves model/effort on transient UPSTREAM_TIMEOUT bootstrap and isolates non-active/new profile draft models', async () => {
    mockWindow({ androidBridge: false });

    // 1) fetchProductBootstrap surfaces discoveryErrorCode from magpieDiscovery
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: '2.11.1',
            sessions: [],
            memory: { memoryMd: '', userMd: '', memoryEntries: [], userEntries: [] },
            skills: [],
            checkpoints: [],
            settings: { upstreamBaseUrl: 'https://slow.example.com/v1', defaultModelId: 'openai/gpt-5.4' },
            hostCapabilities: { platform: 'node', workspaceRoot: '/ws' },
            models: [],
            magpieConnected: false,
            magpieDiscovery: { connected: false, errorCode: 'UPSTREAM_TIMEOUT', fallbackUsed: false },
            agents: [],
            workspaces: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const boot = await fetchProductBootstrap();
    expect(boot.models).toEqual([]);
    expect(boot.discoveryErrorCode).toBe('UPSTREAM_TIMEOUT');

    // 2) reconcileModelAndEffort & applyBootstrapModelReconciliation preserve effort when preserveOnEmptyCatalog is true
    expect(
      reconcileModelAndEffort({
        models: [],
        selectedModelId: 'openai/gpt-5.4',
        effortLevel: 'high',
        fallbackModelId: 'openai/gpt-5.4',
        preserveOnEmptyCatalog: true,
      }),
    ).toEqual({
      modelId: 'openai/gpt-5.4',
      effort: 'high',
      modelChanged: false,
      effortChanged: false,
    });

    rememberLocalModel('osmat', 'openai/gpt-5.4', 'high');
    const composerRef = { current: { agentId: 'osmat', modelId: 'openai/gpt-5.4', effort: 'high' as const } };
    let nextModel = 'openai/gpt-5.4';
    let nextEffort = 'high';
    applyBootstrapModelReconciliation({
      models: [],
      fallbackModelId: 'openai/gpt-5.4',
      preserveOnEmptyCatalog: true,
      composerRef,
      activeSessionId: 'sess_timeout',
      lastUsageBySession,
      setSelectedModelIdState: (m) => { nextModel = m; },
      setEffortLevelState: (e) => { nextEffort = e; },
    });
    expect(nextModel).toBe('openai/gpt-5.4');
    expect(nextEffort).toBe('high');
    expect(window.localStorage.getItem(composerKey('effort', 'osmat'))).toBe('high');

    // 3) resolveDraftProfileModels isolates new, non-active, origin-changed, and same-origin path-changed drafts from store.models
    const storeModels = [{ id: 'openai/gpt-5.4' }];
    const probed = [{ id: 'deepseek/deepseek-r1' }];
    expect(resolveDraftProfileModels({
      isNewDraft: true,
      editingProfileId: '',
      activeProfileId: 'p1',
      draftBaseUrl: 'https://api.openai.com/v1',
      probedModels: null,
      storeModels,
    })).toEqual([]);
    expect(resolveDraftProfileModels({
      isNewDraft: false,
      editingProfileId: 'p2',
      activeProfileId: 'p1',
      editingProfileBaseUrl: 'https://api.deepseek.com/v1',
      draftBaseUrl: 'https://api.deepseek.com/v1',
      probedModels: null,
      storeModels,
    })).toEqual([]);
    expect(resolveDraftProfileModels({
      isNewDraft: false,
      editingProfileId: 'p1',
      activeProfileId: 'p1',
      editingProfileBaseUrl: 'https://api.openai.com/v1',
      draftBaseUrl: 'https://api.deepseek.com/v1',
      probedModels: null,
      storeModels,
    })).toEqual([]);
    // Same origin but different API path must NOT reuse active catalog
    expect(resolveDraftProfileModels({
      isNewDraft: false,
      editingProfileId: 'p1',
      activeProfileId: 'p1',
      editingProfileBaseUrl: 'https://example.invalid/catalog-a',
      draftBaseUrl: 'https://example.invalid/catalog-b',
      probedModels: null,
      storeModels,
    })).toEqual([]);
    expect(resolveDraftProfileModels({
      isNewDraft: false,
      editingProfileId: 'p1',
      activeProfileId: 'p1',
      editingProfileBaseUrl: 'https://example.invalid/openai',
      draftBaseUrl: 'https://example.invalid/openai/v1',
      probedModels: null,
      storeModels,
    })).toEqual([]);
    expect(resolveDraftProfileModels({
      isNewDraft: false,
      editingProfileId: 'p1',
      activeProfileId: 'p1',
      editingProfileBaseUrl: '',
      draftBaseUrl: 'https://example.invalid/catalog-b',
      probedModels: null,
      storeModels,
    })).toEqual([]);
    // Equivalent normalized base URLs (trailing slash, host casing, default port, /v1 alias) keep storeModels
    expect(resolveDraftProfileModels({
      isNewDraft: false,
      editingProfileId: 'p1',
      activeProfileId: 'p1',
      editingProfileBaseUrl: 'https://api.openai.com/v1',
      draftBaseUrl: 'https://API.OPENAI.COM:443/v1/',
      probedModels: null,
      storeModels,
    })).toEqual(storeModels);
    expect(resolveDraftProfileModels({
      isNewDraft: false,
      editingProfileId: 'p1',
      activeProfileId: 'p1',
      editingProfileBaseUrl: 'https://example.invalid/catalog-a',
      draftBaseUrl: 'https://example.invalid/catalog-a/',
      probedModels: null,
      storeModels,
    })).toEqual(storeModels);
    expect(resolveDraftProfileModels({
      isNewDraft: true,
      editingProfileId: '',
      activeProfileId: 'p1',
      draftBaseUrl: 'https://api.deepseek.com/v1',
      probedModels: probed,
      storeModels,
    })).toEqual(probed);
  });
});
