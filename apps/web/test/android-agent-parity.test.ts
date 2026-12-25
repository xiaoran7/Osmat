import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listNativeApprovals, type NativeApprovalMap } from '../src/state/nativeApprovalStore';
import type { PersistentChatSession } from '@osmat/protocol';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';
import { PromptSkillsMemoryPage } from '../src/components/PromptSkillsMemoryPage';
import { I18nProvider } from '../src/i18n/messages';
import {
  LS_PRODUCT_KEYS,
  getAndroidLoopbackToken,
  isAndroidLoopbackRequestUrl,
  mapAndroidRecordToSession,
  readLocalJson,
  resetAndroidLoopbackTokenCacheForTest,
  syncAndroidSessionOverlay,
  withAndroidLoopbackAuth,
} from '../src/state/productAndroidBridge';
import {
  DEFAULT_PRODUCT_SETTINGS,
  branchProductSession,
  createProductSession,
  deleteProductSession,
  fetchProductBootstrap,
  readCachedProductBootstrap,
  resolveProductApproval,
  updateProductSession,
} from '../src/state/productApiClient';
import { useProductRunActions, type ProductRunActionsDeps } from '../src/state/productRunActions';
import { getSessionActiveBranchEntries } from '../src/state/productSessionTree';
import {
  abortActiveProductRun,
  normalizeIncomingFrame,
  steerActiveProductRun,
  truncateProductSessionEntries,
  type NormalizedRunStreamEvent,
} from '../src/state/productSseClient';
import type { OsmatProductStore } from '../src/types/product';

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

function makeSseResponse(chunks: string[], headers: Record<string, string> = {}): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(enc.encode(c));
      ctrl.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

afterEach(() => {
  resetAndroidLoopbackTokenCacheForTest();
  (globalThis as { window?: unknown }).window = origWindow;
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe('@osmat/web android-standalone Agent v2.6.5 parity', () => {
  it('keeps the last successful list after an Android read failure, but accepts an empty response', async () => {
    (globalThis as { window?: unknown }).window = {
      location: new URL('http://127.0.0.1:4391/'),
      localStorage: createMockStorage(),
    };
    const session = { id: 'existing', title: 'Existing' };
    let list = makeJsonResponse({ ok: true, sessions: [session] });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/android/status')) return makeJsonResponse({ ok: true, config: {} });
      if (url.endsWith('/v1/sessions') || url.endsWith('/v1/sessions?includeArchived=1&summary=1')) {
        if (init?.method === 'POST') return makeJsonResponse({ ok: true, session });
        return list;
      }
      return makeJsonResponse({ ok: true });
    });

    expect((await fetchProductBootstrap()).sessions[0]?.sessionId).toBe(session.id);
    const created = await createProductSession({ sessionId: session.id, workspacePath: '/project' });
    expect(created.workspacePath).toBe('/project');
    list = makeJsonResponse({ ok: false }, 503);
    expect((await fetchProductBootstrap()).sessionsUnavailable).toBe(true);
    expect(readCachedProductBootstrap()?.sessions[0]?.sessionId).toBe(session.id);
    list = makeJsonResponse({ ok: true, sessions: [] });
    expect(await fetchProductBootstrap()).toMatchObject({ sessionsUnavailable: false, sessions: [] });
    expect(readCachedProductBootstrap()?.sessions).toEqual([]);
  });

  it('keeps the Android view selection only after a successful linear-session PATCH', async () => {
    (globalThis as { window?: unknown }).window = { location: new URL('http://127.0.0.1:4391/'), localStorage: createMockStorage() };
    globalThis.fetch = async () => makeJsonResponse({ ok: true, sessions: [], skills: [], config: {} });
    expect((await fetchProductBootstrap()).connectionMode).toBe('android-standalone');
    globalThis.fetch = async () => makeJsonResponse({ ok: true, session: { id: 's' } });
    expect(await updateProductSession('s', { activeLeafId: 'a' })).toMatchObject({ sessionId: 's', activeLeafId: 'a' });
    globalThis.fetch = async () => makeJsonResponse({ ok: false }, 503);
    expect(await updateProductSession('s', { activeLeafId: 'b' })).toBeNull();
  });

  it('caches OsmatAndroidBridge & URL token, scrubs ?osmat_token= preserving other query/hash, and scopes header injection', () => {
    const replaceState = vi.fn();
    const getToken = vi.fn(() => 'tok_android_bridge_64hex');
    const storage = createMockStorage();

    // 1. URL query token scrubbed while keeping other params & hash, and remembered for ephemeral loopback port
    (globalThis as { window?: unknown }).window = {
      location: {
        hostname: '127.0.0.1',
        protocol: 'http:',
        port: '45123',
        pathname: '/index.html',
        search: '?view=chat&osmat_token=tok_ephemeral_123&lang=zh',
        hash: '#bottom',
      },
      history: { state: { a: 1 }, replaceState },
      localStorage: storage,
    };
    expect(getAndroidLoopbackToken()).toBe('tok_ephemeral_123');
    expect(replaceState).toHaveBeenCalledWith({ a: 1 }, '', '/index.html?view=chat&lang=zh#bottom');
    // Simulate browser updated search after replaceState: cached token still authenticates ephemeral loopback port
    ((globalThis as { window: { location: { search: string } } }).window).location.search = '?view=chat&lang=zh';
    expect(getAndroidLoopbackToken()).toBe('tok_ephemeral_123');
    expect(isAndroidLoopbackRequestUrl('http://127.0.0.1:45123/v1/sessions')).toBe(true);
    expect(isAndroidLoopbackRequestUrl('https://evil.example/v1/sessions')).toBe(false);

    // 2. OsmatAndroidBridge reference-level caching (only calls JNI getter once per bridge instance)
    resetAndroidLoopbackTokenCacheForTest();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4391', pathname: '/', search: '?osmat_token=tok_old', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
      OsmatAndroidBridge: { getLoopbackToken: getToken },
    };
    expect(getAndroidLoopbackToken()).toBe('tok_android_bridge_64hex');
    expect(getAndroidLoopbackToken()).toBe('tok_android_bridge_64hex');
    expect(getToken).toHaveBeenCalledTimes(1);

    const authed = withAndroidLoopbackAuth('http://127.0.0.1:4391/v1/runs/active');
    expect(new Headers(authed.headers).get('X-Osmat-Token')).toBe('tok_android_bridge_64hex');
    const external = withAndroidLoopbackAuth('https://api.example.com/v1/models');
    expect(new Headers(external.headers).get('X-Osmat-Token')).toBeNull();
  });

  it('links older Android messages to their actual parent IDs and skips malformed rows', () => {
    const mapped = mapAndroidRecordToSession({ id: 'history', messages: [
      { entryId: 'first', role: 'user', content: 'Hello' }, null, { role: 'assistant', content: 'Hi' },
      { entryId: 'third', role: 'user', content: 'Next' },
    ] }, {});
    expect(mapped.entries.map(entry => entry.parentId)).toEqual([null, 'first', mapped.entries[1]!.id]);
  });

  it('preserves structured entries, todos, pinned/archived & modelId in mapAndroidRecordToSession and never fabricates approval on CashierHardFence', () => {
    const mapped = mapAndroidRecordToSession(
      {
        id: 'sess_struct_1',
        title: 'Android Check',
        modelId: 'cloud/group/codex-business-fast',
        pinned: true,
        archived: false,
        harnessMode: 'omo-guarded',
        todos: [{ id: 't1', title: 'Probe kernel', status: 'completed' }],
        entries: [
          { id: 'e1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'omo-guarded', content: 'Check kernel' },
          { id: 'e2', parentId: 'e1', timestamp: '2026-12-10T00:00:01Z', kind: 'tool_call', harnessMode: 'omo-guarded', toolName: 'exec_shell', toolCallId: 'tc1', toolStatus: 'completed' },
          { id: 'e3', parentId: 'e2', timestamp: '2026-12-10T00:00:02Z', kind: 'tool_result', harnessMode: 'omo-guarded', toolName: 'exec_shell', toolCallId: 'tc1', toolStatus: 'completed', content: 'Linux 6.6' },
          { id: 'e4', parentId: 'e3', timestamp: '2026-12-10T00:00:03Z', kind: 'assistant', harnessMode: 'omo-guarded', content: 'Android 16 x86_64' },
        ],
      },
      { sess_struct_1: { modelId: 'override/model-v2' } },
    );

    expect(mapped.sessionId).toBe('sess_struct_1');
    expect(mapped.pinned).toBe(true);
    expect(mapped.modelId).toBe('cloud/group/codex-business-fast');
    expect(mapped.entries.map((e) => e.kind)).toEqual(['user', 'tool_call', 'tool_result', 'assistant']);
    expect(mapped.todos).toEqual([{ id: 't1', title: 'Probe kernel', status: 'completed' }]);

    // Overlay modelId fallback applies only when server raw.modelId is empty
    const mappedFallback = mapAndroidRecordToSession(
      { id: 'sess_struct_fallback', title: '新建对话', modelId: '', entries: [] },
      { sess_struct_fallback: { title: 'Overlay Title', modelId: 'override/model-v2', agentId: 'codex' } },
    );
    expect(mappedFallback.title).toBe('Overlay Title');
    expect(mappedFallback.modelId).toBe('override/model-v2');
    expect(mappedFallback.agentId).toBe('codex');

    // Server title, modelId, activeLeafId (string & explicit null), and agentId take precedence over stale overlay
    const mappedServerWins = mapAndroidRecordToSession(
      {
        id: 'sess_struct_2',
        title: 'Fresh Server Title',
        modelId: 'google/gemini-2.5-pro',
        activeLeafId: 'leaf_9',
        agentId: 'claude',
        entries: [],
      },
      { sess_struct_2: { title: 'Stale Overlay Title', modelId: 'stale/model', agentId: 'osmat' } },
    );
    expect(mappedServerWins.title).toBe('Fresh Server Title');
    expect(mappedServerWins.modelId).toBe('google/gemini-2.5-pro');
    expect(mappedServerWins.activeLeafId).toBe('leaf_9');
    expect(mappedServerWins.agentId).toBe('claude');

    const mappedNullLeaf = mapAndroidRecordToSession(
      { id: 'sess_null_leaf', title: 'Null Leaf', modelId: 'm1', activeLeafId: null, entries: [] },
      {},
    );
    expect(mappedNullLeaf.activeLeafId).toBeNull();
    expect('activeLeafId' in mappedNullLeaf).toBe(true);

    const mappedUndefinedLeaf = mapAndroidRecordToSession(
      { id: 'sess_no_leaf', title: 'No Leaf', modelId: 'm1', entries: [] },
      {},
    );
    expect(mappedUndefinedLeaf.activeLeafId).toBeUndefined();

    // Summary payload forwards entryCount, lastPreview, and summaryOnly while keeping entries empty
    const mappedSummary = mapAndroidRecordToSession(
      {
        id: 'sess_sum_1',
        title: 'Summary Check',
        summary: true,
        summaryOnly: true,
        entryCount: 7,
        lastPreview: 'Latest assistant reply',
        entries: [{ id: 'e_ignored', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'x' }],
      },
      { sess_sum_1: { entries: [{ id: 'e_overlay', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'y' }] } },
    );
    expect(mappedSummary.entries).toEqual([]);
    expect(mappedSummary.entryCount).toBe(7);
    expect(mappedSummary.lastPreview).toBe('Latest assistant reply');
    expect(mappedSummary.summaryOnly).toBe(true);

    // CASHIER_HARD_FENCE_BLOCKED must stay a blocked tool_end and NOT emit a synthetic approval_needed
    const events: NormalizedRunStreamEvent[] = [];
    normalizeIncomingFrame(
      'tool_end',
      {
        runId: 'r1', sessionId: 's1', turn: 1, toolCallId: 'tc_pay', name: 'phone_screen_act', ok: false, status: 'blocked',
        output: '{"ok":false,"code":"CASHIER_HARD_FENCE_BLOCKED","detail":"Payment screen blocked"}',
      },
      's1', 'm1', (ev) => events.push(ev),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('tool_end');
    expect(events.some((e) => e.type === 'approval_needed')).toBe(false);
  });

  it('routes truncate, steer, abort, PATCH session, and resolveProductApproval to Android :4391 with overlay sync', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4391', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
      OsmatAndroidBridge: { getLoopbackToken: () => 'tok_live_4391' },
    };

    const calls: Array<{ url: string; method: string; body?: string; token: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const token = new Headers(init?.headers).get('X-Osmat-Token');
      calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined, token });

      if (url.endsWith('/v1/android/status')) {
        return makeJsonResponse({
          ok: true, version: '2.6.5',
          terminal: { ready: true, engine: 'posix', workspaceRoot: '/data/user/0/dev.tanner.osmat/files/workspace' },
          config: { apiBaseUrl: 'http://127.0.0.1:3425', defaultModel: 'cloud/group/codex-business-fast' },
        });
      }
      if (url.endsWith('/v1/sessions') || url.endsWith('/v1/sessions?includeArchived=1&summary=1')) return makeJsonResponse({ ok: true, sessions: [] });
      if (url.endsWith('/v1/memory')) return makeJsonResponse({ ok: true, memoryMd: '', userMd: '' });
      if (url.endsWith('/v1/models/probe')) return makeJsonResponse({ ok: true, models: [{ id: 'cloud/group/codex-business-fast' }] });
      if (url.endsWith('/v1/sessions/s1/truncate')) {
        return makeJsonResponse({
          ok: true,
          session: {
            id: 's1', title: 'S1', modelId: 'cloud/group/codex-business-fast',
            entries: [{ id: 'e1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'keep' }],
          },
        });
      }
      if (url.endsWith('/v1/sessions/s1') && method === 'PATCH') {
        return makeJsonResponse({ ok: true, session: { id: 's1', title: 'Updated', pinned: true, modelId: 'm_new', entries: [] } });
      }
      if (url.includes('/v1/runs/run-9/steer')) return makeJsonResponse({ ok: true, queuedCount: 1 });
      if (url.includes('/v1/runs/run-9/abort')) return makeJsonResponse({ ok: true, aborted: true });
      if (url.includes('/v1/approvals/appr_42')) return makeJsonResponse({ ok: true, resumed: true });
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('android-standalone');

    // Seed overlay with 2 entries, then truncate before e2
    const seedSession: PersistentChatSession = {
      sessionId: 's1', title: 'S1', agentId: 'osmat', modelId: 'cloud/group/codex-business-fast',
      harnessMode: 'auto', executionPlane: 'phone-direct-api', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z',
      pinned: false, archived: false, workspaceLabel: '', todos: [],
      entries: [
        { id: 'e1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'keep' },
        { id: 'e2', parentId: 'e1', timestamp: '2026-12-10T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'drop' },
      ],
    };
    syncAndroidSessionOverlay(seedSession);

    const truncated = await truncateProductSessionEntries('http://127.0.0.1:4391', 'android-standalone', 's1', { beforeEntryId: 'e2' });
    expect(truncated?.entries.map((e) => e.id)).toEqual(['e1']);
    const overlayAfter = readLocalJson<Record<string, { title?: string; entries?: Array<{ id: string }> }>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(overlayAfter.s1?.title).toBe('S1');
    expect(overlayAfter.s1?.entries).toBeUndefined();

    const images = [{ mediaType: 'image/png' as const, dataBase64: 'aW1n' }];
    expect(await steerActiveProductRun('http://127.0.0.1:4391', 'android-standalone', 'run-9', 'pivot now', images)).toBe(true);
    expect(calls.find(call => call.url.endsWith('/steer'))?.body).toBe(JSON.stringify({ message: 'pivot now', images }));
    expect(await steerActiveProductRun('', 'browser-local', 'run-9', 'offline')).toBe(false);
    expect(await abortActiveProductRun('http://127.0.0.1:4391', 'android-standalone', 'run-9')).toBe(true);
    expect(await resolveProductApproval('appr_42', true, true)).toBe(true);
    expect(await resolveProductApproval('', true, false)).toBe(false);

    const patched = await updateProductSession('s1', { title: 'Updated', pinned: true, modelId: 'm_new' });
    expect(patched?.title).toBe('Updated');
    expect(patched?.pinned).toBe(true);

    const apprCall = calls.find((c) => c.url.includes('/v1/approvals/appr_42'));
    expect(apprCall?.method).toBe('POST');
    expect(apprCall?.token).toBe('tok_live_4391');
    expect(apprCall?.body).toContain('"allowInSession":true');
  });

  it('reattaches active detached run in android-standalone via /v1/runs/active + /events?after=0 and refreshes bootstrap on memory mutation', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4391', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
      OsmatAndroidBridge: { getLoopbackToken: () => 'tok_reattach' },
    };

    const canonicalSession = {
      id: 'sess_re_1', title: 'Reattached', modelId: 'cloud/group/codex-business-fast',
      entries: [
        { id: 'u1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Save memory' },
        { id: 'a1', parentId: 'u1', timestamp: '2026-12-10T00:00:03Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Saved!' },
      ],
    };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/v1/android/status')) return makeJsonResponse({ ok: true, version: '2.6.5', terminal: { ready: true, engine: 'posix', workspaceRoot: '/ws' }, config: {} });
      if (url.endsWith('/v1/sessions')) return makeJsonResponse({ ok: true, sessions: [canonicalSession] });
      if (url.endsWith('/v1/memory')) return makeJsonResponse({ ok: true, memoryMd: '', userMd: '' });
      if (url.endsWith('/v1/models/probe')) return makeJsonResponse({ ok: true, models: [] });
      if (url.includes('/v1/runs/active')) {
        return makeJsonResponse({
          ok: true,
          runs: [{
            runId: 'run-live-7', sessionId: 'sess_re_1', startedAt: '2026-12-10T00:00:00Z', finished: false, lastSeq: 2,
            pendingApproval: { approvalId: 'appr_live_1', toolCallId: 'tc_1', toolName: 'exec_shell', code: 'HIGH_RISK', reason: 'Confirm cmd', risk: 'high' },
          }],
        });
      }
      if (url.includes('/v1/runs/run-live-7/events')) {
        return makeSseResponse([
          'id: 1\nevent: tool_start\ndata: {"runId":"run-live-7","sessionId":"sess_re_1","turn":1,"toolCallId":"tc_m","name":"memory_manage","input":{"target":"memory","operation":"append"}}\n\n',
          'id: 2\nevent: tool_end\ndata: {"runId":"run-live-7","sessionId":"sess_re_1","turn":1,"toolCallId":"tc_m","name":"memory_manage","ok":true,"status":"completed","output":"{\\"ok\\":true}"}\n\n',
          'id: 3\nevent: text_delta\ndata: {"runId":"run-live-7","sessionId":"sess_re_1","turn":2,"delta":"Saved!"}\n\n',
          'id: 4\nevent: run_done\ndata: {"ok":true,"runId":"run-live-7","sessionId":"sess_re_1","modelId":"cloud/group/codex-business-fast","turns":2,"text":"Saved!","todos":[]}\n\n',
        ]);
      }
      if (url.endsWith('/v1/sessions/sess_re_1')) return makeJsonResponse({ ok: true, session: canonicalSession });
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    await fetchProductBootstrap();

    const refreshBootstrap = vi.fn(async () => {});
    let approvalMap: NativeApprovalMap = {};
    const seenApprovals: unknown[] = [];
    let toolParent: string | null | undefined;
    let sessionsState: PersistentChatSession[] = [{
      sessionId: 'sess_re_1', title: 'Old', agentId: 'osmat', modelId: 'cloud/group/codex-business-fast',
      harnessMode: 'auto', executionPlane: 'phone-direct-api', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z',
      pinned: false, archived: false, workspaceLabel: '', todos: [], activeLeafId: 'u1',
      entries: [{ id: 'u1', parentId: null, kind: 'user', timestamp: '2026-12-10T00:00:00Z', harnessMode: 'pi-sovereign' }],
    }];
    const deps: ProductRunActionsDeps = {
      connectionMode: 'android-standalone',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'android', workspaceRoot: '/ws' },
      models: [], selectedWorkspacePath: '/ws', selectedAgentId: 'osmat', strengthProfile: 'strong-pi',
      selectedModelId: 'cloud/group/codex-business-fast', harnessMode: 'auto', executionPlane: 'phone-direct-api', effortLevel: 'medium',
      quotesByScopeRef: { current: {} }, imagesByScopeRef: { current: {} }, clearQuotes: vi.fn(), clearImageAttachments: vi.fn(),
      pendingApproval: null, pendingApprovals: [],
      setPendingApprovals: (updater) => {
        approvalMap = typeof updater === 'function' ? updater(approvalMap) : updater;
        seenApprovals.push(...listNativeApprovals(approvalMap));
      },
      setActivePageState: vi.fn(),
      setSessions: (updater) => {
        sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
        toolParent ??= sessionsState[0]?.entries.find(e => e.id === 'tc_m')?.parentId;
      },
      setStreamingRun: vi.fn(), setLastRunAborted: vi.fn(), setQueuedBySession: vi.fn(),
      setCheckpoints: vi.fn(), setCompiledPrompt: vi.fn(), setActiveSessionId: vi.fn(),
      enqueuePrompt: vi.fn(), removeQueuedPrompt: vi.fn(), pushToast: vi.fn(), refreshAgentHub: vi.fn(async () => {}), refreshBootstrap,
      activeSessionIdRef: { current: 'sess_re_1' }, sessionsRef: { current: sessionsState },
      streamingRunRef: { current: null }, queuedBySessionRef: { current: {} }, runAbortRef: { current: null },
      manualAbortedRef: { current: false }, startingRunRef: { current: false }, runEpochRef: { current: 0 },
      activeRunSettledRef: { current: null }, deletedSessionIdsRef: { current: new Set() },
      sendPromptRef: { current: async () => false },
    };

    let capturedReattach: ((sid: string) => Promise<void>) | null = null;
    function Harness() {
      const actions = useProductRunActions(deps);
      capturedReattach = actions.reattachActiveSessionRun;
      return null;
    }
    renderToStaticMarkup(createElement(Harness));
    expect(capturedReattach).toBeTypeOf('function');

    await capturedReattach!('sess_re_1');
    expect(toolParent).toBe('u1');
    expect(seenApprovals).toContainEqual(expect.objectContaining({ approvalId: 'appr_live_1', toolName: 'exec_shell' }));
    expect(refreshBootstrap).toHaveBeenCalledTimes(1);
    expect(sessionsState[0]?.entries.some((e) => e.content === 'Saved!')).toBe(true);
  });

  it('renders Android sandbox status in ComposerWorkspaceMenu and authentic 26 Android native tools in PromptSkillsMemoryPage', () => {
    const mockStore = {
      connectionMode: 'android-standalone',
      hostCapabilities: { platform: 'android', workspaceRoot: '/data/user/0/dev.tanner.osmat/files/workspace' },
      workspaces: [],
      selectedWorkspacePath: '/data/user/0/dev.tanner.osmat/files/workspace',
      selectedModelId: 'cloud/group/codex-business-fast',
      models: [],
      skills: [],
      compiledPrompt: null,
      refreshCompiledPrompt: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      selectWorkspacePath: vi.fn(async () => {}),
      browseWorkspaceDir: vi.fn(async () => ({ ok: false, currentPath: '', parentPath: null, entries: [] })),
      addWorkspacePath: vi.fn(async () => null),
      openContextSidebar: vi.fn(),
      setSettingsOpen: vi.fn(),
      toggleSkill: vi.fn(async () => {}),
      createSkill: vi.fn(async () => ({ ok: true })),
      patchSkill: vi.fn(async () => ({ ok: true })),
      deleteSkill: vi.fn(async () => ({ ok: true })),
    } as unknown as OsmatProductStore;

    const wsHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'zh',
        setLocale: () => {},
        children: createElement(ComposerWorkspaceMenu, {
          store: mockStore,
          isMobile: true,
          currentWsPath: '/data/user/0/dev.tanner.osmat/files/workspace',
          currentWsLabel: 'workspace',
          initialMode: 'workspaces',
          onClose: () => {},
        }),
      }),
    );
    expect(wsHtml).toContain('本机 Osmat');
    expect(wsHtml).toContain('手机端内置沙箱工作区');
    expect(wsHtml).not.toContain('搜索工作区');
    expect(wsHtml).not.toContain('添加项目目录');
    expect(wsHtml).not.toContain('不使用工作区');
    expect(wsHtml).not.toContain('本机控制面暂未连接');

    const toolsHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'zh',
        setLocale: () => {},
        children: createElement(PromptSkillsMemoryPage, { store: mockStore, isMobile: true, initialTab: 'tools' }),
      }),
    );
    expect(toolsHtml).toContain('已注册工具集（共 26 项）');
    expect(toolsHtml).toContain('当前分层已启用 26 项');
    expect(toolsHtml).toContain('read_file');
    expect(toolsHtml).toContain('grep_search');
    expect(toolsHtml).toContain('web_fetch');
    expect(toolsHtml).toContain('抓取公开网页正文');
    expect(toolsHtml).toContain('skill_view');
    expect(toolsHtml).toContain('按需读取已启用技能');
    expect(toolsHtml).toContain('web_search');
    expect(toolsHtml).not.toContain('>undefined<');
    expect(toolsHtml).toContain('phone_assist_read');
    expect(toolsHtml).toContain('android_notifications_read');
    expect(toolsHtml).toContain('phone_screen_observe');
    expect(toolsHtml).toContain('termux_exec');
    expect(toolsHtml).toContain('dovet_deliver');
    expect(toolsHtml).not.toContain('codemode');
    expect(toolsHtml).not.toContain('glob_files');
  });

  it('preserves pre-truncation history and parallel tool_result lineage during android-standalone truncate-and-rerun streaming', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4391', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
      requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 1; },
      cancelAnimationFrame: () => {},
      OsmatAndroidBridge: { getLoopbackToken: () => 'tok_trunc_live' },
    };

    const truncatedServerRec = {
      id: 'sess_tr_1', title: 'TruncTest', modelId: 'cloud/group/codex-business-fast',
      entries: [
        { id: 'u1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 1' },
        { id: 'a1', parentId: 'u1', timestamp: '2026-12-10T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 1' },
      ],
    };
    let liveBranchDuringStream: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/v1/android/status')) return makeJsonResponse({ ok: true, version: '2.6.5', terminal: { ready: true, engine: 'posix', workspaceRoot: '/ws' }, config: {} });
      if (url.endsWith('/v1/sessions')) return makeJsonResponse({ ok: true, sessions: [truncatedServerRec] });
      if (url.endsWith('/v1/memory')) return makeJsonResponse({ ok: true, memoryMd: '', userMd: '' });
      if (url.endsWith('/v1/models/probe')) return makeJsonResponse({ ok: true, models: [] });
      if (url.endsWith('/v1/sessions/sess_tr_1/truncate')) return makeJsonResponse({ ok: true, session: truncatedServerRec });
      if (url.endsWith('/v1/runs/stream')) {
        return makeSseResponse([
          'event: tool_start\ndata: {"runId":"r_tr","sessionId":"sess_tr_1","turn":1,"toolCallId":"tc_1","name":"exec_shell","input":{"command":"echo 1"}}\n\n',
          'event: tool_start\ndata: {"runId":"r_tr","sessionId":"sess_tr_1","turn":1,"toolCallId":"tc_2","name":"exec_shell","input":{"command":"echo 2"}}\n\n',
          'event: tool_end\ndata: {"runId":"r_tr","sessionId":"sess_tr_1","turn":1,"toolCallId":"tc_1","name":"exec_shell","ok":true,"status":"completed","output":"1"}\n\n',
          'event: tool_end\ndata: {"runId":"r_tr","sessionId":"sess_tr_1","turn":1,"toolCallId":"tc_2","name":"exec_shell","ok":true,"status":"completed","output":"2"}\n\n',
          'event: text_delta\ndata: {"runId":"r_tr","sessionId":"sess_tr_1","turn":2,"delta":"Edited reply"}\n\n',
          'event: run_done\ndata: {"ok":true,"runId":"r_tr","sessionId":"sess_tr_1","modelId":"cloud/group/codex-business-fast","turns":2,"text":"Edited reply","todos":[]}\n\n',
        ]);
      }
      if (url.endsWith('/v1/sessions/sess_tr_1')) return makeJsonResponse({ ok: false }, 404);
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    await fetchProductBootstrap();

    let sessionsState: PersistentChatSession[] = [{
      sessionId: 'sess_tr_1', title: 'TruncTest', agentId: 'osmat', modelId: 'cloud/group/codex-business-fast',
      harnessMode: 'auto', executionPlane: 'phone-direct-api', createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:00:03Z',
      pinned: false, archived: false, workspaceLabel: '', todos: [], activeLeafId: 'a2',
      entries: [
        { id: 'u1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Turn 1' },
        { id: 'a1', parentId: 'u1', timestamp: '2026-12-10T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Reply 1' },
        { id: 'u2', parentId: 'a1', timestamp: '2026-12-10T00:00:02Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Old Turn 2' },
        { id: 'a2', parentId: 'u2', timestamp: '2026-12-10T00:00:03Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Old Reply 2' },
      ],
    }];
    const deps: ProductRunActionsDeps = {
      connectionMode: 'android-standalone',
      settings: DEFAULT_PRODUCT_SETTINGS,
      hostCapabilities: { platform: 'android', workspaceRoot: '/ws' },
      models: [], selectedWorkspacePath: '/ws', selectedAgentId: 'osmat', strengthProfile: 'strong-pi',
      selectedModelId: 'cloud/group/codex-business-fast', harnessMode: 'auto', executionPlane: 'phone-direct-api', effortLevel: 'medium',
      quotesByScopeRef: { current: {} }, imagesByScopeRef: { current: {} }, clearQuotes: vi.fn(), clearImageAttachments: vi.fn(),
      pendingApproval: null, pendingApprovals: [], setPendingApprovals: vi.fn(), setActivePageState: vi.fn(),
      setSessions: (updater) => {
        sessionsState = typeof updater === 'function' ? updater(sessionsState) : updater;
        const cur = sessionsState[0];
        if (cur) liveBranchDuringStream = getSessionActiveBranchEntries(cur.entries, cur.activeLeafId).map((e) => e.id);
      },
      setStreamingRun: vi.fn(), setLastRunAborted: vi.fn(), setQueuedBySession: vi.fn(),
      setCheckpoints: vi.fn(), setCompiledPrompt: vi.fn(), setActiveSessionId: vi.fn(),
      enqueuePrompt: vi.fn(), removeQueuedPrompt: vi.fn(), pushToast: vi.fn(), refreshAgentHub: vi.fn(async () => {}), refreshBootstrap: vi.fn(async () => {}),
      activeSessionIdRef: { current: 'sess_tr_1' }, sessionsRef: { current: sessionsState },
      streamingRunRef: { current: null }, queuedBySessionRef: { current: {} }, runAbortRef: { current: null },
      manualAbortedRef: { current: false }, startingRunRef: { current: false }, runEpochRef: { current: 0 },
      activeRunSettledRef: { current: null }, deletedSessionIdsRef: { current: new Set() },
      sendPromptRef: { current: async () => false },
    };

    let capturedSend: ProductRunActionsDeps['sendPromptRef']['current'] | null = null;
    function Harness() {
      const actions = useProductRunActions(deps);
      capturedSend = actions.sendPrompt;
      return null;
    }
    renderToStaticMarkup(createElement(Harness));
    await capturedSend!('Edited Turn 2', 'sess_tr_1', { truncateBeforeEntryId: 'u2' });

    expect(liveBranchDuringStream).toContain('u1');
    expect(liveBranchDuringStream).toContain('a1');
    expect(liveBranchDuringStream).not.toContain('u2');
    expect(liveBranchDuringStream).not.toContain('a2');
    expect(liveBranchDuringStream).toContain('tc_1_res');
    expect(liveBranchDuringStream).toContain('tc_2_res');
    const finalBranch = getSessionActiveBranchEntries(sessionsState[0]!.entries, sessionsState[0]!.activeLeafId);
    expect(finalBranch.some((e) => e.kind === 'assistant' && e.content === 'Edited reply')).toBe(true);
  });

  it('preserves allowedTools & activeLeafId on browser-local branch, keeps sibling branches on tree truncation, and renders server-hub Active/Deferred tool badges', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: 'localhost', protocol: 'http:', port: '5173', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
    };
    globalThis.fetch = vi.fn(async () => makeJsonResponse({ ok: false }, 503)) as unknown as typeof fetch;

    await fetchProductBootstrap();

    const now = '2026-12-22T00:00:00Z';
    const treeSession: PersistentChatSession = {
      sessionId: 'sess_local_tree', title: 'Local Tree', agentId: 'osmat', modelId: 'm1',
      harnessMode: 'pi-sovereign', executionPlane: 'phone-direct-api',
      createdAt: now, updatedAt: now, pinned: false, archived: false, workspaceLabel: '', todos: [],
      allowedTools: ['read_file', 'grep_search'], activeLeafId: 'e5',
      entries: [
        { id: 'e1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'root' },
        { id: 'e2', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'A1' },
        { id: 'e3', parentId: 'e2', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'A2' },
        { id: 'e4', parentId: 'e1', timestamp: now, kind: 'assistant', harnessMode: 'pi-sovereign', content: 'B1' },
        { id: 'e5', parentId: 'e4', timestamp: now, kind: 'user', harnessMode: 'pi-sovereign', content: 'B2' },
      ],
    };
    storage.setItem(LS_PRODUCT_KEYS.sessions, JSON.stringify([treeSession]));

    const branched = await branchProductSession('sess_local_tree', 'e4', treeSession);
    expect(branched?.entries.map((e) => e.id)).toEqual(['e1', 'e4']);
    expect(branched?.allowedTools).toEqual(['read_file', 'grep_search']);
    expect(branched?.activeLeafId).toBe('e4');

    const afterE2 = await truncateProductSessionEntries('', 'browser-local', 'sess_local_tree', { afterEntryId: 'e2' });
    expect(afterE2?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e4', 'e5']);
    expect(afterE2?.activeLeafId).toBe('e2');

    const beforeE4 = await truncateProductSessionEntries('', 'browser-local', 'sess_local_tree', { beforeEntryId: 'e4' });
    expect(beforeE4?.entries.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(beforeE4?.activeLeafId).toBe('e1');

    // PromptSkillsMemoryPage in server-hub mode renders server registeredTools with Active & Deferred badges
    const serverStore = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'windows', workspaceRoot: 'D:/repo', adbDevicesCount: 0 },
      models: [], selectedModelId: 'gpt-5.4', skills: [],
      compiledPrompt: {
        layers: [], combinedText: '', systemBlocks: [], totalTokens: 1200, stablePrefixHash: 'p1',
        cachePrefixPreserved: true, compiledAt: now, activeSkillIds: [],
        activeToolNames: ['read_file', 'tool_search'],
        deferredToolNames: ['local_mcp', 'bg_process'],
        registeredTools: [
          { name: 'read_file', description: 'Read workspace file' },
          { name: 'tool_search', description: 'Search deferred tools' },
          { name: 'local_mcp', description: 'Call local MCP server' },
          { name: 'bg_process', description: 'Manage background process' },
        ],
      },
      refreshCompiledPrompt: vi.fn(async () => {}),
      refreshBootstrap: vi.fn(async () => {}),
      toggleSkill: vi.fn(async () => {}),
      createSkill: vi.fn(async () => ({ ok: true })),
      patchSkill: vi.fn(async () => ({ ok: true })),
      deleteSkill: vi.fn(async () => ({ ok: true })),
    } as unknown as OsmatProductStore;
    const hubHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        locale: 'zh', setLocale: () => {},
        children: createElement(PromptSkillsMemoryPage, { store: serverStore, isMobile: false, initialTab: 'tools' }),
      }),
    );
    expect(hubHtml).toContain('已注册工具集（共 4 项）');
    expect(hubHtml).toContain('当前分层已启用 2 项');
    expect(hubHtml).toContain('按需加载 2 项');
    expect(hubHtml).toContain('local_mcp');
    expect(hubHtml).toContain('bg_process');
    expect(hubHtml).toContain('已启用');
    expect(hubHtml).toContain('按需加载');
    expect(hubHtml).not.toContain('undefined');
  });

  it('defers Android overlay mutations until server confirmation and propagates HTTP 500 failures without fallback', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: '127.0.0.1', protocol: 'http:', port: '4391', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
      OsmatAndroidBridge: { getLoopbackToken: () => 'tok_err_500' },
    };

    const requests: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      requests.push({ url, method });

      if (url.endsWith('/v1/android/status')) {
        return makeJsonResponse({
          ok: true, version: '2.6.5',
          terminal: { ready: true, engine: 'posix', workspaceRoot: '/ws' },
          config: { apiBaseUrl: 'http://127.0.0.1:3425', defaultModel: 'm_default' },
        });
      }
      if (url.endsWith('/v1/sessions') && method === 'GET') return makeJsonResponse({ ok: true, sessions: [] });
      if (url.endsWith('/v1/memory')) return makeJsonResponse({ ok: true, memoryMd: '', userMd: '' });
      if (url.endsWith('/v1/models/probe')) return makeJsonResponse({ ok: true, models: [] });
      if (url.endsWith('/v1/sessions') && method === 'POST') return makeJsonResponse({ ok: false, error: 'db_write_failed' }, 500);
      if (url.endsWith('/v1/sessions/s_err') && method === 'PATCH') return makeJsonResponse({ ok: false, error: 'internal_error' }, 500);
      if (url.endsWith('/v1/sessions/s_err') && method === 'DELETE') return makeJsonResponse({ ok: false, error: 'delete_failed' }, 500);
      if (url.endsWith('/v1/sessions/s_err/truncate') && method === 'POST') return makeJsonResponse({ ok: false, error: 'truncate_failed' }, 500);
      if (url.endsWith('/v1/sessions/s_ok') && method === 'PATCH') {
        return makeJsonResponse({ ok: true, session: { id: 's_ok', title: 'Server Title', modelId: 'm_server', agentId: 'codex', entries: [] } });
      }
      return makeJsonResponse({ ok: false }, 404);
    }) as unknown as typeof fetch;

    const boot = await fetchProductBootstrap();
    expect(boot.connectionMode).toBe('android-standalone');

    const seedEntries = [
      { id: 'e1', parentId: null, timestamp: '2026-12-10T00:00:00Z', kind: 'user' as const, harnessMode: 'pi-sovereign' as const, content: 'one' },
      { id: 'e2', parentId: 'e1', timestamp: '2026-12-10T00:00:01Z', kind: 'assistant' as const, harnessMode: 'pi-sovereign' as const, content: 'two' },
    ];
    storage.setItem(LS_PRODUCT_KEYS.androidOverlay, JSON.stringify({
      s_err: { title: 'Original Title', pinned: false, modelId: 'm_orig', agentId: 'osmat', entries: seedEntries },
    }));
    const snapshotBefore = storage.getItem(LS_PRODUCT_KEYS.androidOverlay);

    // Failed PATCH returns null, skips GET fallback, and leaves localStorage untouched
    const patchRes = await updateProductSession('s_err', { title: 'Should Not Persist', pinned: true });
    expect(patchRes).toBeNull();
    expect(storage.getItem(LS_PRODUCT_KEYS.androidOverlay)).toBe(snapshotBefore);
    expect(requests.some((r) => r.url.endsWith('/v1/sessions/s_err') && r.method === 'GET')).toBe(false);

    // Failed POST truncate returns null and preserves prior overlay entries
    const truncRes = await truncateProductSessionEntries('http://127.0.0.1:4391', 'android-standalone', 's_err', { beforeEntryId: 'e2' });
    expect(truncRes).toBeNull();
    const overlayAfterTruncFail = readLocalJson<Record<string, { entries?: Array<{ id: string }> }>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(overlayAfterTruncFail.s_err?.entries?.map((e) => e.id)).toEqual(['e1', 'e2']);

    // Failed POST create and DELETE do not mutate overlay
    await createProductSession({ sessionId: 's_create_fail', title: 'Fail Create', modelId: 'm_fail' });
    expect(readLocalJson<Record<string, unknown>>(LS_PRODUCT_KEYS.androidOverlay, {}).s_create_fail).toBeUndefined();
    expect(await deleteProductSession('s_err')).toBe(false);
    expect(readLocalJson<Record<string, unknown>>(LS_PRODUCT_KEYS.androidOverlay, {}).s_err).toBeDefined();

    // Confirmed PATCH syncs server-authoritative fields + agentId and preserves explicit activeLeafId: null
    const confirmed = await updateProductSession('s_ok', { title: 'Client Title', workspacePath: '/ws/proj', activeLeafId: null });
    expect(confirmed?.title).toBe('Server Title');
    expect(confirmed?.modelId).toBe('m_server');
    expect(confirmed?.agentId).toBe('codex');
    expect(confirmed?.workspacePath).toBe('/ws/proj');
    expect(confirmed?.activeLeafId).toBeNull();
    const overlayAfterOk = readLocalJson<Record<string, { title?: string; agentId?: string; workspacePath?: string }>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(overlayAfterOk.s_ok?.title).toBe('Server Title');
    expect(overlayAfterOk.s_ok?.agentId).toBe('codex');
    expect(overlayAfterOk.s_ok?.workspacePath).toBe('/ws/proj');
  });
});
