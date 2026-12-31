/**
 * Behavioral regression tests for per-session `permissionPolicy` isolation and
 * `generationParams` lifecycle across session switch, strengthProfile/harnessMode changes,
 * parallel compare, explicit `createNewSession`, gateway switch, archive, and delete.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';
import { localComposerPermission } from '../src/lib/composerPermissions';
import { readLocalPermissionPolicy } from '../src/state/composerPreferences';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(key: string) { return store.has(key) ? store.get(key)! : null; },
    key(index: number) { return Array.from(store.keys())[index] ?? null; },
    removeItem(key: string) { store.delete(key); },
    setItem(key: string, value: string) { store.set(key, String(value)); },
  };
}

function stubBrowserWindow(origin = 'http://127.0.0.1:4390') {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const url = new URL(origin);
  const win = {
    localStorage,
    sessionStorage,
    location: {
      origin: url.origin,
      hostname: url.hostname,
      protocol: url.protocol,
      port: url.port,
      pathname: '/',
      search: '',
      hash: '',
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
    cancelAnimationFrame: () => {},
  };
  vi.stubGlobal('window', win);
  return { win, localStorage, sessionStorage };
}

function makeSession(
  sessionId: string,
  title: string,
  overrides: Partial<PersistentChatSession> = {},
): PersistentChatSession {
  return {
    sessionId,
    title,
    pinned: false,
    archived: false,
    workspaceLabel: 'ws',
    workspacePath: '/repo/demo',
    agentId: 'osmat',
    modelId: 'model-A',
    harnessMode: 'pi-sovereign',
    effort: '',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-24T00:00:00Z',
    updatedAt: '2026-12-24T00:00:00Z',
    entries: [],
    todos: [],
    ...overrides,
  };
}

function makeBootstrapJson(sessions: PersistentChatSession[]) {
  return Response.json({
    ok: true,
    version: '2.11.7',
    sessions,
    models: [
      { id: 'model-A', label: 'Model A', provider: 'test', modalities: { input: ['text'], output: ['text'] } },
      { id: 'model-B', label: 'Model B', provider: 'test', modalities: { input: ['text'], output: ['text'] } },
    ],
    settings: { defaultModelId: 'model-A', defaultHarnessMode: 'auto', defaultExecutionPlane: 'cloud-hub' },
    workspaces: [{ id: 'ws-1', path: '/repo/demo', label: 'demo', exists: true }],
    memory: { memoryEntries: [], userEntries: [], memoryChars: 0, memoryLimit: 2200, userChars: 0, userLimit: 1375, updatedAt: '2026-12-24T00:00:00Z' },
    skills: [],
    checkpoints: [],
    magpieConnected: false,
    agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true, description: 'agent' }],
  });
}

function makeCompareDoneSseResponse(sessionId: string) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'compare_done', sessionId })}\n\n`));
      ctrl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function mountTestStore() {
  vi.resetModules();
  const stateSlots: unknown[] = [];
  const refSlots: Array<{ current: unknown }> = [];
  let stateIdx = 0;
  let refIdx = 0;

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useState: <T,>(initial: T | (() => T)) => {
        const i = stateIdx++;
        if (!(i in stateSlots)) {
          stateSlots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setter = (next: T | ((prev: T) => T)) => {
          stateSlots[i] = typeof next === 'function' ? (next as (prev: T) => T)(stateSlots[i] as T) : next;
        };
        return [stateSlots[i] as T, setter] as const;
      },
      useRef: <T,>(initial: T) => {
        const i = refIdx++;
        if (!(i in refSlots)) refSlots[i] = { current: initial };
        return refSlots[i] as { current: T };
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useMemo: <T,>(fn: () => T) => fn(),
      useEffect: () => {},
      useLayoutEffect: () => {},
    };
  });

  const storeMod = await import('../src/state/useProductStore');
  const renderStore = (): OsmatProductStore => {
    stateIdx = 0;
    refIdx = 0;
    return storeMod.useProductStore();
  };
  return { renderStore };
}

afterEach(() => {
  vi.doUnmock('react');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('@osmat/web — per-session permissionPolicy & generationParams lifecycle', () => {
  it('isolates permissionPolicy across session switches and clears plan on setStrengthProfile / setHarnessMode', async () => {
    stubBrowserWindow();
    const sessionA = makeSession('sess-plan', 'Plan Session', { harnessMode: 'pi-sovereign', permissionPolicy: 'plan' });
    const sessionB = makeSession('sess-code', 'Coding Session', { harnessMode: 'pi-sovereign' });
    const patchPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const sessionsById = new Map<string, PersistentChatSession>([
      [sessionA.sessionId, sessionA],
      [sessionB.sessionId, sessionB],
    ]);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/v1/product/bootstrap')) return makeBootstrapJson([sessionA, sessionB]);
      if (url.includes('/v1/sessions/') && method === 'PATCH') {
        const sid = decodeURIComponent(url.split('/v1/sessions/')[1]!.split('?')[0]!);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchPayloads.push({ url, body });
        const cur = sessionsById.get(sid)!;
        const next: PersistentChatSession = {
          ...cur,
          ...(typeof body.harnessMode === 'string' ? { harnessMode: body.harnessMode as PersistentChatSession['harnessMode'] } : {}),
          ...(typeof body.strengthProfile === 'string' ? { strengthProfile: body.strengthProfile as PersistentChatSession['strengthProfile'] } : {}),
        };
        if ('permissionPolicy' in body) {
          if (body.permissionPolicy) next.permissionPolicy = body.permissionPolicy as PersistentChatSession['permissionPolicy'];
          else delete next.permissionPolicy;
        }
        sessionsById.set(sid, next);
        return Response.json({ ok: true, session: next });
      }
      if (url.includes('/v1/sessions/') && method === 'GET') {
        const sid = decodeURIComponent(url.split('/v1/sessions/')[1]!.split('?')[0]!);
        return Response.json({ ok: true, session: sessionsById.get(sid), totalEntries: 0, offset: 0, limit: 100, hasMore: false });
      }
      return Response.json({ ok: true });
    }));

    const { renderStore } = await mountTestStore();
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    // Select Plan Mode session A -> restores permissionPolicy === 'plan'
    store.selectSession(sessionA.sessionId);
    store = renderStore();
    expect(store.permissionPolicy).toBe('plan');
    expect(localComposerPermission(store.harnessMode, store.permissionPolicy).id).toBe('plan');

    // Switch to coding session B (no saved permissionPolicy) -> clears 'plan', falls back to pi-sovereign
    store.selectSession(sessionB.sessionId);
    store = renderStore();
    expect(store.permissionPolicy).toBeNull();
    expect(localComposerPermission(store.harnessMode, store.permissionPolicy).id).toBe('bypassPermissions');

    // Toggle Plan Mode on session B -> persists to session B without polluting Welcome localStorage
    store.setPermissionPolicy('plan');
    store = renderStore();
    expect(store.permissionPolicy).toBe('plan');
    expect(readLocalPermissionPolicy('osmat', '/repo/demo')).toBeNull();
    expect(patchPayloads.at(-1)?.body).toEqual({ permissionPolicy: 'plan' });

    // Switch back to session A, then change strengthProfile -> clears 'plan' in store and persists null
    store.selectSession(sessionA.sessionId);
    store = renderStore();
    expect(store.permissionPolicy).toBe('plan');
    store.setStrengthProfile('strong-pi');
    store = renderStore();
    expect(store.permissionPolicy).toBeNull();
    expect(store.harnessMode).toBe('pi-sovereign');
    expect(patchPayloads.at(-1)?.body).toEqual({
      strengthProfile: 'strong-pi',
      harnessMode: 'pi-sovereign',
      permissionPolicy: null,
    });

    // Re-enable plan on session A, then change harnessMode -> clears 'plan' as well
    store.setPermissionPolicy('plan');
    store = renderStore();
    expect(store.permissionPolicy).toBe('plan');
    store.setHarnessMode('omo-guarded');
    store = renderStore();
    expect(store.permissionPolicy).toBeNull();
    expect(store.harnessMode).toBe('omo-guarded');
    expect(patchPayloads.at(-1)?.body).toEqual({
      harnessMode: 'omo-guarded',
      strengthProfile: 'auto',
      permissionPolicy: null,
    });
  });

  it('forwards generationParams in parallel compare and createNewSession, migrates Welcome documents, and clears draftGenerationParams on gateway switch / archive / delete', async () => {
    stubBrowserWindow();
    const createPayloads: Array<Record<string, unknown>> = [];
    const comparePayloads: Array<Record<string, unknown>> = [];
    const sessionsById = new Map<string, PersistentChatSession>();

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/v1/product/bootstrap')) return makeBootstrapJson(Array.from(sessionsById.values()));
      if (url.endsWith('/v1/sessions') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        createPayloads.push(body);
        const created = makeSession(String(body.sessionId || `sess_${createPayloads.length}`), String(body.title || 'New'), {
          ...(body.generationParams ? { generationParams: body.generationParams as PersistentChatSession['generationParams'] } : {}),
          ...(body.permissionPolicy ? { permissionPolicy: body.permissionPolicy as PersistentChatSession['permissionPolicy'] } : {}),
        });
        sessionsById.set(created.sessionId, created);
        return Response.json({ ok: true, session: created });
      }
      if (url.includes('/v1/runs/compare') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        comparePayloads.push(body);
        return makeCompareDoneSseResponse(String(body.sessionId));
      }
      if (url.includes('/v1/sessions/') && method === 'PATCH') {
        const sid = decodeURIComponent(url.split('/v1/sessions/')[1]!.split('?')[0]!);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const cur = sessionsById.get(sid) ?? makeSession(sid, 'Updated');
        const next = { ...cur, ...body } as PersistentChatSession;
        sessionsById.set(sid, next);
        return Response.json({ ok: true, session: next });
      }
      if (url.includes('/v1/sessions/') && method === 'DELETE') {
        const sid = decodeURIComponent(url.split('/v1/sessions/')[1]!.split('?')[0]!);
        sessionsById.delete(sid);
        return Response.json({ ok: true, deleted: true, sessionId: sid });
      }
      if (url.includes('/v1/sessions/') && method === 'GET') {
        const sid = decodeURIComponent(url.split('/v1/sessions/')[1]!.split('?')[0]!);
        return Response.json({ ok: true, session: sessionsById.get(sid), totalEntries: 0, offset: 0, limit: 100, hasMore: false });
      }
      return Response.json({ ok: true });
    }));

    const { renderStore } = await mountTestStore();
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    // 1. On Welcome: set draftGenerationParams + attach document -> createNewSession carries generationParams, migrates document, clears draftGenerationParams
    store.setGenerationParams({ temperature: 0.35, maxOutputTokens: 1500 });
    store.addDocumentAttachments([{
      id: 'doc-1',
      name: 'spec.pdf',
      mediaType: 'application/pdf',
      extractedText: 'spec text',
      sizeBytes: 120,
      pageCount: 1,
      truncated: false,
    }]);
    store = renderStore();
    expect(store.generationParams).toEqual({ temperature: 0.35, maxOutputTokens: 1500 });
    expect(store.attachedDocuments).toHaveLength(1);

    const createdId = await store.createNewSession({ title: 'From Welcome' });
    store = renderStore();
    expect(createdId).toBeTruthy();
    expect(createPayloads.at(-1)?.generationParams).toEqual({ temperature: 0.35, maxOutputTokens: 1500 });
    expect(store.attachedDocuments).toHaveLength(1);
    expect(store.attachedDocuments[0]?.id).toBe('doc-1');

    // Archiving active session clears draftGenerationParams so Welcome starts clean
    await store.archiveSession(createdId!, true);
    store = renderStore();
    expect(store.activeSessionId).toBe('');
    expect(store.generationParams).toBeUndefined();

    // 2. On Welcome: set draftGenerationParams and run parallel compare -> forwards to both createProductSession & POST /v1/runs/compare, clears draftGenerationParams
    store.setGenerationParams({ temperature: 0.15, topP: 0.8 });
    store.setCompareModelIds(['model-A', 'model-B']);
    store = renderStore();
    const okCompare = await store.sendComparePrompt(['model-A', 'model-B'], { overrideText: 'compare prompt' });
    store = renderStore();
    expect(okCompare).toBe(true);
    expect(createPayloads.at(-1)?.generationParams).toEqual({ temperature: 0.15, topP: 0.8 });
    expect(comparePayloads.at(-1)?.generationParams).toEqual({ temperature: 0.15, topP: 0.8 });

    // Deleting active session returns to Welcome with draftGenerationParams reset to undefined
    const compareSid = store.activeSessionId;
    expect(compareSid).toBeTruthy();
    await store.deleteSession(compareSid);
    store = renderStore();
    expect(store.activeSessionId).toBe('');
    expect(store.generationParams).toBeUndefined();

    // 3. On Welcome: set draftGenerationParams, then switch gateway -> draftGenerationParams resets to undefined
    store.setGenerationParams({ temperature: 0.9, maxOutputTokens: 2048 });
    store = renderStore();
    expect(store.generationParams).toEqual({ temperature: 0.9, maxOutputTokens: 2048 });
    await store.saveGatewayBaseUrl('http://127.0.0.1:4399');
    store = renderStore();
    expect(store.generationParams).toBeUndefined();
  });
});
