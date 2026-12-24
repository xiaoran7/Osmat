/**
 * Server-side Model Provider Profiles Migration, Masking, Origin-Safety & Probe Tests.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';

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
});
