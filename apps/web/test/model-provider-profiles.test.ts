/**
 * Model Provider Presets, Saved Profiles Migration/Switching & Connection Test Unit Tests.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MODEL_PROVIDER_PRESETS,
  getModelProviderPreset,
  inferPresetIdFromBaseUrl,
} from '../src/constants/modelProviderPresets';
import { SettingsModelConfigSubView } from '../src/components/SettingsModelConfigSubView';
import { testModelProviderConnection } from '../src/state/modelConnectionTest';
import {
  MIGRATED_PROFILE_ID,
  buildDeleteProfileConfirmMessage,
  checkProfileSaveOriginBinding,
  createProfileFromPreset,
  duplicateModelProfile,
  extractValidProfileOrigin,
  hasEmbeddedUrlCredentials,
  hasSameProfileOrigin,
  mergeLocalProfilesPatch,
  normalizeModelProviderProfiles,
  removeModelProfile,
  sanitizeProfilesForStorage,
  stripEmbeddedUrlCredentials,
  toProfilePatches,
} from '../src/state/modelProviderProfiles';
import { buildAndroidConfigUpdatePayload } from '../src/state/productAndroidBridge';
import { fetchProductBootstrap, updateProductSettings } from '../src/state/productApiClient';
import {
  DEFAULT_PRODUCT_SETTINGS,
  normalizeProductSettings,
  sanitizeSettingsForStorage,
} from '../src/state/productSseClient';
import type { OsmatProductStore } from '../src/types/product';

describe('Model provider presets, saved profiles, and connection test', () => {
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

  function mockBrowserLocalWindow() {
    const storage = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', port: '4390', protocol: 'http:', origin: 'http://127.0.0.1:4390', pathname: '/', search: '' },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
    };
    return storage;
  }

  it('exposes all 8 built-in provider presets with expected base URLs and API key optionality', () => {
    const ids = MODEL_PROVIDER_PRESETS.map((p) => p.id);
    expect(ids).toEqual(['openai', 'anthropic', 'gemini', 'deepseek', 'openrouter', 'ollama', 'lmstudio', 'custom']);

    expect(getModelProviderPreset('openai').defaultBaseUrl).toBe('https://api.openai.com');
    expect(getModelProviderPreset('openai').apiKeyOptional).toBe(false);
    expect(getModelProviderPreset('anthropic').defaultBaseUrl).toBe('https://api.anthropic.com');
    expect(getModelProviderPreset('gemini').defaultBaseUrl).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
    expect(getModelProviderPreset('deepseek').defaultBaseUrl).toBe('https://api.deepseek.com');
    expect(getModelProviderPreset('openrouter').defaultBaseUrl).toBe('https://openrouter.ai/api/v1');
    expect(getModelProviderPreset('ollama').defaultBaseUrl).toBe('http://127.0.0.1:11434');
    expect(getModelProviderPreset('ollama').apiKeyOptional).toBe(true);
    expect(getModelProviderPreset('lmstudio').defaultBaseUrl).toBe('http://127.0.0.1:1234');
    expect(getModelProviderPreset('lmstudio').apiKeyOptional).toBe(true);
    expect(getModelProviderPreset('custom').defaultBaseUrl).toBe('');

    expect(inferPresetIdFromBaseUrl('https://api.deepseek.com/v1')).toBe('deepseek');
    expect(inferPresetIdFromBaseUrl('http://127.0.0.1:11434/v1')).toBe('ollama');
    expect(inferPresetIdFromBaseUrl('http://localhost:1234')).toBe('lmstudio');
    expect(inferPresetIdFromBaseUrl('https://relay.example.com')).toBe('custom');
  });

  it('migrates legacy single-endpoint settings into an initial active profile without losing credentials or custom URL', () => {
    mockBrowserLocalWindow();
    const migrated = normalizeProductSettings({
      upstreamBaseUrl: 'https://relay.example.com/v1',
      upstreamApiKey: '',
      hasUpstreamApiKey: true,
      upstreamApiKeyMasked: 'sk-r••••9999',
      defaultModelId: 'openai/gpt-5.4',
    });

    expect(migrated.activeModelProfileId).toBe(MIGRATED_PROFILE_ID);
    expect(migrated.modelProfiles).toHaveLength(1);
    expect(migrated.modelProfiles?.[0]).toMatchObject({
      id: MIGRATED_PROFILE_ID,
      presetId: 'custom',
      baseUrl: 'https://relay.example.com/v1',
      hasApiKey: true,
      apiKeyMasked: 'sk-r••••9999',
      defaultModelId: 'openai/gpt-5.4',
    });

    const migratedOpenAi = normalizeModelProviderProfiles({
      rawProfiles: undefined,
      rawActiveId: undefined,
      fallback: {
        upstreamBaseUrl: 'https://api.openai.com',
        upstreamApiKey: 'sk-live-secret-1234',
        hasUpstreamApiKey: true,
        upstreamApiKeyMasked: '',
        defaultModelId: 'gpt-4o',
      },
    });
    expect(migratedOpenAi.modelProfiles[0]?.presetId).toBe('openai');
    expect(migratedOpenAi.modelProfiles[0]?.apiKey).toBe('sk-live-secret-1234');
    expect(migratedOpenAi.modelProfiles[0]?.apiKeyMasked).toBe('sk-l••••1234');
  });

  it('switches, duplicates, and deletes saved profiles without overwriting another profile credentials', async () => {
    const storage = mockBrowserLocalWindow();
    globalThis.fetch = vi.fn(async () => {
      throw new Error('local hub offline');
    }) as typeof fetch;
    await fetchProductBootstrap();

    const openaiProfile = createProfileFromPreset('openai', [], true);
    const ollamaProfile = createProfileFromPreset('ollama', [openaiProfile], true);

    const savedTwo = await updateProductSettings(
      {
        modelProfiles: [
          {
            id: openaiProfile.id,
            name: 'Work OpenAI',
            presetId: 'openai',
            baseUrl: 'https://api.openai.com',
            apiKey: 'sk-openai-work-secret-8888',
            defaultModelId: 'gpt-4o',
          },
          {
            id: ollamaProfile.id,
            name: 'Local Ollama',
            presetId: 'ollama',
            baseUrl: 'http://127.0.0.1:11434',
            defaultModelId: 'llama3.2',
          },
        ],
        activeModelProfileId: openaiProfile.id,
      },
      DEFAULT_PRODUCT_SETTINGS,
    );

    expect(savedTwo.ok).toBe(true);
    expect(savedTwo.settings.activeModelProfileId).toBe(openaiProfile.id);
    expect(savedTwo.settings.upstreamBaseUrl).toBe('https://api.openai.com');
    expect(savedTwo.settings.defaultModelId).toBe('gpt-4o');

    // LocalStorage must never persist plaintext API keys
    const rawStored = storage.get('osmat.product.settings.v1') ?? '';
    expect(rawStored).not.toContain('sk-openai-work-secret-8888');

    // Switch to Ollama and back to OpenAI: OpenAI credentials remain intact
    const switchedToOllama = await updateProductSettings(
      { activeModelProfileId: ollamaProfile.id },
      savedTwo.settings,
    );
    expect(switchedToOllama.settings.activeModelProfileId).toBe(ollamaProfile.id);
    expect(switchedToOllama.settings.upstreamBaseUrl).toBe('http://127.0.0.1:11434');
    expect(switchedToOllama.settings.defaultModelId).toBe('llama3.2');

    const switchedBack = await updateProductSettings(
      { activeModelProfileId: openaiProfile.id },
      switchedToOllama.settings,
    );
    expect(switchedBack.settings.upstreamBaseUrl).toBe('https://api.openai.com');
    expect(switchedBack.settings.upstreamApiKey).toBe('sk-openai-work-secret-8888');
    expect(switchedBack.settings.defaultModelId).toBe('gpt-4o');

    // Duplicate & delete helpers preserve remaining profiles
    const { profiles: withDup, duplicated } = duplicateModelProfile(switchedBack.settings.modelProfiles ?? [], openaiProfile.id, true);
    expect(duplicated?.name).toBe('Work OpenAI (Copy)');
    expect(withDup).toHaveLength(3);

    const removed = removeModelProfile(withDup, duplicated!.id, duplicated!.id);
    expect(removed.profiles).toHaveLength(2);
    expect(removed.activeModelProfileId).toBe(openaiProfile.id);

    const sanitized = sanitizeProfilesForStorage(switchedBack.settings.modelProfiles);
    expect(sanitized.every((p) => p.apiKey === '')).toBe(true);
    expect(sanitized[0]?.hasApiKey).toBe(true);
    expect(sanitized[0]?.apiKeyMasked).toContain('sk-o');

    // mergeLocalProfilesPatch clears key only on clearApiKey: true
    const cleared = mergeLocalProfilesPatch(switchedBack.settings.modelProfiles, [
      { id: openaiProfile.id, name: 'Work OpenAI', presetId: 'openai', baseUrl: 'https://api.openai.com', clearApiKey: true, defaultModelId: 'gpt-4o' },
    ], openaiProfile.id);
    expect(cleared.activeProfile?.hasApiKey).toBe(false);
    expect(cleared.activeProfile?.apiKey).toBe('');
  });

  it('reports latency, localized EN/ZH pass & fail diagnostics, and redacts API keys in testModelProviderConnection', async () => {
    mockBrowserLocalWindow();
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.includes('/v1/product/bootstrap')) throw new Error('local hub offline');
      if (url === 'https://api.openai.com/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'gpt-4o', owned_by: 'openai' }, { id: 'o3-mini', owned_by: 'openai' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://auth-fail.example.com/v1/models') {
        return new Response(
          JSON.stringify({ error: { message: 'Invalid key sk-secret-should-not-leak-9999' } }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    await fetchProductBootstrap();

    // Missing URL validation (EN & ZH)
    const missingEn = await testModelProviderConnection({ baseUrl: '', isEn: true });
    expect(missingEn.ok).toBe(false);
    expect(missingEn.kind).toBe('invalid');
    expect(missingEn.headline).toContain('Missing API Base URL');

    const missingZh = await testModelProviderConnection({ baseUrl: '', isEn: false });
    expect(missingZh.ok).toBe(false);
    expect(missingZh.headline).toContain('未填写模型接口地址');

    // Successful connection (EN & ZH)
    const okEn = await testModelProviderConnection({
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-valid-key-1234',
      isEn: true,
    });
    expect(okEn.ok).toBe(true);
    expect(okEn.kind).toBe('ok');
    expect(okEn.latencyMs).toBeGreaterThanOrEqual(1);
    expect(okEn.modelCount).toBe(2);
    expect(okEn.headline).toMatch(/Connected \(\d+ ms\)/);
    expect(okEn.detail).toContain('2 available models');

    const okZh = await testModelProviderConnection({
      baseUrl: 'https://api.openai.com',
      apiKey: 'sk-valid-key-1234',
      isEn: false,
    });
    expect(okZh.ok).toBe(true);
    expect(okZh.headline).toMatch(/连接成功（\d+ ms）/);
    expect(okZh.detail).toContain('2 个可用模型');

    // Auth failure redacts secret and returns localized actionable message
    const failEn = await testModelProviderConnection({
      baseUrl: 'https://auth-fail.example.com',
      apiKey: 'sk-secret-should-not-leak-9999',
      isEn: true,
    });
    expect(failEn.ok).toBe(false);
    expect(failEn.kind).toBe('auth');
    expect(failEn.headline).toContain('Authentication failed');
    expect(failEn.detail).not.toContain('sk-secret-should-not-leak-9999');

    const failZh = await testModelProviderConnection({
      baseUrl: 'https://auth-fail.example.com',
      apiKey: 'sk-secret-should-not-leak-9999',
      isEn: false,
    });
    expect(failZh.ok).toBe(false);
    expect(failZh.kind).toBe('auth');
    expect(failZh.headline).toContain('鉴权失败');
    expect(failZh.detail).not.toContain('sk-secret-should-not-leak-9999');
  });

  it('renders presets, saved profile cards, masked password field by default, and Test Connection button', () => {
    mockBrowserLocalWindow();
    const store = {
      settings: {
        ...DEFAULT_PRODUCT_SETTINGS,
        upstreamBaseUrl: 'https://api.openai.com',
        hasUpstreamApiKey: true,
        upstreamApiKeyMasked: 'sk-a••••9999',
        defaultModelId: 'gpt-4o',
        activeModelProfileId: 'prof_1',
        modelProfiles: [
          {
            id: 'prof_1',
            name: 'OpenAI Primary',
            presetId: 'openai' as const,
            baseUrl: 'https://api.openai.com',
            apiKey: '',
            hasApiKey: true,
            apiKeyMasked: 'sk-a••••9999',
            defaultModelId: 'gpt-4o',
          },
          {
            id: 'prof_2',
            name: 'Local Ollama',
            presetId: 'ollama' as const,
            baseUrl: 'http://127.0.0.1:11434',
            apiKey: '',
            hasApiKey: false,
            apiKeyMasked: '',
            defaultModelId: 'llama3.2',
          },
        ],
      },
      models: [],
      updateSettings: vi.fn(),
      refreshBootstrap: vi.fn(),
      setSelectedModelId: vi.fn(),
    } as unknown as OsmatProductStore;

    const html = renderToStaticMarkup(
      createElement(SettingsModelConfigSubView, {
        store,
        settingsOpen: true,
        isEn: true,
        baseId: 'test-model',
        busy: false,
        busyRef: { current: false },
        setBusy: () => {},
        pushUniqueToast: () => {},
        onBack: () => {},
      }),
    );

    expect(html).toContain('OpenAI Primary');
    expect(html).toContain('Local Ollama');
    expect(html).toContain('LM Studio');
    expect(html).toContain('OpenRouter');
    expect(html).toContain('Test Connection');
    expect(html).toContain('type="password"');
    expect(html).toContain('sk-a••••9999');
  });

  it('forwards modelProfiles and activeModelProfileId in buildAndroidConfigUpdatePayload for same-origin switching', () => {
    const baseProfiles = [
      {
        id: 'prof_a',
        name: 'SameOrigin A',
        presetId: 'custom' as const,
        baseUrl: 'https://llm.internal.example.com/v1',
        apiKey: '',
        hasApiKey: true,
        apiKeyMasked: 'sk-a••••1111',
        defaultModelId: 'model-a',
      },
      {
        id: 'prof_b',
        name: 'SameOrigin B',
        presetId: 'custom' as const,
        baseUrl: 'https://llm.internal.example.com/v1',
        apiKey: '',
        hasApiKey: false,
        apiKeyMasked: '',
        defaultModelId: 'model-b',
      },
    ];
    const switched = mergeLocalProfilesPatch(baseProfiles, undefined, 'prof_b');
    const nextLocal = normalizeProductSettings({
      ...DEFAULT_PRODUCT_SETTINGS,
      modelProfiles: switched.modelProfiles,
      activeModelProfileId: switched.activeModelProfileId,
      upstreamBaseUrl: switched.activeProfile?.baseUrl ?? '',
      defaultModelId: switched.activeProfile?.defaultModelId ?? '',
    });
    const payload = buildAndroidConfigUpdatePayload({ activeModelProfileId: 'prof_b' }, nextLocal);
    expect(payload.activeModelProfileId).toBe('prof_b');
    expect(payload.apiBaseUrl).toBe('https://llm.internal.example.com/v1');
    expect(payload.defaultModel).toBe('model-b');
    expect(payload.apiKey).toBeUndefined();
  });

  it('preserves hasApiKey/apiKeyMasked and emits copyKeyFromProfileId when duplicating a server public profile (apiKey: "", hasApiKey: true)', () => {
    const publicProfiles = [
      {
        id: 'prof_srv_a',
        name: 'OpenAI Server',
        presetId: 'openai' as const,
        baseUrl: 'https://api.openai.com',
        apiKey: '',
        hasApiKey: true,
        apiKeyMasked: 'sk-o••••8888',
        defaultModelId: 'gpt-4o',
      },
    ];
    const { profiles: nextList, duplicated } = duplicateModelProfile(publicProfiles, 'prof_srv_a', true);
    expect(duplicated).not.toBeNull();
    expect(duplicated!.apiKey).toBe('');
    expect(duplicated!.hasApiKey).toBe(true);
    expect(duplicated!.apiKeyMasked).toBe('sk-o••••8888');

    const overrides = new Map<string, { copyKeyFromProfileId?: string }>([
      [duplicated!.id, { copyKeyFromProfileId: 'prof_srv_a' }],
    ]);
    const patches = toProfilePatches(nextList, overrides);
    const dupPatch = patches.find((p) => p.id === duplicated!.id);
    expect(dupPatch?.copyKeyFromProfileId).toBe('prof_srv_a');
    expect(dupPatch?.apiKey).toBeUndefined();
  });

  it('fails closed on missing/invalid origin in local profile helpers and flags save-time origin issues', () => {
    expect(extractValidProfileOrigin('')).toBe('');
    expect(extractValidProfileOrigin('not-a-url')).toBe('');
    expect(extractValidProfileOrigin('file:///tmp/x')).toBe('');
    expect(extractValidProfileOrigin('https://api.example.test/v1')).toBe('https://api.example.test');
    expect(hasSameProfileOrigin('https://api.example.test/v1', 'https://api.example.test/v2')).toBe(true);
    expect(hasSameProfileOrigin('', 'https://api.example.test/v1')).toBe(false);
    expect(hasSameProfileOrigin('not-a-url', 'still-bad')).toBe(false);

    // Save-time origin binding checks
    expect(
      checkProfileSaveOriginBinding({
        baseUrl: '',
        hasExplicitNewKey: true,
        hasStoredKey: false,
        clearStoredKey: false,
      }),
    ).toBe('missing_origin_for_key');
    expect(
      checkProfileSaveOriginBinding({
        baseUrl: 'not-a-url',
        previousBaseUrl: 'https://api.example.test',
        hasExplicitNewKey: false,
        hasStoredKey: true,
        clearStoredKey: false,
      }),
    ).toBe('missing_origin_for_key');
    expect(
      checkProfileSaveOriginBinding({
        baseUrl: 'https://other.example.test',
        previousBaseUrl: 'https://api.example.test',
        hasExplicitNewKey: false,
        hasStoredKey: true,
        clearStoredKey: false,
      }),
    ).toBe('origin_changed_key_not_reused');
    expect(
      checkProfileSaveOriginBinding({
        baseUrl: 'https://api.example.test/v2',
        previousBaseUrl: 'https://api.example.test/v1',
        hasExplicitNewKey: false,
        hasStoredKey: true,
        clearStoredKey: false,
      }),
    ).toBeNull();
    expect(
      checkProfileSaveOriginBinding({
        baseUrl: '',
        previousBaseUrl: 'https://api.example.test',
        hasExplicitNewKey: false,
        hasStoredKey: true,
        clearStoredKey: true,
      }),
    ).toBeNull();

    // normalizeModelProviderProfiles strips credentials on missing/invalid origin
    const normalized = normalizeModelProviderProfiles({
      rawProfiles: [
        { id: 'p_empty', baseUrl: '', apiKey: 'synth-orphan-1', hasApiKey: true, apiKeyMasked: 'synt••••an-1' },
        { id: 'p_ok', baseUrl: 'https://api.example.test/v1', apiKey: 'synth-valid-2', hasApiKey: true },
      ],
      rawActiveId: 'p_ok',
      fallback: { upstreamBaseUrl: '', upstreamApiKey: '', hasUpstreamApiKey: false, upstreamApiKeyMasked: '', defaultModelId: '' },
    });
    expect(normalized.modelProfiles.find((p) => p.id === 'p_empty')).toMatchObject({
      apiKey: '',
      hasApiKey: false,
      apiKeyMasked: '',
    });
    expect(normalized.modelProfiles.find((p) => p.id === 'p_ok')).toMatchObject({
      apiKey: 'synth-valid-2',
      hasApiKey: true,
    });

    // mergeLocalProfilesPatch fails closed on missing/invalid/cross-origin and preserves valid same-origin
    const merged = mergeLocalProfilesPatch(
      [
        { id: 'p_unbound', name: 'Unbound', presetId: 'custom', baseUrl: '', apiKey: 'synth-unbound', hasApiKey: true, apiKeyMasked: 'synt••••ound', defaultModelId: '' },
        { id: 'p_valid', name: 'Valid', presetId: 'custom', baseUrl: 'https://api.example.test/v1', apiKey: 'synth-valid', hasApiKey: true, apiKeyMasked: 'synt••••alid', defaultModelId: '' },
      ],
      [
        { id: 'p_unbound', name: 'Unbound', presetId: 'custom', baseUrl: 'https://attacker.example.test', defaultModelId: '' },
        { id: 'p_new_bad', name: 'NoUrl', presetId: 'custom', baseUrl: '', apiKey: 'synth-orphan', defaultModelId: '' },
        { id: 'p_copy_unbound', name: 'CopyUnbound', presetId: 'custom', baseUrl: 'https://attacker.example.test', copyKeyFromProfileId: 'p_unbound', defaultModelId: '' },
        { id: 'p_valid', name: 'Valid', presetId: 'custom', baseUrl: 'https://api.example.test/v2', defaultModelId: '' },
        { id: 'p_copy_valid', name: 'CopyValid', presetId: 'custom', baseUrl: 'https://api.example.test/v2', copyKeyFromProfileId: 'p_valid', defaultModelId: '' },
      ],
      'p_valid',
    );
    expect(merged.modelProfiles.find((p) => p.id === 'p_unbound')?.hasApiKey).toBe(false);
    expect(merged.modelProfiles.find((p) => p.id === 'p_new_bad')?.hasApiKey).toBe(false);
    expect(merged.modelProfiles.find((p) => p.id === 'p_copy_unbound')?.hasApiKey).toBe(false);
    expect(merged.modelProfiles.find((p) => p.id === 'p_valid')?.apiKey).toBe('synth-valid');
    expect(merged.modelProfiles.find((p) => p.id === 'p_copy_valid')?.apiKey).toBe('synth-valid');

    // normalizeProductSettings keeps top-level and migrated profile credential state unified
    const invalidTop = normalizeProductSettings({
      upstreamBaseUrl: 'not-a-url',
      upstreamApiKey: 'synth-top-orphan',
      hasUpstreamApiKey: true,
      upstreamApiKeyMasked: 'synt••••phan',
      defaultModelId: 'gpt-4o',
    });
    expect(invalidTop.upstreamApiKey).toBe('');
    expect(invalidTop.hasUpstreamApiKey).toBe(false);
    expect(invalidTop.upstreamApiKeyMasked).toBe('');
    expect(invalidTop.modelProfiles[0]?.hasApiKey).toBe(false);

    const validTop = normalizeProductSettings({
      upstreamBaseUrl: 'https://api.example.test/v1',
      upstreamApiKey: 'synth-top-valid',
      hasUpstreamApiKey: true,
      upstreamApiKeyMasked: 'synt••••alid',
      defaultModelId: 'gpt-4o',
    });
    expect(validTop.upstreamApiKey).toBe('synth-top-valid');
    expect(validTop.hasUpstreamApiKey).toBe(true);
    expect(validTop.modelProfiles[0]?.hasApiKey).toBe(true);
  });

  it('derives top-level endpoint/key uniformly from active profile and syncs legacy single-endpoint updates into active profile', async () => {
    mockBrowserLocalWindow();
    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
    }) as typeof fetch;
    await fetchProductBootstrap();

    // 1. normalizeProductSettings derives top-level endpoint & key from active profile instead of stale top-level values
    const unified = normalizeProductSettings({
      upstreamBaseUrl: 'https://stale.example.test',
      upstreamApiKey: 'synth-stale-top-key',
      hasUpstreamApiKey: true,
      upstreamApiKeyMasked: 'synt••••top',
      defaultModelId: 'stale-model',
      activeModelProfileId: 'prof_b',
      modelProfiles: [
        {
          id: 'prof_a',
          name: 'Alpha',
          presetId: 'openai',
          baseUrl: 'https://api.openai.com',
          apiKey: 'synth-alpha-key',
          hasApiKey: true,
          apiKeyMasked: 'synt••••ha',
          defaultModelId: 'gpt-4o',
        },
        {
          id: 'prof_b',
          name: 'Beta',
          presetId: 'ollama',
          baseUrl: 'http://127.0.0.1:11434',
          apiKey: '',
          hasApiKey: false,
          apiKeyMasked: '',
          defaultModelId: 'llama3.2',
        },
      ],
    });
    expect(unified.upstreamBaseUrl).toBe('http://127.0.0.1:11434');
    expect(unified.upstreamApiKey).toBe('');
    expect(unified.hasUpstreamApiKey).toBe(false);
    expect(unified.upstreamApiKeyMasked).toBe('');
    expect(unified.defaultModelId).toBe('llama3.2');

    // 2. Legacy single-endpoint updateProductSettings without modelProfiles syncs active profile & clears key on cross-origin change
    const seeded = await updateProductSettings(
      {
        activeModelProfileId: 'prof_a',
        modelProfiles: [
          {
            id: 'prof_a',
            name: 'Alpha',
            presetId: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'synth-alpha-key-1234',
            defaultModelId: 'gpt-4o',
          },
        ],
      },
      DEFAULT_PRODUCT_SETTINGS,
    );
    const sameOriginUpdated = await updateProductSettings(
      { upstreamBaseUrl: 'https://api.openai.com/v2', defaultModelId: 'gpt-4.1' },
      seeded.settings,
    );
    expect(sameOriginUpdated.settings.upstreamBaseUrl).toBe('https://api.openai.com/v2');
    expect(sameOriginUpdated.settings.upstreamApiKey).toBe('synth-alpha-key-1234');
    expect(sameOriginUpdated.settings.modelProfiles?.[0]?.baseUrl).toBe('https://api.openai.com/v2');
    expect(sameOriginUpdated.settings.modelProfiles?.[0]?.apiKey).toBe('synth-alpha-key-1234');
    expect(sameOriginUpdated.settings.modelProfiles?.[0]?.defaultModelId).toBe('gpt-4.1');

    const crossOriginUpdated = await updateProductSettings(
      { upstreamBaseUrl: 'https://other.example.test/v1' },
      sameOriginUpdated.settings,
    );
    expect(crossOriginUpdated.settings.upstreamBaseUrl).toBe('https://other.example.test/v1');
    expect(crossOriginUpdated.settings.upstreamApiKey).toBe('');
    expect(crossOriginUpdated.settings.hasUpstreamApiKey).toBe(false);
    expect(crossOriginUpdated.settings.modelProfiles?.[0]?.baseUrl).toBe('https://other.example.test/v1');
    expect(crossOriginUpdated.settings.modelProfiles?.[0]?.apiKey).toBe('');
    expect(crossOriginUpdated.settings.modelProfiles?.[0]?.hasApiKey).toBe(false);
  });

  it('rejects embedded URL credentials on save and strips them from active & inactive profiles in storage and normalization', async () => {
    const activeSecret = ['synth', 'web', 'active', '701'].join('_');
    const inactiveSecret = ['synth', 'web', 'inactive', '702'].join('_');
    const activeCredUrl = `https://u1:${activeSecret}@active.example.test/v1`;
    const inactiveCredUrl = `https://u2:${inactiveSecret}@inactive.example.test/v1`;

    expect(hasEmbeddedUrlCredentials(activeCredUrl)).toBe(true);
    expect(hasEmbeddedUrlCredentials('https://api.example.test/v1/user@domain')).toBe(false);
    expect(stripEmbeddedUrlCredentials(activeCredUrl)).toBe('https://active.example.test/v1');
    expect(extractValidProfileOrigin(activeCredUrl)).toBe('');
    expect(
      checkProfileSaveOriginBinding({
        baseUrl: activeCredUrl,
        hasExplicitNewKey: false,
        hasStoredKey: false,
        clearStoredKey: false,
      }),
    ).toBe('embedded_url_credentials');

    // sanitizeProfilesForStorage & sanitizeSettingsForStorage strip BOTH active and inactive profiles
    const rawProfiles = [
      {
        id: 'prof_active',
        name: 'Active',
        presetId: 'custom' as const,
        baseUrl: activeCredUrl,
        apiKey: 'synth-k1',
        hasApiKey: true,
        apiKeyMasked: 'synt••••k1',
        defaultModelId: 'm1',
      },
      {
        id: 'prof_inactive',
        name: 'Inactive',
        presetId: 'custom' as const,
        baseUrl: inactiveCredUrl,
        apiKey: 'synth-k2',
        hasApiKey: true,
        apiKeyMasked: 'synt••••k2',
        defaultModelId: 'm2',
      },
    ];
    const sanitizedProfiles = sanitizeProfilesForStorage(rawProfiles);
    const sanitizedJson = JSON.stringify(sanitizedProfiles);
    expect(sanitizedJson).not.toContain(activeSecret);
    expect(sanitizedJson).not.toContain(inactiveSecret);
    expect(sanitizedProfiles[0]?.baseUrl).toBe('https://active.example.test/v1');
    expect(sanitizedProfiles[1]?.baseUrl).toBe('https://inactive.example.test/v1');

    const sanitizedSettings = sanitizeSettingsForStorage({
      ...DEFAULT_PRODUCT_SETTINGS,
      upstreamBaseUrl: activeCredUrl,
      modelProfiles: rawProfiles,
      activeModelProfileId: 'prof_active',
    });
    expect(JSON.stringify(sanitizedSettings)).not.toContain(activeSecret);
    expect(JSON.stringify(sanitizedSettings)).not.toContain(inactiveSecret);
    expect(sanitizedSettings.upstreamBaseUrl).toBe('https://active.example.test/v1');

    // normalizeProductSettings sanitizes legacy active & inactive profiles read from storage/server
    const normalized = normalizeProductSettings({
      activeModelProfileId: 'prof_active',
      modelProfiles: rawProfiles,
    });
    expect(normalized.upstreamBaseUrl).toBe('https://active.example.test/v1');
    expect(normalized.upstreamApiKey).toBe('');
    expect(normalized.hasUpstreamApiKey).toBe(false);
    expect(normalized.modelProfiles?.[1]?.baseUrl).toBe('https://inactive.example.test/v1');
    expect(normalized.modelProfiles?.[1]?.apiKey).toBe('');
    expect(normalized.modelProfiles?.[1]?.hasApiKey).toBe(false);

    // updateProductSettings rejects embedded credentials in active or inactive profile without echoing
    const rejected = await updateProductSettings(
      {
        activeModelProfileId: 'prof_clean',
        modelProfiles: [
          { id: 'prof_clean', name: 'Clean', presetId: 'openai', baseUrl: 'https://api.openai.com/v1', defaultModelId: 'gpt-4o' },
          { id: 'prof_bad', name: 'Bad', presetId: 'custom', baseUrl: inactiveCredUrl, defaultModelId: 'm2' },
        ],
      },
      DEFAULT_PRODUCT_SETTINGS,
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.error ?? '').not.toContain(inactiveSecret);
    expect(rejected.settings.modelProfiles ?? []).toHaveLength(0);
  });

  it('formats profile deletion confirmation copy with profile name, key loss warning, and next active profile', () => {
    const activeZh = buildDeleteProfileConfirmMessage({
      profile: { id: 'p1', name: 'OpenAI 生产' },
      isActive: true,
      nextActiveProfile: { name: 'Ollama 本地' },
      isEn: false,
    });
    expect(activeZh).toContain('OpenAI 生产');
    expect(activeZh).toContain('已存密钥将一并删除');
    expect(activeZh).toContain('Ollama 本地');

    const inactiveZh = buildDeleteProfileConfirmMessage({
      profile: { id: 'p2', name: 'DeepSeek 备用' },
      isActive: false,
      nextActiveProfile: { name: 'OpenAI 生产' },
      isEn: false,
    });
    expect(inactiveZh).toContain('DeepSeek 备用');
    expect(inactiveZh).toContain('已存密钥将一并删除');
    expect(inactiveZh).not.toContain('自动切换');

    const activeEn = buildDeleteProfileConfirmMessage({
      profile: { id: 'p1', name: 'OpenAI Prod' },
      isActive: true,
      nextActiveProfile: { name: 'Local Ollama' },
      isEn: true,
    });
    expect(activeEn).toContain('OpenAI Prod');
    expect(activeEn).toContain('saved API key');
    expect(activeEn).toContain('Local Ollama');
  });
});
