/**
 * Behavioral regression tests for shared gateway-scope guards across all async web store mutations
 * (`gateway-switch-mutation-guards.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileCheckpointRecord, PersistentChatSession } from '@osmat/protocol';
import type { OsmatProductStore } from '../src/types/product';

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
    modelId: 'model-A',
    harnessMode: 'auto',
    effort: '',
    executionPlane: 'cloud-hub',
    createdAt: '2026-12-24T00:00:00Z',
    updatedAt: '2026-12-24T00:00:00Z',
    entries: [],
    activeLeafId: 'leaf_init',
    todos: [],
    ...overrides,
  };
}

function makeCheckpoint(
  checkpointId: string,
  filePath: string,
  overrides: Partial<FileCheckpointRecord> = {},
): FileCheckpointRecord {
  return {
    checkpointId,
    sessionId: 'sess_shared',
    filePath,
    createdAt: '2026-12-24T00:00:00Z',
    sizeBytes: 12,
    ...overrides,
  };
}

function makeBootstrapJson(
  label: string,
  sessions: PersistentChatSession[],
  checkpoints: FileCheckpointRecord[] = [],
) {
  return Response.json({
    ok: true,
    version: `2.11.1-${label}`,
    sessions,
    models: [{ id: `model-${label}`, label: `Model ${label}`, provider: label }],
    settings: { defaultModelId: `model-${label}`, startInstruction: `prompt-${label}` },
    workspaces: [],
    memory: {
      memoryEntries: [],
      userEntries: [],
      memoryChars: 0,
      memoryLimit: 2200,
      userChars: 0,
      userLimit: 1375,
      updatedAt: '2026-12-24T00:00:00Z',
    },
    skills: [],
    checkpoints,
  });
}

function createControlledSseStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) { controller = ctrl; },
  });
  return {
    response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push(event: Record<string, unknown>) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    },
    close() {
      try { controller.close(); } catch { /* already closed */ }
    },
  };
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
  const apiMod = await import('../src/state/productApiClient');
  const ephemeralMod = await import('../src/state/ephemeralStores');
  const renderStore = (): OsmatProductStore => {
    stateIdx = 0;
    refIdx = 0;
    return storeMod.useProductStore();
  };
  return { renderStore, apiMod, ephemeralMod };
}

afterEach(() => {
  vi.doUnmock('react');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

const GW_A = 'https://gateway-a.example.com';
const GW_B = 'https://gateway-b.example.com';

describe('Gateway-scope guard across async web store mutations', () => {
  it('discards stale createNewSession response and skips initialPrompt dispatch after mid-flight gateway switch', async () => {
    stubBrowserWindow();
    const deferredCreate = Promise.withResolvers<Response>();
    const gwBRequests: string[] = [];

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(GW_B)) {
        gwBRequests.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/v1/product/bootstrap')) {
          return Promise.resolve(makeBootstrapJson('B', [makeSession('sess_b', 'Gateway B Session')]));
        }
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('A', []));
      }
      if (url.startsWith(`${GW_A}/v1/sessions`) && init?.method === 'POST') {
        return deferredCreate.promise;
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl(GW_A);
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    const createPromise = store.createNewSession({ initialPrompt: 'Hello Gateway A' });
    await store.saveGatewayBaseUrl(GW_B);

    deferredCreate.resolve(Response.json({ ok: true, session: makeSession('sess_a_late', 'Late A Session') }));
    const returnedId = await createPromise;
    await new Promise((r) => setTimeout(r, 10));
    store = renderStore();

    expect(returnedId).toBe('');
    expect(store.activeSessionId).toBe('');
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess_b']);
    expect(gwBRequests.some((r) => r.includes('/v1/runs/stream'))).toBe(false);
  });

  it('prevents stale renameSession failure rollback from overwriting Gateway B session or showing toast', async () => {
    stubBrowserWindow();
    const deferredPatch = Promise.withResolvers<Response>();

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${GW_B}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('B', [makeSession('sess_shared', 'Gateway B Title')]));
      }
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('A', [makeSession('sess_shared', 'Gateway A Title')]));
      }
      if (url.startsWith(`${GW_A}/v1/sessions/sess_shared`) && init?.method === 'PATCH') {
        return deferredPatch.promise;
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl(GW_A);
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    const renamePromise = store.renameSession('sess_shared', 'Renamed A');
    await store.saveGatewayBaseUrl(GW_B);

    deferredPatch.resolve(Response.json({ ok: false }, { status: 500 }));
    await renamePromise;
    store = renderStore();

    expect(store.sessions.find((s) => s.sessionId === 'sess_shared')?.title).toBe('Gateway B Title');
    expect(store.toasts.some((t) => t.message.includes('重命名对话失败'))).toBe(false);
  });

  it('prevents stale togglePinSession failure rollback from overwriting Gateway B session or showing toast', async () => {
    stubBrowserWindow();
    const deferredPatch = Promise.withResolvers<Response>();

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${GW_B}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('B', [makeSession('sess_shared', 'Gateway B', { pinned: true })]));
      }
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('A', [makeSession('sess_shared', 'Gateway A', { pinned: false })]));
      }
      if (url.startsWith(`${GW_A}/v1/sessions/sess_shared`) && init?.method === 'PATCH') {
        return deferredPatch.promise;
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl(GW_A);
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    const pinPromise = store.togglePinSession('sess_shared');
    await store.saveGatewayBaseUrl(GW_B);

    deferredPatch.resolve(Response.json({ ok: false }, { status: 500 }));
    await pinPromise;
    store = renderStore();

    expect(store.sessions.find((s) => s.sessionId === 'sess_shared')?.pinned).toBe(true);
    expect(store.toasts.some((t) => t.message.includes('更新置顶状态失败'))).toBe(false);
  });

  it('discards mid-flight archiveSession result and fences stale undo toast callback after gateway switch', async () => {
    stubBrowserWindow();
    const deferredArchive = Promise.withResolvers<Response>();
    const gwBRequests: string[] = [];
    let archiveAttempt = 0;

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(GW_B)) {
        gwBRequests.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/v1/product/bootstrap')) {
          return Promise.resolve(makeBootstrapJson('B', [
            makeSession('sess_shared', 'Gateway B Session', { archived: false }),
          ]));
        }
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('A', [
          makeSession('sess_shared', 'Gateway A Session', { archived: false }),
          makeSession('sess_undo', 'Undo Target A', { archived: false }),
        ]));
      }
      if (url.startsWith(`${GW_A}/v1/sessions/sess_shared`) && init?.method === 'PATCH') {
        archiveAttempt += 1;
        return deferredArchive.promise;
      }
      if (url.startsWith(`${GW_A}/v1/sessions/sess_undo`) && init?.method === 'PATCH') {
        return Promise.resolve(Response.json({
          ok: true,
          session: makeSession('sess_undo', 'Undo Target A', { archived: true }),
        }));
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl(GW_A);
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    // 1. Archive succeeds on Gateway A and emits an undo toast
    const okUndoTarget = await store.archiveSession('sess_undo', true);
    store = renderStore();
    expect(okUndoTarget).toBe(true);
    const undoToast = store.toasts.find((t) => t.message === '对话已移入归档' && t.actionLabel === '撤销');
    expect(undoToast?.onAction).toBeDefined();

    // 2. Start mid-flight archive on Gateway A, then switch to Gateway B
    const midFlightArchive = store.archiveSession('sess_shared', true);
    expect(archiveAttempt).toBe(1);
    await store.saveGatewayBaseUrl(GW_B);

    deferredArchive.resolve(Response.json({
      ok: true,
      session: makeSession('sess_shared', 'Gateway A Session', { archived: true }),
    }));
    const midFlightResult = await midFlightArchive;
    store = renderStore();

    expect(midFlightResult).toBe(false);
    expect(store.sessions.find((s) => s.sessionId === 'sess_shared')?.archived).toBe(false);

    // 3. Clicking the stale Gateway A undo toast after switching to Gateway B must be a no-op
    undoToast!.onAction!();
    await new Promise((r) => setTimeout(r, 10));
    expect(gwBRequests.some((r) => r.includes('PATCH') && r.includes('/v1/sessions/'))).toBe(false);
  });

  it('prevents deleteSession failure rollback and skips DELETE after mid-abort gateway switch', async () => {
    stubBrowserWindow();
    const deferredDelete = Promise.withResolvers<Response>();
    const deferredAbort = Promise.withResolvers<Response>();
    const sseA = createControlledSseStream();
    const gwBRequests: string[] = [];

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(GW_B)) {
        gwBRequests.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/v1/product/bootstrap')) {
          return Promise.resolve(makeBootstrapJson('B', [makeSession('sess_b', 'Gateway B Session')]));
        }
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('A', [
          makeSession('sess_del_fail', 'Delete Fail A'),
          makeSession('sess_del_abort', 'Delete Abort A'),
        ]));
      }
      if (url.startsWith(`${GW_A}/v1/sessions/sess_del_fail`) && init?.method === 'DELETE') {
        return deferredDelete.promise;
      }
      if (url.startsWith(`${GW_A}/v1/runs/stream`)) {
        return Promise.resolve(sseA.response);
      }
      if (url.startsWith(`${GW_A}/v1/runs/run_a_del/abort`)) {
        return deferredAbort.promise;
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    // Part 1: failure rollback must be discarded after gateway switch
    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl(GW_A);
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    store.selectSession('sess_del_fail');
    store = renderStore();

    const deleteFailPromise = store.deleteSession('sess_del_fail');
    await store.saveGatewayBaseUrl(GW_B);

    deferredDelete.resolve(Response.json({ ok: false }, { status: 500 }));
    await deleteFailPromise;
    store = renderStore();

    expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess_b']);
    expect(store.activeSessionId).toBe('');
    expect(store.toasts.some((t) => t.message.includes('删除对话失败'))).toBe(false);

    // Part 2: gateway switch during abortActiveProductRun must not send DELETE to Gateway B
    await store.saveGatewayBaseUrl(GW_A);
    store = renderStore();
    store.selectSession('sess_del_abort');
    store = renderStore();

    const runPromise = store.sendPrompt('Run on A', 'sess_del_abort');
    await new Promise((r) => setTimeout(r, 10));
    sseA.push({ type: 'run_start', runId: 'run_a_del', resolvedMode: 'pi-sovereign', modelId: 'model-A' });
    await new Promise((r) => setTimeout(r, 10));
    store = renderStore();
    expect(store.streamingRun?.runId).toBe('run_a_del');

    const deleteAbortPromise = store.deleteSession('sess_del_abort');
    gwBRequests.length = 0;
    await store.saveGatewayBaseUrl(GW_B);

    sseA.close();
    deferredAbort.resolve(Response.json({ ok: true }));
    await Promise.all([runPromise, deleteAbortPromise]);
    await new Promise((r) => setTimeout(r, 10));

    expect(gwBRequests.some((r) => r.startsWith('DELETE '))).toBe(false);
  });

  it('discards stale exportSessionMarkdown without triggering download or toast after gateway switch', async () => {
    stubBrowserWindow();
    const deferredExport = Promise.withResolvers<Response>();
    const clickSpy = vi.fn();
    vi.stubGlobal('document', {
      hidden: false,
      visibilityState: 'visible',
      body: { appendChild: vi.fn() },
      createElement: () => ({ click: clickSpy, remove: vi.fn() }),
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith(`${GW_B}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('B', [makeSession('sess_b', 'Gateway B')]));
      }
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('A', [makeSession('sess_a', 'Gateway A')]));
      }
      if (url.startsWith(`${GW_A}/v1/sessions/sess_a/export`)) {
        return deferredExport.promise;
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl(GW_A);
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    const exportPromise = store.exportSessionMarkdown('sess_a');
    await store.saveGatewayBaseUrl(GW_B);

    deferredExport.resolve(new Response('# Stale A Export', { status: 200 }));
    await exportPromise;
    store = renderStore();

    expect(clickSpy).not.toHaveBeenCalled();
    expect(store.toasts.some((t) => t.message.includes('已导出'))).toBe(false);
  });

  it('discards in-flight and queued switchSessionBranchLeaf updates after mid-flight gateway switch', async () => {
    stubBrowserWindow();
    const deferredPatchA = Promise.withResolvers<Response>();
    const gwBRequests: string[] = [];

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(GW_B)) {
        gwBRequests.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/v1/product/bootstrap')) {
          return Promise.resolve(makeBootstrapJson('B', [
            makeSession('sess_shared', 'Gateway B', { activeLeafId: 'leaf_b1', todos: [] }),
          ]));
        }
        if (url.includes('/v1/sessions/sess_shared')) {
          return Promise.resolve(Response.json({
            ok: true,
            session: makeSession('sess_shared', 'Gateway B', { activeLeafId: 'leaf_b1', todos: [] }),
          }));
        }
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('A', [
          makeSession('sess_shared', 'Gateway A', { activeLeafId: 'leaf_a1', todos: [] }),
        ]));
      }
      if (url.startsWith(`${GW_A}/v1/sessions/sess_shared`) && init?.method === 'PATCH') {
        return deferredPatchA.promise;
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const { renderStore, apiMod, ephemeralMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl(GW_A);
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    // Queue two branch switches on Gateway A while the first PATCH is in flight
    const firstSwitch = store.switchSessionBranchLeaf!('sess_shared', 'leaf_a2');
    const queuedSwitch = store.switchSessionBranchLeaf!('sess_shared', 'leaf_a3');

    await store.saveGatewayBaseUrl(GW_B);
    store = renderStore();
    store.selectSession('sess_shared');
    store = renderStore();
    ephemeralMod.recordSessionRunUsage('sess_shared', {
      turnsExecuted: 1,
      usage: { inputTokens: 50, outputTokens: 20 },
    });
    gwBRequests.length = 0;

    deferredPatchA.resolve(Response.json({
      ok: true,
      session: makeSession('sess_shared', 'Gateway A', {
        activeLeafId: 'leaf_a2',
        todos: [{ id: 't1', content: 'Stale A todo', status: 'pending' }],
      }),
    }));
    await Promise.all([firstSwitch, queuedSwitch]);
    await new Promise((r) => setTimeout(r, 10));
    store = renderStore();

    const gwBSess = store.sessions.find((s) => s.sessionId === 'sess_shared');
    expect(gwBSess?.activeLeafId).toBe('leaf_b1');
    expect(gwBSess?.todos).toEqual([]);
    expect(ephemeralMod.lastUsageBySession.has('sess_shared')).toBe(true);
    expect(gwBRequests.some((r) => r.startsWith('PATCH '))).toBe(false);
    expect(gwBRequests.some((r) => r.includes('/v1/prompt/compile'))).toBe(false);
    expect(store.toasts.some((t) => t.message.includes('切换分支失败'))).toBe(false);
  });

  it('discards stale rollbackCheckpoint and updateSettings responses after mid-flight gateway switch', async () => {
    stubBrowserWindow();
    const deferredRollback = Promise.withResolvers<Response>();
    const deferredSettings = Promise.withResolvers<Response>();

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${GW_B}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson(
          'B',
          [makeSession('sess_b', 'Gateway B')],
          [makeCheckpoint('cp_shared', '/repo-B/b.ts')],
        ));
      }
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson(
          'A',
          [makeSession('sess_a', 'Gateway A')],
          [makeCheckpoint('cp_shared', '/repo-A/a.ts')],
        ));
      }
      if (url.startsWith(`${GW_A}/v1/checkpoints/cp_shared/rollback`) && init?.method === 'POST') {
        return deferredRollback.promise;
      }
      if (url.startsWith(`${GW_A}/v1/product/settings`) && init?.method === 'PATCH') {
        return deferredSettings.promise;
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl(GW_A);
    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    const rollbackPromise = store.rollbackCheckpoint('cp_shared');
    const settingsPromise = store.updateSettings({ startInstruction: 'stale-A-instruction' });
    await store.saveGatewayBaseUrl(GW_B);

    const cachedBeforeLateSettle = JSON.parse(window.localStorage.getItem('osmat.v2.settings') ?? '{}') as Record<string, unknown>;
    expect(cachedBeforeLateSettle.startInstruction).toBe('prompt-B');

    deferredRollback.resolve(Response.json({
      ok: true,
      checkpoint: makeCheckpoint('cp_shared', '/repo-A/a.ts', { restoredAt: '2026-12-25T00:00:00Z' }),
    }));
    deferredSettings.resolve(Response.json({
      ok: true,
      settings: { defaultModelId: 'model-A', startInstruction: 'stale-A-instruction' },
    }));

    const [_, settingsOk] = await Promise.all([rollbackPromise, settingsPromise]);
    store = renderStore();

    const cachedAfterLateSettle = JSON.parse(window.localStorage.getItem('osmat.v2.settings') ?? '{}') as Record<string, unknown>;
    expect(settingsOk).toBe(false);
    expect(store.checkpoints.find((c) => c.checkpointId === 'cp_shared')?.filePath).toBe('/repo-B/b.ts');
    expect(store.checkpoints.find((c) => c.checkpointId === 'cp_shared')?.restoredAt).toBeUndefined();
    expect(store.settings.startInstruction).toBe('prompt-B');
    expect(cachedAfterLateSettle.startInstruction).toBe('prompt-B');
    expect(cachedAfterLateSettle.defaultModelId).toBe('model-B');
    expect(store.toasts.some((t) => t.message.includes('已恢复文件'))).toBe(false);
    expect(store.toasts.some((t) => t.message === '设置已保存')).toBe(false);
  });

  it('prevents late updateProductSettings responses from overwriting local settings cache in server-hub and android-standalone modes', async () => {
    stubBrowserWindow();
    const deferredHubSettings = Promise.withResolvers<Response>();
    const deferredAndroidConfig = Promise.withResolvers<Response>();

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('A', []));
      }
      if (url.startsWith(`${GW_A}/v1/product/settings`) && init?.method === 'PATCH') {
        return deferredHubSettings.promise;
      }
      if (url.startsWith(`${GW_B}/v1/product/bootstrap`)) {
        return Promise.resolve(Response.json({ ok: false }, { status: 404 }));
      }
      if (url.startsWith(`${GW_B}/v1/android/status`)) {
        return Promise.resolve(Response.json({
          ok: true,
          version: '2.11.1',
          config: { defaultModelId: 'android-model-B', startInstruction: 'android-prompt-B' },
        }));
      }
      if (url.startsWith(`${GW_B}/v1/sessions`)) {
        return Promise.resolve(Response.json({ ok: true, sessions: [] }));
      }
      if (url.startsWith(`${GW_B}/v1/memory`)) {
        return Promise.resolve(Response.json({ ok: true, memoryMd: '', userMd: '' }));
      }
      if (url.startsWith(`${GW_B}/v1/skills`)) {
        return Promise.resolve(Response.json({ ok: true, skills: [] }));
      }
      if (url.startsWith(`${GW_B}/v1/config`) && init?.method === 'POST') {
        return deferredAndroidConfig.promise;
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const apiMod = await import('../src/state/productApiClient');

    // 1. server-hub late success after gateway switch must not overwrite osmat.v2.settings
    apiMod.setStoredGatewayBaseUrl(GW_A);
    await apiMod.fetchProductBootstrap();
    const pendingHub = apiMod.updateProductSettings({ startInstruction: 'stale-hub-A' });

    apiMod.setStoredGatewayBaseUrl(GW_B);
    await apiMod.fetchProductBootstrap();
    expect(JSON.parse(window.localStorage.getItem('osmat.v2.settings') ?? '{}').startInstruction).toBe('android-prompt-B');

    deferredHubSettings.resolve(Response.json({
      ok: true,
      settings: { defaultModelId: 'model-A', startInstruction: 'stale-hub-A' },
    }));
    const hubOutcome = await pendingHub;
    expect(hubOutcome.ok).toBe(true);
    expect(JSON.parse(window.localStorage.getItem('osmat.v2.settings') ?? '{}').startInstruction).toBe('android-prompt-B');

    // 2. android-standalone late success after gateway switch must not overwrite osmat.v2.settings
    const pendingAndroid = apiMod.updateProductSettings({ startInstruction: 'stale-android-B' });
    apiMod.setStoredGatewayBaseUrl(GW_A);
    await apiMod.fetchProductBootstrap();
    expect(JSON.parse(window.localStorage.getItem('osmat.v2.settings') ?? '{}').startInstruction).toBe('prompt-A');

    deferredAndroidConfig.resolve(Response.json({
      ok: true,
      config: { defaultModel: 'android-model-B', startInstruction: 'stale-android-B' },
    }));
    const androidOutcome = await pendingAndroid;
    expect(androidOutcome.ok).toBe(true);
    expect(JSON.parse(window.localStorage.getItem('osmat.v2.settings') ?? '{}').startInstruction).toBe('prompt-A');
  });

  it('aborts Android branchProductSession fallback before createProductSession and persistLocalSessionTurn on mid-flight gateway switch', async () => {
    stubBrowserWindow();
    const deferredFetchSrc = Promise.withResolvers<Response>();
    const deferredCreate = Promise.withResolvers<Response>();
    const gwARequests: string[] = [];
    const gwBRequests: string[] = [];

    const sourceSession = makeSession('sess_android_src', 'Android Source', {
      entries: [
        { id: 'e1', parentId: null, role: 'user', text: 'hello', createdAt: '2026-12-25T00:00:00Z' },
        { id: 'e2', parentId: 'e1', role: 'assistant', text: 'world', createdAt: '2026-12-25T00:00:01Z' },
      ],
      todos: [{ id: 't1', content: 'android todo', status: 'pending' }],
    });

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.startsWith(GW_A)) gwARequests.push(`${method} ${url}`);
      if (url.startsWith(GW_B)) gwBRequests.push(`${method} ${url}`);
      if (url.startsWith(`${GW_A}/v1/product/bootstrap`)) {
        return Promise.resolve(makeBootstrapJson('A', [makeSession('sess_a', 'Gateway A')]));
      }
      if (url.startsWith(`${GW_B}/v1/product/bootstrap`)) {
        return Promise.resolve(Response.json({ ok: false }, { status: 404 }));
      }
      if (url.startsWith(`${GW_B}/v1/android/status`)) {
        return Promise.resolve(Response.json({ ok: true, version: '2.11.1', config: {} }));
      }
      if (url.startsWith(`${GW_B}/v1/sessions/sess_android_src/branch`) && method === 'POST') {
        return Promise.resolve(Response.json({ ok: false }, { status: 404 }));
      }
      if (url.startsWith(`${GW_B}/v1/sessions/sess_android_src`) && method === 'GET') {
        return deferredFetchSrc.promise;
      }
      if (url === `${GW_B}/v1/sessions` && method === 'POST') {
        return deferredCreate.promise;
      }
      if (url.startsWith(`${GW_B}/v1/sessions`) && method === 'GET') {
        return Promise.resolve(Response.json({ ok: true, sessions: [] }));
      }
      if (url.startsWith(`${GW_B}/v1/memory`)) {
        return Promise.resolve(Response.json({ ok: true, memoryMd: '', userMd: '' }));
      }
      if (url.startsWith(`${GW_B}/v1/skills`)) {
        return Promise.resolve(Response.json({ ok: true, skills: [] }));
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const apiMod = await import('../src/state/productApiClient');

    // Stage 1: switch gateway while Android fallback awaits fetchProductSession (no fallbackSource)
    apiMod.setStoredGatewayBaseUrl(GW_B);
    await apiMod.fetchProductBootstrap();
    const pendingDuringFetch = apiMod.branchProductSession('sess_android_src', 'e2');
    await vi.waitFor(() => expect(gwBRequests.some((r) => r === `GET ${GW_B}/v1/sessions/sess_android_src`)).toBe(true));

    apiMod.setStoredGatewayBaseUrl(GW_A);
    await apiMod.fetchProductBootstrap();
    deferredFetchSrc.resolve(Response.json({ ok: true, session: { id: 'sess_android_src', title: 'Android Source', messages: sourceSession.entries } }));

    expect(await pendingDuringFetch).toBeNull();
    expect(gwARequests.some((r) => r === `POST ${GW_A}/v1/sessions`)).toBe(false);
    expect(window.localStorage.getItem('osmat.v2.sessions')).toBeNull();
    expect(window.localStorage.getItem('osmat.v2.android-session-meta')).toBeNull();

    // Stage 2: switch gateway while Android fallback awaits createProductSession (before persistLocalSessionTurn)
    apiMod.setStoredGatewayBaseUrl(GW_B);
    await apiMod.fetchProductBootstrap();
    const pendingDuringCreate = apiMod.branchProductSession('sess_android_src', 'e2', sourceSession);
    await vi.waitFor(() => expect(gwBRequests.some((r) => r === `POST ${GW_B}/v1/sessions`)).toBe(true));

    apiMod.setStoredGatewayBaseUrl(GW_A);
    await apiMod.fetchProductBootstrap();
    deferredCreate.resolve(Response.json({ ok: true, session: { id: 'sess_android_branch_late', title: 'Android Source (分支)', messages: [] } }));

    expect(await pendingDuringCreate).toBeNull();
    expect(window.localStorage.getItem('osmat.v2.sessions')).toBeNull();
    expect(window.localStorage.getItem('osmat.v2.android-session-meta')).toBeNull();
  });
});
