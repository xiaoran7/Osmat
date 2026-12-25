/**
 * Server-side Model Provider Profiles Migration, Masking, Origin-Safety & Probe Tests.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { hasSameUrlOrigin } from '../src/http-security.js';
import {
  extractValidProfileOrigin,
  hasEmbeddedUrlCredentials,
  mergeModelProfilesPatch,
  normalizeStoredProfiles,
  resolveProfileApiKeyForProbe,
  stripEmbeddedUrlCredentials,
  syncLegacySingleEndpointIntoProfiles,
  toPublicModelProfiles,
  type StoredModelProviderProfile,
} from '../src/model-provider-profiles.js';
import {
  applyOriginSafeSettingsPatch,
  buildDefaultProductSettings,
  extractNormalizedOrigin,
  maskSecretKey,
  normalizeProductSettings,
  toPublicProductSettings,
} from '../src/product-store-helpers.js';

describe('Server model provider profiles persistence, migration & probe', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('migrates legacy single-endpoint settings, preserves per-profile keys on switch, and masks public responses', async () => {
    const wsDir = makeTempDir('osmat-profiles-ws-');
    const seenAuthHeaders: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      seenAuthHeaders.push(`${url}|${auth}`);
      return new Response(
        JSON.stringify({ data: [{ id: 'gpt-4o', owned_by: 'openai' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const srv = createOsmatServer({
      workspaceRoot: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: fakeFetch,
    });

    try {
      const { url } = await srv.start(0, '127.0.0.1');

      // 1. Legacy single-endpoint PATCH automatically creates an initial active migrated profile
      const legacyRes = await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          upstreamBaseUrl: 'https://api.openai.com',
          upstreamApiKey: 'sk-legacy-openai-11112222',
          defaultModelId: 'gpt-4o',
        }),
      });
      expect(legacyRes.status).toBe(200);
      const legacyJson = (await legacyRes.json()) as {
        settings: {
          upstreamApiKey: string;
          activeModelProfileId: string;
          modelProfiles: Array<{
            id: string;
            presetId: string;
            baseUrl: string;
            apiKey: string;
            hasApiKey: boolean;
            apiKeyMasked: string;
            defaultModelId: string;
          }>;
        };
      };
      expect(legacyJson.settings.upstreamApiKey).toBe('');
      expect(legacyJson.settings.modelProfiles).toHaveLength(1);
      expect(legacyJson.settings.activeModelProfileId).toBe(legacyJson.settings.modelProfiles[0]!.id);
      expect(legacyJson.settings.modelProfiles[0]!.apiKey).toBe('');
      expect(legacyJson.settings.modelProfiles[0]!.hasApiKey).toBe(true);
      expect(legacyJson.settings.modelProfiles[0]!.apiKeyMasked).toContain('sk-l');
      expect(legacyJson.settings.modelProfiles[0]!.apiKeyMasked).not.toContain('legacy');

      const firstId = legacyJson.settings.modelProfiles[0]!.id;

      // 2. Add a second profile (DeepSeek) without re-sending first profile's key
      const saveTwoRes = await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelProfiles: [
            {
              id: firstId,
              name: 'OpenAI Work',
              presetId: 'openai',
              baseUrl: 'https://api.openai.com',
              defaultModelId: 'gpt-4o',
            },
            {
              id: 'prof_deepseek',
              name: 'DeepSeek',
              presetId: 'deepseek',
              baseUrl: 'https://api.deepseek.com',
              apiKey: 'sk-deepseek-secret-77778888',
              defaultModelId: 'deepseek-chat',
            },
          ],
          activeModelProfileId: 'prof_deepseek',
        }),
      });
      expect(saveTwoRes.status).toBe(200);
      expect(srv.productStore.getSettings().upstreamBaseUrl).toBe('https://api.deepseek.com');
      expect(srv.productStore.getSettings().upstreamApiKey).toBe('sk-deepseek-secret-77778888');
      expect(srv.productStore.getSettings().defaultModelId).toBe('deepseek-chat');

      // 3. Probe non-active profile by profileId uses its stored server-side key
      const probeFirstRes = await fetch(`${url}/v1/models/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: 'https://api.openai.com',
          profileId: firstId,
        }),
      });
      expect(probeFirstRes.status).toBe(200);
      expect(seenAuthHeaders.at(-1)).toBe('https://api.openai.com/v1/models|Bearer sk-legacy-openai-11112222');

      // 4. Switch activeModelProfileId back to OpenAI -> restores OpenAI key without overwriting DeepSeek
      const switchBackRes = await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ activeModelProfileId: firstId }),
      });
      expect(switchBackRes.status).toBe(200);
      const afterSwitch = srv.productStore.getSettings();
      expect(afterSwitch.upstreamBaseUrl).toBe('https://api.openai.com');
      expect(afterSwitch.upstreamApiKey).toBe('sk-legacy-openai-11112222');
      expect(afterSwitch.defaultModelId).toBe('gpt-4o');
      const deepseekStored = afterSwitch.modelProfiles?.find((p) => p.id === 'prof_deepseek');
      expect(deepseekStored?.apiKey).toBe('sk-deepseek-secret-77778888');

      // 5. Origin-safe guard: changing a profile's baseUrl origin without new apiKey clears its saved key
      const originChangeRes = await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelProfiles: [
            {
              id: firstId,
              name: 'OpenAI Work',
              presetId: 'openai',
              baseUrl: 'https://other-host.example.com',
              defaultModelId: 'gpt-4o',
            },
            {
              id: 'prof_deepseek',
              name: 'DeepSeek',
              presetId: 'deepseek',
              baseUrl: 'https://api.deepseek.com',
              defaultModelId: 'deepseek-chat',
            },
          ],
          activeModelProfileId: firstId,
        }),
      });
      expect(originChangeRes.status).toBe(200);
      expect(srv.productStore.getSettings().upstreamApiKey).toBe('');
      expect(srv.productStore.getSettings().modelProfiles?.find((p) => p.id === 'prof_deepseek')?.apiKey).toBe('sk-deepseek-secret-77778888');
    } finally {
      await srv.shutdown();
    }
  });

  it('does not fall back to active or plugin credentials when probing a specified same-origin profile without a key', async () => {
    const wsDir = makeTempDir('osmat-profiles-probe-isolation-');
    const seenRequests: Array<{ url: string; auth: string | null }> = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization');
      seenRequests.push({ url, auth });
      if (!auth) {
        return new Response(JSON.stringify({ error: { message: 'Missing authorization' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ data: [{ id: 'selfhosted-model', owned_by: 'custom' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const srv = createOsmatServer({
      workspaceRoot: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: fakeFetch,
    });

    try {
      const { url } = await srv.start(0, '127.0.0.1');
      const sharedOriginBase = 'https://llm.internal.example.com/v1';

      // Configure active profile A (with key) and profile B (same origin, no key)
      const saveRes = await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelProfiles: [
            {
              id: 'prof_a_with_key',
              name: 'SelfHosted Keyed',
              presetId: 'custom',
              baseUrl: sharedOriginBase,
              apiKey: 'sk-selfhosted-profile-a-9999',
              defaultModelId: 'selfhosted-model',
            },
            {
              id: 'prof_b_no_key',
              name: 'SelfHosted Public',
              presetId: 'custom',
              baseUrl: sharedOriginBase,
              apiKey: '',
              defaultModelId: 'selfhosted-model',
            },
          ],
          activeModelProfileId: 'prof_a_with_key',
        }),
      });
      expect(saveRes.status).toBe(200);

      // 1. Probing profile B (no key) must NOT inherit active profile A's key
      const probeBRes = await fetch(`${url}/v1/models/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: sharedOriginBase,
          profileId: 'prof_b_no_key',
        }),
      });
      expect(probeBRes.status).toBe(502);
      expect(seenRequests.at(-1)).toEqual({
        url: 'https://llm.internal.example.com/v1/models',
        auth: null,
      });

      // 2. Probing an unknown profileId on the same origin must also NOT fall back to active key
      const probeUnknownRes = await fetch(`${url}/v1/models/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: sharedOriginBase,
          profileId: 'prof_unknown',
        }),
      });
      expect(probeUnknownRes.status).toBe(502);
      expect(seenRequests.at(-1)).toEqual({
        url: 'https://llm.internal.example.com/v1/models',
        auth: null,
      });

      // 3. Probing profile B with an explicit override apiKey uses that explicit key
      const probeBExplicitRes = await fetch(`${url}/v1/models/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: sharedOriginBase,
          profileId: 'prof_b_no_key',
          apiKey: 'sk-explicit-override-1234',
        }),
      });
      expect(probeBExplicitRes.status).toBe(200);
      expect(seenRequests.at(-1)).toEqual({
        url: 'https://llm.internal.example.com/v1/models',
        auth: 'Bearer sk-explicit-override-1234',
      });

      // 4. Legacy probe without profileId still falls back to active profile A's same-origin key
      const probeLegacyRes = await fetch(`${url}/v1/models/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: sharedOriginBase,
        }),
      });
      expect(probeLegacyRes.status).toBe(200);
      expect(seenRequests.at(-1)).toEqual({
        url: 'https://llm.internal.example.com/v1/models',
        auth: 'Bearer sk-selfhosted-profile-a-9999',
      });
    } finally {
      await srv.shutdown();
    }
  });

  it('copies stored server-side key on same-origin duplicate via copyKeyFromProfileId without clearing active upstreamApiKey', async () => {
    const wsDir = makeTempDir('osmat-profiles-duplicate-');
    const srv = createOsmatServer({
      workspaceRoot: wsDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });

    try {
      const { url } = await srv.start(0, '127.0.0.1');

      // Seed active profile with a real server-side API key
      const seedRes = await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelProfiles: [
            {
              id: 'prof_src',
              name: 'OpenAI Primary',
              presetId: 'openai',
              baseUrl: 'https://api.openai.com',
              apiKey: 'sk-server-source-key-556677',
              defaultModelId: 'gpt-4o',
            },
          ],
          activeModelProfileId: 'prof_src',
        }),
      });
      expect(seedRes.status).toBe(200);
      const seedJson = (await seedRes.json()) as {
        settings: { modelProfiles: Array<{ id: string; apiKey: string; hasApiKey: boolean; apiKeyMasked: string }> };
      };
      // Public response always returns apiKey: '' with hasApiKey: true
      expect(seedJson.settings.modelProfiles[0]).toMatchObject({
        id: 'prof_src',
        apiKey: '',
        hasApiKey: true,
      });

      // Duplicate from public profile (apiKey: '') carrying copyKeyFromProfileId -> server copies key safely
      const dupRes = await fetch(`${url}/v1/product/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelProfiles: [
            {
              id: 'prof_src',
              name: 'OpenAI Primary',
              presetId: 'openai',
              baseUrl: 'https://api.openai.com',
              defaultModelId: 'gpt-4o',
            },
            {
              id: 'prof_dup',
              name: 'OpenAI Primary (Copy)',
              presetId: 'openai',
              baseUrl: 'https://api.openai.com',
              copyKeyFromProfileId: 'prof_src',
              defaultModelId: 'gpt-4o',
            },
            {
              id: 'prof_cross_origin',
              name: 'Cross Origin Attempt',
              presetId: 'custom',
              baseUrl: 'https://other.example.com',
              copyKeyFromProfileId: 'prof_src',
              defaultModelId: 'gpt-4o',
            },
          ],
          activeModelProfileId: 'prof_dup',
        }),
      });
      expect(dupRes.status).toBe(200);
      const afterDup = srv.productStore.getSettings();
      expect(afterDup.activeModelProfileId).toBe('prof_dup');
      expect(afterDup.upstreamApiKey).toBe('sk-server-source-key-556677');
      expect(afterDup.modelProfiles?.find((p) => p.id === 'prof_src')?.apiKey).toBe('sk-server-source-key-556677');
      expect(afterDup.modelProfiles?.find((p) => p.id === 'prof_dup')?.apiKey).toBe('sk-server-source-key-556677');
      // Origin-safe guard: cross-origin copyKeyFromProfileId must NOT leak the key
      expect(afterDup.modelProfiles?.find((p) => p.id === 'prof_cross_origin')?.apiKey).toBe('');
    } finally {
      await srv.shutdown();
    }
  });

  it('fails closed in pure profile helpers when stored or target origin is missing/invalid, while allowing valid same-origin reuse', () => {
    expect(extractValidProfileOrigin('')).toBe('');
    expect(extractValidProfileOrigin('not-a-url')).toBe('');
    expect(extractValidProfileOrigin('file:///etc/passwd')).toBe('');
    expect(extractValidProfileOrigin('ftp://api.example.com')).toBe('');
    expect(extractValidProfileOrigin('https://api.example.com/v1')).toBe('https://api.example.com');

    // 1. normalizeStoredProfiles strips credentials on missing/invalid/non-http(s) origins
    const normalized = normalizeStoredProfiles(
      [
        { id: 'p_empty', name: 'Empty', baseUrl: '', apiKey: 'synth-orphan-1111' },
        { id: 'p_bad', name: 'Bad', baseUrl: 'not-a-url', apiKey: 'synth-orphan-2222' },
        { id: 'p_file', name: 'File', baseUrl: 'file:///tmp/x', apiKey: 'synth-orphan-3333' },
        { id: 'p_ok', name: 'Valid', baseUrl: 'https://api.example.test/v1', apiKey: 'synth-valid-4444' },
      ],
      'p_ok',
      { upstreamBaseUrl: '', upstreamApiKey: '', defaultModelId: '' },
    );
    expect(normalized.modelProfiles.find((p) => p.id === 'p_empty')?.apiKey).toBe('');
    expect(normalized.modelProfiles.find((p) => p.id === 'p_bad')?.apiKey).toBe('');
    expect(normalized.modelProfiles.find((p) => p.id === 'p_file')?.apiKey).toBe('');
    expect(normalized.modelProfiles.find((p) => p.id === 'p_ok')?.apiKey).toBe('synth-valid-4444');

    // Legacy migration with missing/invalid baseUrl never attaches orphan key
    const migratedNoOrigin = normalizeStoredProfiles([], '', {
      upstreamBaseUrl: '',
      upstreamApiKey: 'synth-legacy-orphan',
      defaultModelId: 'model-x',
    });
    expect(migratedNoOrigin.modelProfiles[0]?.apiKey).toBe('');

    // 2. Legacy single-endpoint sync strips key when baseUrl lacks a valid origin
    const syncedBad = syncLegacySingleEndpointIntoProfiles(normalized.modelProfiles, 'p_ok', {
      upstreamBaseUrl: 'invalid-url',
      upstreamApiKey: 'synth-sync-orphan',
      defaultModelId: 'm1',
    });
    expect(syncedBad.modelProfiles.find((p) => p.id === 'p_ok')?.apiKey).toBe('');

    // 3. mergeModelProfilesPatch fails closed on missing/invalid origin for save, preserve, and copy
    const legacyUnboundExisting: StoredModelProviderProfile[] = [
      { id: 'p_unbound', name: 'Unbound', presetId: 'custom', baseUrl: '', apiKey: 'synth-unbound-5555', defaultModelId: '' },
      { id: 'p_invalid', name: 'Invalid', presetId: 'custom', baseUrl: 'not-a-url', apiKey: 'synth-invalid-6666', defaultModelId: '' },
      { id: 'p_valid', name: 'Valid', presetId: 'custom', baseUrl: 'https://api.example.test/v1', apiKey: 'synth-valid-7777', defaultModelId: '' },
    ];
    const merged = mergeModelProfilesPatch({
      existingProfiles: legacyUnboundExisting,
      incomingProfiles: [
        // Trying to bind previously unbound profile to a URL without supplying a new key -> fail closed
        { id: 'p_unbound', baseUrl: 'https://attacker.example.test/v1' },
        // Invalid -> invalid must not treat '' === '' as same origin
        { id: 'p_invalid', baseUrl: 'still-not-a-url' },
        // Explicit new key with missing/invalid target baseUrl -> rejected
        { id: 'p_new_no_url', baseUrl: '', apiKey: 'synth-new-orphan-8888' },
        // copyKeyFromProfileId from unbound source -> fail closed
        { id: 'p_copy_unbound', baseUrl: 'https://attacker.example.test/v1', copyKeyFromProfileId: 'p_unbound' },
        // Normal same-origin update (different path) -> preserved
        { id: 'p_valid', baseUrl: 'https://api.example.test/v2' },
        // Normal same-origin copy -> copied
        { id: 'p_copy_valid', baseUrl: 'https://api.example.test/v2', copyKeyFromProfileId: 'p_valid' },
        // Cross-origin copy from valid source -> rejected
        { id: 'p_copy_cross', baseUrl: 'https://other.example.test/v1', copyKeyFromProfileId: 'p_valid' },
      ],
      maskSecret: maskSecretKey,
      extractOrigin: extractNormalizedOrigin,
    });
    expect(merged.find((p) => p.id === 'p_unbound')?.apiKey).toBe('');
    expect(merged.find((p) => p.id === 'p_invalid')?.apiKey).toBe('');
    expect(merged.find((p) => p.id === 'p_new_no_url')?.apiKey).toBe('');
    expect(merged.find((p) => p.id === 'p_copy_unbound')?.apiKey).toBe('');
    expect(merged.find((p) => p.id === 'p_valid')?.apiKey).toBe('synth-valid-7777');
    expect(merged.find((p) => p.id === 'p_copy_valid')?.apiKey).toBe('synth-valid-7777');
    expect(merged.find((p) => p.id === 'p_copy_cross')?.apiKey).toBe('');

    // 4. resolveProfileApiKeyForProbe fails closed on missing/invalid origin and succeeds on valid same-origin
    expect(
      resolveProfileApiKeyForProbe({
        profiles: legacyUnboundExisting,
        profileId: 'p_unbound',
        effectiveBase: 'https://attacker.example.test/v1',
        hasSameOrigin: hasSameUrlOrigin,
      }),
    ).toBe('');
    expect(
      resolveProfileApiKeyForProbe({
        profiles: legacyUnboundExisting,
        profileId: 'p_invalid',
        effectiveBase: 'https://api.example.test/v1',
        hasSameOrigin: hasSameUrlOrigin,
      }),
    ).toBe('');
    expect(
      resolveProfileApiKeyForProbe({
        profiles: legacyUnboundExisting,
        profileId: 'p_valid',
        effectiveBase: 'https://other.example.test/v1',
        hasSameOrigin: hasSameUrlOrigin,
      }),
    ).toBe('');
    expect(
      resolveProfileApiKeyForProbe({
        profiles: legacyUnboundExisting,
        profileId: 'p_valid',
        effectiveBase: 'https://api.example.test/v2',
        hasSameOrigin: hasSameUrlOrigin,
      }),
    ).toBe('synth-valid-7777');
  });

  it('keeps top-level and active profile credentials unified across legacy save, load/migration, and valid defaults', () => {
    const emptyDefaults = buildDefaultProductSettings('');
    const defaultsArg = {
      defaultUpstreamBaseUrl: emptyDefaults.defaultUpstreamBaseUrl,
      defaultAgentHubBaseUrl: emptyDefaults.defaultAgentHubBaseUrl,
    };

    // 1. Legacy load/migration with missing or invalid baseUrl clears BOTH top-level and active profile keys
    for (const badUrl of ['', 'not-a-url', 'ftp://bad.example.test']) {
      const migrated = normalizeProductSettings(emptyDefaults.defaultSettings, {
        upstreamBaseUrl: badUrl,
        upstreamApiKey: 'synth-legacy-orphan-key',
        defaultModelId: 'gpt-4o',
      });
      expect(migrated.upstreamApiKey).toBe('');
      const active = migrated.modelProfiles?.find((p) => p.id === migrated.activeModelProfileId);
      expect(active?.apiKey ?? '').toBe('');
      const pub = toPublicProductSettings(migrated);
      expect(pub.hasUpstreamApiKey).toBe(false);
      expect(pub.upstreamApiKeyMasked).toBe('');
      expect(pub.modelProfiles.find((p) => p.id === pub.activeModelProfileId)?.hasApiKey ?? false).toBe(false);
    }

    // 2. Legacy single-endpoint save via applyOriginSafeSettingsPatch rejects invalid/missing origin uniformly
    const orphanOnlySave = applyOriginSafeSettingsPatch(
      emptyDefaults.defaultSettings,
      { upstreamApiKey: 'synth-orphan-only' },
      defaultsArg,
    );
    expect(orphanOnlySave.upstreamApiKey).toBe('');
    expect(orphanOnlySave.modelProfiles).toEqual([]);

    const badUrlSave = applyOriginSafeSettingsPatch(
      emptyDefaults.defaultSettings,
      { upstreamBaseUrl: 'not-a-url', upstreamApiKey: 'synth-bad-url-key', defaultModelId: 'm1' },
      defaultsArg,
    );
    expect(badUrlSave.upstreamApiKey).toBe('');
    expect(badUrlSave.modelProfiles?.find((p) => p.id === badUrlSave.activeModelProfileId)?.apiKey).toBe('');

    // 3. Valid default/legacy endpoint preserves BOTH top-level and active profile credentials, and clears both if URL becomes invalid
    const validDefaults = buildDefaultProductSettings('http://127.0.0.1:3425');
    const validMigrated = normalizeProductSettings(validDefaults.defaultSettings, {
      upstreamApiKey: 'synth-valid-default-key',
      defaultModelId: 'local-model',
    });
    expect(validMigrated.upstreamBaseUrl).toBe('http://127.0.0.1:3425');
    expect(validMigrated.upstreamApiKey).toBe('synth-valid-default-key');
    expect(validMigrated.modelProfiles?.find((p) => p.id === validMigrated.activeModelProfileId)?.apiKey).toBe(
      'synth-valid-default-key',
    );

    const sameOriginPathUpdate = applyOriginSafeSettingsPatch(
      validMigrated,
      { upstreamBaseUrl: 'http://127.0.0.1:3425/v1', defaultModelId: 'local-model-v2' },
      { defaultUpstreamBaseUrl: validDefaults.defaultUpstreamBaseUrl, defaultAgentHubBaseUrl: '' },
    );
    expect(sameOriginPathUpdate.upstreamApiKey).toBe('synth-valid-default-key');
    expect(
      sameOriginPathUpdate.modelProfiles?.find((p) => p.id === sameOriginPathUpdate.activeModelProfileId)?.apiKey,
    ).toBe('synth-valid-default-key');

    const clearedToEmptyUrl = applyOriginSafeSettingsPatch(
      sameOriginPathUpdate,
      { upstreamBaseUrl: '', upstreamApiKey: 'synth-must-not-stick' },
      { defaultUpstreamBaseUrl: validDefaults.defaultUpstreamBaseUrl, defaultAgentHubBaseUrl: '' },
    );
    expect(clearedToEmptyUrl.upstreamApiKey).toBe('');
    expect(
      clearedToEmptyUrl.modelProfiles?.find((p) => p.id === clearedToEmptyUrl.activeModelProfileId)?.apiKey ?? '',
    ).toBe('');

    // 4. Empty current.upstreamBaseUrl + orphan upstreamApiKey must NOT bind when saving defaults.defaultUpstreamBaseUrl
    const rawOrphanCurrent = {
      ...emptyDefaults.defaultSettings,
      upstreamBaseUrl: '',
      upstreamApiKey: 'synth-orphan-default-bind',
      modelProfiles: [],
      activeModelProfileId: '',
    };
    const savedToDefaultUrl = applyOriginSafeSettingsPatch(
      rawOrphanCurrent,
      { upstreamBaseUrl: 'http://127.0.0.1:3425' },
      { defaultUpstreamBaseUrl: 'http://127.0.0.1:3425', defaultAgentHubBaseUrl: '' },
    );
    expect(savedToDefaultUrl.upstreamBaseUrl).toBe('http://127.0.0.1:3425');
    expect(savedToDefaultUrl.upstreamApiKey).toBe('');
    expect(
      savedToDefaultUrl.modelProfiles?.find((p) => p.id === savedToDefaultUrl.activeModelProfileId)?.apiKey ?? '',
    ).toBe('');
  });

  it('rejects embedded URL credentials on save/probe without echoing and sanitizes legacy active & inactive profiles', async () => {
    const activeSecret = ['synth', 'active', 'pass', '991'].join('_');
    const inactiveSecret = ['synth', 'inactive', 'pass', '882'].join('_');
    const activeCredUrl = `https://alice:${activeSecret}@active.example.test/v1`;
    const inactiveCredUrl = `https://bob:${inactiveSecret}@inactive.example.test/v1`;

    expect(hasEmbeddedUrlCredentials(activeCredUrl)).toBe(true);
    expect(hasEmbeddedUrlCredentials('https://api.example.test/v1/user@domain')).toBe(false);
    expect(stripEmbeddedUrlCredentials(activeCredUrl)).toBe('https://active.example.test/v1');
    expect(extractValidProfileOrigin(activeCredUrl)).toBe('');
    expect(extractNormalizedOrigin(activeCredUrl)).toBe('');

    // Legacy stored active + inactive profiles with embedded credentials are sanitized in normalization and public projection
    const rawLegacyProfiles: StoredModelProviderProfile[] = [
      {
        id: 'prof_active',
        name: 'Active',
        presetId: 'custom',
        baseUrl: activeCredUrl,
        apiKey: 'synth-active-key',
        defaultModelId: 'model-a',
      },
      {
        id: 'prof_inactive',
        name: 'Inactive',
        presetId: 'custom',
        baseUrl: inactiveCredUrl,
        apiKey: 'synth-inactive-key',
        defaultModelId: 'model-b',
      },
    ];
    const directPublic = toPublicModelProfiles(rawLegacyProfiles, maskSecretKey);
    const directPublicJson = JSON.stringify(directPublic);
    expect(directPublicJson).not.toContain(activeSecret);
    expect(directPublicJson).not.toContain(inactiveSecret);
    expect(directPublic.find((p) => p.id === 'prof_active')?.baseUrl).toBe('https://active.example.test/v1');
    expect(directPublic.find((p) => p.id === 'prof_inactive')?.baseUrl).toBe('https://inactive.example.test/v1');

    const normalized = normalizeStoredProfiles(rawLegacyProfiles, 'prof_active', {
      upstreamBaseUrl: '',
      upstreamApiKey: '',
      defaultModelId: '',
    });
    expect(normalized.modelProfiles[0]?.apiKey).toBe('');
    expect(normalized.modelProfiles[1]?.apiKey).toBe('');

    const emptyDefaults = buildDefaultProductSettings('');
    const pubSettings = toPublicProductSettings({
      ...emptyDefaults.defaultSettings,
      upstreamBaseUrl: activeCredUrl,
      upstreamApiKey: 'synth-active-key',
      modelProfiles: rawLegacyProfiles,
      activeModelProfileId: 'prof_active',
    });
    const pubSettingsJson = JSON.stringify(pubSettings);
    expect(pubSettingsJson).not.toContain(activeSecret);
    expect(pubSettingsJson).not.toContain(inactiveSecret);
    expect(pubSettings.upstreamBaseUrl).toBe('https://active.example.test/v1');
    expect(pubSettings.modelProfiles.find((p) => p.id === 'prof_inactive')?.baseUrl).toBe('https://inactive.example.test/v1');

    // HTTP POST /v1/product/settings rejects embedded credentials in active OR inactive profile without echoing
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-embed-cred-srv-'));
    dirs.push(dataDir);
    let upstreamFetchCalls = 0;
    const srv = createOsmatServer({
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
      fetchImpl: (async () => {
        upstreamFetchCalls += 1;
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }) as typeof fetch,
    });
    const { port } = await srv.start(0, '127.0.0.1');
    try {
      const base = `http://127.0.0.1:${port}`;
      // Seed clean profile first
      const seedRes = await fetch(`${base}/v1/product/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activeModelProfileId: 'prof_clean',
          modelProfiles: [
            { id: 'prof_clean', name: 'Clean', presetId: 'openai', baseUrl: 'https://api.openai.com/v1', defaultModelId: 'gpt-4o' },
          ],
        }),
      });
      expect(seedRes.status).toBe(200);

      // Attempt to save with embedded credentials in INACTIVE profile
      const badInactiveRes = await fetch(`${base}/v1/product/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          activeModelProfileId: 'prof_clean',
          modelProfiles: [
            { id: 'prof_clean', name: 'Clean', presetId: 'openai', baseUrl: 'https://api.openai.com/v1', defaultModelId: 'gpt-4o' },
            { id: 'prof_bad', name: 'Bad', presetId: 'custom', baseUrl: inactiveCredUrl, defaultModelId: 'm1' },
          ],
        }),
      });
      expect(badInactiveRes.status).toBe(400);
      const badInactiveText = await badInactiveRes.text();
      expect(badInactiveText).toContain('EMBEDDED_URL_CREDENTIALS_NOT_ALLOWED');
      expect(badInactiveText).not.toContain(inactiveSecret);
      expect(badInactiveText).not.toContain('bob:');

      // Attempt to save with embedded credentials in top-level upstreamBaseUrl
      const badTopRes = await fetch(`${base}/v1/product/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upstreamBaseUrl: activeCredUrl }),
      });
      expect(badTopRes.status).toBe(400);
      const badTopText = await badTopRes.text();
      expect(badTopText).not.toContain(activeSecret);
      expect(badTopText).not.toContain('alice:');

      // Stored state remained untouched
      expect(srv.productStore.getPublicSettings().modelProfiles).toHaveLength(1);
      expect(srv.productStore.getPublicSettings().upstreamBaseUrl).toBe('https://api.openai.com/v1');

      // POST /v1/models/probe also rejects embedded credentials without echoing or calling upstream fetch
      const badProbeRes = await fetch(`${base}/v1/models/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: activeCredUrl }),
      });
      expect(badProbeRes.status).toBe(400);
      const badProbeText = await badProbeRes.text();
      expect(badProbeText).toContain('MAGPIE_CREDENTIALS_IN_URL');
      expect(badProbeText).not.toContain(activeSecret);
      expect(upstreamFetchCalls).toBe(0);
    } finally {
      await srv.shutdown();
    }
  });
});
