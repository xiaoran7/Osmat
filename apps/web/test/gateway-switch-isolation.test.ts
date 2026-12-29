/**
 * Behavioral regression tests for gateway-switch state reset and run epoch fencing (`gateway-switch-isolation.test.ts`).
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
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

function makeSession(sessionId: string, title: string): PersistentChatSession {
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
    todos: [],
  };
}

function makeRichBootstrapJson(label: string, sessions: PersistentChatSession[]) {
  return Response.json({
    ok: true,
    version: `2.10.9-${label}`,
    sessions,
    models: [{ id: `model-${label}`, label: `Model ${label}`, provider: label, modalities: { input: ['text'], output: ['text'] } }],
    settings: { defaultModelId: `model-${label}`, startInstruction: `prompt-${label}` },
    workspaces: [{ id: `ws-${label}`, path: `/repo-${label}`, label, exists: true }],
    memory: {
      memoryEntries: [`Memory ${label}`],
      userEntries: [`User ${label}`],
      memoryChars: 12,
      memoryLimit: 2200,
      userChars: 10,
      userLimit: 1375,
      updatedAt: '2026-12-24T00:00:00Z',
    },
    skills: [{ id: `skill-${label}`, name: `Skill ${label}`, description: 'desc', category: 'custom', enabled: true, content: 'body' }],
    checkpoints: [{ checkpointId: `cp-${label}`, sessionId: sessions[0]?.sessionId ?? 's1', filePath: `/repo-${label}/a.ts`, createdAt: '2026-12-24T00:00:00Z', sizeBytes: 10 }],
    osmatHome: { rootDir: `/home/${label}`, configPath: `/home/${label}/config.json` },
    magpieConnected: true,
    agents: [{ id: `agent-${label}`, label: `Agent ${label}`, kind: 'builtin', available: true, launchable: true, description: 'agent' }],
  });
}

function createControlledSseStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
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

describe('Gateway switch state reset and run epoch fencing', () => {
  it('moves only the selected follow-up into its own draft, keeping existing text, images and the extracted PDF', async () => {
    stubBrowserWindow('http://127.0.0.1:4390');
    vi.stubGlobal('fetch', async () => Response.json({ session: makeSession('main', 'Main') }));
    const { renderStore } = await mountTestStore();
    renderStore().selectSession('main');
    let store = renderStore();
    store.setComposerText('Draft');
    store.enqueuePrompt('First');
    store.enqueuePrompt('Second', 'main',
      [{ name: 'image.png', mediaType: 'image/png', dataBase64: 'YWJj' }],
      [{ name: 'paper.pdf', mediaType: 'application/pdf', dataBase64: 'YQ==', extractedText: 'abstract' }]);
    store = renderStore();
    const [first, second] = store.queuedPrompts!;
    store.editQueuedPrompt!(second!.id);
    store.editQueuedPrompt!(second!.id);
    store = renderStore();
    expect(store.composerText).toBe('Draft\n\nSecond');
    expect(store.queuedPrompts).toEqual([first]);
    expect(store.attachedImages).toMatchObject([{ name: 'image.png', sizeBytes: 3 }]);
    expect(store.attachedDocuments).toMatchObject([{ name: 'paper.pdf', sizeBytes: 1, extractedText: 'abstract' }]);
    store.selectSession('other');
    store.editQueuedPrompt!(first!.id);
    const other = renderStore();
    expect(other.attachedImages).toEqual([]);
    expect(other.attachedDocuments).toEqual([]);
    other.selectSession('main');
    expect(renderStore().queuedPrompts).toEqual([first]);
  });

  it('aborts active sendPrompt run, drops late SSE events, skips post-run fetch and queue drain on Gateway B', async () => {
    stubBrowserWindow('http://127.0.0.1:4390');
    const sseA = createControlledSseStream();
    let streamSignalA: AbortSignal | undefined;
    const gatewayBRequests: string[] = [];

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://gateway-b.example.com')) {
        gatewayBRequests.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/v1/product/bootstrap')) {
          return Promise.resolve(makeRichBootstrapJson('B', [makeSession('sess_shared', 'Gateway B Session')]));
        }
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return Promise.resolve(makeRichBootstrapJson('A', [makeSession('sess_shared', 'Gateway A Session')]));
      }
      if (url.startsWith('https://gateway-a.example.com/v1/runs/stream')) {
        streamSignalA = init?.signal ?? undefined;
        return Promise.resolve(sseA.response);
      }
      if (url.startsWith('https://gateway-a.example.com/v1/sessions/sess_shared')) {
        return Promise.resolve(Response.json({ session: makeSession('sess_shared', 'Gateway A Session') }));
      }
      return Promise.resolve(Response.json({ ok: true, runs: [] }));
    });

    const { renderStore, apiMod, ephemeralMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    store.selectSession('sess_shared');
    store = renderStore();

    // Seed per-session usage caches from Gateway A
    ephemeralMod.recordSessionRunUsage('sess_shared', {
      turnsExecuted: 1,
      usage: { inputTokens: 100, outputTokens: 50 },
      lastTurnUsage: { inputTokens: 80, outputTokens: 40 },
    });
    expect(ephemeralMod.lastUsageBySession.size).toBe(1);
    expect(ephemeralMod.lastTurnUsageBySession.size).toBe(1);

    // Start streaming run on Gateway A and enqueue a follow-up prompt
    const runPromise = store.sendPrompt('First prompt on A', 'sess_shared');
    await vi.waitFor(() => expect(streamSignalA).toBeDefined());
    sseA.push({ type: 'run_start', runId: 'run_a1', resolvedMode: 'pi-sovereign', modelId: 'model-A' });
    sseA.push({ type: 'text_delta', runId: 'run_a1', delta: 'Partial reply from A' });
    sseA.push({
      type: 'approval_needed',
      runId: 'run_a1',
      approvalId: 'apr_a1',
      toolCallId: 'tc_a1',
      toolName: 'exec_shell',
      reason: 'Confirm on A',
      risk: 'high',
      code: 'HIGH_RISK',
    });
    await new Promise((r) => setTimeout(r, 15));
    store = renderStore();
    expect(store.streamingRun?.runId).toBe('run_a1');
    expect(ephemeralMod.getStreamingDeltaSnapshot()?.assistantText).toBe('Partial reply from A');

    store.enqueuePrompt('Queued prompt for A', 'sess_shared');
    store = renderStore();
    expect(store.queuedPrompts).toHaveLength(1);

    // Switch to Gateway B mid-run
    await store.saveGatewayBaseUrl('https://gateway-b.example.com');
    store = renderStore();

    expect(streamSignalA?.aborted).toBe(true);
    expect(store.streamingRun).toBeNull();
    expect(ephemeralMod.getStreamingDeltaSnapshot()).toBeNull();
    expect(store.queuedPrompts).toEqual([]);
    expect(store.pendingApproval).toBeNull();
    expect(ephemeralMod.lastUsageBySession.size).toBe(0);
    expect(ephemeralMod.lastTurnUsageBySession.size).toBe(0);

    // Late SSE events and stream termination from Gateway A must be dropped and fenced
    sseA.push({ type: 'text_delta', runId: 'run_a1', delta: 'Late leaked text' });
    sseA.push({ type: 'run_done', runId: 'run_a1', turnsExecuted: 1, usage: { inputTokens: 10, outputTokens: 5 }, finalText: 'Late leaked text' });
    sseA.close();
    await runPromise;
    await new Promise((r) => setTimeout(r, 15));
    store = renderStore();

    expect(ephemeralMod.getStreamingDeltaSnapshot()).toBeNull();
    expect(ephemeralMod.lastUsageBySession.size).toBe(0);
    expect(gatewayBRequests.some((r) => r.includes('/v1/sessions/sess_shared'))).toBe(false);
    expect(gatewayBRequests.some((r) => r.includes('/v1/runs/stream'))).toBe(false);
    expect(store.sessions[0]?.title).toBe('Gateway B Session');
    expect(store.sessions[0]?.entries).toEqual([]);
  });

  it('aborts reattachActiveSessionRun stream on gateway switch and prevents post-run fetch or queue drain on Gateway B', async () => {
    stubBrowserWindow('http://127.0.0.1:4390');
    const sseReattachA = createControlledSseStream();
    let reattachSignalA: AbortSignal | undefined;
    const gatewayBRequests: string[] = [];

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://gateway-b.example.com')) {
        gatewayBRequests.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/v1/product/bootstrap')) {
          return Promise.resolve(makeRichBootstrapJson('B', [makeSession('sess_shared', 'Gateway B Session')]));
        }
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return Promise.resolve(makeRichBootstrapJson('A', [makeSession('sess_shared', 'Gateway A Session')]));
      }
      if (url.startsWith('https://gateway-a.example.com/v1/runs/active')) {
        return Promise.resolve(Response.json({
          ok: true,
          runs: [{
            runId: 'run_reattach_a',
            sessionId: 'sess_shared',
            startedAt: '2026-12-24T00:00:00Z',
            finished: false,
          }],
        }));
      }
      if (url.startsWith('https://gateway-a.example.com/v1/runs/run_reattach_a/events')) {
        reattachSignalA = init?.signal ?? undefined;
        return Promise.resolve(sseReattachA.response);
      }
      if (url.startsWith('https://gateway-a.example.com/v1/sessions/sess_shared')) {
        return Promise.resolve(Response.json({ session: makeSession('sess_shared', 'Gateway A Session') }));
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    // First select activates session, second select triggers reattachActiveSessionRun
    store.selectSession('sess_shared');
    store = renderStore();
    store.selectSession('sess_shared');
    await vi.waitFor(() => expect(reattachSignalA).toBeDefined());

    sseReattachA.push({ type: 'text_delta', runId: 'run_reattach_a', delta: 'Reattached output from A' });
    await new Promise((r) => setTimeout(r, 15));
    store = renderStore();
    expect(store.streamingRun?.runId).toBe('run_reattach_a');

    store.enqueuePrompt('Queued behind reattach on A', 'sess_shared');
    store = renderStore();
    expect(store.queuedPrompts).toHaveLength(1);

    // Switch to Gateway B while reattach stream is open
    await store.saveGatewayBaseUrl('https://gateway-b.example.com');
    sseReattachA.close();
    await new Promise((r) => setTimeout(r, 20));
    store = renderStore();

    expect(reattachSignalA?.aborted).toBe(true);
    expect(store.streamingRun).toBeNull();
    expect(store.queuedPrompts).toEqual([]);
    expect(gatewayBRequests.some((r) => r.includes('/v1/sessions/sess_shared'))).toBe(false);
    expect(gatewayBRequests.some((r) => r.includes('/v1/runs/stream'))).toBe(false);
  });

  it('leaves checkpoints, memory, skills, models, osmatHome, and compiledPrompt cleanly reset when unreachable Gateway B falls back to browser-local', async () => {
    stubBrowserWindow('http://127.0.0.1:4390');
    let failNextBootstrap = false;

    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return Promise.resolve(makeRichBootstrapJson('A', [makeSession('sess_a', 'Gateway A Session')]));
      }
      if (url.startsWith('https://gateway-a.example.com/v1/prompt/compile')) {
        return Promise.resolve(Response.json({
          ok: true,
          prompt: {
            systemPrompt: 'Gateway A compiled prompt',
            sections: [],
            totalTokensEstimate: 42,
            hash: 'hash-a',
            compiledAt: '2026-12-24T00:00:00Z',
          },
        }));
      }
      if (failNextBootstrap) {
        return Promise.reject(new Error('ECONNREFUSED'));
      }
      return Promise.resolve(Response.json({ ok: false }, { status: 503 }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();
    await store.refreshCompiledPrompt(true);
    store = renderStore();

    // Confirm Gateway A state is populated
    expect(store.connectionMode).toBe('server-hub');
    expect(store.checkpoints).toHaveLength(1);
    expect(store.memory.memoryEntries).toEqual(['Memory A']);
    expect(store.skills).toHaveLength(1);
    expect(store.models.map((m) => m.id)).toEqual(['model-A']);
    expect(store.osmatHome?.rootDir).toBe('/home/A');
    expect(store.compiledPrompt?.systemPrompt).toBe('Gateway A compiled prompt');
    expect(store.serverVersion).toBe('2.10.9-A');
    expect(store.magpieConnected).toBe(true);

    // Force refreshBootstrap to throw and hit the browser-local catch fallback
    failNextBootstrap = true;
    vi.spyOn(apiMod, 'fetchProductBootstrap').mockRejectedValueOnce(new Error('Gateway B unreachable'));

    await store.saveGatewayBaseUrl('https://gateway-unreachable.example.com');
    store = renderStore();

    expect(store.connectionMode).toBe('browser-local');
    expect(store.checkpoints).toEqual([]);
    expect(store.memory.memoryEntries).toEqual([]);
    expect(store.memory.userEntries).toEqual([]);
    expect(store.skills).toEqual([]);
    expect(store.models).toEqual([]);
    expect(store.osmatHome).toBeNull();
    expect(store.compiledPrompt).toBeNull();
    expect(store.serverVersion).toBe('');
    expect(store.magpieConnected).toBe(false);
    expect(store.workspaces).toEqual([]);
    expect(store.selectedWorkspacePath).toBe('');
    expect(store.sessions).toEqual([]);
    expect(store.androidStatus).toBeNull();
  });

  it('fences sendPrompt when gateway switches while createProductSession is in flight', async () => {
    stubBrowserWindow('http://127.0.0.1:4390');
    const deferredCreate = Promise.withResolvers<Response>();
    const gatewayBRequests: string[] = [];

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://gateway-b.example.com')) {
        gatewayBRequests.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/v1/product/bootstrap')) {
          return Promise.resolve(makeRichBootstrapJson('B', [makeSession('sess_b', 'Gateway B Session')]));
        }
        return Promise.resolve(Response.json({ ok: true }));
      }
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return Promise.resolve(makeRichBootstrapJson('A', []));
      }
      if (url.startsWith('https://gateway-a.example.com/v1/sessions') && init?.method === 'POST') {
        return deferredCreate.promise;
      }
      return Promise.resolve(Response.json({ ok: true }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    const sendPromise = store.sendPrompt('Create session on A');
    await store.saveGatewayBaseUrl('https://gateway-b.example.com');

    deferredCreate.resolve(Response.json({ ok: true, session: makeSession('sess_a_new', 'Late A Session') }));
    const sent = await sendPromise;
    store = renderStore();

    expect(sent).toBe(false);
    expect(store.activeSessionId).toBe('');
    expect(store.sessions.map((s) => s.sessionId)).toEqual(['sess_b']);
    expect(gatewayBRequests.some((r) => r.includes('/v1/runs/stream'))).toBe(false);
  });

  it('clears Welcome and per-session staged images and quotes across gateway switch without retaining prior scopes', async () => {
    stubBrowserWindow('http://127.0.0.1:4390');
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://gateway-b.example.com/v1/product/bootstrap')) {
        return Promise.resolve(makeRichBootstrapJson('B', [makeSession('sess_shared', 'Gateway B Session')]));
      }
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return Promise.resolve(makeRichBootstrapJson('A', [makeSession('sess_shared', 'Gateway A Session')]));
      }
      if (url.includes('/v1/sessions/sess_shared')) {
        const label = url.startsWith('https://gateway-b.example.com') ? 'Gateway B Session' : 'Gateway A Session';
        return Promise.resolve(Response.json({ session: makeSession('sess_shared', label) }));
      }
      return Promise.resolve(Response.json({ ok: true, runs: [] }));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    // Stage Welcome-scope image and quote on Gateway A
    store.addImageAttachments([{
      id: 'img_welcome_a',
      name: 'welcome-secret.png',
      mimeType: 'image/png',
      dataBase64: 'AAAA',
      previewUrl: 'data:image/png;base64,AAAA',
      sizeBytes: 4,
    }]);
    store.addQuote('welcome.ts', 'const secretWelcome = true;');
    store = renderStore();
    expect(store.attachedImages.map((img) => img.id)).toEqual(['img_welcome_a']);
    expect(store.quotes.map((q) => q.text)).toEqual(['const secretWelcome = true;']);

    // Stage per-session image and quote on Gateway A under sess_shared
    store.selectSession('sess_shared');
    store = renderStore();
    store.addImageAttachments([{
      id: 'img_session_a',
      name: 'session-secret.png',
      mimeType: 'image/png',
      dataBase64: 'BBBB',
      previewUrl: 'data:image/png;base64,BBBB',
      sizeBytes: 4,
    }]);
    store.addQuote('session.ts', 'const secretSession = true;');
    store = renderStore();
    expect(store.attachedImages.map((img) => img.id)).toEqual(['img_session_a']);
    expect(store.quotes.map((q) => q.text)).toEqual(['const secretSession = true;']);

    // Switch to Gateway B
    await store.saveGatewayBaseUrl('https://gateway-b.example.com');
    store = renderStore();

    // Welcome scope on Gateway B must have zero leaked attachments
    expect(store.activeSessionId).toBe('');
    expect(store.attachedImages).toEqual([]);
    expect(store.quotes).toEqual([]);

    // Selecting sess_shared on Gateway B must also have zero retained Gateway A buffers or quotes
    store.selectSession('sess_shared');
    store = renderStore();
    expect(store.attachedImages).toEqual([]);
    expect(store.quotes).toEqual([]);
  });

  it('resets bootstrappedOnceRef and reconciles all six composer fields to Gateway B defaults before sendPrompt', async () => {
    stubBrowserWindow('http://127.0.0.1:4390');
    const capturedStreamBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return Response.json({
          ok: true,
          version: '2.11.2-A',
          sessions: [],
          models: [{
            id: 'model-A',
            label: 'Model A',
            provider: 'A',
            supportedEfforts: ['low', 'high'],
            modalities: { input: ['text', 'image'], output: ['text'] },
          }],
          settings: {
            defaultModelId: 'model-A',
            defaultHarnessMode: 'auto',
            defaultExecutionPlane: 'cloud-hub',
          },
          workspaces: [{ id: 'ws-A', path: '/repo-A', label: 'A', exists: true }],
          agents: [
            { id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true, description: 'osmat' },
            { id: 'agent-A', label: 'Agent A', kind: 'builtin', available: true, launchable: true, description: 'agent A' },
          ],
        });
      }
      if (url.startsWith('https://gateway-b.example.com/v1/product/bootstrap')) {
        return Response.json({
          ok: true,
          version: '2.11.2-B',
          sessions: [],
          models: [{
            id: 'model-B',
            label: 'Model B',
            provider: 'B',
            supportedEfforts: ['medium'],
            modalities: { input: ['text'], output: ['text'] },
          }],
          settings: {
            defaultModelId: 'model-B',
            defaultHarnessMode: 'omo-guarded',
            defaultExecutionPlane: 'cloud-hub',
          },
          workspaces: [{ id: 'ws-B', path: '/repo-B', label: 'B', exists: true }],
          agents: [
            { id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true, description: 'osmat' },
            { id: 'agent-B', label: 'Agent B', kind: 'builtin', available: true, launchable: true, description: 'agent B' },
          ],
        });
      }
      if (url.startsWith('https://gateway-b.example.com/v1/sessions') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        return Response.json({
          ok: true,
          session: {
            ...makeSession('sess_b_new', 'New B Session'),
            agentId: String(body.agentId ?? 'osmat'),
            modelId: String(body.modelId ?? 'model-B'),
            effort: String(body.effort ?? ''),
            harnessMode: (body.harnessMode as PersistentChatSession['harnessMode']) ?? 'omo-guarded',
            strengthProfile: (body.strengthProfile as PersistentChatSession['strengthProfile']) ?? 'auto',
            executionPlane: (body.executionPlane as PersistentChatSession['executionPlane']) ?? 'cloud-hub',
          },
        });
      }
      if (url.startsWith('https://gateway-b.example.com/v1/runs/stream') && init?.method === 'POST') {
        capturedStreamBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
        const sse = createControlledSseStream();
        sse.push({ type: 'run_done', runId: 'run_b1', turnsExecuted: 1, finalText: 'ok' });
        sse.close();
        return sse.response;
      }
      return Response.json({ ok: true, runs: [] });
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    // Select custom Gateway A agent, model, effort, harness mode, strength profile, and execution plane
    store.setSelectedAgentId('agent-A');
    store = renderStore();
    store.setSelectedModelId('model-A');
    store = renderStore();
    store.setEffortLevel('high');
    store = renderStore();
    store.setStrengthProfile('strong-pi');
    store = renderStore();
    store.setExecutionPlane('android-edge');
    store = renderStore();

    expect(store.selectedAgentId).toBe('agent-A');
    expect(store.selectedModelId).toBe('model-A');
    expect(store.effortLevel).toBe('high');
    expect(store.harnessMode).toBe('pi-sovereign');
    expect(store.strengthProfile).toBe('strong-pi');
    expect(store.executionPlane).toBe('android-edge');

    // Switch to Gateway B; firstBootstrap must run and reconcile all six fields to Gateway B defaults
    await store.saveGatewayBaseUrl('https://gateway-b.example.com');
    store = renderStore();

    expect(store.selectedAgentId).toBe('osmat');
    expect(store.selectedModelId).toBe('model-B');
    expect(store.effortLevel).toBe('');
    expect(store.harnessMode).toBe('omo-guarded');
    expect(store.strengthProfile).toBe('auto');
    expect(store.executionPlane).toBe('cloud-hub');

    // Dispatching a prompt on Gateway B must use Gateway B reconciled defaults, never Gateway A values
    await store.sendPrompt('Hello Gateway B');
    expect(capturedStreamBodies).toHaveLength(1);
    expect(capturedStreamBodies[0]?.agentId).toBe('osmat');
    expect(capturedStreamBodies[0]?.modelId).toBe('model-B');
    expect(capturedStreamBodies[0]?.effort).toBe('');
    expect(capturedStreamBodies[0]?.harnessMode).toBe('omo-guarded');
    expect(capturedStreamBodies[0]?.strengthProfile).toBe('auto');
    expect(capturedStreamBodies[0]?.executionPlane).toBe('cloud-hub');
    expect(capturedStreamBodies[0]?.images).toBeUndefined();
  });

  it('clears attachments and resets composer selections to DEFAULT_PRODUCT_SETTINGS when switching to an unreachable gateway', async () => {
    stubBrowserWindow('http://127.0.0.1:4390');
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://gateway-a.example.com/v1/product/bootstrap')) {
        return Promise.resolve(Response.json({
          ok: true,
          version: '2.11.2-A',
          sessions: [],
          models: [{
            id: 'model-A',
            label: 'Model A',
            provider: 'A',
            supportedEfforts: ['high'],
            modalities: { input: ['text', 'image'], output: ['text'] },
          }],
          settings: { defaultModelId: 'model-A', defaultHarnessMode: 'auto', defaultExecutionPlane: 'cloud-hub' },
          workspaces: [{ id: 'ws-A', path: '/repo-A', label: 'A', exists: true }],
          agents: [
            { id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true, description: 'osmat' },
            { id: 'agent-A', label: 'Agent A', kind: 'builtin', available: true, launchable: true, description: 'agent A' },
          ],
        }));
      }
      return Promise.reject(new Error('ECONNREFUSED'));
    });

    const { renderStore, apiMod } = await mountTestStore();
    apiMod.setStoredGatewayBaseUrl('https://gateway-a.example.com');

    let store = renderStore();
    await store.refreshBootstrap();
    store = renderStore();

    store.addImageAttachments([{
      id: 'img_offline_a',
      name: 'offline-leak.png',
      mimeType: 'image/png',
      dataBase64: 'CCCC',
      previewUrl: 'data:image/png;base64,CCCC',
      sizeBytes: 4,
    }]);
    store.addQuote('secret.ts', 'gateway A quote');
    store.setSelectedAgentId('agent-A');
    store = renderStore();
    store.setSelectedModelId('model-A');
    store = renderStore();
    store.setEffortLevel('high');
    store = renderStore();
    store.setStrengthProfile('strong-pi');
    store = renderStore();
    store.setExecutionPlane('android-edge');
    store = renderStore();

    vi.spyOn(apiMod, 'fetchProductBootstrap').mockRejectedValueOnce(new Error('Gateway B unreachable'));
    await store.saveGatewayBaseUrl('https://gateway-unreachable.example.com');
    store = renderStore();

    expect(store.connectionMode).toBe('browser-local');
    expect(store.attachedImages).toEqual([]);
    expect(store.quotes).toEqual([]);
    expect(store.selectedAgentId).toBe('osmat');
    expect(store.selectedModelId).toBe(apiMod.DEFAULT_PRODUCT_SETTINGS.defaultModelId);
    expect(store.effortLevel).toBe('');
    expect(store.harnessMode).toBe(apiMod.DEFAULT_PRODUCT_SETTINGS.defaultHarnessMode);
    expect(store.strengthProfile).toBe('auto');
    expect(store.executionPlane).toBe(apiMod.DEFAULT_PRODUCT_SETTINGS.defaultExecutionPlane);
  });
});
