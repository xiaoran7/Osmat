import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistentChatSession } from '@osmat/protocol';
import {
  LS_PRODUCT_KEYS,
  mapAndroidRecordToSession,
  readLocalJson,
  resetAndroidLoopbackTokenCacheForTest,
  syncAndroidSessionOverlay,
} from '../src/state/productAndroidBridge';
import { branchProductSession, fetchProductBootstrap } from '../src/state/productApiClient';
import { truncateProductSessionEntries } from '../src/state/productSseClient';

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

afterEach(() => {
  resetAndroidLoopbackTokenCacheForTest();
  (globalThis as { window?: unknown }).window = origWindow;
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe('Android allowedTools bridge mapping and browser-local branch todo scoping', () => {
  it('maps allowedTools from Android records, respects empty array over stale overlay, and syncs overlay', () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: new URL('http://127.0.0.1:4391/'),
      localStorage: storage,
    };

    const mapped = mapAndroidRecordToSession(
      { id: 'sess_a', title: 'A', allowedTools: [' exec_shell ', 'write_file', 'exec_shell', ''] },
      {},
    );
    expect(mapped.allowedTools).toEqual(['exec_shell', 'write_file']);

    syncAndroidSessionOverlay(mapped);
    const savedOverlay = readLocalJson<Record<string, { allowedTools?: string[] }>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(savedOverlay.sess_a?.allowedTools).toEqual(['exec_shell', 'write_file']);

    // When raw omits allowedTools, fallback to overlay
    const mappedFromOverlay = mapAndroidRecordToSession({ id: 'sess_a', title: 'A' }, savedOverlay);
    expect(mappedFromOverlay.allowedTools).toEqual(['exec_shell', 'write_file']);

    // When raw explicitly sends empty allowedTools [], do NOT resurrect stale overlay grants
    const mappedCleared = mapAndroidRecordToSession({ id: 'sess_a', title: 'A', allowedTools: [] }, savedOverlay);
    expect(mappedCleared.allowedTools).toBeUndefined();

    syncAndroidSessionOverlay(mappedCleared);
    const clearedOverlay = readLocalJson<Record<string, { allowedTools?: string[] }>>(LS_PRODUCT_KEYS.androidOverlay, {});
    expect(clearedOverlay.sess_a?.allowedTools).toBeUndefined();
  });

  it('scopes todos via resolveBranchTodos on browser-local branchProductSession and keeps legacy fallback', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: 'localhost', protocol: 'http:', port: '5173', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
    };
    globalThis.fetch = vi.fn(async () => makeJsonResponse({ ok: false }, 503)) as unknown as typeof fetch;
    await fetchProductBootstrap();

    const now = '2026-12-25T00:00:00Z';
    const sessionWithTodos: PersistentChatSession = {
      sessionId: 'sess_todos_local',
      title: 'Scoped Todos',
      agentId: 'osmat',
      modelId: 'm1',
      harnessMode: 'auto',
      executionPlane: 'phone-direct-api',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      workspaceLabel: '',
      todos: [
        { id: 't1', title: 'Step 1', status: 'completed' },
        { id: 't2', title: 'Step 2', status: 'pending' },
      ],
      entries: [
        { id: 'u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'start' },
        {
          id: 'tr1',
          parentId: 'u1',
          timestamp: now,
          kind: 'tool_result',
          toolName: 'todo_write',
          toolStatus: 'completed',
          harnessMode: 'auto',
          content: JSON.stringify({ ok: true, todos: [{ id: 't1', title: 'Step 1', status: 'in_progress' }] }),
        },
        { id: 'a1', parentId: 'tr1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'mid' },
        {
          id: 'tr2',
          parentId: 'a1',
          timestamp: now,
          kind: 'tool_result',
          toolName: 'todo_write',
          toolStatus: 'completed',
          harnessMode: 'auto',
          content: JSON.stringify({
            ok: true,
            todos: [
              { id: 't1', title: 'Step 1', status: 'completed' },
              { id: 't2', title: 'Step 2', status: 'pending' },
            ],
          }),
        },
      ],
    };
    storage.setItem(LS_PRODUCT_KEYS.sessions, JSON.stringify([sessionWithTodos]));

    // Branch at midpoint a1 -> only t1 in_progress, no future t2
    const midBranch = await branchProductSession('sess_todos_local', 'a1', sessionWithTodos);
    expect(midBranch?.todos).toEqual([{ id: 't1', title: 'Step 1', status: 'in_progress' }]);

    // Branch before any todo_write (u1) -> cleared []
    const earlyBranch = await branchProductSession('sess_todos_local', 'u1', sessionWithTodos);
    expect(earlyBranch?.todos).toEqual([]);

    // Legacy session with zero todo_write entries preserves source todos
    const legacySession: PersistentChatSession = {
      ...sessionWithTodos,
      sessionId: 'sess_legacy_local',
      todos: [{ id: 'leg1', title: 'Legacy item', status: 'pending' }],
      entries: [
        { id: 'lu1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'hi' },
        { id: 'la1', parentId: 'lu1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'hello' },
      ],
    };
    const legacyBranch = await branchProductSession('sess_legacy_local', 'lu1', legacySession);
    expect(legacyBranch?.todos).toEqual([{ id: 'leg1', title: 'Legacy item', status: 'pending' }]);
  });

  it('projects todos via resolveBranchTodos on browser-local truncateProductSessionEntries and preserves legacy fallback', async () => {
    const storage = createMockStorage();
    (globalThis as { window?: unknown }).window = {
      location: { hostname: 'localhost', protocol: 'http:', port: '5173', pathname: '/', search: '', hash: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: storage,
    };

    const now = '2026-12-25T00:00:00Z';
    const sessionWithTodos: PersistentChatSession = {
      sessionId: 'sess_trunc_local',
      title: 'Truncate Todos',
      agentId: 'osmat',
      modelId: 'm1',
      harnessMode: 'auto',
      executionPlane: 'phone-direct-api',
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      workspaceLabel: '',
      todos: [
        { id: 't1', title: 'Step 1', status: 'completed' },
        { id: 't2', title: 'Step 2', status: 'in_progress' },
      ],
      entries: [
        { id: 'u1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'turn 1' },
        {
          id: 'tr1',
          parentId: 'u1',
          timestamp: now,
          kind: 'tool_result',
          toolName: 'todo_write',
          toolStatus: 'completed',
          harnessMode: 'auto',
          content: JSON.stringify({ ok: true, todos: [{ id: 't1', title: 'Step 1', status: 'in_progress' }] }),
        },
        { id: 'a1', parentId: 'tr1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'reply 1' },
        { id: 'u2', parentId: 'a1', timestamp: now, kind: 'user', harnessMode: 'auto', content: 'turn 2' },
        {
          id: 'tr2',
          parentId: 'u2',
          timestamp: now,
          kind: 'tool_result',
          toolName: 'todo_write',
          toolStatus: 'completed',
          harnessMode: 'auto',
          content: JSON.stringify({
            ok: true,
            todos: [
              { id: 't1', title: 'Step 1', status: 'completed' },
              { id: 't2', title: 'Step 2', status: 'in_progress' },
            ],
          }),
        },
        { id: 'a2', parentId: 'tr2', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'reply 2' },
      ],
    };
    const legacySession: PersistentChatSession = {
      ...sessionWithTodos,
      sessionId: 'sess_trunc_legacy',
      todos: [{ id: 'leg1', title: 'Legacy item', status: 'pending' }],
      entries: [
        { id: 'lu1', parentId: null, timestamp: now, kind: 'user', harnessMode: 'auto', content: 'first' },
        { id: 'la1', parentId: 'lu1', timestamp: now, kind: 'assistant', harnessMode: 'auto', content: 'ans' },
        { id: 'lu2', parentId: 'la1', timestamp: now, kind: 'user', harnessMode: 'auto', content: 'second' },
      ],
    };
    storage.setItem(LS_PRODUCT_KEYS.sessions, JSON.stringify([sessionWithTodos, legacySession]));

    // Truncate before u2 (edit & resend turn 2) -> reverts checklist to tr1 snapshot
    const midTrunc = await truncateProductSessionEntries('', 'browser-local', 'sess_trunc_local', { beforeEntryId: 'u2' });
    expect(midTrunc?.todos).toEqual([{ id: 't1', title: 'Step 1', status: 'in_progress' }]);

    // Truncate before u1 (edit & resend turn 1, empty prefix) -> clears checklist to []
    const fullTrunc = await truncateProductSessionEntries('', 'browser-local', 'sess_trunc_local', { beforeEntryId: 'u1' });
    expect(fullTrunc?.entries).toEqual([]);
    expect(fullTrunc?.todos).toEqual([]);

    // Legacy session with zero todo_write entries preserves fallback todos across truncation
    const legacyTrunc = await truncateProductSessionEntries('', 'browser-local', 'sess_trunc_legacy', { beforeEntryId: 'lu2' });
    expect(legacyTrunc?.todos).toEqual([{ id: 'leg1', title: 'Legacy item', status: 'pending' }]);
  });
});
