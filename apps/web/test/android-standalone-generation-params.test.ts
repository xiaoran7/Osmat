import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LS_PRODUCT_KEYS,
  mapAndroidRecordToSession,
  readLocalJson,
  resetAndroidLoopbackTokenCacheForTest,
  syncAndroidSessionOverlay,
  type AndroidSessionOverlay,
} from '../src/state/productAndroidBridge';
import {
  branchProductSession,
  createProductSession,
  fetchProductSession,
  updateProductSession,
} from '../src/state/productApiClient';
import { resetActiveConnectionInfo, setActiveConnectionInfo } from '../src/state/productBootstrapConn';

const origWindow = (globalThis as { window?: unknown }).window;
const origFetch = globalThis.fetch;

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setupAndroidStandaloneEnv() {
  const storage = createMockStorage();
  (globalThis as { window?: unknown }).window = {
    location: new URL('http://127.0.0.1:4391/'),
    localStorage: storage,
  };
  setActiveConnectionInfo({
    mode: 'android-standalone',
    hubOrigin: 'http://127.0.0.1:4391',
    androidOrigin: 'http://127.0.0.1:4391',
  });
  return storage;
}

afterEach(() => {
  resetAndroidLoopbackTokenCacheForTest();
  resetActiveConnectionInfo();
  (globalThis as { window?: unknown }).window = origWindow;
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe('android-standalone generationParams preservation', () => {
  it('maps and normalizes raw.generationParams, falls back to overlay, honors null, and syncs overlay', () => {
    setupAndroidStandaloneEnv();

    const mapped = mapAndroidRecordToSession(
      {
        id: 'sess_gen_map',
        title: 'Gen Map',
        generationParams: { temperature: 0.25, topP: 0.9, maxOutputTokens: 2048 },
      },
      {},
    );
    expect(mapped.generationParams).toEqual({ temperature: 0.25, topP: 0.9, maxOutputTokens: 2048 });

    syncAndroidSessionOverlay(mapped);
    const savedOverlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(savedOverlay.sess_gen_map?.generationParams).toEqual({
      temperature: 0.25,
      topP: 0.9,
      maxOutputTokens: 2048,
    });

    // When legacy Android response omits generationParams, fall back to normalized overlay
    const fromOverlay = mapAndroidRecordToSession({ id: 'sess_gen_map', title: 'Gen Map' }, savedOverlay);
    expect(fromOverlay.generationParams).toEqual({ temperature: 0.25, topP: 0.9, maxOutputTokens: 2048 });

    // When raw explicitly sends generationParams: null, do NOT resurrect stale overlay
    const clearedByNull = mapAndroidRecordToSession(
      { id: 'sess_gen_map', title: 'Gen Map', generationParams: null },
      savedOverlay,
    );
    expect(clearedByNull.generationParams).toBeUndefined();

    // Invalid / empty raw.generationParams normalizes to undefined (and falls back only if overlay is valid)
    const invalidRaw = mapAndroidRecordToSession(
      { id: 'sess_gen_invalid', title: 'Invalid', generationParams: { temperature: 99, maxOutputTokens: 0.5 } },
      {},
    );
    expect(invalidRaw.generationParams).toBeUndefined();

    syncAndroidSessionOverlay(clearedByNull);
    const clearedOverlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(clearedOverlay.sess_gen_map?.generationParams).toBeNull();
  });

  it('sends normalized generationParams on android-standalone createProductSession and persists in overlay', async () => {
    setupAndroidStandaloneEnv();

    let capturedBody: Record<string, unknown> | null = null;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return makeJsonResponse({
        session: {
          id: capturedBody.id,
          title: capturedBody.title,
          modelId: capturedBody.modelId,
          effort: capturedBody.effort,
          harnessMode: capturedBody.harnessMode,
          executionPlane: capturedBody.executionPlane,
          strengthProfile: capturedBody.strengthProfile,
          ...(capturedBody.generationParams ? { generationParams: capturedBody.generationParams } : {}),
        },
      });
    }) as unknown as typeof fetch;

    const created = await createProductSession({
      sessionId: 'sess_gen_create',
      title: 'Create Gen',
      modelId: 'gpt-4o',
      generationParams: { temperature: 0.35, topP: 0.85, maxOutputTokens: 4096 },
    });

    expect(capturedBody?.generationParams).toEqual({ temperature: 0.35, topP: 0.85, maxOutputTokens: 4096 });
    expect(created?.generationParams).toEqual({ temperature: 0.35, topP: 0.85, maxOutputTokens: 4096 });

    const savedOverlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(savedOverlay.sess_gen_create?.generationParams).toEqual({
      temperature: 0.35,
      topP: 0.85,
      maxOutputTokens: 4096,
    });
  });

  it('sets and clears generationParams via updateProductSession without resurrecting stale overlay when Android omits the key', async () => {
    setupAndroidStandaloneEnv();

    let storedGenerationParams: Record<string, unknown> | null = null;
    const patchPayloads: Array<Record<string, unknown>> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PATCH' && url.includes('/v1/sessions/sess_gen_patch')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchPayloads.push(body);
        if (Object.prototype.hasOwnProperty.call(body, 'generationParams')) {
          storedGenerationParams = (body.generationParams as Record<string, unknown> | null) ?? null;
        }
        // Mirror Android SessionStoreSupport.kt:L451 — omit generationParams key when null
        return makeJsonResponse({
          session: {
            id: 'sess_gen_patch',
            title: 'Patch Gen',
            modelId: 'gpt-4o',
            ...(storedGenerationParams ? { generationParams: storedGenerationParams } : {}),
          },
        });
      }
      if (method === 'GET' && url.includes('/v1/sessions/sess_gen_patch')) {
        return makeJsonResponse({
          session: {
            id: 'sess_gen_patch',
            title: 'Patch Gen',
            modelId: 'gpt-4o',
            ...(storedGenerationParams ? { generationParams: storedGenerationParams } : {}),
          },
        });
      }
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    // 1. Set generationParams
    const updated = await updateProductSession('sess_gen_patch', {
      generationParams: { temperature: 0.1, topP: 0.8, maxOutputTokens: 512 },
    });
    expect(patchPayloads[0]).toEqual({ generationParams: { temperature: 0.1, topP: 0.8, maxOutputTokens: 512 } });
    expect(updated?.generationParams).toEqual({ temperature: 0.1, topP: 0.8, maxOutputTokens: 512 });

    const overlayAfterSet = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(overlayAfterSet.sess_gen_patch?.generationParams).toEqual({
      temperature: 0.1,
      topP: 0.8,
      maxOutputTokens: 512,
    });

    // 2. Clear generationParams with null (Android omits the key in JSON response)
    const cleared = await updateProductSession('sess_gen_patch', { generationParams: null });
    expect(patchPayloads[1]).toEqual({ generationParams: null });
    expect(cleared?.generationParams).toBeUndefined();

    const overlayAfterClear = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(overlayAfterClear.sess_gen_patch?.generationParams).toBeNull();

    // 3. Subsequent GET / reload must NOT resurrect stale overlay values
    const reloaded = await fetchProductSession('sess_gen_patch');
    expect(reloaded?.generationParams).toBeUndefined();
  });

  it('preserves Android-returned generationParams on branchProductSession', async () => {
    setupAndroidStandaloneEnv();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.includes('/v1/sessions/sess_gen_src/branch')) {
        return makeJsonResponse({
          session: {
            id: 'sess_gen_branch',
            title: 'Source (分支)',
            parentSessionId: 'sess_gen_src',
            modelId: 'gpt-4o',
            generationParams: { temperature: 0.4, topP: 0.95, maxOutputTokens: 1024 },
          },
        });
      }
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    const branched = await branchProductSession('sess_gen_src', 'entry_1');
    expect(branched?.sessionId).toBe('sess_gen_branch');
    expect(branched?.generationParams).toEqual({ temperature: 0.4, topP: 0.95, maxOutputTokens: 1024 });

    const savedOverlay = readLocalJson<Record<string, AndroidSessionOverlay>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(savedOverlay.sess_gen_branch?.generationParams).toEqual({
      temperature: 0.4,
      topP: 0.95,
      maxOutputTokens: 1024,
    });
  });
});
