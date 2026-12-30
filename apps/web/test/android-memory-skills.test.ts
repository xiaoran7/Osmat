/**
 * Regression tests for android-standalone memory and skill fail-fast error handling
 * and browser-local offline preservation.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LS_PRODUCT_KEYS,
  resetAndroidLoopbackTokenCacheForTest,
} from '../src/state/productAndroidBridge';
import {
  createProductSkill,
  deleteProductSkill,
  mutateProductMemory,
  patchProductSkill,
  toggleProductSkill,
} from '../src/state/productApiClient';
import {
  resetActiveConnectionInfo,
  setActiveConnectionInfo,
} from '../src/state/productBootstrapConn';
import {
  getStandaloneMemoryStore,
  resetStandaloneMemoryStore,
} from '../src/state/productSseClient';

const origWindow = (globalThis as { window?: unknown }).window;
const origFetch = globalThis.fetch;

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    },
  };
}

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function setupAndroidStandaloneWindow() {
  const localStorage = createMockStorage();
  (globalThis as { window?: unknown }).window = {
    location: new URL('http://127.0.0.1:4391/'),
    localStorage,
  };
  setActiveConnectionInfo({
    mode: 'android-standalone',
    hubOrigin: 'http://127.0.0.1:4391',
    androidOrigin: 'http://127.0.0.1:4391',
  });
  return { localStorage };
}

afterEach(() => {
  resetStandaloneMemoryStore();
  resetActiveConnectionInfo();
  resetAndroidLoopbackTokenCacheForTest();
  (globalThis as { window?: unknown }).window = origWindow;
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe('android-standalone memory mutation fail-fast contract', () => {
  it('preserves localMemoryStore and returns ok: false on HTTP 400, HTTP 500, network error, and ok !== true', async () => {
    const { localStorage } = setupAndroidStandaloneWindow();
    const store = await getStandaloneMemoryStore({
      memoryRaw: 'Initial phone memory',
      userRaw: 'Initial user note',
    });
    const beforeState = store.getState();

    // 1. HTTP 400 with server error (e.g. char cap exceeded)
    globalThis.fetch = vi.fn(async () =>
      makeJsonResponse({ ok: false, error: 'MEMORY.md length exceeds cap' }, 400),
    );
    const res400 = await mutateProductMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'Should not commit on 400',
    });
    expect(res400.ok).toBe(false);
    expect(res400.error).toBe('MEMORY.md length exceeds cap');
    expect(res400.state.memoryEntries).toEqual(beforeState.memoryEntries);
    expect(res400.entries).toEqual(beforeState.memoryEntries);
    expect((await getStandaloneMemoryStore()).getState().memoryEntries).toEqual(beforeState.memoryEntries);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toBeNull();

    // 2. HTTP 500 without JSON body
    globalThis.fetch = vi.fn(async () => new Response('Internal Server Error', { status: 500 }));
    const res500 = await mutateProductMemory({
      action: 'add',
      target: 'USER.md',
      content: 'Should not commit on 500',
    });
    expect(res500.ok).toBe(false);
    expect(res500.error).toBeTruthy();
    expect(res500.state.userEntries).toEqual(beforeState.userEntries);
    expect((await getStandaloneMemoryStore()).getState().userEntries).toEqual(beforeState.userEntries);

    // 3. Network failure
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const resNet = await mutateProductMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'Should not commit on network error',
    });
    expect(resNet.ok).toBe(false);
    expect(resNet.error).toBeTruthy();
    expect(resNet.state.memoryEntries).toEqual(beforeState.memoryEntries);
    expect((await getStandaloneMemoryStore()).getState().memoryEntries).toEqual(beforeState.memoryEntries);

    // 4. HTTP 200 with ok: false
    globalThis.fetch = vi.fn(async () =>
      makeJsonResponse({ ok: false, message: 'disk write rejected' }, 200),
    );
    const resOkFalse = await mutateProductMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'Should not commit when ok is false',
    });
    expect(resOkFalse.ok).toBe(false);
    expect(resOkFalse.error).toBe('disk write rejected');
    expect((await getStandaloneMemoryStore()).getState().memoryEntries).toEqual(beforeState.memoryEntries);
  });

  it.each([200, 500])('keeps the replacement store when a previous write finishes with HTTP %i', async status => {
    const { localStorage } = setupAndroidStandaloneWindow();
    await getStandaloneMemoryStore({ memoryRaw: 'Previous tenant', userRaw: '' });
    globalThis.fetch = vi.fn(async () => {
      resetStandaloneMemoryStore();
      await getStandaloneMemoryStore({ memoryRaw: 'Current tenant', userRaw: '' });
      localStorage.setItem(LS_PRODUCT_KEYS.memory, 'current');
      return makeJsonResponse({ ok: status === 200 }, status);
    });

    const response = await mutateProductMemory({ action: 'add', target: 'MEMORY.md', content: 'Previous update' });
    expect(response.ok).toBe(false);
    expect(response.entries).toEqual(['Current tenant']);
    expect(response.state.memoryEntries).toEqual(['Current tenant']);
    expect((await getStandaloneMemoryStore()).getState().memoryEntries).toEqual(['Current tenant']);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toBe('current');
  });

  it('commits localMemoryStore only after confirmed HTTP 200 with ok: true', async () => {
    const { localStorage } = setupAndroidStandaloneWindow();
    localStorage.setItem(LS_PRODUCT_KEYS.memory, JSON.stringify({ memoryRaw: 'stale' }));
    await getStandaloneMemoryStore({ memoryRaw: 'Initial phone memory', userRaw: '' });

    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return makeJsonResponse({ ok: true }, 200);
    });

    const okRes = await mutateProductMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'Confirmed phone entry',
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.state.memoryEntries).toContain('Confirmed phone entry');
    expect((await getStandaloneMemoryStore()).getState().memoryEntries).toContain('Confirmed phone entry');
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('http://127.0.0.1:4391/v1/memory');
    expect(String(requests[0]?.body.memoryMd)).toContain('Confirmed phone entry');
  });
});

describe('android-standalone skills mutation fail-fast contract', () => {
  it('propagates errors and never falls back to browser localStorage on POST, PATCH, toggle, or DELETE failures', async () => {
    const { localStorage } = setupAndroidStandaloneWindow();

    // 1. POST HTTP 400 without skills array
    globalThis.fetch = vi.fn(async () =>
      makeJsonResponse({ ok: false, error: 'skill_name_required' }, 400),
    );
    const createRes = await createProductSkill({
      name: 'Broken Skill',
      category: 'custom',
      summary: 'Sum',
      content: 'Body',
      autoLoad: true,
    });
    expect(createRes).toEqual({ ok: false, error: 'skill_name_required', skills: [] });
    expect(localStorage.getItem(LS_PRODUCT_KEYS.skills)).toBeNull();

    // 2. PATCH HTTP 500
    globalThis.fetch = vi.fn(async () =>
      makeJsonResponse({ ok: false, message: 'write failed' }, 500),
    );
    const patchRes = await patchProductSkill('s1', { summary: 'Updated', autoLoad: true });
    expect(patchRes).toEqual({ ok: false, error: 'write failed', skills: [] });
    expect(localStorage.getItem(LS_PRODUCT_KEYS.skills)).toBeNull();

    // 3. Toggle network failure
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Network unreachable');
    });
    const toggleRes = await toggleProductSkill('s1', false);
    expect(toggleRes.ok).toBe(false);
    expect(toggleRes.skills).toEqual([]);
    expect(toggleRes.error).toBeTruthy();
    expect(localStorage.getItem(LS_PRODUCT_KEYS.skills)).toBeNull();

    // 4. DELETE HTTP 404 even when Android returns skills array
    globalThis.fetch = vi.fn(async () =>
      makeJsonResponse({ ok: false, skills: [{ id: 'other', name: 'Other' }] }, 404),
    );
    const delRes = await deleteProductSkill('missing-skill');
    expect(delRes.ok).toBe(false);
    expect(delRes.skills).toEqual([]);
    expect(delRes.error).toBeTruthy();
    expect(localStorage.getItem(LS_PRODUCT_KEYS.skills)).toBeNull();
  });
});

describe('browser-local offline memory and skills preservation', () => {
  it('still persists memory and skill mutations to localStorage in browser-local mode', async () => {
    const localStorage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: new URL('http://localhost:5173/'),
      localStorage,
    };
    resetActiveConnectionInfo();

    const memRes = await mutateProductMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'Offline browser memory',
    });
    expect(memRes.ok).toBe(true);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.memory)).toContain('Offline browser memory');

    const skillRes = await createProductSkill({
      name: 'Offline Skill',
      category: 'custom',
      summary: 'Works offline',
      content: 'Offline body',
      autoLoad: false,
    });
    expect(skillRes.ok).toBe(true);
    expect(localStorage.getItem(LS_PRODUCT_KEYS.skills)).toContain('Offline Skill');
  });
});
