import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  executeRemoteQueueRequest,
  remoteQueuePath,
  type RemoteQueueEntry,
  type RemoteQueueScope,
} from '../src/state/useRemotePromptQueue';

const target = { runnerId: 'pc', hubSessionId: 'hub' };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Remote prompt queue indeterminate remove and steer reconciliation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reconciles indeterminate remove via refreshed absence and revision advance', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: '4', loading: false, writing: false };
    let items: RemoteQueueEntry[] = [
      { id: 'q-1', state: 'waiting', command: { text: 'edit me' } },
      { id: 'q-2', state: 'waiting', command: { text: 'keep me' } },
    ];
    const toasts: string[] = [];

    let serverRev = '4';
    let serverItems: RemoteQueueEntry[] = [...items];
    let commitWrite = true;

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string };
      if (payload.action === 'list') {
        return jsonResponse({ revision: serverRev, items: serverItems });
      }
      if (payload.action === 'remove' && payload.id) {
        if (commitWrite) {
          serverRev = String(Number(serverRev) + 1);
          serverItems = serverItems.filter(item => item.id !== payload.id);
        }
        throw new Error('network_timeout');
      }
      return jsonResponse({ revision: serverRev, items: serverItems });
    }));

    const submit = (body: Parameters<typeof executeRemoteQueueRequest>[2]) =>
      executeRemoteQueueRequest(path, scope, body, {
        isCurrentScope: () => true,
        onSnapshot: (next) => { items = next; },
        toast: (msg) => { toasts.push(msg); },
      });

    expect(await submit({ action: 'remove', id: 'q-1' })).toBe(true);
    expect(scope.revision).toBe('5');
    expect(items.map(i => i.id)).toEqual(['q-2']);
    expect(toasts).toEqual([]);

    commitWrite = false;
    expect(await submit({ action: 'remove', id: 'q-2' })).toBe(false);
    expect(scope.revision).toBe('5');
    expect(items.map(i => i.id)).toEqual(['q-2']);
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);

    // Initial undefined revision also reconciles remove when refreshed list confirms absence
    const freshScope: RemoteQueueScope = { key, revision: undefined, loading: false, writing: false };
    commitWrite = true;
    toasts.length = 0;
    const freshOk = await executeRemoteQueueRequest(path, freshScope, { action: 'remove', id: 'q-2' }, {
      isCurrentScope: () => true,
      onSnapshot: (next) => { items = next; },
      toast: (msg) => { toasts.push(msg); },
    });
    expect(freshOk).toBe(true);
    expect(freshScope.revision).toBe('6');
    expect(items).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it('keeps indeterminate steer unknown when item disappears due to concurrent deletion or normal consumption', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: '4', loading: false, writing: false };
    let items: RemoteQueueEntry[] = [
      { id: 'q-del', state: 'waiting', command: { text: 'deleted elsewhere' } },
      { id: 'q-consumed', state: 'waiting', command: { text: 'consumed as new turn' } },
      { id: 'q-unrev', state: 'waiting', command: { text: 'unknown revision delete' } },
    ];
    const toasts: string[] = [];
    const detailUrls: string[] = [];

    let serverRev = '4';
    let serverItems: RemoteQueueEntry[] = [...items];
    let serverCommands: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        detailUrls.push(url);
        return jsonResponse({ binding: null, cursor: 10, commands: serverCommands });
      }
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; turn?: string };
      if (payload.action === 'list') {
        return jsonResponse({ revision: serverRev, items: serverItems });
      }
      if (payload.action === 'steer' && payload.id) {
        serverRev = String(Number(serverRev) + 1);
        serverItems = serverItems.filter(item => item.id !== payload.id);
        throw new Error('network_timeout');
      }
      return jsonResponse({ revision: serverRev, items: serverItems });
    }));

    const submit = (body: Parameters<typeof executeRemoteQueueRequest>[2], targetScope = scope) =>
      executeRemoteQueueRequest(path, targetScope, body, {
        isCurrentScope: () => true,
        onSnapshot: (next) => { items = next; },
        toast: (msg) => { toasts.push(msg); },
      });

    // 1. Concurrent deletion by another client: item disappears and revision advances, but no steer receipt exists
    expect(await submit({ action: 'steer', id: 'q-del', turn: 'turn-1' })).toBe(false);
    expect(scope.revision).toBe('5');
    expect(items.map(i => i.id)).toEqual(['q-consumed', 'q-unrev']);
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);
    expect(detailUrls).toEqual(['/v3/remote/sessions/pc/hub?osmat_gateway=1']);

    // 2. Normal queue consumption (no expected_turn_id): started a new turn rather than steering turn-1
    toasts.length = 0;
    serverCommands = [{
      command: {
        client_cmd_id: 'q-consumed',
        hub_session_id: 'hub',
        command: { action: 'send_prompt', text: 'consumed as new turn' },
      },
      receipt: { status: 'accepted', result: { turn: { id: 'turn-2' } } },
    }];
    expect(await submit({ action: 'steer', id: 'q-consumed', turn: 'turn-1' })).toBe(false);
    expect(scope.revision).toBe('6');
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);

    // 3. Unknown initial revision with concurrent deletion also stays unknown
    toasts.length = 0;
    serverCommands = [];
    const unknownRevScope: RemoteQueueScope = { key, revision: undefined, loading: false, writing: false };
    expect(await submit({ action: 'steer', id: 'q-unrev', turn: 'turn-1' }, unknownRevScope)).toBe(false);
    expect(unknownRevScope.revision).toBe('7');
    expect(toasts).toEqual(['未能确认队列变更，请检查连接后重试']);
  });

  it('reconciles indeterminate steer only when attributable acceptance receipt confirms injection into target turn', async () => {
    const path = remoteQueuePath(target);
    const key = JSON.stringify(['ep', path]);
    const scope: RemoteQueueScope = { key, revision: '4', loading: false, writing: false };
    let items: RemoteQueueEntry[] = [
      { id: 'q-steer-ok', state: 'waiting', command: { text: 'steer me now' } },
      { id: 'q-steer-fresh', state: 'waiting', command: { text: 'steer with unknown rev' } },
    ];
    const toasts: string[] = [];

    let serverRev = '4';
    let serverItems: RemoteQueueEntry[] = [...items];
    const serverCommands: Array<Record<string, unknown>> = [];

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ binding: null, cursor: 12, commands: serverCommands });
      }
      const payload = JSON.parse(String(init?.body ?? '{}')) as { action: string; id?: string; turn?: string };
      if (payload.action === 'list') {
        return jsonResponse({ revision: serverRev, items: serverItems });
      }
      if (payload.action === 'steer' && payload.id && payload.turn) {
        serverRev = String(Number(serverRev) + 1);
        serverItems = serverItems.filter(item => item.id !== payload.id);
        serverCommands.push({
          command: {
            client_cmd_id: payload.id,
            hub_session_id: 'hub',
            command: { action: 'send_prompt', text: 'steer me now', expected_turn_id: payload.turn },
          },
          receipt: { status: 'accepted', result: { turn: { id: payload.turn } } },
        });
        throw new Error('network_timeout');
      }
      return jsonResponse({ revision: serverRev, items: serverItems });
    }));

    expect(await executeRemoteQueueRequest(path, scope, { action: 'steer', id: 'q-steer-ok', turn: 'turn-1' }, {
      isCurrentScope: () => true,
      onSnapshot: (next) => { items = next; },
      toast: (msg) => { toasts.push(msg); },
    })).toBe(true);
    expect(scope.revision).toBe('5');
    expect(items.map(i => i.id)).toEqual(['q-steer-fresh']);
    expect(toasts).toEqual([]);

    // Also succeeds when initial revision was unknown, because acceptance receipt is attributable
    const freshScope: RemoteQueueScope = { key, revision: undefined, loading: false, writing: false };
    expect(await executeRemoteQueueRequest(path, freshScope, { action: 'steer', id: 'q-steer-fresh', turn: 'turn-1' }, {
      isCurrentScope: () => true,
      onSnapshot: (next) => { items = next; },
      toast: (msg) => { toasts.push(msg); },
    })).toBe(true);
    expect(freshScope.revision).toBe('6');
    expect(items).toEqual([]);
    expect(toasts).toEqual([]);
  });
});
