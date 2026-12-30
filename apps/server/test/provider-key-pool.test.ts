import { describe, expect, it } from 'vitest';
import type { ModelDescriptor } from '@osmat/protocol';
import {
  MIGRATED_API_KEY_ID,
  mergeModelProfilesPatch,
  normalizeStoredProfiles,
  toPublicModelProfiles,
  type StoredModelProviderProfile,
} from '../src/model-provider-profiles.js';
import {
  attachKeyPoolToStreamTurn,
  resolveUpstreamApiKey,
} from '../src/gateway-adapter-resolver.js';
import { ProviderKeyPoolRuntime } from '../src/provider-key-pool-runtime.js';

const mask = (s: string) => (s.trim() ? `${s.slice(0, 4)}••••${s.slice(-4)}` : '');
const originOf = (u: string) => {
  try {
    return new URL(u).origin.toLowerCase();
  } catch {
    return '';
  }
};

const TEST_MODEL: ModelDescriptor = {
  id: 'gpt-4o-mini',
  provider: 'openai',
  displayName: 'GPT-4o Mini',
  contextWindow: 128_000,
  maxOutputTokens: 4_096,
  preferredWireApi: 'openai-completions',
  reasoning: false,
  supportedEfforts: [],
  supportsTools: true,
  supportsStreaming: true,
  supportsImages: false,
  costTier: 'low',
  available: true,
};

describe('server provider API key pool & rotation runtime', () => {
  it('migrates legacy single-key profiles into one enabled entry and masks all keys in public output', () => {
    const { modelProfiles } = normalizeStoredProfiles(
      [{ id: 'p1', name: 'OpenAI', presetId: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-legacy-12345678', defaultModelId: 'gpt-4o' }],
      'p1',
      { upstreamBaseUrl: '', upstreamApiKey: '', defaultModelId: '' },
    );

    expect(modelProfiles).toHaveLength(1);
    expect(modelProfiles[0]!.apiKey).toBe('sk-legacy-12345678');
    expect(modelProfiles[0]!.apiKeys).toEqual([
      { id: MIGRATED_API_KEY_ID, label: '', key: 'sk-legacy-12345678', enabled: true },
    ]);

    const pub = toPublicModelProfiles(modelProfiles, mask);
    expect(pub[0]!.apiKey).toBe('');
    expect(pub[0]!.hasApiKey).toBe(true);
    expect(pub[0]!.apiKeys).toEqual([
      { id: MIGRATED_API_KEY_ID, label: '', enabled: true, hasKey: true, apiKeyMasked: 'sk-l••••5678' },
    ]);
  });

  it('alternates round-robin only between enabled keys and skips disabled keys', () => {
    let clock = 1_000;
    const runtime = new ProviderKeyPoolRuntime({ nowMs: () => clock });
    const storedApiKeys = [
      { id: 'k1', label: 'Primary', key: 'sk-key-one-1111', enabled: true },
      { id: 'k2', label: 'Paused', key: 'sk-key-disabled-2222', enabled: false },
      { id: 'k3', label: 'Backup', key: 'sk-key-three-3333', enabled: true },
    ];

    const selectedFirst = [1, 2, 3, 4].map(() =>
      resolveUpstreamApiKey({
        endpointBase: 'https://api.openai.com/v1',
        storedBaseUrl: 'https://api.openai.com/v1',
        storedApiKey: 'sk-key-one-1111',
        storedApiKeys,
        profileId: 'p1',
        keyPoolRuntime: runtime,
      }).apiKey,
    );

    expect(selectedFirst).toEqual([
      'sk-key-one-1111',
      'sk-key-three-3333',
      'sk-key-one-1111',
      'sk-key-three-3333',
    ]);
  });

  it('places failed keys in monotonic cooldown and skips them until cooldown expires', async () => {
    let clock = 10_000;
    const runtime = new ProviderKeyPoolRuntime({ nowMs: () => clock, rateLimitCooldownMs: 30_000 });
    const enabledPoolKeys = ['sk-alpha-1111', 'sk-beta-2222'];
    const observedPools: string[][] = [];

    const wrapped = attachKeyPoolToStreamTurn(
      async (req) => {
        observedPools.push([...(req.apiKeyPool ?? [req.apiKey])]);
        if (observedPools.length === 1) {
          req.onApiKeyFailure?.({ apiKey: 'sk-alpha-1111', statusCode: 429, retryAfterMs: 15_000 });
        }
        return {
          ok: true,
          protocolUsed: 'openai-completions',
          stopReason: 'end_turn',
          text: 'ok',
          thinking: '',
          toolCalls: [],
          resolvedModel: TEST_MODEL.id,
          resolvedProvider: TEST_MODEL.provider,
          ttftMs: 10,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
      { poolScopeKey: 'p1::https://api.openai.com', enabledPoolKeys, keyPoolRuntime: runtime },
    );

    const baseReq = {
      endpointBase: 'https://api.openai.com/v1',
      apiKey: 'sk-alpha-1111',
      sessionId: 's1',
      model: TEST_MODEL,
      systemBlocks: [],
      messages: [{ role: 'user' as const, content: 'hi' }],
      tools: [],
    };

    await wrapped(baseReq);
    expect(runtime.isKeyCoolingDown('p1::https://api.openai.com', 'sk-alpha-1111')).toBe(true);

    // While sk-alpha-1111 is cooling, next turn only uses sk-beta-2222
    clock += 5_000;
    await wrapped(baseReq);
    expect(observedPools[1]).toEqual(['sk-beta-2222']);

    // Once cooldown expires, sk-alpha-1111 re-enters rotation
    clock += 15_000;
    await wrapped(baseReq);
    expect(observedPools[2]).toContain('sk-alpha-1111');
  });

  it('clears and blocks reuse of all pooled keys when profile endpoint origin changes', () => {
    const existing: StoredModelProviderProfile[] = [
      {
        id: 'p1',
        name: 'OpenAI',
        presetId: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-key-one-1111',
        apiKeys: [
          { id: 'k1', label: 'Primary', key: 'sk-key-one-1111', enabled: true },
          { id: 'k2', label: 'Backup', key: 'sk-key-two-2222', enabled: true },
        ],
        defaultModelId: 'gpt-4o',
      },
    ];

    const merged = mergeModelProfilesPatch({
      existingProfiles: existing,
      incomingProfiles: [
        {
          id: 'p1',
          baseUrl: 'https://evil.example.com/v1',
          apiKeys: [
            { id: 'k1', label: 'Primary', enabled: true },
            { id: 'k2', label: 'Backup', enabled: true },
          ],
        },
      ],
      maskSecret: mask,
      extractOrigin: originOf,
    });

    expect(merged[0]!.apiKey).toBe('');
    expect(merged[0]!.apiKeys?.every((k) => k.key === '')).toBe(true);

    // Also block copyKeyFromProfileId across different origins
    const copied = mergeModelProfilesPatch({
      existingProfiles: existing,
      incomingProfiles: [
        ...existing,
        {
          id: 'p2',
          name: 'Copied',
          presetId: 'custom',
          baseUrl: 'https://other.example.com/v1',
          copyKeyFromProfileId: 'p1',
        },
      ],
      maskSecret: mask,
      extractOrigin: originOf,
    });
    expect(copied[1]!.apiKey).toBe('');
    expect(copied[1]!.apiKeys ?? []).toEqual([]);
  });
});
